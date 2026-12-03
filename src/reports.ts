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

export function parseResults(text: string): {
  rows: Row[]
  usage: Usage
  usageDetails?: UsageDetails
} {
  text = text.replace(/^\uFEFF/, '')
  const data = object(JSON.parse(text))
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
