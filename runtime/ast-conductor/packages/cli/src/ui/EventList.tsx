import { useMemo, type ReactElement, type ReactNode } from 'react'
import { Box, Static, Text } from 'ink'
import type { ApprovalRecord } from '@ast/conductor/approval'
import {
  formatReceiptSummary,
  formatRoutingLines,
  isChildProcessItem,
  itemDetailLines,
  routingBannerSummary,
  type ChatItem,
} from '../render/chat.js'
import { renderMarkdown } from '../render/markdown.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { RoutingBanner } from './RoutingBanner.js'
import { Markdown } from './Markdown.js'
import { Mascot, shouldShowMascot } from './Mascot.js'
import { PROCESS_COLORS, SYSTEM_COLORS, UI_COLORS } from './theme.js'

export const COLLAPSE_HINT = ' (ctrl+o 展开)'
export const EXPAND_HINT = ' (ctrl+o 收起)'

/** Assistant Markdown body aligns under the role name (two spaces). */
export const ASSISTANT_BODY_INDENT = 2

/** Short collapse hint used when the full `(ctrl+o 展开)` does not fit. */
export const SHORT_DETAIL_HINT = ' (ctrl+o)'

/**
 * Wraps a user message into rows that fit `width` columns without collapsing
 * intentional spaces or newlines. Continuation rows are prefixed with two
 * spaces by ItemRow so they align under the first line's body.
 */
export function wrapUserText(text: string, maxWidth: number): string[] {
  const budget = Math.max(1, Math.floor(maxWidth))
  const lines: string[] = []
  for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (paragraph.length === 0) {
      lines.push('')
      continue
    }
    let current = ''
    let used = 0
    for (const segment of segmentGraphemes(paragraph)) {
      if (used > 0 && used + segment.width > budget) {
        lines.push(current)
        current = ''
        used = 0
      }
      current += segment.text
      used += segment.width
    }
    if (current.length > 0) lines.push(current)
  }
  return lines.length > 0 ? lines : ['']
}

/** Number of rendered rows Ink will produce for text wrapped at `width`. */
export function hardWrapLineCount(text: string, width: number): number {
  const budget = Math.max(1, Math.floor(width))
  let count = 0
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (displayWidth(line) <= budget) {
      count += 1
      continue
    }
    let rows = 1
    let used = 0
    for (const segment of segmentGraphemes(line)) {
      if (used > 0 && used + segment.width > budget) {
        rows += 1
        used = 0
      }
      used += segment.width
    }
    count += rows
  }
  return Math.max(1, count)
}

/**
 * Truncates for display but backs off a partial ASCII token before appending
 * `…`, so role lists and ids are dropped whole instead of becoming `ce…`.
 */
export function truncateDisplayTokenAware(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  const segments = segmentGraphemes(text)
  let kept = ''
  let used = 0
  let index = 0
  for (; index < segments.length; index += 1) {
    const segment = segments[index]!
    if (used + segment.width > budget) break
    kept += segment.text
    used += segment.width
  }
  if (index >= segments.length) return kept
  const next = segments[index]!
  const lastChar = kept.at(-1) ?? ''
  if (/[A-Za-z0-9_-]/.test(lastChar) && /[A-Za-z0-9_-]/.test(next.text)) {
    kept = kept.replace(/[A-Za-z0-9_-]+$/u, '')
  }
  kept = kept
    .replace(/\s+$/u, '')
    .replace(/[·、,，;；:：/\\（(「『【\[-]+$/u, '')
    .replace(/\s+$/u, '')
  if (kept.length === 0) {
    kept = ''
    used = 0
    for (const segment of segments) {
      if (used + segment.width > budget) break
      kept += segment.text
      used += segment.width
    }
  }
  return `${kept}…`
}

/**
 * Candidate summaries for a receipt row, ordered from fullest to smallest.
 * Whole fields are dropped (`/receipt`, then status, then the role list) so a
 * narrow terminal never splits a role token or a short receipt id.
 */
export function receiptSummaryVariants(summary: string): string[] {
  const fields = summary.split(' · ')
  if (fields.length <= 1) return [summary]
  const base = fields[0] as string
  const command = fields.at(-1) === '/receipt' ? (fields.at(-1) as string) : undefined
  const middle = command === undefined ? fields.slice(1) : fields.slice(1, -1)
  const variants: string[] = [summary]
  if (command !== undefined) variants.push([base, ...middle].join(' · '))
  if (middle.length > 1) variants.push([base, middle[0] as string].join(' · '))
  variants.push(base)
  return [...new Set(variants)]
}

function processBlockHasDetail(items: readonly ChatItem[], start: number): boolean {
  const first = items[start]
  if (first === undefined || first.kind !== 'process') return false
  for (let index = start; index < items.length; index += 1) {
    const current = items[index]
    if (
      current === undefined ||
      current.kind !== 'process' ||
      current.runId !== first.runId
    ) {
      break
    }
    if ((current.detail ?? []).length > 0) return true
  }
  return false
}

/**
 * Only the first row of an expandable process block (or the block's receipt
 * end) advertises `(ctrl+o 展开)`; child rows never repeat it.
 */
export function shouldShowDetailHint(items: readonly ChatItem[], index: number): boolean {
  const item = items[index]
  if (item === undefined) return false
  if (item.kind === 'receipt') return (item.detail ?? []).length > 0
  if (item.kind === 'artifact') {
    const previous = items[index - 1]
    const attached =
      previous !== undefined &&
      (previous.kind === 'process' || previous.kind === 'artifact' || previous.kind === 'receipt') &&
      previous.runId === item.runId
    return !attached && (item.detail ?? []).length > 0
  }
  if (item.kind !== 'process') return false
  if (!isChildProcessItem(item)) return (item.detail ?? []).length > 0 || processBlockHasDetail(items, index)
  const previous = items[index - 1]
  const startsBlock = !(
    previous !== undefined &&
    previous.kind === 'process' &&
    previous.runId === item.runId
  )
  if (!startsBlock) return false
  return processBlockHasDetail(items, index)
}

/** Non-compact height of one committed item, matching ItemRow's layout exactly. */
export function completedItemHeight(item: ChatItem, width: number, spaced: boolean, expanded: boolean): number {
  const safeWidth = Math.max(1, Math.floor(width))
  switch (item.kind) {
    case 'welcome':
      return (shouldShowMascot(safeWidth) ? 4 : 1) + (spaced ? 1 : 0)
    case 'user':
      return wrapUserText(item.text, Math.max(1, safeWidth - 2)).length + (spaced ? 1 : 0)
    case 'assistant':
      // marginTop + role header + rendered Markdown rows
      return (
        2 +
        renderMarkdown(item.text, { width: Math.max(1, safeWidth - ASSISTANT_BODY_INDENT) }).length
      )
    case 'routing': {
      const lines = formatRoutingLines(item.decision)
      const summaryLines = hardWrapLineCount(routingBannerSummary(item.decision), safeWidth)
      const extra = lines
        .slice(4)
        .reduce((total, line) => total + hardWrapLineCount(line, safeWidth), 0)
      return 1 + summaryLines + extra + (spaced ? 1 : 0)
    }
    case 'plan':
      return (
        item.lines.reduce((total, line) => total + hardWrapLineCount(line, safeWidth), 0) +
        (spaced ? 1 : 0)
      )
    case 'process':
    case 'artifact':
    case 'receipt':
      return 1 + (expanded ? (item.detail ?? []).length : 0) + (spaced ? 1 : 0)
    case 'error':
      return (
        hardWrapLineCount(`✗ ${item.message} [${item.code}]`, safeWidth) + (spaced ? 1 : 0)
      )
    case 'system': {
      const text =
        item.tone === 'info'
          ? item.text
          : item.tone === 'error' && !item.text.trimStart().startsWith('✗')
            ? `✗ ${item.text}`
            : item.text
      const height =
        item.tone === 'info'
          ? text
              .split('\n')
              .reduce((total, line) => total + hardWrapLineCount(line, safeWidth), 0)
          : hardWrapLineCount(text, safeWidth)
      return height + (spaced ? 1 : 0)
    }
    case 'approval':
      return hardWrapLineCount(approvalRecordSummary(item.record), safeWidth) + (spaced ? 1 : 0)
  }
}

/** Total Static rows contributed by committed items; used to bottom-anchor the composer. */
export function completedTranscriptRows(
  items: readonly ChatItem[],
  busy: boolean,
  activeRunId: string | undefined,
  width: number,
  expanded: boolean,
): number {
  const { completed } = splitTranscript(items, busy, activeRunId)
  let total = 0
  for (let index = 0; index < completed.length; index += 1) {
    const item = items[index]
    if (item === undefined) break
    total += completedItemHeight(item, width, itemSpacingBefore(items, index), expanded)
  }
  return total
}

/**
 * A transcript item is "unstable" while later events can still mutate it in
 * place: streaming assistant text, an in-flight tool line, or a receipt that
 * App finalizes after the run ends. Anything before the first unstable item is
 * committed to Ink <Static> so typing and spinners never redraw history.
 */
export interface UnstableItemContext {
  /** Current run id: only that run's receipt can still be finalized. */
  readonly activeRunId?: string | undefined
  readonly isLast?: boolean
}

export function isUnstableChatItem(item: ChatItem, busy: boolean, context: UnstableItemContext = {}): boolean {
  if (item.kind === 'assistant') return item.streaming
  if (item.kind === 'process') return item.toolPhase === 'start'
  if (item.kind === 'receipt') {
    if (!busy) return false
    if (context.activeRunId !== undefined) return item.runId === context.activeRunId
    return context.isLast === true
  }
  return false
}

export interface SplitTranscript {
  readonly completed: readonly ChatItem[]
  readonly active: readonly ChatItem[]
}

export function splitTranscript(
  items: readonly ChatItem[],
  busy: boolean,
  activeRunId?: string | undefined,
): SplitTranscript {
  if (!busy) return { completed: items, active: [] }
  const draft = items.findIndex((item, index) =>
    isUnstableChatItem(item, busy, { activeRunId, isLast: index === items.length - 1 }),
  )
  if (draft === -1) return { completed: items, active: [] }
  return { completed: items.slice(0, draft), active: items.slice(draft) }
}

/**
 * Clears in-place update markers when a run ends (success, failure or cancel).
 * Otherwise a failed run could leave a streaming/tool-start item behind, which
 * would pin every later transcript item in the active region on the next run.
 */
export function settleUnfinishedItems(items: ChatItem[]): ChatItem[] {
  let changed = false
  const next = items.map((item) => {
    if (item.kind === 'assistant' && item.streaming) {
      changed = true
      return { ...item, streaming: false }
    }
    if (item.kind === 'process' && item.toolPhase === 'start') {
      changed = true
      const { toolPhase: _toolPhase, ...rest } = item
      const cleaned = item.text.replace(/\s*·?\s*进行中$/, '').replace(/\s*…$/, '')
      const text = cleaned.startsWith('  ⎿ ▸ ')
        ? `  ⎿ ✗ ${cleaned.slice('  ⎿ ▸ '.length)}（未完成）`
        : `${cleaned}（未完成）`
      return {
        ...rest,
        tone: 'error' as const,
        text,
      }
    }
    return item
  })
  return changed ? next : items
}

export type SystemInfoLineKind = 'command' | 'hint' | 'normal'

const SYSTEM_COMMAND_LINE_RE = /^ {2}\//
const SYSTEM_HINT_LINE_RE = /^\s*提示：/

/**
 * Light hierarchy for multi-line system output such as `/help`: command rows
 * are indented two spaces and start with `/`, hint rows start with `提示：`.
 * Other command output (`/agent` index rows, `/team` fields) matches neither
 * and keeps the terminal's normal foreground.
 */
export function systemInfoLineKind(line: string): SystemInfoLineKind {
  if (SYSTEM_COMMAND_LINE_RE.test(line)) return 'command'
  if (SYSTEM_HINT_LINE_RE.test(line)) return 'hint'
  return 'normal'
}

export interface SystemInfoLineStyle {
  readonly color?: string
  readonly bold?: boolean
}

export function systemInfoLineStyle(line: string): SystemInfoLineStyle {
  const kind = systemInfoLineKind(line)
  if (kind === 'command') return { color: UI_COLORS.accent, bold: true }
  if (kind === 'hint') return { color: UI_COLORS.secondary }
  return {}
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ')
}

/** Operator-facing approval record: no gate/tool internals or fail-closed jargon. */
export function approvalRecordSummary(record: ApprovalRecord): string {
  const verdict = record.outcome === 'granted' ? '已批准' : record.outcome === 'rejected' ? '已拒绝' : '已取消'
  const note = record.note?.replace(/（fail-closed）/g, '').trim()
  const suffix = note !== undefined && note.length > 0 ? ` · ${note}` : ''
  return `审批结果：${record.action} → ${verdict}${suffix}`
}

function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  const budget = Math.max(0, maxWidth - 1)
  let kept = ''
  let width = 0
  for (const segment of segmentGraphemes(text)) {
    if (width + segment.width > budget) break
    kept += segment.text
    width += segment.width
  }
  return `${kept}…`
}

function isChildLike(item: ChatItem): boolean {
  if (item.kind === 'process') return isChildProcessItem(item)
  return item.kind === 'artifact' || item.kind === 'receipt'
}

/**
 * Spacing between transcript blocks. Child rows (`  ⎿ ` tool/task/receipt/
 * artifact) stay attached to their parent block; user/assistant/system/error
 * blocks and top-level `⏺ ` rows get exactly one blank row before them.
 */
export function itemSpacingBefore(items: readonly ChatItem[], index: number): boolean {
  if (index <= 0) return false
  const item = items[index]
  const previous = items[index - 1]
  if (item === undefined || previous === undefined) return false
  switch (item.kind) {
    case 'welcome':
      return false
    case 'artifact':
    case 'receipt':
      return false
    case 'process': {
      if (isChildProcessItem(item)) return false
      // Top-level process rows separate from non-process blocks and from a
      // preceding child trail, but group with another top-level row.
      return !(previous.kind === 'process' && !isChildProcessItem(previous))
    }
    default:
      return true
  }
}

function detailRowCount(item: ChatItem, expanded: boolean): number {
  return expanded ? itemDetailLines(item).length : 0
}

function activeItemBaseHeight(item: ChatItem, width: number, spaced: boolean, expanded: boolean): number {
  switch (item.kind) {
    case 'assistant':
      // marginTop + role header + rendered markdown rows (indented two spaces)
      return 2 + renderMarkdown(item.text, { width: Math.max(1, width - ASSISTANT_BODY_INDENT) }).length
    case 'plan':
      return item.lines.length + (spaced ? 1 : 0)
    case 'process':
    case 'artifact':
    case 'receipt':
      return 1 + detailRowCount(item, expanded) + (spaced ? 1 : 0)
    case 'welcome':
      return (shouldShowMascot(width) ? 4 : 1) + (spaced ? 1 : 0)
    default:
      return 1 + (spaced ? 1 : 0)
  }
}

export interface ActiveWindowPlan {
  readonly items: readonly ChatItem[]
  /** Cap passed to Markdown for each assistant item whose tail window was trimmed. */
  readonly maxLines: ReadonlyMap<string, number>
  readonly hiddenItems: number
  readonly hiddenRows: number
  readonly notice: string | undefined
}

/**
 * Fits the active region into `rows`. Assistant answers keep their tail (via
 * Markdown `maxLines`); if even one-line child rows overflow, the oldest active
 * items are elided behind a single notice row. All other active rows are
 * compacted to exactly one line (plus folded detail rows when expanded) by
 * ItemRow so this height model is exact.
 */
export function planActiveWindow(
  items: readonly ChatItem[],
  width: number,
  rows: number,
  leadingSpaced = false,
  expanded = false,
): ActiveWindowPlan {
  const safeRows = Math.max(1, Math.floor(rows))
  const spacedAt = (index: number): boolean =>
    index === 0 ? leadingSpaced : itemSpacingBefore(items, index)
  const bases = items.map((item, index) =>
    activeItemBaseHeight(item, width, spacedAt(index), expanded),
  )
  const total = bases.reduce((sum, height) => sum + height, 0)
  if (total <= safeRows) {
    return { items, maxLines: new Map(), hiddenItems: 0, hiddenRows: 0, notice: undefined }
  }

  const mins = items.map((item, index) =>
    item.kind === 'assistant' ? 3 : (bases[index] as number),
  )
  const minTotal = mins.reduce((sum, height) => sum + height, 0)
  let start = 0
  let target = safeRows
  if (minTotal > safeRows) {
    target = Math.max(0, safeRows - 1)
    let tail = 0
    start = items.length
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const cost = mins[index] as number
      if (tail + cost > target) break
      tail += cost
      start = index
    }
  }

  const kept = items.slice(start)
  const keptBases = bases.slice(start)
  const keptMins = mins.slice(start)
  let extra = target - keptMins.reduce((sum, height) => sum + height, 0)
  const maxLines = new Map<string, number>()
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const item = kept[index]
    if (item === undefined || item.kind !== 'assistant') continue
    const base = keptBases[index] as number
    const min = keptMins[index] as number
    const room = base - min
    const give = Math.max(0, Math.min(room, extra))
    extra -= give
    const totalLines = base - 2
    const allowed = min - 2 + give
    if (allowed < totalLines) maxLines.set(item.id, allowed)
  }

  const hiddenItems = start
  const hiddenRows = bases.slice(0, start).reduce((sum, height) => sum + height, 0)
  return {
    items: kept,
    maxLines,
    hiddenItems,
    hiddenRows,
    notice: hiddenItems > 0 ? `… 上方还有 ${hiddenItems} 项（${hiddenRows} 行）` : undefined,
  }
}

function Row({ spaced, children }: { readonly spaced: boolean; readonly children: ReactNode }): ReactElement {
  return (
    <Box flexDirection="column" marginTop={spaced ? 1 : 0}>
      {children}
    </Box>
  )
}

interface HintedTextOptions {
  readonly text: string
  readonly color: string | undefined
  readonly bold?: boolean
  readonly width: number
  readonly detail: readonly string[]
  readonly expanded: boolean
  /** False for child rows that share their block's single expand hint. */
  readonly showHint?: boolean
  /** Whole-field fallbacks ordered fullest-to-smallest (receipt rows). */
  readonly variants?: readonly string[] | undefined
}

/**
 * One process/artifact/receipt row with the folded-detail hint kept visible.
 * Whole fields are dropped before a token is split, and the hint shortens to
 * `(ctrl+o)` on narrow terminals so role names stay intact.
 */
function HintedRow({
  text,
  color,
  bold = false,
  width,
  detail,
  expanded,
  compact,
  detailIndent = 4,
  showHint = detail.length > 0,
  variants,
}: HintedTextOptions & { readonly compact: boolean; readonly detailIndent?: number }): ReactElement {
  const fullHint = showHint ? (expanded ? EXPAND_HINT : COLLAPSE_HINT) : ''
  const shortHint = fullHint.length > 0 ? SHORT_DETAIL_HINT : ''
  const candidates = variants !== undefined && variants.length > 0
    ? variants.map((value) => (compact ? oneLine(value) : value))
    : [compact ? oneLine(text) : text]
  let shown = ''
  let hint = ''
  let placed = false
  for (const candidate of candidates) {
    for (const candidateHint of [fullHint, shortHint]) {
      if (candidateHint.length === 0) continue
      if (candidateHint === shortHint && shortHint === fullHint) continue
      if (width - displayWidth(candidateHint) < 8) continue
      if (displayWidth(candidate) + displayWidth(candidateHint) <= width) {
        shown = candidate
        hint = candidateHint
        placed = true
        break
      }
    }
    if (placed) break
  }
  if (!placed) {
    // Prefer a complete field list over the hint when space is tight.
    for (const candidate of candidates) {
      if (displayWidth(candidate) <= width) {
        shown = candidate
        hint = ''
        placed = true
        break
      }
    }
  }
  if (!placed) {
    shown = truncateDisplayTokenAware(candidates[candidates.length - 1] ?? text, width)
    hint = ''
  }
  const indent = ' '.repeat(Math.max(0, detailIndent))
  const detailNodes = expanded && detail.length > 0
    ? detail.map((line, index) => (
        <Text key={`d${index}`} color={UI_COLORS.secondary}>
          {truncateDisplay(`${indent}${oneLine(line)}`, width)}
        </Text>
      ))
    : null
  return (
    <>
      <Text {...(color !== undefined ? { color } : {})} bold={bold}>
        {shown}
        {hint.length > 0 ? <Text color={UI_COLORS.secondary}>{hint}</Text> : null}
      </Text>
      {detailNodes}
    </>
  )
}

function ItemRow({
  item,
  width,
  showCursor = false,
  compact = false,
  maxLines,
  spaced = false,
  expanded = false,
  showHint = true,
}: {
  readonly item: ChatItem
  readonly width: number
  readonly showCursor?: boolean
  readonly compact?: boolean
  readonly maxLines?: number | undefined
  readonly spaced?: boolean
  readonly expanded?: boolean
  readonly showHint?: boolean
}): ReactElement | null {
  switch (item.kind) {
    case 'welcome':
      return (
        <Row spaced={spaced}>
          <Mascot
            state={item.state}
            mode={item.mode}
            model={item.model}
            agent={item.agent}
            workspace={item.workspace}
            sessionId={item.sessionId}
            columns={width}
            {...(item.home !== undefined ? { home: item.home } : {})}
          />
        </Row>
      )
    case 'user': {
      const marker = '› '
      const markerColor = item.queued === true ? UI_COLORS.secondary : UI_COLORS.brand
      const textColor = item.queued === true ? UI_COLORS.secondary : UI_COLORS.text
      if (compact) {
        const shown = truncateDisplay(oneLine(item.text), Math.max(1, width - displayWidth(marker)))
        return (
          <Row spaced={spaced}>
            <Text>
              <Text color={markerColor}>{marker}</Text>
              <Text color={textColor} dimColor={item.queued === true}>{shown}</Text>
            </Text>
          </Row>
        )
      }
      const lines = wrapUserText(item.text, Math.max(1, width - displayWidth(marker)))
      const continuation = ' '.repeat(displayWidth(marker))
      return (
        <Row spaced={spaced}>
          <Box flexDirection="column">
            {lines.map((line, index) => (
              <Text key={`${item.id}:${index}`}>
                <Text color={markerColor}>{index === 0 ? marker : continuation}</Text>
                <Text color={textColor} dimColor={item.queued === true}>{line}</Text>
              </Text>
            ))}
          </Box>
        </Row>
      )
    }
    case 'assistant':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text color={UI_COLORS.accent}>⏺</Text>
            <Text bold color={UI_COLORS.text}>
              {` ${truncateDisplay(item.role, Math.max(1, width - 2))}`}
            </Text>
          </Text>
          <Markdown
            source={item.text}
            width={width}
            indent={ASSISTANT_BODY_INDENT}
            showCursor={showCursor}
            {...(maxLines !== undefined ? { maxLines } : {})}
          />
        </Box>
      )
    case 'routing':
      return (
        <Row spaced={spaced}>
          {compact ? (
            <Text color={UI_COLORS.accent}>{truncateDisplay(routingBannerSummary(item.decision), width)}</Text>
          ) : (
            <RoutingBanner decision={item.decision} />
          )}
        </Row>
      )
    case 'plan':
      return (
        <Row spaced={spaced}>
          <Box flexDirection="column">
            {item.lines.map((line, index) => (
              <Text
                key={`${item.id}:${index}`}
                color={index === 0 ? UI_COLORS.accent : UI_COLORS.secondary}
                bold={index === 0}
              >
                {compact ? truncateDisplay(line, width) : line}
              </Text>
            ))}
          </Box>
        </Row>
      )
    case 'process': {
      const detail = item.detail ?? []
      return (
        <Row spaced={spaced}>
          <HintedRow
            text={item.text}
            color={PROCESS_COLORS[item.tone]}
            bold={item.tone === 'accent'}
            width={width}
            detail={detail}
            expanded={expanded}
            compact={compact}
            showHint={showHint}
            detailIndent={isChildProcessItem(item) ? 4 : 2}
          />
        </Row>
      )
    }
    case 'artifact': {
      const detail = item.detail ?? []
      return (
        <Row spaced={spaced}>
          <HintedRow
            text={item.text}
            color={UI_COLORS.success}
            width={width}
            detail={detail}
            expanded={expanded}
            compact={compact}
            showHint={showHint}
          />
        </Row>
      )
    }
    case 'receipt': {
      const summary = formatReceiptSummary(item.receipt)
      const variants = receiptSummaryVariants(summary).map((variant) => `  ⎿ ${variant}`)
      const detail = item.detail ?? []
      return (
        <Row spaced={spaced}>
          <HintedRow
            text={`  ⎿ ${summary}`}
            variants={variants}
            color={UI_COLORS.secondary}
            width={width}
            detail={detail}
            expanded={expanded}
            compact={compact}
            showHint={showHint}
          />
        </Row>
      )
    }
    case 'error': {
      const text = `✗ ${item.message} [${item.code}]`
      return (
        <Row spaced={spaced}>
          <Text color={UI_COLORS.error} bold>
            {compact ? truncateDisplay(oneLine(text), width) : text}
          </Text>
        </Row>
      )
    }
    case 'system': {
      const color = SYSTEM_COLORS[item.tone]
      if (!compact && item.tone === 'info') {
        const children: ReactNode[] = []
        item.text.split('\n').forEach((line, index) => {
          if (index > 0) children.push('\n')
          const style = systemInfoLineStyle(line)
          children.push(
            <Text
              key={index}
              {...(style.color !== undefined ? { color: style.color } : {})}
              {...(style.bold === true ? { bold: true } : {})}
            >
              {line}
            </Text>,
          )
        })
        return (
          <Row spaced={spaced}>
            <Text>{children}</Text>
          </Row>
        )
      }
      const rawText =
        item.tone === 'error' && !item.text.trimStart().startsWith('✗') ? `✗ ${item.text}` : item.text
      const text = compact ? truncateDisplay(oneLine(rawText), width) : rawText
      return (
        <Row spaced={spaced}>
          <Text {...(color !== undefined ? { color } : {})} bold={item.tone === 'error'}>
            {text}
          </Text>
        </Row>
      )
    }
    case 'approval': {
      const color =
        item.record.outcome === 'granted'
          ? UI_COLORS.success
          : item.record.outcome === 'rejected'
            ? UI_COLORS.error
            : UI_COLORS.warn
      const text = approvalRecordSummary(item.record)
      return (
        <Row spaced={spaced}>
          <Text color={color}>{compact ? truncateDisplay(text, width) : text}</Text>
        </Row>
      )
    }
  }
}

export interface EventListProps {
  readonly items: readonly ChatItem[]
  readonly busy?: boolean
  readonly activeRunId?: string | undefined
  readonly width?: number
  /**
   * Rows available to the active region (terminal viewport minus status line,
   * composer rules/input/footer and safety margin). Undefined keeps the old
   * unbounded behavior.
   */
  readonly rows?: number | undefined
  /** Reveals folded detail rows (M2 Ctrl+O wiring); default collapsed. */
  readonly expanded?: boolean
  /** Test hook: invoked each time an item is actually rendered (Static once). */
  readonly onRenderItem?: (item: ChatItem) => void
}

/**
 * Completed transcript items are rendered once through Ink <Static>; only the
 * active tail (streaming answer, running tool, receipt being finalized)
 * re-renders. Callers must remount via `key` when clearing/switching sessions
 * because Ink's Static index persists across renders.
 */
export function EventList({
  items,
  busy = false,
  activeRunId,
  width = 80,
  rows,
  expanded = false,
  onRenderItem,
}: EventListProps): ReactElement {
  const { completed, active } = splitTranscript(items, busy, activeRunId)
  const activeOffset = completed.length
  const leadingSpaced = activeOffset > 0 && itemSpacingBefore(items, activeOffset)
  const plan = useMemo<ActiveWindowPlan>(() => {
    if (rows === undefined) {
      return { items: active, maxLines: new Map(), hiddenItems: 0, hiddenRows: 0, notice: undefined }
    }
    return planActiveWindow(active, width, rows, leadingSpaced, expanded)
  }, [active, rows, width, leadingSpaced, expanded])
  return (
    <>
      <Static items={[...completed]}>
        {(item) => {
          onRenderItem?.(item)
          const originalIndex = items.indexOf(item)
          return (
            <ItemRow
              key={item.id}
              item={item}
              width={width}
              spaced={itemSpacingBefore(items, originalIndex)}
              expanded={expanded}
              showHint={shouldShowDetailHint(items, originalIndex)}
            />
          )
        }}
      </Static>
      {active.length > 0 ? (
        <Box flexDirection="column">
          {plan.notice !== undefined ? (
            <Text color={UI_COLORS.secondary}>{truncateDisplay(plan.notice, width)}</Text>
          ) : null}
          {plan.items.map((item, index) => (
            <ItemRow
              key={item.id}
              item={item}
              width={width}
              compact
              showCursor={item.kind === 'assistant' && item.streaming}
              maxLines={plan.maxLines.get(item.id)}
              spaced={itemSpacingBefore(items, activeOffset + plan.hiddenItems + index)}
              expanded={expanded}
              showHint={shouldShowDetailHint(items, activeOffset + plan.hiddenItems + index)}
            />
          ))}
        </Box>
      ) : null}
    </>
  )
}
