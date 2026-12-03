import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { object, validateAnswer, type Warning, type Answer } from './reports.ts'

export type JavaContext =
  | 'block'
  | 'method'
  | 'type'
  | 'parameter'
  | 'override'
  | 'calls'
  | 'origin'
  | 'field'
  | 'result'
  | 'comment'
export type Diagnostic = { context: JavaContext; hint: string }

export function loadDiagnostics(appRoot: string): Map<string, Diagnostic> {
  const guide = readFileSync(join(appRoot, 'DIAGNOSTICS.md'), 'utf8')
  const cards = new Map<string, Diagnostic>()
  for (const section of guide.split(/^## /m).slice(1)) {
    const newline = section.indexOf('\n')
    const code = section.slice(0, newline).trim()
    const card =
      /^Context: (block|method|type|parameter|override|calls|origin|field|result|comment)\r?\n\s*([\s\S]+)$/.exec(
        section.slice(newline + 1).trim(),
      )
    if (
      !/^V\d+$/.test(code) ||
      newline < 0 ||
      !card ||
      !card[2].trim() ||
      cards.has(code)
    ) {
      throw new Error(`Invalid diagnostic card in DIAGNOSTICS.md: ${code}`)
    }
    cards.set(code, { context: card[1] as JavaContext, hint: card[2].trim() })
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
  diagnostics: ReadonlyMap<string, Diagnostic>,
  russian = false,
): string {
  const diagnostic =
    diagnostics.get(warning.code.trim().toUpperCase())?.hint ??
    uncataloguedDiagnostic
  return [
    ...(russian
      ? [
          'Write the "reason" and "reasoning" in Russian. Keep JSON keys, verdicts and confidence values in English.',
        ]
      : []),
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
    'Triage each warning independently. Reply ONLY with a JSON array: [{"id": <n>, "verdict": ..., "confidence": ..., "reason": ..., "reasoning": "<3-6 numbered steps in one string>"}, ...]. Use the id from each section.',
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

export const triageInstructions = `You triage PVS-Studio static analyzer warnings. Infer the programming language from the file path and code, and apply its semantics. Check whether the cited line refutes the analyzer's claim first: if it does (e.g. no fractional part is lost because the index is even), answer false_positive, not note. Otherwise decide: bug (the code misbehaves for some reachable input: name the triggering condition and cite file:line), false_positive (a specific line or contract refutes the analyzer's claim itself: cite file:line and what it missed), note (the analyzer's observation is correct and the supplied code or contract shows why the behavior is correct in the reported case: cite file:line and explain what establishes that), unsure (a concrete missing fact could change the assessment of the reported behavior). Never return wont_fix. Related analyzer positions may point at other files; a bug can span them. Judge bug independently of intent: intentional code that still violates a requirement is a bug. For unsure, name exactly one concrete missing fact (a caller, a contract, an input range) that could change the verdict, explain how, and say where to check it. Omitted lines and unavailable declarations are unknown. A candidate with the same name may be a different overload or receiver. Require evidence for the named symbol on the reported path. Use only the supplied excerpts and do not invoke tools. Reply ONLY with JSON. For a single warning, return {"verdict": "bug"|"false_positive"|"note"|"unsure", "confidence": "low"|"medium"|"high", "reason": "<1-3 sentences citing file:line and justifying the verdict using the criteria above>", "reasoning": "<3-6 numbered steps as one string, not an array; separate steps with newlines; each a short sentence citing file:line where relevant: what the analyzer claims, what the supplied excerpts show, the checks you made, and why they lead to the verdict>"}. For a batch marked with ### id=<n> sections, triage each warning independently and return a JSON array of those objects, each with its section's integer id.`

export function withTriageInstructions(prompt: string): string {
  return `${triageInstructions}\n\n${prompt}`
}
