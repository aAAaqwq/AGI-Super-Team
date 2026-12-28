import { describe, expect, it } from 'vitest'
import type { TaskPacket } from '@ast/contracts'
import {
  SCHEDULER_ERROR_CODES,
  Scheduler,
  SchedulerError,
} from '../packages/conductor/src/scheduler/scheduler.js'
import { MockExecutor, type MockCallMethod, type MockExecutorCall } from '../packages/executors/src/mock.js'

function makeTask(id: string, overrides: Partial<TaskPacket> = {}): TaskPacket {
  const base: TaskPacket = {
    schemaVersion: 1,
    task_id: id,
    run_id: 'run-1',
    parent_task_id: null,
    role: 'ast-cto',
    depth: 0,
    wave: 0,
    goal: `Goal for ${id}`,
    inputs: [],
    allowed_sources: ['workspace'],
    artifacts: [{ name: `${id}.md`, required: true }],
    boundaries: ['stay within scope'],
    acceptance: ['artifact exists'],
    dependencies: [],
    return_format: 'markdown',
  }
  return { ...base, ...overrides }
}

function callIndex(calls: readonly MockExecutorCall[], method: MockCallMethod, taskId: string): number {
  return calls.findIndex((call) => call.method === method && call.taskId === taskId)
}

async function expectSchedulerError(promise: Promise<unknown>, code: string): Promise<SchedulerError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(SchedulerError)
    const schedulerError = error as SchedulerError
    expect(schedulerError.code).toBe(code)
    return schedulerError
  }
  throw new Error(`Expected SchedulerError ${code}`)
}

describe('Scheduler', () => {
  it('runs tasks in the same wave in parallel up to the tightest concurrency limit', async () => {
    const mock = new MockExecutor({ defaultScript: { text: 'ok', delayMs: 25 } })
    const scheduler = new Scheduler({
      concurrencyLimits: { maxConcurrentChildren: 3, maxThreads: 2 },
      workspace: '/tmp/ast-workspace',
    })
    const tasks = ['a', 'b', 'c', 'd', 'e'].map((id) => makeTask(id))

    const summary = await scheduler.runPlan({ runId: 'run-1', tasks }, mock)

    expect(summary.status).toBe('succeeded')
    expect(summary.counts).toEqual({ total: 5, succeeded: 5, failed: 0, timedOut: 0, cancelled: 0, skipped: 0 })
    expect(mock.stats.maxConcurrentPrompts).toBe(2)
    expect(mock.stats.sessionsCreated).toBe(5)
    expect(mock.stats.sessionsClosed).toBe(5)
    for (const result of summary.tasks) {
      expect(result.status).toBe('succeeded')
      expect(result.text).toBe('ok')
    }
  })

  it('keeps different waves strictly sequential', async () => {
    const mock = new MockExecutor({ defaultScript: { text: 'ok', delayMs: 20 } })
    const scheduler = new Scheduler({
      concurrencyLimits: { maxConcurrentChildren: 2 },
      workspace: '/tmp/ast-workspace',
    })
    const wave0 = [makeTask('w0-a', { wave: 0 }), makeTask('w0-b', { wave: 0 })]
    const wave1 = [makeTask('w1-a', { wave: 1 }), makeTask('w1-b', { wave: 1 })]

    const summary = await scheduler.runPlan([...wave1, ...wave0], mock)

    expect(summary.status).toBe('succeeded')
    const calls = mock.calls
    const lastWave0Close = Math.max(callIndex(calls, 'close', 'w0-a'), callIndex(calls, 'close', 'w0-b'))
    const firstWave1Create = Math.min(callIndex(calls, 'createSession', 'w1-a'), callIndex(calls, 'createSession', 'w1-b'))
    expect(lastWave0Close).toBeGreaterThanOrEqual(0)
    expect(firstWave1Create).toBeGreaterThan(lastWave0Close)
    expect(mock.stats.maxConcurrentPrompts).toBe(2)
  })

  it('waits for same-wave dependencies before starting dependents', async () => {
    const mock = new MockExecutor({
      scripts: {
        a: { text: 'a-done', delayMs: 25 },
        b: { text: 'b-done', delayMs: 5 },
        c: { text: 'c-done', delayMs: 60 },
      },
    })
    const scheduler = new Scheduler({
      concurrencyLimits: { maxConcurrentChildren: 3 },
      workspace: '/tmp/ast-workspace',
    })
    const tasks = [
      makeTask('a'),
      makeTask('b', { dependencies: ['a'] }),
      makeTask('c'),
    ]

    const summary = await scheduler.runPlan(tasks, mock)

    expect(summary.status).toBe('succeeded')
    const calls = mock.calls
    const aClose = callIndex(calls, 'close', 'a')
    const bCreate = callIndex(calls, 'createSession', 'b')
    const cCreate = callIndex(calls, 'createSession', 'c')
    expect(aClose).toBeGreaterThanOrEqual(0)
    expect(bCreate).toBeGreaterThan(aClose)
    expect(cCreate).toBeLessThan(aClose)
    const aPrompt = calls.find((call) => call.method === 'prompt' && call.taskId === 'a')
    expect(aPrompt?.text).toContain('Goal for a')
    expect(aPrompt?.text).toContain('Role: ast-cto')
  })

  it('times out a slow task using its per-task timeout, cancels it, and marks the run failed', async () => {
    const mock = new MockExecutor({
      scripts: {
        slow: { text: 'late', delayMs: 200 },
        fast: { text: 'quick', delayMs: 5 },
      },
    })
    const scheduler = new Scheduler({
      timeoutMs: 1_000,
      taskTimeouts: { slow: 25 },
      cleanupTimeoutMs: 100,
      workspace: '/tmp/ast-workspace',
    })

    const summary = await scheduler.runPlan([makeTask('slow'), makeTask('fast')], mock)

    expect(summary.status).toBe('failed')
    expect(summary.counts.succeeded).toBe(1)
    expect(summary.counts.timedOut).toBe(1)
    const result = summary.byTaskId['slow']
    expect(result?.status).toBe('timed_out')
    expect(result?.error?.code).toBe(SCHEDULER_ERROR_CODES.TIMEOUT)
    expect(result?.error?.details).toMatchObject({ timeoutMs: 25 })
    expect(summary.byTaskId['fast']?.status).toBe('succeeded')
    expect(mock.calls.some((call) => call.method === 'cancel' && call.taskId === 'slow')).toBe(true)
    expect(callIndex(mock.calls, 'close', 'slow')).toBeGreaterThanOrEqual(0)
  })

  it('converges on timeout even when the adapter ignores cancel', async () => {
    const mock = new MockExecutor({
      scripts: { stubborn: { delayMs: 300, cancelBehavior: 'ignore' } },
    })
    const scheduler = new Scheduler({
      timeoutMs: 20,
      cleanupTimeoutMs: 100,
      workspace: '/tmp/ast-workspace',
    })

    const summary = await scheduler.runPlan([makeTask('stubborn')], mock)

    expect(summary.status).toBe('failed')
    expect(summary.tasks[0]?.status).toBe('timed_out')
    expect(mock.calls.some((call) => call.method === 'cancel' && call.taskId === 'stubborn')).toBe(true)
    expect(callIndex(mock.calls, 'close', 'stubborn')).toBeGreaterThanOrEqual(0)
  })

  it('cancels running and pending tasks when the external signal aborts', async () => {
    const abortController = new AbortController()
    const mock = new MockExecutor({
      defaultScript: { text: 'never', delayMs: 200 },
      onCall: (call) => {
        if (call.method === 'prompt' && call.taskId === 'a') abortController.abort('user-stop')
      },
    })
    const scheduler = new Scheduler({
      concurrencyLimits: { maxThreads: 1 },
      signal: abortController.signal,
      workspace: '/tmp/ast-workspace',
    })

    const summary = await scheduler.runPlan([makeTask('a'), makeTask('b')], mock)

    expect(summary.status).toBe('cancelled')
    expect(summary.counts.cancelled).toBe(2)
    expect(summary.tasks.map((task) => task.status)).toEqual(['cancelled', 'cancelled'])
    expect(summary.byTaskId['a']?.error?.code).toBe(SCHEDULER_ERROR_CODES.CANCELLED)
    expect(summary.byTaskId['b']?.error?.code).toBe(SCHEDULER_ERROR_CODES.CANCELLED)
    expect(mock.calls.some((call) => call.method === 'cancel' && call.taskId === 'a')).toBe(true)
    expect(callIndex(mock.calls, 'createSession', 'b')).toBe(-1)
  })

  it('propagates failures to dependents without touching independent tasks', async () => {
    const mock = new MockExecutor({
      defaultScript: { text: 'ok' },
      scripts: {
        a: {
          events: [{ type: 'error', code: 'AST_TOOL_FAILED', message: 'tool exploded' }],
          error: { code: 'AST_TOOL_FAILED', message: 'tool exploded' },
        },
      },
    })
    const scheduler = new Scheduler({
      concurrencyLimits: { maxConcurrentChildren: 2 },
      workspace: '/tmp/ast-workspace',
    })
    const tasks = [
      makeTask('a'),
      makeTask('b', { dependencies: ['a'] }),
      makeTask('c'),
      makeTask('d', { dependencies: ['b'] }),
    ]

    const summary = await scheduler.runPlan(tasks, mock)

    expect(summary.status).toBe('failed')
    expect(summary.counts).toEqual({ total: 4, succeeded: 1, failed: 1, timedOut: 0, cancelled: 0, skipped: 2 })
    expect(summary.byTaskId['a']?.status).toBe('failed')
    expect(summary.byTaskId['a']?.error?.code).toBe('AST_TOOL_FAILED')
    expect(summary.byTaskId['a']?.error?.message).toBe('tool exploded')
    expect(summary.byTaskId['a']?.events.some((event) => event.type === 'error')).toBe(true)
    expect(summary.byTaskId['b']?.status).toBe('skipped')
    expect(summary.byTaskId['b']?.error?.code).toBe(SCHEDULER_ERROR_CODES.DEPENDENCY_FAILED)
    expect(summary.byTaskId['b']?.error?.details).toMatchObject({ dependency: 'a', dependencyStatus: 'failed' })
    expect(summary.byTaskId['d']?.status).toBe('skipped')
    expect(summary.byTaskId['c']?.status).toBe('succeeded')
    expect(summary.byTaskId['c']?.text).toBe('ok')
    expect(callIndex(mock.calls, 'createSession', 'b')).toBe(-1)
    expect(callIndex(mock.calls, 'createSession', 'd')).toBe(-1)
  })

  it('collects streamed events and artifacts from the mock adapter', async () => {
    const mock = new MockExecutor({
      scripts: {
        stream: {
          text: 'final answer',
          events: [
            { type: 'status', state: 'running' },
            { type: 'text', text: 'working' },
            { type: 'tool', name: 'read_file', phase: 'start', input: { path: 'notes.md' } },
            { type: 'tool', name: 'read_file', phase: 'end', output: { ok: true } },
            { type: 'delegation', toRole: 'ast-cfo', taskId: 'sub-task', summary: 'review numbers' },
            { type: 'artifact', name: 'report.md', path: 'out/report.md', description: 'final report' },
            { type: 'status', state: 'completed' },
          ],
          artifacts: [
            { name: 'report.md', path: 'out/report.md' },
            { name: 'summary.json', description: 'machine summary' },
          ],
        },
      },
    })
    const scheduler = new Scheduler({ workspace: '/tmp/ast-workspace' })

    const summary = await scheduler.runPlan([makeTask('stream')], mock)

    expect(summary.status).toBe('succeeded')
    const result = summary.byTaskId['stream']
    expect(result?.text).toBe('final answer')
    expect(result?.sessionId).toBe(mock.calls.find((call) => call.method === 'createSession')?.sessionId)
    expect(result?.events.map((event) => event.type)).toEqual([
      'status',
      'text',
      'tool',
      'tool',
      'delegation',
      'artifact',
      'status',
    ])
    expect(result?.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(result?.events.every((event) => event.taskId === 'stream')).toBe(true)
    expect(result?.events.every((event) => event.sessionId === result?.sessionId)).toBe(true)
    expect(result?.artifacts.map((artifact) => artifact.name)).toEqual(['report.md', 'summary.json'])
    expect(result?.artifacts[0]?.description).toBe('final report')
    expect(result?.error).toBeNull()
  })

  it('injects upstream task results and artifact names into dependent task prompts', async () => {
    const mock = new MockExecutor({
      scripts: {
        upstream: { text: '上游交付正文：证据 A' },
        review: { text: '复核完成' },
      },
    })
    const scheduler = new Scheduler({ workspace: '/tmp/ast-workspace' })
    const upstream = makeTask('upstream', {
      wave: 0,
      artifacts: [{ name: 'upstream-report.md', required: true }],
    })
    const review = makeTask('review', {
      wave: 1,
      role: 'governor',
      dependencies: ['upstream'],
      artifacts: [{ name: 'review.json', required: true }],
    })
    const summary = await scheduler.runPlan({ runId: 'run-1', tasks: [upstream, review] }, mock)
    expect(summary.status).toBe('succeeded')
    const promptCall = mock.calls.find((call) => call.method === 'prompt' && call.taskId === 'review')
    expect(promptCall?.text).toContain('上游交付正文：证据 A')
    expect(promptCall?.text).toContain('上游任务 upstream（ast-cto）的结果；产物：upstream-report.md')
  })

  it('rejects duplicate ids, unknown dependencies, forward-wave dependencies, and cycles', async () => {
    const mock = new MockExecutor()
    const scheduler = new Scheduler({ workspace: '/tmp/ast-workspace' })

    await expectSchedulerError(
      scheduler.runPlan([makeTask('dup'), makeTask('dup')], mock),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    await expectSchedulerError(
      scheduler.runPlan([makeTask('a', { dependencies: ['missing'] })], mock),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    await expectSchedulerError(
      scheduler.runPlan(
        [makeTask('a', { wave: 0, dependencies: ['b'] }), makeTask('b', { wave: 1 })],
        mock,
      ),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    await expectSchedulerError(
      scheduler.runPlan(
        [makeTask('a', { dependencies: ['b'] }), makeTask('b', { dependencies: ['a'] })],
        mock,
      ),
      SCHEDULER_ERROR_CODES.DEPENDENCY_CYCLE,
    )
    await expectSchedulerError(
      scheduler.runPlan([makeTask('self', { dependencies: ['self'] })], mock),
      SCHEDULER_ERROR_CODES.DEPENDENCY_CYCLE,
    )
    await expectSchedulerError(
      scheduler.runPlan(
        [makeTask('a'), makeTask('b', { run_id: 'other-run', wave: 1 })],
        mock,
      ),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    expect(mock.stats.sessionsCreated).toBe(0)
  })

  it('rejects invalid concurrency limits and timeouts', async () => {
    const mock = new MockExecutor()
    await expectSchedulerError(
      new Scheduler({ concurrencyLimits: { maxConcurrentChildren: 0 } }).runPlan([makeTask('a')], mock),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    await expectSchedulerError(
      new Scheduler({ timeoutMs: 0 }).runPlan([makeTask('a')], mock),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    await expectSchedulerError(
      new Scheduler({ taskTimeouts: { a: -5 } }).runPlan([makeTask('a')], mock),
      SCHEDULER_ERROR_CODES.INVALID_PLAN,
    )
    expect(mock.stats.sessionsCreated).toBe(0)
  })

  it('supports single-task submit and resolves mock scripts by task id before role', async () => {
    const mock = new MockExecutor({
      defaultScript: { text: 'default' },
      scripts: {
        'ast-cfo': { text: 'role-script' },
        override: { text: 'task-script' },
      },
    })
    const scheduler = new Scheduler({ workspace: '/tmp/ast-workspace' })

    const roleResult = await scheduler.submit(makeTask('special', { role: 'ast-cfo', wave: 2 }), mock)
    const overrideResult = await scheduler.submit(makeTask('override', { role: 'ast-cfo', wave: 2 }), mock)

    expect(roleResult.status).toBe('succeeded')
    expect(roleResult.wave).toBe(2)
    expect(roleResult.text).toBe('role-script')
    expect(overrideResult.status).toBe('succeeded')
    expect(overrideResult.text).toBe('task-script')
    expect(mock.stats.sessionsCreated).toBe(2)
  })
})
