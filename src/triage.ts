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
import { readFileSync } from 'node:fs'

export const verdicts = ['bug', 'false_positive', 'note', 'unsure'] as const
const confidences = ['low', 'medium', 'high'] as const
export const schemaVersion = 2

export type Answer = {
  verdict: (typeof verdicts)[number]
  confidence: (typeof confidences)[number]
  reason: string
}

type Position = { file: string; line: number }
type Warning = Position & {
  code: string
  level: number
  message: string
  positions: Position[]
}
export type Row = Warning & {
  status: 'pending' | 'running' | 'done' | 'error' | 'stopped'
  snippet?: string
  answer?: Answer
  error?: string
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {}
}

export function parseReport(text: string): Warning[] {
  const { warnings } = object(JSON.parse(text.replace(/^\uFEFF/, '')))
  if (!Array.isArray(warnings))
    throw new Error('Expected a warnings array in the report.')

  return parseWarnings(warnings)
}

function parseWarnings(warnings: unknown[]): Warning[] {
  const result: Warning[] = []
  for (const item of warnings) {
    const { code, level, message, positions } = object(item)
    if (
      typeof code !== 'string' ||
      !code.trim() ||
      typeof message !== 'string' ||
      typeof level !== 'number' ||
      ![1, 2, 3].includes(level) ||
      !Array.isArray(positions)
    )
      continue

    const valid: Position[] = []
    for (const position of positions) {
      const { file, line } = object(position)
      if (
        typeof file !== 'string' ||
        !file.trim() ||
        typeof line !== 'number' ||
        !Number.isSafeInteger(line) ||
        line < 1
      )
        continue
      if (!valid.some((seen) => seen.file === file && seen.line === line))
        valid.push({ file, line })
    }
    if (valid.length)
      result.push({ code, level, message, ...valid[0], positions: valid })
  }
  return result
}

export const csvHeader =
  'Code,Level,File:Line,Message,Verdict,Confidence,Reason,Status'

function csvRows(text: string): unknown[] {
  const newline = text.indexOf('\n')
  if ((newline < 0 ? text : text.slice(0, newline)).trimEnd() !== csvHeader)
    throw new Error('Expected a Triage Report CSV export.')
  const result: unknown[] = []
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/gy
  field.lastIndex = newline < 0 ? text.length : newline + 1
  let cells: string[] = []
  while (field.lastIndex < text.length) {
    const match = field.exec(text)
    if (!match) throw new Error('Invalid CSV field.')
    cells.push(
      (match[1]?.replaceAll('""', '"') ?? match[2]).replace(
        /^'(?=\s*[=+\-@]|[\t\r\n])/,
        '',
      ),
    )
    if (match[3] === ',') continue
    const [
      code,
      level,
      location,
      message,
      verdict,
      confidence,
      reason,
      status,
    ] = cells
    const position = /^(.*):(\d+)$/s.exec(location)
    if (cells.length !== 8 || !position)
      throw new Error('Invalid results CSV row.')
    result.push({
      code,
      level: Number(level),
      message,
      positions: [{ file: position[1], line: Number(position[2]) }],
      status,
      answer: verdict ? { verdict, confidence, reason } : undefined,
      error: status === 'error' ? reason : undefined,
    })
    cells = []
  }
  if (cells.length) throw new Error('Incomplete results CSV row.')
  return result
}

export function parseResults(
  text: string,
  csv: boolean,
): { rows: Row[]; usage: Usage; usageDetails?: UsageDetails } {
  text = text.replace(/^\uFEFF/, '')
  const data = object(
    csv ? { rows: csvRows(text), usage: noUsage } : JSON.parse(text),
  )
  const savedVersion = data.schemaVersion
  // Keep older versions readable when a new schema version lands.
  if (savedVersion !== undefined && savedVersion !== schemaVersion)
    throw new Error(
      `Unsupported saved results schema version ${String(savedVersion)}: this app reads version ${schemaVersion} and unversioned exports.`,
    )
  if (!Array.isArray(data.rows))
    throw new Error('Expected an exported results file with a rows array.')
  const usage = { ...noUsage }
  for (const key of Object.keys(usage) as (keyof Usage)[]) {
    const value = object(data.usage)[key] ?? 0
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      throw new Error('Invalid token usage.')
    usage[key] = value
  }
  let usageDetails: UsageDetails | undefined
  if (data.usageDetails !== undefined) {
    const { tokensReported, partialTokens, cost, partialCost } = object(
      data.usageDetails,
    )
    if (
      typeof tokensReported !== 'boolean' ||
      typeof partialTokens !== 'boolean' ||
      typeof partialCost !== 'boolean' ||
      (cost !== undefined &&
        (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0))
    )
      throw new Error('Invalid usage details.')
    usageDetails = { tokensReported, partialTokens, cost, partialCost }
  }
  const rows = data.rows.map((item): Row => {
    const [warning] = parseWarnings([item])
    const { status, answer, error } = object(item)
    if (
      !warning ||
      (status !== 'done' &&
        status !== 'error' &&
        status !== 'pending' &&
        status !== 'running' &&
        status !== 'stopped') ||
      (error !== undefined && typeof error !== 'string')
    )
      throw new Error('Invalid warning in saved results.')
    return {
      ...warning,
      status: status === 'running' || status === 'pending' ? 'stopped' : status,
      answer: status === 'done' ? validateAnswer(answer) : undefined,
      error,
    }
  })
  return { rows, usage, usageDetails }
}

export function exportResults(
  rows: readonly Row[],
  usage: Usage,
  usageDetails?: UsageDetails,
) {
  return {
    schemaVersion,
    usage,
    usageDetails,
    rows: rows.map(({ snippet, ...row }) => row),
  }
}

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

export function loadDiagnostics(appRoot: string): Map<string, string> {
  const guide = readFileSync(join(appRoot, 'DIAGNOSTICS.md'), 'utf8')
  const cards = new Map<string, string>()
  for (const section of guide.split(/^## /m).slice(1)) {
    const newline = section.indexOf('\n')
    const code = section.slice(0, newline).trim()
    const body = section.slice(newline + 1).trim()
    if (!/^V\d+$/.test(code) || newline < 0 || !body || cards.has(code)) {
      throw new Error(`Invalid diagnostic card in DIAGNOSTICS.md: ${code}`)
    }
    cards.set(code, body)
  }
  return cards
}

const uncataloguedDiagnostic = [
  'PVS-Studio diagnostic: No curated card for this code; treat the message above as the analyzer text.',
  'Possible false-positive patterns (verify against the code): Compare the message with the PVS-Studio documentation for this code, then confirm the reported condition can actually occur on every relevant path.',
].join('\n\n')

export function buildPrompt(
  warning: Warning,
  snippet: string,
  diagnostics: ReadonlyMap<string, string>,
): string {
  const diagnostic =
    diagnostics.get(warning.code.trim().toUpperCase()) ?? uncataloguedDiagnostic
  return [
    `Warning: ${warning.code} (level ${warning.level})`,
    `Message: ${warning.message.slice(0, 1000)}`,
    diagnostic,
    `File: ${warning.file}:${warning.line}`,
    '',
    snippet,
  ].join('\n')
}

export type BatchItem = { id: number; prompt: string }

export function buildBatchPrompt(batch: readonly BatchItem[]): string {
  return [
    'Triage each warning independently. Reply ONLY with a JSON array: [{"id": <n>, "verdict": ..., "confidence": ..., "reason": ...}, ...]. Use the id from each section.',
    ...batch.map(({ id, prompt }) => `### id=${id}\n${prompt}`),
  ].join('\n\n')
}

function parseAnswerJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(
    trimmed,
  )
  try {
    return JSON.parse(fenced ? fenced[1] : trimmed)
  } catch {
    throw new Error('Agent answer is not valid JSON.')
  }
}

function validateAnswer(value: unknown): Answer {
  const { verdict, confidence, reason } = object(value)
  const validVerdict = verdicts.find((option) => option === verdict)
  if (!validVerdict) throw new Error('Agent returned an invalid verdict.')
  const validConfidence = confidences.find((option) => option === confidence)
  if (!validConfidence) throw new Error('Agent returned an invalid confidence.')
  if (typeof reason !== 'string' || !reason.trim())
    throw new Error('Agent returned an empty or invalid reason.')
  return {
    verdict: validVerdict,
    confidence: validConfidence,
    reason: reason.trim(),
  }
}

export function parseAnswer(text: string): Answer {
  return validateAnswer(parseAnswerJson(text))
}

export function parseBatchAnswer(
  text: string,
  ids: readonly number[],
): Map<number, Answer> {
  const answers = new Map<number, Answer>()
  let items: unknown
  try {
    items = parseAnswerJson(text)
  } catch {
    return answers
  }
  if (!Array.isArray(items)) return answers

  const seen = new Set<unknown>()
  for (const item of items) {
    const { id } = object(item)
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      !ids.includes(id) ||
      seen.has(id)
    )
      continue
    seen.add(id)
    try {
      answers.set(id, validateAnswer(item))
    } catch {}
  }
  return answers
}

export type Usage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
export type UsageDetails = {
  tokensReported: boolean
  partialTokens: boolean
  cost?: number
  partialCost: boolean
}
export const noUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
}

export function addUsage(a: Usage, b: Usage, scale = 1): Usage {
  return {
    input: a.input + b.input * scale,
    output: a.output + b.output * scale,
    cacheRead: a.cacheRead + b.cacheRead * scale,
    cacheWrite: a.cacheWrite + b.cacheWrite * scale,
  }
}

type GoQuota = Record<string, { percent: number; resetsAt?: number }>

export function parseGoQuota(response: unknown): GoQuota {
  const usage = object(object(object(response).data).go)
  const limits: GoQuota = {}
  for (const [key, label] of [
    ['rolling', '5h'],
    ['weekly', 'weekly'],
    ['monthly', 'monthly'],
  ]) {
    const { percent, resetsAt } = object(usage[key])
    if (
      typeof percent === 'number' &&
      Number.isInteger(percent) &&
      percent >= 0 &&
      percent <= 100
    )
      limits[label] = {
        percent,
        resetsAt: typeof resetsAt === 'number' ? resetsAt : undefined,
      }
  }
  return limits
}

export function goQuotaRows(before: GoQuota, after: GoQuota, scale: number) {
  return Object.entries(after).map(([label, { percent }]) => {
    const start = before[label]
    let estimate = 'Unavailable'
    if (
      start &&
      (start.resetsAt === undefined || start.resetsAt > Date.now()) &&
      percent >= start.percent &&
      percent < 100
    ) {
      const change = percent - start.percent
      estimate = change
        ? `~${Number((change * scale).toPrecision(2))}%`
        : `<${Math.ceil(scale * 10) / 10}%`
    }
    return { label, left: 100 - percent, estimate }
  })
}

export function usageText(
  total: Usage | undefined,
  cost?: number,
  partialTokens = false,
  partialCost = false,
): string {
  const tokens = (count: number) =>
    count >= 1000 ? `${Math.round(count / 1000)}k` : String(Math.round(count))
  let price = 'Cost estimate unavailable'
  if (cost !== undefined) {
    if (cost === 0)
      price = 'CLI reported $0. Check your plan for actual charges.'
    else price = cost < 0.0001 ? '< $0.0001' : `$${cost.toFixed(4)}`
    if (partialCost) price = `Partial cost: ${price}`
  }
  return [
    total
      ? `${partialTokens ? 'Partial tokens' : 'Tokens'}: ${tokens(total.input + total.cacheRead + total.cacheWrite)} in / ${tokens(total.output)} out`
      : 'Token estimate unavailable',
    price,
  ].join(' · ')
}

export const triageInstructions = `You triage PVS-Studio static analyzer warnings. Infer the programming language from the file path and code, and apply its semantics. Check whether the cited line refutes the analyzer's claim first: if it does (e.g. no fractional part is lost because the index is even), answer false_positive, not note. Otherwise decide: bug (the code misbehaves for some reachable input: name the triggering condition and cite file:line), false_positive (a specific line or contract refutes the analyzer's claim itself: cite file:line and what it missed), note (the analyzer's observation is correct and the supplied code or contract shows why the behavior is correct in the reported case: cite file:line and explain what establishes that), unsure (a concrete missing fact could change the assessment of the reported behavior). Never return wont_fix. Related analyzer positions may point at other files; a bug can span them. Judge bug independently of intent: intentional code that still violates a requirement is a bug. For unsure, name exactly one concrete missing fact (a caller, a contract, an input range) that could change the verdict, explain how, and say where to check it. Use only the supplied excerpts and do not invoke tools. Reply ONLY with JSON. For a single warning, return {"verdict": "bug"|"false_positive"|"note"|"unsure", "confidence": "low"|"medium"|"high", "reason": "<1-3 sentences citing file:line and justifying the verdict using the criteria above>"}. For a batch marked with ### id=<n> sections, triage each warning independently and return a JSON array of those objects, each with its section's integer id.`

export function withTriageInstructions(prompt: string): string {
  return `${triageInstructions}\n\n${prompt}`
}

export type AnswerRequest = (
  prompt: string,
  signal: AbortSignal,
  onUsage: (usage: Usage) => void,
  timeout?: number,
) => Promise<string>

export async function triageBatch(
  request: AnswerRequest,
  batch: readonly BatchItem[],
  signal: AbortSignal,
  onUsage: (usage: Usage) => void,
): Promise<Map<number, Answer>> {
  const local = batch.map(({ prompt }, index) => ({ id: index + 1, prompt }))
  let answer: string
  try {
    answer = await request(
      buildBatchPrompt(local),
      signal,
      onUsage,
      60_000 + 20_000 * (batch.length - 1),
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      return new Map()
    throw error
  }
  const answers = parseBatchAnswer(
    answer,
    local.map(({ id }) => id),
  )
  return new Map([...answers].map(([id, value]) => [batch[id - 1].id, value]))
}

export async function triage(
  request: AnswerRequest,
  prompt: string,
  signal: AbortSignal,
  onUsage: (usage: Usage) => void,
): Promise<Answer> {
  for (let attempt = 1; ; attempt++) {
    let answer: string
    try {
      answer = await request(prompt, signal, onUsage)
    } catch (error) {
      if (
        attempt < 2 &&
        error instanceof Error &&
        error.name === 'TimeoutError'
      )
        continue
      throw error
    }
    try {
      return parseAnswer(answer)
    } catch (error) {
      if (attempt === 2) throw error
    }
  }
}

export type RunEstimate = {
  billed: number
  total: number
  tokens?: Usage
  cost?: number
  partialCost?: boolean
  partialTokens?: boolean
  provider?: 'OpenCode Go' | 'Codex'
  limits: { label: string; left: number; estimate?: string }[]
}

export type RunEstimateDetails = Omit<RunEstimate, 'billed' | 'total'>

export type RunSample = { billed: number; total: number; remaining: number }

export type TriageRun = {
  request: AnswerRequest
  rows: Row[]
  root: string
  diagnostics: ReadonlyMap<string, string>
  concurrency: number
  signal: AbortSignal
  abort: () => void
  onRow: (index: number, row: Row) => void
  onUsage: (usage: Usage) => void
  estimate: (sample: RunSample) => Promise<RunEstimateDetails>
  confirm: (estimate: RunEstimate) => Promise<boolean>
}

const batchSize = 5

export async function runTriage({
  request,
  rows,
  root,
  diagnostics,
  concurrency,
  signal,
  abort,
  onRow,
  onUsage,
  estimate,
  confirm,
}: TriageRun) {
  const updateRow = (index: number, update: Partial<Row>) => {
    onRow(index, Object.assign(rows[index], update))
  }
  const fail = (index: number, error: unknown) => {
    if (!signal.aborted) {
      updateRow(index, {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let next = 0
  const runBatch = async () => {
    const start = next
    next = Math.min(next + batchSize, rows.length)
    const batch: BatchItem[] = []
    for (let id = start; id < next; id++) updateRow(id, { status: 'running' })
    for (let id = start; id < next && !signal.aborted; id++) {
      const row = rows[id]
      try {
        row.snippet = await sourceSnippet(root, row)
        batch.push({
          id,
          prompt: buildPrompt(row, row.snippet, diagnostics),
        })
      } catch (error) {
        fail(id, error)
      }
    }
    if (signal.aborted || !batch.length) return

    const batchable =
      batch.length > 1 &&
      Buffer.byteLength(batch.map(({ prompt }) => prompt).join('')) < 100_000
    let answers: Map<number, Answer>
    try {
      answers = batchable
        ? await triageBatch(request, batch, signal, onUsage)
        : new Map()
    } catch (error) {
      for (const { id } of batch) fail(id, error)
      return
    }
    if (signal.aborted) return
    for (const [id, answer] of answers)
      updateRow(id, { status: 'done', answer })
    for (const { id, prompt } of batch) {
      if (signal.aborted) return
      if (answers.has(id)) continue
      try {
        const answer = await triage(request, prompt, signal, onUsage)
        if (!signal.aborted) updateRow(id, { status: 'done', answer })
      } catch (error) {
        fail(id, error)
      }
    }
  }

  try {
    let sent: Row[] = []
    while (!signal.aborted && next < rows.length && !sent.length) {
      await runBatch()
      sent = rows.slice(0, next).filter((row) => row.snippet !== undefined)
    }
    if (!signal.aborted && next < rows.length) {
      if (sent.every((row) => row.status === 'error')) abort()
      else {
        const sample = {
          billed: sent.length,
          total: rows.length,
          remaining: rows.length - next,
        }
        const details = await estimate(sample)
        const accepted = await confirm({
          billed: sample.billed,
          total: sample.total,
          ...details,
        }).catch(() => false)
        if (!accepted) abort()
      }
    }
    const worker = async () => {
      while (!signal.aborted && next < rows.length) await runBatch()
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, rows.length) }, worker),
    )
  } finally {
    if (signal.aborted) {
      rows.forEach((row, index) => {
        if (row.status === 'pending' || row.status === 'running')
          updateRow(index, { status: 'stopped' })
      })
    }
  }
}
