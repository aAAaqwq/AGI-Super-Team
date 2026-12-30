import type {
  ExecutorAdapter,
  ExecutorArtifact,
  ExecutorCapabilities,
  ExecutorEvent,
  ExecutorEventPayload,
  ExecutorPromptOptions,
  ExecutorPromptResult,
  ExecutorSession,
  ExecutorSessionInput,
} from '@ast/executors'
import { EXECUTOR_ERROR_CODES, ExecutorAdapterError } from '@ast/executors'
import {
  DSH_SESSION_ERROR_CODES,
  DshSessionError,
  type DshSessionEvent,
} from '@ast/runtime-dsh/session'
import type { RunPlan } from '../assembler/assembler.js'
import type { AstDelegateArguments } from '../delegate/schema.js'
import { flushEventLoop } from './async.js'
import { simpleDelegateTask } from './delegate-routing.js'
import { ROLE_BUDGET_EXCEEDED } from './role-budget.js'
import {
  ChatRuntimeError,
  SessionPool,
  type PooledRoleSession,
} from './session-pool.js'

/**
 * ExecutorAdapter backed by the chat SessionPool.
 *
 * Normal tasks borrow persistent role sessions so a later role switch can
 * resume their work. Only isolated model routes own a disposable process.
 * Cancellation terminates the process because dsh has no cancel RPC.
 */

class TaskEventQueue implements AsyncIterable<ExecutorEvent> {
  private readonly items: ExecutorEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<ExecutorEvent>) => void> = []
  private closed = false

  push(item: ExecutorEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ExecutorEvent> {
    return {
      next: (): Promise<IteratorResult<ExecutorEvent>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolveNext) => {
          this.waiters.push(resolveNext)
        })
      },
      return: (): Promise<IteratorResult<ExecutorEvent>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

interface TaskSessionState {
  readonly session: ExecutorSession
  readonly pooled: PooledRoleSession
  readonly queue: TaskEventQueue
  nextSequence: number
  closed: boolean
}

function mapSessionEvent(event: DshSessionEvent): ExecutorEventPayload | undefined {
  switch (event.type) {
    case 'status':
      return {
        type: 'status',
        state: event.state,
        ...(event.message !== undefined ? { message: event.message } : {}),
      }
    case 'text':
      return { type: 'text', text: event.text }
    case 'tool':
      return {
        type: 'tool',
        name: event.name,
        phase: event.phase,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
      }
    case 'delegation':
      return {
        type: 'delegation',
        toRole: event.toRole !== undefined && event.toRole.length > 0 ? event.toRole : 'subagent',
        ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
      }
    case 'artifact':
      return {
        type: 'artifact',
        name: event.name,
        ...(event.path !== undefined ? { path: event.path } : {}),
        ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
      }
    case 'error':
      return {
        type: 'error',
        code: event.code,
        message: event.message,
        ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
        ...(event.details !== undefined ? { details: event.details } : {}),
      }
    case 'usage':
    case 'context':
      return undefined
  }
}

export function mapPoolError(error: unknown): ExecutorAdapterError {
  if (error instanceof ExecutorAdapterError) return error
  if (error instanceof DshSessionError) {
    return mapDshSessionError(error.code, error.message, error.details, error)
  }
  if (error instanceof ChatRuntimeError) {
    if (error.code === ROLE_BUDGET_EXCEEDED) {
      return new ExecutorAdapterError(error.code, error.message, {
        ...(error.details !== undefined ? { details: error.details } : {}),
        retryable: false,
        cause: error,
      })
    }
    if (error.code === 'AST_EXECUTOR_CANCELLED') {
      return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCELLED, error.message, {
        details: { dshCode: error.code, ...(error.details !== undefined ? { dshDetails: error.details } : {}) },
        cause: error,
      })
    }
    if (error.code === DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED || error.code === 'AST_EXECUTOR_RESUME_FAILED') {
      return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.RESUME_FAILED, error.message, {
        details: { dshCode: error.code, ...(error.details !== undefined ? { dshDetails: error.details } : {}) },
        cause: error,
      })
    }
    if (error.code === DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED) {
      return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, error.message, {
        details: { dshCode: error.code },
        cause: error,
      })
    }
    return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.FAILED, error.message, {
      details: { dshCode: error.code, ...(error.details !== undefined ? { dshDetails: error.details } : {}) },
      cause: error,
    })
  }
  if (error instanceof Error) {
    return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.FAILED, error.message, { cause: error })
  }
  return new ExecutorAdapterError(
    EXECUTOR_ERROR_CODES.FAILED,
    typeof error === 'string' ? error : 'Unknown session pool executor error',
  )
}

function mapDshSessionError(
  code: string,
  message: string,
  details: Readonly<Record<string, unknown>> | undefined,
  cause: unknown,
): ExecutorAdapterError {
  let mapped: string
  switch (code) {
    case DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED:
    case DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED:
      mapped = EXECUTOR_ERROR_CODES.CANCELLED
      break
    case DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT:
      mapped = EXECUTOR_ERROR_CODES.TIMEOUT
      break
    case DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED:
      mapped = EXECUTOR_ERROR_CODES.SESSION_CLOSED
      break
    case DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR:
      mapped = EXECUTOR_ERROR_CODES.EVENT_STREAM_FAILED
      break
    case DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE:
      mapped = EXECUTOR_ERROR_CODES.INVALID_STATE
      break
    case DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED:
      mapped = EXECUTOR_ERROR_CODES.RESUME_FAILED
      break
    default:
      mapped = EXECUTOR_ERROR_CODES.FAILED
      break
  }
  return new ExecutorAdapterError(mapped, message, {
    details: { dshCode: code, ...(details !== undefined ? { dshDetails: details } : {}) },
    cause,
  })
}

export interface SessionPoolExecutorOptions {
  readonly pool: SessionPool
  readonly chatId: string
  readonly workspace?: string | undefined
}

export class SessionPoolExecutor implements ExecutorAdapter {
  readonly id = 'session-pool'
  readonly capabilities: ExecutorCapabilities
  private readonly pool: SessionPool
  private readonly chatId: string
  private readonly workspace: string | undefined
  private readonly states = new Map<string, TaskSessionState>()
  private simpleTask: ExecutorSessionInput['task'] | undefined

  constructor(options: SessionPoolExecutorOptions) {
    this.pool = options.pool
    this.chatId = options.chatId
    this.workspace = options.workspace
    this.capabilities = {
      streaming: true,
      cancel: true,
      resume: true,
      approval: options.pool.approvalEnabled,
      tools: true,
      delegation: true,
      artifacts: true,
    }
  }

  observePlan(plan: RunPlan, complexity: AstDelegateArguments['complexity']): void {
    this.simpleTask = simpleDelegateTask(plan, complexity)
  }

  async createSession(input: ExecutorSessionInput): Promise<ExecutorSession> {
    const workspace = input.workspace ?? this.workspace
    const simple = this.simpleTask
    const eligible = simple !== undefined && simple.run_id === input.task.run_id &&
      simple.task_id === input.task.task_id && simple.role === input.role
    const pooled = await this.pool.acquire(this.chatId, input.role, {
      ...(eligible ? { simpleTask: { schedulerModel: input.model } } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    }).catch((error: unknown) => {
      throw mapPoolError(error)
    })
    const session: ExecutorSession = {
      id: pooled.sessionId,
      taskId: input.task.task_id,
      role: input.role,
      createdAt: new Date().toISOString(),
    }
    const state: TaskSessionState = {
      session,
      pooled,
      queue: new TaskEventQueue(),
      nextSequence: 1,
      closed: false,
    }
    this.states.set(input.task.task_id, state)
    return session
  }

  async prompt(
    session: ExecutorSession,
    text: string,
    options: ExecutorPromptOptions = {},
  ): Promise<ExecutorPromptResult> {
    const state = this.requireState(session)
    if (state.closed) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, `Session ${session.id} is closed`)
    }
    const emit = (dshEvent: DshSessionEvent): void => {
      if (state.closed) return
      const payload = mapSessionEvent(dshEvent)
      if (payload === undefined) return
      const envelope = {
        ...payload,
        sessionId: session.id,
        taskId: session.taskId,
        sequence: state.nextSequence,
        timestamp: new Date().toISOString(),
      } as ExecutorEvent
      state.nextSequence += 1
      state.queue.push(envelope)
    }
    try {
      const result = await state.pooled.prompt(text, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        onEvent: emit,
      })
      await flushEventLoop()
      const artifacts: ExecutorArtifact[] | undefined =
        result.artifacts !== undefined && result.artifacts.length > 0
          ? result.artifacts.map((artifact) => ({
              name: artifact.name,
              ...(artifact.path !== undefined ? { path: artifact.path } : {}),
              ...(artifact.sha256 !== undefined ? { sha256: artifact.sha256 } : {}),
              ...(artifact.description !== undefined ? { description: artifact.description } : {}),
            }))
          : undefined
      return {
        status: 'completed',
        text: result.text,
        ...(artifacts !== undefined ? { artifacts } : {}),
      }
    } catch (error) {
      await flushEventLoop()
      throw mapPoolError(error)
    }
  }

  async cancel(session: ExecutorSession, reason?: string): Promise<void> {
    const state = this.requireState(session)
    try {
      await state.pooled.cancel(reason)
    } catch (error) {
      throw new ExecutorAdapterError(
        EXECUTOR_ERROR_CODES.CANCEL_FAILED,
        error instanceof Error ? error.message : 'Failed to cancel pooled dsh session',
        { cause: error },
      )
    }
  }

  events(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    return this.requireState(session).queue
  }

  /** Only task-scoped routes own their process. Normal sessions remain available for role switches. */
  async close(session: ExecutorSession): Promise<void> {
    const state = this.requireState(session)
    if (state.closed) return
    state.closed = true
    await flushEventLoop()
    state.queue.close()
    if (state.pooled.isolated) await state.pooled.close()
  }

  private requireState(session: ExecutorSession): TaskSessionState {
    const state = this.states.get(session.taskId)
    if (state === undefined) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_SESSION, `Unknown session pool task session: ${session.id}`)
    }
    return state
  }
}
