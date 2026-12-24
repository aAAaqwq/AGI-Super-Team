import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { formatApprovalRecordLine, formatReceiptLines, type ChatItem } from '../render/chat.js'
import { RoutingBanner } from './RoutingBanner.js'

function ItemRow({ item }: { readonly item: ChatItem }): ReactElement | null {
  switch (item.kind) {
    case 'user':
      return <Text color="cyan">{`› ${item.text}`}</Text>
    case 'assistant':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="blue">{`● ${item.role}`}</Text>
          <Text>{`${item.text}${item.streaming ? '▌' : ''}`}</Text>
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
      return (
        <Text color={item.tone === 'error' ? 'red' : 'gray'}>{item.text}</Text>
      )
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

/** Renders the transcript; process/tool lines are indented and grouped by the reducer. */
export function EventList({ items }: { readonly items: readonly ChatItem[] }): ReactElement {
  return (
    <Box flexDirection="column">
      {items.map((item) => (
        <ItemRow key={item.id} item={item} />
      ))}
    </Box>
  )
}
