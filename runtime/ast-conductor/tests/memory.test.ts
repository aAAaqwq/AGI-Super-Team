import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import {
  MEMORY_ERROR_CODES,
  SqliteMemoryStore,
  getSchemaVersion,
} from '../packages/memory/src/index.js'

const T0 = '2026-12-23T10:00:00.000Z'
const T1 = '2026-12-23T11:00:00.000Z'
const T2 = '2026-12-23T12:00:00.000Z'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const base: MemoryEntry = {
    schemaVersion: 1,
    memory_id: 'mem-default',
    layer: 'L3',
    status: 'candidate',
    scope: 'role',
    role: 'ceo',
    content: 'Always verify contract hashes before running.',
    summary: 'Verify contract hashes',
    source_event_ids: ['run:r1:event:1'],
    tags: ['lesson'],
    risk: 'low',
    created_at: T0,
  }
  return validateMemoryEntry({ ...base, ...overrides })
}

function tempStore(options: { clock?: () => Date } = {}): { store: SqliteMemoryStore; dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ast-memory-'))
  const dbPath = join(dir, 'ast.sqlite')
  const store = new SqliteMemoryStore(dbPath, options)
  cleanups.push(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, dbPath, dir }
}

function expectErrorCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`Expected error code ${code}, but no error was thrown`)
}

describe('SqliteMemoryStore (T6.1)', () => {
  it('uses WAL mode and records a single idempotent schema migration', () => {
    const { store, dbPath } = tempStore()
    expect(store.schemaVersion).toBe(1)

    const raw = new DatabaseSync(dbPath)
    const journal = raw.prepare('PRAGMA journal_mode').get()
    expect(String(journal?.['journal_mode']).toLowerCase()).toBe('wal')
    expect(getSchemaVersion(raw)).toBe(1)
    const migrations = raw.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all()
    expect(migrations).toHaveLength(1)
    expect(migrations[0]?.['version']).toBe(1)
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
      .all()
      .map((row) => String(row['name']))
    expect(tables).toEqual(
      expect.arrayContaining(['memory_entries', 'memory_entries_fts', 'memory_audit', 'schema_migrations']),
    )
    raw.close()

    store.close()
    const reopened = new SqliteMemoryStore(dbPath)
    cleanups.push(() => reopened.close())
    expect(reopened.schemaVersion).toBe(1)
    const raw2 = new DatabaseSync(dbPath)
    const count = raw2.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get()
    expect(Number(count?.['c'])).toBe(1)
    raw2.close()
  })

  it('stores validated entries, supports filters, and rejects illegal entries', () => {
    const { store } = tempStore()
    const roleEntry = entry({
      memory_id: 'mem-role',
      scope: 'role',
      role: 'ceo',
      tags: ['governance', 'lesson'],
      content: 'Always keep decision audit trails.',
      summary: 'Keep audit trails',
      created_at: T0,
    })
    const projectEntry = entry({
      memory_id: 'mem-project',
      scope: 'project',
      role: 'cto',
      tags: ['architecture'],
      content: 'Run migration checks before deploy.',
      summary: 'Migration checks',
      status: 'verified',
      promoted_by: 'human:reviewer',
      promoted_at: T1,
      created_at: T1,
    })
    const globalEntry = entry({
      memory_id: 'mem-global',
      scope: 'global',
      role: 'ceo',
      tags: ['shared'],
      content: 'Shared organization glossary note.',
      summary: 'Glossary note',
      created_at: T2,
    })

    expect(store.put(roleEntry)).toEqual(roleEntry)
    expect(store.put(projectEntry, { project: 'alpha' })).toEqual(projectEntry)
    expect(store.put(globalEntry)).toEqual(globalEntry)

    expect(store.get('mem-role')).toEqual(roleEntry)
    expect(validateMemoryEntry(store.get('mem-role'))).toEqual(roleEntry)
    expect(store.get('missing')).toBeNull()
    expect(store.getMetadata('mem-role')).toEqual({})
    expect(store.getMetadata('mem-project')).toEqual({ project: 'alpha' })

    expect(store.list().map((item) => item.memory_id)).toEqual(['mem-global', 'mem-project', 'mem-role'])
    expect(store.list({ scope: 'role' }).map((item) => item.memory_id)).toEqual(['mem-role'])
    expect(store.list({ scope: ['project', 'global'] }).map((item) => item.memory_id)).toEqual([
      'mem-global',
      'mem-project',
    ])
    expect(store.list({ role: 'cto' }).map((item) => item.memory_id)).toEqual(['mem-project'])
    expect(store.list({ status: 'verified' }).map((item) => item.memory_id)).toEqual(['mem-project'])
    expect(store.list({ project: 'alpha' }).map((item) => item.memory_id)).toEqual(['mem-project'])
    expect(store.list({ tags: ['governance'] }).map((item) => item.memory_id)).toEqual(['mem-role'])
    expect(store.list({ tags: ['governance', 'lesson'] }).map((item) => item.memory_id)).toEqual(['mem-role'])
    expect(store.list({ limit: 1 })).toHaveLength(1)

    expectErrorCode(() => store.list({ limit: 0 }), MEMORY_ERROR_CODES.AST_MEMORY_QUERY_INVALID)

    // MemoEntrySchema strictness: schema errors surface as AST_SCHEMA_INVALID.
    const badCases: unknown[] = [
      { ...roleEntry, content: '' },
      { ...roleEntry, source_event_ids: [] },
      { ...roleEntry, scope: 'team' },
      { ...roleEntry, extra_field: 'nope' },
      { ...roleEntry, promoted_at: T1 },
    ]
    for (const bad of badCases) {
      expectErrorCode(() => store.put(bad as MemoryEntry), 'AST_SCHEMA_INVALID')
    }
    // L1 canonical entries are read-only and L1 candidate violates the contract.
    expectErrorCode(
      () => store.put({ ...roleEntry, layer: 'L1' } as MemoryEntry),
      'AST_POLICY_DENIED',
    )
    expectErrorCode(
      () => store.put({ ...roleEntry, layer: 'L1', status: 'verified' } as MemoryEntry),
      MEMORY_ERROR_CODES.AST_MEMORY_LAYER_READONLY,
    )
    // No partial insert from the rejected writes.
    expect(store.list()).toHaveLength(3)
  })

  it('keeps FTS5 in sync on upsert and rolls back both tables on failure', () => {
    const { store, dbPath } = tempStore()
    const first = entry({
      memory_id: 'mem-fts',
      content: 'Always verify deployment checklists.',
      summary: 'Deployment checklist',
      created_at: T0,
    })
    store.put(first)
    expect(store.search({ text: 'verify' }).map((item) => item.memory_id)).toEqual(['mem-fts'])

    const updated = entry({
      memory_id: 'mem-fts',
      content: 'Always rotate log files weekly.',
      summary: 'Log rotation',
      created_at: T0,
    })
    store.put(updated)
    expect(store.search({ text: 'verify' })).toEqual([])
    expect(store.search({ text: 'rotate' }).map((item) => item.memory_id)).toEqual(['mem-fts'])
    expect(store.list()).toHaveLength(1)

    const admin = new DatabaseSync(dbPath)
    admin.exec('DROP TABLE memory_entries_fts')
    admin.close()

    const doomed = entry({
      memory_id: 'mem-doomed',
      content: 'Transactional sentinel text.',
      summary: 'Transactional sentinel',
      created_at: T0,
    })
    expect(() => store.put(doomed)).toThrow(/memory_entries_fts|no such table/i)
    expect(store.get('mem-doomed')).toBeNull()
    expect(store.list()).toHaveLength(1)
  })

  it('ranks FTS matches by relevance and filters by scope, role, status, tags and project', () => {
    const { store } = tempStore()
    store.put(
      entry({
        memory_id: 'summary-hit',
        summary: 'wal checkpoint guidance',
        content: 'database note',
        scope: 'role',
        role: 'ceo',
        status: 'verified',
        tags: ['storage'],
        created_at: T0,
      }),
    )
    store.put(
      entry({
        memory_id: 'content-hit',
        summary: 'other summary',
        content:
          'a long note about wal checkpoint handling with many extra words wal checkpoint wal checkpoint to lower density',
        scope: 'role',
        role: 'cto',
        status: 'candidate',
        tags: ['storage'],
        created_at: T1,
      }),
    )
    store.put(
      entry({
        memory_id: 'project-hit',
        summary: 'project note',
        content: 'unrelated words here',
        scope: 'project',
        role: 'cto',
        status: 'verified',
        tags: ['wal'],
        created_at: T2,
      }),
      { project: 'alpha' },
    )

    const ranked = store.search({ text: 'wal' }).map((item) => item.memory_id)
    expect(ranked[0]).toBe('summary-hit')
    expect(new Set(ranked)).toEqual(new Set(['summary-hit', 'content-hit', 'project-hit']))

    expect(store.search({ text: 'wal', scope: 'role' }).map((item) => item.memory_id)).toEqual([
      'summary-hit',
      'content-hit',
    ])
    expect(store.search({ text: 'wal', role: 'ceo' }).map((item) => item.memory_id)).toEqual(['summary-hit'])
    expect(store.search({ text: 'wal', status: 'candidate' }).map((item) => item.memory_id)).toEqual(['content-hit'])
    expect(store.search({ text: 'wal', tags: ['storage'] }).map((item) => item.memory_id)).toEqual([
      'summary-hit',
      'content-hit',
    ])
    expect(store.search({ text: 'wal', project: 'alpha' }).map((item) => item.memory_id)).toEqual(['project-hit'])
    expect(store.search({ text: 'wal', limit: 1 }).map((item) => item.memory_id)).toEqual(['summary-hit'])
    expect(store.search({ text: 'nonexistentterm' })).toEqual([])
    expect(store.search({ text: '!!!...' })).toEqual([])
    expectErrorCode(() => store.search({ text: '   ' }), MEMORY_ERROR_CODES.AST_MEMORY_QUERY_INVALID)
  })

  it('supports Chinese FTS queries via character-level indexing', () => {
    const { store } = tempStore()
    store.put(
      entry({
        memory_id: 'mem-zh',
        content: '部署前必须校验契约哈希，失败就停止。',
        summary: '发布前检查',
      }),
    )
    expect(store.search({ text: '契约' }).map((item) => item.memory_id)).toEqual(['mem-zh'])
    expect(store.search({ text: '校验契约' }).map((item) => item.memory_id)).toEqual(['mem-zh'])
    expect(store.search({ text: '哈希' }).map((item) => item.memory_id)).toEqual(['mem-zh'])
    expect(store.search({ text: '完全不存在' })).toEqual([])
  })

  it('enforces expiry and revoke semantics with audit records', () => {
    let now = new Date(T0)
    const { store } = tempStore({ clock: () => now })

    const expiring = entry({
      memory_id: 'mem-expiring',
      content: 'Short lived operational note.',
      summary: 'Short lived',
      created_at: T0,
    })
    const persistent = entry({
      memory_id: 'mem-persistent',
      content: 'Long lived lesson note.',
      summary: 'Long lived',
      created_at: T0,
    })
    store.put(expiring, { expires_at: T1 })
    store.put(persistent)

    expect(store.get('mem-expiring')).toEqual(expiring)
    expect(store.get('mem-expiring', { includeExpired: true })).toEqual(expiring)

    now = new Date(T1)
    expect(store.get('mem-expiring')).toBeNull()
    expect(store.get('mem-expiring', { includeExpired: true })).toEqual(expiring)
    expect(store.list().map((item) => item.memory_id)).toEqual(['mem-persistent'])
    expect(store.list({ includeExpired: true }).map((item) => item.memory_id).sort()).toEqual([
      'mem-expiring',
      'mem-persistent',
    ])
    expect(store.search({ text: 'short' })).toEqual([])
    expect(store.search({ text: 'short', includeExpired: true }).map((item) => item.memory_id)).toEqual([
      'mem-expiring',
    ])
    expectErrorCode(
      () => store.promote('mem-expiring', { promoted_by: 'human', reason: 'review' }),
      MEMORY_ERROR_CODES.AST_MEMORY_EXPIRED,
    )

    const promoted = store.promote('mem-persistent', { promoted_by: 'governor:auto', reason: 'low-risk criteria met' })
    expect(promoted.status).toBe('verified')
    expect(promoted.promoted_by).toBe('governor:auto')
    expect(promoted.promoted_at).toBe(T1)
    expect(promoted.source_event_ids).toEqual(['run:r1:event:1'])
    expect(store.get('mem-persistent')).toEqual(promoted)
    expectErrorCode(
      () => store.promote('mem-persistent', { promoted_by: 'human', reason: 'again' }),
      MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    )

    now = new Date(T2)
    const revoked = store.revoke('mem-persistent', { revoked_by: 'human:reviewer', reason: 'superseded by v2' })
    expect(revoked).toEqual(promoted)
    expect(store.get('mem-persistent')).toBeNull()
    expect(store.get('mem-persistent', { includeRevoked: true })).toEqual(promoted)
    expect(store.search({ text: 'long' })).toEqual([])
    expect(store.search({ text: 'long', includeRevoked: true }).map((item) => item.memory_id)).toEqual([
      'mem-persistent',
    ])
    expect(store.list()).toEqual([])
    expect(store.list({ includeRevoked: true }).map((item) => item.memory_id)).toEqual(['mem-persistent'])
    expect(store.getMetadata('mem-persistent')).toEqual({
      revoked_at: T2,
      revoked_by: 'human:reviewer',
      revoke_reason: 'superseded by v2',
    })
    expectErrorCode(
      () => store.revoke('mem-persistent', { revoked_by: 'human', reason: 'again' }),
      MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    )
    expectErrorCode(
      () => store.put(entry({ memory_id: 'mem-persistent', content: 'updated' })),
      MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    )
    expectErrorCode(
      () => store.promote('missing', { promoted_by: 'human', reason: 'n/a' }),
      MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND,
    )
    expectErrorCode(
      () => store.revoke('missing', { revoked_by: 'human', reason: 'n/a' }),
      MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND,
    )

    const audit = store.listAudit('mem-persistent')
    expect(audit.map((item) => item.action)).toEqual(['promoted', 'revoked'])
    expect(audit[0]).toMatchObject({ actor: 'governor:auto', reason: 'low-risk criteria met', at: T1 })
    expect(audit[1]).toMatchObject({ actor: 'human:reviewer', reason: 'superseded by v2', at: T2 })
    expect(store.listAudit().length).toBeGreaterThanOrEqual(2)
    expect(store.listAudit('unknown')).toEqual([])
  })

  it('rejects status transitions through put without promote/revoke', () => {
    const { store } = tempStore()
    const candidate = entry({ memory_id: 'mem-transition', status: 'candidate' })
    store.put(candidate)
    expectErrorCode(
      () => store.put({ ...candidate, status: 'verified' } as MemoryEntry),
      MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    )
  })

  it('stays fast enough for a 1000-entry FTS sanity search', { timeout: 30_000 }, () => {
    const { store } = tempStore()
    for (let i = 0; i < 1000; i += 1) {
      store.put(
        entry({
          memory_id: `mem-perf-${String(i).padStart(4, '0')}`,
          content: `Operational lesson number ${i} about retries and timeouts in module-${i % 25}.`,
          summary: `Lesson ${i} timeouts`,
          tags: [`group-${i % 10}`],
          role: i % 2 === 0 ? 'ceo' : 'cto',
        }),
      )
    }
    // Warm up prepared statements + FTS cache.
    store.search({ text: 'timeouts', limit: 20 })
    const started = performance.now()
    const hits = store.search({ text: 'timeouts module-7', limit: 20 })
    const elapsedMs = performance.now() - started
    expect(hits.length).toBeGreaterThan(0)
    // Loose CI sanity (TASKS target is 10k P95 < 200ms; this is 1k single query).
    expect(elapsedMs).toBeLessThan(200)
  })
})
