import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import {
  buildHistorySearchLines,
  historySearchQueryParts,
  type HistorySearchState,
} from './history-search.js'
import { UI_COLORS } from './theme.js'

export interface HistorySearchViewProps {
  readonly state: HistorySearchState
  readonly history: readonly string[]
  readonly width: number
}

/**
 * Ctrl+R search block: `历史搜索：` query line with cursor plus the current
 * match preview. Previews use a ratio prefix instead of `›` and secondary body
 * color so they read as candidates, not submitted user messages.
 */
export function HistorySearchView({ state, history, width }: HistorySearchViewProps): ReactElement {
  const lines = buildHistorySearchLines(state, history, width)
  const query = historySearchQueryParts(state, width)
  return (
    <Box flexDirection="column">
      <Text>
        <Text bold color={UI_COLORS.brand}>
          {query.prefix}
        </Text>
        <Text color={UI_COLORS.text}>{query.query}</Text>
        <Text color={UI_COLORS.brand}>{query.cursor}</Text>
      </Text>
      {lines.slice(1).map((line, index) => (
        <Text key={`${line.kind}:${index}`} color={UI_COLORS.secondary}>
          {line.text}
        </Text>
      ))}
    </Box>
  )
}
