import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { localSkillsConfigPath, parseLocalSkillRegistry } from '@ast/runtime-dsh/skill-provider'

export const LOCAL_SKILL_NAME_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/

export function localSkillsRoot(workspace: string): string {
  return join(workspace, '.ast', 'skills')
}

export function checkEntry(path: string, kind: 'file' | 'directory'): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (kind === 'file' ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) {
    throw new Error('Unsafe local skill path')
  }
  return true
}

export function ensureDirectory(path: string): void {
  if (!checkEntry(path, 'directory')) mkdirSync(path, { mode: 0o700 })
}

export function replaceFile(path: string, text: string, expected: string | undefined): void {
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' })
  try {
    const current = checkEntry(path, 'file') ? readFileSync(path, 'utf8') : undefined
    if (current !== expected) throw new Error('Local skill changed during review')
    renameSync(temp, path)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}

export interface SkillActivity {
  readonly pinned?: boolean
  readonly lastActive?: number
  readonly uses?: number
  readonly digest?: string
  readonly stale?: boolean
  readonly archivedAt?: number
  readonly mergedInto?: string
}

export interface SkillRegistry {
  readonly enabled: readonly string[]
  readonly learnedBy: Readonly<Record<string, string>>
  readonly maintenance?: {
    readonly records: Readonly<Record<string, SkillActivity>>
    readonly lastRun?: number
    readonly lastActivity?: number
  }
}

function parseRegistry(before?: string): SkillRegistry {
  const doc = before === undefined ? { enabled: [] } : JSON.parse(before)
  const { enabled, learnedBy } = parseLocalSkillRegistry(doc)
  if (doc.maintenance !== undefined) {
    const records = doc.maintenance?.records
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Invalid skill activity')
    for (const row of Object.values(records) as SkillActivity[]) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          (row.pinned !== undefined && typeof row.pinned !== 'boolean') ||
          (row.lastActive !== undefined && !Number.isSafeInteger(row.lastActive))) throw new Error('Invalid skill activity')
    }
  }
  return { ...doc, enabled, learnedBy }
}

export function readRegistry(workspace: string): SkillRegistry {
  const registry = localSkillsConfigPath(workspace)
  const found = checkEntry(join(workspace, '.ast'), 'directory') && checkEntry(registry, 'file')
  return parseRegistry(found ? readFileSync(registry, 'utf8') : undefined)
}

/** No async work inside the lock: the file and its registry share one check-and-commit window. */
export function withRegistry<T>(workspace: string, operation: (
  doc: SkillRegistry, commit: (next: SkillRegistry) => void,
) => T): T {
  ensureDirectory(join(workspace, '.ast'))
  const registry = localSkillsConfigPath(workspace)
  // An OS-backed SQLite lock is released even on SIGKILL. No skill or registry data goes into it.
  const lockPath = join(workspace, '.ast', 'skills-lock.sqlite')
  checkEntry(lockPath, 'file')
  const lock = new DatabaseSync(lockPath, { timeout: 500 })
  try {
    lock.exec('BEGIN IMMEDIATE')
    const before = checkEntry(registry, 'file') ? readFileSync(registry, 'utf8') : undefined
    return operation(parseRegistry(before), (next) => {
      const text = `${JSON.stringify(next, null, 2)}\n`
      if (text !== before) replaceFile(registry, text, before)
    })
  } finally {
    lock.close()
  }
}

export function changeLocalSkill(
  workspace: string,
  name: string,
  enable: boolean,
  change: (enabled: readonly string[], owner: string | undefined) => boolean | (() => void),
  learnedBy?: string,
): boolean {
  if (!LOCAL_SKILL_NAME_RE.test(name)) throw new Error('Invalid local skill name')
  return withRegistry(workspace, (doc, commit) => {
    const { enabled, learnedBy: owners, maintenance } = doc
    ensureDirectory(localSkillsRoot(workspace))
    const id = `local:${name}`
    if (learnedBy && doc.maintenance?.records[id]?.pinned) return false
    const changed = change(enabled, owners[id])
    if (!changed) return false
    if (enable !== enabled.includes(id) || owners[id] !== learnedBy || !learnedBy) {
      const rest = enabled.filter((item) => item !== id)
      const { [id]: _owner, ...otherOwners } = owners
      const { [id]: _old, ...records } = maintenance?.records ?? {}
      try {
        commit({ ...doc, enabled: (enable ? [...rest, id] : rest).sort(),
          learnedBy: learnedBy ? { ...otherOwners, [id]: learnedBy } : otherOwners,
          ...(maintenance ? { maintenance: { ...maintenance, records } } : {}),
        })
      } catch (error) {
        if (typeof changed === 'function') changed()
        throw error
      }
    }
    return true
  })
}
