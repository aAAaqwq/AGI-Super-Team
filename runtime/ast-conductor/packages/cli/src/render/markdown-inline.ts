import { segmentGraphemes } from './width.js'
import type { MarkdownLine, MarkdownSpan, MarkdownStyle } from './markdown-types.js'

/**
 * Inline Markdown parsing (bold, italic, strike, inline code, links) and
 * width-aware wrapping of styled spans. Kept separate from block layout so
 * both tables and prose share one tokenizer and one wrapping algorithm.
 */

const ESCAPABLE = new Set(['\\', '*', '_', '`', '[', ']', '(', ')', '#', '+', '-', '.', '!', '|', '>', '~'])

function stylesKey(styles: readonly MarkdownStyle[]): string {
  return styles.join('\u0000')
}

function withStyle(base: readonly MarkdownStyle[], style: MarkdownStyle): readonly MarkdownStyle[] {
  return base.includes(style) ? base : [...base, style]
}

export function addStylesToSpans(
  spans: readonly MarkdownSpan[],
  extra: readonly MarkdownStyle[],
): MarkdownSpan[] {
  return mergeSpans(spans.map((span) => ({ text: span.text, styles: [...span.styles, ...extra] })))
}

export function mergeSpans(spans: readonly MarkdownSpan[]): MarkdownSpan[] {
  const merged: MarkdownSpan[] = []
  for (const span of spans) {
    if (span.text.length === 0) continue
    const previous = merged[merged.length - 1]
    if (previous !== undefined && stylesKey(previous.styles) === stylesKey(span.styles)) {
      merged[merged.length - 1] = { text: previous.text + span.text, styles: previous.styles }
    } else {
      merged.push({ text: span.text, styles: span.styles })
    }
  }
  return merged
}

export function spansToPlainText(spans: readonly MarkdownSpan[]): string {
  return spans.map((span) => span.text).join('')
}

function findBacktickClose(text: string, from: number, run: number): number {
  let index = text.indexOf('`', from)
  while (index !== -1) {
    let count = 0
    while (text[index + count] === '`') count += 1
    if (count === run) return index
    index = text.indexOf('`', index + count)
  }
  return -1
}

function findSingleMarkerClose(text: string, from: number, marker: string): number {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] !== marker) continue
    if (text[index - 1] === marker || text[index + 1] === marker) continue
    if (marker === '_') {
      const after = text[index + 1] ?? ''
      if (after.length > 0 && /[A-Za-z0-9]/.test(after)) continue
    }
    return index
  }
  return -1
}

function parseInlineInternal(text: string, base: readonly MarkdownStyle[]): MarkdownSpan[] {
  const spans: MarkdownSpan[] = []
  let plain = ''
  const flush = (): void => {
    if (plain.length > 0) {
      spans.push({ text: plain, styles: base })
      plain = ''
    }
  }
  let index = 0
  while (index < text.length) {
    const char = text[index] as string
    if (char === '\\' && index + 1 < text.length && ESCAPABLE.has(text[index + 1] as string)) {
      plain += text[index + 1]
      index += 2
      continue
    }
    if (char === '`') {
      let run = 1
      while (text[index + run] === '`') run += 1
      const close = findBacktickClose(text, index + run, run)
      if (close !== -1) {
        flush()
        let content = text.slice(index + run, close)
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim().length > 0) {
          content = content.slice(1, -1)
        }
        spans.push({ text: content, styles: withStyle(base, 'inlineCode') })
        index = close + run
        continue
      }
      plain += '`'.repeat(run)
      index += run
      continue
    }
    if ((char === '*' || char === '_') && text[index + 1] === char) {
      const marker = char + char
      const close = text.indexOf(marker, index + 2)
      if (close > index + 2) {
        flush()
        spans.push(...parseInlineInternal(text.slice(index + 2, close), withStyle(base, 'bold')))
        index = close + 2
        continue
      }
    }
    if (char === '~' && text[index + 1] === '~') {
      const close = text.indexOf('~~', index + 2)
      if (close > index + 2) {
        flush()
        spans.push(...parseInlineInternal(text.slice(index + 2, close), withStyle(base, 'strike')))
        index = close + 2
        continue
      }
    }
    if (char === '*' || char === '_') {
      const previous = index === 0 ? '' : (text[index - 1] as string)
      const next = text[index + 1] ?? ''
      const canOpen =
        next.length > 0 &&
        !/\s/.test(next) &&
        (char === '*' || previous.length === 0 || /[\s([{>]/.test(previous))
      if (canOpen) {
        const close = findSingleMarkerClose(text, index + 1, char)
        if (close !== -1) {
          flush()
          spans.push(...parseInlineInternal(text.slice(index + 1, close), withStyle(base, 'italic')))
          index = close + 1
          continue
        }
      }
    }
    if (char === '[') {
      const closeBracket = text.indexOf(']', index + 1)
      if (closeBracket > index && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen > closeBracket) {
          flush()
          const label = text.slice(index + 1, closeBracket)
          const url = text.slice(closeBracket + 2, closeParen).trim()
          const linkStyles = withStyle(base, 'link')
          spans.push(...parseInlineInternal(label.length > 0 ? label : url, linkStyles))
          if (label.length > 0 && url.length > 0 && label !== url) {
            spans.push({ text: ` (${url})`, styles: linkStyles })
          }
          index = closeParen + 1
          continue
        }
      }
    }
    plain += char
    index += 1
  }
  flush()
  return mergeSpans(spans)
}

export function parseInline(text: string, baseStyles: readonly MarkdownStyle[] = []): MarkdownSpan[] {
  return parseInlineInternal(text, baseStyles)
}

interface StyledCell {
  readonly grapheme: string
  readonly width: number
  readonly styles: readonly MarkdownStyle[]
}

function isSpaceGrapheme(grapheme: string): boolean {
  return grapheme.length > 0 && /^\s+$/.test(grapheme)
}

function cellsToLine(cells: readonly StyledCell[]): MarkdownLine {
  const spans: MarkdownSpan[] = []
  for (const cell of cells) {
    const previous = spans[spans.length - 1]
    if (previous !== undefined && stylesKey(previous.styles) === stylesKey(cell.styles)) {
      spans[spans.length - 1] = { text: previous.text + cell.grapheme, styles: previous.styles }
    } else {
      spans.push({ text: cell.grapheme, styles: cell.styles })
    }
  }
  return { spans }
}

function trimTrailing(cells: readonly StyledCell[]): StyledCell[] {
  let end = cells.length
  while (end > 0 && isSpaceGrapheme(cells[end - 1]!.grapheme)) end -= 1
  return end === cells.length ? [...cells] : cells.slice(0, end)
}

export interface WrapSpansOptions {
  /** Prefer breaking at whitespace (prose). Code and tables often break anywhere. */
  readonly breakAtSpaces?: boolean
  readonly trimTrailingSpaces?: boolean
}

/**
 * Wraps styled spans to `width` terminal cells. Breaks never split a grapheme
 * cluster; long words are hard-wrapped at the width boundary.
 */
export function wrapSpans(
  spans: readonly MarkdownSpan[],
  width: number,
  options: WrapSpansOptions = {},
): MarkdownLine[] {
  const maxWidth = Math.max(1, Math.floor(width))
  const breakAtSpaces = options.breakAtSpaces ?? true
  const trimSpaces = options.trimTrailingSpaces ?? breakAtSpaces
  const cells: StyledCell[] = []
  for (const span of spans) {
    for (const segment of segmentGraphemes(span.text)) {
      const grapheme = segment.text === '\n' || segment.text === '\r' ? ' ' : segment.text
      cells.push({ grapheme, width: grapheme === ' ' ? 1 : segment.width, styles: span.styles })
    }
  }
  if (cells.length === 0) return [{ spans: [] }]

  const lines: MarkdownLine[] = []
  let remaining = cells
  while (remaining.length > 0) {
    let fit = 0
    let fitWidth = 0
    while (fit < remaining.length) {
      const cell = remaining[fit]!
      if (cell.width > 0 && fitWidth + cell.width > maxWidth && fit > 0) break
      fitWidth += cell.width
      fit += 1
      if (cell.width > maxWidth && fit === 1) break
    }
    if (fit === 0) fit = 1

    if (fit >= remaining.length) {
      const lineCells = trimSpaces ? trimTrailing(remaining) : [...remaining]
      lines.push(cellsToLine(lineCells))
      break
    }

    let breakAt = fit
    let nextStart = fit
    if (breakAtSpaces) {
      for (let candidate = fit - 1; candidate >= 1; candidate -= 1) {
        if (isSpaceGrapheme(remaining[candidate]!.grapheme)) {
          breakAt = candidate
          nextStart = candidate + 1
          while (nextStart < remaining.length && isSpaceGrapheme(remaining[nextStart]!.grapheme)) {
            nextStart += 1
          }
          break
        }
      }
    }
    const lineCells = trimSpaces ? trimTrailing(remaining.slice(0, breakAt)) : remaining.slice(0, breakAt)
    if (lineCells.length > 0) lines.push(cellsToLine(lineCells))
    remaining = remaining.slice(nextStart)
  }
  return lines.length > 0 ? lines : [{ spans: [] }]
}
