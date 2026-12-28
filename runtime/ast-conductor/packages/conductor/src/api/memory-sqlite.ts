import { SqliteMemoryStore } from '@ast/memory'
import { createMemoryReviewService, type MemoryReviewService } from './memory.js'

/**
 * Optional SQLite wiring for the conductor memory review seam. Kept in its own
 * entrypoint so the core conductor package never imports the SQLite store.
 */

export interface SqliteMemoryReviewServiceOptions {
  dbPath: string
  /** Base directory for reading existing relative canonical/vault target files. */
  targetRoot?: string
  /** Read-only AGI root for canonical `agents/<role>/MEMORY.md` recall. */
  canonicalMemoryRoot?: string
  clock?: () => Date
  busyTimeoutMs?: number
  readExisting?: (targetPath: string) => string | null
}

export interface SqliteMemoryReviewHandle {
  service: MemoryReviewService
  store: SqliteMemoryStore
  close(): void
}

export function createSqliteMemoryReviewService(options: SqliteMemoryReviewServiceOptions): SqliteMemoryReviewHandle {
  const store = new SqliteMemoryStore(options.dbPath, {
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
  })
  const service = createMemoryReviewService({
    store,
    ...(options.targetRoot !== undefined ? { targetRoot: options.targetRoot } : {}),
    ...(options.canonicalMemoryRoot !== undefined ? { canonicalMemoryRoot: options.canonicalMemoryRoot } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.readExisting !== undefined ? { readExisting: options.readExisting } : {}),
  })
  return {
    service,
    store,
    close: () => store.close(),
  }
}
