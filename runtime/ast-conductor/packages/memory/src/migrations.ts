import type { DatabaseSync } from 'node:sqlite'

export interface Migration {
  version: number
  name: string
  sql: string
}

/**
 * Versioned DDL. Each migration runs once inside its own transaction; the
 * ledger lives in `schema_migrations` so reopening a database is idempotent.
 */
export const MIGRATIONS: ReadonlyArray<Migration> = Object.freeze([
  {
    version: 1,
    name: 'memory_entries_fts_audit',
    sql: `
      CREATE TABLE memory_entries (
        memory_id TEXT PRIMARY KEY NOT NULL,
        layer TEXT NOT NULL CHECK (layer IN ('L1', 'L2', 'L3', 'L4')),
        status TEXT NOT NULL CHECK (status IN ('candidate', 'verified')),
        scope TEXT NOT NULL CHECK (scope IN ('role', 'project', 'global')),
        role TEXT,
        project TEXT,
        content TEXT NOT NULL,
        summary TEXT,
        source_event_ids TEXT NOT NULL,
        tags TEXT,
        risk TEXT CHECK (risk IS NULL OR risk IN ('low', 'medium', 'high')),
        created_at TEXT NOT NULL,
        promoted_by TEXT,
        promoted_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        revoked_by TEXT,
        revoke_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_memory_entries_scope_role ON memory_entries (scope, role);
      CREATE INDEX idx_memory_entries_scope_project ON memory_entries (scope, project);
      CREATE INDEX idx_memory_entries_status ON memory_entries (status);
      CREATE INDEX idx_memory_entries_created_at ON memory_entries (created_at DESC);

      CREATE VIRTUAL TABLE memory_entries_fts USING fts5 (
        memory_id UNINDEXED,
        summary,
        content,
        tags,
        tokenize = 'unicode61'
      );

      CREATE TABLE memory_audit (
        audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (
          action IN ('promoted', 'revoked', 'promotion_held', 'diff_approved', 'diff_rejected')
        ),
        actor TEXT NOT NULL,
        reason TEXT,
        at TEXT NOT NULL,
        details TEXT
      );

      CREATE INDEX idx_memory_audit_memory_id ON memory_audit (memory_id, audit_id);
    `,
  },
])

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0)

export interface AppliedMigration {
  version: number
  name: string
  applied_at: string
}

export interface ApplyMigrationsResult {
  from: number
  to: number
  applied: number[]
}

function ensureLedger(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `)
}

export function getSchemaVersion(db: DatabaseSync): number {
  ensureLedger(db)
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get()
  const version = row?.['version']
  return typeof version === 'number' ? version : Number(version ?? 0)
}

export function getAppliedMigrations(db: DatabaseSync): AppliedMigration[] {
  ensureLedger(db)
  const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC').all()
  return rows.map((row) => ({
    version: Number(row['version']),
    name: String(row['name']),
    applied_at: String(row['applied_at']),
  }))
}

export function applyMigrations(db: DatabaseSync, clock: () => Date = () => new Date()): ApplyMigrationsResult {
  ensureLedger(db)
  const from = getSchemaVersion(db)
  const applied: number[] = []

  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue
    const qualified = db.prepare('SELECT 1 AS present FROM schema_migrations WHERE version = ?').get(migration.version)
    if (qualified !== undefined) continue

    const inTransaction = db.isTransaction
    if (inTransaction) db.exec(`SAVEPOINT memory_migration_${migration.version}`)
    else db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        clock().toISOString(),
      )
      db.exec(`PRAGMA user_version = ${migration.version}`)
      if (inTransaction) db.exec(`RELEASE SAVEPOINT memory_migration_${migration.version}`)
      else db.exec('COMMIT')
      applied.push(migration.version)
    } catch (error) {
      if (inTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT memory_migration_${migration.version}`)
        db.exec(`RELEASE SAVEPOINT memory_migration_${migration.version}`)
      } else if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      throw error
    }
  }

  return { from, to: getSchemaVersion(db), applied }
}
