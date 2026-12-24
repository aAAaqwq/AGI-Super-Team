import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  applyOverlay,
  validateReceipt,
  validateRuntimeManifest,
  type PolicyConfig,
  type Receipt,
  type RoutingDecision,
  type RuntimeManifest,
  type TaskPacket,
} from '@ast/contracts'
import { createConductor, type ConductorEvent, type ConductorRouter } from '../../packages/conductor/src/index.js'
import {
  ApprovalGate,
  mergeApprovalsIntoReceipt,
  type ApprovalOutcome,
  type ApprovalPromptResult,
  type ApprovalPromptView,
  type ApprovalRecord,
} from '../../packages/conductor/src/policy/approval.js'
import { RunStore } from '../../packages/conductor/src/run/store.js'
import { DshExecutor } from '../../packages/executors/src/dsh.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import type {
  DshApprovalOutcome,
  DshPromptOptions,
  DshPromptResult,
  DshSession,
  DshSessionEvent,
  DshSessionLike,
  DshSessionOptions,
} from '../../packages/runtime-dsh/src/session.js'
import { ApprovalBroker, ApprovalScriptedExecutor } from '../../packages/cli/src/approval/bridge.js'
import { errorInfo } from '../../packages/cli/src/errors.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')) as unknown,
)

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempRoot(prefix = 'ast-approval-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function decision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: '发布服务',
    primary: 'ceo',
    supporting: ['cto'],
    team_size: 2,
    escalation_reason: '跨职能发布需要协调',
    confidence: 0.9,
    assumption: 'mock 假设',
    policy_hash: manifest.sources.policy_hash,
    ...overrides,
  }
}

function pendingReceipt(runId: string, overrides: Partial<Receipt> = {}): Receipt {
  return {
    schemaVersion: 1,
    receipt_id: `receipt-${runId}`,
    run_id: runId,
    task_id: null,
    status: 'pending',
    contract_hash: manifest.contract_hash,
    policy_hash: manifest.sources.policy_hash,
    skill_refs: [],
    agents_invoked: ['ceo'],
    skills_invoked: [],
    artifacts: [],
    evidence: [],
    approvals: [],
    extension_manifest: [],
    created_at: '2026-12-23T00:00:00.000Z',
    completed_at: '2026-12-23T00:00:01.000Z',
    ...overrides,
  }
}

function taskPacket(): TaskPacket {
  return {
    schemaVersion: 1,
    task_id: 'task-1-ceo',
    run_id: 'run-1',
    parent_task_id: null,
    role: 'ceo',
    depth: 0,
    wave: 0,
    goal: 'deploy service',
    inputs: [],
    allowed_sources: ['task'],
    artifacts: [{ name: 'deliverable' }],
    boundaries: ['policy guard'],
    acceptance: ['receipt'],
    dependencies: [],
    return_format: 'text',
  }
}

describe('ApprovalGate policy and hard gates', () => {
  it('treats canonical floor categories as hard gates that .ast cannot relax', () => {
    const gate = new ApprovalGate({ manifest })
    for (const action of ['publish', 'deploy', 'payment', 'payment.create', 'live-trade']) {
      expect(gate.isHardGate(action)).toBe(true)
      expect(gate.classify({ action }).required).toBe(true)
    }
    expect(gate.isHardGate('read_file')).toBe(false)

    // A workspace overlay listing only a subset can never drop the canonical floor.
    const effective = applyOverlay(manifest, {
      config: {
        version: 1,
        contract: { source: 'agi-super-team', ref: manifest.source.commit },
        execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
        policy: { humanApprovalRequired: ['publish'] },
      },
    })
    expect(effective.policy.humanApprovalRequired).toEqual(
      expect.arrayContaining(['publish', 'deploy', 'payment', 'live-trade']),
    )
    const overlayGate = new ApprovalGate({ manifest: effective })
    expect(overlayGate.isHardGate('deploy')).toBe(true)
    expect(overlayGate.isHardGate('live-trade')).toBe(true)

    // Even a policy whose top-level lists were reduced to a subset still enforces the floor.
    const tampered: PolicyConfig = {
      ...manifest.policy,
      humanApprovalRequired: ['publish'],
      presets: {
        ...manifest.policy.presets,
        standard: { ...manifest.policy.presets.standard, humanApprovalRequired: ['publish'] },
      },
    }
    const tamperedGate = new ApprovalGate({ policy: tampered })
    expect(tamperedGate.classify({ action: 'deploy' })).toMatchObject({ required: true, hardGate: true })
    expect(tamperedGate.classify({ action: 'payment' })).toMatchObject({ required: true, hardGate: true })

    // Any floor-configured irreversible verb (e.g. delete) is enforced the same way.
    const withDelete: PolicyConfig = {
      ...manifest.policy,
      absoluteFloor: {
        ...manifest.policy.absoluteFloor,
        humanApprovalRequired: [...manifest.policy.absoluteFloor.humanApprovalRequired, 'delete'],
      },
    }
    const deleteGate = new ApprovalGate({ policy: withDelete })
    expect(deleteGate.isHardGate('delete.file')).toBe(true)
  })

  it('rejects invalid policy configuration fail-loud', () => {
    expect(() => new ApprovalGate({ policy: { ...manifest.policy, absoluteFloor: { ...manifest.policy.absoluteFloor, humanApprovalRequired: [] } } })).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID }),
    )
    expect(() => new ApprovalGate({})).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID }),
    )
    expect(() => new ApprovalGate({ manifest, timeoutMs: 0 })).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID }),
    )
  })

  it('grants only on explicit approval and records every decision', async () => {
    const recorded: ApprovalRecord[] = []
    const requested: ApprovalPromptView[] = []
    const gate = new ApprovalGate({
      manifest,
      timeoutMs: 1000,
      onRecord: (record) => recorded.push(record),
      onRequest: (view) => requested.push(view),
    })
    let promptCalls = 0
    const outcome = await gate.request(
      { runId: 'run-1', role: 'ceo', action: 'deploy', toolName: 'deploy', reason: '发布到生产环境' },
      async (view) => {
        promptCalls += 1
        expect(view.hardGate).toBe(true)
        expect(view.action).toBe('deploy')
        return { granted: true }
      },
    )
    expect(outcome).toBe('granted')
    expect(promptCalls).toBe(1)
    expect(requested).toHaveLength(1)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'deploy', outcome: 'granted', hardGate: true, runId: 'run-1' })
    expect(gate.recordsForRun('run-1')).toHaveLength(1)
  })

  it('rejects on n, reason notes, handler exceptions and malformed responses', async () => {
    const gate = new ApprovalGate({ manifest, timeoutMs: 1000 })
    const rejected = await gate.request({ action: 'deploy', toolName: 'deploy' }, () => ({
      granted: false,
      note: '风险太高',
    }))
    expect(rejected).toBe('rejected')
    expect(gate.allRecords[0]?.note).toBe('风险太高')

    const thrown = await gate.request({ action: 'deploy', toolName: 'deploy' }, () => {
      throw new Error('ui crashed')
    })
    expect(thrown).toBe('rejected')
    expect(gate.allRecords[1]?.note).toContain('fail-closed')

    const malformed = await gate.request(
      { action: 'deploy', toolName: 'deploy' },
      () => ({ granted: 'yes' }) as unknown as ApprovalPromptResult,
    )
    expect(malformed).toBe('rejected')
    expect(gate.allRecords[2]?.note).toContain('无效')

    const malformedRequest = await gate.request({ action: '', toolName: '' }, () => ({ granted: true }))
    expect(malformedRequest).toBe('rejected')
  })

  it('fails closed as cancelled on timeout, external abort and cancelPending', async () => {
    const timeoutGate = new ApprovalGate({ manifest, timeoutMs: 25 })
    let signalAborted = false
    const started = Date.now()
    const timedOut = await timeoutGate.request({ action: 'deploy', toolName: 'deploy' }, (_view, context) => {
      return new Promise<ApprovalPromptResult>((resolvePrompt) => {
        context.signal.addEventListener('abort', () => {
          signalAborted = true
          resolvePrompt({ granted: true })
        })
      })
    })
    expect(timedOut).toBe('cancelled')
    expect(signalAborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(timeoutGate.allRecords[0]?.note).toContain('超时')

    const abortGate = new ApprovalGate({ manifest, timeoutMs: 1000 })
    const controller = new AbortController()
    const pending = abortGate.request({ action: 'payment', toolName: 'payment' }, () => {
      return new Promise<ApprovalPromptResult>(() => {})
    }, controller.signal)
    controller.abort(new Error('cancel'))
    expect(await pending).toBe('cancelled')
    expect(abortGate.allRecords[0]?.note).toContain('取消')

    const cancelGate = new ApprovalGate({ manifest, timeoutMs: 1000 })
    let seenResolve: (() => void) | undefined
    const seen = new Promise<void>((resolveSeen) => {
      seenResolve = resolveSeen
    })
    const pendingCancel = cancelGate.request({ action: 'live-trade', toolName: 'live-trade' }, () => {
      seenResolve?.()
      return new Promise<ApprovalPromptResult>(() => {})
    })
    await seen
    cancelGate.cancelPending()
    expect(await pendingCancel).toBe('cancelled')
    expect(cancelGate.allRecords[0]?.outcome).toBe('cancelled')
    // Late approval after cancellation must not change a recorded decision.
    expect(cancelGate.allRecords).toHaveLength(1)
  })

  it('exposes no bypass/auto-approve switch', async () => {
    const gate = new ApprovalGate({ manifest })
    const raw = gate as unknown as Record<string, unknown>
    expect(raw['bypass']).toBeUndefined()
    expect(raw['autoApprove']).toBeUndefined()
    expect(raw['relax']).toBeUndefined()
    let promptCalled = false
    await gate.request({ action: 'delete', toolName: 'delete', irreversible: true }, () => {
      promptCalled = true
      return { granted: false }
    })
    expect(promptCalled).toBe(true)
  })

  it('merges approval records into receipts idempotently and validates the result', async () => {
    const gate = new ApprovalGate({ manifest, timeoutMs: 1000 })
    await gate.request({ runId: 'run-1', action: 'deploy', toolName: 'deploy' }, () => ({ granted: true }))
    await gate.request({ runId: 'run-1', action: 'payment', toolName: 'payment' }, () => ({
      granted: false,
      note: 'no',
    }))
    await gate.request({ runId: 'run-2', action: 'publish', toolName: 'publish' }, () => ({ granted: true }))

    const base = pendingReceipt('run-1')
    const merged = mergeApprovalsIntoReceipt(base, gate.allRecords)
    expect(base.approvals).toHaveLength(0)
    expect(merged.approvals).toHaveLength(2)
    expect(merged.approvals.map((approval) => [approval.action, approval.granted])).toEqual([
      ['deploy', true],
      ['payment', false],
    ])
    expect(validateReceipt(merged)).toEqual(merged)

    expect(mergeApprovalsIntoReceipt(merged, gate.allRecords).approvals).toHaveLength(2)
    expect(mergeApprovalsIntoReceipt(pendingReceipt('run-3'), gate.allRecords).approvals).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Scripted mock approval + Conductor + persisted receipt
// ---------------------------------------------------------------------------

interface ScriptedRuntime {
  readonly runRoot: string
  readonly root: string
  readonly runStore: RunStore
  readonly broker: ApprovalBroker
  readonly conductor: ReturnType<typeof createConductor>
}

function createScriptedRuntime(
  promptHandler: (view: ApprovalPromptView, context: { signal: AbortSignal }) => Promise<ApprovalPromptResult> | ApprovalPromptResult,
  timeoutMs = 1000,
  triggers: ReadonlyArray<{ role?: string; action: string; toolName?: string; reason?: string; irreversible?: boolean }> = [
    { role: 'ceo', action: 'deploy', toolName: 'deploy', reason: 'mock 发布到生产环境', irreversible: true },
  ],
): ScriptedRuntime {
  const root = tempRoot()
  const runRoot = join(root, 'runs')
  const runStore = new RunStore(runRoot)
  const broker = new ApprovalBroker({ manifest, timeoutMs, runStore })
  broker.setPromptHandler(promptHandler)
  const router: ConductorRouter = { route: () => Promise.resolve(decision()) }
  const inner = new MockExecutor({
    scripts: {
      ceo: {
        events: [
          { type: 'tool', name: 'skill', phase: 'start', input: { skill_id: 'competitive-analysis' } },
          { type: 'tool', name: 'skill', phase: 'end', output: { loaded: true } },
          { type: 'text', text: '[mock] ceo 完成' },
          { type: 'delegation', toRole: 'cto', summary: '交接' },
        ],
        text: '[mock] done',
      },
      cto: { events: [{ type: 'text', text: '[mock] cto 完成' }], text: '[mock] done' },
    },
  })
  const executor = new ApprovalScriptedExecutor(inner, { broker, triggers })
  const conductor = createConductor({
    manifest,
    executor,
    runStore,
    router,
    workspace: root,
  })
  return { root, runRoot, runStore, broker, conductor }
}

async function runScripted(runtime: ScriptedRuntime, goal: string): Promise<{
  runId: string
  events: ConductorEvent[]
  succeeded: boolean
  error: unknown
  receipt: Receipt | null
}> {
  const handle = runtime.conductor.submit({ goal })
  runtime.broker.beginRun(handle.runId)
  const events: ConductorEvent[] = []
  let succeeded = false
  let error: unknown
  let resultReceipt: Receipt | null = null
  try {
    for await (const event of handle.events) events.push(event)
    const result = await handle.result
    succeeded = true
    resultReceipt = result.receipt
  } catch (caught) {
    error = caught
    const info = errorInfo(caught)
    if (info.receipt !== undefined && info.receipt !== null) resultReceipt = info.receipt
  } finally {
    runtime.broker.endRun(handle.runId)
  }
  if (resultReceipt === null) {
    const receiptEvent = [...events].reverse().find((event) => event.type === 'receipt')
    if (receiptEvent?.type === 'receipt') resultReceipt = receiptEvent.receipt
  }
  if (resultReceipt === null) {
    resultReceipt = await runtime.conductor.getReceipt(handle.runId)
  }
  const receipt =
    resultReceipt === null ? null : await runtime.broker.finalizeReceipt(handle.runId, resultReceipt)
  return { runId: handle.runId, events, succeeded, error, receipt }
}

describe('ApprovalBroker + scripted mock executor (Conductor integration)', () => {
  it('blocks the run until granted, merges approval into the receipt and persists it', async () => {
    let settlePrompt: ((result: ApprovalPromptResult) => void) | undefined
    let promptSeenResolve: (() => void) | undefined
    const promptSeen = new Promise<void>((resolveSeen) => {
      promptSeenResolve = resolveSeen
    })
    let requestedView: ApprovalPromptView | undefined
    const runtime = createScriptedRuntime((view) => {
      requestedView = view
      promptSeenResolve?.()
      return new Promise<ApprovalPromptResult>((resolvePrompt) => {
        settlePrompt = resolvePrompt
      })
    })

    const handle = runtime.conductor.submit({ goal: '发布到生产环境' })
    runtime.broker.beginRun(handle.runId)
    let settled = false
    const resultPromise = handle.result.then(
      (value) => {
        settled = true
        return value
      },
      (error) => {
        settled = true
        throw error
      },
    )
    await promptSeen
    await delay(40)
    expect(settled).toBe(false)
    expect(requestedView).toMatchObject({ action: 'deploy', toolName: 'deploy', hardGate: true, role: 'ceo' })
    settlePrompt?.({ granted: true })
    const result = await resultPromise
    const finalized = await runtime.broker.finalizeReceipt(handle.runId, result.receipt)
    runtime.broker.endRun(handle.runId)
    expect(result.receipt.status).toBe('pending')
    expect(finalized.status).toBe('pending')
    expect(finalized.approvals).toEqual([
      expect.objectContaining({ action: 'deploy', granted: true, approver: 'user' }),
    ])
    expect(runtime.broker.recordsForRun(handle.runId)).toEqual([
      expect.objectContaining({ action: 'deploy', outcome: 'granted', hardGate: true }),
    ])
    const stored = runtime.runStore.load(handle.runId).receipt
    expect(stored?.approvals).toHaveLength(1)
    expect(stored?.approvals[0]).toMatchObject({ action: 'deploy', granted: true })
    const events: ConductorEvent[] = []
    for await (const event of handle.events) events.push(event)
    expect(events.some((event) => event.type === 'receipt')).toBe(true)
  })

  it('asks each scripted action in order before the primary role runs', async () => {
    const seen: string[] = []
    const runtime = createScriptedRuntime(
      (view) => {
        seen.push(view.action)
        return { granted: true }
      },
      1000,
      [
        { role: 'ceo', action: 'deploy', toolName: 'deploy', reason: '发布', irreversible: true },
        { role: 'ceo', action: 'payment', toolName: 'payment', reason: '付款', irreversible: true },
      ],
    )
    const run = await runScripted(runtime, '发布并付款')
    expect(run.succeeded).toBe(true)
    expect(seen).toEqual(['deploy', 'payment'])
    expect(run.receipt?.approvals.map((approval) => [approval.action, approval.granted])).toEqual([
      ['deploy', true],
      ['payment', true],
    ])
    expect(runtime.broker.recordsForRun(run.runId).map((record) => record.outcome)).toEqual([
      'granted',
      'granted',
    ])
  })

  it('denies immediately with a failed receipt, then continues the session with a later approval', async () => {
    const seen: ApprovalPromptView[] = []
    let call = 0
    const runtime = createScriptedRuntime((view) => {
      seen.push(view)
      call += 1
      return call === 1 ? { granted: false, note: '风险太高' } : { granted: true }
    })

    const denied = await runScripted(runtime, '第一次发布')
    expect(denied.succeeded).toBe(false)
    expect(errorInfo(denied.error).code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(denied.receipt?.status).toBe('failed')
    expect(denied.receipt?.error?.code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(denied.receipt?.approvals).toEqual([
      expect.objectContaining({ action: 'deploy', granted: false }),
    ])
    expect(runtime.broker.recordsForRun(denied.runId)).toEqual([
      expect.objectContaining({ outcome: 'rejected', note: '风险太高' }),
    ])
    const storedDenied = runtime.runStore.load(denied.runId).receipt
    expect(storedDenied?.status).toBe('failed')
    expect(storedDenied?.approvals).toHaveLength(1)

    // The same conductor/session continues after a denial.
    const allowed = await runScripted(runtime, '第二次发布')
    expect(allowed.succeeded).toBe(true)
    expect(allowed.runId).not.toBe(denied.runId)
    expect(allowed.receipt?.status).toBe('pending')
    expect(allowed.receipt?.approvals).toEqual([
      expect.objectContaining({ action: 'deploy', granted: true }),
    ])
    expect(seen).toHaveLength(2)
    expect(seen.every((view) => view.hardGate)).toBe(true)
  })

  it('fails closed on approval timeout (cancelled, never granted)', async () => {
    const runtime = createScriptedRuntime((_view, context) => {
      return new Promise<ApprovalPromptResult>((resolvePrompt) => {
        context.signal.addEventListener('abort', () => {
          resolvePrompt({ granted: false, note: 'aborted' })
        })
      })
    }, 25)
    const run = await runScripted(runtime, '超时发布')
    expect(run.succeeded).toBe(false)
    expect(errorInfo(run.error).code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(run.receipt?.status).toBe('failed')
    expect(run.receipt?.approvals).toEqual([
      expect.objectContaining({ action: 'deploy', granted: false }),
    ])
    expect(runtime.broker.recordsForRun(run.runId)).toEqual([
      expect.objectContaining({ outcome: 'cancelled', note: expect.stringContaining('超时') }),
    ])
  })

  it('rejects when no interactive approval channel is wired', async () => {
    const runtime = createScriptedRuntime(() => ({ granted: true }))
    runtime.broker.setPromptHandler(undefined)
    const run = await runScripted(runtime, '无通道发布')
    expect(run.succeeded).toBe(false)
    expect(errorInfo(run.error).code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(runtime.broker.recordsForRun(run.runId)[0]).toMatchObject({
      outcome: 'rejected',
      note: expect.stringContaining('无交互审批通道'),
    })
  })
})

// ---------------------------------------------------------------------------
// DshExecutor approvalRequests bridge (fake session, real DshExecutor)
// ---------------------------------------------------------------------------

interface FakeDshCapture {
  options: DshSessionOptions | undefined
  outcomes: DshApprovalOutcome[]
  approvalCalls: Array<{ sessionId: string; toolName: string; reason?: string }>
}

function createDshApprovalHarness(): {
  executor: DshExecutor
  broker: ApprovalBroker
  capture: FakeDshCapture
  runStore: RunStore
  workspace: string
} {
  let sessionCounter = 0
  const root = tempRoot('ast-dsh-approval-')
  const runStore = new RunStore(join(root, 'runs'))
  const broker = new ApprovalBroker({ manifest, timeoutMs: 1000, runStore })
  const capture: FakeDshCapture = { options: undefined, outcomes: [], approvalCalls: [] }
  const workspace = join(root, 'workspace')
  const modelConfig = {
    baseURL: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'AST_TEST_KEY',
    defaultModel: 'test-model',
    roleModels: {},
  }
  const executor = new DshExecutor({
    manifest,
    modelConfig,
    approvalHandler: broker.approvalHandler,
    sessionFactory: (options: DshSessionOptions): DshSessionLike => {
      capture.options = options
      let closed = false
      let releaseClose: (() => void) | undefined
      const closeGate = new Promise<void>((resolveClose) => {
        releaseClose = resolveClose
      })
      sessionCounter += 1
      const sessionId = options.sessionId ?? `fake-dsh-session-${sessionCounter}`
      const session: DshSessionLike = {
        sessionId,
        roleId: options.roleId,
        patchPath: undefined,
        async start(): Promise<void> {},
        async prompt(
          _input: TaskPacket | string,
          promptOptions: DshPromptOptions = {},
        ): Promise<DshPromptResult> {
          if (options.approvalHandler !== undefined) {
            const request = { sessionId, toolName: 'deploy', reason: '发布到生产环境' }
            capture.approvalCalls.push(request)
            const outcome = await options.approvalHandler(request, {
              signal: promptOptions.signal ?? new AbortController().signal,
            })
            capture.outcomes.push(outcome)
          }
          return { status: 'completed', text: 'dsh fake done' }
        },
        async cancel(): Promise<void> {},
        async close(): Promise<void> {
          if (closed) return
          closed = true
          releaseClose?.()
        },
        async *events(): AsyncIterable<DshSessionEvent> {
          yield { type: 'status', state: 'waiting_approval', message: 'approval requested for deploy' }
          yield { type: 'text', text: 'dsh fake text' }
          yield { type: 'status', state: 'running' }
          await closeGate
        },
      }
      return session
    },
  })
  return { executor, broker, capture, runStore, workspace }
}

describe('DshExecutor approvalRequests bridge (real adapter, fake dsh session)', () => {
  it('passes approvalHandler to the session, blocks prompt until granted and records receipt approval', async () => {
    const harness = createDshApprovalHarness()
    expect(harness.executor.capabilities.approval).toBe(true)
    let settlePrompt: ((result: ApprovalPromptResult) => void) | undefined
    let seenResolve: (() => void) | undefined
    const seen = new Promise<void>((resolveSeen) => {
      seenResolve = resolveSeen
    })
    harness.broker.setPromptHandler((view) => {
      expect(view.hardGate).toBe(true)
      seenResolve?.()
      return new Promise<ApprovalPromptResult>((resolvePrompt) => {
        settlePrompt = resolvePrompt
      })
    })
    harness.broker.beginRun('run-dsh')
    const session = await harness.executor.createSession({
      task: taskPacket(),
      role: 'ceo',
      workspace: harness.workspace,
    })
    expect(harness.capture.options?.approvalHandler).toBeTypeOf('function')
    const promptPromise = harness.executor.prompt(session, 'deploy', {})
    await seen
    let done = false
    promptPromise.then(
      () => {
        done = true
      },
      () => {
        done = true
      },
    )
    await delay(30)
    expect(done).toBe(false)
    settlePrompt?.({ granted: true })
    const result = await promptPromise
    expect(result.status).toBe('completed')
    expect(harness.capture.outcomes).toEqual(['granted'])
    expect(harness.capture.approvalCalls).toHaveLength(1)
    expect(harness.broker.recordsForRun('run-dsh')).toEqual([
      expect.objectContaining({ action: 'deploy', outcome: 'granted', hardGate: true }),
    ])
    const finalized = await harness.broker.finalizeReceipt('run-dsh', pendingReceipt('run-dsh'))
    expect(finalized.approvals).toHaveLength(1)
    expect(harness.runStore.load('run-dsh').receipt?.approvals).toHaveLength(1)
    await harness.executor.close(session)
    harness.broker.endRun('run-dsh')
  })

  it('returns rejected to dsh on n and cancelled on cancelPending (fail-closed)', async () => {
    const harness = createDshApprovalHarness()
    harness.broker.setPromptHandler(() => ({ granted: false, note: '拒绝发布' }))
    harness.broker.beginRun('run-dsh-reject')
    const session = await harness.executor.createSession({
      task: taskPacket(),
      role: 'ceo',
      workspace: harness.workspace,
    })
    await harness.executor.prompt(session, 'deploy', {})
    expect(harness.capture.outcomes).toEqual(['rejected'])
    expect(harness.broker.recordsForRun('run-dsh-reject')).toEqual([
      expect.objectContaining({ outcome: 'rejected', note: '拒绝发布' }),
    ])
    await harness.executor.close(session)
    harness.broker.endRun('run-dsh-reject')

    let seenResolve: (() => void) | undefined
    const seen = new Promise<void>((resolveSeen) => {
      seenResolve = resolveSeen
    })
    harness.broker.setPromptHandler(() => {
      seenResolve?.()
      return new Promise<ApprovalPromptResult>(() => {})
    })
    harness.broker.beginRun('run-dsh-cancel')
    const session2 = await harness.executor.createSession({
      task: taskPacket(),
      role: 'ceo',
      workspace: harness.workspace,
    })
    const pending = harness.executor.prompt(session2, 'deploy', {})
    await seen
    harness.broker.cancelPending()
    await pending
    expect(harness.capture.outcomes).toEqual(['rejected', 'cancelled'])
    expect(harness.broker.recordsForRun('run-dsh-cancel')).toEqual([
      expect.objectContaining({ outcome: 'cancelled' }),
    ])
    await harness.executor.close(session2)
    harness.broker.endRun('run-dsh-cancel')
  })

  it('maps approval records to validated receipts with granted=false for rejected/cancelled', () => {
    const records: ApprovalRecord[] = [
      {
        id: 'a1',
        runId: 'run-1',
        action: 'deploy',
        toolName: 'deploy',
        category: 'deploy',
        hardGate: true,
        irreversible: true,
        reason: 'deploy',
        outcome: 'rejected',
        requestedAt: '2026-12-23T00:00:00.000Z',
        at: '2026-12-23T00:00:01.000Z',
      },
      {
        id: 'a2',
        runId: 'run-1',
        action: 'payment',
        toolName: 'payment',
        category: 'payment',
        hardGate: true,
        irreversible: true,
        reason: 'payment',
        outcome: 'cancelled',
        requestedAt: '2026-12-23T00:00:02.000Z',
        at: '2026-12-23T00:00:03.000Z',
      },
    ]
    const receipt = mergeApprovalsIntoReceipt(pendingReceipt('run-1'), records)
    expect(receipt.approvals.map((approval) => approval.granted)).toEqual([false, false])
    expect(validateReceipt(receipt)).toEqual(receipt)
  })
})
