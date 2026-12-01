import { object, type Usage } from './reports.ts'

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
