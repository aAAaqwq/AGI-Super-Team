export interface ModelUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

export interface ReviewUsage extends ModelUsage {
  readonly requests: number
  readonly unreported: number
  readonly priced: number
  readonly estimatedUsd: number
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** OpenAI cache hits are part of prompt_tokens, and reasoning is part of completion_tokens. */
export function normalizeUsage(value: unknown): ModelUsage | null {
  if (!object(value)) return null
  const prompt = value.prompt_tokens
  const output = value.completion_tokens
  if (!count(prompt) || !count(output)) return null
  const cached = (object(value.prompt_tokens_details) ? value.prompt_tokens_details.cached_tokens : undefined)
    ?? value.prompt_cache_hit_tokens ?? 0
  const reasoning = (object(value.completion_tokens_details) ? value.completion_tokens_details.reasoning_tokens : undefined) ?? 0
  const total = value.total_tokens ?? prompt + output
  if (!count(cached) || cached > prompt || !count(reasoning) || reasoning > output || !count(total) || total < prompt + output) return null
  return { inputTokens: prompt - cached, outputTokens: output, cacheReadTokens: cached, reasoningTokens: reasoning, totalTokens: total }
}

function estimate(usage: ModelUsage, model: string, rates: string | undefined): number | undefined {
  if (!rates || usage.totalTokens !== usage.inputTokens + usage.cacheReadTokens + usage.outputTokens) return
  let table: unknown
  try { table = JSON.parse(rates) } catch { return }
  const row = object(table) ? table[model] : undefined
  if (!object(row)) return
  const price = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
  if (!price(row.input) || !price(row.output) || !price(row.cached)) return
  const usd = (usage.inputTokens * row.input + usage.outputTokens * row.output + usage.cacheReadTokens * row.cached) / 1e6
  return Number.isFinite(usd) ? usd : undefined
}

export function addReviewUsage(prev: ReviewUsage | undefined, usage: ModelUsage | null, model: string, rates?: string): ReviewUsage {
  const cost = usage ? estimate(usage, model, rates) : undefined
  return {
    requests: (prev?.requests ?? 0) + 1,
    unreported: (prev?.unreported ?? 0) + Number(!usage),
    inputTokens: (prev?.inputTokens ?? 0) + (usage?.inputTokens ?? 0),
    outputTokens: (prev?.outputTokens ?? 0) + (usage?.outputTokens ?? 0),
    cacheReadTokens: (prev?.cacheReadTokens ?? 0) + (usage?.cacheReadTokens ?? 0),
    reasoningTokens: (prev?.reasoningTokens ?? 0) + (usage?.reasoningTokens ?? 0),
    totalTokens: (prev?.totalTokens ?? 0) + (usage?.totalTokens ?? 0),
    priced: (prev?.priced ?? 0) + Number(cost !== undefined),
    estimatedUsd: (prev?.estimatedUsd ?? 0) + (cost ?? 0),
  }
}

export function isReviewUsage(raw: unknown): raw is ReviewUsage {
  if (!object(raw)) return false
  const { requests, unreported, priced, estimatedUsd } = raw
  return count(requests) && count(unreported) && count(priced) && priced + unreported <= requests &&
    typeof estimatedUsd === 'number' && Number.isFinite(estimatedUsd) && estimatedUsd >= 0 &&
    count(raw.inputTokens) && count(raw.outputTokens) && count(raw.cacheReadTokens) && count(raw.reasoningTokens) && count(raw.totalTokens)
}
