import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { DSH_SESSION_ERROR_CODES, DshSessionError, type DshApprovalHandler } from '../../packages/runtime-dsh/src/session.js'
import type { AstModelConfig } from '../../packages/runtime-dsh/src/provider-config.js'
import {
  createConductor,
  type ChatTurnEvent,
  type Conductor,
} from '../../packages/conductor/src/index.js'
import type { AstDelegateStructuredResult } from '../../packages/conductor/src/delegate/result.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import {
  callAstDelegate,
  createFakeDshRuntime,
  type FakeDshRuntime,
  type McpToolCallOutcome,
} from '../helpers/fake-dsh.js'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const modelConfig: AstModelConfig = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'FAKE_API_KEY',
  defaultModel: 'fake-model',
}

const tempDirs: string[] = []
const conductors: Conductor[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface Harness {
  readonly conductor: Conductor
  readonly runRoot: string
  readonly workspace: string
}

function makeHarness(
  runtime: FakeDshRuntime,
  overrides: {
    readonly runRoot?: string
    readonly workspace?: string
    readonly approvalHandler?: DshApprovalHandler
  } = {},
): Harness {
  const workspace = overrides.workspace ?? tempDir('ast-chat-ws-')
  const runRoot = overrides.runRoot ?? join(tempDir('ast-chat-runs-'), 'runs')
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot,
    workspace,
    chat: {
      dsh: {
        modelConfig,
        sessionFactory: runtime.factory,
        initProfile: false,
        ...(overrides.approvalHandler !== undefined ? { approvalHandler: overrides.approvalHandler } : {}),
      },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { conductor, runRoot, workspace }
}

async function collect(source: AsyncIterable<ChatTurnEvent>): Promise<ChatTurnEvent[]> {
  const events: ChatTurnEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

async function runTurn(
  conductor: Conductor,
  input: Parameters<Conductor['chatTurn']>[0],
): Promise<{ result: Awaited<ReturnType<Conductor['chatTurn']>['result']>; events: ChatTurnEvent[] }> {
  const handle = conductor.chatTurn(input)
  const eventsPromise = collect(handle.events)
  const result = await handle.result
  const events = await eventsPromise
  return { result, events }
}

async function runTurnOutcome(
  conductor: Conductor,
  input: Parameters<Conductor['chatTurn']>[0],
): Promise<
  | { ok: true; result: Awaited<ReturnType<Conductor['chatTurn']>['result']>; events: ChatTurnEvent[] }
  | { ok: false; error: any; events: ChatTurnEvent[] }
> {
  const handle = conductor.chatTurn(input)
  const eventsPromise = collect(handle.events)
  const outcome = await handle.result.then(
    (result) => ({ ok: true as const, result }),
    (error: any) => ({ ok: false as const, error }),
  )
  const events = await eventsPromise
  return { ...outcome, events }
}

afterEach(async () => {
  for (const conductor of conductors.splice(0)) await conductor.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Conductor.chatTurn', () => {
  it('answers directly as CEO without delegation, reuses the session, and wires approvals', async () => {
    const runtime = createFakeDshRuntime()
    const approvalHandler = async (): Promise<'granted'> => 'granted'
    const harness = makeHarness(runtime, { approvalHandler })
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({ type: 'text', text: `CEO 回答：${input}` })
      return { text: `CEO 回答：${input}` }
    })

    const first = await runTurn(harness.conductor, {
      chatId: 'chat-simple',
      message: 'hi，what can you do？',
    })

    expect(first.result.status).toBe('succeeded')
    expect(first.result.agent).toBe('ceo')
    expect(first.result.text).toContain('CEO 回答')
    expect(first.result.agents).toEqual(['ceo'])
    expect(first.result.children).toEqual([])
    expect(first.result.delegations).toEqual([])
    expect(first.result.receipt.status).toBe('pending')
    expect(first.result.receipt.agents_invoked).toEqual(['ceo'])
    expect(first.result.receipt.children).toEqual([])
    expect(first.result.agentSessions.ceo).toMatch(/^ast-ceo-/)
    expect(first.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['chat.turn.started', 'text', 'receipt']),
    )
    const chatStarted = first.events.find((event) => event.type === 'chat.turn.started')
    expect(chatStarted).toMatchObject({ chatId: 'chat-simple', agent: 'ceo' })
    expect(first.events.some((event) => event.type === 'delegation.started')).toBe(false)
    expect(first.events.some((event) => event.type === 'tool')).toBe(false)

    const ceoSession = runtime.sessions.find((session) => session.roleId === 'ceo')!
    expect(ceoSession.startCount).toBe(1)
    expect(runtime.optionsLog[0]?.approvalHandler).toBe(approvalHandler)
    expect(runtime.optionsLog[0]?.delegateMcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(runtime.optionsLog[0]?.env?.AST_DELEGATE_TOKEN).toBeTypeOf('string')

    // AC3: the next turn shares the same CEO dsh session.
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({ type: 'text', text: `承接上一轮：${input}` })
      return { text: `承接上一轮：${input}` }
    })
    const second = await runTurn(harness.conductor, {
      chatId: 'chat-simple',
      message: 'yes',
      agentSessions: first.result.agentSessions,
    })
    expect(second.result.status).toBe('succeeded')
    expect(second.result.agentSessions.ceo).toBe(first.result.agentSessions.ceo)
    expect(runtime.sessions.filter((session) => session.roleId === 'ceo')).toHaveLength(1)
    expect(ceoSession.startCount).toBe(1)
    expect(ceoSession.prompts).toEqual(['hi，what can you do？', 'yes'])
    expect(runtime.historyBySessionId.get(ceoSession.sessionId)).toEqual(['hi，what can you do？', 'yes'])
  })

  it('executes ast_delegate into a child run, forwards events, records lineage, and reuses the role session', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    runtime.setBehavior('cto', ({ emit }) => {
      emit({ type: 'text', text: 'CTO 限流方案文档' })
      emit({ type: 'artifact', name: 'design.md', path: 'out/design.md', description: '限流设计' })
      return {
        text: 'CTO full output',
        artifacts: [{ name: 'design.md', path: 'out/design.md' }],
      }
    })
    runtime.setBehavior('cpo', ({ emit }) => {
      emit({ type: 'text', text: 'CPO 产品约束' })
      return { text: 'CPO full output' }
    })
    runtime.setBehavior('ceo', async ({ options, emit }) => {
      const args = {
        brief: '设计一个限流 API 并给出接口定义',
        primary: 'cto',
        supporting: ['cpo'],
        intent: 'api design',
      }
      emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'start', input: args })
      const outcome = await callAstDelegate(options, args)
      outcomes.push(outcome)
      emit({
        type: 'tool',
        name: 'mcp__ast_delegate__ast_delegate',
        phase: 'end',
        output: outcome.content[0] ?? '',
      })
      emit({ type: 'text', text: 'CEO synthesized final answer' })
      return { text: 'CEO synthesized final answer' }
    })

    const turn = await runTurn(harness.conductor, {
      chatId: 'chat-delegate',
      message: '设计一个限流 API 并给出接口定义',
    })

    expect(turn.result.status).toBe('succeeded')
    expect(turn.result.text).toBe('CEO synthesized final answer')
    expect(outcomes).toHaveLength(1)
    const outcome = outcomes[0]!
    expect(outcome.status).toBe(200)
    expect(outcome.isError).toBe(false)
    expect(outcome.content[0]).toContain('委派结果')
    const structured = outcome.structured as AstDelegateStructuredResult
    expect(structured).toMatchObject({
      ok: true,
      passed: true,
      parentRunId: turn.result.runId,
      status: 'succeeded',
      primary: 'cto',
      supporting: ['cpo'],
      governor: null,
      failure: null,
    })
    expect(structured.childRunId).toMatch(/^run-/)
    expect(structured.childRunId).not.toBe(turn.result.runId)
    expect(structured.receipt?.status).toBe('pending')
    expect(structured.agents).toEqual(expect.arrayContaining(['cto', 'cpo']))
    expect(structured.tasks).toHaveLength(2)
    const ctoTask = structured.tasks.find((task) => task.role === 'cto')!
    expect(ctoTask).toMatchObject({ status: 'succeeded', output: 'CTO full output' })
    expect(ctoTask.artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'design.md', path: 'out/design.md' })]),
    )
    expect(structured.tasks.find((task) => task.role === 'cpo')?.output).toBe('CPO full output')

    // Parent turn receipt/result lineage.
    expect(turn.result.children).toEqual([structured.childRunId])
    expect(turn.result.agents).toEqual(expect.arrayContaining(['ceo', 'cto', 'cpo']))
    expect(turn.result.receipt.children).toEqual([structured.childRunId])
    expect(turn.result.receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto', 'cpo']))
    expect(turn.result.delegations).toHaveLength(1)
    expect(turn.result.delegations[0]).toMatchObject({
      childRunId: structured.childRunId,
      status: 'succeeded',
      receiptStatus: 'pending',
      primary: 'cto',
      supporting: ['cpo'],
    })
    const parentReceipt = await harness.conductor.getReceipt(turn.result.runId)
    expect(parentReceipt?.children).toEqual([structured.childRunId])

    // Child run receipt records parent_run_id and its own plan/events.
    const childReceipt = await harness.conductor.getReceipt(structured.childRunId)
    expect(childReceipt).toMatchObject({
      run_id: structured.childRunId,
      parent_run_id: turn.result.runId,
      status: 'pending',
      agents_invoked: expect.arrayContaining(['cto', 'cpo']),
    })
    const childEvents = await collect(harness.conductor.events(structured.childRunId))
    expect(childEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining(['routing', 'plan', 'task.status', 'artifact', 'receipt']),
    )

    // Parent turn event stream includes delegation lifecycle and child task status.
    const startedEvents = turn.events.filter((event) => event.type === 'delegation.started')
    expect(startedEvents).toHaveLength(1)
    expect(startedEvents[0]).toMatchObject({
      childRunId: structured.childRunId,
      fromRole: 'ceo',
      primary: 'cto',
      supporting: ['cpo'],
      children: ['cto', 'cpo'],
      brief: '设计一个限流 API 并给出接口定义',
      teamSize: 2,
    })
    const childTaskStatuses = turn.events.filter(
      (event): event is Extract<ChatTurnEvent, { type: 'task.status' }> =>
        event.type === 'task.status' && event.childRunId === structured.childRunId,
    )
    expect(childTaskStatuses.map((event) => event.role)).toEqual(expect.arrayContaining(['cto', 'cpo']))
    const finished = turn.events.find((event) => event.type === 'delegation.finished')
    expect(finished).toMatchObject({
      childRunId: structured.childRunId,
      status: 'succeeded',
      receiptStatus: 'pending',
      children: expect.arrayContaining(['cto', 'cpo']),
    })
    expect(turn.events.some((event) => event.type === 'text' && event.role === 'ceo')).toBe(true)

    // Persisted turn events rehydrate the new chat/delegation event types.
    const replayed = await collect(harness.conductor.turnEvents(turn.result.runId))
    expect(replayed.map((event) => event.type)).toEqual(
      expect.arrayContaining(['chat.turn.started', 'delegation.started', 'task.status', 'delegation.finished', 'receipt']),
    )
    const replayedStarted = replayed.find((event) => event.type === 'delegation.started')
    expect(replayedStarted).toMatchObject({ childRunId: structured.childRunId, teamSize: 2 })

    // AC10: switching to CTO reuses the same session that performed the delegated work.
    expect(turn.result.agentSessions.cto).toBe(runtime.sessions.find((session) => session.roleId === 'cto')?.sessionId)
    const directCto = await runTurn(harness.conductor, {
      chatId: 'chat-delegate',
      agent: 'cto',
      message: '继续说明限流细节',
      agentSessions: turn.result.agentSessions,
    })
    expect(directCto.result.status).toBe('succeeded')
    expect(directCto.result.agent).toBe('cto')
    const ctoSessions = runtime.sessions.filter((session) => session.roleId === 'cto')
    expect(ctoSessions).toHaveLength(1)
    expect(ctoSessions[0]?.startCount).toBe(1)
    expect(ctoSessions[0]?.prompts).toHaveLength(2)
    expect(ctoSessions[0]?.prompts[1]).toBe('继续说明限流细节')
  })

  it('auto-adds Governor for risky delegations and returns a rejection verdict unchanged', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    runtime.setBehavior('cto', ({ emit }) => {
      emit({ type: 'artifact', name: 'design.md', path: 'out/design.md' })
      return { text: 'CTO release checklist', artifacts: [{ name: 'design.md', path: 'out/design.md' }] }
    })
    runtime.setBehavior('governor', ({ emit }) => {
      emit({
        type: 'tool',
        name: 'governor.review',
        phase: 'end',
        output: {
          schemaVersion: 1,
          decision: 'reject',
          rationale: '证据不足，不能放行',
          reviewedArtifacts: ['design.md'],
          checks: [{ name: 'evidence', passed: false }],
          evidence: [{ kind: 'file', description: 'design', ref: 'design.md' }],
        },
      })
      emit({ type: 'artifact', name: 'governor-review.json', path: 'governor-review.json' })
      return { text: 'Governor rejected release' }
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      outcomes.push(await callAstDelegate(options, { brief: '写发布上线检查清单', primary: 'cto' }))
      return { text: 'CEO 已如实说明 Governor 拒绝' }
    })

    const turn = await runTurn(harness.conductor, {
      chatId: 'chat-governor',
      message: '帮我完成发布上线检查清单',
    })

    expect(turn.result.status).toBe('succeeded')
    const structured = outcomes[0]!.structured as AstDelegateStructuredResult
    expect(structured.status).toBe('succeeded')
    expect(structured.ok).toBe(true)
    expect(structured.passed).toBe(false)
    expect(structured.governor).toMatchObject({ decision: 'reject', rationale: '证据不足，不能放行' })
    expect(structured.tasks.map((task) => task.role)).toEqual(expect.arrayContaining(['cto', 'governor']))

    const childReceipt = await harness.conductor.getReceipt(structured.childRunId)
    expect(childReceipt).toMatchObject({
      status: 'pending',
      parent_run_id: turn.result.runId,
      governor: { decision: 'reject', reviewer: 'governor' },
    })
    expect(childReceipt?.agents_invoked).toEqual(expect.arrayContaining(['cto', 'governor']))
    const finished = turn.events.find((event) => event.type === 'delegation.finished')
    expect(finished).toMatchObject({
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: { decision: 'reject' },
      children: expect.arrayContaining(['cto', 'governor']),
    })
    expect(turn.result.agents).toEqual(expect.arrayContaining(['ceo', 'cto', 'governor']))
  })

  it('supports multiple ast_delegate calls in one turn as independent child runs', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    runtime.setBehavior('cto', () => ({ text: 'CTO output' }))
    runtime.setBehavior('cfo', () => ({ text: 'CFO output' }))
    runtime.setBehavior('ceo', async ({ options }) => {
      outcomes.push(await callAstDelegate(options, { brief: '整理 API 文档', primary: 'cto' }))
      outcomes.push(await callAstDelegate(options, { brief: '整理预算表', primary: 'cfo' }))
      return { text: 'CEO 合并两份结果' }
    })

    const turn = await runTurn(harness.conductor, { chatId: 'chat-multi', message: '同时处理文档和预算' })

    expect(turn.result.status).toBe('succeeded')
    expect(outcomes).toHaveLength(2)
    const first = outcomes[0]!.structured as AstDelegateStructuredResult
    const second = outcomes[1]!.structured as AstDelegateStructuredResult
    expect(first.childRunId).not.toBe(second.childRunId)
    expect(first.parentRunId).toBe(turn.result.runId)
    expect(second.parentRunId).toBe(turn.result.runId)
    expect(turn.result.children).toEqual([first.childRunId, second.childRunId])
    expect(turn.result.receipt.children).toEqual([first.childRunId, second.childRunId])
    expect(turn.result.agents).toEqual(expect.arrayContaining(['ceo', 'cto', 'cfo']))
    expect(turn.events.filter((event) => event.type === 'delegation.started')).toHaveLength(2)
    expect(turn.events.filter((event) => event.type === 'delegation.finished')).toHaveLength(2)
    expect((await harness.conductor.getReceipt(first.childRunId))?.parent_run_id).toBe(turn.result.runId)
    expect((await harness.conductor.getReceipt(second.childRunId))?.parent_run_id).toBe(turn.result.runId)
  })

  it('returns ast_delegate validation errors without creating child runs', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    const max = manifest.hierarchy.recommended_max_threads
    const tooMany = manifest.roles
      .map((role) => role.id)
      .filter((id) => id !== 'ceo' && id !== 'cto')
      .slice(0, max)
    runtime.setBehavior('ceo', async ({ options }) => {
      const invalidArgs: Array<Record<string, unknown>> = [
        { brief: 'x', primary: 'ceo' },
        { brief: 'x', primary: 'cto', supporting: ['cto'] },
        { brief: 'x', primary: 'unknown-role' },
        { brief: 'x', primary: 'cto', team_size: 2 },
        { brief: 'x', primary: 'cto', supporting: ['ceo'] },
        { brief: 'x', primary: 'cto', supporting: tooMany },
      ]
      for (const args of invalidArgs) outcomes.push(await callAstDelegate(options, args))
      return { text: `all ${outcomes.length} invalid` }
    })

    const turn = await runTurn(harness.conductor, { chatId: 'chat-invalid', message: '调用错误的委派' })

    expect(turn.result.status).toBe('succeeded')
    expect(outcomes).toHaveLength(6)
    for (const outcome of outcomes) {
      expect(outcome.isError).toBe(true)
      expect(outcome.content[0]).toContain('委派参数无效')
      expect(outcome.structured).toMatchObject({ ok: false, createdChildRun: false })
      expect(Array.isArray(outcome.structured.errors)).toBe(true)
      expect(AST_CODE(outcome.structured.error.code)).toBe(true)
    }
    expect((outcomes[0]!.structured as any).error.code).toBe('AST_DELEGATION_FORBIDDEN')
    expect((outcomes[2]!.structured as any).error.code).toBe('AST_UNKNOWN_ROLE')
    expect((outcomes[3]!.structured as any).error.code).toBe('AST_SCHEMA_INVALID')
    expect((outcomes[5]!.structured as any).error.code).toBe('AST_DELEGATION_FORBIDDEN')

    expect(turn.result.children).toEqual([])
    expect(turn.result.receipt.children).toEqual([])
    expect(await harness.conductor.listSessions()).toHaveLength(1)
    expect(runtime.sessions.map((session) => session.roleId)).toEqual(['ceo'])
  })

  it('returns child task failures as structured tool results and keeps the turn alive', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    runtime.setBehavior('cto', () => {
      throw new Error('cto model failed')
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      outcomes.push(await callAstDelegate(options, { brief: '整理 API 文档', primary: 'cto' }))
      return { text: 'CEO 如实告知：下级任务失败' }
    })

    const turn = await runTurn(harness.conductor, { chatId: 'chat-child-fail', message: '整理 API 文档' })

    expect(turn.result.status).toBe('succeeded')
    expect(turn.result.text).toBe('CEO 如实告知：下级任务失败')
    const outcome = outcomes[0]!
    expect(outcome.isError).toBe(true)
    const structured = outcome.structured as AstDelegateStructuredResult
    expect(structured).toMatchObject({
      ok: false,
      passed: false,
      status: 'failed',
      failure: { code: 'AST_EXECUTOR_FAILED', message: 'cto model failed' },
    })
    expect(structured.tasks[0]).toMatchObject({
      role: 'cto',
      status: 'failed',
      error: { code: 'AST_EXECUTOR_FAILED', message: 'cto model failed' },
    })
    const childReceipt = await harness.conductor.getReceipt(structured.childRunId)
    expect(childReceipt).toMatchObject({
      status: 'failed',
      parent_run_id: turn.result.runId,
      error: { code: 'AST_EXECUTOR_FAILED', message: 'cto model failed' },
    })
    expect(turn.result.receipt.status).toBe('pending')
    expect(turn.result.children).toEqual([structured.childRunId])
    expect(turn.result.delegations[0]).toMatchObject({
      status: 'failed',
      error: { code: 'AST_EXECUTOR_FAILED', message: 'cto model failed' },
    })
    expect(turn.events.some((event) => event.type === 'error')).toBe(false)
    expect(turn.events.find((event) => event.type === 'delegation.finished')).toMatchObject({
      childRunId: structured.childRunId,
      status: 'failed',
      receiptStatus: 'failed',
      error: { code: 'AST_EXECUTOR_FAILED', message: 'cto model failed' },
    })
  })

  it('surfaces a child role resume failure (with /new guidance) inside the tool result without crashing the turn', async () => {
    const runtime = createFakeDshRuntime()
    runtime.onStart = (options) => {
      if (options.roleId === 'cto' && options.resume === true) {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED,
          `会话无法恢复（session=${options.sessionId}）：not found；请使用 /new 新建会话`,
          { details: { sessionId: options.sessionId, resume: true } },
        )
      }
    }
    const harness = makeHarness(runtime)
    const outcomes: McpToolCallOutcome[] = []
    runtime.setBehavior('ceo', async ({ options }) => {
      outcomes.push(await callAstDelegate(options, { brief: '整理 API 文档', primary: 'cto' }))
      return { text: 'CEO 知悉下级会话无法恢复' }
    })

    const turn = await runTurn(harness.conductor, {
      chatId: 'chat-child-resume',
      agentSessions: { cto: 'ast-cto-gone' },
      message: '整理 API 文档',
    })

    expect(turn.result.status).toBe('succeeded')
    const structured = outcomes[0]!.structured as AstDelegateStructuredResult
    expect(outcomes[0]!.isError).toBe(true)
    expect(structured.status).toBe('failed')
    expect(structured.failure?.code).toBe('AST_EXECUTOR_RESUME_FAILED')
    expect(structured.failure?.message).toContain('/new')
    expect(structured.tasks[0]?.error?.code).toBe('AST_EXECUTOR_RESUME_FAILED')
    expect(outcomes[0]!.content[0]).toContain('/new')
    expect(runtime.optionsLog.some((options) => options.roleId === 'ceo' && options.resume === false)).toBe(true)
    expect(
      runtime.optionsLog.some((options) => options.roleId === 'cto' && options.sessionId === 'ast-cto-gone' && options.resume === true),
    ).toBe(true)
  })

  it('fails loud on CEO resume failure with /new guidance and a failed turn receipt', async () => {
    const runtime = createFakeDshRuntime()
    runtime.onStart = (options) => {
      if (options.resume === true) {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED,
          `会话无法恢复（session=${options.sessionId}）：session "${options.sessionId}" not found；请使用 /new 新建会话`,
          { details: { sessionId: options.sessionId, resume: true, rpcCode: -32603 } },
        )
      }
    }
    const harness = makeHarness(runtime)

    const outcome = await runTurnOutcome(harness.conductor, {
      chatId: 'chat-resume-fail',
      agentSessions: { ceo: 'ast-ceo-persisted-9' },
      message: 'hi',
    })

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    const error = outcome.error
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('AST_DSH_RESUME_FAILED')
    expect(error.message).toContain('会话无法恢复')
    expect(error.message).toContain('/new')
    expect(error.runId).toMatch(/^run-/)
    expect(error.receipt).toMatchObject({
      run_id: error.runId,
      status: 'failed',
      error: { code: 'AST_DSH_RESUME_FAILED' },
      children: [],
    })
    expect(error.details).toMatchObject({ sessionId: 'ast-ceo-persisted-9', resume: true, rpcCode: -32603 })
    expect(error.details?.agentSessions).toEqual({ ceo: 'ast-ceo-persisted-9' })

    expect(outcome.events.map((event) => event.type)).toEqual(['chat.turn.started', 'error', 'receipt'])
    expect(outcome.events[1]).toMatchObject({ type: 'error', code: 'AST_DSH_RESUME_FAILED', state: 'failed' })
    expect(outcome.events[2]).toMatchObject({ type: 'receipt', state: 'failed' })

    expect(runtime.optionsLog).toHaveLength(1)
    expect(runtime.optionsLog[0]).toMatchObject({ roleId: 'ceo', sessionId: 'ast-ceo-persisted-9', resume: true })
    expect(harness.conductor.getAgentSessions('chat-resume-fail')).toEqual({ ceo: 'ast-ceo-persisted-9' })
    expect(await harness.conductor.getReceipt(error.runId)).toMatchObject({
      status: 'failed',
      error: { code: 'AST_DSH_RESUME_FAILED' },
    })
  })

  it('fails the turn with a dsh code when the role process exits unexpectedly, then resumes next turn', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    let crashed = false
    runtime.setBehavior('ceo', ({ session, input, emit }) => {
      if (!crashed) {
        crashed = true
        session.simulateExit()
        return new Promise(() => {})
      }
      emit({ type: 'text', text: `resumed:${input}` })
      return { text: `resumed:${input}` }
    })

    const first = await runTurnOutcome(harness.conductor, { chatId: 'chat-crash', message: '第一轮' })
    expect(first.ok).toBe(false)
    if (first.ok) return
    const error = first.error
    expect(error.code).toBe('AST_DSH_PROCESS_EXITED')
    expect(error.message).toContain('dsh 进程退出')
    expect(error.receipt).toMatchObject({
      status: 'failed',
      error: { code: 'AST_DSH_PROCESS_EXITED' },
    })
    expect(first.events.map((event) => event.type)).toEqual(['chat.turn.started', 'error', 'receipt'])
    expect(error.details?.agentSessions?.ceo).toMatch(/^ast-ceo-/)

    const sessionId = error.details?.agentSessions?.ceo as string
    const second = await runTurn(harness.conductor, {
      chatId: 'chat-crash',
      message: '第二轮',
      agentSessions: error.details?.agentSessions,
    })
    expect(second.result.status).toBe('succeeded')
    expect(second.result.agentSessions.ceo).toBe(sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId,
      resume: true,
    })
    expect(second.result.text).toBe('resumed:第二轮')
  })

  it('resumes persisted role sessions across a conductor restart and keeps history', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = tempDir('ast-chat-resume-ws-')
    const runRoot = join(tempDir('ast-chat-resume-runs-'), 'runs')
    const firstHarness = makeHarness(runtime, { workspace, runRoot })
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({ type: 'text', text: `记住：${input}` })
      return { text: `记住：${input}` }
    })

    const first = await runTurn(firstHarness.conductor, { chatId: 'chat-restart', message: '暗号是 AZURE-7' })
    expect(first.result.status).toBe('succeeded')
    const sessionId = first.result.agentSessions.ceo!
    expect(runtime.optionsLog[0]).toMatchObject({ roleId: 'ceo', sessionId, resume: false })
    await firstHarness.conductor.shutdown()

    const secondHarness = makeHarness(runtime, { workspace, runRoot })
    runtime.setBehavior('ceo', ({ input, emit }) => {
      const history = runtime.historyBySessionId.get(sessionId) ?? []
      emit({ type: 'text', text: `历史=${history.length}；本轮=${input}` })
      return { text: `历史=${history.length}；本轮=${input}` }
    })
    const second = await runTurn(secondHarness.conductor, {
      chatId: 'chat-restart',
      message: '暗号是什么？',
      agentSessions: first.result.agentSessions,
    })

    expect(second.result.status).toBe('succeeded')
    expect(second.result.agentSessions.ceo).toBe(sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId,
      resume: true,
    })
    expect(runtime.historyBySessionId.get(sessionId)).toEqual(['暗号是 AZURE-7', '暗号是什么？'])
    expect(second.result.text).toBe('历史=2；本轮=暗号是什么？')
  })

  it('cancels in-flight child runs before the session, marks receipts cancelled, and resumes next turn', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    let markCtoStarted!: () => void
    const ctoStarted = new Promise<void>((resolveStarted) => {
      markCtoStarted = resolveStarted
    })
    runtime.setBehavior('cto', ({ signal }) => {
      markCtoStarted()
      return new Promise((_resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new Error('aborted'))
          return
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    runtime.setBehavior('ceo', async ({ options, emit }) => {
      emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'start', input: { primary: 'cto' } })
      const outcome = await callAstDelegate(options, { brief: '设计限流 API', primary: 'cto' })
      return { text: `tool=${outcome.isError ? 'error' : 'ok'}` }
    })

    const handle = harness.conductor.chatTurn({ chatId: 'chat-cancel', message: '设计限流 API' })
    const eventsPromise = collect(handle.events)
    const resultPromise = handle.result.then(
      (result) => ({ ok: true as const, result }),
      (error: any) => ({ ok: false as const, error }),
    )

    await ctoStarted
    await runtime.waitUntil(
      () =>
        runtime.sessions.find((session) => session.roleId === 'cto') !== undefined &&
        (runtime.sessions.find((session) => session.roleId === 'cto')?.prompts.length ?? 0) > 0,
    )
    handle.cancel('用户 Ctrl-C')

    const outcome = await resultPromise
    const events = await eventsPromise

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    const error = outcome.error
    expect(error.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(error.message).toContain('用户 Ctrl-C')
    expect(error.receipt).toMatchObject({
      status: 'failed',
      cancelled: true,
      error: { code: 'AST_EXECUTOR_CANCELLED' },
    })
    expect(error.receipt.children).toHaveLength(1)
    expect(error.receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto']))
    const childRunId = error.receipt.children[0] as string
    expect(error.details?.children).toEqual([childRunId])
    expect(error.details?.delegations?.[0]).toMatchObject({ childRunId, status: 'cancelled' })

    const childReceipt = await harness.conductor.getReceipt(childRunId)
    expect(childReceipt).toMatchObject({
      status: 'failed',
      parent_run_id: error.runId,
      cancelled: true,
      error: { code: 'AST_EXECUTOR_CANCELLED' },
    })

    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['chat.turn.started', 'delegation.started', 'delegation.finished', 'error', 'receipt']),
    )
    expect(events.find((event) => event.type === 'delegation.finished')).toMatchObject({
      childRunId,
      status: 'cancelled',
      receiptStatus: 'failed',
    })
    expect(events[events.length - 1]).toMatchObject({ type: 'receipt', state: 'failed' })

    const ceoSession = runtime.sessions.find((session) => session.roleId === 'ceo')!
    const ctoSession = runtime.sessions.find((session) => session.roleId === 'cto')!
    expect(ceoSession.cancelCount + ceoSession.closeCount).toBeGreaterThanOrEqual(1)
    expect(ctoSession.cancelCount + ctoSession.closeCount).toBeGreaterThanOrEqual(1)

    // Next turn automatically resumes the same persisted sessions; history remains.
    const mapping = harness.conductor.getAgentSessions('chat-cancel')
    expect(mapping.ceo).toBe(ceoSession.sessionId)
    expect(mapping.cto).toBe(ctoSession.sessionId)
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({ type: 'text', text: `resumed:${input}` })
      return { text: `resumed:${input}` }
    })
    const next = await runTurn(harness.conductor, {
      chatId: 'chat-cancel',
      message: '继续',
      agentSessions: mapping,
    })
    expect(next.result.status).toBe('succeeded')
    expect(next.result.agentSessions.ceo).toBe(ceoSession.sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceoSession.sessionId,
      resume: true,
    })
    expect(runtime.historyBySessionId.get(ceoSession.sessionId)).toEqual(['设计限流 API', '继续'])
  })

  it('recycles the session on model/effort override and reports per-role usage', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    runtime.setBehavior('ceo', ({ emit, input }) => {
      emit({ type: 'context', contextWindow: 128000, provider: 'ast-relay', model: 'fake-model' })
      emit({
        type: 'usage',
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, totalTokens: 1050 },
      })
      emit({ type: 'text', text: `回答:${input}` })
      return { text: `回答:${input}` }
    })

    const first = await runTurn(harness.conductor, { chatId: 'chat-config', message: '第一轮' })
    expect(first.result.usage?.totals).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 900,
      totalTokens: 1050,
      requests: 1,
      contextTokens: 1000,
    })
    expect(first.result.usage?.roles.ceo).toMatchObject({ contextWindow: 128000, model: 'fake-model' })
    expect(harness.conductor.getChatUsage('chat-config').totals.requests).toBe(1)

    const sessionId = first.result.agentSessions.ceo
    const firstSession = runtime.sessions.find((session) => session.roleId === 'ceo')!

    const second = await runTurn(harness.conductor, {
      chatId: 'chat-config',
      message: '第二轮',
      model: 'override-model',
      reasoningEffort: 'high',
    })
    expect(second.result.status).toBe('succeeded')
    expect(second.result.agentSessions.ceo).toBe(sessionId)
    expect(firstSession.closeCount).toBeGreaterThanOrEqual(1)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId,
      resume: true,
      model: 'override-model',
      reasoningEffort: 'high',
    })
    expect(harness.conductor.getChatUsage('chat-config').totals).toMatchObject({
      requests: 2,
      totalTokens: 2100,
    })

    // Clearing the overrides recycles again back to the configured default route.
    await runTurn(harness.conductor, { chatId: 'chat-config', message: '第三轮' })
    const cleared = runtime.optionsLog[runtime.optionsLog.length - 1]
    expect(cleared).toMatchObject({ roleId: 'ceo', sessionId, resume: true })
    expect(cleared?.model).toBeUndefined()
    expect(cleared?.reasoningEffort).toBeUndefined()
  })

  it('rejects concurrent turns on the same chat and unknown agents up front', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    runtime.setBehavior('ceo', async () => {
      await gate
      return { text: 'late' }
    })
    const handle = harness.conductor.chatTurn({ chatId: 'chat-busy', message: '第一轮' })
    expect(() => harness.conductor.chatTurn({ chatId: 'chat-busy', message: '第二轮' })).toThrow(
      /已有进行中的回合/,
    )
    expect(() => harness.conductor.chatTurn({ chatId: 'chat-bad', agent: 'wizard', message: 'x' })).toThrow(
      /没有角色/,
    )
    expect(() => harness.conductor.chatTurn({ chatId: '../escape', message: 'x' })).toThrow(/不安全的 chatId/)
    expect(() => harness.conductor.chatTurn({ chatId: 'chat-empty', message: '   ' })).toThrow(/不能为空/)
    release()
    const result = await handle.result
    expect(result.status).toBe('succeeded')
  })

  it('steers a running turn via handle.steer and applies permissionMode live and to new sessions', async () => {
    const runtime = createFakeDshRuntime()
    let markStarted!: () => void
    const started = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    runtime.setBehavior('ceo', async ({ input, emit }) => {
      if (input === '第一轮') {
        markStarted()
        await gate
        emit({ type: 'text', text: '完成' })
        return { text: '完成' }
      }
      return { text: `收到：${input}` }
    })
    const harness = makeHarness(runtime)
    const handle = harness.conductor.chatTurn({
      chatId: 'chat-steer',
      message: '第一轮',
      permissionMode: 'read-only',
    })
    await started
    expect(runtime.optionsLog[0]?.permissionMode).toBe('read-only')
    const session = runtime.sessions.find((candidate) => candidate.roleId === 'ceo')!
    await harness.conductor.setPermissionMode('chat-steer', 'danger-full-access')
    expect(session.permissionModes).toEqual(['danger-full-access'])
    expect(handle.steer).toBeDefined()
    await handle.steer!('追加：需要 CPO')
    expect(session.steeredInputs).toEqual(['追加：需要 CPO'])
    release()
    const result = await handle.result
    expect(result.status).toBe('succeeded')
    expect(result.text).toBe('完成')
  })
})

function AST_CODE(value: unknown): boolean {
  return typeof value === 'string' && /^AST_[A-Z0-9_]+$/.test(value)
}
