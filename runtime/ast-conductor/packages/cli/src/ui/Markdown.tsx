import { useMemo, type ReactElement } from 'react'
import { Box, Text } from 'ink'
import { renderMarkdown } from '../render/markdown.js'
import type { MarkdownStyle } from '../render/markdown-types.js'

/** Ink props for each semantic Markdown style. Shared by all rendered spans. */
const STYLE_PROPS: Record<
  MarkdownStyle,
  {
    readonly bold?: boolean
    readonly italic?: boolean
    readonly underline?: boolean
    readonly strikethrough?: boolean
    readonly color?: string
    readonly dimColor?: boolean
  }
> = {
  heading1: { bold: true, underline: true, color: 'cyan' },
  heading2: { bold: true, color: 'cyan' },
  heading3: { bold: true, color: 'blue' },
  bold: { bold: true },
  italic: { italic: true },
  strike: { strikethrough: true },
  inlineCode: { color: 'yellow' },
  codeBlock: { color: 'gray' },
  codeKeyword: { color: 'magenta' },
  codeString: { color: 'green' },
  codeNumber: { color: 'yellow' },
  codeComment: { color: 'gray', italic: true },
  quote: { color: 'gray', italic: true },
  listBullet: { color: 'cyan' },
  tableBorder: { color: 'gray' },
  tableHeader: { bold: true, color: 'cyan' },
  link: { color: 'blue', underline: true },
}

function inkPropsFor(styles: readonly MarkdownStyle[]): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  for (const style of styles) Object.assign(props, STYLE_PROPS[style])
  return props
}

export interface MarkdownProps {
  readonly source: string
  readonly width: number
  /** Appends an inverse cursor marker to the last rendered line (streaming). */
  readonly showCursor?: boolean
}

export function Markdown({ source, width, showCursor = false }: MarkdownProps): ReactElement {
  const lines = useMemo(() => renderMarkdown(source, { width }), [source, width])
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => {
        const isLast = index === lines.length - 1
        const hasCursor = showCursor && isLast
        return (
          <Text key={index}>
            {line.spans.length === 0 && !hasCursor ? ' ' : null}
            {line.spans.map((span, spanIndex) => (
              <Text key={spanIndex} {...inkPropsFor(span.styles)}>
                {span.text}
              </Text>
            ))}
            {hasCursor ? <Text color="cyan">▌</Text> : null}
          </Text>
        )
      })}
    </Box>
  )
}
