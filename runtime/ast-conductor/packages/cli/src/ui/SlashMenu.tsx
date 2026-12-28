import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { SlashMenuLine } from './slash-menu.js'
import { UI_COLORS } from './theme.js'

export interface SlashMenuProps {
  /** Prebuilt rows so App can budget active rows exactly. */
  readonly lines: readonly SlashMenuLine[]
}

/**
 * Slash-command candidate list rendered above the prompt row inside the
 * composer. Unselected command names use accent (matching /help); the selected
 * row switches to brand bold for marker and name so the highlight reads
 * clearly without losing contrast. Descriptions align after padded usage.
 */
export function SlashMenu({ lines }: SlashMenuProps): ReactElement {
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => {
        if (line.kind === 'no-match') {
          return (
            <Text key={`no-match:${index}`} color={UI_COLORS.warn}>
              {line.text}
            </Text>
          )
        }
        const hasDescription = (line.description ?? '').length > 0
        const usageText = line.paddedUsage ?? line.usage ?? ''
        if (line.selected) {
          return (
            <Text key={`menu:${index}:${line.text}`}>
              <Text color={UI_COLORS.brand} bold>
                {line.marker}
              </Text>
              <Text color={UI_COLORS.brand} bold>
                {usageText}
              </Text>
              {hasDescription ? (
                <Text color={UI_COLORS.text}>{`  ${line.description}`}</Text>
              ) : null}
            </Text>
          )
        }
        return (
          <Text key={`menu:${index}:${line.text}`}>
            <Text color={UI_COLORS.secondary}>{line.marker}</Text>
            <Text color={UI_COLORS.accent}>{usageText}</Text>
            {hasDescription ? (
              <Text color={UI_COLORS.secondary}>{`  ${line.description}`}</Text>
            ) : null}
          </Text>
        )
      })}
    </Box>
  )
}
