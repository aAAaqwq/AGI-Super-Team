import { wrapDisplayLines } from '../render/chat.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'

/**
 * Pure Ctrl+R incremental history search over submitted user messages.
 * Matches are ordered newest-first so index 0 is the most recent match and
 * cycling moves toward older entries.
 */

export const HISTORY_SEARCH_LABEL = '历史搜索：'
export const HISTORY_SEARCH_CURSOR = '▏'
export const HISTORY_SEARCH_NO_HISTORY = '  没有可搜索的历史'
export const HISTORY_SEARCH_NO_MATCH = '  无匹配消息'
export const HISTORY_SEARCH_PREVIEW_MAX_LINES = 4

export interface HistorySearchState {
  readonly query: string
  /** Indices into the chronological history array, newest match first. */
  readonly matches: readonly number[]
  readonly matchIndex: number
}

export type HistorySearchLineKind = 'query' | 'match' | 'hint'

export interface HistorySearchLine {
  readonly kind: HistorySearchLineKind
  readonly text: string
}

export interface HistorySearchQueryParts {
  readonly prefix: string
  readonly query: string
  readonly cursor: string
}

function normalizeColumns(columns: number): number {
  if (!Number.isFinite(columns) || columns <= 0) return 80
  return Math.max(1, Math.floor(columns))
}

function truncateRight(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  let kept = ''
  let width = 0
  for (const segment of segmentGraphemes(text)) {
    if (width + segment.width > budget) break
    kept += segment.text
    width += segment.width
  }
  return `${kept}…`
}

function truncateLeft(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  const segments = segmentGraphemes(text)
  let kept = ''
  let width = 1
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!
    if (width + segment.width > maxWidth) break
    kept = segment.text + kept
    width += segment.width
  }
  return `…${kept}`
}

export function matchHistory(history: readonly string[], query: string): number[] {
  const needle = query.toLowerCase()
  const matches: number[] = []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index] as string
    if (needle.length === 0 || entry.toLowerCase().includes(needle)) matches.push(index)
  }
  return matches
}

function stateForQuery(history: readonly string[], query: string): HistorySearchState {
  const matches = matchHistory(history, query)
  return { query, matches, matchIndex: 0 }
}

export function createHistorySearch(history: readonly string[]): HistorySearchState {
  return stateForQuery(history, '')
}

export function updateHistorySearchQuery(
  state: HistorySearchState,
  history: readonly string[],
  text: string,
): HistorySearchState {
  const sanitized = text.replace(/[\r\n]+/g, ' ')
  if (sanitized.length === 0) return state
  return stateForQuery(history, state.query + sanitized)
}

export function backspaceHistorySearchQuery(
  state: HistorySearchState,
  history: readonly string[],
): HistorySearchState {
  const segments = segmentGraphemes(state.query)
  const last = segments[segments.length - 1]
  if (last === undefined) return state
  return stateForQuery(history, state.query.slice(0, last.start))
}

/** Ctrl+R again: move to the next older match, wrapping at the oldest. */
export function cycleHistorySearchOlder(
  state: HistorySearchState,
  _history: readonly string[],
): HistorySearchState {
  if (state.matches.length === 0) return state
  return { ...state, matchIndex: (state.matchIndex + 1) % state.matches.length }
}

export function currentHistorySearchMatch(
  state: HistorySearchState,
  history: readonly string[],
): string | undefined {
  const historyIndex = state.matches[state.matchIndex]
  if (historyIndex === undefined) return undefined
  return history[historyIndex]
}

export function historySearchQueryParts(state: HistorySearchState, columns: number): HistorySearchQueryParts {
  const width = normalizeColumns(columns)
  const prefix = HISTORY_SEARCH_LABEL
  const cursor = ` ${HISTORY_SEARCH_CURSOR}`
  const reserved = displayWidth(prefix) + displayWidth(cursor)
  if (width <= reserved) {
    return { prefix: truncateRight(prefix, width), query: '', cursor: '' }
  }
  return { prefix, query: truncateLeft(state.query, width - reserved), cursor }
}

export function historySearchQueryLine(state: HistorySearchState, columns: number): string {
  const parts = historySearchQueryParts(state, columns)
  return `${parts.prefix}${parts.query}${parts.cursor}`
}

export function buildHistorySearchLines(
  state: HistorySearchState,
  history: readonly string[],
  columns: number,
): HistorySearchLine[] {
  const width = normalizeColumns(columns)
  const lines: HistorySearchLine[] = [
    { kind: 'query', text: historySearchQueryLine(state, width) },
  ]
  if (history.length === 0) {
    lines.push({ kind: 'hint', text: truncateRight(HISTORY_SEARCH_NO_HISTORY, width) })
    return lines
  }
  const match = currentHistorySearchMatch(state, history)
  if (match === undefined || state.matches.length === 0) {
    lines.push({ kind: 'hint', text: truncateRight(HISTORY_SEARCH_NO_MATCH, width) })
    return lines
  }
  // A ratio prefix replaces the `›` glyph so previews are never mistaken for
  // submitted user messages.
  const prefix = `  ${state.matchIndex + 1}/${state.matches.length}  `
  const prefixWidth = displayWidth(prefix)
  const normalized = match.replace(/\s+/g, ' ').trim()
  const body = normalized.length > 0 ? normalized : '(空消息)'
  const firstBudget = Math.max(8, width - prefixWidth)
  const chunks = wrapDisplayLines(body, firstBudget)
  const shown = chunks.slice(0, HISTORY_SEARCH_PREVIEW_MAX_LINES)
  const truncated = chunks.length > shown.length
  if (truncated) {
    const lastIndex = shown.length - 1
    shown[lastIndex] = truncateRight(`${shown[lastIndex]}…`, Math.max(1, width - prefixWidth))
  }
  const continuation = ' '.repeat(prefixWidth)
  lines.push({ kind: 'match', text: truncateRight(`${prefix}${shown[0] ?? ''}`, width) })
  for (const piece of shown.slice(1)) {
    lines.push({ kind: 'match', text: truncateRight(`${continuation}${piece}`, width) })
  }
  return lines
}
