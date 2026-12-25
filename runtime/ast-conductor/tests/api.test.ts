import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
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
} from '../packages/conductor/src/index.js'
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

  it('retires the legacy routing API from the conductor surface', async () => {
    const conductor = createConductor({
      manifest,
      executor: new MockExecutor(),
      runRoot: makeRunRoot(),
    })
    const legacyMethods = ['routePreview', 'run', 'submit', 'startChat'] as const
    for (const method of legacyMethods) {
      expect(method in conductor, `Conductor.${method} must be retired`).toBe(false)
    }
    const module = (await import('../packages/conductor/src/index.js')) as Record<string, unknown>
    for (const legacyExport of ['routeTask', 'buildRouterPrompt', 'DEFAULT_CONFIDENCE_THRESHOLD']) {
      expect(legacyExport in module, `@ast/conductor must not export ${legacyExport}`).toBe(false)
    }
  })

  it('executeDecision executes an explicit decision, streams events in order, and persists the receipt', async () => {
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
    const conductor = createConductor({
      manifest,
      executor,
      runRoot,
      workspace: runRoot,
      model: 'executor-model',
      policyGuard: new PolicyGuard(manifest),
    })

    const result = await conductor.executeDecision({
      decision: decision(),
      goal: '整理内部技术文档',
      timeoutMs: 5_000,
    })

    expect(result.routing).toMatchObject({ primary: 'cto', supporting: [], team_size: 1 })
    expect(result.plan?.run_id).toBe(result.runId)
    expect(result.plan?.tasks.length).toBeGreaterThanOrEqual(1)
    expect(result.summary?.status).toBe('succeeded')
    expect(result.summary?.runId).toBe(result.runId)
    expect(result.children).toEqual([])

    expect(result.receipt?.status).toBe('pending')
    expect(result.receipt?.run_id).toBe(result.runId)
    expect(result.receipt?.contract_hash).toBe(manifest.contract_hash)
    expect(result.receipt?.policy_hash).toBe(manifest.sources.policy_hash)
    expect(result.receipt?.agents_invoked).toContain('cto')
    expect(result.receipt?.skills_invoked.length).toBeGreaterThan(0)
    expect(result.receipt?.artifacts).toEqual(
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

    const routingEvent = events.find((event) => event.type === 'routing')
    expect(routingEvent).toMatchObject({ message: 'Delegated to cto' })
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

  it('records an error event + failed receipt and returns a structured failure on executor error', async () => {
    const runRoot = makeRunRoot()
    const executor = new MockExecutor({
      defaultScript: { error: { code: 'AST_EXECUTOR_FAILED', message: 'mock execution failed' } },
    })
    const conductor = createConductor({ manifest, executor, runRoot })

    const result = await conductor.executeDecision({
      decision: decision(),
      goal: '整理内部技术文档',
      timeoutMs: 5_000,
    })

    expect(result.error).toMatchObject({ code: 'AST_EXECUTOR_FAILED', message: 'mock execution failed' })
    expect(result.receipt?.status).toBe('failed')
    expect(result.receipt?.error).toEqual({ code: 'AST_EXECUTOR_FAILED', message: 'mock execution failed' })
    expect(result.runId).toMatch(/^run-/)

    const storedReceipt = await conductor.getReceipt(result.runId)
    expect(storedReceipt).toEqual(result.receipt)

    const events = await collectEvents(conductor.events(result.runId))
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
        run_id: result.runId,
        state: 'failed',
        receipt_status: 'failed',
      }),
    ])
  })

  it('propagates an abort signal through executeDecision and records a failed receipt', async () => {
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
    const conductor = createConductor({ manifest, executor, runRoot })
    const controller = new AbortController()

    const pending = conductor.executeDecision({
      decision: decision(),
      goal: '整理内部技术文档',
      timeoutMs: 5_000,
      signal: controller.signal,
    })
    await promptStarted
    controller.abort(new Error('user cancelled'))
    const result = await pending

    expect(result.error?.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(result.receipt?.status).toBe('failed')
    expect(result.receipt?.error?.code).toBe('AST_EXECUTOR_CANCELLED')
    expect(executor.stats.cancels).toBeGreaterThanOrEqual(1)
    const events = await collectEvents(conductor.events(result.runId))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'AST_EXECUTOR_CANCELLED',
      state: 'failed',
    })
    expect((await conductor.getReceipt(result.runId))?.status).toBe('failed')
  })

  it('fails loud before creating any run when the decision goal is empty', async () => {
    const runRoot = makeRunRoot()
    const conductor = createConductor({ manifest, executor: new MockExecutor(), runRoot })

    await expect(
      conductor.executeDecision({ decision: decision(), goal: '   ' }),
    ).rejects.toMatchObject({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID })
    expect(await conductor.listSessions()).toEqual([])
  })

  it('memoryReview reports implemented:false when no memory adapter is injected', async () => {
    const conductor = createConductor({
      manifest,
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
