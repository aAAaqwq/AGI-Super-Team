import { describe, expect, it } from 'vitest'
import {
  ACTIONS,
  buildShortcutLines,
  findAction,
  formatShortcutLines,
  getAction,
  groupedActions,
  KEYMAP_CLOSE_HINT,
  KEYMAP_TITLE,
  matchKey,
  shortcutsText,
} from '../src/ui/keymap.js'
import { displayWidth } from '../src/render/width.js'

const REQUIRED: ReadonlyArray<readonly [string, string]> = [
  ['shift+tab', 'chat:cyclePermission'],
  ['ctrl+t', 'chat:cycleAgent'],
  ['ctrl+o', 'app:toggleExpanded'],
  ['ctrl+r', 'history:search'],
  ['ctrl+y', 'chat:copyLast'],
  ['ctrl+l', 'app:clearScreen'],
  ['esc', 'chat:interruptOrEscape'],
  ['ctrl+c', 'app:interruptOrExit'],
  ['ctrl+d', 'app:exit'],
  ['?', 'app:shortcuts'],
  ['alt+enter', 'chat:newline'],
  ['tab', 'completion'],
]

describe('keymap single source', () => {
  it('defines every required chord with id, label, description and group', () => {
    for (const [chord, id] of REQUIRED) {
      const action = findAction(id)
      expect(action, id).toBeDefined()
      expect(action?.keys).toContain(chord)
      expect(action?.label.length).toBeGreaterThan(0)
      expect(action?.description.length).toBeGreaterThan(0)
      expect(action?.group.length).toBeGreaterThan(0)
    }
    const ids = ACTIONS.map((action) => action.id)
    expect(new Set(ids).size).toBe(ids.length)
    const keys = ACTIONS.flatMap((action) => action.keys)
    expect(new Set(keys).size).toBe(keys.length)
    expect(getAction('app:shortcuts').keys).toEqual(['?'])
  })

  it('maps Ink key events, including tmux BTab and kitty modifiers', () => {
    expect(matchKey('', { tab: true, shift: true })?.id).toBe('chat:cyclePermission')
    expect(matchKey('t', { ctrl: true })?.id).toBe('chat:cycleAgent')
    expect(matchKey('', { tab: true })?.id).toBe('completion')
    expect(matchKey('\r', { return: true, meta: true })?.id).toBe('chat:newline')
    expect(matchKey('\r', { return: true, shift: true })?.id).toBe('chat:newline')
    expect(matchKey('\r', { return: true })).toBeUndefined()
    expect(matchKey('o', { ctrl: true })?.id).toBe('app:toggleExpanded')
    expect(matchKey('r', { ctrl: true })?.id).toBe('history:search')
    expect(matchKey('y', { ctrl: true })?.id).toBe('chat:copyLast')
    expect(matchKey('l', { ctrl: true })?.id).toBe('app:clearScreen')
    expect(matchKey('c', { ctrl: true })?.id).toBe('app:interruptOrExit')
    expect(matchKey('d', { ctrl: true })?.id).toBe('app:exit')
    expect(matchKey('\x1b', { escape: true })?.id).toBe('chat:interruptOrEscape')
    expect(matchKey('?', {})?.id).toBe('app:shortcuts')
    expect(matchKey('?', { shift: true })?.id).toBe('app:shortcuts')
    // Plain printable input and editor control keys stay with the input model.
    expect(matchKey('a', {})).toBeUndefined()
    expect(matchKey('u', { ctrl: true })).toBeUndefined()
    expect(matchKey('?', { meta: true })).toBeUndefined()
  })

  it('groups actions in the order they are rendered', () => {
    const groups = groupedActions()
    expect(groups.map((entry) => entry.group)).toEqual(['对话', '界面', '输入'])
    expect(groups.flatMap((entry) => entry.actions.map((action) => action.id))).toEqual(
      ACTIONS.map((action) => action.id),
    )
  })
})

describe('shortcut table formatting', () => {
  it('renders grouped full descriptions on wide terminals and short labels below 60 columns', () => {
    const wide = formatShortcutLines(100)
    expect(wide[0]).toBe(KEYMAP_TITLE)
    expect(wide).toContain('对话')
    expect(wide).toContain('界面')
    expect(wide).toContain('输入')
    expect(wide.some((line) => line.startsWith('['))).toBe(false)
    // Blank spacer rows separate the groups.
    expect(wide.filter((line) => line === '').length).toBeGreaterThanOrEqual(2)
    for (const action of ACTIONS) {
      expect(wide.some((line) => line.includes(action.keys[0]!))).toBe(true)
      expect(wide.some((line) => line.includes(action.description))).toBe(true)
    }
    expect(wide.at(-1)).toBe(`  ${KEYMAP_CLOSE_HINT}`)
    expect(shortcutsText(100)).toBe(wide.join('\n'))
    // Implementation jargon must stay out of the overlay keymap.
    expect(wide.join('\n')).not.toContain('本浮层')

    const narrow = formatShortcutLines(46)
    expect(narrow[0]).toBe(KEYMAP_TITLE)
    expect(narrow.some((line) => line.startsWith('['))).toBe(false)
    expect(narrow).not.toContain('界面')
    for (const action of ACTIONS) {
      expect(narrow.some((line) => line.includes(action.keys[0]!) && line.includes(action.label))).toBe(true)
    }
    expect(narrow.at(-1)).toBe(`  ${KEYMAP_CLOSE_HINT}`)
    expect(narrow.length).toBeLessThan(wide.length)
  })

  it('never overflows the terminal width', () => {
    for (const columns of [120, 100, 80, 60, 59, 46, 32, 20, 10, 5, 1]) {
      const lines = buildShortcutLines(columns)
      for (const line of lines) {
        expect(displayWidth(line.text)).toBeLessThanOrEqual(columns)
      }
    }
  })
})
