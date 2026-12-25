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

/**
 * CJK ideographs, kana, Hangul and fullwidth punctuation. Prose may break
 * between any two cells when at least one side is CJK, which lets long Chinese
 * runs fill the line instead of falling back to a distant Latin space.
 */
const CJK_GRAPHEME_RE =
  /[\u2E80-\uA4CF\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u

function isCjkGrapheme(grapheme: string): boolean {
  return CJK_GRAPHEME_RE.test(grapheme)
}

function isWordCell(cell: StyledCell): boolean {
  return !isSpaceGrapheme(cell.grapheme) && !isCjkGrapheme(cell.grapheme)
}

/**
 * Basic Chinese line-breaking prohibitions (kinsoku). Closing punctuation may
 * not start a line and opening punctuation may not end one; when a width
 * boundary lands on either, the preceding grapheme travels with the punctuation
 * to the next line so line widths never exceed the column limit.
 */
const KINSOKU_NO_LINE_START = new Set([
  '。', '，', '、', '：', '；', '！', '？',
  '）', '】', '》', '」', '』', '〉', '〕', '〗', '］', '｝',
  '”', '’', '…', '—', '～', '％', '·',
])

const KINSOKU_NO_LINE_END = new Set([
  '（', '【', '《', '「', '『', '〈', '〔', '〖', '［', '｛', '“', '‘',
])

/** Punctuation after which a code line may break without splitting an identifier. */
const CODE_BREAK_AFTER = new Set([';', ',', '；', '，', '。'])

function trailingSpaceTrimmedEnd(cells: readonly StyledCell[], end: number): number {
  let index = end
  while (index > 0 && isSpaceGrapheme(cells[index - 1]!.grapheme)) index -= 1
  return index
}

function leadingSpaceSkippedStart(cells: readonly StyledCell[], start: number): number {
  let index = start
  while (index < cells.length && isSpaceGrapheme(cells[index]!.grapheme)) index += 1
  return index
}

function isCodeBreakBoundary(cells: readonly StyledCell[], index: number): boolean {
  if (index <= 0 || index >= cells.length) return true
  const left = cells[index - 1]!
  const right = cells[index]!
  if (isSpaceGrapheme(left.grapheme) || isSpaceGrapheme(right.grapheme)) return true
  return CODE_BREAK_AFTER.has(left.grapheme)
}

interface WordSpan {
  readonly start: number
  readonly width: number
}

function wordSpanAt(cells: readonly StyledCell[], index: number): WordSpan {
  let start = index
  while (start > 0 && isWordCell(cells[start - 1]!)) start -= 1
  let end = index + 1
  while (end < cells.length && isWordCell(cells[end]!)) end += 1
  let width = 0
  for (let cursor = start; cursor < end; cursor += 1) width += cells[cursor]!.width
  return { start, width }
}

interface ProseBreak {
  readonly breakAt: number
  readonly nextStart: number
}

/**
 * Finds where to split a prose line whose maximal prefix is `fit` cells.
 * CJK boundaries are legal anywhere, Latin words break only at spaces unless
 * the word itself is wider than the line, and trailing spaces are dropped.
 */
function findProseBreak(cells: readonly StyledCell[], fit: number, maxWidth: number): ProseBreak {
  let candidate = fit
  while (candidate >= 1) {
    const left = cells[candidate - 1]!
    const right = candidate < cells.length ? cells[candidate] : undefined
    if (isSpaceGrapheme(left.grapheme) || (right !== undefined && isSpaceGrapheme(right.grapheme))) {
      return { breakAt: candidate, nextStart: leadingSpaceSkippedStart(cells, candidate) }
    }
    if (isCjkGrapheme(left.grapheme) || (right !== undefined && isCjkGrapheme(right.grapheme))) {
      return { breakAt: candidate, nextStart: candidate }
    }
    if (right === undefined) break
    const word = wordSpanAt(cells, candidate - 1)
    if (word.width > maxWidth) return { breakAt: candidate, nextStart: candidate }
    candidate = word.start
  }
  return { breakAt: fit, nextStart: fit }
}

function applyKinsoku(cells: readonly StyledCell[], initial: ProseBreak): ProseBreak {
  let breakAt = initial.breakAt
  let nextStart = initial.nextStart
  while (breakAt > 1) {
    const previousEnd = trailingSpaceTrimmedEnd(cells, breakAt)
    const nextIndex = leadingSpaceSkippedStart(cells, nextStart)
    const nextGrapheme = cells[nextIndex]?.grapheme
    const previousGrapheme = previousEnd > 0 ? cells[previousEnd - 1]!.grapheme : undefined
    const nextProhibited = nextGrapheme !== undefined && KINSOKU_NO_LINE_START.has(nextGrapheme)
    const previousProhibited = previousGrapheme !== undefined && KINSOKU_NO_LINE_END.has(previousGrapheme)
    if (!nextProhibited && !previousProhibited) break
    // Retreating keeps every line within width; never move the last remaining grapheme.
    if (previousEnd <= 1) break
    breakAt = previousEnd - 1
    nextStart = breakAt
  }
  return { breakAt, nextStart }
}

/**
 * Finds where to split a code line whose maximal prefix is `fit` cells. Code
 * prefers breaking at spaces and low-risk punctuation so identifiers and calls
 * stay intact; only a single word wider than the line is hard-cut at `fit`.
 */
function findCodeBreak(cells: readonly StyledCell[], fit: number, maxWidth: number): ProseBreak {
  if (isCodeBreakBoundary(cells, fit)) {
    return { breakAt: fit, nextStart: leadingSpaceSkippedStart(cells, fit) }
  }
  let wordStart = fit
  while (wordStart > 0 && !isCodeBreakBoundary(cells, wordStart)) wordStart -= 1
  let wordEnd = fit
  while (wordEnd < cells.length && !isCodeBreakBoundary(cells, wordEnd)) wordEnd += 1
  let wordWidth = 0
  for (let index = wordStart; index < wordEnd; index += 1) wordWidth += cells[index]!.width
  if (wordStart === 0 || wordWidth > maxWidth) return { breakAt: fit, nextStart: fit }
  return { breakAt: wordStart, nextStart: wordStart }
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

export type WrapBreakMode = 'prose' | 'code' | 'hard'

export interface WrapSpansOptions {
  /** `prose` (default) breaks at spaces and CJK boundaries with kinsoku; `code` prefers spaces and low-risk punctuation; `hard` cuts anywhere. */
  readonly breakMode?: WrapBreakMode
  readonly trimTrailingSpaces?: boolean
}

/**
 * Wraps styled spans to `width` terminal cells. Breaks never split a grapheme
 * cluster; prose breaks at CJK boundaries and Latin spaces, code breaks at
 * spaces and low-risk punctuation, and hard mode cuts at the width boundary.
 */
export function wrapSpans(
  spans: readonly MarkdownSpan[],
  width: number,
  options: WrapSpansOptions = {},
): MarkdownLine[] {
  const maxWidth = Math.max(1, Math.floor(width))
  const breakMode = options.breakMode ?? 'prose'
  const trimSpaces = options.trimTrailingSpaces ?? breakMode !== 'hard'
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
    if (breakMode === 'prose') {
      const kinsoku = applyKinsoku(remaining, findProseBreak(remaining, fit, maxWidth))
      breakAt = kinsoku.breakAt
      nextStart = kinsoku.nextStart
    } else if (breakMode === 'code') {
      const codeBreak = findCodeBreak(remaining, fit, maxWidth)
      breakAt = codeBreak.breakAt
      nextStart = codeBreak.nextStart
    }
    const lineCells = trimSpaces ? trimTrailing(remaining.slice(0, breakAt)) : remaining.slice(0, breakAt)
    if (lineCells.length > 0) lines.push(cellsToLine(lineCells))
    remaining = remaining.slice(nextStart)
  }
  return lines.length > 0 ? lines : [{ spans: [] }]
}
