import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  AstError,
  validateRuntimeManifest,
  type MemoryEntry,
  type Receipt,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  ConductorEventBus,
  createConductor,
  type ConductorEvent,
  type ConductorRouteInput,
  type ConductorRouter,
  type ConductorRunError,
  type RunResult,
} from '../packages/conductor/src/index.js'
import type {
  ChatClient,
  CompleteStructuredRequest,
} from '../packages/conductor/src/llm/client.js'
import { PolicyGuard } from '../packages/conductor/src/policy/guard.js'
import { buildReceipt } from '../packages/conductor/src/run/receipt.js'
import { RunStore } from '../packages/conductor/src/run/store.js'
import { MockExecutor } from '../packages/executors/src/mock.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = validateRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown)

const tempRoots: string[] = []

function makeRunRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ast-conductor-api-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function decision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  const base: RoutingDecision = {
    schemaVersion: 1,
    intent: 'internal technical documentation',
    primary: 'cto',
    supporting: [],
    team_size: 1,
    escalation_reason: null,
    confidence: 0.92,
    assumption: null,
    policy_hash: manifest.sources.policy_hash,
  }
  return { ...base, ...overrides }
}

function fixedRouter(routeDecision: RoutingDecision = decision()): {
  router: ConductorRouter
  calls: ConductorRouteInput[]
} {
  const calls: ConductorRouteInput[] = []
  return {
    calls,
    router: {
      async route(input: ConductorRouteInput): Promise<RoutingDecision> {
        calls.push(input)
        return routeDecision
      },
    },
  }
}

class FakeLlmClient implements ChatClient {
  readonly requests: Array<CompleteStructuredRequest<unknown>> = []

  constructor(private readonly response: RoutingDecision) {}

  async completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T> {
    this.requests.push(request as CompleteStructuredRequest<unknown>)
    return this.response as unknown as T
  }
}

async function collectEvents(source: AsyncIterable<ConductorEvent>): Promise<ConductorEvent[]> {
  const events: ConductorEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

function eventIndex(events: readonly ConductorEvent[], type: ConductorEvent['type']): number {
  return events.findIndex((event) => event.type === type)
}

describe('Conductor Client API', () => {
  it('keeps the package root exports needed by CLI consumers', () => {
    expect(typeof createConductor).toBe('function')
    expect(typeof ConductorEventBus).toBe('function')
  })

  it('routePreview routes without executing or creating runs', async () => {
    const runRoot = makeRunRoot()
    const executor = new MockExecutor()
    const { router, calls } = fixedRouter(decision({ supporting: ['pe'], team_size: 2 }))
    const conductor = createConductor({ manifest, router, executor, runRoot, model: 'router-model' })

    const preview = await conductor.routePreview('评估内部技术方案')

    expect(preview).toMatchObject({ primary: 'cto', supporting: ['pe'], team_size: 2 })
    expect(preview.policy_hash).toBe(manifest.sources.policy_hash)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.goal).toBe('评估内部技术方案')
    expect(executor.calls).toHaveLength(0)
    expect(await conductor.listSessions()).toEqual([])
    let notFound: unknown
    try {
      conductor.events('run-does-not-exist')
    } catch (error) {
      notFound = error
    }
    expect(notFound).toMatchObject({ code: 'AST_RUN_NOT_FOUND' })

    await expect(conductor.routePreview('   ')).rejects.toMatchObject({
      code: AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    })
  })

  it('routePreview can use an injected ChatClient through routeTask', async () => {
    const llm = new FakeLlmClient(decision())
    const conductor = createConductor({
      manifest,
      llm,
      executor: new MockExecutor(),
      runRoot: makeRunRoot(),
      model: 'fake-model',
    })

    const preview = await conductor.routePreview('整理内部技术文档')

    expect(preview.primary).toBe('cto')
    expect(preview.policy_hash).toBe(manifest.sources.policy_hash)
    expect(llm.requests).toHaveLength(1)
    expect(llm.requests[0]?.model).toBe('fake-model')
    expect(llm.requests[0]?.schemaName).toBe('routing_decision')
  })

  it('run executes via the real manifest plan, streams events in order, and persists the receipt', async () => {
    const runRoot = makeRunRoot()
    const artifactSha = 'c'.repeat(64)
    const executor = new MockExecutor({
      defaultScript: {
        events: [
          { type: 'text', text: 'working on the docs' },
          { type: 'tool', name: 'read_file', phase: 'start', input: { path: 'docs/spec.md' } },
          { type: 'tool', name: 'read_file', phase: 'end', output: 'ok' },
          { type: 'delegation', toRole: 'pe', summary: 'review draft' },
          { type: 'artifact', name: 'report.md', path: 'out/report.md', sha256: artifactSha, description: 'Report' },
        ],
        text: 'final answer',
      },
    })
    const { router } = fixedRouter()
    const conductor = createConductor({
      manifest,
      router,
      executor,
      runRoot,
      workspace: runRoot,
      model: 'executor-model',
      policyGuard: new PolicyGuard(manifest),
    })

    const result: RunResult = await conductor.run({
      goal: '整理内部技术文档',
      timeoutMs: 5_000,
    })

    expect(result.routing).toMatchObject({ primary: 'cto', supporting: [], team_size: 1 })
    expect(result.plan.run_id).toBe(result.runId)
    expect(result.plan.tasks.length).toBeGreaterThanOrEqual(1)
    expect(result.summary.status).toBe('succeeded')
    expect(result.summary.runId).toBe(result.runId)

    expect(result.receipt.status).toBe('pending')
    expect(result.receipt.run_id).toBe(result.runId)
    expect(result.receipt.contract_hash).toBe(manifest.contract_hash)
    expect(result.receipt.policy_hash).toBe(manifest.sources.policy_hash)
    expect(result.receipt.agents_invoked).toContain('cto')
    expect(result.receipt.skills_invoked.length).toBeGreaterThan(0)
    expect(result.receipt.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'report.md', path: 'out/report.md', sha256: artifactSha }),
      ]),
    )
    expect(executor.stats.sessionsCreated).toBe(1)
    expect(executor.stats.sessionsClosed).toBe(1)
    expect(executor.calls.find((call) => call.method === 'prompt')?.text).toContain('整理内部技术文档')

    const store = new RunStore(runRoot)
    expect(existsSync(store.eventsPath(result.runId))).toBe(true)
    expect(existsSync(store.receiptPath(result.runId))).toBe(true)
    const persistedReceipt = JSON.parse(readFileSync(store.receiptPath(result.runId), 'utf8')) as Receipt
    expect(persistedReceipt).toEqual(result.receipt)

    expect(await conductor.listSessions()).toEqual([
      expect.objectContaining({
        run_id: result.runId,
        state: 'done',
        receipt_status: 'pending',
      }),
    ])
    await expect(conductor.getReceipt(result.runId)).resolves.toEqual(result.receipt)
    await expect(conductor.getReceipt('run-missing')).resolves.toBeNull()

    const events = await collectEvents(conductor.events(result.runId))
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
    expect(events.every((event) => event.runId === result.runId)).toBe(true)

    const routingIndex = eventIndex(events, 'routing')
    const planIndex = eventIndex(events, 'plan')
    const taskIndex = eventIndex(events, 'task.status')
    const textIndex = eventIndex(events, 'text')
    const artifactIndex = eventIndex(events, 'artifact')
    const receiptIndex = eventIndex(events, 'receipt')
    expect(routingIndex).toBeGreaterThanOrEqual(0)
    expect(routingIndex).toBeLessThan(planIndex)
    expect(planIndex).toBeLessThan(taskIndex)
    expect(taskIndex).toBeLessThan(artifactIndex)
    expect(textIndex).toBeGreaterThanOrEqual(0)
    expect(textIndex).toBeLessThan(artifactIndex)
    expect(artifactIndex).toBeLessThan(receiptIndex)

    const textEvent = events.find((event) => event.type === 'text')
    expect(textEvent).toMatchObject({ taskId: 'task-1-cto', role: 'cto', text: 'working on the docs' })
    const artifactEvent = events.find((event) => event.type === 'artifact')
    expect(artifactEvent).toMatchObject({
      taskId: 'task-1-cto',
      role: 'cto',
      name: 'report.md',
      path: 'out/report.md',
      sha256: artifactSha,
    })
    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents).toHaveLength(2)
    expect(toolEvents[0]).toMatchObject({ name: 'read_file', phase: 'start', input: { path: 'docs/spec.md' } })
    expect(toolEvents[1]).toMatchObject({ name: 'read_file', phase: 'end', output: 'ok' })
    const delegationEvent = events.find((event) => event.type === 'delegation')
    expect(delegationEvent).toMatchObject({
      taskId: 'task-1-cto',
      role: 'cto',
      toRole: 'pe',
      summary: 'review draft',
    })

    const terminal = events[events.length - 1]
    expect(terminal).toMatchObject({ type: 'receipt', state: 'done', receipt: result.receipt })
    expect(events.filter((event) => event.type === 'receipt')).toHaveLength(1)
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('submit/startChat expose runId + live event subscription and still terminate on receipt', async () => {
    const runRoot = makeRunRoot()
    const executor = new MockExecutor({
      defaultScript: {
        events: [{ type: 'text', text: 'streamed text', delayMs: 5 }],
        text: 'done',
        delayMs: 10,
      },
    })
    const { router } = fixedRouter()
    const conductor = createConductor({ manifest, router, executor, runRoot })

    const handle = conductor.startChat({ message: '整理内部技术文档', timeoutMs: 5_000 })
    expect(handle.runId).toMatch(/^run-/)

    const liveEvents = await collectEvents(handle.events)
    const result = await handle.result

    expect(result.runId).toBe(handle.runId)
    expect(liveEvents[0]).toMatchObject({ type: 'routing', state: 'routed' })
    expect(liveEvents[liveEvents.length - 1]).toMatchObject({
      type: 'receipt',
      state: 'done',
      receipt: result.receipt,
    })
    expect(liveEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining(['routing', 'plan', 'task.status', 'text', 'receipt']),
    )

    const replayed = await collectEvents(conductor.events(handle.runId))
    expect(replayed.map((event) => event.seq)).toEqual(liveEvents.map((event) => event.seq))
    expect(await conductor.getReceipt(handle.runId)).toEqual(result.receipt)
  })

  it('records an error event + failed receipt and propagates executor failure', async () => {
    const runRoot = makeRunRoot()
    const executor = new MockExecutor({
      defaultScript: { error: { code: 'AST_EXECUTOR_FAILED', message: 'mock execution failed' } },
    })
    const { router } = fixedRouter()
    const conductor = createConductor({ manifest, router, executor, runRoot })

    let caught: unknown
    try {
      await conductor.run({ goal: '整理内部技术文档', timeoutMs: 5_000 })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const failure = caught as ConductorRunError
    expect(failure.code).toBe('AST_EXECUTOR_FAILED')
    expect(failure.runId).toMatch(/^run-/)
    expect(failure.receipt?.status).toBe('failed')
    expect(failure.receipt?.error).toEqual({ code: 'AST_EXECUTOR_FAILED', message: 'mock execution failed' })

    const storedReceipt = await conductor.getReceipt(failure.runId)
    expect(storedReceipt).toEqual(failure.receipt)

    const events = await collectEvents(conductor.events(failure.runId))
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['routing', 'plan', 'error', 'receipt']))
    const errorEvent = events.find((event) => event.type === 'error')
    expect(errorEvent).toMatchObject({
      code: 'AST_EXECUTOR_FAILED',
      message: 'mock execution failed',
      state: 'failed',
    })
    const terminal = events[events.length - 1]
    expect(terminal).toMatchObject({ type: 'receipt', state: 'failed', receipt: storedReceipt })
    expect(events.filter((event) => event.type === 'receipt')).toHaveLength(1)

    expect(await conductor.listSessions()).toEqual([
      expect.objectContaining({
        run_id: failure.runId,
        state: 'failed',
        receipt_status: 'failed',
      }),
    ])
  })

  it('propagates cancellation through submit.cancel and writes a failed receipt', async () => {
    const runRoot = makeRunRoot()
    let markPromptStarted: (() => void) | undefined
    const promptStarted = new Promise<void>((resolvePromise) => {
      markPromptStarted = resolvePromise
    })
    const executor = new MockExecutor({
      defaultScript: { text: 'late', delayMs: 500 },
      onCall: (call) => {
        if (call.method === 'prompt') markPromptStarted?.()
      },
    })
    const { router } = fixedRouter()
    const conductor = createConductor({ manifest, router, executor, runRoot })

    const handle = conductor.submit({ goal: '整理内部技术文档', timeoutMs: 5_000 })
    const liveEventsPromise = collectEvents(handle.events)
    await promptStarted
    handle.cancel('user cancelled')

    let caught: unknown
    try {
      await handle.result
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const failure = caught as ConductorRunError
    expect(failure.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(failure.receipt?.status).toBe('failed')
    expect(failure.receipt?.error?.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(executor.stats.cancels).toBeGreaterThanOrEqual(1)

    const events = await liveEventsPromise
    const errorEvent = events.find((event) => event.type === 'error')
    expect(errorEvent).toMatchObject({ code: 'AST_EXECUTOR_CANCELLED', state: 'failed' })
    const terminal = events[events.length - 1]
    expect(terminal).toMatchObject({ type: 'receipt', state: 'failed', receipt: failure.receipt })
    expect(events.filter((event) => event.type === 'receipt')).toHaveLength(1)

    expect((await conductor.getReceipt(failure.runId))?.status).toBe('failed')
    expect(await conductor.listSessions()).toEqual([
      expect.objectContaining({ run_id: failure.runId, state: 'failed', receipt_status: 'failed' }),
    ])
  })

  it('fails loud before routing and still records a failed receipt using AstError shape', async () => {
    const runRoot = makeRunRoot()
    const router: ConductorRouter = {
      async route(): Promise<RoutingDecision> {
        throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'router rejected goal')
      },
    }
    const conductor = createConductor({ manifest, router, executor: new MockExecutor(), runRoot })

    let caught: unknown
    try {
      await conductor.run({ goal: '整理内部技术文档', timeoutMs: 5_000 })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AstError)
    const astError = caught as AstError
    expect(astError.code).toBe(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS)
    expect(typeof astError.details?.['runId']).toBe('string')
    const runId = astError.details?.['runId'] as string

    const receipt = await conductor.getReceipt(runId)
    expect(receipt).toMatchObject({
      run_id: runId,
      status: 'failed',
      error: { code: AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, message: 'router rejected goal' },
    })

    const events = await collectEvents(conductor.events(runId))
    expect(events.map((event) => event.type)).toEqual(['error', 'receipt'])
    expect(events[0]).toMatchObject({ type: 'error', state: 'failed', code: AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS })
    expect(events[1]).toMatchObject({ type: 'receipt', state: 'failed', receipt })
  })

  it('memoryReview reports implemented:false when no memory adapter is injected', async () => {
    const conductor = createConductor({
      manifest,
      router: fixedRouter().router,
      executor: new MockExecutor(),
      runRoot: makeRunRoot(),
    })

    await expect(conductor.memoryReview()).resolves.toEqual({ implemented: false, candidates: [] })
  })

  it('memoryReview delegates to an injected adapter without inventing entries', async () => {
    const entry: MemoryEntry = {
      schemaVersion: 1,
      memory_id: 'mem-1',
      layer: 'L3',
      status: 'candidate',
      scope: 'project',
      content: 'Prefer concise architecture docs',
      source_event_ids: ['run-1:1'],
      created_at: '2026-12-23T10:00:00.000Z',
    }
    const conductor = createConductor({
      manifest,
      router: fixedRouter().router,
      executor: new MockExecutor(),
      runRoot: makeRunRoot(),
      memory: { listReviewCandidates: async () => [entry] },
    })

    await expect(conductor.memoryReview()).resolves.toEqual({ implemented: true, candidates: [entry] })
  })

  it('event bus replays buffered events and drains a terminal receipt before closing', async () => {
    const bus = new ConductorEventBus()
    const receipt = buildReceipt({
      run_id: 'run-bus',
      task_id: null,
      status: 'pending',
      contract_hash: manifest.contract_hash,
      policy_hash: manifest.sources.policy_hash,
      created_at: '2026-12-23T10:00:00.000Z',
    })
    const routingEvent: ConductorEvent = {
      runId: 'run-bus',
      seq: 1,
      at: '2026-12-23T10:00:00.000Z',
      state: 'routed',
      type: 'routing',
      decision: decision(),
    }
    const receiptEvent: ConductorEvent = {
      runId: 'run-bus',
      seq: 2,
      at: '2026-12-23T10:00:01.000Z',
      state: 'done',
      type: 'receipt',
      receipt,
    }
    bus.publish(routingEvent)
    const listened: string[] = []
    const stop = bus.onEvent('run-bus', (event) => listened.push(event.type), { replay: true })
    const stream = bus.stream('run-bus', { initial: [] })
    const collectedPromise = collectEvents(stream)
    bus.publish(receiptEvent)
    const collected = await collectedPromise
    stop()

    expect(listened).toEqual(['routing', 'receipt'])
    expect(collected.map((event) => event.type)).toEqual(['routing', 'receipt'])
    expect(collected[collected.length - 1]).toMatchObject({ type: 'receipt', receipt })

    const afterTerminal = await collectEvents(bus.stream('run-bus', { initial: [] }))
    expect(afterTerminal.map((event) => event.type)).toEqual(['routing', 'receipt'])
  })
})
