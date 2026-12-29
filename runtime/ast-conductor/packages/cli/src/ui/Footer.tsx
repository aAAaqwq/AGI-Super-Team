import type { ReactElement } from 'react'
import { Text } from 'ink'
import { shortWorkspacePath } from '../render/chat.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { mascotColor, mascotFace, type MascotState } from './Mascot.js'
import { UI_COLORS } from './theme.js'

/**
 * Footer under the input box: state face + mode/role plus contextual hints on
 * the left and model · workspace right-aligned on wide terminals. Hints match
 * the active mode so unavailable shortcuts are never advertised:
 *   idle   full: `(shift+tab 审批) · ? 快捷键 · ctrl+y 复制`
 *   idle   medium (60..99): `(shift+tab 审批) · ? 快捷键`
 *   idle   compact (<60): `shift+tab · ?` when it fits, else `?`
 *   busy: `· esc 取消`
 *   approval: no shortcuts
 *   slash menu / history search: one-row contextual key hint
 *
 * A transient `notice` (copy toast, Esc clear arm, Ctrl+C exit arm) replaces
 * the regular left spans while keeping the footer at one row.
 */

export const FOOTER_FULL_MIN_COLUMNS = 100
export const FOOTER_RIGHT_MIN_COLUMNS = 81
export const FOOTER_MIN_GAP = 2
export const FOOTER_RIGHT_MIN_WIDTH = 8

export type FooterContextKind = 'idle' | 'busy' | 'approval' | 'slash-menu' | 'history-search'

export const FOOTER_BUSY_CANCEL_HINT = 'esc 取消'
export const FOOTER_BUSY_QUEUE_HINT = 'enter 排队'
export const FOOTER_SLASH_MENU_HINT = '↑↓ 选择 · Tab 补全 · Enter 执行 · esc 关闭'
export const FOOTER_HISTORY_SEARCH_HINT = 'enter 接受 · esc 取消 · ctrl+r 下一个'

export type FooterNoticeTone = 'info' | 'warn' | 'success' | 'error'

export interface FooterNotice {
  readonly text: string
  readonly tone?: FooterNoticeTone | undefined
}

export interface FooterInput {
  readonly state: MascotState
  readonly mode: 'mock' | 'live'
  readonly agent: string
  readonly model: string
  /** Approval/permission mode label shown next to the active role. */
  readonly permissionMode?: string | undefined
  readonly workspace: string
  readonly home?: string | undefined
  readonly columns: number
  /** Contextual mode driving which hints are available; defaults to idle. */
  readonly context?: FooterContextKind | undefined
  /** Transient confirmation/arm hint shown instead of the regular left spans. */
  readonly notice?: FooterNotice | undefined
}

const NOTICE_COLORS: Record<FooterNoticeTone, string> = {
  info: UI_COLORS.secondary,
  warn: UI_COLORS.warn,
  success: UI_COLORS.success,
  error: UI_COLORS.error,
}

export interface FooterSegment {
  readonly text: string
  readonly color: string
  readonly bold?: boolean
}

export type FooterKind = 'full' | 'medium' | 'compact'

export interface FooterLayout {
  readonly kind: FooterKind
  readonly left: readonly FooterSegment[]
  readonly right?: readonly FooterSegment[]
  readonly gap: number
}

function segmentsWidth(segments: readonly FooterSegment[]): number {
  return segments.reduce((total, segment) => total + displayWidth(segment.text), 0)
}

export function footerPlain(segments: readonly FooterSegment[]): string {
  return segments.map((segment) => segment.text).join('')
}

function truncateRight(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  let kept = ''
  let width = 0
  for (const segment of segmentGraphemes(text)) {
    if (width + segment.width > budget) break
    kept += segment.text
    width += segment.width
  }
  return `${kept}…`
}

/** Trims segments from the right while respecting display cells and keeps colors. */
function truncateSegments(segments: readonly FooterSegment[], maxWidth: number): FooterSegment[] {
  if (maxWidth <= 0) return []
  const total = segmentsWidth(segments)
  if (total <= maxWidth) return [...segments]
  const result: FooterSegment[] = []
  let used = 0
  for (const segment of segments) {
    if (used >= maxWidth) break
    const remaining = maxWidth - used
    const width = displayWidth(segment.text)
    if (width <= remaining) {
      result.push(segment)
      used += width
      continue
    }
    // Keep room for the ellipsis in the final segment.
    const clipped = truncateRight(segment.text, remaining)
    if (clipped.length > 0) result.push({ ...segment, text: clipped })
    break
  }
  return result
}

function baseSegments(input: FooterInput): FooterSegment[] {
  const base: FooterSegment[] = [
    { text: mascotFace(input.state), color: mascotColor(input.state) },
    { text: ` ${input.mode}`, color: UI_COLORS.brand, bold: true },
    { text: ' · ', color: UI_COLORS.secondary },
    { text: input.agent, color: UI_COLORS.brand },
  ]
  if (input.permissionMode !== undefined && input.permissionMode.length > 0) {
    base.push(
      { text: ' · ', color: UI_COLORS.secondary },
      { text: `审批:${input.permissionMode}`, color: UI_COLORS.secondary },
    )
  }
  return base
}

function idleLeftSegments(input: FooterInput, kind: FooterKind): FooterSegment[] {
  const base = baseSegments(input)
  if (kind === 'compact') {
    const withShiftTab: FooterSegment[] = [
      ...base,
      { text: ' · shift+tab', color: UI_COLORS.secondary },
      { text: ' · ?', color: UI_COLORS.secondary },
    ]
    if (segmentsWidth(withShiftTab) <= input.columns) return withShiftTab
    return [...base, { text: ' · ?', color: UI_COLORS.secondary }]
  }
  const medium: FooterSegment[] = [
    ...base,
    { text: ' (shift+tab 审批)', color: UI_COLORS.secondary },
    { text: ' · ? 快捷键', color: UI_COLORS.secondary },
  ]
  if (kind !== 'full') return medium
  return [...medium, { text: ' · ctrl+y 复制', color: UI_COLORS.secondary }]
}

function busyLeftSegments(input: FooterInput): FooterSegment[] {
  return [
    ...baseSegments(input),
    { text: ' · ', color: UI_COLORS.secondary },
    { text: 'enter', color: UI_COLORS.brand, bold: true },
    { text: ' 排队', color: UI_COLORS.secondary },
    { text: ' · ', color: UI_COLORS.secondary },
    { text: 'esc', color: UI_COLORS.brand, bold: true },
    { text: ' 取消', color: UI_COLORS.secondary },
  ]
}

function hintLeftSegments(input: FooterInput, hint: string): FooterSegment[] {
  return [
    { text: mascotFace(input.state), color: mascotColor(input.state) },
    { text: ' ', color: UI_COLORS.secondary },
    { text: hint, color: UI_COLORS.text },
  ]
}

/** `model · ws`, folding the duplicate `mock · mock` into just the workspace. */
export function footerRightText(input: Pick<FooterInput, 'mode' | 'model' | 'workspace' | 'home'>): string {
  const workspace = shortWorkspacePath(input.workspace, input.home)
  if (input.model.length === 0 || input.model === input.mode) return workspace
  return `${input.model} · ${workspace}`
}

function attachRight(
  input: FooterInput,
  kind: FooterKind,
  columns: number,
  left: readonly FooterSegment[],
): { readonly right?: readonly FooterSegment[]; readonly gap: number } {
  if (kind === 'compact' || columns < FOOTER_RIGHT_MIN_COLUMNS) return { gap: 0 }
  const rightText = footerRightText(input)
  const available = columns - segmentsWidth(left) - FOOTER_MIN_GAP
  if (available < FOOTER_RIGHT_MIN_WIDTH) return { gap: 0 }
  const clipped = truncateRight(rightText, available)
  if (clipped.length === 0) return { gap: 0 }
  const right: FooterSegment[] = [{ text: clipped, color: UI_COLORS.secondary }]
  return { right, gap: Math.max(0, columns - segmentsWidth(left) - segmentsWidth(right)) }
}

export function buildFooterLayout(input: FooterInput): FooterLayout {
  const columns = Math.max(1, Math.floor(Number.isFinite(input.columns) && input.columns > 0 ? input.columns : 1))
  const kind: FooterKind = columns >= FOOTER_FULL_MIN_COLUMNS ? 'full' : columns < 60 ? 'compact' : 'medium'
  if (input.notice !== undefined) {
    const notice = input.notice
    const segments: FooterSegment[] = [
      { text: mascotFace(input.state), color: mascotColor(input.state) },
      { text: ' ', color: UI_COLORS.secondary },
      { text: notice.text, color: NOTICE_COLORS[notice.tone ?? 'warn'] },
    ]
    const left = segmentsWidth(segments) > columns ? truncateSegments(segments, columns) : segments
    return { kind, left, gap: 0 }
  }
  const context = input.context ?? 'idle'
  if (context === 'slash-menu' || context === 'history-search') {
    const hint = context === 'slash-menu' ? FOOTER_SLASH_MENU_HINT : FOOTER_HISTORY_SEARCH_HINT
    const segments = hintLeftSegments(input, hint)
    const left = segmentsWidth(segments) > columns ? truncateSegments(segments, columns) : segments
    return { kind, left, gap: 0 }
  }
  let left: FooterSegment[]
  if (context === 'busy') left = busyLeftSegments(input)
  else if (context === 'approval') left = baseSegments(input)
  else left = idleLeftSegments(input, kind)
  if (segmentsWidth(left) > columns) left = truncateSegments(left, columns)
  const { right, gap } = attachRight(input, kind, columns, left)
  return { kind, left, ...(right !== undefined ? { right } : {}), gap }
}

/** Plain text of the rendered footer row; useful for layout tests. */
export function footerPlainText(input: FooterInput): string {
  const layout = buildFooterLayout(input)
  const left = footerPlain(layout.left)
  if (layout.right === undefined) return left
  return `${left}${' '.repeat(layout.gap)}${footerPlain(layout.right)}`
}

export function Footer(input: FooterInput): ReactElement {
  const layout = buildFooterLayout(input)
  return (
    <Text>
      {layout.left.map((segment, index) => (
        <Text
          key={`l${index}`}
          color={segment.color}
          {...(segment.bold === true ? { bold: true } : {})}
        >
          {segment.text}
        </Text>
      ))}
      {layout.right !== undefined ? (
        <>
          <Text>{' '.repeat(layout.gap)}</Text>
          {layout.right.map((segment, index) => (
            <Text
              key={`r${index}`}
              color={segment.color}
              {...(segment.bold === true ? { bold: true } : {})}
            >
              {segment.text}
            </Text>
          ))}
        </>
      ) : null}
    </Text>
  )
}
