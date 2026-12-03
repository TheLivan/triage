import { glob, readFile, realpath, stat } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import {
  indexJava,
  javaBases,
  javaExcerpt,
  evidenceSymbols,
  resultExamples,
  symbolDeclaration,
} from './java-context.ts'
import type { Diagnostic } from './prompts.ts'
import type { Warning } from './reports.ts'

function inside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

export async function detectSourceRoot(report: string, warnings: Warning[]) {
  const files = new Set<string>()
  let common: string | undefined
  for (const { positions } of warnings) {
    for (const { file } of positions) {
      if (files.has(file)) continue
      files.add(file)
      if (!isAbsolute(file)) continue
      common ??= dirname(resolve(file))
      while (!inside(common, file)) {
        const parent = dirname(common)
        if (parent === common) return
        common = parent
      }
    }
  }
  if (!files.size) return
  const root = common ?? dirname(report)
  if (dirname(root) === root) return
  try {
    for (const file of files) await sourcePath(root, file)
    return root
  } catch {
    return undefined
  }
}

export async function sourcePath(root: string, file: string): Promise<string> {
  const requestedRoot = resolve(root)
  const actualRoot = await realpath(requestedRoot)
  const marked = file.startsWith('|?|')
  const source = marked
    ? file
        .slice(3)
        .replace(/^[\\/]+/, '')
        .replace(/[\\/]/g, sep)
    : file
  const requestedFile = resolve(requestedRoot, source)
  const outside = () => new Error('Source file is outside the project root.')
  if (
    !inside(requestedRoot, requestedFile) &&
    !inside(actualRoot, requestedFile)
  )
    throw outside()

  const actualFile = await realpath(requestedFile).catch(
    (error: NodeJS.ErrnoException) => {
      if (
        !marked ||
        error.code !== 'ENOENT' ||
        !inside(requestedRoot, requestedFile)
      )
        throw error
      const [first, ...rest] = relative(requestedRoot, requestedFile).split(sep)
      const name = basename(requestedRoot)
      const repeatsRoot =
        process.platform === 'win32'
          ? first.toLowerCase() === name.toLowerCase()
          : first === name
      if (!repeatsRoot || !rest.length) throw error
      return realpath(join(requestedRoot, ...rest))
    },
  )
  if (!inside(actualRoot, actualFile)) throw outside()
  if (!(await stat(actualFile)).isFile())
    throw new Error('Source path is not a file.')
  return actualFile
}

function linesAround(
  lines: readonly string[],
  line: number,
  radius: number,
): string {
  const start = Math.max(0, line - radius - 1)
  const end = Math.min(lines.length, line + radius)
  return lines
    .slice(start, end)
    .map((text, index) => {
      const number = start + index + 1
      return `${number === line ? '>>' : '  '} ${number} | ${text.slice(0, 300)}`
    })
    .join('\n')
}

export async function sourceSnippet(
  root: string,
  warning: Warning,
  diagnostics?: ReadonlyMap<string, Diagnostic>,
  signal?: AbortSignal,
): Promise<string> {
  const files = new Map<string, string[]>()
  const read = async (file: string) => {
    const cached = files.get(file)
    if (cached) return cached
    const lines = (await readFile(await sourcePath(root, file), 'utf8')).split(
      /\r\n|\n|\r/,
    )
    files.set(file, lines)
    return lines
  }

  const primary = await read(warning.file)
  if (warning.line > primary.length)
    throw new Error('Warning line is outside the source file.')
  if (/\.java$/i.test(warning.file)) {
    const mode =
      diagnostics?.get(warning.code.trim().toUpperCase())?.context ?? 'method'
    const groups = new Map<string, Set<number>>([
      [warning.file, new Set([warning.line])],
    ])
    for (const { file, line } of warning.positions) {
      if (!groups.has(file)) groups.set(file, new Set())
      groups.get(file)!.add(line)
    }
    const parts: string[] = []
    const main = indexJava(primary)
    const subject = /'([^']+)'/.exec(warning.message)?.[1] ?? ''
    const symbols = evidenceSymbols(main, warning.line - 1, mode, subject)
    const budget = 16_000
    let remaining = budget
    for (const [file, numbers] of groups) {
      const lines = await read(file).catch(() => undefined)
      const targets = []
      for (const number of numbers) {
        if (lines && number > 0 && number <= lines.length)
          targets.push(number - 1)
        else
          parts.push(`Related position: ${file}:${number} (source unavailable)`)
      }
      if (!lines || !targets.length) continue
      const excerpt = javaExcerpt(
        file === warning.file ? main : indexJava(lines),
        targets,
        mode,
        Math.min(
          remaining,
          groups.size > 1 || symbols.length ? budget / 2 : budget,
        ),
        undefined,
        subject,
      )
      remaining -= excerpt.length
      parts.push(
        (file === warning.file
          ? ''
          : `Related position: ${file}:${targets[0] + 1}\n`) + excerpt,
      )
    }
    if (symbols.length) {
      const path = await sourcePath(root, warning.file)
      const dir = dirname(path)
      const suffix = main.pkg?.split('.').join(sep)
      const sourceDir =
        suffix && dir.endsWith(sep + suffix)
          ? dir.slice(0, -suffix.length)
          : dir
      const seen = new Set<string>()
      for (const symbol of symbols) {
        const candidate = join(sourceDir, ...symbol.type.split('.')) + '.java'
        const key = [
          candidate,
          symbol.name,
          symbol.method,
          symbol.parameter,
        ].join('#')
        if (seen.has(key) || remaining < 200) continue
        seen.add(key)
        if (
          !symbol.construction &&
          !symbol.parameter &&
          (candidate !== path || mode === 'result')
        ) {
          const lines = await read(candidate).catch(() => undefined)
          if (lines) {
            const file = indexJava(lines)
            const targets = symbolDeclaration(file, symbol)
            if (targets.length) {
              const excerpt = javaExcerpt(
                file,
                targets,
                symbol.method ? 'method' : 'field',
                remaining / (mode === 'result' ? 2 : 1),
                undefined,
                symbol.name,
              )
              parts.push(`Candidate declaration: ${candidate}\n${excerpt}`)
              remaining -= excerpt.length
            }
          }
        }
        if (!symbol.construction && mode !== 'result' && !symbol.parameter)
          continue
        const found = new Set<string>()
        for await (const file of glob('**/*.java', {
          cwd: root,
          exclude: [
            '**/.git/**',
            '**/.gradle/**',
            '**/node_modules/**',
            '**/build/**',
            '**/target/**',
          ],
        })) {
          signal?.throwIfAborted()
          const source = await sourcePath(root, file)
            .then((p) => readFile(p, 'utf8'))
            .catch(() => undefined)
          if (!source?.includes(symbol.name)) continue
          const parsed = indexJava(source.split(/\r\n|\r|\n/))
          const skip =
            resolve(root, file) === path ? warning.line - 1 : undefined
          for (const [kind, ranges] of resultExamples(parsed, symbol, skip)) {
            if (found.has(kind)) continue
            const selected = new Set<number>()
            for (const range of ranges)
              for (let i = range.start; i <= range.end; i++) selected.add(i)
            const excerpt = Array.from(
              selected,
              (i) => `   ${i + 1} | ${parsed.lines[i]}`,
            ).join('\n')
            if (excerpt.length + 100 > remaining) continue
            const label = symbol.construction
              ? `constructor, candidate by argument count`
              : symbol.parameter
                ? `argument for ${symbol.parameter}`
                : `result ${kind}`
            parts.push(`Candidate caller (${label}): ${file}\n${excerpt}`)
            remaining -= excerpt.length + 100
            found.add(kind)
          }
          if (found.size === (symbol.parameter || symbol.construction ? 1 : 2))
            break
        }
        if (symbol.construction && !found.size)
          parts.push(
            '[No matching direct constructor call identified in the searched Java sources. External callers and indirect construction are unknown.]',
          )
        if (mode === 'result' && found.size < 2)
          parts.push(
            '[Additional caller examples incomplete; usage at other sites is unknown.]',
          )
      }
    }
    if (mode === 'type' || mode === 'override' || mode === 'parameter') {
      const path = await sourcePath(root, warning.file)
      const { pkg, imports } = main
      for (const base of javaBases(main, warning.line - 1, mode)) {
        const name = base.split('.').at(-1)!
        const qualified = base.includes('.')
          ? base
          : imports.find((i) => i.endsWith('.' + name))
        const dir = dirname(path)
        const packagePath = pkg?.split('.').join(sep)
        const pathFromPackage = !packagePath || dir.endsWith(sep + packagePath)
        if (qualified && !pathFromPackage) {
          parts.push(`Base declaration: ${base} (unavailable)`)
          continue
        }
        const candidate = qualified
          ? join(
              packagePath ? dir.slice(0, -packagePath.length) : dir,
              ...qualified.split('.'),
            ) + '.java'
          : join(dir, name + '.java')
        const lines = await read(candidate).catch(() => undefined)
        if (!lines && !qualified && remaining > 0) {
          const local = javaExcerpt(main, [], mode, remaining, name)
          if (local) {
            parts.push(`Base declaration: ${warning.file}\n${local}`)
            remaining -= local.length
            continue
          }
        }
        if (lines && remaining > 0) {
          const excerpt = javaExcerpt(
            indexJava(lines),
            [],
            mode,
            remaining,
            name,
          )
          parts.push(
            `Base declaration: ${candidate}\n${excerpt || '(unavailable)'}`,
          )
          remaining -= excerpt.length
        } else parts.push(`Base declaration: ${base} (unavailable)`)
      }
    }
    return parts.join('\n\n')
  }
  const parts = [linesAround(primary, warning.line, 30)]
  for (const { file, line } of warning.positions) {
    if (file === warning.file && line === warning.line) continue
    const lines = await read(file).catch(() => undefined)
    parts.push(
      `Related position: ${file}:${line}` +
        (lines && line <= lines.length
          ? '\n' + linesAround(lines, line, 3)
          : ' (source unavailable)'),
    )
  }
  return parts.join('\n\n')
}
