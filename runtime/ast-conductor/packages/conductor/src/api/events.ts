import {
  AST_ERROR_CODES,
  AstError,
  validateReceipt,
  validateRoutingDecision,
  type Receipt,
  type RoutingDecision,
  type TaskPacket,
} from '@ast/contracts'
import type { ExecutorErrorInfo, ExecutorToolPhase } from '@ast/executors'
import type { RunPlan } from '../assembler/assembler.js'
import type { RunEvent, RunState } from '../run/state.js'
import type { TaskExecutionStatus } from '../scheduler/scheduler.js'

/**
 * Client-facing event vocabulary for the Conductor API.
 * Events are persisted to the run store (append-only JSONL) and replayed/live
 * streamed through a per-run event bus. `receipt` is the terminal event for every
 * run (success, failure or cancellation).
 */
export const CONDUCTOR_EVENT_TYPES = [
  'routing',
  'plan',
  'task.status',
  'text',
  'tool',
  'delegation',
  'artifact',
  'receipt',
  'error',
] as const
export type ConductorEventType = (typeof CONDUCTOR_EVENT_TYPES)[number]

export type ConductorTaskStatus = TaskExecutionStatus | 'running'

const TASK_STATUS_VALUES: ReadonlySet<string> = new Set([
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'skipped',
])
const TOOL_PHASE_VALUES: ReadonlySet<string> = new Set(['start', 'end', 'error'])

export interface ConductorEventBase {
  readonly runId: string
  readonly seq: number
  readonly at: string
  readonly state: RunState
  readonly message?: string
}

export interface RoutingConductorEvent extends ConductorEventBase {
  readonly type: 'routing'
  readonly decision: RoutingDecision
}

export interface PlanConductorEvent extends ConductorEventBase {
  readonly type: 'plan'
  readonly plan: RunPlan
}

export interface TaskStatusConductorEvent extends ConductorEventBase {
  readonly type: 'task.status'
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly status: ConductorTaskStatus
  readonly wave?: number
  readonly sessionId?: string | null
  readonly error?: ExecutorErrorInfo | null
}

export interface TextConductorEvent extends ConductorEventBase {
  readonly type: 'text'
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly text: string
}

export interface ToolConductorEvent extends ConductorEventBase {
  readonly type: 'tool'
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly name: string
  readonly phase: ExecutorToolPhase
  readonly input?: unknown
  readonly output?: unknown
  readonly error?: string
}

export interface DelegationConductorEvent extends ConductorEventBase {
  readonly type: 'delegation'
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly toRole: TaskPacket['role']
  readonly targetTaskId?: string
  readonly summary?: string
}

export interface ArtifactConductorEvent extends ConductorEventBase {
  readonly type: 'artifact'
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly name: string
  readonly path?: string
  readonly sha256?: string
  readonly description?: string
}

export interface ReceiptConductorEvent extends ConductorEventBase {
  readonly type: 'receipt'
  readonly receipt: Receipt
}

export interface ErrorConductorEvent extends ConductorEventBase {
  readonly type: 'error'
  readonly code: string
  readonly message: string
  readonly taskId?: string
  readonly role?: TaskPacket['role']
  readonly details?: Readonly<Record<string, unknown>>
}

export type ConductorEvent =
  | RoutingConductorEvent
  | PlanConductorEvent
  | TaskStatusConductorEvent
  | TextConductorEvent
  | ToolConductorEvent
  | DelegationConductorEvent
  | ArtifactConductorEvent
  | ReceiptConductorEvent
  | ErrorConductorEvent

export function isConductorEventType(value: unknown): value is ConductorEventType {
  return typeof value === 'string' && (CONDUCTOR_EVENT_TYPES as ReadonlyArray<string>).includes(value)
}

export function isTerminalConductorEvent(event: ConductorEvent): boolean {
  return event.type === 'receipt'
}

/**
 * Serializes the event payload for RunStore append-only storage. Base fields
 * (seq/at/state/type/message/runId) are carried by the RunEvent envelope; the
 * rest is stored in `data` and rehydrated by `conductorEventFromRunEvent`.
 */
export function toStoredEventData(event: ConductorEvent): Record<string, unknown> {
  const { runId: _runId, seq: _seq, at: _at, state: _state, type: _type, message: _message, ...payload } = event
  return payload as Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function corrupt(runId: string, stored: RunEvent, reason: string): AstError {
  return new AstError(
    AST_ERROR_CODES.AST_SCHEMA_INVALID,
    `Corrupt persisted ${stored.type} event for run ${runId}: ${reason}`,
    { runId, seq: stored.seq, type: stored.type },
  )
}

function requireString(data: Record<string, unknown>, field: string, runId: string, stored: RunEvent): string {
  const value = data[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw corrupt(runId, stored, `missing or invalid "${field}"`)
  }
  return value
}

function optionalString(data: Record<string, unknown>, field: string, runId: string, stored: RunEvent): string | undefined {
  const value = data[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw corrupt(runId, stored, `invalid "${field}"`)
  return value
}

/** Rebuild a typed client event from an append-only RunEvent record. */
export function conductorEventFromRunEvent(runId: string, stored: RunEvent): ConductorEvent {
  if (!isConductorEventType(stored.type)) {
    throw corrupt(runId, stored, `unknown conductor event type "${stored.type}"`)
  }
  const data: Record<string, unknown> = stored.data ?? {}
  const base: ConductorEventBase = {
    runId,
    seq: stored.seq,
    at: stored.at,
    state: stored.state,
    ...(stored.message !== undefined ? { message: stored.message } : {}),
  }

  switch (stored.type) {
    case 'routing': {
      let decision: RoutingDecision
      try {
        decision = validateRoutingDecision(data['decision'])
      } catch {
        throw corrupt(runId, stored, 'invalid routing decision')
      }
      return { ...base, type: 'routing', decision }
    }
    case 'plan': {
      const plan = data['plan']
      if (!isRecord(plan) || !Array.isArray(plan['tasks'])) {
        throw corrupt(runId, stored, 'invalid run plan')
      }
      return { ...base, type: 'plan', plan: plan as unknown as RunPlan }
    }
    case 'task.status': {
      const taskId = requireString(data, 'taskId', runId, stored)
      const role = requireString(data, 'role', runId, stored) as TaskPacket['role']
      const status = data['status']
      if (typeof status !== 'string' || !TASK_STATUS_VALUES.has(status)) {
        throw corrupt(runId, stored, 'invalid task status')
      }
      const wave = data['wave']
      if (wave !== undefined && (typeof wave !== 'number' || !Number.isInteger(wave))) {
        throw corrupt(runId, stored, 'invalid wave')
      }
      const sessionId = data['sessionId']
      if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') {
        throw corrupt(runId, stored, 'invalid sessionId')
      }
      const error = data['error']
      if (error !== undefined && error !== null && !isRecord(error)) {
        throw corrupt(runId, stored, 'invalid task error')
      }
      return {
        ...base,
        type: 'task.status',
        taskId,
        role,
        status: status as ConductorTaskStatus,
        ...(typeof wave === 'number' ? { wave } : {}),
        ...(sessionId !== undefined ? { sessionId: sessionId as string | null } : {}),
        ...(error !== undefined ? { error: error as ExecutorErrorInfo | null } : {}),
      }
    }
    case 'text':
      return {
        ...base,
        type: 'text',
        taskId: requireString(data, 'taskId', runId, stored),
        role: requireString(data, 'role', runId, stored) as TaskPacket['role'],
        text: requireString(data, 'text', runId, stored),
      }
    case 'tool': {
      const taskId = requireString(data, 'taskId', runId, stored)
      const role = requireString(data, 'role', runId, stored) as TaskPacket['role']
      const name = requireString(data, 'name', runId, stored)
      const phase = data['phase']
      if (typeof phase !== 'string' || !TOOL_PHASE_VALUES.has(phase)) {
        throw corrupt(runId, stored, 'invalid tool phase')
      }
      const error = optionalString(data, 'error', runId, stored)
      return {
        ...base,
        type: 'tool',
        taskId,
        role,
        name,
        phase: phase as ExecutorToolPhase,
        ...(Object.prototype.hasOwnProperty.call(data, 'input') ? { input: data['input'] } : {}),
        ...(Object.prototype.hasOwnProperty.call(data, 'output') ? { output: data['output'] } : {}),
        ...(error !== undefined ? { error } : {}),
      }
    }
    case 'delegation': {
      const taskId = requireString(data, 'taskId', runId, stored)
      const role = requireString(data, 'role', runId, stored) as TaskPacket['role']
      const toRole = requireString(data, 'toRole', runId, stored) as TaskPacket['role']
      const targetTaskId = optionalString(data, 'targetTaskId', runId, stored)
      const summary = optionalString(data, 'summary', runId, stored)
      return {
        ...base,
        type: 'delegation',
        taskId,
        role,
        toRole,
        ...(targetTaskId !== undefined ? { targetTaskId } : {}),
        ...(summary !== undefined ? { summary } : {}),
      }
    }
    case 'artifact': {
      const taskId = requireString(data, 'taskId', runId, stored)
      const role = requireString(data, 'role', runId, stored) as TaskPacket['role']
      const name = requireString(data, 'name', runId, stored)
      const path = optionalString(data, 'path', runId, stored)
      const sha256 = optionalString(data, 'sha256', runId, stored)
      const description = optionalString(data, 'description', runId, stored)
      return {
        ...base,
        type: 'artifact',
        taskId,
        role,
        name,
        ...(path !== undefined ? { path } : {}),
        ...(sha256 !== undefined ? { sha256 } : {}),
        ...(description !== undefined ? { description } : {}),
      }
    }
    case 'receipt': {
      let receipt: Receipt
      try {
        receipt = validateReceipt(data['receipt'])
      } catch {
        throw corrupt(runId, stored, 'invalid receipt')
      }
      return { ...base, type: 'receipt', receipt }
    }
    case 'error': {
      const code = requireString(data, 'code', runId, stored)
      if (typeof stored.message !== 'string' || stored.message.trim().length === 0) {
        throw corrupt(runId, stored, 'missing error message')
      }
      const taskId = optionalString(data, 'taskId', runId, stored)
      const role = optionalString(data, 'role', runId, stored) as TaskPacket['role'] | undefined
      const details = data['details']
      if (details !== undefined && !isRecord(details)) throw corrupt(runId, stored, 'invalid error details')
      return {
        ...base,
        type: 'error',
        code,
        message: stored.message,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(details !== undefined ? { details } : {}),
      }
    }
    default: {
      const exhaustive: never = stored.type
      throw corrupt(runId, stored, `unhandled event type ${String(exhaustive)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Per-run event bus (replay + live subscription)
// ---------------------------------------------------------------------------

export type ConductorEventListener = (event: ConductorEvent) => void

export interface EventStreamOptions {
  /** Already-recorded events (e.g. from RunStore) to replay before live events. */
  readonly initial?: ReadonlyArray<ConductorEvent> | undefined
}

export interface OnEventOptions {
  readonly replay?: boolean | undefined
}

interface SubscriberRecord {
  deliver(event: ConductorEvent): void
  close(): void
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false
  private onClose: (() => void) | undefined

  setOnClose(onClose: () => void): void {
    this.onClose = onClose
  }

  push(item: T): void {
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
    this.onClose?.()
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

function mergeEventSequences(
  initial: ReadonlyArray<ConductorEvent>,
  buffered: ReadonlyArray<ConductorEvent>,
): ConductorEvent[] {
  const bySeq = new Map<number, ConductorEvent>()
  for (const event of initial) bySeq.set(event.seq, event)
  for (const event of buffered) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq)
}

function invokeListener(listener: ConductorEventListener, event: ConductorEvent): void {
  try {
    listener(event)
  } catch {
    // A faulty subscriber must not break event publication or a running run.
  }
}

/**
 * Small in-process event bus keyed by run id. It keeps a per-run ordered history
 * for replay and fans live events out to subscribers. A `receipt` event closes
 * subscribers only after it has been delivered, so terminal events are never
 * dropped; already-buffered events are drained before iterators complete.
 */
export class ConductorEventBus {
  private readonly historyByRun = new Map<string, ConductorEvent[]>()
  private readonly subscribersByRun = new Map<string, Set<SubscriberRecord>>()

  bufferedEvents(runId: string): ReadonlyArray<ConductorEvent> {
    return [...(this.historyByRun.get(runId) ?? [])]
  }

  publish(event: ConductorEvent): void {
    if (typeof event.runId !== 'string' || event.runId.trim().length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Event runId must be a non-empty string')
    }
    if (!Number.isInteger(event.seq) || event.seq < 1) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Event seq must be a positive integer', {
        runId: event.runId,
        seq: event.seq,
      })
    }
    const history = this.historyByRun.get(event.runId)
    if (history === undefined) this.historyByRun.set(event.runId, [event])
    else history.push(event)

    const subscribers = this.subscribersByRun.get(event.runId)
    if (subscribers === undefined || subscribers.size === 0) return
    const terminal = isTerminalConductorEvent(event)
    for (const subscriber of [...subscribers]) {
      try {
        subscriber.deliver(event)
      } catch {
        // Subscriber failures are isolated from the publisher.
      }
      if (terminal) subscriber.close()
    }
    if (terminal) this.subscribersByRun.delete(event.runId)
  }

  /**
   * Returns an async iterable that first replays `initial` + buffered events in
   * seq order, then streams live events. Iteration ends after the terminal
   * receipt event (or when `closeRun` is called).
   */
  stream(runId: string, options: EventStreamOptions = {}): AsyncIterable<ConductorEvent> {
    const merged = mergeEventSequences(options.initial ?? [], this.historyByRun.get(runId) ?? [])
    const queue = new AsyncEventQueue<ConductorEvent>()
    for (const event of merged) queue.push(event)
    const lastEvent = merged[merged.length - 1]
    if (lastEvent !== undefined && isTerminalConductorEvent(lastEvent)) {
      queue.close()
      return queue
    }
    const lastSeq = lastEvent?.seq ?? 0
    const record: SubscriberRecord = {
      deliver: (event) => {
        if (event.seq > lastSeq) queue.push(event)
      },
      close: () => queue.close(),
    }
    this.addSubscriber(runId, record)
    queue.setOnClose(() => this.removeSubscriber(runId, record))
    return queue
  }

  /** Callback subscription; with `replay: true` buffered events are delivered first. */
  onEvent(runId: string, listener: ConductorEventListener, options: OnEventOptions = {}): () => void {
    const buffered = this.historyByRun.get(runId) ?? []
    if (options.replay === true) {
      for (const event of buffered) invokeListener(listener, event)
    }
    const lastEvent = buffered[buffered.length - 1]
    if (lastEvent !== undefined && isTerminalConductorEvent(lastEvent)) return () => {}
    const record: SubscriberRecord = {
      deliver: (event) => invokeListener(listener, event),
      close: () => {},
    }
    this.addSubscriber(runId, record)
    return () => this.removeSubscriber(runId, record)
  }

  /** Closes all live subscribers for a run (used when no terminal event can be written). */
  closeRun(runId: string): void {
    const subscribers = this.subscribersByRun.get(runId)
    if (subscribers === undefined) return
    this.subscribersByRun.delete(runId)
    for (const subscriber of subscribers) {
      try {
        subscriber.close()
      } catch {
        // Best-effort close.
      }
    }
  }

  private addSubscriber(runId: string, record: SubscriberRecord): void {
    const subscribers = this.subscribersByRun.get(runId)
    if (subscribers === undefined) {
      this.subscribersByRun.set(runId, new Set([record]))
      return
    }
    subscribers.add(record)
  }

  private removeSubscriber(runId: string, record: SubscriberRecord): void {
    const subscribers = this.subscribersByRun.get(runId)
    if (subscribers === undefined) return
    subscribers.delete(record)
    if (subscribers.size === 0) this.subscribersByRun.delete(runId)
  }
}

export function createEventBus(): ConductorEventBus {
  return new ConductorEventBus()
}
