export const verdicts = ['bug', 'false_positive', 'note', 'unsure'] as const
const confidences = ['low', 'medium', 'high'] as const
export const schemaVersion = 2

export type Answer = {
  verdict: (typeof verdicts)[number]
  confidence: (typeof confidences)[number]
  reason: string
  reasoning?: string
}

type Position = { file: string; line: number }
export type Warning = Position & {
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

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {}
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

function reasoningText(value: unknown): string | undefined {
  const steps = (Array.isArray(value) ? value : [value]).flatMap((step) =>
    typeof step === 'string' && step.trim() ? [step.trim()] : [],
  )
  // Cap the optional chain so a runaway answer cannot bloat exports and IPC.
  return steps.length ? steps.join('\n').slice(0, 8000) : undefined
}

export function validateAnswer(value: unknown): Answer {
  const { verdict, confidence, reason, reasoning } = object(value)
  const validVerdict = verdicts.find((option) => option === verdict)
  if (!validVerdict) throw new Error('Agent returned an invalid verdict.')
  const validConfidence = confidences.find((option) => option === confidence)
  if (!validConfidence) throw new Error('Agent returned an invalid confidence.')
  if (typeof reason !== 'string' || !reason.trim())
    throw new Error('Agent returned an empty or invalid reason.')
  const answer: Answer = {
    verdict: validVerdict,
    confidence: validConfidence,
    reason: reason.trim(),
  }
  const chain = reasoningText(reasoning)
  if (chain) answer.reasoning = chain
  return answer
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

function csvCell(value: string | number | undefined): string {
  let text = String(value ?? '')
  if (typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(text))
    text = "'" + text
  return '"' + text.replaceAll('"', '""') + '"'
}

export function exportCsv(rows: readonly Row[]): string {
  const records = rows.map((row) =>
    [
      row.code,
      row.level,
      `${row.file}:${row.line}`,
      row.message,
      row.answer?.verdict,
      row.answer?.confidence,
      row.answer?.reason ?? row.error,
      row.status,
    ]
      .map(csvCell)
      .join(','),
  )
  return [csvHeader, ...records].join('\r\n') + '\r\n'
}
