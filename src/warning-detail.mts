import { highlightJava, type JavaState } from './highlight.mts'
import type { Answer, Row as TriageRow } from './reports.ts'
const detail = document.querySelector<HTMLElement>('#detail')

let detailIndex = -2
let detailKey = ''

export const locationText = (row: TriageRow) => `${row.file}:${row.line}`
const statusLabels: Record<TriageRow['status'], string> = {
  pending: 'not assessed',
  running: 'running',
  done: 'done',
  error: 'failed',
  stopped: 'stopped',
}
const verdictExplanations: Record<
  Answer['verdict'],
  [english: string, russian: string]
> = {
  bug: [
    'Likely a real defect: the model found input or state where this code misbehaves.',
    'Похоже на реальный дефект: модель нашла входные данные или состояние, при которых код работает неправильно.',
  ],
  false_positive: [
    'Likely a false positive: the model found why this warning does not apply.',
    'Похоже на ложное срабатывание: модель нашла причину, по которой предупреждение к этому коду не относится.',
  ],
  note: [
    'A remark: the described behavior is correct as written. Whether to keep it is the owner\u2019s call.',
    'Замечание: поведение в указанных строках корректно. Оставлять код как есть — решение владельца.',
  ],
  unsure: [
    'Not enough context to confirm or rule out a real defect.',
    'Недостаточно контекста, чтобы подтвердить или исключить реальный дефект.',
  ],
}
const statusExplanations: Record<TriageRow['status'], string> = {
  pending: 'Waiting to be triaged.',
  running: 'The model is analyzing this warning now.',
  stopped: 'Triage stopped before this warning was assessed.',
  done: 'The model returned no assessment for this warning.',
  error:
    'This warning could not be processed, so no model verdict is available. This is a processing failure, not an assessment of the code.',
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export const verdictLabel = (verdict: string) =>
  verdict === 'false_positive' ? 'FP' : verdict

const gutter = /^(?:>>| {2}) \d+ \| /

function codeBlock(snippet: string, file: string) {
  const pre = element('pre')
  let state: JavaState = 'code'
  let java = /\.java$/i.test(file)
  for (const line of snippet.split('\n')) {
    const span = element('span', line.startsWith('>>') ? 'target' : '')
    const head = gutter.exec(line)
    if (head) {
      span.append(element('span', 'gutter', head[0]))
      const code = line.slice(head[0].length)
      if (java) {
        const highlighted = highlightJava(code, state)
        state = highlighted.state
        for (const token of highlighted.tokens)
          span.append(
            element('span', token.kind && `tok-${token.kind}`, token.text),
          )
      } else span.append(code)
    } else {
      state = 'code'
      if (line.startsWith('Related position: '))
        java = /\.java:\d+$/i.test(line)
      else if (
        /^(?:Candidate declaration|Candidate caller \(.*\)|Base declaration): /.test(
          line,
        )
      )
        java = /\.java$/i.test(line)
      span.append(element('span', 'src-meta', line))
    }
    pre.append(span)
  }
  return pre
}

export function assessment(row: TriageRow) {
  const verdict = row.answer?.verdict
  return verdict
    ? { className: verdict, text: verdictLabel(verdict) }
    : { className: row.status, text: statusLabels[row.status] }
}

export function renderDetail(
  selected: number,
  row: TriageRow | undefined,
  root: string | null,
  saved: boolean,
  busy: boolean,
  russian = false,
) {
  if (!detail) return
  const key = row ? JSON.stringify([row, root, saved, russian]) : 'empty'
  if (selected === detailIndex && key === detailKey) return
  const scroll = selected === detailIndex ? detail.scrollTop : 0
  detailIndex = selected
  detailKey = key

  detail.hidden = !row
  if (!row) {
    detail.replaceChildren()
    return
  }

  const verdict = assessment(row)
  const title = element('h2')
  title.append(
    element('span', `badge ${verdict.className}`, verdict.text),
    document.createTextNode(` ${row.code} · level ${row.level}`),
  )

  const meta = element('dl', 'meta')
  const define = (term: string, value: string) =>
    meta.append(element('dt', '', term), element('dd', '', value))
  define('Location', locationText(row))
  if (row.answer) define('Model confidence', row.answer.confidence)

  const context = row.snippet
    ? codeBlock(row.snippet, row.file)
    : element(
        'p',
        '',
        row.status === 'pending' || row.status === 'running'
          ? 'The source context has not been loaded yet.'
          : 'The source context is unavailable.',
      )

  if (saved && !row.snippet)
    context.textContent = 'Source code was not included in this export.'
  if (!saved && !busy && root && row.status === 'pending') {
    const index = selected
    void window.triage
      .context(index)
      .then((snippet) => {
        if (!snippet) return
        context.replaceWith(codeBlock(snippet, row.file))
      })
      .catch(() => {
        context.textContent = 'Source context is unavailable in this folder.'
      })
  }
  const nodes: Node[] = [title, element('p', '', row.message), meta]
  nodes.push(element('h3', '', 'Code context'), context)
  nodes.push(
    element(
      'h3',
      '',
      row.status === 'error' && !row.answer
        ? 'Processing failure'
        : 'Model assessment',
    ),
  )
  if (row.answer) {
    const answerVerdict = row.answer.verdict
    const block = element('div', 'verdict-block')
    block.dataset.verdict = answerVerdict
    block.append(
      element('p', '', verdictExplanations[answerVerdict][russian ? 1 : 0]),
      element(
        'p',
        'reason',
        answerVerdict === 'unsure'
          ? `${russian ? 'Чего не хватает' : 'What is missing'}: ${row.answer.reason}`
          : row.answer.reason,
      ),
    )
    if (row.answer.reasoning) {
      const chain = element('details', 'reasoning-chain')
      chain.open = true
      chain.append(
        element(
          'summary',
          '',
          russian ? 'Цепочка рассуждений' : 'Reasoning chain',
        ),
        element('div', 'reasoning-steps', row.answer.reasoning),
      )
      block.append(chain)
    }
    nodes.push(block)
  } else if (row.status === 'error') {
    nodes.push(element('p', '', statusExplanations.error))
    nodes.push(
      element('p', 'error', row.error ?? 'No error details were reported.'),
    )
  } else {
    nodes.push(element('p', '', statusExplanations[row.status]))
  }

  if (row.positions.length > 1) {
    nodes.push(element('h3', '', 'Analyzer positions'))
    const list = element('ul')
    for (const position of row.positions) {
      const primary = position.file === row.file && position.line === row.line
      list.append(
        element(
          'li',
          '',
          `${position.file}:${position.line}${primary ? ' (primary)' : ''}`,
        ),
      )
    }
    nodes.push(list)
  }

  detail.replaceChildren(...nodes)
  detail.scrollTop = scroll
}
