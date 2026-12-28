import type { TaskPacket } from '@ast/contracts'
import type {
  ExecutorAdapter,
  ExecutorArtifact,
  ExecutorErrorInfo,
  ExecutorEvent,
  ExecutorPromptOptions,
  ExecutorPromptResult,
  ExecutorSession,
  ExecutorSessionInput,
} from '@ast/executors'

/**
 * Wave scheduler. Drives TaskPackets through an injected ExecutorAdapter:
 * tasks in the same wave may run in parallel once their dependencies succeed;
 * different waves are strictly sequential; timeout/abort/failure always converge
 * and are surfaced on each task result and the run summary.
 */
export const SCHEDULER_ERROR_CODES = {
  INVALID_PLAN: 'AST_SCHEDULER_INVALID_PLAN',
  DEPENDENCY_CYCLE: 'AST_SCHEDULER_DEPENDENCY_CYCLE',
  DEPENDENCY_FAILED: 'AST_SCHEDULER_DEPENDENCY_FAILED',
  CANCELLED: 'AST_EXECUTOR_CANCELLED',
  TIMEOUT: 'AST_EXECUTOR_TIMEOUT',
  FAILED: 'AST_EXECUTOR_FAILED',
  SESSION_FAILED: 'AST_EXECUTOR_SESSION_FAILED',
  EVENT_STREAM_FAILED: 'AST_EXECUTOR_EVENT_STREAM_FAILED',
  CANCEL_FAILED: 'AST_EXECUTOR_CANCEL_FAILED',
  CLOSE_FAILED: 'AST_EXECUTOR_CLOSE_FAILED',
  CLEANUP_TIMEOUT: 'AST_EXECUTOR_CLEANUP_TIMEOUT',
} as const

export type SchedulerErrorCode = (typeof SCHEDULER_ERROR_CODES)[keyof typeof SCHEDULER_ERROR_CODES]

export class SchedulerError extends Error {
  readonly code: SchedulerErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: SchedulerErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'SchedulerError'
    this.code = code
    this.details = details
  }
}

export interface ConcurrencyLimits {
  readonly maxConcurrentChildren?: number
  readonly maxThreads?: number
}

export interface SchedulerPlan {
  readonly runId?: string
  readonly tasks: readonly TaskPacket[]
}

export type SchedulerPlanInput = SchedulerPlan | readonly TaskPacket[]

export interface SchedulerOptions {
  readonly concurrencyLimits?: ConcurrencyLimits
  /** Default per-task timeout in milliseconds (overridable via taskTimeouts). */
  readonly timeoutMs?: number
  readonly taskTimeouts?: Readonly<Record<string, number>>
  readonly signal?: AbortSignal
  readonly workspace?: string
  readonly model?: string
  /** Upper bound for cancel/close/event-drain cleanup during timeout or abort. */
  readonly cleanupTimeoutMs?: number
  readonly now?: () => number
}

export type TaskExecutionStatus = 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'skipped'

export interface TaskResult {
  readonly taskId: string
  readonly runId: string
  readonly role: TaskPacket['role']
  readonly wave: number
  readonly status: TaskExecutionStatus
  readonly text: string
  readonly artifacts: readonly ExecutorArtifact[]
  readonly events: readonly ExecutorEvent[]
  readonly sessionId: string | null
  readonly error: ExecutorErrorInfo | null
  readonly startedAt: string
  readonly completedAt: string
  readonly durationMs: number
}

export interface SchedulerCounts {
  readonly total: number
  readonly succeeded: number
  readonly failed: number
  readonly timedOut: number
  readonly cancelled: number
  readonly skipped: number
}

export interface RunSummary {
  readonly runId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly tasks: readonly TaskResult[]
  readonly byTaskId: Readonly<Record<string, TaskResult>>
  readonly counts: SchedulerCounts
  readonly startedAt: string
  readonly completedAt: string
  readonly durationMs: number
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 1_000

interface EffectiveOptions {
  readonly concurrencyLimit: number
  readonly timeoutMs: number | undefined
  readonly taskTimeouts: Readonly<Record<string, number>>
  readonly signal: AbortSignal | undefined
  readonly workspace: string
  readonly model: string | undefined
  readonly cleanupTimeoutMs: number
  readonly now: () => number
}

interface ValidatedPlan {
  readonly runId: string
  readonly ordered: readonly TaskPacket[]
  readonly waves: readonly number[]
  readonly byWave: ReadonlyMap<number, readonly TaskPacket[]>
  readonly depsByTask: ReadonlyMap<string, readonly string[]>
}

interface TaskOutcome {
  readonly status: TaskExecutionStatus
  readonly text: string
  readonly events: readonly ExecutorEvent[]
  readonly artifacts: readonly ExecutorArtifact[]
  readonly sessionId: string | null
  readonly error: ExecutorErrorInfo | null
}

interface TaskAbortState { readonly kind: 'timeout' | 'external'; readonly message: string }

interface TaskRunContext {
  readonly task: TaskPacket
  readonly executor: ExecutorAdapter
  readonly options: EffectiveOptions
  readonly controller: AbortController
  readonly timeoutMs: number | undefined
  readonly getAbort: () => TaskAbortState | undefined
}

/**
 * Serializes a TaskPacket into the prompt text handed to `adapter.prompt`.
 * The full TaskPacket is also available on the session input, so adapters that
 * prefer structured data can ignore this rendering.
 */
export function formatTaskPacketPrompt(task: TaskPacket): string {
  const lines = [`# Task ${task.task_id}`, `Role: ${task.role}`, `Goal: ${task.goal}`]
  if (task.inputs.length > 0) {
    lines.push('', '## Inputs')
    for (const input of task.inputs) {
      const parts = [`- [${input.kind}]`]
      if (input.ref !== undefined) parts.push(`ref=${input.ref}`)
      if (input.description !== undefined) parts.push(input.description)
      if (input.content !== undefined) parts.push(`\n${input.content}`)
      lines.push(parts.join(' '))
    }
  }
  if (task.allowed_sources.length > 0) lines.push('', '## Allowed sources', ...task.allowed_sources.map((s) => `- ${s}`))
  lines.push('', '## Required artifacts', ...task.artifacts.map((artifact) => {
    const suffix = artifact.required === true ? ' (required)' : ''
    const description = artifact.description !== undefined ? ` — ${artifact.description}` : ''
    return `- ${artifact.name}${suffix}${description}`
  }))
  lines.push('', '## Boundaries', ...task.boundaries.map((boundary) => `- ${boundary}`))
  lines.push('', '## Acceptance', ...task.acceptance.map((criterion) => `- ${criterion}`))
  if (task.dependencies.length > 0) lines.push('', '## Dependencies', ...task.dependencies.map((dep) => `- ${dep}`))
  lines.push('', '## Return format', task.return_format)
  if (task.skill_allowlist !== undefined && task.skill_allowlist.length > 0) {
    lines.push('', '## Allowed skills', ...task.skill_allowlist.map((skill) => `- ${skill}`))
  }
  return lines.join('\n')
}

/**
 * Enrich a dependent task's prompt inputs with upstream results. AST does not
 * expose workspace files to role sessions, so a Governor reviewing upstream
 * deliverables must receive their text in the prompt.
 */
export function taskWithDependencyResults(
  task: TaskPacket,
  results: ReadonlyMap<string, TaskResult>,
  plannedById?: ReadonlyMap<string, TaskPacket>,
): TaskPacket {
  if (task.dependencies.length === 0) return task
  const extraInputs = []
  for (const depId of task.dependencies) {
    const result = results.get(depId)
    if (result === undefined || result.status !== 'succeeded' || result.text.trim().length === 0) continue
    const planned = plannedById?.get(depId)
    const artifactNames = [
      ...new Set([
        ...(planned?.artifacts ?? []).map((artifact) => artifact.name),
        ...result.artifacts.map((artifact) => artifact.name),
      ]),
    ].filter((name) => name.trim().length > 0)
    const artifactNote = artifactNames.length > 0 ? `；产物：${artifactNames.join('、')}` : ''
    extraInputs.push({
      kind: 'text' as const,
      description: `上游任务 ${depId}（${result.role}）的结果${artifactNote}`,
      content: result.text,
    })
  }
  if (extraInputs.length === 0) return task
  return { ...task, inputs: [...task.inputs, ...extraInputs] }
}

export class Scheduler {
  private readonly options: SchedulerOptions

  constructor(options: SchedulerOptions = {}) {
    this.options = options
  }

  async runPlan(planInput: SchedulerPlanInput, executor: ExecutorAdapter, options?: SchedulerOptions): Promise<RunSummary> {
    const effective = this.resolveOptions(options)
    const validated = validatePlan(normalizePlan(planInput))
    const startedMs = effective.now()
    const results = new Map<string, TaskResult>()
    const plannedById = new Map(validated.ordered.map((task) => [task.task_id, task]))
    for (const wave of validated.waves) {
      const waveTasks = validated.byWave.get(wave) ?? []
      await this.runWave(waveTasks, validated.depsByTask, executor, effective, results, plannedById)
    }
    const orderedResults: TaskResult[] = []
    for (const task of validated.ordered) {
      const result = results.get(task.task_id)
      if (result === undefined) {
        throw invalidPlan(`Scheduler did not produce a result for task ${task.task_id}`, { taskId: task.task_id })
      }
      orderedResults.push(result)
    }
    const completedMs = effective.now()
    const counts = countResults(orderedResults)
    const byTaskId: Record<string, TaskResult> = {}
    for (const result of orderedResults) byTaskId[result.taskId] = result
    return {
      runId: validated.runId,
      status: runStatus(counts),
      tasks: orderedResults,
      byTaskId,
      counts,
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(completedMs).toISOString(),
      durationMs: Math.max(0, completedMs - startedMs),
    }
  }

  /**
   * Runs a single TaskPacket in isolation. Dependencies are not resolved here;
   * callers are responsible for having satisfied them before calling submit.
   */
  async submit(task: TaskPacket, executor: ExecutorAdapter, options?: SchedulerOptions): Promise<TaskResult> {
    const effective = this.resolveOptions(options)
    return this.executeTask(task, executor, effective, new Map(), new Map())
  }

  private resolveOptions(options?: SchedulerOptions): EffectiveOptions {
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs
    validateDuration(timeoutMs, 'timeoutMs')
    const taskTimeouts: Record<string, number> = {
      ...(this.options.taskTimeouts ?? {}),
      ...(options?.taskTimeouts ?? {}),
    }
    for (const [taskId, value] of Object.entries(taskTimeouts)) validateDuration(value, `taskTimeouts.${taskId}`)
    const cleanupTimeoutMs = options?.cleanupTimeoutMs ?? this.options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS
    validateDuration(cleanupTimeoutMs, 'cleanupTimeoutMs')
    return {
      concurrencyLimit: validateConcurrencyLimits(options?.concurrencyLimits ?? this.options.concurrencyLimits),
      timeoutMs,
      taskTimeouts,
      signal: options?.signal ?? this.options.signal,
      workspace: options?.workspace ?? this.options.workspace ?? process.cwd(),
      model: options?.model ?? this.options.model,
      cleanupTimeoutMs,
      now: options?.now ?? this.options.now ?? Date.now,
    }
  }

  private async runWave(
    waveTasks: readonly TaskPacket[],
    depsByTask: ReadonlyMap<string, readonly string[]>,
    executor: ExecutorAdapter,
    options: EffectiveOptions,
    results: Map<string, TaskResult>,
    plannedById: ReadonlyMap<string, TaskPacket>,
  ): Promise<void> {
    const pending = new Map<string, TaskPacket>()
    for (const task of waveTasks) pending.set(task.task_id, task)
    const running = new Map<string, Promise<TaskResult>>()
    const blockedDependency = (task: TaskPacket): { readonly dep: string; readonly status: TaskExecutionStatus } | undefined => {
      for (const depId of depsByTask.get(task.task_id) ?? []) {
        const depResult = results.get(depId)
        if (depResult !== undefined && depResult.status !== 'succeeded') return { dep: depId, status: depResult.status }
      }
      return undefined
    }
    const dependenciesSucceeded = (task: TaskPacket): boolean => {
      for (const depId of depsByTask.get(task.task_id) ?? []) {
        if (results.get(depId)?.status !== 'succeeded') return false
      }
      return true
    }
    while (pending.size > 0 || running.size > 0) {
      if (options.signal?.aborted === true && pending.size > 0) {
        for (const task of pending.values()) results.set(task.task_id, cancelledBeforeStartResult(task, options.now()))
        pending.clear()
      }
      let skippedAny = true
      while (skippedAny && pending.size > 0) {
        skippedAny = false
        for (const task of [...pending.values()]) {
          const blocked = blockedDependency(task)
          if (blocked === undefined) continue
          results.set(task.task_id, skippedDependencyResult(task, blocked.dep, blocked.status, options.now()))
          pending.delete(task.task_id)
          skippedAny = true
        }
      }
      if (options.signal?.aborted !== true) {
        while (running.size < options.concurrencyLimit) {
          let nextTask: TaskPacket | undefined
          for (const task of pending.values()) {
            if (dependenciesSucceeded(task)) {
              nextTask = task
              break
            }
          }
          if (nextTask === undefined) break
          const task = nextTask
          pending.delete(task.task_id)
          running.set(
            task.task_id,
            this.executeTask(task, executor, options, results, plannedById).then((result) => {
              running.delete(task.task_id)
              results.set(task.task_id, result)
              return result
            }),
          )
        }
      }
      if (pending.size > 0 && running.size === 0) {
        const ids = [...pending.keys()]
        throw invalidPlan(`Scheduler stalled with pending tasks: ${ids.join(', ')}`, { tasks: ids })
      }
      if (running.size > 0) await Promise.race(running.values())
    }
  }

  private async executeTask(
    task: TaskPacket,
    executor: ExecutorAdapter,
    options: EffectiveOptions,
    results: ReadonlyMap<string, TaskResult>,
    plannedById: ReadonlyMap<string, TaskPacket>,
  ): Promise<TaskResult> {
    const startedMs = options.now()
    const startedAt = new Date(startedMs).toISOString()
    const timeoutMs = options.taskTimeouts[task.task_id] ?? options.timeoutMs
    const controller = new AbortController()
    const externalSignal = options.signal
    let abort: TaskAbortState | undefined
    const triggerAbort = (kind: 'timeout' | 'external', message: string): void => {
      if (abort !== undefined) return
      abort = { kind, message }
      controller.abort(new Error(message))
    }
    const onExternalAbort = (): void => triggerAbort('external', `Task ${task.task_id} cancelled`)
    if (externalSignal !== undefined) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      if (externalSignal.aborted) onExternalAbort()
    }
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    if (timeoutMs !== undefined && abort === undefined) {
      timeoutTimer = setTimeout(
        () => triggerAbort('timeout', `Task ${task.task_id} timed out after ${timeoutMs}ms`),
        timeoutMs,
      )
    }
    try {
      const ctx: TaskRunContext = {
        task,
        executor,
        options,
        controller,
        timeoutMs,
        getAbort: () => abort,
      }
      const outcome = await this.runTaskSession(ctx, taskWithDependencyResults(task, results, plannedById))
      return resultFromOutcome(task, startedAt, startedMs, options.now(), outcome)
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }

  private async runTaskSession(ctx: TaskRunContext, promptTask: TaskPacket = ctx.task): Promise<TaskOutcome> {
    const { task, executor, options, controller, timeoutMs, getAbort } = ctx
    const events: ExecutorEvent[] = []
    let session: ExecutorSession | undefined
    let sessionClosed = false
    let eventPump: Promise<void> | undefined
    let eventPumpError: unknown
    const abortOutcome = (
      sessionId: string | null,
      collected: readonly ExecutorEvent[],
      cleanupErrors: readonly ExecutorErrorInfo[] = [],
    ): TaskOutcome => {
      const currentAbort = getAbort()
      const isTimeout = currentAbort?.kind === 'timeout'
      const error: ExecutorErrorInfo = isTimeout
        ? {
            code: SCHEDULER_ERROR_CODES.TIMEOUT,
            message: currentAbort?.message ?? '',
            ...(timeoutMs !== undefined ? { details: { timeoutMs } } : {}),
          }
        : {
            code: SCHEDULER_ERROR_CODES.CANCELLED,
            message: currentAbort?.message || `Task ${task.task_id} cancelled`,
          }
      return makeOutcome(isTimeout ? 'timed_out' : 'cancelled', addExtraErrors(error, 'cleanupErrors', cleanupErrors), {
        events: collected,
        artifacts: collectArtifacts(collected, undefined),
        sessionId,
      })
    }
    const closeSession = async (cancelReason: string | undefined): Promise<ExecutorErrorInfo[]> => {
      const cleanupErrors: ExecutorErrorInfo[] = []
      if (session === undefined || sessionClosed) return cleanupErrors
      sessionClosed = true
      const activeSession = session
      if (cancelReason !== undefined && executor.capabilities.cancel) {
        try {
          await withCleanupTimeout(
            Promise.resolve(executor.cancel(activeSession, cancelReason)),
            options.cleanupTimeoutMs,
            `cancel task ${task.task_id}`,
          )
        } catch (error) {
          cleanupErrors.push(normalizeExecutorError(error, SCHEDULER_ERROR_CODES.CANCEL_FAILED))
        }
      }
      try {
        await withCleanupTimeout(
          Promise.resolve(executor.close(activeSession)),
          options.cleanupTimeoutMs,
          `close task ${task.task_id}`,
        )
      } catch (error) {
        cleanupErrors.push(normalizeExecutorError(error, SCHEDULER_ERROR_CODES.CLOSE_FAILED))
      }
      if (eventPump !== undefined) {
        try {
          await withCleanupTimeout(eventPump, options.cleanupTimeoutMs, `event stream drain for task ${task.task_id}`)
        } catch (error) {
          cleanupErrors.push(normalizeExecutorError(error, SCHEDULER_ERROR_CODES.EVENT_STREAM_FAILED))
        }
      }
      return cleanupErrors
    }
    if (getAbort() !== undefined) return abortOutcome(null, [])
    const sessionInput: ExecutorSessionInput = {
      task,
      role: task.role,
      workspace: options.workspace,
      signal: controller.signal,
      ...(options.model !== undefined ? { model: options.model } : {}),
    }
    const createPromise = Promise.resolve(executor.createSession(sessionInput))
    try {
      session = await raceAbort(createPromise, controller.signal)
    } catch (error) {
      if (getAbort() !== undefined) {
        // createSession may resolve after timeout/abort; close the late session best-effort.
        createPromise.then(
          (lateSession) => {
            Promise.resolve(executor.close(lateSession)).catch(() => {})
          },
          () => {},
        )
        return abortOutcome(null, [])
      }
      return makeOutcome('failed', normalizeExecutorError(error, SCHEDULER_ERROR_CODES.SESSION_FAILED))
    }
    if (getAbort() !== undefined) {
      return abortOutcome(session.id, [], await closeSession(getAbort()?.message))
    }
    try {
      const iterable = executor.events(session)
      eventPump = (async () => {
        try {
          for await (const event of iterable) events.push(event)
        } catch (error) {
          eventPumpError = error
        }
      })()
    } catch (error) {
      eventPumpError = error
    }
    const promptOptions: ExecutorPromptOptions = {
      signal: controller.signal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }
    let promptResult: ExecutorPromptResult | undefined
    let promptError: unknown
    try {
      promptResult = await raceAbort(
        Promise.resolve(executor.prompt(session, formatTaskPacketPrompt(promptTask), promptOptions)),
        controller.signal,
      )
    } catch (error) {
      promptError = error
    }
    const sessionId = session.id
    if (getAbort() !== undefined) {
      const cleanupErrors = await closeSession(getAbort()?.message)
      return abortOutcome(sessionId, [...events], cleanupErrors)
    }
    if (promptError !== undefined || promptResult === undefined) {
      const cleanupErrors = await closeSession(undefined)
      const collected = [...events]
      let error = normalizeExecutorError(promptError, SCHEDULER_ERROR_CODES.FAILED)
      if (eventPumpError !== undefined) {
        const pumpError = normalizeExecutorError(eventPumpError, SCHEDULER_ERROR_CODES.EVENT_STREAM_FAILED)
        error = addExtraErrors(error, 'auxiliaryErrors', [pumpError])
      }
      error = addExtraErrors(error, 'cleanupErrors', cleanupErrors)
      return makeOutcome('failed', error, {
        events: collected,
        artifacts: collectArtifacts(collected, undefined),
        sessionId,
      })
    }
    const cleanupErrors = await closeSession(undefined)
    const collected = [...events]
    let error: ExecutorErrorInfo | null =
      promptResult.status === 'failed' || promptResult.error !== undefined
        ? (promptResult.error ?? {
            code: SCHEDULER_ERROR_CODES.FAILED,
            message: `Task ${task.task_id} failed without error details`,
          })
        : null
    if (eventPumpError !== undefined) {
      const pumpError = normalizeExecutorError(eventPumpError, SCHEDULER_ERROR_CODES.EVENT_STREAM_FAILED)
      error = error === null ? pumpError : addExtraErrors(error, 'auxiliaryErrors', [pumpError])
    }
    if (cleanupErrors.length > 0) {
      if (error === null) {
        error = {
          code: cleanupErrors[0]?.code ?? SCHEDULER_ERROR_CODES.CLOSE_FAILED,
          message: `Task ${task.task_id} cleanup failed: ${cleanupErrors.map((item) => item.message).join('; ')}`,
          details: { cleanupErrors },
        }
      } else {
        error = addExtraErrors(error, 'cleanupErrors', cleanupErrors)
      }
    }
    return makeOutcome(error === null ? 'succeeded' : 'failed', error, {
      text: promptResult.text,
      events: collected,
      artifacts: collectArtifacts(collected, promptResult.artifacts),
      sessionId,
    })
  }
}

function normalizePlan(input: SchedulerPlanInput): SchedulerPlan {
  if ('tasks' in input) return input
  return { tasks: input }
}

function invalidPlan(message: string, details?: Readonly<Record<string, unknown>>): SchedulerError {
  return new SchedulerError(SCHEDULER_ERROR_CODES.INVALID_PLAN, message, details)
}

function cycleError(message: string, details?: Readonly<Record<string, unknown>>): SchedulerError {
  return new SchedulerError(SCHEDULER_ERROR_CODES.DEPENDENCY_CYCLE, message, details)
}

function validatePlan(plan: SchedulerPlan): ValidatedPlan {
  const tasks = plan.tasks
  const byId = new Map<string, TaskPacket>()
  for (const task of tasks) {
    if (byId.has(task.task_id)) throw invalidPlan(`Duplicate task_id: ${task.task_id}`, { taskId: task.task_id })
    if (!Number.isInteger(task.wave) || task.wave < 0) {
      throw invalidPlan(`Task ${task.task_id} has invalid wave ${String(task.wave)}`, { taskId: task.task_id, wave: task.wave })
    }
    byId.set(task.task_id, task)
  }

  let runId = plan.runId ?? 'run-empty'
  const first = tasks[0]
  if (first !== undefined) {
    runId = plan.runId ?? first.run_id
    for (const task of tasks) {
      if (task.run_id !== runId) {
        throw invalidPlan(`Task ${task.task_id} has run_id ${task.run_id}, expected ${runId}`, {
          taskId: task.task_id,
          expectedRunId: runId,
          actualRunId: task.run_id,
        })
      }
    }
  }

  const depsByTask = new Map<string, readonly string[]>()
  for (const task of tasks) {
    const deps = [...new Set(task.dependencies)]
    for (const depId of deps) {
      if (depId === task.task_id) throw cycleError(`Task ${task.task_id} depends on itself`, { taskId: task.task_id })
      const dep = byId.get(depId)
      if (dep === undefined) {
        throw invalidPlan(`Task ${task.task_id} depends on unknown task ${depId}`, { taskId: task.task_id, dependency: depId })
      }
      if (dep.wave > task.wave) {
        throw invalidPlan(
          `Task ${task.task_id} (wave ${task.wave}) cannot depend on later-wave task ${depId} (wave ${dep.wave})`,
          { taskId: task.task_id, dependency: depId, taskWave: task.wave, dependencyWave: dep.wave },
        )
      }
    }
    depsByTask.set(task.task_id, deps)
  }

  // Kahn topological check catches cycles, including cycles within a wave.
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    indegree.set(task.task_id, depsByTask.get(task.task_id)?.length ?? 0)
    dependents.set(task.task_id, [])
  }
  for (const [taskId, deps] of depsByTask) for (const depId of deps) dependents.get(depId)?.push(taskId)
  const queue: string[] = []
  for (const [taskId, degree] of indegree) if (degree === 0) queue.push(taskId)
  let head = 0
  let visited = 0
  while (head < queue.length) {
    const taskId = queue[head]
    head += 1
    if (taskId === undefined) break
    visited += 1
    for (const dependentId of dependents.get(taskId) ?? []) {
      const nextDegree = (indegree.get(dependentId) ?? 0) - 1
      indegree.set(dependentId, nextDegree)
      if (nextDegree === 0) queue.push(dependentId)
    }
  }
  if (visited !== tasks.length) {
    const cycleTasks = [...indegree.entries()].filter(([, degree]) => degree > 0).map(([taskId]) => taskId)
    throw cycleError(`Dependency cycle detected involving tasks: ${cycleTasks.join(', ')}`, { tasks: cycleTasks })
  }

  const waves = [...new Set(tasks.map((task) => task.wave))].sort((a, b) => a - b)
  const byWave = new Map<number, TaskPacket[]>()
  for (const wave of waves) byWave.set(wave, [])
  for (const task of tasks) byWave.get(task.wave)?.push(task)
  return { runId, ordered: tasks, waves, byWave, depsByTask }
}

function validateConcurrencyLimits(limits: ConcurrencyLimits | undefined): number {
  if (limits === undefined) return Number.POSITIVE_INFINITY
  const caps: number[] = []
  const entries: readonly (readonly [keyof ConcurrencyLimits, number | undefined])[] = [
    ['maxConcurrentChildren', limits.maxConcurrentChildren],
    ['maxThreads', limits.maxThreads],
  ]
  for (const [name, value] of entries) {
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 1) {
      throw invalidPlan(`${name} must be a positive integer`, { [name]: value })
    }
    caps.push(value)
  }
  return caps.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...caps)
}

function validateDuration(value: number | undefined, label: string): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value <= 0) throw invalidPlan(`${label} must be a positive finite number`, { [label]: value })
}

function makeOutcome(
  status: TaskExecutionStatus,
  error: ExecutorErrorInfo | null,
  fields: {
    readonly text?: string
    readonly events?: readonly ExecutorEvent[]
    readonly artifacts?: readonly ExecutorArtifact[]
    readonly sessionId?: string | null
  } = {},
): TaskOutcome {
  return {
    status,
    text: fields.text ?? '',
    events: fields.events ?? [],
    artifacts: fields.artifacts ?? [],
    sessionId: fields.sessionId ?? null,
    error,
  }
}

function resultFromOutcome(task: TaskPacket, startedAt: string, startedMs: number, completedMs: number, outcome: TaskOutcome): TaskResult {
  return {
    taskId: task.task_id, runId: task.run_id,
    role: task.role, wave: task.wave,
    status: outcome.status, text: outcome.text,
    artifacts: outcome.artifacts, events: outcome.events,
    sessionId: outcome.sessionId, error: outcome.error,
    startedAt,
    completedAt: new Date(completedMs).toISOString(),
    durationMs: Math.max(0, completedMs - startedMs),
  }
}

function terminalTaskResult(task: TaskPacket, status: TaskExecutionStatus, error: ExecutorErrorInfo, nowMs: number): TaskResult {
  const timestamp = new Date(nowMs).toISOString()
  return resultFromOutcome(task, timestamp, nowMs, nowMs, makeOutcome(status, error))
}

function cancelledBeforeStartResult(task: TaskPacket, nowMs: number): TaskResult {
  return terminalTaskResult(task, 'cancelled', { code: SCHEDULER_ERROR_CODES.CANCELLED, message: `Task ${task.task_id} cancelled before start` }, nowMs)
}

function skippedDependencyResult(task: TaskPacket, dep: string, status: TaskExecutionStatus, nowMs: number): TaskResult {
  const error: ExecutorErrorInfo = {
    code: SCHEDULER_ERROR_CODES.DEPENDENCY_FAILED,
    message: `Task ${task.task_id} skipped: dependency ${dep} ended with status ${status}`,
    details: { dependency: dep, dependencyStatus: status },
  }
  return terminalTaskResult(task, 'skipped', error, nowMs)
}

function collectArtifacts(events: readonly ExecutorEvent[], resultArtifacts: readonly ExecutorArtifact[] | undefined): ExecutorArtifact[] {
  const artifacts: ExecutorArtifact[] = []
  const seen = new Set<string>()
  const add = (artifact: ExecutorArtifact): void => {
    const key = `${artifact.name}\u0000${artifact.path ?? ''}\u0000${artifact.sha256 ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    artifacts.push(artifact)
  }
  for (const event of events) {
    if (event.type !== 'artifact') continue
    add({
      name: event.name,
      ...(event.path !== undefined ? { path: event.path } : {}),
      ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
      ...(event.description !== undefined ? { description: event.description } : {}),
    })
  }
  for (const artifact of resultArtifacts ?? []) add(artifact)
  return artifacts
}

function normalizeExecutorError(error: unknown, fallbackCode: string): ExecutorErrorInfo {
  const candidate = typeof error === 'object' && error !== null
    ? (error as { code?: unknown; message?: unknown; retryable?: unknown; details?: unknown })
    : undefined
  if (candidate !== undefined && typeof candidate.message === 'string') {
    const code = typeof candidate.code === 'string' && candidate.code.length > 0 ? candidate.code : fallbackCode
    const details = typeof candidate.details === 'object' && candidate.details !== null && !Array.isArray(candidate.details)
      ? (candidate.details as Readonly<Record<string, unknown>>)
      : undefined
    return {
      code,
      message: candidate.message,
      ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
      ...(details !== undefined ? { details } : {}),
    }
  }
  return { code: fallbackCode, message: typeof error === 'string' ? error : 'Unknown executor failure' }
}

function addExtraErrors(error: ExecutorErrorInfo, key: 'cleanupErrors' | 'auxiliaryErrors', extra: readonly ExecutorErrorInfo[]): ExecutorErrorInfo {
  if (extra.length === 0) return error
  return { ...error, details: { ...(error.details ?? {}), [key]: extra } }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('Aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason ?? new Error('Aborted')) }
    const settle = (complete: () => void): void => {
      signal.removeEventListener('abort', onAbort)
      complete()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => settle(() => (signal.aborted ? reject(signal.reason ?? new Error('Aborted')) : resolve(value))),
      (error: unknown) => settle(() => (signal.aborted ? reject(signal.reason ?? new Error('Aborted')) : reject(error))),
    )
  })
}

async function withCleanupTimeout<T>(operation: Promise<T>, cleanupTimeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      const timeoutError = new SchedulerError(SCHEDULER_ERROR_CODES.CLEANUP_TIMEOUT, `${label} timed out after ${cleanupTimeoutMs}ms`)
      timer = setTimeout(() => reject(timeoutError), cleanupTimeoutMs)
      operation.then(resolve, reject)
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function countResults(results: readonly TaskResult[]): SchedulerCounts {
  const tally = (status: TaskExecutionStatus): number => results.filter((result) => result.status === status).length
  return {
    total: results.length,
    succeeded: tally('succeeded'),
    failed: tally('failed'),
    timedOut: tally('timed_out'),
    cancelled: tally('cancelled'),
    skipped: tally('skipped'),
  }
}

function runStatus(counts: SchedulerCounts): RunSummary['status'] {
  if (counts.cancelled > 0) return 'cancelled'
  if (counts.failed > 0 || counts.timedOut > 0 || counts.skipped > 0) return 'failed'
  return 'succeeded'
}
