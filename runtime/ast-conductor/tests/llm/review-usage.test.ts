import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { createChatClient } from '../../packages/conductor/src/llm/client.js'
import { normalizeUsage, type ModelUsage } from '../../packages/conductor/src/llm/usage.js'
import { SessionStore } from '../../packages/cli/src/sessions/store.js'

const counts = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150,
  prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 15 } }

describe('review cost accounting', () => {
  it('never charges cached or reasoning tokens twice and distinguishes missing usage', () => {
    expect(normalizeUsage(counts)).toEqual({ inputTokens: 30, cacheReadTokens: 90, outputTokens: 30, reasoningTokens: 15, totalTokens: 150 })
    expect(normalizeUsage({ ...counts, prompt_tokens_details: undefined, prompt_cache_hit_tokens: 100 })).toMatchObject({ inputTokens: 20, cacheReadTokens: 100 })
    expect(normalizeUsage(undefined)).toBeNull()
    expect(normalizeUsage({ ...counts, completion_tokens: -1 })).toBeNull()
    expect(normalizeUsage({ ...counts, prompt_tokens_details: { cached_tokens: 800 } })).toBeNull()
  })

  it('counts actual attempts, including invalid model output and a response without usage', async () => {
    let attempt = 0
    const bill: (ModelUsage | null)[] = []
    const client = createChatClient({
      env: { DEMO_KEY: 'test' }, baseURL: 'https://example.invalid/v1', apiKeyEnv: 'DEMO_KEY', defaultModel: 'demo',
      fetch: async () => {
        const first = attempt++ === 0
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({
          usage: first ? counts : undefined, choices: [{ message: { content: first ? 'bad' : '{}' } }],
        }) }
      },
    })
    await client.completeStructured({ messages: [{ role: 'user', content: 'test' }], schema: { type: 'object' },
      schemaName: 'review', onUsage: (usage, model) => { expect(model).toBe('demo'); bill.push(usage) } })
    expect(bill).toEqual([normalizeUsage(counts), null])
  })

  it('persists a late review across a stale UI save, resume, and a subsequent unreported request', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ast-token-review-'))
    try {
      const store = new SessionStore(dir)
      const session = store.save(store.create({ mode: 'live' }))
      store.recordReview(session.id, normalizeUsage(counts), 'demo', { AST_REVIEW_USD_PER_MTOK: '{"demo":{"input":1,"cached":0.1,"output":2}}' })
      store.save({ ...session, activeAgent: 'pe' })
      const later = new SessionStore(dir)
      const restored = later.load(session.id).session
      expect(restored.activeAgent).toBe('pe')
      expect(restored.reviewUsage).toMatchObject({ totalTokens: 150, requests: 1, unreported: 0, priced: 1 })
      expect(restored.reviewUsage?.estimatedUsd).toBeCloseTo(0.000099, 8)
      expect(later.reviewUsage(session.id)).toEqual(restored.reviewUsage)
      later.save({ ...session, activeAgent: 'cto' })
      expect(later.load(session.id).session.reviewUsage).toEqual(restored.reviewUsage)
      later.recordReview(session.id, null, 'demo', {})
      expect(later.load(session.id).session.reviewUsage).toMatchObject({ totalTokens: 150, requests: 2, unreported: 1 })
      expect(later.load(session.id).session.usage).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
