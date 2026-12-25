import { randomUUID } from 'node:crypto'
import { AST_ERROR_CODES, type Receipt } from '@ast/contracts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createRunId(): string {
  return `run-${randomUUID()}`
}

export interface ConductorRunErrorOptions {
  code: string
  message: string
  details?: Record<string, unknown> | undefined
  runId: string
  receipt: Receipt | null
  cause?: unknown
}

/**
 * Failure of a run that already produced a persisted receipt/event trail.
 * Shape mirrors AstError (code/message/details) while carrying runId + receipt.
 */
export class ConductorRunError extends Error {
  readonly code: string
  readonly details: Record<string, unknown> | undefined
  readonly runId: string
  readonly receipt: Receipt | null

  constructor(options: ConductorRunErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ConductorRunError'
    this.code = options.code
    this.details = options.details
    this.runId = options.runId
    this.receipt = options.receipt
  }

  toJSON(): {
    code: string
    message: string
    runId: string
    receipt: Receipt | null
    details?: Record<string, unknown>
  } {
    return {
      code: this.code,
      message: this.message,
      runId: this.runId,
      receipt: this.receipt,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

export interface NormalizedRunFailure {
  readonly code: string
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>> | undefined
}

const AST_ERROR_CODE_RE = /^AST_[A-Z0-9_]+$/

export function normalizeFailure(error: unknown): NormalizedRunFailure {
  if (isRecord(error)) {
    const rawCode = typeof error['code'] === 'string' ? error['code'] : ''
    const code = AST_ERROR_CODE_RE.test(rawCode) ? rawCode : AST_ERROR_CODES.AST_SCHEMA_INVALID
    const rawMessage = typeof error['message'] === 'string' ? error['message'].trim() : ''
    const message = rawMessage.length > 0 ? rawMessage : 'Run failed'
    const details = isRecord(error['details']) ? { ...error['details'] } : undefined
    return { code, message, ...(details !== undefined ? { details } : {}) }
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return { code: AST_ERROR_CODES.AST_SCHEMA_INVALID, message: error.trim() }
  }
  return { code: AST_ERROR_CODES.AST_SCHEMA_INVALID, message: 'Run failed' }
}

// ---------------------------------------------------------------------------
// Signal linking (external AbortSignal + submit.cancel)
// ---------------------------------------------------------------------------

export interface LinkedSignal {
  readonly signal: AbortSignal
  cancel(reason?: string): void
  dispose(): void
}

export function createLinkedSignal(external: AbortSignal | undefined): LinkedSignal {
  const controller = new AbortController()
  const forward = (): void => {
    controller.abort(external?.reason ?? new Error('Run cancelled'))
  }
  let listenerAttached = false
  if (external !== undefined) {
    if (external.aborted) controller.abort(external.reason ?? new Error('Run cancelled'))
    else {
      external.addEventListener('abort', forward, { once: true })
      listenerAttached = true
    }
  }
  return {
    signal: controller.signal,
    cancel(reason?: string): void {
      if (!controller.signal.aborted) controller.abort(new Error(reason ?? 'Run cancelled'))
    },
    dispose(): void {
      if (listenerAttached && external !== undefined) external.removeEventListener('abort', forward)
    },
  }
}
