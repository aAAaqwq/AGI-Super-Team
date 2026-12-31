import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class ServiceFault extends Error {
  constructor(readonly code: string, readonly status: number) { super(code) }
}

interface Intent {
  readonly principal: string
  readonly workspaceId: string
  readonly key: string
  readonly digest: string
}

type Claim =
  | { readonly kind: 'new' | 'unresolved'; readonly id: string }
  | { readonly kind: 'existing'; readonly id: string; readonly chatId: string; readonly runId: string }

function privateDatabase(root: string, file: string) {
  const path = join(root, file)
  if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600))
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new ServiceFault('AST_UNSAFE_DATA_ROOT', 403)
  }
  return new DatabaseSync(path, { timeout: 0 })
}

// A separate local database holds the OS-backed writer lock, never a business transaction.
function acquire(root: string) {
  const lock = privateDatabase(root, 'owner.sqlite')
  try {
    lock.exec('BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    lock.close()
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
      throw new ServiceFault('AST_SERVICE_BUSY', 409)
    }
    throw error
  }
}

function intents(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS intents (
    id TEXT PRIMARY KEY, principal TEXT NOT NULL, workspace TEXT NOT NULL,
    intent_key TEXT NOT NULL, digest TEXT NOT NULL, chat_id TEXT, run_id TEXT UNIQUE,
    UNIQUE(principal, workspace, intent_key)
  ) STRICT`)
  const insert = db.prepare(`INSERT INTO intents(id, principal, workspace, intent_key, digest)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal, workspace, intent_key) DO NOTHING`)
  const lookup = db.prepare(`SELECT id, digest, chat_id, run_id FROM intents
    WHERE principal=? AND workspace=? AND intent_key=?`)
  const bind = db.prepare('UPDATE intents SET chat_id=?, run_id=? WHERE id=? AND run_id IS NULL')
  const byRun = db.prepare('SELECT chat_id FROM intents WHERE principal=? AND workspace=? AND run_id=?')
  function previous({ principal, workspaceId, key, digest }: Intent): Claim | undefined {
    const row = lookup.get(principal, workspaceId, key)
    if (!row) return undefined
    if (row.digest !== digest) throw new ServiceFault('AST_SERVICE_IDEMPOTENCY_CONFLICT', 409)
    if (typeof row.chat_id !== 'string' || typeof row.run_id !== 'string') {
      return { kind: 'unresolved', id: String(row.id) }
    }
    return { kind: 'existing', id: String(row.id), chatId: row.chat_id, runId: row.run_id }
  }
  return {
    previous,
    chatFor(principal: string, workspace: string, runId: string): string {
      const row = byRun.get(principal, workspace, runId)
      if (typeof row?.chat_id !== 'string') throw new ServiceFault('AST_RUN_NOT_FOUND', 404)
      return row.chat_id
    },
    claim(intent: Intent, busy = false): Claim {
      const { principal, workspaceId, key, digest } = intent
      if (busy) {
        const prior = previous(intent)
        if (prior) return prior
        throw new ServiceFault('AST_SERVICE_BUSY', 409)
      }
      const id = randomUUID()
      if (insert.run(id, principal, workspaceId, key, digest).changes === 1) return { kind: 'new', id }
      const prior = previous(intent)
      if (!prior) throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
      return prior
    },
    attach(id: string, chatId: string, runId: string) {
      if (bind.run(chatId, runId, id).changes !== 1) throw new ServiceFault('AST_SERVICE_INTENT_SEALED', 409)
    },
  }
}

export function openHost(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const root = realpathSync(path)
  const stat = lstatSync(root)
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new ServiceFault('AST_UNSAFE_DATA_ROOT', 403)
  const lock = acquire(root)
  let db: DatabaseSync | undefined
  function close() {
    try { if (db?.isOpen) db.close() } finally { if (lock.isOpen) lock.close() }
  }
  try {
    db = privateDatabase(root, 'admission.sqlite')
    return { root, ...intents(db), close }
  } catch (error) {
    close()
    throw error
  }
}

export type Host = ReturnType<typeof openHost>
