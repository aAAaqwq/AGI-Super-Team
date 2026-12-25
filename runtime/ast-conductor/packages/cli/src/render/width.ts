import stringWidth from 'string-width'

/**
 * Display-width primitives shared by the input box and the Markdown renderer.
 * Terminals measure columns in cells, not UTF-16 code units: CJK characters and
 * most emoji occupy two cells, and composed emoji sequences (ZWJ, variation
 * selectors) must move/delete as one grapheme cluster.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export interface GraphemeSegment {
  readonly text: string
  /** UTF-16 offset of the first code unit. */
  readonly start: number
  /** UTF-16 offset just past the last code unit. */
  readonly end: number
  /** Terminal cell width (string-width). */
  readonly width: number
}

/** Visual width in terminal cells. ANSI escapes are stripped by string-width. */
export function displayWidth(text: string): number {
  return stringWidth(text)
}

export function segmentGraphemes(text: string): GraphemeSegment[] {
  const result: GraphemeSegment[] = []
  for (const part of segmenter.segment(text)) {
    result.push({
      text: part.segment,
      start: part.index,
      end: part.index + part.segment.length,
      width: displayWidth(part.segment),
    })
  }
  return result
}
