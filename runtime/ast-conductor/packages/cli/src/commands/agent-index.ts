import type { RuntimeManifest } from '@ast/contracts'
import { displayWidth } from '../render/width.js'

/**
 * Role index for `/agent`, `/ceo` and `/ask`. Order and content come from the
 * manifest: the coordinator (ceo) is always first, the remaining roles follow
 * manifest.roles order. CLI code must never hard-code the roster.
 */

export interface RoleIndexEntry {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly focus: string
}

export type RoleTargetResolution =
  | { readonly ok: true; readonly entry: RoleIndexEntry }
  | { readonly ok: false; readonly reason: 'empty' | 'unknown' }

export function buildRoleIndex(manifest: RuntimeManifest): readonly RoleIndexEntry[] {
  const coordinatorId = manifest.hierarchy.coordinator
  const coordinator = manifest.roles.find((role) => role.id === coordinatorId)
  const ordered =
    coordinator !== undefined
      ? [coordinator, ...manifest.roles.filter((role) => role.id !== coordinatorId)]
      : [...manifest.roles]
  return ordered.map((role, position) => ({
    index: position + 1,
    id: role.id,
    name: role.name,
    focus: role.focus,
  }))
}

export function resolveRoleTarget(manifest: RuntimeManifest, raw: string): RoleTargetResolution {
  const target = raw.trim()
  if (target.length === 0) return { ok: false, reason: 'empty' }
  const entries = buildRoleIndex(manifest)
  if (/^\d+$/.test(target)) {
    const wanted = Number(target)
    const entry = entries.find((candidate) => candidate.index === wanted)
    return entry !== undefined ? { ok: true, entry } : { ok: false, reason: 'unknown' }
  }
  const wanted = target.toLowerCase()
  const entry = entries.find((candidate) => candidate.id.toLowerCase() === wanted)
  return entry !== undefined ? { ok: true, entry } : { ok: false, reason: 'unknown' }
}

function padRightWidth(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? `${text}${' '.repeat(gap)}` : text
}

export function formatRoleIndex(manifest: RuntimeManifest, currentAgent: string): string {
  const entries = buildRoleIndex(manifest)
  const idWidth = Math.max(...entries.map((entry) => displayWidth(entry.id)))
  const nameWidth = Math.max(...entries.map((entry) => displayWidth(entry.name)))
  const indexWidth = String(entries.length).length
  const lines = [`当前：${currentAgent}`]
  for (const entry of entries) {
    const marker = entry.id === currentAgent ? '*' : ' '
    lines.push(
      `${marker} ${String(entry.index).padStart(indexWidth)}  ${padRightWidth(entry.id, idWidth)}  ${padRightWidth(entry.name, nameWidth)}  ${entry.focus}`,
    )
  }
  return lines.join('\n')
}
