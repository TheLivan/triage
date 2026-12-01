import { readFile, realpath, stat } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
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
  const radius = /\.java$/i.test(warning.file) ? 60 : 30
  const parts = [linesAround(primary, warning.line, radius)]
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
