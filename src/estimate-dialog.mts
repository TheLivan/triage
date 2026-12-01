const byId = (id: string) => document.getElementById(id)!
export const estimateDialog =
  document.querySelector<HTMLDialogElement>('#estimate')!
estimateDialog.onclose = () =>
  window.triage.answerEstimate(estimateDialog.returnValue === 'continue')

export function showEstimate({
  billed,
  total,
  tokens,
  cost,
  partialCost,
  partialTokens,
  provider,
  limits,
}: import('./preload.ts').RunEstimate) {
  const compact = new Intl.NumberFormat('en', {
    notation: 'compact',
    maximumFractionDigits: 2,
  })
  byId('estimate-title').textContent =
    `Triage all ${total.toLocaleString('en')} warnings?`
  byId('estimate-sample').textContent =
    `Full-run estimate based on ${billed} sampled warning${billed === 1 ? '' : 's'}.`
  byId('estimate-input').textContent = tokens
    ? compact.format(tokens.input + tokens.cacheRead + tokens.cacheWrite)
    : 'Unavailable'
  byId('estimate-output').textContent = tokens
    ? compact.format(tokens.output)
    : 'Unavailable'
  byId('estimate-cost').textContent =
    cost === undefined
      ? 'Unavailable'
      : cost === 0
        ? '$0'
        : cost < 0.0001
          ? '< $0.0001'
          : `$${cost.toFixed(4)}`
  byId('estimate-notes').textContent = [
    partialTokens && 'Token counts are partial.',
    partialCost && 'Cost data is partial.',
    cost === 0 && 'The CLI reported $0. Check your plan for actual charges.',
  ]
    .filter(Boolean)
    .join(' ')
  byId('estimate-quota').hidden = !provider
  byId('quota-title').textContent = `${provider} quota`
  const go = provider === 'OpenCode Go'
  byId('quota-needed').hidden = !go
  const body = document.querySelector<HTMLTableSectionElement>('#quota-rows')!
  body.closest('table')!.hidden = !limits.length
  body.replaceChildren()
  for (const { label, left, estimate } of limits) {
    const row = body.insertRow()
    row.insertCell().textContent = label
    row.insertCell().textContent = `${left}%`
    if (go) row.insertCell().textContent = estimate ?? 'Unavailable'
  }
  byId('quota-note').textContent = !limits.length
    ? 'Quota data unavailable.'
    : go
      ? [
          'Remaining use assumes up-to-date, whole-percent counters.',
          limits.some((limit) => limit.estimate?.startsWith('<')) &&
            'A < value is an upper bound because the sample used less than 1%.',
        ]
          .filter(Boolean)
          .join(' ')
      : ''
  estimateDialog.returnValue = 'cancel'
  estimateDialog.showModal()
}
