import type { Row, Usage, Answer } from './reports.ts'
import {
  buildPrompt,
  buildBatchPrompt,
  parseAnswer,
  parseBatchAnswer,
  type BatchItem,
  type Diagnostic,
} from './prompts.ts'
import { sourceSnippet } from './sources.ts'

export class FatalError extends Error {}

function effortTimeoutScale(effort = '') {
  const value = effort.trim().toLowerCase()
  if (/(?:^|[^a-z])(?:xhigh|extra[-_ ]?high|max)(?:$|[^a-z])/.test(value))
    return 3
  if (/(?:^|[^a-z])high(?:$|[^a-z])/.test(value)) return 2
  if (/(?:^|[^a-z])(?:medium|med)(?:$|[^a-z])/.test(value)) return 1.5
  return 1
}

export function promptTimeout(count: number, effort?: string) {
  return Math.round(
    (60_000 + 20_000 * Math.max(0, count - 1)) * effortTimeoutScale(effort),
  )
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
  effort?: string,
): Promise<Map<number, Answer>> {
  const local = batch.map(({ prompt }, index) => ({ id: index + 1, prompt }))
  let answer: string
  try {
    answer = await request(
      buildBatchPrompt(local),
      signal,
      onUsage,
      promptTimeout(batch.length, effort),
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
  effort?: string,
): Promise<Answer> {
  for (let attempt = 1; ; attempt++) {
    let answer: string
    try {
      answer = await request(prompt, signal, onUsage, promptTimeout(1, effort))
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
  diagnostics: ReadonlyMap<string, Diagnostic>
  effort?: string
  russian?: boolean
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
  effort,
  russian,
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
  let fatalError: FatalError | undefined
  // Main aborts via AcpClient.onClose before pending calls reject; keep fatalError for direct callers.
  const stopOnFatal = (error: unknown) => {
    if (signal.aborted) return true
    if (error instanceof FatalError) {
      fatalError ??= error
      abort()
      return true
    }
    return false
  }

  let next = 0
  const runBatch = async () => {
    const start = next
    const end = Math.min(start + batchSize, rows.length)
    next = end
    const batch: BatchItem[] = []
    for (let id = start; id < end; id++) updateRow(id, { status: 'running' })
    for (let id = start; id < end && !signal.aborted; id++) {
      const row = rows[id]
      try {
        row.snippet = await sourceSnippet(root, row, diagnostics, signal)
        batch.push({
          id,
          prompt: buildPrompt(row, row.snippet, diagnostics, russian),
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
        ? await triageBatch(request, batch, signal, onUsage, effort)
        : new Map()
    } catch (error) {
      if (!stopOnFatal(error)) for (const { id } of batch) fail(id, error)
      return
    }
    if (signal.aborted) return
    for (const [id, answer] of answers)
      updateRow(id, { status: 'done', answer })
    for (const { id, prompt } of batch) {
      if (signal.aborted) return
      if (answers.has(id)) continue
      try {
        const answer = await triage(request, prompt, signal, onUsage, effort)
        if (!signal.aborted) updateRow(id, { status: 'done', answer })
      } catch (error) {
        if (stopOnFatal(error)) return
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
    if (fatalError) throw fatalError
  } finally {
    if (signal.aborted) {
      rows.forEach((row, index) => {
        if (row.status === 'pending' || row.status === 'running')
          updateRow(index, { status: 'stopped' })
      })
    }
  }
}
