import {
  commandUsage,
  commandsInGroup,
  type ChatCommandGroup,
  type CommandMetadata,
} from '../commands/chat-commands.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import {
  getCompletionCandidates,
  isCompletionCycle,
  type CompletionConfig,
  type InputState,
} from './input-model.js'

/**
 * Slash-command candidate menu shown while the draft is a bare `/command`
 * token. Filtering goes through the same getCompletionCandidates() path as
 * Tab completion, and every row is derived from COMMAND_METADATA so the menu,
 * `/help` and Tab completion can never disagree about a command.
 */

export const SLASH_MENU_MAX_ROWS = 6
export const SLASH_MENU_NO_MATCH = '无匹配命令'

export interface SlashMenuEntry {
  readonly metadata: CommandMetadata
  readonly name: string
  /** `commandUsage(entry)`, e.g. `/agent [id|序号]`. */
  readonly usage: string
  readonly description: string
  readonly group: ChatCommandGroup
}

export interface SlashMenuModel {
  readonly visible: boolean
  readonly entries: readonly SlashMenuEntry[]
  readonly defaultIndex: number
  /** Changes whenever the candidate set or completion cycle changes. */
  readonly key: string
}

export interface SlashMenuSelection {
  readonly key: string
  readonly index: number
}

export interface SlashMenuLine {
  readonly kind: 'command' | 'no-match'
  /** Full plain row, width-safe for the terminal columns it was built for. */
  readonly text: string
  readonly selected: boolean
  readonly marker?: string | undefined
  readonly usage?: string | undefined
  /** Usage padded to the shared description column so rows align. */
  readonly paddedUsage?: string | undefined
  readonly description?: string | undefined
}

export interface SlashMenuOptions {
  /** True after Esc dismissed the menu for the current draft. */
  readonly dismissed?: boolean | undefined
}

const EMPTY_MODEL: SlashMenuModel = {
  visible: false,
  entries: [],
  defaultIndex: 0,
  key: '',
}

/**
 * The menu only opens for a single token starting with `/`: whitespace (arg
 * typing, pasted blocks, multiline drafts) or IME-committed text that no longer
 * looks like a command token leaves the normal prompt untouched.
 */
export function isSlashMenuEligible(value: string): boolean {
  return value.length > 0 && value.startsWith('/') && !/\s/.test(value)
}

export function buildSlashMenu(
  state: InputState,
  completion: CompletionConfig,
  options: SlashMenuOptions = {},
): SlashMenuModel {
  const { value, completion: completionState } = state
  if (options.dismissed === true || !isSlashMenuEligible(value)) return EMPTY_MODEL

  // A Tab completion pins the full candidate list (the input now equals the
  // first candidate); keep using that list so repeated Tab and ↑/↓ can still
  // reach every match.
  const cycle =
    isCompletionCycle(completionState) && completionState.start === 0 ? completionState : undefined
  if (cycle === undefined && completionState !== undefined && !isCompletionCycle(completionState)) {
    // Tab on an unknown command reports no-match through the inline hint;
    // let that hint own the feedback until the next edit.
    return EMPTY_MODEL
  }

  const names =
    cycle !== undefined && cycle.candidates.length > 0
      ? cycle.candidates
      : getCompletionCandidates(value, value.length, completion).candidates
  const wanted = new Set(names.map((name) => name.toLowerCase()))
  const entries: SlashMenuEntry[] = []
  for (const group of commandsInGroup()) {
    for (const metadata of group.commands) {
      if (!wanted.has(metadata.name.toLowerCase())) continue
      entries.push({
        metadata,
        name: metadata.name,
        usage: commandUsage(metadata),
        description: metadata.description,
        group: metadata.group,
      })
    }
  }
  let defaultIndex = 0
  if (cycle !== undefined) {
    const activeName = cycle.candidates[cycle.index]?.toLowerCase()
    if (activeName !== undefined) {
      const found = entries.findIndex((entry) => entry.name.toLowerCase() === activeName)
      if (found >= 0) defaultIndex = found
    }
  }
  const key =
    cycle !== undefined
      ? `cycle:${cycle.candidates.join('\u0000')}:${cycle.index}:${entries.map((entry) => entry.name).join(',')}`
      : `prefix:${value.toLowerCase()}:${entries.map((entry) => entry.name).join(',')}`
  return { visible: true, entries, defaultIndex, key }
}

export function resolveSlashMenuSelection(
  model: SlashMenuModel,
  selection: SlashMenuSelection | undefined,
): number {
  if (model.entries.length === 0) return 0
  const raw =
    selection !== undefined && selection.key === model.key ? selection.index : model.defaultIndex
  return Math.max(0, Math.min(model.entries.length - 1, raw))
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

const BRACKET_PAIRS: Readonly<Record<string, string>> = {
  '（': '）',
  '(': ')',
  '「': '」',
  '『': '』',
  '【': '】',
  '[': ']',
  '《': '》',
}

/** Finds the first unmatched opening bracket in `text`, if any. */
function firstUnclosedOpener(text: string): number {
  const stack: Array<{ readonly index: number; readonly close: string }> = []
  let displayIndex = 0
  for (const segment of segmentGraphemes(text)) {
    const close = BRACKET_PAIRS[segment.text]
    if (close !== undefined) {
      stack.push({ index: displayIndex, close })
    } else if (stack.length > 0 && stack[stack.length - 1]?.close === segment.text) {
      stack.pop()
    }
    displayIndex += segment.width
  }
  return stack[0]?.index ?? -1
}

function cutDescription(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  let kept = ''
  let used = 0
  for (const segment of segmentGraphemes(text)) {
    if (used + segment.width > budget) break
    kept += segment.text
    used += segment.width
  }
  // Never leave an opening bracket hanging (or an unclosed bracket pair).
  const unclosed = firstUnclosedOpener(kept)
  if (unclosed >= 0) {
    let trimmed = ''
    let width = 0
    for (const segment of segmentGraphemes(kept)) {
      if (width >= unclosed) break
      trimmed += segment.text
      width += segment.width
    }
    kept = trimmed
  }
  kept = kept.replace(/\s+$/u, '').replace(/[·、,，;；:：/\\（(「『【\[-]+$/u, '').replace(/\s+$/u, '')
  if (kept.length === 0) {
    kept = ''
    used = 0
    for (const segment of segmentGraphemes(text)) {
      if (used + segment.width > budget) break
      kept += segment.text
      used += segment.width
    }
  }
  return `${kept}…`
}

/**
 * Truncates a command description cleanly: when the full text does not fit,
 * drop a trailing parenthetical first so the distinguishing lead sentence
 * survives, then truncate with `…` without dangling open brackets.
 */
export function truncateSlashDescription(text: string, maxWidth: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (maxWidth <= 0) return ''
  if (displayWidth(normalized) <= maxWidth) return normalized
  const parenthetical = /^(.+?)\s*[（(][^（()）]*[）)]\s*$/u.exec(normalized)
  const lead = parenthetical?.[1]?.trim() ?? normalized
  if (lead.length > 0 && displayWidth(lead) <= maxWidth) return lead
  return cutDescription(lead, maxWidth)
}

function commandLine(
  entry: SlashMenuEntry,
  selected: boolean,
  width: number,
  usageColumn: number,
): SlashMenuLine {
  const marker = selected ? '▸ ' : '  '
  const markerWidth = 2
  if (width <= markerWidth) {
    const text = truncateRight(selected ? '▸' : '', width)
    return { kind: 'command', text, selected, marker: text, usage: '', paddedUsage: '', description: '' }
  }
  const budget = width - markerWidth
  let usage = entry.usage
  let paddedUsage = usage
  let description = ''
  if (displayWidth(usage) >= budget) {
    usage = truncateRight(usage, budget)
    paddedUsage = usage
  } else {
    const column = Math.min(usageColumn, budget)
    paddedUsage = `${usage}${' '.repeat(Math.max(0, column - displayWidth(usage)))}`
    const remaining = budget - displayWidth(paddedUsage)
    if (remaining > 2) {
      description = truncateSlashDescription(entry.description, remaining - 2)
    }
  }
  const row = description.length > 0 ? `${marker}${paddedUsage}  ${description}` : `${marker}${paddedUsage}`
  return {
    kind: 'command',
    text: row.trimEnd(),
    selected,
    marker,
    usage,
    paddedUsage,
    description,
  }
}

/** Builds at most SLASH_MENU_MAX_ROWS rows, windowed around the selection. */
export function buildSlashMenuLines(
  model: SlashMenuModel,
  selectedIndex: number,
  columns: number,
): SlashMenuLine[] {
  if (!model.visible) return []
  const width = normalizeColumns(columns)
  if (model.entries.length === 0) {
    return [{ kind: 'no-match', text: truncateRight(SLASH_MENU_NO_MATCH, width), selected: false }]
  }
  const selected = Math.max(0, Math.min(model.entries.length - 1, selectedIndex))
  const total = model.entries.length
  const windowRows = Math.min(total, SLASH_MENU_MAX_ROWS)
  const start = Math.min(Math.max(0, selected - windowRows + 1), total - windowRows)
  // Align every description to the widest usage among the current candidates.
  const usageColumn = model.entries.reduce(
    (widest, entry) => Math.max(widest, displayWidth(entry.usage)),
    0,
  )
  const lines: SlashMenuLine[] = []
  for (let index = start; index < start + windowRows; index += 1) {
    const entry = model.entries[index] as SlashMenuEntry
    lines.push(commandLine(entry, index === selected, width, usageColumn))
  }
  return lines
}
