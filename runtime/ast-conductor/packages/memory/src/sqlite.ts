import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AST_ERROR_CODES, AstError, IsoDateTimeSchema, validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import { MEMORY_ERROR_CODES, MemoryError } from './errors.js'
import { applyMigrations, LATEST_SCHEMA_VERSION } from './migrations.js'
import {
  requireNonEmptyString,
  type MemoryAuditAction,
  type MemoryAuditEvent,
  type MemoryAuditInput,
  type MemoryFilter,
  type MemoryGetOptions,
  type MemoryListQuery,
  type MemoryMetadata,
  type MemoryPromoteInput,
  type MemoryPutOptions,
  type MemoryRevokeInput,
  type MemorySearchQuery,
  type MemoryStore,
} from './store.js'

const DEFAULT_SEARCH_LIMIT = 100
const DEFAULT_LIST_LIMIT = 1000
const MAX_QUERY_LIMIT = 10000

const AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  'promoted',
  'revoked',
  'promotion_held',
  'diff_approved',
  'diff_rejected',
])

type SqlValue = string | number | null

interface MemoryRow {
  memory_id: string
  layer: string
  status: string
  scope: string
  role: string | null
  project: string | null
  content: string
  summary: string | null
  source_event_ids: string
  tags: string | null
  risk: string | null
  created_at: string
  promoted_by: string | null
  promoted_at: string | null
  expires_at: string | null
  revoked_at: string | null
  revoked_by: string | null
  revoke_reason: string | null
  updated_at: string
}

interface AuditRow {
  audit_id: number
  memory_id: string
  action: string
  actor: string
  reason: string | null
  at: string
  details: string | null
}

export interface SqliteMemoryStoreOptions {
  clock?: () => Date
  busyTimeoutMs?: number
}

interface WhereBuilder {
  clauses: string[]
  params: SqlValue[]
}

const CJK_CHAR_RE = /([㐀-䶿一-鿿豈-﫿])/g
const CJK_RUN_RE = /^[㐀-䶿一-鿿豈-﫿]+$/
const FTS_TOKEN_RE = /[A-Za-z0-9_]+|[㐀-䶿一-鿿豈-﫿]+/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rowFrom(value: unknown): MemoryRow {
  if (!isRecord(value)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Corrupt memory row returned by SQLite')
  }
  return value as unknown as MemoryRow
}

function auditRowFrom(value: unknown): AuditRow {
  if (!isRecord(value)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Corrupt audit row returned by SQLite')
  }
  return value as unknown as AuditRow
}

function parseStringArray(raw: string, field: string, memoryId: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed as string[]
    }
  } catch {
    // fall through to the explicit corrupt-row error
  }
  throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, `Corrupt ${field} JSON in memory entry`, {
    memoryId,
    field,
  })
}

function rowToEntry(row: MemoryRow): MemoryEntry {
  const raw: Record<string, unknown> = {
    schemaVersion: 1,
    memory_id: row.memory_id,
    layer: row.layer,
    status: row.status,
    scope: row.scope,
    content: row.content,
    source_event_ids: parseStringArray(row.source_event_ids, 'source_event_ids', row.memory_id),
    created_at: row.created_at,
  }
  if (row.role !== null) raw['role'] = row.role
  if (row.summary !== null) raw['summary'] = row.summary
  if (row.tags !== null) raw['tags'] = parseStringArray(row.tags, 'tags', row.memory_id)
  if (row.risk !== null) raw['risk'] = row.risk
  if (row.promoted_by !== null) raw['promoted_by'] = row.promoted_by
  if (row.promoted_at !== null) raw['promoted_at'] = row.promoted_at
  return validateMemoryEntry(raw)
}

function isExpired(expiresAt: string | null, now: Date): boolean {
  if (expiresAt === null) return false
  const timestamp = Date.parse(expiresAt)
  if (Number.isNaN(timestamp)) return true
  return timestamp <= now.getTime()
}

/** Insert spaces around CJK characters so unicode61 indexes each character. */
function toFtsText(text: string): string {
  return text.replace(CJK_CHAR_RE, ' $1 ').replace(/\s+/g, ' ').trim()
}

function buildFtsMatch(raw: string): string | null {
  const tokens = raw.match(FTS_TOKEN_RE) ?? []
  const parts: string[] = []
  for (const token of tokens) {
    if (CJK_RUN_RE.test(token)) {
      parts.push(`"${[...token].join(' ')}"`)
    } else {
      parts.push(`${token.toLowerCase()}*`)
    }
  }
  return parts.length > 0 ? parts.join(' AND ') : null
}

function asArray<T>(value: MemoryFilter<T> | undefined): T[] | undefined {
  if (value === undefined) return undefined
  return Array.isArray(value) ? [...value] : [value as T]
}

function addInFilter(builder: WhereBuilder, column: string, values: ReadonlyArray<string> | undefined): void {
  if (values === undefined || values.length === 0) return
  builder.clauses.push(`${column} IN (${values.map(() => '?').join(', ')})`)
  builder.params.push(...values)
}

function resolveLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new MemoryError(
      MEMORY_ERROR_CODES.AST_MEMORY_QUERY_INVALID,
      `limit must be an integer between 1 and ${MAX_QUERY_LIMIT}`,
      { limit },
    )
  }
  return limit
}

function prepareDatabasePath(dbPath: string): string {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'dbPath must be a non-empty path')
  }
  if (dbPath === ':memory:') return dbPath
  const absolute = resolve(dbPath)
  const parent = dirname(absolute)
  if (parent.length > 0) mkdirSync(parent, { recursive: true })
  return absolute
}

function validateAuditInput(input: MemoryAuditInput, fallbackAt: string): MemoryAuditInput {
  if (!isRecord(input)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'audit input must be an object')
  }
  const memoryId = requireNonEmptyString(input.memory_id, 'memory_id')
  const actor = requireNonEmptyString(input.actor, 'actor')
  if (typeof input.action !== 'string' || !AUDIT_ACTIONS.has(input.action)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, `Unknown audit action: ${String(input.action)}`)
  }
  let at = fallbackAt
  if (input.at !== undefined) {
    if (typeof input.at !== 'string' || !IsoDateTimeSchema.safeParse(input.at).success) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'audit at must be an ISO timestamp', { at: input.at })
    }
    at = input.at
  }
  const reason = input.reason === undefined ? undefined : requireNonEmptyString(input.reason, 'reason')
  if (input.details !== undefined && !isRecord(input.details)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'audit details must be an object')
  }
  return {
    memory_id: memoryId,
    action: input.action as MemoryAuditAction,
    actor,
    at,
    ...(reason !== undefined ? { reason } : {}),
    ...(input.details !== undefined ? { details: input.details } : {}),
  }
}

/**
 * SQLite-backed L3 memory store using Node's built-in `node:sqlite`.
 * - WAL mode for the file database (concurrent readers),
 * - FTS5 virtual table kept in sync inside the same transaction as row writes,
 * - schema migrations tracked in `schema_migrations`.
 */
export class SqliteMemoryStore implements MemoryStore {
  readonly path: string
  readonly schemaVersion: number
  private readonly db: DatabaseSync
  private readonly clock: () => Date
  private savepointCounter = 0

  constructor(dbPath: string, options: SqliteMemoryStoreOptions = {}) {
    this.path = prepareDatabasePath(dbPath)
    this.clock = options.clock ?? (() => new Date())
    this.db = new DatabaseSync(this.path, { timeout: options.busyTimeoutMs ?? 5000 })
    try {
      this.db.exec('PRAGMA foreign_keys = ON')
      if (this.path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL')
      const result = applyMigrations(this.db, this.clock)
      this.schemaVersion = result.to
      if (this.schemaVersion < LATEST_SCHEMA_VERSION) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Memory schema migrations did not reach latest version', {
          schemaVersion: this.schemaVersion,
          expected: LATEST_SCHEMA_VERSION,
        })
      }
    } catch (error) {
      if (this.db.isOpen) this.db.close()
      throw error
    }
  }

  private nowIso(): string {
    return this.clock().toISOString()
  }

  private withTransaction<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      const savepoint = `memory_sp_${++this.savepointCounter}`
      this.db.exec(`SAVEPOINT ${savepoint}`)
      try {
        const result = fn()
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
        return result
      } catch (error) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
        throw error
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private selectRow(memoryId: string): MemoryRow | null {
    const row = this.db.prepare('SELECT * FROM memory_entries WHERE memory_id = ?').get(memoryId)
    return row === undefined ? null : rowFrom(row)
  }

  private syncFts(entry: MemoryEntry): void {
    this.db.prepare('DELETE FROM memory_entries_fts WHERE memory_id = ?').run(entry.memory_id)
    this.db
      .prepare('INSERT INTO memory_entries_fts (memory_id, summary, content, tags) VALUES (?, ?, ?, ?)')
      .run(
        entry.memory_id,
        toFtsText(entry.summary ?? ''),
        toFtsText(entry.content),
        toFtsText((entry.tags ?? []).join(' ')),
      )
  }

  private upsertRow(entry: MemoryEntry, project: string | null, expiresAt: string | null, nowIso: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_entries (
          memory_id, layer, status, scope, role, project, content, summary, source_event_ids, tags, risk,
          created_at, promoted_by, promoted_at, expires_at, revoked_at, revoked_by, revoke_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
        ON CONFLICT(memory_id) DO UPDATE SET
          layer = excluded.layer,
          status = excluded.status,
          scope = excluded.scope,
          role = excluded.role,
          project = excluded.project,
          content = excluded.content,
          summary = excluded.summary,
          source_event_ids = excluded.source_event_ids,
          tags = excluded.tags,
          risk = excluded.risk,
          created_at = excluded.created_at,
          promoted_by = excluded.promoted_by,
          promoted_at = excluded.promoted_at,
          expires_at = excluded.expires_at,
          revoked_at = NULL,
          revoked_by = NULL,
          revoke_reason = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(
        entry.memory_id,
        entry.layer,
        entry.status,
        entry.scope,
        entry.role ?? null,
        project,
        entry.content,
        entry.summary ?? null,
        JSON.stringify(entry.source_event_ids),
        entry.tags !== undefined ? JSON.stringify(entry.tags) : null,
        entry.risk ?? null,
        entry.created_at,
        entry.promoted_by ?? null,
        entry.promoted_at ?? null,
        expiresAt,
        nowIso,
      )
  }

  private insertAuditRow(input: MemoryAuditInput): MemoryAuditEvent {
    const normalized = validateAuditInput(input, this.nowIso())
    const at = normalized.at ?? this.nowIso()
    const reason = normalized.reason ?? null
    const details = normalized.details !== undefined ? JSON.stringify(normalized.details) : null
    const result = this.db
      .prepare('INSERT INTO memory_audit (memory_id, action, actor, reason, at, details) VALUES (?, ?, ?, ?, ?, ?)')
      .run(normalized.memory_id, normalized.action, normalized.actor, reason, at, details)
    const event: MemoryAuditEvent = {
      audit_id: Number(result.lastInsertRowid),
      memory_id: normalized.memory_id,
      action: normalized.action,
      actor: normalized.actor,
      at,
      ...(reason !== null ? { reason } : {}),
      ...(normalized.details !== undefined ? { details: normalized.details } : {}),
    }
    return event
  }

  get(memoryId: string, options: MemoryGetOptions = {}): MemoryEntry | null {
    const id = requireNonEmptyString(memoryId, 'memory_id')
    const row = this.selectRow(id)
    if (row === null) return null
    if (!options.includeRevoked && row.revoked_at !== null) return null
    if (!options.includeExpired && isExpired(row.expires_at, this.clock())) return null
    return rowToEntry(row)
  }

  getMetadata(memoryId: string): MemoryMetadata | null {
    const id = requireNonEmptyString(memoryId, 'memory_id')
    const row = this.selectRow(id)
    if (row === null) return null
    const metadata: MemoryMetadata = {}
    if (row.project !== null) metadata.project = row.project
    if (row.expires_at !== null) metadata.expires_at = row.expires_at
    if (row.revoked_at !== null) metadata.revoked_at = row.revoked_at
    if (row.revoked_by !== null) metadata.revoked_by = row.revoked_by
    if (row.revoke_reason !== null) metadata.revoke_reason = row.revoke_reason
    return metadata
  }

  put(entry: MemoryEntry, options: MemoryPutOptions = {}): MemoryEntry {
    const validated = validateMemoryEntry(entry)
    if (validated.layer === 'L1') {
      throw new MemoryError(
        MEMORY_ERROR_CODES.AST_MEMORY_LAYER_READONLY,
        'L1 canonical memory is read-only; write proposals to L3 instead',
        { memoryId: validated.memory_id },
      )
    }
    const project = options.project === undefined ? null : requireNonEmptyString(options.project, 'project')
    let expiresAt: string | null = null
    if (options.expires_at !== undefined) {
      if (typeof options.expires_at !== 'string' || !IsoDateTimeSchema.safeParse(options.expires_at).success) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'expires_at must be an ISO timestamp', {
          expires_at: options.expires_at,
        })
      }
      expiresAt = options.expires_at
    }
    const nowIso = this.nowIso()
    return this.withTransaction(() => {
      const existing = this.selectRow(validated.memory_id)
      if (existing !== null) {
        if (existing.revoked_at !== null) {
          throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Revoked memory entry cannot be modified', {
            memoryId: validated.memory_id,
          })
        }
        if (existing.status !== validated.status) {
          throw new MemoryError(
            MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
            `Status transition ${existing.status} -> ${validated.status} must go through promote() or revoke()`,
            { memoryId: validated.memory_id, from: existing.status, to: validated.status },
          )
        }
      }
      this.upsertRow(validated, project, expiresAt, nowIso)
      this.syncFts(validated)
      return validated
    })
  }

  private buildFilters(query: MemorySearchQuery | MemoryListQuery): WhereBuilder {
    const builder: WhereBuilder = { clauses: [], params: [] }
    addInFilter(builder, 'memory_entries.scope', asArray(query.scope))
    addInFilter(builder, 'memory_entries.status', asArray(query.status))
    addInFilter(builder, 'memory_entries.layer', asArray(query.layer))
    addInFilter(builder, 'memory_entries.risk', asArray(query.risk))
    if (query.role !== undefined) {
      builder.clauses.push('memory_entries.role = ?')
      builder.params.push(query.role)
    }
    if (query.project !== undefined) {
      builder.clauses.push('memory_entries.project = ?')
      builder.params.push(query.project)
    }
    for (const tag of query.tags ?? []) {
      builder.clauses.push(
        'EXISTS (SELECT 1 FROM json_each(memory_entries.tags) AS tag_filter WHERE tag_filter.value = ?)',
      )
      builder.params.push(tag)
    }
    if (!query.includeRevoked) builder.clauses.push('memory_entries.revoked_at IS NULL')
    if (!query.includeExpired) {
      builder.clauses.push(
        '(memory_entries.expires_at IS NULL OR julianday(memory_entries.expires_at) > julianday(?))',
      )
      builder.params.push(this.nowIso())
    }
    return builder
  }

  search(query: MemorySearchQuery): MemoryEntry[] {
    if (typeof query?.text !== 'string' || query.text.trim().length === 0) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_QUERY_INVALID, 'search text must be a non-empty string')
    }
    const matchQuery = buildFtsMatch(query.text.trim())
    if (matchQuery === null) return []
    const limit = resolveLimit(query.limit, DEFAULT_SEARCH_LIMIT)
    const filters = this.buildFilters(query)
    const clauses = ['memory_entries_fts MATCH ?', ...filters.clauses]
    const params: SqlValue[] = [matchQuery, ...filters.params, limit]
    const rows = this.db
      .prepare(
        `SELECT memory_entries.*
         FROM memory_entries_fts
         JOIN memory_entries ON memory_entries.memory_id = memory_entries_fts.memory_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY bm25(memory_entries_fts, 0.0, 3.0, 1.0, 2.0) ASC,
                  memory_entries.created_at DESC,
                  memory_entries.memory_id ASC
         LIMIT ?`,
      )
      .all(...params)
    return rows.map((row) => rowToEntry(rowFrom(row)))
  }

  list(query: MemoryListQuery = {}): MemoryEntry[] {
    const limit = resolveLimit(query.limit, DEFAULT_LIST_LIMIT)
    const filters = this.buildFilters(query)
    const where = filters.clauses.length > 0 ? `WHERE ${filters.clauses.join(' AND ')}` : ''
    const params: SqlValue[] = [...filters.params, limit]
    const rows = this.db
      .prepare(
        `SELECT memory_entries.*
         FROM memory_entries
         ${where}
         ORDER BY memory_entries.created_at DESC, memory_entries.memory_id ASC
         LIMIT ?`,
      )
      .all(...params)
    return rows.map((row) => rowToEntry(rowFrom(row)))
  }

  promote(memoryId: string, input: MemoryPromoteInput): MemoryEntry {
    const id = requireNonEmptyString(memoryId, 'memory_id')
    if (!isRecord(input)) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'promote input must be an object')
    }
    const promotedBy = requireNonEmptyString(input.promoted_by, 'promoted_by')
    const reason = requireNonEmptyString(input.reason, 'reason')
    const nowIso = this.nowIso()
    return this.withTransaction(() => {
      const row = this.selectRow(id)
      if (row === null) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND, `Memory entry not found: ${id}`, { memoryId: id })
      }
      if (row.revoked_at !== null) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Revoked memory entry cannot be promoted', {
          memoryId: id,
        })
      }
      if (isExpired(row.expires_at, this.clock())) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_EXPIRED, 'Expired memory entry cannot be promoted', {
          memoryId: id,
        })
      }
      if (row.status !== 'candidate') {
        throw new MemoryError(
          MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
          `Only candidate entries can be promoted (current status: ${row.status})`,
          { memoryId: id, status: row.status },
        )
      }
      const current = rowToEntry(row)
      const promoted = validateMemoryEntry({
        ...current,
        status: 'verified',
        promoted_by: promotedBy,
        promoted_at: nowIso,
      })
      this.db
        .prepare(
          'UPDATE memory_entries SET status = ?, promoted_by = ?, promoted_at = ?, updated_at = ? WHERE memory_id = ?',
        )
        .run('verified', promotedBy, nowIso, nowIso, id)
      this.insertAuditRow({
        memory_id: id,
        action: 'promoted',
        actor: promotedBy,
        reason,
        at: nowIso,
      })
      return promoted
    })
  }

  revoke(memoryId: string, input: MemoryRevokeInput): MemoryEntry {
    const id = requireNonEmptyString(memoryId, 'memory_id')
    if (!isRecord(input)) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'revoke input must be an object')
    }
    const revokedBy = requireNonEmptyString(input.revoked_by, 'revoked_by')
    const reason = requireNonEmptyString(input.reason, 'reason')
    const nowIso = this.nowIso()
    return this.withTransaction(() => {
      const row = this.selectRow(id)
      if (row === null) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND, `Memory entry not found: ${id}`, { memoryId: id })
      }
      if (row.revoked_at !== null) {
        throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Memory entry is already revoked', {
          memoryId: id,
        })
      }
      const entry = rowToEntry(row)
      this.db
        .prepare(
          'UPDATE memory_entries SET revoked_at = ?, revoked_by = ?, revoke_reason = ?, updated_at = ? WHERE memory_id = ?',
        )
        .run(nowIso, revokedBy, reason, nowIso, id)
      // Keep the FTS row so includeRevoked searches stay possible; default
      // queries filter on revoked_at IS NULL.
      this.insertAuditRow({
        memory_id: id,
        action: 'revoked',
        actor: revokedBy,
        reason,
        at: nowIso,
      })
      return entry
    })
  }

  recordAudit(input: MemoryAuditInput): MemoryAuditEvent {
    return this.insertAuditRow(input)
  }

  listAudit(memoryId?: string): MemoryAuditEvent[] {
    const rows =
      memoryId === undefined
        ? this.db.prepare('SELECT * FROM memory_audit ORDER BY audit_id ASC').all()
        : this.db
            .prepare('SELECT * FROM memory_audit WHERE memory_id = ? ORDER BY audit_id ASC')
            .all(requireNonEmptyString(memoryId, 'memory_id'))
    return rows.map((rawRow) => {
      const row = auditRowFrom(rawRow)
      let details: Record<string, unknown> | undefined
      if (row.details !== null) {
        try {
          const parsed: unknown = JSON.parse(row.details)
          if (isRecord(parsed)) details = parsed
        } catch {
          throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Corrupt audit details JSON', {
            auditId: row.audit_id,
          })
        }
      }
      return {
        audit_id: Number(row.audit_id),
        memory_id: row.memory_id,
        action: row.action as MemoryAuditAction,
        actor: row.actor,
        at: row.at,
        ...(row.reason !== null ? { reason: row.reason } : {}),
        ...(details !== undefined ? { details } : {}),
      }
    })
  }

  close(): void {
    if (this.db.isOpen) this.db.close()
  }
}
