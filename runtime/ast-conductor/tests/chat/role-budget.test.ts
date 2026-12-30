import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { parseRoleBudgets, roleBudgetStatus } from '../../packages/conductor/src/chat/role-budget.js'
import { SessionPool } from '../../packages/conductor/src/chat/session-pool.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'), 'utf8',
)))
const chatId = 'budget'
const role = 'cto'
const hard = { AST_ROLE_TOKEN_BUDGETS: '{"cto":10}', AST_BUDGET_MODE: 'hard' }
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function harness(env: Record<string, string> = hard) {
  const workspace = mkdtempSync(join(tmpdir(), 'ast-budget-'))
  const runtime = createFakeDshRuntime()
  const pool = new SessionPool({
    manifest, defaultWorkspace: workspace, idleTtlMs: 0,
    dsh: { sessionFactory: runtime.factory, env: { AST_BUDGET_MODE: '', ...env } },
  })
  cleanups.push(async () => {
    await pool.shutdown()
    rmSync(workspace, { recursive: true, force: true })
  })
  return { pool, runtime }
}

describe('role budgets', () => {
  it('uses the same role threshold for notices and blocking, defaulting to soft', () => {
    const budgets = parseRoleBudgets({ AST_ROLE_TOKEN_BUDGETS: '{"cto":10,"project:qa":30}' })
    expect(budgets.mode).toBe('soft')
    expect(roleBudgetStatus('ceo', 91, budgets)).toBeUndefined()
    expect(roleBudgetStatus('constructor', 91, budgets)).toBeUndefined()
    expect(roleBudgetStatus('project:qa', 29, budgets)).toMatchObject({ reached: false, blocked: false })
    expect(roleBudgetStatus(role, 10, budgets)).toEqual({
      role, used: 10, limit: 10, mode: 'soft', reached: true, blocked: false,
    })
    expect(roleBudgetStatus(role, 11, parseRoleBudgets(hard))).toMatchObject({ reached: true, blocked: true })
    expect(roleBudgetStatus(role, 99, parseRoleBudgets({}))).toBeUndefined()
  })

  it('rejects malformed limits and modes rather than silently losing enforcement', () => {
    for (const raw of ['{', 'null', '[]', '{"":1}', '{"cto":0}', '{"cto":-5}', '{"cto":1.5}', '{"cto":"5"}', '{"cto":1e40}']) {
      expect(() => parseRoleBudgets({ AST_ROLE_TOKEN_BUDGETS: raw })).toThrow(/AST_ROLE_TOKEN_BUDGETS/)
    }
    expect(() => parseRoleBudgets({ AST_BUDGET_MODE: 'blocking' })).toThrow(/AST_BUDGET_MODE/)
  })

  it('rechecks queued prompts after draining prior usage, leaving in-flight work and other roles/chats alone', async () => {
    const { pool, runtime } = harness()
    const ready = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    runtime.setBehavior(role, async ({ emit, input }) => {
      ready.resolve()
      await gate.promise
      for (let n = 0; n < 15; n++) emit({ type: 'text', text: 'buffered' })
      emit({ type: 'usage', usage: { inputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 3 } })
      return { text: input }
    })
    const session = await pool.acquire(chatId, role)
    const first = session.prompt('one')
    await ready.promise
    const queued = session.prompt('two')
    gate.resolve()
    await expect(first).resolves.toMatchObject({ text: 'one' })
    await expect(queued).rejects.toMatchObject({
      code: 'AST_ROLE_BUDGET_EXCEEDED', details: { role, used: 10, limit: 10 },
    })
    expect(runtime.sessions[0]?.prompts).toEqual(['one'])
    expect(runtime.sessions[0]?.cancelCount).toBe(0)
    expect(session.isAlive()).toBe(true)
    await (await pool.acquire(chatId, 'ceo')).prompt('unrelated')
    await (await pool.acquire('other-chat', role)).prompt('independent')
    expect(pool.usage(chatId).roles[role]?.requests).toBe(1)
  })

  it('restores foreground counters once and never adds the same snapshot after another prompt', async () => {
    const { pool: previous } = harness()
    previous.recordUsage(chatId, role, { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } })
    previous.recordUsage(chatId, role, { type: 'context', model: 'normal', contextWindow: 8192 })
    const snapshot = previous.usage(chatId)
    const { pool, runtime } = harness()
    pool.restoreUsage(chatId, snapshot)
    pool.restoreUsage(chatId, snapshot)
    expect(pool.usage(chatId)).toEqual(snapshot)
    runtime.setBehavior(role, ({ emit }) => {
      emit({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 3 } })
    })
    await (await pool.acquire(chatId, role)).prompt('finish')
    pool.restoreUsage(chatId, snapshot)
    expect(pool.usage(chatId).roles[role]).toMatchObject({ requests: 2, totalTokens: 10, model: 'normal' })
    expect(snapshot.roles[role]?.totalTokens).toBe(7)
    await expect(pool.acquire(chatId, role)).rejects.toMatchObject({ code: 'AST_ROLE_BUDGET_EXCEEDED' })
    const resumed = harness()
    resumed.pool.restoreUsage(chatId, pool.usage(chatId))
    await expect(resumed.pool.acquire(chatId, role)).rejects.toMatchObject({ code: 'AST_ROLE_BUDGET_EXCEEDED' })
    expect(resumed.runtime.sessions).toHaveLength(0)
  })

  it('allows work beyond a soft limit without a hidden prompt or guessed tokens', async () => {
    const { pool, runtime } = harness({ AST_ROLE_TOKEN_BUDGETS: hard.AST_ROLE_TOKEN_BUDGETS })
    pool.recordUsage(chatId, role, { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 10 } })
    await (await pool.acquire(chatId, role)).prompt('visible')
    expect(runtime.sessions[0]?.prompts).toEqual(['visible'])
    expect(pool.usage(chatId).totals).toMatchObject({ requests: 1, totalTokens: 10 })
  })
})
