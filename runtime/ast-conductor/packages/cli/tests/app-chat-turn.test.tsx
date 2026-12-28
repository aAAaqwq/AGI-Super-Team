import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import {
  ConductorRunError,
  createConductor,
  type ChatTurnEvent,
  type ChatTurnHandle,
  type ChatTurnResult,
  type Conductor,
  type ConductorReceipt,
} from '@ast/conductor'
import { RunStore } from '@ast/conductor/run/store'
import { MockExecutor } from '@ast/executors/mock'
import type { DshSessionLike, DshSessionOptions } from '@ast/runtime-dsh/session'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { createMockChatSessionFactory } from '../src/commands/chat-mock.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'
import { App } from '../src/ui/App.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

const tempDirs: string[] = []
const instances: InkTestInstance[] = []
const conductors: Conductor[] = []
afterEach(async () => {
  for (const instance of instances.splice(0)) {
    try {
      instance.unmount()
    } catch {
      // Already exited through Ink.
    }
  }
  for (const conductor of conductors.splice(0)) await conductor.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'ast-chat-turn-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitForFrame(
  instance: InkTestInstance,
  predicate: (frame: string) => boolean,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let frame = instance.lastFrame() ?? ''
  while (Date.now() < deadline) {
    frame = instance.lastFrame() ?? ''
    if (predicate(frame)) return frame
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error(`frame condition timed out; last frame:\n${instance.lastFrame() ?? ''}`)
}

async function submit(instance: InkTestInstance, text: string): Promise<void> {
  instance.stdin.type(text)
  await settle()
  instance.stdin.type('\r')
  await settle()
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error('condition timed out')
}

function makeReceipt(
  runId: string,
  options: {
    readonly status?: ConductorReceipt['status']
    readonly agents?: readonly string[]
    readonly children?: readonly string[]
    readonly error?: ConductorReceipt['error']
    readonly cancelled?: boolean
  } = {},
): ConductorReceipt {
  const now = '2026-12-24T00:00:05.000Z'
  return {
    schemaVersion: 1,
    receipt_id: `receipt-${runId}`,
    run_id: runId,
    task_id: null,
    status: options.status ?? 'pending',
    contract_hash: manifest.contract_hash,
    policy_hash: manifest.sources.policy_hash,
    skill_refs: [],
    agents_invoked: options.agents !== undefined ? [...options.agents] : ['ceo'],
    skills_invoked: [],
    artifacts: [],
    evidence: [],
    approvals: [],
    extension_manifest: [],
    created_at: '2026-12-24T00:00:00.000Z',
    completed_at: now,
    ...(options.children !== undefined ? { children: options.children } : {}),
    ...(options.cancelled === true ? { cancelled: true } : {}),
    ...(options.error !== undefined ? { error: options.error } : {}),
  }
}

interface Harness {
  readonly workspace: string
  readonly home: string
  readonly store: SessionStore
  readonly runStore: RunStore
  readonly broker: ApprovalBroker
  readonly conductor: Conductor
}

function makeHarness(
  sessionFactory: (options: DshSessionOptions) => DshSessionLike,
  workspace = tempDir('ast-chat-ws-'),
): Harness {
  const home = tempDir('ast-chat-home-')
  const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
  const runStore = new RunStore(join(workspace, '.ast', 'runs'))
  const broker = new ApprovalBroker({ manifest, runStore })
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runStore,
    workspace,
    chat: {
      dsh: {
        sessionFactory,
        approvalHandler: broker.approvalHandler,
      },
      idleTtlMs: 0,
      toolCallTimeoutMs: 600_000,
      childRunTimeoutMs: 300_000,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { workspace, home, store, runStore, broker, conductor }
}

function renderChat(
  harness: Harness,
  session: ChatSession,
  options: { readonly resumed: boolean; readonly activeAgent?: string },
): InkTestInstance {
  const instance = renderInk(
    <App
      session={session}
      resumed={options.resumed}
      mode="mock"
      workspace={harness.workspace}
      configWorkspace={harness.workspace}
      conductor={harness.conductor}
      broker={harness.broker}
      sessionStore={harness.store}
      manifest={manifest}
      model="mock"
      version="1.2.3"
      home={harness.home}
      {...(options.activeAgent !== undefined ? { activeAgent: options.activeAgent } : {})}
    />,
    { columns: 100, rows: 32 },
  )
  instances.push(instance)
  return instance
}

describe('App chatTurn wiring (M1c)', () => {
  it('starts a new CEO chat through chatTurn, wires MCP, persists agentSessions and dshHome', async () => {
    const baseFactory = createMockChatSessionFactory()
    const seen: DshSessionOptions[] = []
    const factory = (options: DshSessionOptions): DshSessionLike => {
      seen.push(options)
      return baseFactory(options)
    }
    const harness = makeHarness(factory)
    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session, { resumed: false })
    await settle()

    expect(instance.lastFrame() ?? '').toContain('· ceo')

    await submit(instance, '你好')
    const frame = await waitForFrame(instance, (text) => text.includes('[mock] ceo 收到：你好'))
    expect(frame).not.toContain('错误：')

    const dshHome = join(resolve(harness.workspace), '.ast', 'dsh-home', session.id)
    expect(seen).toHaveLength(1)
    const options = seen[0]!
    expect(options).toMatchObject({
      roleId: 'ceo',
      resume: false,
      dshHome,
      workspace: resolve(harness.workspace),
      agentsHome: join(dshHome, 'agents-home', 'ceo'),
    })
    expect(options.sessionId).toMatch(/^ast-ceo-/)
    expect(options.delegateMcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(options.delegateMcp?.toolCallTimeoutMs).toBe(600_000)
    expect(options.delegateMcp?.childRunTimeoutMs).toBe(300_000)
    expect(options.env?.AST_DELEGATE_TOKEN).toBeTypeOf('string')
    expect(existsSync(dshHome)).toBe(true)

    const persisted = harness.store.load(session.id).session
    expect(persisted.activeAgent).toBe('ceo')
    expect(persisted.agentSessions).toEqual({ ceo: options.sessionId })
    expect(persisted.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(persisted.messages[1]?.text).toContain('[mock] ceo 收到：你好')
    const run = persisted.runs[persisted.runs.length - 1]
    expect(run).toMatchObject({ status: 'succeeded', receiptStatus: 'pending' })
    expect(run?.error).toBeUndefined()
  })

  it('--resume passes persisted agentSessions and activeAgent, resuming the same dsh session id', async () => {
    const baseFactory = createMockChatSessionFactory()
    const seen: DshSessionOptions[] = []
    const factory = (options: DshSessionOptions): DshSessionLike => {
      seen.push(options)
      return baseFactory(options)
    }
    const harness = makeHarness(factory)
    const created = harness.store.create({ mode: 'mock', activeAgent: 'cto' })
    const session = harness.store.save({
      ...created,
      id: 'chat-resume-m1c',
      activeAgent: 'cto',
      agentSessions: { cto: 'ast-cto-persisted-1' },
      messages: [{ id: 'm1', role: 'user', text: '第一轮', at: '2026-12-24T00:00:00.000Z' }],
    })
    const instance = renderChat(harness, session, { resumed: true })
    await settle()

    const initial = instance.lastFrame() ?? ''
    expect(initial).toContain('· cto')
    expect(initial).toContain('已恢复会话 chat-resume-m1c')

    await submit(instance, '第二轮')
    await waitForFrame(instance, (text) => text.includes('[mock] cto 收到：第二轮'))

    const dshHome = join(resolve(harness.workspace), '.ast', 'dsh-home', 'chat-resume-m1c')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      roleId: 'cto',
      resume: true,
      sessionId: 'ast-cto-persisted-1',
      dshHome,
      agentsHome: join(dshHome, 'agents-home', 'cto'),
    })
    expect(seen[0]?.delegateMcp).toBeUndefined()
    expect(seen[0]?.env?.AST_DELEGATE_TOKEN).toBeUndefined()

    const persisted = harness.store.load('chat-resume-m1c').session
    expect(persisted.activeAgent).toBe('cto')
    expect(persisted.agentSessions).toEqual({ cto: 'ast-cto-persisted-1' })
    expect(persisted.runs[persisted.runs.length - 1]?.status).toBe('succeeded')
  })

  it('renders delegation.started as ⏺ ast_delegate → CTO、CFO and marks Governor rejects after delegation.finished', async () => {
    const workspace = tempDir('ast-chat-ws-')
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = store.save(store.create({ mode: 'mock' }))
    const home = tempDir('ast-chat-home-')
    const broker = new ApprovalBroker({ manifest })
    const runId = 'run-chat-deleg'
    const receipt = makeReceipt(runId, {
      agents: ['ceo', 'cto', 'cfo'],
      children: ['run-child-1'],
    })
    const mapping = { ceo: 'ast-ceo-fake', cto: 'ast-cto-fake' }

    let markStarted!: () => void
    const started = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    let releaseFinish!: () => void
    const finishGate = new Promise<void>((resolveFinish) => {
      releaseFinish = resolveFinish
    })
    const events: ChatTurnEvent[] = [
      {
        runId,
        seq: 1,
        at: '2026-12-24T00:00:01.000Z',
        state: 'chatting',
        type: 'chat.turn.started',
        chatId: session.id,
        agent: 'ceo',
        userMessage: '设计限流 API',
      },
      {
        runId,
        seq: 2,
        at: '2026-12-24T00:00:02.000Z',
        state: 'chatting',
        type: 'delegation.started',
        childRunId: 'run-child-1',
        fromRole: 'ceo',
        primary: 'cto',
        supporting: ['cfo'],
        children: ['cto', 'cfo'],
        brief: '设计限流 API',
        intent: '技术设计',
        assumption: null,
        teamSize: 2,
      },
      {
        runId,
        seq: 3,
        at: '2026-12-24T00:00:03.000Z',
        state: 'chatting',
        type: 'delegation.finished',
        childRunId: 'run-child-1',
        fromRole: 'ceo',
        primary: 'cto',
        supporting: ['cfo'],
        children: ['cto', 'cfo', 'governor'],
        status: 'succeeded',
        receiptStatus: 'pending',
        governor: { decision: 'reject', reviewer: 'governor', rationale: '证据不足' },
        error: null,
        summary: '子任务完成（回执 pending）',
      },
      {
        runId,
        seq: 4,
        at: '2026-12-24T00:00:04.000Z',
        state: 'chatting',
        type: 'text',
        taskId: runId,
        role: 'ceo',
        text: '综合结论：未通过复核。',
      },
      { runId, seq: 5, at: '2026-12-24T00:00:05.000Z', state: 'done', type: 'receipt', receipt },
    ]
    async function* stream(): AsyncGenerator<ChatTurnEvent> {
      yield events[0]!
      yield events[1]!
      markStarted()
      await finishGate
      yield events[2]!
      yield events[3]!
      yield events[4]!
    }
    const result: ChatTurnResult = {
      runId,
      chatId: session.id,
      agent: 'ceo',
      status: 'succeeded',
      text: '综合结论：未通过复核。',
      receipt,
      agents: ['ceo', 'cto', 'cfo'],
      children: ['run-child-1'],
      delegations: [
        {
          childRunId: 'run-child-1',
          status: 'succeeded',
          receiptStatus: 'pending',
          primary: 'cto',
          supporting: ['cfo'],
          roles: ['cto', 'cfo', 'governor'],
          governor: { decision: 'reject', reviewer: 'governor', rationale: '证据不足' },
          error: null,
        },
      ],
      agentSessions: mapping,
    }
    const handle: ChatTurnHandle = {
      runId,
      events: stream(),
      result: Promise.resolve(result),
      cancel: () => {},
    }
    const conductor = {
      chatTurn: () => handle,
      getReceipt: async () => receipt,
      getAgentSessions: () => mapping,
      closeChat: async () => {},
      shutdown: async () => {},
      memoryReview: async () => ({ implemented: false, candidates: [] }),
    } as unknown as Conductor

    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={conductor}
        broker={broker}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
      />,
      { columns: 100, rows: 32 },
    )
    instances.push(instance)
    await settle()
    await submit(instance, '设计限流 API')
    await started
    const during = await waitForFrame(
      instance,
      (text) => text.includes('⏺ ast_delegate') && text.includes('cto、cfo'),
    )
    expect(during).toContain('⏺ ast_delegate → cto、cfo')

    releaseFinish()
    const done = await waitForFrame(instance, (text) => text.includes('未通过复核') && text.includes('综合结论'))
    expect(done).toContain('⏺ ast_delegate → cto、cfo、governor · 未通过 — 证据不足')
    expect(done).not.toContain('错误：')
    expect(done).not.toContain('✗ ast_delegate')

    const persisted = store.load(session.id).session
    expect(persisted.agentSessions).toEqual(mapping)
    expect(persisted.runs[persisted.runs.length - 1]).toMatchObject({ status: 'succeeded', receiptStatus: 'pending' })
    expect(persisted.messages[persisted.messages.length - 1]?.text).toContain('综合结论')
  })

  it('shows resume failures as human message + AST code + /new and preserves agentSessions', async () => {
    const workspace = tempDir('ast-chat-ws-')
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = store.save({
      ...store.create({ mode: 'mock', activeAgent: 'ceo' }),
      id: 'chat-resume-fail',
      agentSessions: { ceo: 'ast-ceo-persisted-9' },
    })
    const home = tempDir('ast-chat-home-')
    const broker = new ApprovalBroker({ manifest })
    const runId = 'run-chat-resume-fail'
    const rawMessage = '会话无法恢复：session "ast-ceo-persisted-9" not found'
    const receipt = makeReceipt(runId, {
      status: 'failed',
      error: { code: 'AST_DSH_RESUME_FAILED', message: rawMessage },
      children: [],
    })
    const mapping = { ceo: 'ast-ceo-persisted-9' }
    const seenInputs: Array<Parameters<Conductor['chatTurn']>[0]> = []
    const events: ChatTurnEvent[] = [
      {
        runId,
        seq: 1,
        at: '2026-12-24T00:00:01.000Z',
        state: 'chatting',
        type: 'chat.turn.started',
        chatId: 'chat-resume-fail',
        agent: 'ceo',
        userMessage: '继续',
      },
      {
        runId,
        seq: 2,
        at: '2026-12-24T00:00:02.000Z',
        state: 'failed',
        type: 'error',
        code: 'AST_DSH_RESUME_FAILED',
        message: rawMessage,
      },
      { runId, seq: 3, at: '2026-12-24T00:00:03.000Z', state: 'failed', type: 'receipt', receipt, message: 'Receipt failed' },
    ]
    async function* stream(): AsyncGenerator<ChatTurnEvent> {
      for (const event of events) yield event
    }
    const error = new ConductorRunError({
      code: 'AST_DSH_RESUME_FAILED',
      message: rawMessage,
      runId,
      receipt,
      details: { agentSessions: mapping, children: [], delegations: [] },
    })
    const failureResult = new Promise<ChatTurnResult>((_resolve, reject) => {
      queueMicrotask(() => reject(error))
    })
    // The fake creates the rejection before App submits; mark it handled so the
    // immediate rejection is not reported as unhandled before chatTurn runs.
    void failureResult.catch(() => {})
    const handle: ChatTurnHandle = {
      runId,
      events: stream(),
      result: failureResult,
      cancel: () => {},
    }
    const conductor = {
      chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
        seenInputs.push(input)
        return handle
      },
      getReceipt: async () => receipt,
      getAgentSessions: () => mapping,
      closeChat: async () => {},
      shutdown: async () => {},
      memoryReview: async () => ({ implemented: false, candidates: [] }),
    } as unknown as Conductor

    const instance = renderInk(
      <App
        session={session}
        resumed={true}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={conductor}
        broker={broker}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
      />,
      { columns: 100, rows: 32 },
    )
    instances.push(instance)
    await settle()
    await submit(instance, '继续')
    const frame = await waitForFrame(instance, (text) => text.includes('AST_DSH_RESUME_FAILED'))
    expect(frame).toContain('会话无法恢复')
    expect(frame).toContain('/new')
    expect(frame).not.toContain('    at ')

    expect(seenInputs).toHaveLength(1)
    expect(seenInputs[0]).toMatchObject({
      chatId: 'chat-resume-fail',
      agent: 'ceo',
      message: '继续',
      agentSessions: mapping,
    })

    const persisted = store.load('chat-resume-fail').session
    expect(persisted.agentSessions).toEqual(mapping)
    const run = persisted.runs[persisted.runs.length - 1]
    expect(run?.status).toBe('failed')
    expect(run?.error?.code).toBe('AST_DSH_RESUME_FAILED')
    expect(run?.error?.message).toContain('/new')
  })

  it('/new allocates a new chatId, fresh agentSessions and dshHome instead of reusing the old mapping', async () => {
    const baseFactory = createMockChatSessionFactory()
    const seen: DshSessionOptions[] = []
    const factory = (options: DshSessionOptions): DshSessionLike => {
      seen.push(options)
      return baseFactory(options)
    }
    const harness = makeHarness(factory)
    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session, { resumed: false })
    await settle()

    await submit(instance, '第一轮')
    await waitForFrame(instance, (text) => text.includes('[mock] ceo 收到：第一轮'))
    const firstSessionId = seen[0]!.sessionId
    expect(harness.store.load(session.id).session.agentSessions).toEqual({ ceo: firstSessionId })

    await submit(instance, '/new')
    await waitForCondition(() => harness.store.list().length === 2)
    const secondId = harness.store.list().find((summary) => summary.id !== session.id)!.id
    await waitForFrame(instance, (text) => text.includes(`会话 ${secondId}`))
    expect(harness.store.load(secondId).session.activeAgent).toBe('ceo')
    expect(harness.store.load(secondId).session.agentSessions).toEqual({})

    await submit(instance, '第二轮')
    await waitForFrame(instance, (text) => text.includes('[mock] ceo 收到：第二轮'))
    expect(seen).toHaveLength(2)
    expect(seen[1]).toMatchObject({
      roleId: 'ceo',
      resume: false,
      dshHome: join(resolve(harness.workspace), '.ast', 'dsh-home', secondId),
    })
    expect(seen[1]!.sessionId).not.toBe(firstSessionId)
    expect(harness.store.load(secondId).session.agentSessions).toEqual({ ceo: seen[1]!.sessionId })
    expect(harness.store.load(session.id).session.agentSessions).toEqual({ ceo: firstSessionId })
  })

  it('Ctrl-C cancels the active chatTurn without exiting, shows 已取消, and allows another turn; idle Ctrl-C exits', async () => {
    const workspace = tempDir('ast-chat-ws-')
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = store.save(store.create({ mode: 'mock' }))
    const home = tempDir('ast-chat-home-')
    const broker = new ApprovalBroker({ manifest })
    const runId = 'run-chat-cancel'
    const rawMessage = '用户 Ctrl-C'
    const mapping = { ceo: 'ast-ceo-cancel' }
    const receipt = makeReceipt(runId, {
      status: 'failed',
      error: { code: 'AST_EXECUTOR_CANCELLED', message: rawMessage },
      children: [],
      cancelled: true,
    })
    let cancelReason: string | undefined
    let shutdownCalls = 0
    let markStarted!: () => void
    const started = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    let releaseCancel!: () => void
    const cancelGate = new Promise<void>((resolveCancel) => {
      releaseCancel = resolveCancel
    })
    let rejectResult!: (error: Error) => void
    const resultPromise = new Promise<ChatTurnResult>((_resolve, reject) => {
      rejectResult = reject
    })
    void resultPromise.catch(() => {})
    async function* stream(): AsyncGenerator<ChatTurnEvent> {
      yield {
        runId,
        seq: 1,
        at: '2026-12-24T00:00:01.000Z',
        state: 'chatting',
        type: 'chat.turn.started',
        chatId: session.id,
        agent: 'ceo',
        userMessage: '设计限流 API',
      }
      markStarted()
      await cancelGate
      yield {
        runId,
        seq: 2,
        at: '2026-12-24T00:00:02.000Z',
        state: 'failed',
        type: 'error',
        code: 'AST_EXECUTOR_CANCELLED',
        message: rawMessage,
      }
      yield {
        runId,
        seq: 3,
        at: '2026-12-24T00:00:03.000Z',
        state: 'failed',
        type: 'receipt',
        receipt,
        message: 'Receipt failed',
      }
    }
    const handle: ChatTurnHandle = {
      runId,
      events: stream(),
      result: resultPromise,
      cancel(reason?: string): void {
        cancelReason = reason
        releaseCancel()
        rejectResult(
          new ConductorRunError({
            code: 'AST_EXECUTOR_CANCELLED',
            message: reason ?? rawMessage,
            runId,
            receipt,
            details: { agentSessions: mapping, children: [], delegations: [] },
          }),
        )
      },
    }

    const secondRunId = 'run-chat-after-cancel'
    const secondReceipt = makeReceipt(secondRunId, { status: 'pending', agents: ['ceo'], children: [] })
    async function* secondStream(): AsyncGenerator<ChatTurnEvent> {
      yield {
        runId: secondRunId,
        seq: 1,
        at: '2026-12-24T00:00:10.000Z',
        state: 'chatting',
        type: 'chat.turn.started',
        chatId: session.id,
        agent: 'ceo',
        userMessage: '继续',
      }
      yield {
        runId: secondRunId,
        seq: 2,
        at: '2026-12-24T00:00:11.000Z',
        state: 'chatting',
        type: 'text',
        taskId: secondRunId,
        role: 'ceo',
        text: '取消后的第二轮回复',
      }
      yield {
        runId: secondRunId,
        seq: 3,
        at: '2026-12-24T00:00:12.000Z',
        state: 'done',
        type: 'receipt',
        receipt: secondReceipt,
      }
    }
    const secondHandle: ChatTurnHandle = {
      runId: secondRunId,
      events: secondStream(),
      result: Promise.resolve({
        runId: secondRunId,
        chatId: session.id,
        agent: 'ceo',
        status: 'succeeded',
        text: '取消后的第二轮回复',
        receipt: secondReceipt,
        agents: ['ceo'],
        children: [],
        delegations: [],
        agentSessions: mapping,
      }),
      cancel: () => {},
    }
    let turnCalls = 0
    const conductor = {
      chatTurn: () => {
        turnCalls += 1
        return turnCalls === 1 ? handle : secondHandle
      },
      getReceipt: async (id: string) => (id === runId ? receipt : secondReceipt),
      getAgentSessions: () => mapping,
      closeChat: async () => {},
      shutdown: async () => {
        shutdownCalls += 1
      },
      memoryReview: async () => ({ implemented: false, candidates: [] }),
    } as unknown as Conductor

    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={conductor}
        broker={broker}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
      />,
      { columns: 100, rows: 32 },
    )
    instances.push(instance)
    await settle()
    await submit(instance, '设计限流 API')
    await started
    instance.stdin.type('\x03')

    await waitForCondition(() => {
      try {
        const run = store.load(session.id).session.runs.at(-1)
        return run?.status === 'cancelled'
      } catch {
        return false
      }
    })
    const cancelledFrame = await waitForFrame(instance, (frame) => frame.includes('已取消'))
    expect(cancelReason).toBe('用户 Ctrl-C')
    expect(shutdownCalls).toBe(0)
    expect(cancelledFrame).not.toContain('错误：用户 Ctrl-C')
    expect(cancelledFrame).not.toContain('✗ 用户 Ctrl-C')
    expect(cancelledFrame).toContain('› 输入任务，/help 查看命令')
    expect(cancelledFrame).toContain('已取消')

    // The prompt stays usable after cancellation: the next turn runs normally.
    await submit(instance, '继续')
    const continued = await waitForFrame(instance, (frame) => frame.includes('取消后的第二轮回复'))
    expect(continued).toContain('已取消')
    await waitForCondition(() => {
      const run = store.load(session.id).session.runs.at(-1)
      return run?.runId === secondRunId && run.status === 'succeeded'
    })

    const persisted = store.load(session.id).session
    expect(persisted.agentSessions).toEqual(mapping)
    expect(persisted.runs.map((run) => run.status)).toEqual(['cancelled', 'succeeded'])
    const run = persisted.runs[0]!
    expect(run.error?.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(run.error?.message).toContain('用户 Ctrl-C')

    // Idle Ctrl-C now needs a second press within 2s; the first press arms and
    // shows the exit hint, the second exits and shuts the conductor down.
    instance.stdin.type('\x03')
    const armed = await waitForFrame(instance, (frame) => frame.includes('再按一次 Ctrl+C 退出（或 Ctrl+D）'))
    expect(armed).toContain('再按一次 Ctrl+C 退出（或 Ctrl+D）')
    expect(shutdownCalls).toBe(0)
    instance.stdin.type('\x03')
    await waitForCondition(() => shutdownCalls >= 1)
    expect(shutdownCalls).toBeGreaterThanOrEqual(1)
  })

  it('clears the activity spinner when a tool ends instead of pinning the finished tool name', async () => {
    const workspace = tempDir('ast-chat-ws-')
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = store.save(store.create({ mode: 'mock' }))
    const home = tempDir('ast-chat-home-')
    const broker = new ApprovalBroker({ manifest })
    const runId = 'run-activity'
    const receipt = makeReceipt(runId, { status: 'pending', agents: ['ceo'] })
    let markStarted!: () => void
    const started = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    let releaseEnd!: () => void
    const endGate = new Promise<void>((resolveEnd) => {
      releaseEnd = resolveEnd
    })
    let markEnded!: () => void
    const ended = new Promise<void>((resolveEnded) => {
      markEnded = resolveEnded
    })
    let releaseObserve!: () => void
    const observeGate = new Promise<void>((resolveObserve) => {
      releaseObserve = resolveObserve
    })
    async function* stream(): AsyncGenerator<ChatTurnEvent> {
      yield {
        runId,
        seq: 1,
        at: '2026-12-24T00:00:01.000Z',
        state: 'chatting',
        type: 'chat.turn.started',
        chatId: session.id,
        agent: 'ceo',
        userMessage: '跑工具',
      }
      yield {
        runId,
        seq: 2,
        at: '2026-12-24T00:00:02.000Z',
        state: 'running',
        type: 'tool',
        taskId: runId,
        role: 'ceo',
        name: 'skill',
        phase: 'start',
        input: { skill_id: 'competitive-analysis' },
      }
      markStarted()
      await endGate
      yield {
        runId,
        seq: 3,
        at: '2026-12-24T00:00:03.000Z',
        state: 'running',
        type: 'tool',
        taskId: runId,
        role: 'ceo',
        name: 'skill',
        phase: 'end',
        output: { loaded: true },
      }
      markEnded()
      await observeGate
      yield {
        runId,
        seq: 4,
        at: '2026-12-24T00:00:04.000Z',
        state: 'chatting',
        type: 'text',
        taskId: runId,
        role: 'ceo',
        text: '工具结束后的回答',
      }
      yield { runId, seq: 5, at: '2026-12-24T00:00:05.000Z', state: 'done', type: 'receipt', receipt }
    }
    const result: ChatTurnResult = {
      runId,
      chatId: session.id,
      agent: 'ceo',
      status: 'succeeded',
      text: '工具结束后的回答',
      receipt,
      agents: ['ceo'],
      children: [],
      delegations: [],
      agentSessions: { ceo: 'ast-ceo-activity' },
    }
    const handle: ChatTurnHandle = {
      runId,
      events: stream(),
      result: Promise.resolve(result),
      cancel: () => {},
    }
    const conductor = {
      chatTurn: () => handle,
      getReceipt: async () => receipt,
      getAgentSessions: () => ({ ceo: 'ast-ceo-activity' }),
      closeChat: async () => {},
      shutdown: async () => {},
      memoryReview: async () => ({ implemented: false, candidates: [] }),
    } as unknown as Conductor

    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={conductor}
        broker={broker}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
      />,
      { columns: 100, rows: 32 },
    )
    instances.push(instance)
    await settle()
    await submit(instance, '跑工具')
    await started
    const running = await waitForFrame(instance, (frame) => frame.includes('  ⎿ ▸ ceo skill · competitive-analysis'))
    expect(running).toContain('进行中')
    expect(running).toMatch(/✻ 处理中… · ceo · \d+s \(esc 取消\)/)

    releaseEnd()
    await ended
    const afterTool = await waitForFrame(
      instance,
      (frame) =>
        frame.includes('  ⎿ ✓ ceo skill · competitive-analysis 完成') &&
        frame.includes('✻ 处理中… · ceo'),
    )
    expect(afterTool).toContain('✓ ceo skill · competitive-analysis 完成')
    expect(afterTool).not.toContain('工具 · ceo')
    // The finished tool row stays in the transcript while the status line is generic.
    const statusLine = afterTool.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').find((line) => line.startsWith('✻ ')) ?? ''
    expect(statusLine).not.toContain('skill')
    expect(statusLine).not.toContain('工具')

    releaseObserve()
    await waitForFrame(instance, (frame) => frame.includes('工具结束后的回答'))
  })
})
