import type { TaskPacket } from '@ast/contracts'
import {
  EXECUTOR_ERROR_CODES,
  ExecutorAdapterError,
  toExecutorErrorInfo,
  type ExecutorAdapter,
  type ExecutorArtifact,
  type ExecutorArtifactEventPayload,
  type ExecutorCapabilities,
  type ExecutorDelegationEventPayload,
  type ExecutorErrorEventPayload,
  type ExecutorEvent,
  type ExecutorEventPayload,
  type ExecutorPromptOptions,
  type ExecutorPromptResult,
  type ExecutorSession,
  type ExecutorSessionInput,
  type ExecutorStatusEventPayload,
  type ExecutorTextEventPayload,
  type ExecutorToolEventPayload,
} from './adapter.js'

type WithDelay<T> = T & { readonly delayMs?: number }

export type MockEventTemplate =
  | WithDelay<ExecutorStatusEventPayload>
  | WithDelay<ExecutorTextEventPayload>
  | WithDelay<ExecutorToolEventPayload>
  | WithDelay<ExecutorDelegationEventPayload>
  | WithDelay<ExecutorArtifactEventPayload>
  | WithDelay<ExecutorErrorEventPayload>

export interface MockScriptError {
  readonly code?: string
  readonly message: string
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
}

/**
 * How `cancel()` behaves for a scripted session:
 * - `abort` (default): pending prompt steps reject with `AST_EXECUTOR_CANCELLED`.
 * - `ignore`: cancel is recorded but the prompt keeps running (close still ends it).
 * - `reject`: `cancel()` itself rejects; the prompt keeps running until close.
 */
export type MockCancelBehavior = 'abort' | 'ignore' | 'reject'

export interface MockScript {
  readonly text?: string
  readonly events?: readonly MockEventTemplate[]
  readonly artifacts?: readonly ExecutorArtifact[]
  /** Delay after scripted events and before resolving/throwing. */
  readonly delayMs?: number
  readonly error?: string | MockScriptError
  readonly cancelBehavior?: MockCancelBehavior
}

export type MockCallMethod = 'createSession' | 'events' | 'prompt' | 'cancel' | 'close'

export interface MockExecutorCall {
  readonly method: MockCallMethod
  readonly at: number
  readonly sessionId: string
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly text?: string
  readonly reason?: string
}

export interface MockExecutorStats {
  readonly sessionsCreated: number
  readonly sessionsClosed: number
  readonly activePrompts: number
  readonly maxConcurrentPrompts: number
  readonly cancels: number
}

export interface MockExecutorOptions {
  readonly id?: string
  readonly capabilities?: Partial<ExecutorCapabilities>
  /** Keyed by task_id first, then by role id. */
  readonly scripts?: Readonly<Record<string, MockScript>>
  readonly defaultScript?: MockScript
  readonly onCall?: (call: MockExecutorCall) => void
}

const DEFAULT_CAPABILITIES: ExecutorCapabilities = {
  streaming: true,
  cancel: true,
  resume: false,
  approval: false,
  tools: true,
  delegation: true,
  artifacts: true,
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(item: T): void {
    if (this.closed) throw new Error('Cannot push to a closed queue')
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

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => {
          this.waiters.push(resolve)
        })
      },
      return: (): Promise<IteratorResult<T>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

interface MockSessionState {
  readonly session: ExecutorSession
  readonly script: MockScript
  readonly queue: AsyncEventQueue<ExecutorEvent>
  readonly lifecycle: AbortController
  readonly cancelBehavior: MockCancelBehavior
  nextSequence: number
  promptStarted: boolean
  closed: boolean
}

function normalizeAbortReason(reason: unknown, fallbackMessage: string): Error {
  if (reason instanceof ExecutorAdapterError) return reason
  if (reason instanceof Error) {
    const code = (reason as Error & { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return reason
    return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCELLED, reason.message || fallbackMessage, { cause: reason })
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCELLED, reason)
  }
  return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCELLED, fallbackMessage)
}

function waitForDelay(ms: number, state: MockSessionState, externalSignal?: AbortSignal): Promise<void> {
  const lifecycleSignal = state.lifecycle.signal
  const immediateReason = lifecycleSignal.aborted
    ? lifecycleSignal.reason
    : externalSignal?.aborted
      ? externalSignal.reason
      : undefined
  if (lifecycleSignal.aborted || externalSignal?.aborted) {
    return Promise.reject(normalizeAbortReason(immediateReason, 'Session aborted'))
  }
  if (ms <= 0) return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    function cleanup(): void {
      if (timer !== undefined) clearTimeout(timer)
      lifecycleSignal.removeEventListener('abort', onLifecycleAbort)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }

    function finish(): void {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    function fail(reason: unknown): void {
      if (settled) return
      settled = true
      cleanup()
      reject(normalizeAbortReason(reason, 'Session aborted'))
    }

    function onLifecycleAbort(): void {
      fail(lifecycleSignal.reason)
    }

    function onExternalAbort(): void {
      fail(externalSignal?.reason)
    }

    lifecycleSignal.addEventListener('abort', onLifecycleAbort, { once: true })
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    timer = setTimeout(finish, ms)
  })
}

/**
 * In-memory ExecutorAdapter for tests and dry runs. No network, no filesystem
 * writes; scripts resolve by task_id first, then by role id, then defaultScript.
 */
export class MockExecutor implements ExecutorAdapter {
  readonly id: string
  readonly capabilities: ExecutorCapabilities

  private readonly scripts: Readonly<Record<string, MockScript>>
  private readonly defaultScript: MockScript
  private readonly onCall: ((call: MockExecutorCall) => void) | undefined
  private readonly callsLog: MockExecutorCall[] = []
  private readonly sessions = new Map<string, MockSessionState>()

  private nextSessionNumber = 1
  private activePrompts = 0
  private maxConcurrentPrompts = 0
  private sessionsCreated = 0
  private sessionsClosed = 0
  private cancels = 0

  constructor(options: MockExecutorOptions = {}) {
    this.id = options.id ?? 'mock'
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities }
    this.scripts = options.scripts ?? {}
    this.defaultScript = options.defaultScript ?? {}
    this.onCall = options.onCall
  }

  get calls(): readonly MockExecutorCall[] {
    return [...this.callsLog]
  }

  get stats(): MockExecutorStats {
    return {
      sessionsCreated: this.sessionsCreated,
      sessionsClosed: this.sessionsClosed,
      activePrompts: this.activePrompts,
      maxConcurrentPrompts: this.maxConcurrentPrompts,
      cancels: this.cancels,
    }
  }

  reset(): void {
    if (this.activePrompts > 0) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_STATE, 'Cannot reset MockExecutor while prompts are active')
    }
    this.callsLog.length = 0
    this.sessions.clear()
    this.nextSessionNumber = 1
    this.maxConcurrentPrompts = 0
    this.sessionsCreated = 0
    this.sessionsClosed = 0
    this.cancels = 0
  }

  async createSession(input: ExecutorSessionInput): Promise<ExecutorSession> {
    const session: ExecutorSession = {
      id: `${this.id}-session-${this.nextSessionNumber}`,
      taskId: input.task.task_id,
      role: input.role,
      createdAt: new Date().toISOString(),
    }
    this.nextSessionNumber += 1
    const script = this.resolveScript(input)
    const state: MockSessionState = {
      session,
      script,
      queue: new AsyncEventQueue<ExecutorEvent>(),
      lifecycle: new AbortController(),
      cancelBehavior: script.cancelBehavior ?? 'abort',
      nextSequence: 1,
      promptStarted: false,
      closed: false,
    }
    this.sessions.set(session.id, state)
    this.sessionsCreated += 1
    this.recordCall('createSession', state)
    return session
  }

  events(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    const state = this.requireSession(session)
    this.recordCall('events', state)
    return state.queue
  }

  async prompt(session: ExecutorSession, text: string, options: ExecutorPromptOptions = {}): Promise<ExecutorPromptResult> {
    const state = this.requireSession(session)
    if (state.closed) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, `Session ${session.id} is closed`)
    }
    if (state.promptStarted) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_STATE, `Session ${session.id} already has a prompt`)
    }
    state.promptStarted = true
    this.recordCall('prompt', state, { text })
    this.activePrompts += 1
    if (this.activePrompts > this.maxConcurrentPrompts) this.maxConcurrentPrompts = this.activePrompts

    try {
      const script = state.script
      for (const template of script.events ?? []) {
        const { delayMs, ...payload } = template
        await waitForDelay(delayMs ?? 0, state, options.signal)
        this.emit(state, payload as ExecutorEventPayload)
      }

      await waitForDelay(script.delayMs ?? 0, state, options.signal)

      if (script.error !== undefined) {
        const info = toExecutorErrorInfo(script.error, EXECUTOR_ERROR_CODES.FAILED)
        throw new ExecutorAdapterError(info.code, info.message, {
          ...(info.retryable !== undefined ? { retryable: info.retryable } : {}),
          ...(info.details !== undefined ? { details: info.details } : {}),
        })
      }

      return {
        status: 'completed',
        text: script.text ?? '',
        ...(script.artifacts !== undefined ? { artifacts: script.artifacts } : {}),
      }
    } finally {
      this.activePrompts -= 1
    }
  }

  async cancel(session: ExecutorSession, reason?: string): Promise<void> {
    const state = this.requireSession(session)
    this.recordCall('cancel', state, reason !== undefined ? { reason } : undefined)
    this.cancels += 1
    if (state.closed) return
    if (state.cancelBehavior === 'reject') {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCEL_FAILED, reason ?? 'Mock cancel rejected')
    }
    if (state.cancelBehavior === 'abort' && !state.lifecycle.signal.aborted) {
      state.lifecycle.abort(
        new ExecutorAdapterError(EXECUTOR_ERROR_CODES.CANCELLED, reason ?? 'Session cancelled'),
      )
    }
  }

  async close(session: ExecutorSession): Promise<void> {
    const state = this.requireSession(session)
    this.recordCall('close', state)
    if (state.closed) return
    state.closed = true
    this.sessionsClosed += 1
    if (!state.lifecycle.signal.aborted) {
      state.lifecycle.abort(new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, 'Session closed'))
    }
    state.queue.close()
  }

  private resolveScript(input: ExecutorSessionInput): MockScript {
    return this.scripts[input.task.task_id] ?? this.scripts[input.role] ?? this.defaultScript
  }

  private requireSession(session: ExecutorSession): MockSessionState {
    const state = this.sessions.get(session.id)
    if (state === undefined) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_SESSION, `Unknown mock session: ${session.id}`)
    }
    return state
  }

  private recordCall(
    method: MockCallMethod,
    state: MockSessionState,
    extra?: { readonly text?: string; readonly reason?: string },
  ): void {
    const call: MockExecutorCall = {
      method,
      at: Date.now(),
      sessionId: state.session.id,
      taskId: state.session.taskId,
      role: state.session.role,
      ...(extra?.text !== undefined ? { text: extra.text } : {}),
      ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
    }
    this.callsLog.push(call)
    this.onCall?.(call)
  }

  private emit(state: MockSessionState, payload: ExecutorEventPayload): void {
    if (state.closed) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, 'Cannot emit events on a closed session')
    }
    const event = {
      ...payload,
      sessionId: state.session.id,
      taskId: state.session.taskId,
      sequence: state.nextSequence,
      timestamp: new Date().toISOString(),
    } as ExecutorEvent
    state.nextSequence += 1
    state.queue.push(event)
  }
}
