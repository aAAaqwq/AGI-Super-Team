import { join, resolve } from 'node:path'
import { createSqliteMemoryReviewService, type SqliteMemoryReviewHandle } from '@ast/conductor/memory-sqlite'
import { redactPersonalPath } from './config.js'
import { DEFAULT_AGI_ROOT } from './paths.js'
import type { WorkspaceContext } from './workspace.js'

/**
 * Single source for the L3 memory database path, shared by `ast memory review`
 * and the chat runtime so both read/write the same workspace store.
 */
export function resolveMemoryDbPath(
  context: WorkspaceContext,
  dbFlag: string | undefined,
): { path: string; display: string } {
  if (dbFlag !== undefined) {
    const path = resolve(context.cwd, dbFlag)
    return { path, display: redactPersonalPath(path, context.home) }
  }
  const configured = context.projectConfig?.memory?.l3Path
  if (configured !== undefined) {
    return { path: resolve(context.effectiveWorkspace, configured), display: configured }
  }
  return {
    path: join(context.effectiveWorkspace, '.ast', 'memory', 'ast.sqlite'),
    display: '.ast/memory/ast.sqlite',
  }
}

/** Open the workspace L3 store used by `ast chat` (recall + turn capture + `/memory`). */
export function openWorkspaceMemory(context: WorkspaceContext): SqliteMemoryReviewHandle {
  return createSqliteMemoryReviewService({
    dbPath: resolveMemoryDbPath(context, undefined).path,
    targetRoot: context.effectiveWorkspace,
    canonicalMemoryRoot: DEFAULT_AGI_ROOT,
  })
}
