import type { ReactElement } from 'react'
import { Text } from 'ink'
import { UI_COLORS } from './theme.js'

/** One `key label` unit shared by the approval prompt, footer hints and /help. */
export interface KeyHintPart {
  readonly key: string
  readonly label: string
}

export const KEY_HINT_SEPARATOR = ' · '

export interface KeyHintPartsProps {
  readonly parts: readonly KeyHintPart[]
  /** Description color; defaults to secondary so key names stay the focal point. */
  readonly labelColor?: string
  readonly separatorColor?: string
  /** Optional leading indent text. */
  readonly lead?: string | undefined
}

/**
 * Renders `key label` segments with the shared shortcut style: key names in
 * brand bold, labels secondary, separators secondary. Keeps key/description
 * coloring consistent across approval prompts, contextual footers and menus.
 */
export function KeyHintParts({
  parts,
  labelColor = UI_COLORS.secondary,
  separatorColor = UI_COLORS.secondary,
  lead,
}: KeyHintPartsProps): ReactElement {
  return (
    <Text>
      {lead !== undefined ? <Text color={separatorColor}>{lead}</Text> : null}
      {parts.map((part, index) => (
        <Text key={`${part.key}:${index}`}>
          {index > 0 ? <Text color={separatorColor}>{KEY_HINT_SEPARATOR}</Text> : null}
          <Text color={UI_COLORS.brand} bold>
            {part.key}
          </Text>
          <Text color={labelColor}>{` ${part.label}`}</Text>
        </Text>
      ))}
    </Text>
  )
}
