import { AST_ERROR_CODES, AstError } from '@ast/contracts'
import {
  DSH_SESSION_ERROR_CODES,
  DshSessionError,
  type DshPromptOptions,
  type DshPromptResult,
  type DshSessionEvent,
  type DshSessionLike,
  type DshSessionOptions,
} from '@ast/runtime-dsh/session'

/**
 * Offline chat session driver for `ast chat --mock`: SessionPool expects a
 * persistent multi-turn DshSessionLike, which MockExecutor (one prompt per
 * session) cannot provide. This scripted driver keeps the same process for
 * repeated prompts, emits streamed text, and optionally exercises the approval
 * bridge before the coordinator answers. It does not persist history; mock
 * resume succeeds without replaying prior turns.
 */

class MockEventQueue implements AsyncIterable<DshSessionEvent> {
  private readonly items: DshSessionEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<DshSessionEvent>) => void> = []
  private closed = false

  push(item: DshSessionEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<DshSessionEvent> {
    return {
      next: (): Promise<IteratorResult<DshSessionEvent>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => {
          this.waiters.push(resolve)
        })
      },
      return: (): Promise<IteratorResult<DshSessionEvent>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

export interface MockChatSessionFactoryOptions {
  /** `--mock-approval` actions asked before the coordinator answers. */
  readonly approvalActions?: readonly string[]
  readonly coordinatorId?: string
}

class MockChatSession implements DshSessionLike {
  readonly sessionId: string
  readonly roleId: string
  readonly patchPath: string | undefined = undefined
  private readonly sessionOptions: DshSessionOptions
  private readonly factoryOptions: MockChatSessionFactoryOptions
  private readonly queue = new MockEventQueue()
  private started = false
  private closed = false
  private active: { reject(error: Error): void } | undefined

  constructor(options: DshSessionOptions, factoryOptions: MockChatSessionFactoryOptions) {
    this.sessionOptions = options
    this.factoryOptions = factoryOptions
    this.sessionId = options.sessionId ?? `mock-${options.roleId}`
    this.roleId = options.roleId
  }

  events(): AsyncIterable<DshSessionEvent> {
    return this.queue
  }

  async start(): Promise<void> {
    if (this.closed) throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    if (this.started) return
    this.started = true
    this.queue.push({ type: 'status', state: 'running' })
  }

  async prompt(input: unknown, options: DshPromptOptions = {}): Promise<DshPromptResult> {
    if (this.closed) throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    if (!this.started) await this.start()
    const signal = options.signal
    if (signal?.aborted === true) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED, 'Prompt aborted')
    }
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    const approvals = this.factoryOptions.approvalActions ?? []
    const isCoordinator =
      this.factoryOptions.coordinatorId === undefined || this.roleId === this.factoryOptions.coordinatorId
    if (isCoordinator) {
      for (const action of approvals) {
        const handler = this.sessionOptions.approvalHandler
        if (handler === undefined) {
          throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'mock 审批缺少 approvalHandler', { action })
        }
        const outcome = await handler(
          { sessionId: this.sessionId, toolName: action, reason: `mock 审批：${action}` },
          { signal: signal ?? new AbortController().signal },
        )
        if (outcome !== 'granted') {
          const message =
            outcome === 'cancelled'
              ? `审批超时或取消，按拒绝处理：${action}`
              : `人工拒绝执行：${action}`
          throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, message, { approvalAction: action, outcome })
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed'))
        return
      }
      if (signal?.aborted === true) {
        reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED, 'Prompt aborted'))
        return
      }
      this.active = { reject }
      queueMicrotask(resolve)
    }).finally(() => {
      this.active = undefined
    })
    const reply = `[mock] ${this.roleId} 收到：${text.trim()}`
    this.queue.push({ type: 'text', text: reply })
    this.queue.push({ type: 'status', state: 'completed' })
    return { status: 'completed', text: reply }
  }

  async cancel(reason?: string): Promise<void> {
    this.closed = true
    const active = this.active
    this.active = undefined
    this.queue.close()
    active?.reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED, reason ?? 'Session cancelled'))
  }

  async close(): Promise<void> {
    this.closed = true
    const active = this.active
    this.active = undefined
    this.queue.close()
    active?.reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session closed'))
  }
}

export function createMockChatSessionFactory(
  options: MockChatSessionFactoryOptions = {},
): (sessionOptions: DshSessionOptions) => DshSessionLike {
  return (sessionOptions) => new MockChatSession(sessionOptions, options)
}
