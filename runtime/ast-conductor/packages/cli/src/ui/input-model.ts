import { segmentGraphemes } from '../render/width.js'
import { moveCursorVertically } from './input-layout.js'

/**
 * Pure input-box state machine for the chat prompt. All cursor movement,
 * deletion, history, completion and submission decisions live here so they can
 * be unit-tested without a TTY; PromptInput only maps Ink keys to actions.
 *
 * Cursor is a UTF-16 offset that always sits on a grapheme-cluster boundary.
 */

export interface CompletionConfig {
  readonly commands: readonly string[]
  /** Argument completions keyed by command name without the leading slash. */
  readonly argCompletions?: Readonly<Record<string, readonly string[]>> | undefined
}

export interface CompletionCycle {
  readonly start: number
  readonly candidates: readonly string[]
  readonly index: number
}

export interface CompletionNoMatch {
  readonly noMatch: true
}

export type CompletionState = CompletionCycle | CompletionNoMatch

export function isCompletionCycle(value: CompletionState | undefined): value is CompletionCycle {
  return value !== undefined && 'candidates' in value
}

export interface InputState {
  readonly value: string
  readonly cursor: number
  readonly history: readonly string[]
  readonly historyIndex: number | null
  readonly draft: string
  readonly completion?: CompletionState | undefined
}

export type InputAction =
  | { readonly type: 'insert'; readonly text: string }
  | { readonly type: 'backspace' }
  | { readonly type: 'delete' }
  | { readonly type: 'delete-word' }
  | { readonly type: 'clear' }
  | { readonly type: 'left' }
  | { readonly type: 'right' }
  | { readonly type: 'word-left' }
  | { readonly type: 'word-right' }
  | { readonly type: 'home' }
  | { readonly type: 'end' }
  | { readonly type: 'up'; readonly width?: number | undefined }
  | { readonly type: 'down'; readonly width?: number | undefined }
  | { readonly type: 'newline' }
  | { readonly type: 'enter' }
  | { readonly type: 'tab'; readonly completion: CompletionConfig }
  | {
      /** Replaces the token at the cursor (menu selection / completion). */
      readonly type: 'complete'
      readonly replacement: string
      /** Optional pinned candidate list for continued Tab cycling. */
      readonly candidates?: readonly string[] | undefined
      readonly index?: number | undefined
    }
  | { readonly type: 'submit-value'; readonly value: string }
  | { readonly type: 'escape' }

export interface InputEffect {
  readonly type: 'submit'
  readonly value: string
}

export interface InputTransition {
  readonly state: InputState
  readonly effect?: InputEffect | undefined
}

export interface InputKey {
  readonly upArrow?: boolean
  readonly downArrow?: boolean
  readonly leftArrow?: boolean
  readonly rightArrow?: boolean
  readonly home?: boolean
  readonly end?: boolean
  readonly return?: boolean
  readonly escape?: boolean
  readonly ctrl?: boolean
  readonly shift?: boolean
  readonly meta?: boolean
  readonly tab?: boolean
  readonly backspace?: boolean
  readonly delete?: boolean
}

export interface CompletionMatch {
  readonly start: number
  readonly end: number
  readonly token: string
  readonly candidates: readonly string[]
}

const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u

export function createInputState(
  options: { readonly initialValue?: string; readonly history?: readonly string[] } = {},
): InputState {
  const value = options.initialValue ?? ''
  return {
    value,
    cursor: value.length,
    history: [...(options.history ?? [])],
    historyIndex: null,
    draft: '',
  }
}

function normalizeInsertText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function prevGraphemeBoundary(value: string, cursor: number): number {
  const segments = segmentGraphemes(value)
  let previous = 0
  for (const segment of segments) {
    if (segment.end >= cursor) return segment.start
    previous = segment.end
  }
  return Math.min(previous, cursor)
}

function nextGraphemeBoundary(value: string, cursor: number): number {
  const segments = segmentGraphemes(value)
  for (const segment of segments) {
    if (segment.end > cursor) return segment.end
  }
  return value.length
}

function isWordGrapheme(grapheme: string): boolean {
  return WORD_CHAR_RE.test(grapheme)
}

function cursorSegmentIndex(segments: ReturnType<typeof segmentGraphemes>, cursor: number): number {
  for (let index = 0; index < segments.length; index += 1) {
    if ((segments[index]?.start ?? 0) >= cursor) return index
  }
  return segments.length
}

function wordBoundaryLeft(value: string, cursor: number): number {
  const segments = segmentGraphemes(value)
  let index = cursorSegmentIndex(segments, cursor)
  while (index > 0 && !isWordGrapheme(segments[index - 1]!.text)) index -= 1
  while (index > 0 && isWordGrapheme(segments[index - 1]!.text)) index -= 1
  return segments[index]?.start ?? value.length
}

function wordBoundaryRight(value: string, cursor: number): number {
  const segments = segmentGraphemes(value)
  let index = cursorSegmentIndex(segments, cursor)
  while (index < segments.length && !isWordGrapheme(segments[index]!.text)) index += 1
  while (index < segments.length && isWordGrapheme(segments[index]!.text)) index += 1
  return segments[index]?.start ?? value.length
}

function lineStart(value: string, cursor: number): number {
  if (cursor <= 0) return 0
  const newline = value.lastIndexOf('\n', cursor - 1)
  return newline === -1 ? 0 : newline + 1
}

function lineEnd(value: string, cursor: number): number {
  const newline = value.indexOf('\n', cursor)
  return newline === -1 ? value.length : newline
}

function clearCompletion(state: InputState): InputState {
  return state.completion === undefined ? state : { ...state, completion: undefined }
}

function applyEdit(state: InputState, value: string, cursor: number): InputState {
  return {
    value,
    cursor,
    history: state.history,
    historyIndex: null,
    draft: '',
    completion: undefined,
  }
}

function insertText(state: InputState, rawText: string): InputState {
  const text = normalizeInsertText(rawText)
  if (text.length === 0) return clearCompletion(state)
  const value = `${state.value.slice(0, state.cursor)}${text}${state.value.slice(state.cursor)}`
  return applyEdit(state, value, state.cursor + text.length)
}

export function tokenRangeAt(value: string, cursor: number): { start: number; end: number; token: string } {
  let start = Math.min(cursor, value.length)
  while (start > 0 && !/\s/.test(value[start - 1] as string)) start -= 1
  let end = Math.min(cursor, value.length)
  while (end < value.length && !/\s/.test(value[end] as string)) end += 1
  return { start, end, token: value.slice(start, cursor) }
}

/**
 * Candidates are computed from the token before the cursor. Slash commands
 * complete at the first token; `/agent <role>` and `/ask <role>` complete the
 * first argument from the caller-supplied argCompletions (role ids in chat).
 */
export function getCompletionCandidates(
  value: string,
  cursor: number,
  config: CompletionConfig,
): CompletionMatch {
  const range = tokenRangeAt(value, cursor)
  if (range.token.startsWith('/') && range.start === 0) {
    const prefix = range.token.toLowerCase()
    const candidates = config.commands.filter((command) => command.toLowerCase().startsWith(prefix))
    return { ...range, candidates }
  }
  const before = value.slice(0, range.start).trim()
  if (!/^\/[A-Za-z0-9_-]+$/.test(before)) return { ...range, candidates: [] }
  const command = before.slice(1).toLowerCase()
  const argCandidates = config.argCompletions?.[command]
  if (argCandidates === undefined) return { ...range, candidates: [] }
  const prefix = range.token.toLowerCase()
  const candidates = argCandidates.filter((candidate) => candidate.toLowerCase().startsWith(prefix))
  return { ...range, candidates }
}

function replaceToken(
  state: InputState,
  start: number,
  end: number,
  replacement: string,
): InputState {
  const value = `${state.value.slice(0, start)}${replacement}${state.value.slice(end)}`
  return applyEdit(state, value, start + replacement.length)
}

function applyTab(state: InputState, config: CompletionConfig): InputState {
  const match = getCompletionCandidates(state.value, state.cursor, config)
  const cycle = isCompletionCycle(state.completion) ? state.completion : undefined
  const active = cycle !== undefined ? cycle.candidates[cycle.index] : undefined
  // After the first Tab the token equals the selected candidate, so a fresh
  // prefix filter would collapse to one item; reuse the stored cycle instead.
  if (cycle !== undefined && active !== undefined && cycle.start === match.start && match.token.toLowerCase() === active.toLowerCase()) {
    const nextIndex = (cycle.index + 1) % cycle.candidates.length
    const candidate = cycle.candidates[nextIndex] as string
    const next = replaceToken(state, match.start, match.end, candidate)
    return { ...next, completion: { start: match.start, candidates: cycle.candidates, index: nextIndex } }
  }
  const first = match.candidates[0]
  if (first === undefined) return { ...state, completion: { noMatch: true } }
  const next = replaceToken(state, match.start, match.end, first)
  return { ...next, completion: { start: match.start, candidates: match.candidates, index: 0 } }
}

function historyUp(state: InputState): InputState {
  if (state.history.length === 0) return clearCompletion(state)
  let index: number
  let draft = state.draft
  if (state.historyIndex === null) {
    draft = state.value
    index = state.history.length - 1
  } else if (state.historyIndex > 0) {
    index = state.historyIndex - 1
  } else {
    return clearCompletion(state)
  }
  const value = state.history[index] as string
  return { ...state, value, cursor: value.length, historyIndex: index, draft, completion: undefined }
}

function historyDown(state: InputState): InputState {
  if (state.historyIndex === null) return clearCompletion(state)
  if (state.historyIndex < state.history.length - 1) {
    const index = state.historyIndex + 1
    const value = state.history[index] as string
    return { ...state, value, cursor: value.length, historyIndex: index, completion: undefined }
  }
  return {
    ...state,
    value: state.draft,
    cursor: state.draft.length,
    historyIndex: null,
    draft: '',
    completion: undefined,
  }
}

function moveVertically(state: InputState, direction: 'up' | 'down', width: number | undefined): InputState | null {
  const cursor = moveCursorVertically(
    state.value,
    state.cursor,
    direction,
    width ?? Number.POSITIVE_INFINITY,
  )
  return cursor === null ? null : { ...clearCompletion(state), cursor }
}

function submitValue(state: InputState, value: string): InputTransition {
  let history = state.history
  if (value.trim().length > 0) {
    const last = history[history.length - 1]
    if (last !== value) history = [...history, value]
  }
  return {
    state: { value: '', cursor: 0, history, historyIndex: null, draft: '', completion: undefined },
    effect: { type: 'submit', value },
  }
}

function completeToken(state: InputState, action: Extract<InputAction, { type: 'complete' }>): InputState {
  const range = tokenRangeAt(state.value, state.cursor)
  const next = replaceToken(state, range.start, range.end, action.replacement)
  const candidates = action.candidates
  if (candidates === undefined || candidates.length === 0) return next
  const index = action.index ?? 0
  return {
    ...next,
    completion: {
      start: range.start,
      candidates,
      index: Math.max(0, Math.min(candidates.length - 1, index)),
    },
  }
}

export function reduceInput(state: InputState, action: InputAction): InputTransition {
  switch (action.type) {
    case 'insert':
      return { state: insertText(state, action.text) }
    case 'backspace': {
      if (state.cursor <= 0) return { state: clearCompletion(state) }
      const previous = prevGraphemeBoundary(state.value, state.cursor)
      const value = `${state.value.slice(0, previous)}${state.value.slice(state.cursor)}`
      return { state: applyEdit(state, value, previous) }
    }
    case 'delete': {
      if (state.cursor >= state.value.length) return { state: clearCompletion(state) }
      const next = nextGraphemeBoundary(state.value, state.cursor)
      const value = `${state.value.slice(0, state.cursor)}${state.value.slice(next)}`
      return { state: applyEdit(state, value, state.cursor) }
    }
    case 'delete-word': {
      if (state.cursor <= 0) return { state: clearCompletion(state) }
      const start = wordBoundaryLeft(state.value, state.cursor)
      if (start === state.cursor) return { state: clearCompletion(state) }
      const value = `${state.value.slice(0, start)}${state.value.slice(state.cursor)}`
      return { state: applyEdit(state, value, start) }
    }
    case 'clear':
      return { state: applyEdit(state, '', 0) }
    case 'left': {
      const cursor = prevGraphemeBoundary(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'right': {
      const cursor = nextGraphemeBoundary(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'word-left': {
      const cursor = wordBoundaryLeft(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'word-right': {
      const cursor = wordBoundaryRight(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'home': {
      const cursor = lineStart(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'end': {
      const cursor = lineEnd(state.value, state.cursor)
      return { state: { ...clearCompletion(state), cursor } }
    }
    case 'up':
      return { state: moveVertically(state, 'up', action.width) ?? historyUp(state) }
    case 'down':
      return { state: moveVertically(state, 'down', action.width) ?? historyDown(state) }
    case 'newline':
      return { state: insertText(clearCompletion(state), '\n') }
    case 'enter': {
      if (state.cursor === state.value.length && state.value.endsWith('\\')) {
        const value = `${state.value.slice(0, -1)}\n`
        return { state: applyEdit(state, value, value.length) }
      }
      return submitValue(state, state.value)
    }
    case 'tab':
      return { state: applyTab(state, action.completion) }
    case 'complete':
      return { state: completeToken(state, action) }
    case 'submit-value':
      return submitValue(state, action.value)
    case 'escape':
      return { state: clearCompletion(state) }
  }
}

export function inputActionForKey(
  input: string,
  key: InputKey,
  completion: CompletionConfig = { commands: [] },
  width?: number,
): InputAction | null {
  if (key.ctrl === true) {
    const control = input.toLowerCase()
    if (control === 'u') return { type: 'clear' }
    if (control === 'a') return { type: 'home' }
    if (control === 'e') return { type: 'end' }
    if (control === 'w') return { type: 'delete-word' }
    return null
  }
  if (key.return === true) {
    // Kitty-capable terminals report Shift+Enter; many macOS terminals send
    // Option+Enter as meta+return. Both insert a newline.
    if (key.shift === true || key.meta === true) return { type: 'newline' }
    return { type: 'enter' }
  }
  if (key.tab === true) return key.shift === true ? null : { type: 'tab', completion }
  if (key.backspace === true) return { type: 'backspace' }
  if (key.delete === true) return { type: 'delete' }
  if (key.leftArrow === true) return key.meta === true ? { type: 'word-left' } : { type: 'left' }
  if (key.rightArrow === true) return key.meta === true ? { type: 'word-right' } : { type: 'right' }
  if (key.home === true) return { type: 'home' }
  if (key.end === true) return { type: 'end' }
  if (key.upArrow === true) return width === undefined ? { type: 'up' } : { type: 'up', width }
  if (key.downArrow === true) return width === undefined ? { type: 'down' } : { type: 'down', width }
  if (key.escape === true) return { type: 'escape' }
  if (key.meta === true) return null
  if (input.length > 0) return { type: 'insert', text: input }
  return null
}
