import {
  addStylesToSpans,
  mergeSpans,
  parseInline,
  spansToPlainText,
  wrapSpans,
} from './markdown-inline.js'
import { highlightCodeLine } from './markdown-code.js'
import { EMPTY_MARKDOWN_LINE, type MarkdownLine, type MarkdownSpan, type MarkdownStyle } from './markdown-types.js'
import { displayWidth } from './width.js'

type TextAlign = 'left' | 'right' | 'center'

/**
 * Terminal Markdown renderer. Blocks and tables are laid out to the requested
 * column width; styling stays as structured spans so Ink can color them and
 * tests can assert styles without ANSI parsing. The conductor never sees any
 * of this — it only emits text.
 */

export * from './markdown-types.js'

export interface MarkdownOptions {
  /** Terminal width in columns. Defaults to 80. */
  readonly width?: number
}

const DEFAULT_WIDTH = 80

function normalizeWidth(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WIDTH
  return Math.max(1, Math.floor(raw))
}

export function markdownLineWidth(line: MarkdownLine): number {
  let total = 0
  for (const span of line.spans) total += displayWidth(span.text)
  return total
}

export function markdownLinesToText(lines: readonly MarkdownLine[]): string {
  return lines
    .map((line) => line.spans.map((span) => span.text).join(''))
    .join('\n')
}

export function markdownToText(source: string, options: MarkdownOptions = {}): string {
  return markdownLinesToText(renderMarkdown(source, options))
}

function isBlankLine(line: MarkdownLine | undefined): boolean {
  return line === undefined || line.spans.every((span) => span.text.trim().length === 0)
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/
const HEADING_RE = /^(#{1,6})\s+(.*)$/
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const HR_RE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/

function headingStyle(level: number): MarkdownStyle {
  if (level <= 1) return 'heading1'
  if (level === 2) return 'heading2'
  return 'heading3'
}

function ensureBlankBefore(lines: MarkdownLine[]): void {
  if (lines.length > 0 && !isBlankLine(lines[lines.length - 1])) lines.push(EMPTY_MARKDOWN_LINE)
}

function pushBlankLine(lines: MarkdownLine[]): void {
  if (lines.length > 0 && !isBlankLine(lines[lines.length - 1])) lines.push(EMPTY_MARKDOWN_LINE)
}

function renderInlineBlock(
  text: string,
  width: number,
  baseStyles: readonly MarkdownStyle[] = [],
  avoidOrphanLines = false,
): MarkdownLine[] {
  const spans = parseInline(text, baseStyles)
  if (spans.length === 0) return [EMPTY_MARKDOWN_LINE]
  return wrapSpans(spans, width, { breakMode: 'prose', trimTrailingSpaces: true, avoidOrphanLines })
}

function renderHeading(text: string, level: number, width: number): MarkdownLine[] {
  const content = text.replace(/\s+#+\s*$/, '').trim()
  if (content.length === 0) return [EMPTY_MARKDOWN_LINE]
  return renderInlineBlock(content, width, [headingStyle(level)])
}

function renderQuote(content: string, width: number): MarkdownLine[] {
  const prefix = width >= 3 ? '│ ' : ''
  const prefixWidth = displayWidth(prefix)
  const available = Math.max(1, width - prefixWidth)
  const trimmed = content.trim()
  if (trimmed.length === 0) {
    return [{ spans: [{ text: prefix.trimEnd(), styles: ['quote'] }] }]
  }
  const wrapped = renderInlineBlock(trimmed, available, ['quote'], true)
  const indent = ' '.repeat(prefixWidth)
  return wrapped.map((line, index) => ({
    spans:
      index === 0
        ? [{ text: prefix, styles: ['quote'] as const }, ...line.spans]
        : [...(indent.length > 0 ? [{ text: indent, styles: [] as const }] : []), ...line.spans],
  }))
}

function renderListLine(match: RegExpExecArray, width: number): MarkdownLine[] {
  const indent = match[1] ?? ''
  const marker = match[2] ?? '-'
  const content = match[3] ?? ''
  const markerText = /^\d/.test(marker) ? `${marker} ` : '• '
  const prefixRaw = `${indent}${markerText}`
  const prefix = displayWidth(prefixRaw) < width ? prefixRaw : ''
  const prefixWidth = displayWidth(prefix)
  const available = Math.max(1, width - prefixWidth)
  if (content.trim().length === 0) {
    return [{ spans: [{ text: prefix.trimEnd(), styles: ['listBullet'] }] }]
  }
  const wrapped = renderInlineBlock(content, available, [], true)
  const continuation = ' '.repeat(prefixWidth)
  return wrapped.map((line, index) => ({
    spans:
      index === 0
        ? [{ text: prefix, styles: ['listBullet'] as const }, ...line.spans]
        : [...(continuation.length > 0 ? [{ text: continuation, styles: [] as const }] : []), ...line.spans],
  }))
}

function renderCodeBlock(codeLines: readonly string[], lang: string | undefined, width: number): MarkdownLine[] {
  const indent = width >= 4 ? '  ' : ''
  const indentWidth = displayWidth(indent)
  const contentWidth = Math.max(1, width - indentWidth)
  if (codeLines.length === 0) return [EMPTY_MARKDOWN_LINE]
  const rendered: MarkdownLine[] = []
  for (const line of codeLines) {
    if (line.length === 0) {
      rendered.push(EMPTY_MARKDOWN_LINE)
      continue
    }
    const highlighted = highlightCodeLine(line, lang)
    const wrapped = wrapSpans(highlighted, contentWidth, { breakMode: 'code', trimTrailingSpaces: true })
    for (const wrappedLine of wrapped) {
      const spans: readonly MarkdownSpan[] =
        indent.length > 0 ? [{ text: indent, styles: ['codeBlock'] }, ...wrappedLine.spans] : wrappedLine.spans
      rendered.push({ spans })
    }
  }
  return rendered.length > 0 ? rendered : [EMPTY_MARKDOWN_LINE]
}

function renderHorizontalRule(width: number): MarkdownLine[] {
  return [{ spans: [{ text: '─'.repeat(width), styles: ['tableBorder'] }] }]
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export function splitTableCells(line: string): string[] {
  const trimmed = line.trim()
  const body = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string
    if (char === '\\' && body[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function parseTableAlignments(line: string): TextAlign[] | null {
  if (!line.includes('-')) return null
  const cells = splitTableCells(line)
  const alignments: TextAlign[] = []
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : right ? 'right' : 'left')
  }
  return alignments.length > 0 ? alignments : null
}

function spansWidth(spans: readonly MarkdownSpan[]): number {
  let total = 0
  for (const span of spans) total += displayWidth(span.text)
  return total
}

function tableBorder(left: string, mid: string, right: string, widths: readonly number[]): MarkdownLine {
  return {
    spans: [
      {
        text: `${left}${widths.map((width) => '─'.repeat(width + 2)).join(mid)}${right}`,
        styles: ['tableBorder'],
      },
    ],
  }
}

function padCellSpans(spans: readonly MarkdownSpan[], width: number, align: TextAlign): MarkdownSpan[] {
  const contentWidth = spansWidth(spans)
  const pad = Math.max(0, width - contentWidth)
  let leftPad = 0
  let rightPad = pad
  if (align === 'right') {
    leftPad = pad
    rightPad = 0
  } else if (align === 'center') {
    leftPad = Math.floor(pad / 2)
    rightPad = pad - leftPad
  }
  const result: MarkdownSpan[] = []
  if (leftPad > 0) result.push({ text: ' '.repeat(leftPad), styles: [] })
  result.push(...spans)
  if (rightPad > 0) result.push({ text: ' '.repeat(rightPad), styles: [] })
  return result
}

/**
 * Smallest width a content-bearing table column may shrink to: six CJK
 * characters or a monospace identifier. Below this, cells wrap into
 * single-character lines, so a table that cannot honour this floor for every
 * column degrades to per-row cards instead of squeezing.
 */
const MIN_COLUMN_WIDTH = 12

function sumWidths(widths: readonly number[]): number {
  return widths.reduce((total, width) => total + width, 0)
}

/**
 * Allocates `available` content cells across columns from their natural
 * (unwrapped) content width. Short columns keep their full width; when space
 * runs out only the widest columns shrink, never below the readable floor.
 * Returns null when the floor cannot be honoured for every column, telling the
 * caller to fall back to a non-grid layout instead of squeezing cells.
 */
function allocateColumnWidths(
  naturalWidths: readonly number[],
  available: number,
): number[] | null {
  const naturalTotal = sumWidths(naturalWidths)
  if (naturalTotal <= available) return [...naturalWidths]

  const minWidths = naturalWidths.map((natural) => Math.min(natural, MIN_COLUMN_WIDTH))
  if (available < sumWidths(minWidths)) return null

  const widths = [...naturalWidths]
  let total = naturalTotal
  while (total > available) {
    let widest = -1
    for (let column = 0; column < widths.length; column += 1) {
      const current = widths[column] ?? 0
      if (current <= (minWidths[column] ?? 0)) continue
      if (widest === -1 || current > (widths[widest] ?? 0)) widest = column
    }
    if (widest === -1) return null
    widths[widest] = (widths[widest] ?? 0) - 1
    total -= 1
  }
  return widths
}

const TABLE_CELL_WRAP_OPTIONS = {
  breakMode: 'prose',
  trimTrailingSpaces: true,
  avoidOrphanLines: true,
} as const

function buildTableRow(
  cells: readonly (readonly MarkdownSpan[])[],
  widths: readonly number[],
  alignments: readonly TextAlign[],
  header: boolean,
): MarkdownLine[] {
  const wrapped = cells.map((cellSpans, column) => {
    const styled = header ? addStylesToSpans(cellSpans, ['tableHeader']) : cellSpans
    const width = widths[column] ?? 1
    const lines = wrapSpans(styled, width, TABLE_CELL_WRAP_OPTIONS)
    return lines.length > 0 ? lines : [EMPTY_MARKDOWN_LINE]
  })
  const height = Math.max(1, ...wrapped.map((lines) => lines.length))
  const rows: MarkdownLine[] = []
  for (let lineIndex = 0; lineIndex < height; lineIndex += 1) {
    const spans: MarkdownSpan[] = [{ text: '│ ', styles: ['tableBorder'] }]
    for (let column = 0; column < widths.length; column += 1) {
      if (column > 0) spans.push({ text: ' │ ', styles: ['tableBorder'] })
      const width = widths[column] ?? 1
      const cellLine = wrapped[column]?.[lineIndex] ?? EMPTY_MARKDOWN_LINE
      spans.push(...padCellSpans(cellLine.spans, width, alignments[column] ?? 'left'))
    }
    spans.push({ text: ' │', styles: ['tableBorder'] })
    rows.push({ spans: mergeSpans(spans) })
  }
  return rows
}

const CARD_FIELD_SEPARATOR = ' · '
const CARD_CONTINUATION_INDENT = '  '

function joinFieldSpans(
  fields: readonly (readonly MarkdownSpan[])[],
  start: number,
  end: number,
): MarkdownSpan[] {
  const spans: MarkdownSpan[] = []
  for (let index = start; index < end; index += 1) {
    if (index > start) spans.push({ text: CARD_FIELD_SEPARATOR, styles: ['tableBorder'] })
    spans.push(...(fields[index] ?? []))
  }
  return mergeSpans(spans)
}

/** Greedily starts new header lines whenever the next field would overflow. */
function packFieldRuns(
  fieldWidths: readonly number[],
  budget: number,
  indentWidth: number,
  separatorWidth: number,
): number[] | null {
  const starts = [0]
  let used = 0
  for (let index = 0; index < fieldWidths.length; index += 1) {
    const width = fieldWidths[index] ?? 0
    const continuation = starts.length > 1
    const lineBudget = continuation ? budget - indentWidth : budget
    if (used === 0) {
      if (width > lineBudget) return null
      used = width
      continue
    }
    if (used + separatorWidth + width <= lineBudget) {
      used += separatorWidth + width
      continue
    }
    if (width > budget - indentWidth) return null
    starts.push(index)
    used = width
  }
  return starts
}

/**
 * Fallback-card summary row: keeps fields joined by ` · ` and, when the row
 * would wrap, balances the split across lines at field boundaries with a
 * two-space continuation indent instead of leaving the last field alone.
 * Returns null when a single field is too wide, telling the caller to fall
 * back to generic prose wrapping.
 */
function wrapCardHeaderFields(
  fields: readonly (readonly MarkdownSpan[])[],
  width: number,
): MarkdownLine[] | null {
  if (fields.length === 0) return null
  const fieldWidths = fields.map((field) => spansWidth(field))
  const separatorWidth = displayWidth(CARD_FIELD_SEPARATOR)
  const indentWidth = displayWidth(CARD_CONTINUATION_INDENT)
  const singleWidth = sumWidths(fieldWidths) + separatorWidth * (fields.length - 1)
  if (singleWidth <= width) return [{ spans: joinFieldSpans(fields, 0, fields.length) }]
  if (fieldWidths.some((fieldWidth, index) => fieldWidth + (index === 0 ? 0 : indentWidth) > width)) return null

  const startsAtWidth = packFieldRuns(fieldWidths, width, indentWidth, separatorWidth)
  if (startsAtWidth === null) return null
  const minLines = startsAtWidth.length
  if (minLines <= 1) return null

  // Binary-search the smallest per-line budget that still needs only `minLines`
  // lines; that is the most balanced split this field order allows.
  let low = 1
  let high = width
  let starts = startsAtWidth
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = packFieldRuns(fieldWidths, mid, indentWidth, separatorWidth)
    if (candidate !== null && candidate.length <= minLines) {
      starts = candidate
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? fields.length
    const spans = joinFieldSpans(fields, start, end)
    if (index === 0) return { spans }
    return { spans: mergeSpans([{ text: CARD_CONTINUATION_INDENT, styles: [] }, ...spans]) }
  })
}

function renderTableFallback(
  header: readonly (readonly MarkdownSpan[])[],
  rows: readonly (readonly (readonly MarkdownSpan[])[])[],
  width: number,
): MarkdownLine[] {
  const rendered: MarkdownLine[] = []
  const labels = header.map((spans) => spansToPlainText(spans).trim())
  const headerFields = header.filter((cell) => cell.length > 0).map((cell) => addStylesToSpans(cell, ['tableHeader']))
  const headerLines = wrapCardHeaderFields(headerFields, width)
  if (headerLines !== null) {
    rendered.push(...headerLines)
  } else if (headerFields.length > 0) {
    const headerSpans: MarkdownSpan[] = []
    for (const field of headerFields) {
      if (headerSpans.length > 0) headerSpans.push({ text: CARD_FIELD_SEPARATOR, styles: ['tableBorder'] })
      headerSpans.push(...field)
    }
    rendered.push(...wrapSpans(headerSpans, width, TABLE_CELL_WRAP_OPTIONS))
  }
  for (const row of rows) {
    const rowLines: MarkdownLine[] = []
    for (let column = 0; column < row.length; column += 1) {
      const cell = row[column] ?? []
      const label = labels[column] ?? ''
      if (cell.length === 0) continue
      const spans: MarkdownSpan[] = []
      if (label.length > 0) spans.push({ text: `${label}：`, styles: ['tableHeader'] })
      spans.push(...cell)
      rowLines.push(...wrapSpans(spans, width, TABLE_CELL_WRAP_OPTIONS))
    }
    if (rowLines.length === 0) continue
    if (rendered.length > 0 && !isBlankLine(rendered[rendered.length - 1])) rendered.push(EMPTY_MARKDOWN_LINE)
    rendered.push(...rowLines)
  }
  return rendered.length > 0 ? rendered : [EMPTY_MARKDOWN_LINE]
}

function renderTable(
  headerCells: readonly string[],
  alignments: readonly TextAlign[],
  bodyCells: readonly (readonly string[])[],
  width: number,
): MarkdownLine[] {
  const columns = Math.max(
    headerCells.length,
    alignments.length,
    1,
    ...bodyCells.map((row) => row.length),
  )
  const pad = (cells: readonly string[]): string[] =>
    Array.from({ length: columns }, (_, column) => cells[column] ?? '')
  const aligned: TextAlign[] = Array.from({ length: columns }, (_, column) => alignments[column] ?? 'left')
  const headerSpans = pad(headerCells).map((cell) => parseInline(cell))
  const rowSpans = bodyCells.map((row) => pad(row).map((cell) => parseInline(cell)))

  const naturalWidths = Array.from({ length: columns }, (_, column) => {
    let max = 1
    for (const cell of [headerSpans[column], ...rowSpans.map((row) => row[column])]) {
      if (cell === undefined) continue
      max = Math.max(max, spansWidth(cell))
    }
    return max
  })

  const available = width - (3 * columns + 1)
  const widths = allocateColumnWidths(naturalWidths, available)
  if (widths === null) {
    return renderTableFallback(headerSpans, rowSpans, width)
  }

  const output: MarkdownLine[] = [tableBorder('┌', '┬', '┐', widths)]
  output.push(...buildTableRow(headerSpans, widths, aligned, true))
  output.push(tableBorder('├', '┼', '┤', widths))
  for (const [rowIndex, row] of rowSpans.entries()) {
    // Body rows can wrap onto several lines; a rule between them keeps the
    // boundaries of each logical row visible at a glance.
    if (rowIndex > 0) output.push(tableBorder('├', '┼', '┤', widths))
    output.push(...buildTableRow(row, widths, aligned, false))
  }
  output.push(tableBorder('└', '┴', '┘', widths))
  return output
}

// ---------------------------------------------------------------------------
// Block parser
// ---------------------------------------------------------------------------

/** Renders Markdown source to styled terminal lines at `options.width` columns. */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): MarkdownLine[] {
  const width = normalizeWidth(options.width)
  const lines = source.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n')
  while (lines.length > 0 && (lines[lines.length - 1] as string).trim().length === 0) lines.pop()

  const output: MarkdownLine[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] as string

    if (line.trim().length === 0) {
      pushBlankLine(output)
      index += 1
      continue
    }

    const fence = FENCE_OPEN_RE.exec(line)
    if (fence !== null) {
      const marker = fence[1] as string
      const lang = fence[2]
      const fenceChar = marker.startsWith('~') ? '~' : '`'
      const closing = new RegExp(`^\\s*${fenceChar === '~' ? '~' : '`'}{${marker.length},}\\s*$`)
      const codeLines: string[] = []
      index += 1
      while (index < lines.length && !closing.test(lines[index] as string)) {
        codeLines.push(lines[index] as string)
        index += 1
      }
      if (index < lines.length) index += 1
      ensureBlankBefore(output)
      output.push(...renderCodeBlock(codeLines, lang, width))
      ensureBlankBefore(output)
      continue
    }

    if (line.includes('|') && index + 1 < lines.length) {
      const alignments = parseTableAlignments(lines[index + 1] as string)
      if (alignments !== null) {
        const headerCells = splitTableCells(line)
        const bodyCells: string[][] = []
        let tableIndex = index + 2
        while (tableIndex < lines.length) {
          const candidate = lines[tableIndex] as string
          if (candidate.trim().length === 0 || !candidate.includes('|')) break
          bodyCells.push(splitTableCells(candidate))
          tableIndex += 1
        }
        index = tableIndex
        ensureBlankBefore(output)
        output.push(...renderTable(headerCells, alignments, bodyCells, width))
        ensureBlankBefore(output)
        continue
      }
    }

    const heading = HEADING_RE.exec(line)
    if (heading !== null) {
      const level = (heading[1] as string).length
      ensureBlankBefore(output)
      output.push(...renderHeading(heading[2] as string, level, width))
      ensureBlankBefore(output)
      index += 1
      continue
    }

    if (HR_RE.test(line)) {
      ensureBlankBefore(output)
      output.push(...renderHorizontalRule(width))
      ensureBlankBefore(output)
      index += 1
      continue
    }

    const quote = QUOTE_RE.exec(line)
    if (quote !== null) {
      output.push(...renderQuote(quote[1] as string, width))
      index += 1
      continue
    }

    const list = LIST_RE.exec(line)
    if (list !== null) {
      output.push(...renderListLine(list, width))
      index += 1
      continue
    }

    output.push(...renderInlineBlock(line.trim(), width, [], true))
    index += 1
  }

  while (output.length > 0 && isBlankLine(output[output.length - 1])) output.pop()
  return output.length > 0 ? output : [EMPTY_MARKDOWN_LINE]
}
