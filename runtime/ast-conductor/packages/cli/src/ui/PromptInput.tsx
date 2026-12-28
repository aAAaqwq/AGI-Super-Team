import { useMemo, type ReactElement } from 'react'
import { Box, Text, useInput, usePaste } from 'ink'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import {
  inputActionForKey,
  isCompletionCycle,
  type CompletionConfig,
  type CompletionState,
  type InputAction,
  type InputState,
} from './input-model.js'
import { layoutInput } from './input-layout.js'
import { matchKey } from './keymap.js'
import { UI_COLORS } from './theme.js'

export const DEFAULT_PROMPT = '› '
export const IDLE_PLACEHOLDER = '输入任务，/help 查看命令'

export interface PromptInputProps {
  readonly state: InputState
  readonly onAction: (action: InputAction) => void
  readonly width: number
  readonly completion?: CompletionConfig
  readonly active?: boolean
  readonly busy?: boolean
  readonly maxRows?: number
  readonly prompt?: string
  /** Shown inline on the input row whenever the draft is empty. */
  readonly placeholder?: string
  /** Prompt glyph color; defaults to the brand token. */
  readonly promptColor?: string
  /** When idle with an empty draft, `?` opens the shortcuts overlay instead of typing. */
  readonly shortcutsEnabled?: boolean | undefined
  readonly onShortcuts?: (() => void) | undefined
  /** App handles Esc centrally (cancel turn / double-press clear input). */
  readonly escapeToApp?: boolean | undefined
  /**
   * The slash menu owns ↑/↓/Tab/Enter while it is open; App handles those keys
   * and renders the menu, so PromptInput must not also act on them.
   */
  readonly slashMenuOpen?: boolean | undefined
}

const CANDIDATE_MARKER = '▸ '
const CANDIDATE_SEPARATOR_WIDTH = 2
const ELLIPSIS = '…'
const NO_MATCH_MESSAGE = '无匹配命令/角色'

/** While a turn runs the draft stays editable, but no row shows the reverse-video cursor. */
export function promptCursorActive(busy: boolean, rowIndex: number, cursorRow: number): boolean {
  return !busy && rowIndex === cursorRow
}

interface CandidateWindowItem {
  readonly label: string
  readonly active: boolean
}

interface CandidateWindow {
  readonly leading: boolean
  readonly trailing: boolean
  readonly items: readonly CandidateWindowItem[]
}

function truncateToDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  let result = ''
  let width = 0
  for (const item of segmentGraphemes(text)) {
    if (width + item.width > maxWidth) break
    result += item.text
    width += item.width
  }
  return result
}

function buildCandidateWindow(
  candidates: readonly string[],
  activeIndex: number,
  maxWidth: number,
): CandidateWindow {
  if (candidates.length === 0) return { leading: false, trailing: false, items: [] }
  const active = Math.max(0, Math.min(activeIndex, candidates.length - 1))
  const budget = Math.max(1, Math.floor(maxWidth))
  const ellipsisWidth = displayWidth(ELLIPSIS)
  const rawMarkerWidth = displayWidth(CANDIDATE_MARKER)
  const rawWidths = candidates.map((candidate) => displayWidth(candidate))
  const fullMarker = budget > rawMarkerWidth ? CANDIDATE_MARKER : ''
  const fullMarkerWidth = displayWidth(fullMarker)
  const fullCost =
    rawWidths.reduce((total, width) => total + width, 0) +
    fullMarkerWidth +
    CANDIDATE_SEPARATOR_WIDTH * (candidates.length - 1)
  if (fullCost <= budget) {
    return {
      leading: false,
      trailing: false,
      items: candidates.map((candidate, index) =>
        index === active
          ? { label: `${fullMarker}${candidate}`, active: true }
          : { label: candidate, active: false },
      ),
    }
  }
  const baseOverhead =
    (active > 0 ? ellipsisWidth + CANDIDATE_SEPARATOR_WIDTH : 0) +
    (active < candidates.length - 1 ? CANDIDATE_SEPARATOR_WIDTH + ellipsisWidth : 0)
  const marker = budget - baseOverhead > rawMarkerWidth ? CANDIDATE_MARKER : ''
  const activeTextBudget = budget - baseOverhead - displayWidth(marker)
  if (activeTextBudget < 1) {
    return {
      leading: false,
      trailing: false,
      items: [{ label: truncateToDisplayWidth(candidates[active] as string, budget), active: true }],
    }
  }
  const labels = candidates.map((candidate, index) =>
    index === active ? `${marker}${truncateToDisplayWidth(candidate, activeTextBudget)}` : candidate,
  )
  const widths = labels.map((label) => displayWidth(label))
  const rangeCost = (lo: number, hi: number): number => {
    let cost = 0
    let count = 0
    if (lo > 0) {
      cost += ellipsisWidth
      count += 1
    }
    for (let index = lo; index <= hi; index += 1) {
      cost += widths[index] ?? 0
      count += 1
    }
    if (hi < labels.length - 1) {
      cost += ellipsisWidth
      count += 1
    }
    return cost + CANDIDATE_SEPARATOR_WIDTH * Math.max(0, count - 1)
  }
  let lo = active
  let hi = active
  let preferLeft = true
  while (true) {
    const canLeft = lo > 0 && rangeCost(lo - 1, hi) <= budget
    const canRight = hi < labels.length - 1 && rangeCost(lo, hi + 1) <= budget
    if (!canLeft && !canRight) break
    if (canLeft && canRight) {
      if (preferLeft) lo -= 1
      else hi += 1
      preferLeft = !preferLeft
    } else if (canLeft) {
      lo -= 1
    } else {
      hi += 1
    }
  }
  return {
    leading: lo > 0,
    trailing: hi < labels.length - 1,
    items: labels.slice(lo, hi + 1).map((label, offset) => ({
      label,
      active: lo + offset === active,
    })),
  }
}

function CompletionHint({
  completion,
  maxWidth,
  prefix,
}: {
  readonly completion: CompletionState | undefined
  readonly maxWidth: number
  readonly prefix: string
}): ReactElement | null {
  if (completion === undefined) return null
  if (!isCompletionCycle(completion)) {
    return (
      <Text>
        <Text color={UI_COLORS.accent}>{prefix}</Text>
        <Text color={UI_COLORS.warn}>{truncateToDisplayWidth(NO_MATCH_MESSAGE, maxWidth)}</Text>
      </Text>
    )
  }
  if (completion.candidates.length === 0) return null
  const window = buildCandidateWindow(completion.candidates, completion.index, maxWidth)
  return (
    <Text>
      <Text color={UI_COLORS.accent}>{prefix}</Text>
      {window.leading ? (
        <Text>
          <Text color={UI_COLORS.secondary}>{ELLIPSIS}</Text>
          {'  '}
        </Text>
      ) : null}
      {window.items.map((item, index) => (
        <Text key={`${index}-${item.label}`}>
          {index > 0 ? '  ' : ''}
          {item.active ? <Text inverse>{item.label}</Text> : <Text color={UI_COLORS.secondary}>{item.label}</Text>}
        </Text>
      ))}
      {window.trailing ? (
        <Text>
          {'  '}
          <Text color={UI_COLORS.secondary}>{ELLIPSIS}</Text>
        </Text>
      ) : null}
    </Text>
  )
}

function splitFirstGrapheme(text: string): [string, string] {
  const first = segmentGraphemes(text)[0]
  if (first === undefined) return ['', '']
  return [first.text, text.slice(first.end)]
}

function splitLastGrapheme(text: string): [string, string] {
  const segments = segmentGraphemes(text)
  const last = segments[segments.length - 1]
  if (last === undefined) return ['', '']
  return [text.slice(0, last.start), last.text]
}

function PromptRow({
  row,
  cursor,
  prefix,
  prefixColor,
  maxWidth,
  dimmed = false,
}: {
  readonly row: { readonly text: string; readonly width: number }
  readonly cursor: { readonly active: boolean; readonly offset: number }
  readonly prefix: string
  readonly prefixColor: string
  readonly maxWidth: number
  readonly dimmed?: boolean
}): ReactElement {
  if (!cursor.active) {
    return (
      <Text dimColor={dimmed}>
        <Text color={prefixColor}>{prefix}</Text>
        {row.text}
      </Text>
    )
  }
  const before = row.text.slice(0, cursor.offset)
  const after = row.text.slice(cursor.offset)

  // When the cursor sits at the end of an exactly-full row, highlight the last
  // grapheme instead of appending a block past the terminal width.
  if (after.length === 0 && row.width >= maxWidth && before.length > 0) {
    const [head, tail] = splitLastGrapheme(before)
    return (
      <Text>
        <Text color={prefixColor}>{prefix}</Text>
        {head}
        <Text inverse>{tail}</Text>
      </Text>
    )
  }

  const [cursorGrapheme, rest] = splitFirstGrapheme(after)
  return (
    <Text>
      <Text color={prefixColor}>{prefix}</Text>
      {before}
      <Text inverse>{cursorGrapheme.length > 0 ? cursorGrapheme : ' '}</Text>
      {rest}
    </Text>
  )
}

export function PromptInput({
  state,
  onAction,
  width,
  completion,
  active = true,
  busy = false,
  maxRows,
  prompt = DEFAULT_PROMPT,
  placeholder = IDLE_PLACEHOLDER,
  promptColor,
  shortcutsEnabled = false,
  onShortcuts,
  escapeToApp = false,
  slashMenuOpen = false,
}: PromptInputProps): ReactElement {
  const promptWidth = displayWidth(prompt)
  const wrapWidth = Math.max(1, width - promptWidth)
  const continuation = ' '.repeat(promptWidth)
  const resolvedPromptColor = promptColor ?? (busy ? UI_COLORS.secondary : UI_COLORS.brand)

  useInput(
    (input, key) => {
      if (escapeToApp && key.escape === true) return
      if (slashMenuOpen) {
        // App owns the menu navigation/accept keys; keep text editing and
        // Shift/Alt+Enter (newline, closes the menu via whitespace) here.
        if (key.upArrow === true || key.downArrow === true) return
        if (key.tab === true && key.shift !== true) return
        if (key.return === true && key.shift !== true && key.meta !== true) return
      }
      if (shortcutsEnabled && onShortcuts !== undefined && matchKey(input, key)?.id === 'app:shortcuts') {
        onShortcuts()
        return
      }
      const action = inputActionForKey(input, key, completion, wrapWidth)
      if (action === null) return
      // Type-ahead stays editable while a turn runs, but Enter must not submit
      // or clear the draft: App rejects busy submissions after the fact.
      if (busy && action.type === 'enter') return
      onAction(action)
    },
    { isActive: active },
  )
  usePaste(
    (text) => {
      onAction({ type: 'insert', text })
    },
    { isActive: active },
  )

  const layout = useMemo(
    () => layoutInput(state.value, state.cursor, wrapWidth, maxRows !== undefined ? { maxRows } : {}),
    [state.value, state.cursor, wrapWidth, maxRows],
  )
  const showPlaceholder = state.value.length === 0 && state.completion === undefined

  return (
    <Box flexDirection="column">
      {showPlaceholder ? (
        <Text>
          <Text color={resolvedPromptColor}>{prompt}</Text>
          <Text color={UI_COLORS.secondary} dimColor={busy}>
            {truncateToDisplayWidth(placeholder, wrapWidth)}
          </Text>
        </Text>
      ) : (
        layout.rows.map((row, index) => (
          <PromptRow
            key={index}
            row={row}
            cursor={{
              active: promptCursorActive(busy, index, layout.cursorRow),
              offset: index === layout.cursorRow ? layout.cursorOffsetInRow : 0,
            }}
            prefix={index === 0 ? prompt : continuation}
            prefixColor={resolvedPromptColor}
            maxWidth={wrapWidth}
            dimmed={busy}
          />
        ))
      )}
      {slashMenuOpen ? null : (
        <CompletionHint completion={state.completion} maxWidth={wrapWidth} prefix={continuation} />
      )}
    </Box>
  )
}
