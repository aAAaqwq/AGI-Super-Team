import type { ReactElement } from 'react'
import { Box, Static, Text } from 'ink'
import { formatApprovalRecordLine, formatReceiptLines, type ChatItem } from '../render/chat.js'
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
        text: `${item.text.replace(/\s*…$/, '')}（未完成）`,
      }
    }
    return item
  })
  return changed ? next : items
}

function ItemRow({
  item,
  width,
  showCursor = false,
}: {
  readonly item: ChatItem
  readonly width: number
  readonly showCursor?: boolean
}): ReactElement | null {
  switch (item.kind) {
    case 'user':
      return <Text color="cyan">{`› ${item.text}`}</Text>
    case 'assistant':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="blue">{`● ${item.role}`}</Text>
          <Markdown source={item.text} width={width} showCursor={showCursor} />
        </Box>
      )
    case 'routing':
      return <RoutingBanner decision={item.decision} />
    case 'plan':
      return (
        <Box flexDirection="column">
          {item.lines.map((line, index) => (
            <Text key={`${item.id}:${index}`} color={index === 0 ? 'magenta' : 'gray'}>
              {line}
            </Text>
          ))}
        </Box>
      )
    case 'process':
      return <Text color={item.tone === 'error' ? 'red' : 'gray'}>{item.text}</Text>
    case 'artifact':
      return <Text color="green">{item.text}</Text>
    case 'receipt':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="green">
            回执
          </Text>
          {formatReceiptLines(item.receipt).map((line) => (
            <Text key={`${item.id}:${line}`} color="gray">
              {line}
            </Text>
          ))}
        </Box>
      )
    case 'error':
      return <Text color="red">{`错误：${item.message} [${item.code}]`}</Text>
    case 'system':
      return <Text color={item.tone === 'error' ? 'red' : 'yellow'}>{item.text}</Text>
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
          {`  ${formatApprovalRecordLine(item.record)}`}
        </Text>
      )
  }
}

export interface EventListProps {
  readonly items: readonly ChatItem[]
  readonly busy?: boolean
  readonly activeRunId?: string | undefined
  readonly width?: number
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
  onRenderItem,
}: EventListProps): ReactElement {
  const { completed, active } = splitTranscript(items, busy, activeRunId)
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
          {active.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              width={width}
              showCursor={item.kind === 'assistant' && item.streaming}
            />
          ))}
        </Box>
      ) : null}
    </>
  )
}
