import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import type {
  ChatTurnEvent,
  ChatTurnHandle,
  ChatTurnResult,
  Conductor,
  ConductorReceipt,
} from '@ast/conductor'
import { ApprovalBroker } from '../../src/approval/bridge.js'
import { SessionStore, type ChatSession } from '../../src/sessions/store.js'
import { App } from '../../src/ui/App.js'
import { renderInk, settle, type InkTestInstance } from './ink-harness.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
export const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

export const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

const visualTempDirs: string[] = []
const visualInstances: InkTestInstance[] = []

/** Unmount Ink instances and remove temp workspaces created by the harness. */
export function cleanupVisual(): void {
  for (const instance of visualInstances.splice(0)) {
    try {
      instance.unmount()
    } catch {
      // Already exited.
    }
  }
  for (const dir of visualTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export function trackInstance(instance: InkTestInstance): InkTestInstance {
  visualInstances.push(instance)
  return instance
}

export function tempDir(prefix = 'ast-visual-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  visualTempDirs.push(dir)
  return dir
}

export function now(seq = 1): string {
  return `2026-12-25T00:00:${String(seq).padStart(2, '0')}.000Z`
}

export function makeReceipt(
  runId: string,
  options: {
    readonly status?: ConductorReceipt['status']
    readonly agents?: readonly string[]
    readonly error?: ConductorReceipt['error']
  } = {},
): ConductorReceipt {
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
    created_at: '2026-12-25T00:00:00.000Z',
    completed_at: '2026-12-25T00:00:05.000Z',
    ...(options.error !== undefined ? { error: options.error } : {}),
  }
}

export function stripAnsi(frame: string): string {
  return frame.replace(ANSI_RE, '')
}

export function plainLines(frame: string): string[] {
  const stripped = stripAnsi(frame).replace(/\n$/, '')
  return stripped.length === 0 ? [] : stripped.split('\n')
}

export async function waitForFrame(
  instance: InkTestInstance,
  predicate: (frame: string) => boolean,
  timeoutMs = 3_000,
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

export async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error('condition timed out')
}

export async function submit(instance: InkTestInstance, text: string): Promise<void> {
  instance.stdin.type(text)
  await settle()
  instance.stdin.type('\r')
  await settle()
}

export interface AppHarness {
  readonly workspace: string
  readonly home: string
  readonly store: SessionStore
  readonly broker: ApprovalBroker
  readonly session: ChatSession
}

export function makeHarness(
  options: {
    readonly mode?: 'mock' | 'live'
    readonly sessionId?: string
    readonly broker?: ApprovalBroker
  } = {},
): AppHarness {
  const workspace = tempDir('ast-visual-ws-')
  const home = tempDir('ast-visual-home-')
  const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
  const created = store.create({ mode: options.mode ?? 'mock' })
  const session = store.save({ ...created, ...(options.sessionId !== undefined ? { id: options.sessionId } : {}) })
  const broker = options.broker ?? new ApprovalBroker({ manifest })
  return { workspace, home, store, broker, session }
}

export function renderApp(
  harness: AppHarness,
  conductor: Conductor,
  options: {
    readonly columns?: number
    readonly rows?: number
    readonly mode?: 'mock' | 'live'
    readonly model?: string
    readonly version?: string
    readonly workspace?: string
    readonly resumed?: boolean
  } = {},
): InkTestInstance {
  const instance = renderInk(
    <App
      session={harness.session}
      resumed={options.resumed ?? false}
      mode={options.mode ?? 'mock'}
      workspace={options.workspace ?? harness.workspace}
      configWorkspace={harness.workspace}
      conductor={conductor}
      broker={harness.broker}
      sessionStore={harness.store}
      manifest={manifest}
      model={options.model ?? 'mock'}
      version={options.version ?? '1.2.3'}
      home={harness.home}
    />,
    { columns: options.columns ?? 100, rows: options.rows ?? 32 },
  )
  return trackInstance(instance)
}

/** Immediate-success conductor that records each chatTurn input. */
export function replyConductor(
  reply: string,
  onCall?: (input: Parameters<Conductor['chatTurn']>[0]) => void,
): Conductor {
  let calls = 0
  return {
    chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
      calls += 1
      onCall?.(input)
      const agent = input.agent ?? 'ceo'
      const runId = `run-reply-${calls}`
      const receipt = makeReceipt(runId, { status: 'pending', agents: [agent] })
      let seq = 0
      async function* events(): AsyncGenerator<ChatTurnEvent> {
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'chat.turn.started',
          chatId: input.chatId,
          agent,
          userMessage: input.message,
        }
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'text',
          taskId: runId,
          role: agent,
          text: reply,
        }
        yield { runId, seq: (seq += 1), at: now(seq), state: 'done', type: 'receipt', receipt }
      }
      const result: ChatTurnResult = {
        runId,
        chatId: input.chatId,
        agent,
        status: 'succeeded',
        text: reply,
        receipt,
        agents: [agent],
        children: [],
        delegations: [],
        agentSessions: {},
      }
      return {
        runId,
        events: events(),
        result: Promise.resolve(result),
        cancel: () => {},
      } satisfies ChatTurnHandle
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}

/**
 * Conductor whose turn asks the ApprovalBroker to approve `deploy` and then
 * succeeds (granted) or fails with AST_POLICY_DENIED (rejected/cancelled).
 */
export function approvalConductor(broker: ApprovalBroker, sessionId: string): Conductor {
  let calls = 0
  return {
    chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
      calls += 1
      const runId = `run-approval-${calls}`
      let resolveResult!: (result: ChatTurnResult) => void
      const result = new Promise<ChatTurnResult>((resolvePromise) => {
        resolveResult = resolvePromise
      })
      let seq = 0
      async function* events(): AsyncGenerator<ChatTurnEvent> {
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'chat.turn.started',
          chatId: sessionId,
          agent: 'ceo',
          userMessage: input.message,
        }
        const outcome = await broker.requestApproval(
          { action: 'deploy', toolName: 'deploy', reason: 'mock 审批：deploy', irreversible: true },
          undefined,
        )
        if (outcome === 'granted') {
          const receipt = makeReceipt(runId, { status: 'pending', agents: ['ceo'] })
          yield {
            runId,
            seq: (seq += 1),
            at: now(seq),
            state: 'chatting',
            type: 'text',
            taskId: runId,
            role: 'ceo',
            text: '已批准部署',
          }
          yield { runId, seq: (seq += 1), at: now(seq), state: 'done', type: 'receipt', receipt }
          resolveResult({
            runId,
            chatId: sessionId,
            agent: 'ceo',
            status: 'succeeded',
            text: '已批准部署',
            receipt,
            agents: ['ceo'],
            children: [],
            delegations: [],
            agentSessions: {},
          })
          return
        }
        const message = '人工拒绝执行：deploy'
        yield { runId, seq: (seq += 1), at: now(seq), state: 'failed', type: 'error', code: 'AST_POLICY_DENIED', message }
        const receipt = makeReceipt(runId, {
          status: 'failed',
          agents: ['ceo'],
          error: { code: 'AST_POLICY_DENIED', message },
        })
        yield { runId, seq: (seq += 1), at: now(seq), state: 'failed', type: 'receipt', receipt, message: 'Receipt failed' }
        resolveResult({
          runId,
          chatId: sessionId,
          agent: 'ceo',
          status: 'failed',
          text: '',
          receipt,
          agents: ['ceo'],
          children: [],
          delegations: [],
          agentSessions: {},
        })
      }
      return {
        runId,
        events: events(),
        result,
        cancel: () => {},
      } satisfies ChatTurnHandle
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}
