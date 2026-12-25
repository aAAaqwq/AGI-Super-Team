import type { RuntimeManifest } from '@ast/contracts'
import { wrapDisplayLines } from '../render/chat.js'
import { displayWidth } from '../render/width.js'

/**
 * Role index for `/agent`, `/ceo` and `/ask`. Order and content come from the
 * manifest: the coordinator (ceo) is always first, the remaining roles follow
 * manifest.roles order. CLI code must never hard-code the roster.
 */

/** Column budget for the rendered index, aligned for a 90-column terminal. */
export const ROLE_INDEX_MAX_WIDTH = 90

/** Below this width the table columns get too cramped; stack id/name above focus. */
export const ROLE_INDEX_STACK_BELOW_WIDTH = 72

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

/**
 * Aligned columns with the focus wrapped (never ellipsized) and hanging under
 * the focus column. At 100 columns the full roster fits without wrapping.
 */
function renderRoleTable(entries: readonly RoleIndexEntry[], width: number): string[] {
  const idWidth = Math.max(0, ...entries.map((entry) => displayWidth(entry.id)))
  const nameWidth = Math.max(0, ...entries.map((entry) => displayWidth(entry.name)))
  const indexWidth = Math.max(1, String(entries.length).length)
  const prefixWidth = indexWidth + 1 + idWidth + 2 + nameWidth + 2
  const focusWidth = Math.max(8, width - prefixWidth)
  const hangingIndent = ' '.repeat(prefixWidth)
  const lines: string[] = []
  for (const entry of entries) {
    const prefix = `${String(entry.index).padStart(indexWidth)} ${padRightWidth(
      entry.id,
      idWidth,
    )}  ${padRightWidth(entry.name, nameWidth)}  `
    const focusLines = wrapDisplayLines(entry.focus, focusWidth)
    lines.push(`${prefix}${focusLines[0] ?? ''}`)
    for (const continuation of focusLines.slice(1)) {
      lines.push(`${hangingIndent}${continuation}`)
    }
  }
  return lines
}

/** Narrow-terminal fallback: index/id/name on one row, focus wrapped and indented below. */
function renderRoleStack(entries: readonly RoleIndexEntry[], width: number): string[] {
  const indexWidth = Math.max(1, String(entries.length).length)
  const idIndent = ' '.repeat(2 + indexWidth + 2)
  const headingWidth = Math.max(8, width - displayWidth(idIndent))
  const focusWidth = Math.max(8, width - displayWidth(idIndent))
  const lines: string[] = []
  for (const entry of entries) {
    const indexLabel = String(entry.index).padStart(indexWidth)
    const prefix = `${' '.repeat(2)}${indexLabel}  `
    const heading = `${entry.id}  ${entry.name}`
    if (displayWidth(prefix) + displayWidth(heading) <= width) {
      lines.push(`${prefix}${heading}`)
    } else {
      const headingLines = wrapDisplayLines(heading, headingWidth)
      lines.push(`${prefix}${headingLines[0] ?? ''}`)
      for (const continuation of headingLines.slice(1)) lines.push(`${idIndent}${continuation}`)
    }
    for (const focusLine of wrapDisplayLines(entry.focus, focusWidth)) {
      lines.push(`${idIndent}${focusLine}`)
    }
  }
  return lines
}

export function formatRoleIndex(
  manifest: RuntimeManifest,
  currentAgent: string,
  width = ROLE_INDEX_MAX_WIDTH,
): string {
  const entries = buildRoleIndex(manifest)
  const layoutWidth = Math.max(20, Math.floor(width))
  const rows =
    layoutWidth < ROLE_INDEX_STACK_BELOW_WIDTH
      ? renderRoleStack(entries, layoutWidth)
      : renderRoleTable(entries, layoutWidth)
  // The header is the only current-role marker; rows carry no star that could
  // linger in scrollback and contradict a later /agent switch.
  return [`当前角色：${currentAgent}`, '', ...rows].join('\n')
}
