import { segmentGraphemes } from '../render/width.js'

/**
 * Pure layout for the multi-line input box. Wraps by display cells (CJK and
 * emoji are two cells, grapheme clusters stay intact) and reports the cursor's
 * row/column so the Ink component can render an inverse block without guessing.
 */

export interface InputLayoutRow {
  readonly text: string
  /** UTF-16 offset of the first grapheme in `value`. */
  readonly start: number
  /** UTF-16 offset just past the last grapheme in `value`. */
  readonly end: number
  /** Display width of `text`. */
  readonly width: number
}

export interface InputLayout {
  readonly rows: readonly InputLayoutRow[]
  readonly cursorRow: number
  readonly cursorCol: number
  /** UTF-16 offset of the cursor relative to the start of its row's `text`. */
  readonly cursorOffsetInRow: number
}

export interface InputLayoutOptions {
  /** Caps visible rows (scrolling keeps the cursor in view). */
  readonly maxRows?: number
}

interface MutableRow {
  text: string
  start: number
  end: number
  width: number
}

function isNewlineGrapheme(grapheme: string): boolean {
  return grapheme === '\n' || grapheme === '\r\n' || grapheme === '\r'
}

function clampCursor(value: string, cursor: number, segments: ReturnType<typeof segmentGraphemes>): number {
  if (!Number.isFinite(cursor) || cursor <= 0) return 0
  if (cursor >= value.length) return value.length
  for (const segment of segments) {
    if (segment.start === cursor) return cursor
    if (cursor > segment.start && cursor < segment.end) return segment.start
  }
  return value.length
}

export function layoutInput(
  value: string,
  cursor: number,
  width: number,
  options: InputLayoutOptions = {},
): InputLayout {
  const maxWidth = Math.max(1, Math.floor(width))
  const segments = segmentGraphemes(value)
  const targetCursor = clampCursor(value, cursor, segments)

  const rows: MutableRow[] = []
  let row: MutableRow = { text: '', start: 0, end: 0, width: 0 }
  let cursorRow = 0
  let cursorCol = 0
  let cursorOffsetInRow = 0
  let cursorSet = false

  const recordCursor = (): void => {
    cursorRow = rows.length
    cursorCol = row.width
    cursorOffsetInRow = row.text.length
    cursorSet = true
  }
  const pushRow = (): void => {
    rows.push(row)
  }

  for (const segment of segments) {
    if (isNewlineGrapheme(segment.text)) {
      if (!cursorSet && targetCursor === segment.start) recordCursor()
      pushRow()
      row = { text: '', start: segment.end, end: segment.end, width: 0 }
      if (!cursorSet && targetCursor === segment.end) recordCursor()
      continue
    }
    if (segment.width > 0 && row.width > 0 && row.width + segment.width > maxWidth) {
      pushRow()
      row = { text: '', start: segment.start, end: segment.start, width: 0 }
    }
    if (!cursorSet && targetCursor === segment.start) recordCursor()
    row.text += segment.text
    row.end = segment.end
    row.width += segment.width
  }

  if (!cursorSet) {
    if (row.width >= maxWidth && row.text.length > 0) {
      pushRow()
      row = { text: '', start: value.length, end: value.length, width: 0 }
    }
    recordCursor()
  }
  pushRow()

  let visibleRows = rows
  let visibleCursorRow = cursorRow
  const maxRows = options.maxRows
  if (maxRows !== undefined && maxRows >= 1 && rows.length > maxRows) {
    const start = Math.max(0, Math.min(cursorRow - maxRows + 1, rows.length - maxRows))
    visibleRows = rows.slice(start, start + maxRows)
    visibleCursorRow = cursorRow - start
  }

  return {
    rows: visibleRows.map((item) => ({ text: item.text, start: item.start, end: item.end, width: item.width })),
    cursorRow: visibleCursorRow,
    cursorCol,
    cursorOffsetInRow,
  }
}

export function moveCursorVertically(
  value: string,
  cursor: number,
  direction: 'up' | 'down',
  width: number,
): number | null {
  const layout = layoutInput(value, cursor, width)
  const targetRow = layout.rows[layout.cursorRow + (direction === 'up' ? -1 : 1)]
  if (targetRow === undefined) return null
  return offsetAtDisplayColumn(targetRow, layout.cursorCol)
}

function offsetAtDisplayColumn(row: InputLayoutRow, column: number): number {
  let width = 0
  let offset = row.start
  for (const segment of segmentGraphemes(row.text)) {
    if (width + segment.width > column) break
    width += segment.width
    offset = row.start + segment.end
  }
  return offset
}
