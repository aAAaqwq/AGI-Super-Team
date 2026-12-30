import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { createConductor, type Conductor } from '../../packages/conductor/src/index.js'
import { validateAstDelegateArguments } from '../../packages/conductor/src/delegate/schema.js'
import { PolicyGuard, type PolicyRequest } from '../../packages/conductor/src/policy/guard.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { callAstDelegate, createFakeDshRuntime, type McpToolCallOutcome } from '../helpers/fake-dsh.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'), 'utf8',
)))
const primary = 'cto'
const brief = '整理三条术语的定义'
const simple = { primary, brief, complexity: 'simple' }
const chatId = 'simple-routing'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function harness(config: {
  simpleModel?: string
  roleModels?: Record<string, string>
  schedulerModel?: string
  policyGuard?: PolicyGuard
  env?: Record<string, string>
} = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'ast-simple-'))
  const runtime = createFakeDshRuntime()
  const modelConfig = {
    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE_API_KEY', defaultModel: 'quality',
    roleModels: config.roleModels ?? {},
  }
  const conductor = createConductor({
    manifest, executor: new MockExecutor(), runRoot: join(workspace, 'runs'), workspace,
    model: config.schedulerModel ?? modelConfig.defaultModel,
    policyGuard: config.policyGuard,
    chat: {
      idleTtlMs: 0, delegateServer: { port: 0 },
      dsh: {
        modelConfig, sessionFactory: runtime.factory,
        env: {
          AST_SIMPLE_MODEL: config.simpleModel ?? ' lite ', AST_ROLE_TOKEN_BUDGETS: '', AST_BUDGET_MODE: '',
          ...config.env,
        },
      },
    },
  })
  cleanups.push(async () => {
    await conductor.shutdown()
    rmSync(workspace, { recursive: true, force: true })
  })
  const outcomes: McpToolCallOutcome[] = []
  const run = async (args: unknown, options: Partial<Parameters<Conductor['chatTurn']>[0]> = {}) => {
    runtime.setBehavior('ceo', async ({ options: launch }) => {
      outcomes.push(await callAstDelegate(launch, args))
      return { text: 'done' }
    })
    return conductor.chatTurn({ chatId, message: 'go', ...options }).result
  }
  return { runtime, run, outcomes, conductor }
}

describe('opt-in delegate complexity', () => {
  it('accepts only the declared optional hints, without changing the routing contract', () => {
    for (const complexity of ['simple', 'standard', 'complex']) {
      const value = validateAstDelegateArguments(manifest, { ...simple, complexity })
      expect(value).toMatchObject({ ok: true, args: { complexity } })
      if (value.ok) expect(value.decision).not.toHaveProperty('complexity')
    }
    for (const complexity of ['easy', 'SIMPLE', '', 1, null, ['simple']]) {
      expect(validateAstDelegateArguments(manifest, { ...simple, complexity })).toMatchObject({
        ok: false, code: 'AST_SCHEMA_INVALID', errors: [{ field: 'complexity' }],
      })
    }
  })

  it('isolates a simple task from existing and subsequent normal work without changing permissions or usage', async () => {
    const { runtime, run, outcomes } = harness()
    runtime.setBehavior(primary, ({ emit }) => {
      emit({ type: 'usage', usage: { inputTokens: 4, outputTokens: 6 } })
      return { text: 'ok' }
    })
    const first = await run({ primary, brief }, { permissionMode: 'read-only' })
    const temporary = await run(simple)
    const last = await run({ ...simple, complexity: 'complex' })
    expect(outcomes.map((outcome) => outcome.isError)).toEqual([false, false, false])
    const roles = runtime.sessions.filter((session) => session.roleId === primary)
    expect(roles).toHaveLength(2)
    const [normal, isolated] = roles
    expect(normal?.prompts).toHaveLength(2)
    expect(normal?.isClosed).toBe(false)
    expect(isolated?.options).toMatchObject({ model: 'lite', permissionMode: 'read-only', resume: false })
    expect(isolated?.options.delegateMcp).toBeUndefined()
    expect(isolated?.sessionId).not.toBe(normal?.sessionId)
    expect(isolated?.isClosed).toBe(true)
    expect(temporary.agentSessions).toEqual(first.agentSessions)
    expect(last.agentSessions).toEqual(first.agentSessions)
    expect(last.usage?.roles[primary]).toMatchObject({ totalTokens: 30, requests: 3 })
  })

  it('never persists the simple route as the first binding and keeps a failed task disposable', async () => {
    const { runtime, run, outcomes } = harness()
    runtime.setBehavior(primary, () => { throw new Error('fixture failure') })
    const failed = await run(simple)
    expect(outcomes[0]?.isError).toBe(true)
    expect(failed.agentSessions[primary]).toBeUndefined()
    const isolated = runtime.sessions.find((session) => session.roleId === primary)
    expect(isolated?.isClosed).toBe(true)
    runtime.setBehavior(primary, () => ({ text: 'ok' }))
    const normal = await run({ primary, brief })
    expect(normal.agentSessions[primary]).toBeTruthy()
    expect(normal.agentSessions[primary]).not.toBe(isolated?.sessionId)
    expect(runtime.optionsLog.at(-1)?.model).toBeUndefined()
  })

  it('keeps uncertain, multi-role and governor-reviewed work on normal routes even if marked simple', async () => {
    const { run, runtime } = harness()
    for (const args of [
      { ...simple, assumption: '可能需要确认' }, { ...simple, supporting: ['cpo'] },
      { ...simple, intent: 'security' }, { ...simple, primary: 'governor' },
      { ...simple, complexity: 'standard' }, { primary, brief: 'simple easy task' },
    ]) {
      const result = await run(args)
      expect(result.delegations).toHaveLength(1)
    }
    expect(runtime.sessions.find((s) => s.roleId === 'governor')?.prompts).toHaveLength(2)
    expect(runtime.sessions.find((s) => s.roleId === primary)?.prompts).toHaveLength(5)
    expect(runtime.optionsLog.some((options) => options.model === 'lite')).toBe(false)
  })

  it.each([
    { config: { simpleModel: '  ' }, model: undefined },
    { config: { roleModels: { cto: 'chosen' } }, model: undefined },
    { config: {}, model: 'quality' },
    { config: { schedulerModel: 'pinned' }, model: undefined },
  ])('respects explicit routes and disabled opt-in: %j', async ({ config, model }) => {
    const { run, runtime, outcomes } = harness(config)
    await run(simple, model ? { model } : {})
    expect(outcomes[0]?.isError).toBe(false)
    const options = runtime.optionsLog.find((launch) => launch.roleId === primary)
    expect(options).toBeDefined()
    const selected = options?.model ?? options?.modelConfig.roleModels?.[primary] ?? options?.modelConfig.defaultModel
    expect(selected).toBe(model ?? config.roleModels?.cto ?? config.schedulerModel ?? 'quality')
  })

  it.each(['ask', 'deny', 'allow'])('routes only on an affirmative model policy decision: %s', async (decision) => {
    class Guard extends PolicyGuard {
      override evaluate(request: PolicyRequest) {
        if (request.action === 'model' && decision === 'ask') return super.evaluate({ ...request, irreversible: true })
        return super.evaluate(request)
      }
    }
    const models = decision === 'deny' ? ['quality'] : ['quality', 'lite']
    const policyGuard = new Guard(manifest, { allowedModels: { cto: models } })
    const { run, runtime, outcomes } = harness({ policyGuard })
    const result = await run(simple)
    expect(outcomes[0]?.isError).toBe(false)
    const session = runtime.sessions.find((s) => s.roleId === primary)
    expect(session?.prompts).toHaveLength(1)
    expect(session?.options.model).toBe(decision === 'allow' ? 'lite' : undefined)
    expect(result.agentSessions[primary]).toBe(decision === 'allow' ? undefined : session?.sessionId)
  })

  it('sends just one verbatim copy of a long brief without losing constraints or upstream review inputs', async () => {
    const { run, runtime } = harness()
    const longBrief = '字面 $& $` 约束\n' + 'abc123'.repeat(2000) + '\n精确结尾'
    runtime.setBehavior(primary, () => ({ text: 'upstream proof xyz' }))
    await run({ primary, brief: longBrief, intent: 'security' })
    for (const role of [primary, 'governor']) {
      const prompt = runtime.sessions.find((session) => session.roleId === role)?.prompts[0] ?? ''
      expect(prompt.split(longBrief)).toHaveLength(2)
      expect(prompt).toContain('## Boundaries')
      expect(prompt).toContain('## Acceptance')
      expect(prompt).toContain('## Allowed sources')
      if (role === 'governor') expect(prompt).toContain('upstream proof xyz')
    }
  })

  it('serializes the same role across isolated and normal routes before enforcing hard budgets', async () => {
    const { conductor, runtime } = harness({ env: { AST_ROLE_TOKEN_BUDGETS: '{"cto":5}', AST_BUDGET_MODE: 'hard' } })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const calls: McpToolCallOutcome[] = []
    runtime.onStart = (options) => {
      if (options.roleId === primary && options.model !== 'lite') queued.resolve()
    }
    runtime.setBehavior(primary, async ({ emit, options }) => {
      if (options.model === 'lite') {
        started.resolve()
        await finish.promise
      }
      emit({ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
      return { text: 'ok' }
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      const first = callAstDelegate(options, simple)
      await Promise.race([started.promise, first])
      const next = callAstDelegate(options, { primary, brief })
      await Promise.race([queued.promise, next])
      await new Promise<void>((resolve) => setImmediate(resolve))
      finish.resolve()
      calls.push(...await Promise.all([first, next]))
      return { text: 'done' }
    })
    await conductor.chatTurn({ chatId, message: 'parallel' }).result
    expect(runtime.sessions.filter((s) => s.roleId === primary)).toHaveLength(2)
    expect(calls.map((outcome) => outcome.isError)).toEqual([false, true])
    expect(runtime.sessions.filter((s) => s.roleId === primary).flatMap((s) => s.prompts)).toHaveLength(1)
  })

  it('charges the isolated task to the same role and rejects a later hard-budget delegation before prompting', async () => {
    const { run, runtime, outcomes } = harness({ env: { AST_ROLE_TOKEN_BUDGETS: '{"cto":5}', AST_BUDGET_MODE: 'hard' } })
    runtime.setBehavior(primary, ({ emit }) => {
      emit({ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
      return { text: 'ok' }
    })
    await run(simple)
    await run({ primary, brief })
    expect(outcomes.map((outcome) => outcome.isError)).toEqual([false, true])
    expect(runtime.sessions.filter((s) => s.roleId === primary).flatMap((s) => s.prompts)).toHaveLength(1)
  })
})
