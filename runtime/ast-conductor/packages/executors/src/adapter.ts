import type { TaskPacket } from '@ast/contracts'
import type { DelegateMcpLaunchOptions } from '@ast/runtime-dsh/delegate-mcp'

/**
 * Platform-neutral executor boundary. The conductor schedules TaskPackets
 * against this interface only; concrete adapters (dsh subprocess, ACP, mocks)
 * own processes, transport and model access.
 *
 * Contract for implementations:
 * - `prompt` resolves with a final summary; task failures may be returned as
 *   `status: 'failed'` + `error` or thrown as `ExecutorAdapterError`.
 * - `events` is a per-session stream that yields events in `sequence` order and
 *   completes once `close` finishes (or earlier, if the session ends itself).
 * - `cancel` is idempotent, and `close` always releases resources and ends the
 *   event stream so the scheduler can converge on timeout or abort.
 */
export const EXECUTOR_ERROR_CODES = {
  FAILED: 'AST_EXECUTOR_FAILED',
  CANCELLED: 'AST_EXECUTOR_CANCELLED',
  TIMEOUT: 'AST_EXECUTOR_TIMEOUT',
  SESSION_FAILED: 'AST_EXECUTOR_SESSION_FAILED',
  RESUME_FAILED: 'AST_EXECUTOR_RESUME_FAILED',
  SESSION_CLOSED: 'AST_EXECUTOR_SESSION_CLOSED',
  INVALID_SESSION: 'AST_EXECUTOR_INVALID_SESSION',
  INVALID_STATE: 'AST_EXECUTOR_INVALID_STATE',
  EVENT_STREAM_FAILED: 'AST_EXECUTOR_EVENT_STREAM_FAILED',
  CANCEL_FAILED: 'AST_EXECUTOR_CANCEL_FAILED',
  CLEANUP_TIMEOUT: 'AST_EXECUTOR_CLEANUP_TIMEOUT',
} as const

export type ExecutorErrorCode = (typeof EXECUTOR_ERROR_CODES)[keyof typeof EXECUTOR_ERROR_CODES]

export interface ExecutorErrorInfo {
  readonly code: string
  readonly message: string
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
}

export interface ExecutorAdapterErrorOptions {
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export class ExecutorAdapterError extends Error {
  readonly code: string
  readonly retryable: boolean | undefined
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: string, message: string, options: ExecutorAdapterErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ExecutorAdapterError'
    this.code = code
    this.retryable = options.retryable
    this.details = options.details
  }

  toJSON(): ExecutorErrorInfo {
    return toExecutorErrorInfo(this)
  }
}

export function toExecutorErrorInfo(error: unknown, fallbackCode: string = EXECUTOR_ERROR_CODES.FAILED): ExecutorErrorInfo {
  if (error instanceof ExecutorAdapterError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    }
  }

  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown; details?: unknown }
    if (typeof candidate.message === 'string') {
      const code = typeof candidate.code === 'string' && candidate.code.length > 0 ? candidate.code : fallbackCode
      const details =
        typeof candidate.details === 'object' && candidate.details !== null && !Array.isArray(candidate.details)
          ? (candidate.details as Readonly<Record<string, unknown>>)
          : undefined
      return {
        code,
        message: candidate.message,
        ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
        ...(details !== undefined ? { details } : {}),
      }
    }
  }

  if (typeof error === 'string') {
    return { code: fallbackCode, message: error }
  }

  return { code: fallbackCode, message: 'Unknown executor error' }
}

// ---------------------------------------------------------------------------
// Capabilities and session input
// ---------------------------------------------------------------------------

export interface ExecutorCapabilities {
  readonly streaming: boolean
  readonly cancel: boolean
  readonly resume: boolean
  readonly approval: boolean
  readonly tools: boolean
  readonly delegation: boolean
  readonly artifacts: boolean
}

export interface ExecutorSessionInput {
  readonly task: TaskPacket
  readonly role: TaskPacket['role']
  readonly workspace: string
  readonly model?: string
  readonly signal?: AbortSignal
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Persistent DSH_HOME for resumable sessions; overrides the executor default. */
  readonly dshHome?: string
  /** Explicit session id persisted by the caller; required when `resume` is true. */
  readonly sessionId?: string
  /** Restore an existing persisted session before the first prompt (fail-loud). */
  readonly resume?: boolean
  /** Extra `--patch` YAML texts appended for this session. */
  readonly extraPatches?: readonly string[]
  /** Extra `--patch` YAML files appended for this session. */
  readonly extraPatchFiles?: readonly string[]
  /** Override DSH_AGENTS_HOME; persistent sessions default under `dshHome`. */
  readonly agentsHome?: string
  /** Coordinator-only ast_delegate MCP launch patch options. */
  readonly delegateMcp?: DelegateMcpLaunchOptions
}

export interface ExecutorSession {
  readonly id: string
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type ExecutorSessionState = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled'
export type ExecutorToolPhase = 'start' | 'end' | 'error'

export interface ExecutorStatusEventPayload {
  readonly type: 'status'
  readonly state: ExecutorSessionState
  readonly message?: string
}

export interface ExecutorTextEventPayload {
  readonly type: 'text'
  readonly text: string
}

export interface ExecutorToolEventPayload {
  readonly type: 'tool'
  readonly name: string
  readonly phase: ExecutorToolPhase
  readonly input?: unknown
  readonly output?: unknown
  readonly error?: string
}

export interface ExecutorDelegationEventPayload {
  readonly type: 'delegation'
  readonly toRole: TaskPacket['role']
  readonly taskId?: string
  readonly summary?: string
}

export interface ExecutorArtifact {
  readonly name: string
  readonly path?: string
  readonly sha256?: string
  readonly description?: string
}

export interface ExecutorArtifactEventPayload extends ExecutorArtifact {
  readonly type: 'artifact'
}

export interface ExecutorErrorEventPayload extends ExecutorErrorInfo {
  readonly type: 'error'
}

export type ExecutorEventPayload =
  | ExecutorStatusEventPayload
  | ExecutorTextEventPayload
  | ExecutorToolEventPayload
  | ExecutorDelegationEventPayload
  | ExecutorArtifactEventPayload
  | ExecutorErrorEventPayload

export interface ExecutorEventEnvelope {
  readonly sessionId: string
  readonly taskId: string
  readonly sequence: number
  readonly timestamp: string
}

export type ExecutorEvent = ExecutorEventEnvelope & ExecutorEventPayload

// ---------------------------------------------------------------------------
// Prompting
// ---------------------------------------------------------------------------

export interface ExecutorPromptOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ExecutorPromptResult {
  readonly status: 'completed' | 'failed'
  readonly text: string
  readonly artifacts?: readonly ExecutorArtifact[]
  readonly error?: ExecutorErrorInfo
}

export interface ExecutorAdapter {
  readonly id: string
  readonly capabilities: ExecutorCapabilities

  createSession(input: ExecutorSessionInput): Promise<ExecutorSession>
  prompt(session: ExecutorSession, text: string, options?: ExecutorPromptOptions): Promise<ExecutorPromptResult>
  cancel(session: ExecutorSession, reason?: string): Promise<void>
  events(session: ExecutorSession): AsyncIterable<ExecutorEvent>
  close(session: ExecutorSession): Promise<void>
}
