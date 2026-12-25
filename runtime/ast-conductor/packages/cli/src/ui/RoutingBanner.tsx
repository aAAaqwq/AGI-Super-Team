import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { RoutingDecision } from '@ast/contracts'
import { formatRoutingLines, routingBannerSummary } from '../render/chat.js'
import { UI_COLORS } from './theme.js'

/**
 * Route hypothesis banner shown at the start of every reply (SPEC §0.6):
 * primary/supporting/team_size/confidence/assumption, never a confirmation prompt.
 */
export function RoutingBanner({ decision }: { readonly decision: RoutingDecision }): ReactElement {
  const lines = formatRoutingLines(decision)
  return (
    <Box flexDirection="column">
      <Text color={UI_COLORS.accent} bold>
        路由假设
      </Text>
      <Text color={UI_COLORS.accent}>{routingBannerSummary(decision)}</Text>
      {lines.slice(4).map((line) => (
        <Text key={line} color={UI_COLORS.secondary}>
          {line}
        </Text>
      ))}
    </Box>
  )
}
