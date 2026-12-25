import type { RuntimeManifest } from '@ast/contracts'
import { displayWidth, segmentGraphemes } from '../render/width.js'

/**
 * Role index for `/agent`, `/ceo` and `/ask`. Order and content come from the
 * manifest: the coordinator (ceo) is always first, the remaining roles follow
 * manifest.roles order. CLI code must never hard-code the roster.
 */

/** Column budget for the rendered index, aligned for a 90-column terminal. */
export const ROLE_INDEX_MAX_WIDTH = 90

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

function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  let used = 0
  let result = ''
  for (const segment of segmentGraphemes(text)) {
    if (used + segment.width > maxWidth - 1) break
    result += segment.text
    used += segment.width
  }
  return `${result}…`
}

export function formatRoleIndex(
  manifest: RuntimeManifest,
  currentAgent: string,
  width = ROLE_INDEX_MAX_WIDTH,
): string {
  const entries = buildRoleIndex(manifest)
  const idWidth = Math.max(0, ...entries.map((entry) => displayWidth(entry.id)))
  const nameWidth = Math.max(0, ...entries.map((entry) => displayWidth(entry.name)))
  const indexWidth = Math.max(1, String(entries.length).length)
  const prefixWidth = 1 + 1 + indexWidth + 2 + idWidth + 2 + nameWidth + 2
  const focusWidth = Math.max(8, width - prefixWidth)
  const lines = [`当前角色：${currentAgent}`]
  for (const entry of entries) {
    const marker = entry.id === currentAgent ? '*' : ' '
    lines.push(
      `${marker} ${String(entry.index).padStart(indexWidth)}  ${padRightWidth(entry.id, idWidth)}  ${padRightWidth(
        entry.name,
        nameWidth,
      )}  ${truncateToWidth(entry.focus, focusWidth)}`,
    )
  }
  return lines.join('\n')
}
