import { useMemo, type ReactElement } from 'react'
import { Box, Text } from 'ink'
import { renderMarkdown } from '../render/markdown.js'
import type { MarkdownStyle } from '../render/markdown-types.js'
import { UI_COLORS } from './theme.js'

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
  heading1: { bold: true, underline: true, color: UI_COLORS.accent },
  heading2: { bold: true, color: UI_COLORS.accent },
  heading3: { bold: true, color: UI_COLORS.subheading },
  bold: { bold: true },
  italic: { italic: true },
  strike: { strikethrough: true },
  inlineCode: { color: UI_COLORS.code },
  codeBlock: { color: UI_COLORS.codeText },
  codeKeyword: { color: UI_COLORS.codeKeyword },
  codeString: { color: UI_COLORS.success },
  codeNumber: { color: UI_COLORS.code },
  codeComment: { color: UI_COLORS.secondary, italic: true },
  quote: { color: UI_COLORS.secondary, italic: true },
  listBullet: { color: UI_COLORS.accent },
  tableBorder: { color: UI_COLORS.border },
  tableHeader: { bold: true, color: UI_COLORS.accent },
  link: { color: UI_COLORS.link, underline: true },
}

export { STYLE_PROPS }

function inkPropsFor(styles: readonly MarkdownStyle[]): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  for (const style of styles) Object.assign(props, STYLE_PROPS[style])
  return props
}

export interface MarkdownProps {
  readonly source: string
  /** Total columns available, including `indent`. */
  readonly width: number
  /** Leading spaces on every rendered row (assistant body aligns under `⏺ `). */
  readonly indent?: number
  /** Appends an inverse cursor marker to the last rendered line (streaming). */
  readonly showCursor?: boolean
  /**
   * Caps the rendered rows. When the document is taller, the top is elided and
   * a single hint line is shown so the streaming region stays inside the
   * terminal viewport; the cursor stays on the last visible line.
   */
  readonly maxLines?: number
}

export function Markdown({ source, width, indent = 0, showCursor = false, maxLines }: MarkdownProps): ReactElement {
  const indentColumns = Math.max(0, Math.min(Math.floor(indent), Math.max(0, width - 1)))
  const prefix = ' '.repeat(indentColumns)
  const contentWidth = Math.max(1, width - indentColumns)
  const rendered = useMemo(() => renderMarkdown(source, { width: contentWidth }), [source, contentWidth])
  const limit = maxLines !== undefined && Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : undefined
  const overflow = limit !== undefined && rendered.length > limit
  const tailCount = overflow && limit !== undefined ? limit - 1 : rendered.length
  const hiddenLines = overflow ? rendered.length - tailCount : 0
  const lines = overflow ? rendered.slice(tailCount === 0 ? rendered.length : -tailCount) : rendered
  return (
    <Box flexDirection="column">
      {overflow ? (
        <Text color={UI_COLORS.secondary}>
          {prefix}
          {`… 上方还有 ${hiddenLines} 行`}
          {lines.length === 0 && showCursor ? <Text color={UI_COLORS.accent}>▌</Text> : null}
        </Text>
      ) : null}
      {lines.map((line, index) => {
        const isLast = index === lines.length - 1
        const hasCursor = showCursor && isLast
        return (
          <Text key={index}>
            {line.spans.length === 0 && !hasCursor ? prefix || ' ' : prefix}
            {line.spans.map((span, spanIndex) => (
              <Text key={spanIndex} {...inkPropsFor(span.styles)}>
                {span.text}
              </Text>
            ))}
            {hasCursor ? <Text color={UI_COLORS.accent}>▌</Text> : null}
          </Text>
        )
      })}
    </Box>
  )
}
