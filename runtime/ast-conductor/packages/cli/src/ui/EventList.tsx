import { useMemo, type ReactElement } from 'react'
import { Box, Static, Text } from 'ink'
import {
  formatApprovalRecordLine,
  formatReceiptSummary,
  routingBannerSummary,
  type ChatItem,
  type ChatTone,
} from '../render/chat.js'
import { renderMarkdown } from '../render/markdown.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { RoutingBanner } from './RoutingBanner.js'
import { Markdown } from './Markdown.js'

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

const PROCESS_COLORS: Record<ChatTone, string> = {
  info: 'gray',
  error: 'red',
  warn: 'yellow',
  success: 'green',
}

function systemColor(tone: ChatTone): string {
  if (tone === 'error') return 'red'
  if (tone === 'success') return 'green'
  return 'yellow'
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ')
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

function activeItemBaseHeight(item: ChatItem, width: number): number {
  switch (item.kind) {
    case 'assistant':
      // marginTop + role header + rendered markdown rows
      return 2 + renderMarkdown(item.text, { width }).length
    case 'plan':
      return Math.max(1, item.lines.length)
    default:
      return 1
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
export function planActiveWindow(items: readonly ChatItem[], width: number, rows: number): ActiveWindowPlan {
  const safeRows = Math.max(1, Math.floor(rows))
  const bases = items.map((item) => activeItemBaseHeight(item, width))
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

function ItemRow({
  item,
  width,
  showCursor = false,
  compact = false,
  maxLines,
}: {
  readonly item: ChatItem
  readonly width: number
  readonly showCursor?: boolean
  readonly compact?: boolean
  readonly maxLines?: number | undefined
}): ReactElement | null {
  switch (item.kind) {
    case 'user':
      return compact ? (
        <Text color="cyan">{truncateDisplay(`› ${oneLine(item.text)}`, width)}</Text>
      ) : (
        <Text color="cyan">{`› ${item.text}`}</Text>
      )
    case 'assistant':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="blue">{truncateDisplay(`● ${item.role}`, width)}</Text>
          <Markdown
            source={item.text}
            width={width}
            showCursor={showCursor}
            {...(maxLines !== undefined ? { maxLines } : {})}
          />
        </Box>
      )
    case 'routing':
      return compact ? (
        <Text color="cyan">{truncateDisplay(routingBannerSummary(item.decision), width)}</Text>
      ) : (
        <RoutingBanner decision={item.decision} />
      )
    case 'plan':
      return (
        <Box flexDirection="column">
          {item.lines.map((line, index) => (
            <Text key={`${item.id}:${index}`} color={index === 0 ? 'magenta' : 'gray'}>
              {compact ? truncateDisplay(line, width) : line}
            </Text>
          ))}
        </Box>
      )
    case 'process':
      return <Text color={PROCESS_COLORS[item.tone]}>{truncateDisplay(oneLine(item.text), width)}</Text>
    case 'artifact':
      return compact ? (
        <Text color="green">{truncateDisplay(oneLine(item.text), width)}</Text>
      ) : (
        <Text color="green">{item.text}</Text>
      )
    case 'receipt':
      return <Text color="gray">{truncateDisplay(formatReceiptSummary(item.receipt), width)}</Text>
    case 'error':
      return compact ? (
        <Text color="red">{truncateDisplay(oneLine(`错误：${item.message} [${item.code}]`), width)}</Text>
      ) : (
        <Text color="red">{`错误：${item.message} [${item.code}]`}</Text>
      )
    case 'system':
      return compact ? (
        <Text color={systemColor(item.tone)}>{truncateDisplay(oneLine(item.text), width)}</Text>
      ) : (
        <Text color={systemColor(item.tone)}>{item.text}</Text>
      )
    case 'approval':
      return (
        <Text
          color={
            item.record.outcome === 'granted'
              ? 'green'
              : item.record.outcome === 'rejected'
                ? 'red'
                : 'yellow'
          }
        >
          {compact
            ? truncateDisplay(`  ${formatApprovalRecordLine(item.record)}`, width)
            : `  ${formatApprovalRecordLine(item.record)}`}
        </Text>
      )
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
  const plan = useMemo<ActiveWindowPlan>(() => {
    if (rows === undefined) {
      return { items: active, maxLines: new Map(), hiddenItems: 0, hiddenRows: 0, notice: undefined }
    }
    return planActiveWindow(active, width, rows)
  }, [active, rows, width])
  return (
    <>
      <Static items={[...completed]}>
        {(item) => {
          onRenderItem?.(item)
          return <ItemRow key={item.id} item={item} width={width} />
        }}
      </Static>
      {active.length > 0 ? (
        <Box flexDirection="column">
          {plan.notice !== undefined ? <Text color="gray" dimColor>{truncateDisplay(plan.notice, width)}</Text> : null}
          {plan.items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              width={width}
              compact
              showCursor={item.kind === 'assistant' && item.streaming}
              maxLines={plan.maxLines.get(item.id)}
            />
          ))}
        </Box>
      ) : null}
    </>
  )
}
