import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { RoutingDecision } from '@ast/contracts'
import { formatRoutingLines, routingBannerSummary } from '../render/chat.js'

/**
 * Route hypothesis banner shown at the start of every reply (SPEC §0.6):
 * primary/supporting/team_size/confidence/assumption, never a confirmation prompt.
 */
export function RoutingBanner({ decision }: { readonly decision: RoutingDecision }): ReactElement {
  const lines = formatRoutingLines(decision)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="cyan" bold>
        路由假设
      </Text>
      <Text color="cyan">{routingBannerSummary(decision)}</Text>
      {lines.slice(4).map((line) => (
        <Text key={line} color="gray">
          {line}
        </Text>
      ))}
    </Box>
  )
}
