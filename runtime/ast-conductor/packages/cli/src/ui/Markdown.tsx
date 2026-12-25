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
  /**
   * Caps the rendered rows. When the document is taller, the top is elided and
   * a single hint line is shown so the streaming region stays inside the
   * terminal viewport; the cursor stays on the last visible line.
   */
  readonly maxLines?: number
}

export function Markdown({ source, width, showCursor = false, maxLines }: MarkdownProps): ReactElement {
  const rendered = useMemo(() => renderMarkdown(source, { width }), [source, width])
  const limit = maxLines !== undefined && Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : undefined
  const overflow = limit !== undefined && rendered.length > limit
  const tailCount = overflow && limit !== undefined ? limit - 1 : rendered.length
  const hiddenLines = overflow ? rendered.length - tailCount : 0
  const lines = overflow ? rendered.slice(tailCount === 0 ? rendered.length : -tailCount) : rendered
  return (
    <Box flexDirection="column">
      {overflow ? (
        <Text color="gray" dimColor>
          {`… 上方还有 ${hiddenLines} 行`}
          {lines.length === 0 && showCursor ? <Text color="cyan">▌</Text> : null}
        </Text>
      ) : null}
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
