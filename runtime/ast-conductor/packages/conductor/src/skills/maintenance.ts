import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { hashSkillContent, localSkillsConfigPath, toDshSkillName } from '@ast/runtime-dsh/skill-provider'
import {
  checkEntry, LOCAL_SKILL_NAME_RE, localSkillsRoot, readRegistry, withRegistry,
  type SkillActivity, type SkillRegistry,
} from './local.js'
import type { SkillSettings } from './settings.js'

const DAY = 86_400_000
const MINUTE = 60_000
const MAX_BYTES = 256 * 1024

export function localSkillSource(workspace: string, id: string) {
  const name = id.slice('local:'.length)
  if (!id.startsWith('local:') || !LOCAL_SKILL_NAME_RE.test(name)) return
  const base = localSkillsRoot(workspace)
  const dir = join(base, name)
  const file = join(dir, 'SKILL.md')
  if (!checkEntry(join(workspace, '.ast'), 'directory') || !checkEntry(base, 'directory') ||
    !checkEntry(dir, 'directory') || !checkEntry(file, 'file') || statSync(file).size > MAX_BYTES) return
  const bytes = readFileSync(file)
  const markdown = bytes.toString('utf8')
  if (!bytes.equals(Buffer.from(markdown)) || !markdown.trim()) return
  return { name, dir, file, markdown, digest: hashSkillContent('SKILL.md', bytes) }
}

export function setSkillState(workspace: string, name: string, action: 'pin' | 'unpin' | 'restore', now = Date.now()) {
  if (!LOCAL_SKILL_NAME_RE.test(name)) throw new Error('无效的技能名称')
  const id = `local:${name}`
  return withRegistry(workspace, (doc, commit) => {
    const records = doc.maintenance?.records ?? {}
    const entry = records[id]
    const restoring = action === 'restore'
    if (restoring ? !entry?.archivedAt : !doc.enabled.includes(id)) throw new Error('未找到相应状态的技能')
    const src = localSkillSource(workspace, id)
    if (!src) throw new Error('无法读取技能原件')
    if (restoring && doc.enabled.some((other) => toDshSkillName(other) === toDshSkillName(id))) {
      throw new Error('存在同名技能，无法恢复')
    }
    const row: SkillActivity = { uses: entry?.uses ?? 0, pinned: action !== 'unpin', lastActive: now, digest: src.digest }
    commit({ ...doc, enabled: restoring ? [...doc.enabled, id].sort() : doc.enabled,
      maintenance: { ...doc.maintenance, records: { ...records, [id]: row } } })
    return row
  })
}

interface Report {
  readonly stale: string[]
  readonly archived: string[]
  readonly merged: { from: string; into: string }[]
}

// Only coalesce interchangeable, self-contained instructions. Names may differ; routing metadata may not.
function duplicateKey(source: NonNullable<ReturnType<typeof localSkillSource>>, owner?: string): string | undefined {
  if (readdirSync(source.dir).length !== 1) return
  const text = source.markdown.replace(/\r\n/g, '\n').trim()
  const sameContent = text.replace(/^---\n([\s\S]*?)\n---\n/, (_, header: string) =>
    `---\n${header.split('\n').filter((line) => !/^name\s*:/.test(line)).join('\n')}\n---\n`)
  return hashSkillContent('SKILL.md', JSON.stringify([owner ?? null, sameContent]))
}

function evaluate(doc: SkillRegistry, workspace: string, settings: SkillSettings, now: number, merge: boolean) {
  const records = { ...doc.maintenance?.records }
  const report: Report = { stale: [], archived: [], merged: [] }
  const canonical = new Map<string, string>()
  const ids = [...doc.enabled].sort((a, b) => (records[b]?.uses ?? 0) - (records[a]?.uses ?? 0) || a.localeCompare(b))
  for (const id of ids) {
    const owner = doc.learnedBy[id]
    const prev = records[id]
    if ((!owner && !settings.autoEdit) || prev?.pinned) continue
    const src = localSkillSource(workspace, id)
    if (!src) continue
    const changed = prev?.digest !== undefined && prev.digest !== src.digest
    const lastActive = changed ? now : prev?.lastActive ?? now
    const age = now - lastActive
    const row = { ...prev, digest: src.digest, lastActive, stale: age >= settings.staleDays * DAY }
    records[id] = row
    if (changed || !merge) continue
    if (age >= settings.archiveDays * DAY) {
      records[id] = { ...row, archivedAt: now }
      report.archived.push(id)
      continue
    }
    const key = duplicateKey(src, owner)
    const target = key ? canonical.get(key) : undefined
    if (target) {
      const winner = records[target]!
      const latest = Math.max(winner.lastActive ?? 0, lastActive)
      // Preserve per-id counters so restoring the duplicate never counts its invocations twice.
      records[target] = { ...winner, lastActive: latest, stale: now - latest >= settings.staleDays * DAY }
      records[id] = { ...row, archivedAt: now, mergedInto: target }
      report.merged.push({ from: id, into: target })
    } else if (key) canonical.set(key, id)
  }
  const enabled = doc.enabled.filter((id) => records[id]?.archivedAt === undefined)
  report.stale.push(...enabled.filter((id) => records[id]?.stale))
  // Archive by deactivating only. Original directories, attachments and role ownership stay untouched.
  return { report, next: { ...doc, enabled, maintenance: { ...doc.maintenance, lastRun: now, records } } }
}

export function curateSkills(workspace: string, settings: SkillSettings, apply: boolean, now = Date.now()): Report {
  if (!apply) return evaluate(readRegistry(workspace), workspace, settings, now, true).report
  return withRegistry(workspace, (doc, commit) => {
    const { report, next } = evaluate(doc, workspace, settings, now, true)
    commit(next)
    return report
  })
}

export function recordActivity(workspace: string, settings: SkillSettings, used: readonly string[], now = Date.now()) {
  if (!settings.curatorEnabled || !checkEntry(join(workspace, '.ast'), 'directory') ||
      !checkEntry(localSkillsConfigPath(workspace), 'file')) return
  withRegistry(workspace, (doc, commit) => {
    const state = doc.maintenance
    const records = { ...state?.records }
    for (const id of doc.enabled) {
      if (!used.includes(id)) continue
      const old = records[id]
      records[id] = { ...old, lastActive: now, stale: false, uses: (old?.uses ?? 0) + 1 }
    }
    const updated = { ...doc, maintenance: { ...state, records, lastActivity: now } }
    const seed = state?.lastRun === undefined
    const due = !seed && now - state.lastRun! >= settings.intervalDays * DAY
    const idle = now - (state?.lastActivity ?? 0) >= settings.idleMinutes * MINUTE
    commit(seed || (due && idle) ? evaluate(updated, workspace, settings, now, !seed).next : updated)
  })
}
