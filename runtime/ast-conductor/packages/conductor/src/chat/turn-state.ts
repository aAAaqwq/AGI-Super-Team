import type { Receipt } from '@ast/contracts'
import type { LinkedSignal } from '../run/errors.js'
import type { ReceiptEvidence, ReceiptGovernor } from '../run/receipt.js'
import type { RunRecorder } from '../run/recorder.js'
import type { ChatTurnDelegation } from './types.js'
import type { PooledRoleSession } from './session-pool.js'

const AST_CODE_RE = /^AST_[A-Z0-9_]+$/

export interface ChildRunState {
  readonly controller: AbortController
  readonly promise: Promise<void>
}

export interface ActiveChatTurn {
  readonly runId: string
  readonly chatId: string
  readonly agent: string
  readonly workspace: string
  readonly recorder: RunRecorder
  readonly linked: LinkedSignal
  readonly children: string[]
  readonly childRuns: Map<string, ChildRunState>
  readonly agents: Set<string>
  readonly delegations: Map<string, ChatTurnDelegation>
  session: PooledRoleSession | undefined
  cancelled: boolean
  cancelReason: string | undefined
  terminal: boolean
  settled: boolean
  completion?: Promise<unknown>
}

export interface ChatFailure {
  readonly code: string
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>> | undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function reasonText(reason: unknown, fallback = 'Chat turn cancelled'): string {
  if (typeof reason === 'string' && reason.trim().length > 0) return reason.trim()
  if (reason instanceof Error && reason.message.trim().length > 0) return reason.message.trim()
  return fallback
}

export function errorMessage(error: unknown, fallback = 'Chat turn failed'): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error.trim()
  return fallback
}

export function normalizeChatFailure(error: unknown): ChatFailure {
  const record = isRecord(error) ? error : undefined
  const rawCode = typeof record?.['code'] === 'string' ? record['code'] : ''
  const code = AST_CODE_RE.test(rawCode) ? rawCode : 'AST_EXECUTOR_FAILED'
  const message = errorMessage(error)
  const details = record !== undefined && isRecord(record['details']) ? { ...record['details'] } : undefined
  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
  }
}

export function asReceiptStatus(value: string): Receipt['status'] {
  return value === 'verified' || value === 'pending' || value === 'failed' ? value : 'failed'
}

export function normalizeGovernor(value: ReceiptGovernor | null): ReceiptGovernor | null {
  if (value === null) return null
  return {
    decision: value.decision,
    ...(value.reviewer !== undefined ? { reviewer: value.reviewer } : {}),
    ...(value.rationale !== undefined ? { rationale: value.rationale } : {}),
  }
}

export async function waitForChildren(turn: ActiveChatTurn): Promise<void> {
  const pending = [...turn.childRuns.values()].map((child) => child.promise)
  if (pending.length > 0) await Promise.allSettled(pending)
}

export function turnEvidence(turn: ActiveChatTurn): ReceiptEvidence[] {
  return [...turn.delegations.values()].map((delegation) => ({
    kind: 'observation' as const,
    description: `Delegation ${delegation.childRunId} (${delegation.roles.join(', ') || delegation.primary}) ${delegation.status}; receipt ${delegation.receiptStatus}`,
    ref: delegation.childRunId,
  }))
}
