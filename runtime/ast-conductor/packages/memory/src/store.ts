import type { MemoryEntry } from '@ast/contracts'
import { MEMORY_ERROR_CODES, MemoryError } from './errors.js'

export type MemoryLayer = MemoryEntry['layer']
export type MemoryStatus = MemoryEntry['status']
export type MemoryScope = MemoryEntry['scope']
export type MemoryRisk = NonNullable<MemoryEntry['risk']>

export interface MemoryPutOptions {
  /** Project identifier for scope=project. Stored in its own column, not in the strict contract entry. */
  project?: string
  /** ISO timestamp after which the entry is treated as expired. */
  expires_at?: string
}

export interface MemoryGetOptions {
  includeExpired?: boolean
  includeRevoked?: boolean
}

export type MemoryFilter<T> = T | ReadonlyArray<T>

export interface MemorySearchQuery {
  text: string
  scope?: MemoryFilter<MemoryScope>
  role?: string
  project?: string
  status?: MemoryFilter<MemoryStatus>
  layer?: MemoryFilter<MemoryLayer>
  risk?: MemoryFilter<MemoryRisk>
  tags?: ReadonlyArray<string>
  limit?: number
  includeExpired?: boolean
  includeRevoked?: boolean
}

export interface MemoryListQuery {
  scope?: MemoryFilter<MemoryScope>
  role?: string
  project?: string
  status?: MemoryFilter<MemoryStatus>
  layer?: MemoryFilter<MemoryLayer>
  risk?: MemoryFilter<MemoryRisk>
  tags?: ReadonlyArray<string>
  limit?: number
  includeExpired?: boolean
  includeRevoked?: boolean
}

export interface MemoryPromoteInput {
  promoted_by: string
  reason: string
}

export interface MemoryRevokeInput {
  revoked_by: string
  reason: string
}

export interface MemoryMetadata {
  project?: string
  expires_at?: string
  revoked_at?: string
  revoked_by?: string
  revoke_reason?: string
}

export type MemoryAuditAction = 'promoted' | 'revoked' | 'promotion_held' | 'diff_approved' | 'diff_rejected'

export interface MemoryAuditInput {
  memory_id: string
  action: MemoryAuditAction
  actor: string
  reason?: string
  at?: string
  details?: Record<string, unknown>
}

export interface MemoryAuditEvent {
  audit_id: number
  memory_id: string
  action: MemoryAuditAction
  actor: string
  reason?: string
  at: string
  details?: Record<string, unknown>
}

/**
 * Storage seam for L3 memory. Implementations must validate entries against the
 * contract schema, keep source_event_ids traceable, and support revocation.
 * Write operations never touch AGI canonical MEMORY.md or vault files.
 */
export interface MemoryStore {
  get(memoryId: string, options?: MemoryGetOptions): MemoryEntry | null
  put(entry: MemoryEntry, options?: MemoryPutOptions): MemoryEntry
  search(query: MemorySearchQuery): MemoryEntry[]
  list(query?: MemoryListQuery): MemoryEntry[]
  promote(memoryId: string, input: MemoryPromoteInput): MemoryEntry
  revoke(memoryId: string, input: MemoryRevokeInput): MemoryEntry
  getMetadata(memoryId: string): MemoryMetadata | null
  recordAudit(input: MemoryAuditInput): MemoryAuditEvent
  listAudit(memoryId?: string): MemoryAuditEvent[]
  close(): void
}

export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, `${field} must be a non-empty string`, {
      field,
    })
  }
  return value.trim()
}
