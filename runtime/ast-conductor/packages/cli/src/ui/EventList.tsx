import { useMemo, type ReactElement, type ReactNode } from 'react'
import { Box, Static, Text } from 'ink'
import type { ApprovalRecord } from '@ast/conductor/approval'
import {
  formatReceiptSummary,
  routingBannerSummary,
  type ChatItem,
} from '../render/chat.js'
import { renderMarkdown } from '../render/markdown.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { RoutingBanner } from './RoutingBanner.js'
import { Markdown } from './Markdown.js'
import { PROCESS_COLORS, SYSTEM_COLORS, UI_COLORS } from './theme.js'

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
      return {
        ...rest,
        tone: 'error' as const,
        text: `${item.text.replace(/\s*·?\s*进行中$/, '').replace(/\s*…$/, '')}（未完成）`,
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
  return `  审批结果：${record.action} → ${verdict}${suffix}`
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

/**
 * Output blocks get a blank row before them; run-internal rows (process,
 * artifact) stay attached to the block above so a delegation trail reads as
 * one group. Assistants carry their own marginTop since they always start a block.
 */
function needsSpacingBefore(item: ChatItem): boolean {
  return item.kind !== 'process' && item.kind !== 'artifact'
}

export function itemSpacingBefore(items: readonly ChatItem[], index: number): boolean {
  if (index <= 0) return false
  const item = items[index]
  return item !== undefined && needsSpacingBefore(item)
}

function activeItemBaseHeight(item: ChatItem, width: number, spaced: boolean): number {
  switch (item.kind) {
    case 'assistant':
      // marginTop + role header + rendered markdown rows
      return 2 + renderMarkdown(item.text, { width }).length
    case 'plan':
      return item.lines.length + (spaced ? 1 : 0)
    case 'process':
    case 'artifact':
      return 1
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
 * Markdown `maxLines`); if even one-line process rows overflow, the oldest
 * active items are elided behind a single notice row. All other active rows
 * are compacted to exactly one line by ItemRow so this height model is exact.
 */
export function planActiveWindow(
  items: readonly ChatItem[],
  width: number,
  rows: number,
  leadingSpaced = false,
): ActiveWindowPlan {
  const safeRows = Math.max(1, Math.floor(rows))
  const spacedAt = (index: number): boolean =>
    index === 0 ? leadingSpaced : itemSpacingBefore(items, index)
  const bases = items.map((item, index) => activeItemBaseHeight(item, width, spacedAt(index)))
  const total = bases.reduce((sum, height) => sum + height, 0)
  if (total <= safeRows) {
    return { items, maxLines: new Map(), hiddenItems: 0, hiddenRows: 0, notice: undefined }
  }

  const mins = items.map((item, index) => (item.kind === 'assistant' ? 3 : (bases[index] as number)))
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

function Row({ spaced, children }: { readonly spaced: boolean; readonly children: ReactElement }): ReactElement {
  return (
    <Box flexDirection="column" marginTop={spaced ? 1 : 0}>
      {children}
    </Box>
  )
}

function ItemRow({
  item,
  width,
  showCursor = false,
  compact = false,
  maxLines,
  spaced = false,
}: {
  readonly item: ChatItem
  readonly width: number
  readonly showCursor?: boolean
  readonly compact?: boolean
  readonly maxLines?: number | undefined
  readonly spaced?: boolean
}): ReactElement | null {
  switch (item.kind) {
    case 'user': {
      const text = compact ? truncateDisplay(`› ${oneLine(item.text)}`, width) : `› ${item.text}`
      return (
        <Row spaced={spaced}>
          <Text color={UI_COLORS.accent}>{text}</Text>
        </Row>
      )
    }
    case 'assistant':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={UI_COLORS.subheading}>
            {truncateDisplay(`● ${item.role}`, width)}
          </Text>
          <Markdown
            source={item.text}
            width={width}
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
    case 'process':
      return (
        <Row spaced={spaced}>
          <Text color={PROCESS_COLORS[item.tone]} bold={item.tone === 'accent'}>
            {truncateDisplay(oneLine(item.text), width)}
          </Text>
        </Row>
      )
    case 'artifact':
      return (
        <Row spaced={spaced}>
          <Text color={UI_COLORS.success}>
            {compact ? truncateDisplay(oneLine(item.text), width) : item.text}
          </Text>
        </Row>
      )
    case 'receipt':
      return (
        <Row spaced={spaced}>
          <Text color={UI_COLORS.secondary}>{truncateDisplay(formatReceiptSummary(item.receipt), width)}</Text>
        </Row>
      )
    case 'error': {
      const text = `错误：${item.message} [${item.code}]`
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
      const text = compact ? truncateDisplay(oneLine(item.text), width) : item.text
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
   * Rows available to the active region (terminal viewport minus mascot,
   * spinner and prompt chrome). Undefined keeps the old unbounded behavior.
   */
  readonly rows?: number | undefined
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
  onRenderItem,
}: EventListProps): ReactElement {
  const { completed, active } = splitTranscript(items, busy, activeRunId)
  const activeOffset = completed.length
  const leadingSpaced = activeOffset > 0 && itemSpacingBefore(items, activeOffset)
  const plan = useMemo<ActiveWindowPlan>(() => {
    if (rows === undefined) {
      return { items: active, maxLines: new Map(), hiddenItems: 0, hiddenRows: 0, notice: undefined }
    }
    return planActiveWindow(active, width, rows, leadingSpaced)
  }, [active, rows, width, leadingSpaced])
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
            />
          ))}
        </Box>
      ) : null}
    </>
  )
}
