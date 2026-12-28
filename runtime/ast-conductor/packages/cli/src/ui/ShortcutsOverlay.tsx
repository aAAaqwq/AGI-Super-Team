import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { buildShortcutLines, type ShortcutLine } from './keymap.js'
import { UI_COLORS } from './theme.js'

export interface ShortcutsOverlayProps {
  readonly width: number
  /** Prebuilt lines so App can budget rows exactly; defaults to width-based. */
  readonly lines?: readonly ShortcutLine[] | undefined
}

function ShortcutRow({ line }: { readonly line: ShortcutLine }): ReactElement {
  switch (line.kind) {
    case 'title':
      // White bold title; brand stays reserved for key names and the close key.
      return (
        <Text bold color={UI_COLORS.text}>
          {line.text}
        </Text>
      )
    case 'spacer':
      return <Box height={1} />
    case 'group':
      return <Text color={UI_COLORS.secondary}>{line.text}</Text>
    case 'hint':
      if (line.lead !== undefined && line.keyText !== undefined && line.restText !== undefined) {
        return (
          <Text>
            <Text color={UI_COLORS.secondary}>{line.lead}</Text>
            <Text color={UI_COLORS.brand} bold>
              {line.keyText}
            </Text>
            <Text color={UI_COLORS.secondary}>{line.restText}</Text>
          </Text>
        )
      }
      return <Text color={UI_COLORS.secondary}>{line.text}</Text>
    case 'action':
      if (line.lead !== undefined && line.keyText !== undefined && line.restText !== undefined) {
        return (
          <Text>
            <Text color={UI_COLORS.secondary}>{line.lead}</Text>
            <Text color={UI_COLORS.brand} bold>
              {line.keyText}
            </Text>
            <Text color={UI_COLORS.text}>{line.restText}</Text>
          </Text>
        )
      }
      return <Text color={UI_COLORS.text}>{line.text}</Text>
  }
}

/** `?` overlay: replaces the prompt inside the composer until Esc/?/Enter. */
export function ShortcutsOverlay({ width, lines }: ShortcutsOverlayProps): ReactElement {
  const rows = lines ?? buildShortcutLines(width)
  return (
    <Box flexDirection="column">
      {rows.map((line, index) => (
        <ShortcutRow key={`${line.kind}:${index}:${line.text}`} line={line} />
      ))}
    </Box>
  )
}
