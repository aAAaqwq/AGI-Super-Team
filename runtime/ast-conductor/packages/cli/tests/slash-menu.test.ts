import { describe, expect, it } from 'vitest'
import { COMMAND_METADATA, SLASH_COMMANDS } from '../src/commands/chat-commands.js'
import { displayWidth } from '../src/render/width.js'
import { createInputState, reduceInput, type CompletionConfig, type InputState } from '../src/ui/input-model.js'
import {
  SLASH_MENU_MAX_ROWS,
  SLASH_MENU_NO_MATCH,
  buildSlashMenu,
  buildSlashMenuLines,
  isSlashMenuEligible,
  resolveSlashMenuSelection,
} from '../src/ui/slash-menu.js'

const config: CompletionConfig = { commands: SLASH_COMMANDS }

function stateOf(value: string): InputState {
  return createInputState({ initialValue: value })
}

describe('slash menu eligibility', () => {
  it('opens only for a single bare /command token', () => {
    expect(isSlashMenuEligible('/')).toBe(true)
    expect(isSlashMenuEligible('/ag')).toBe(true)
    expect(isSlashMenuEligible('/AGENT')).toBe(true)

    expect(isSlashMenuEligible('')).toBe(false)
    expect(isSlashMenuEligible('hello')).toBe(false)
    expect(isSlashMenuEligible('请 /help')).toBe(false)
    expect(isSlashMenuEligible('/agent cto')).toBe(false)
    expect(isSlashMenuEligible('/copy ')).toBe(false)
    expect(isSlashMenuEligible('/ag\nmore')).toBe(false)
    expect(isSlashMenuEligible('/copy\t2')).toBe(false)
  })

  it('respects Esc dismissal and hides while a no-match Tab hint is active', () => {
    expect(buildSlashMenu(stateOf('/ag'), config, { dismissed: true }).visible).toBe(false)
    const noMatch = reduceInput(stateOf('/zz'), { type: 'tab', completion: config }).state
    expect(noMatch.completion).toEqual({ noMatch: true })
    expect(buildSlashMenu(noMatch, config).visible).toBe(false)
  })
})

describe('slash menu filtering and grouping', () => {
  it('starts with every metadata command in group order and windows the first six rows', () => {
    const model = buildSlashMenu(stateOf('/'), config)
    expect(model.visible).toBe(true)
    expect(model.entries.map((entry) => entry.name)).toEqual([
      '/agent',
      '/ceo',
      '/ask',
      '/route',
      '/team',
      '/skills',
      '/memory',
      '/receipt',
      '/monitor',
      '/context',
      '/cost',
      '/copy',
      '/clear',
      '/new',
      '/resume',
      '/history',
      '/export',
      '/rewind',
      '/cwd',
      '/model',
      '/config',
      '/doctor',
      '/effort',
      '/mcp',
      '/shortcuts',
      '/help',
      '/quit',
    ])
    expect(model.entries[0]?.group).toBe('角色')
    expect(model.entries[0]?.usage).toBe('/agent [id|序号]')

    const lines = buildSlashMenuLines(model, 0, 80)
    expect(lines).toHaveLength(SLASH_MENU_MAX_ROWS)
    expect(lines[0]).toMatchObject({
      kind: 'command',
      selected: true,
      marker: '▸ ',
      usage: '/agent [id|序号]',
      description: COMMAND_METADATA[0]?.description,
    })
    expect(lines[0]?.text.startsWith('▸ /agent [id|序号]')).toBe(true)
    expect(lines[0]?.text.endsWith(COMMAND_METADATA[0]?.description ?? '')).toBe(true)
    // Descriptions align at the display column after the widest candidate usage.
    const descriptionColumns = lines.map((line) =>
      displayWidth(line.text.slice(0, line.text.indexOf(line.description ?? ''))),
    )
    expect(new Set(descriptionColumns).size).toBe(1)
    const paddedWidths = lines.map((line) => displayWidth(line.paddedUsage ?? ''))
    expect(new Set(paddedWidths).size).toBe(1)
    expect(Math.max(...paddedWidths)).toBeGreaterThanOrEqual(
      Math.max(...lines.map((line) => displayWidth(line.usage ?? ''))),
    )
    for (const line of lines.slice(1)) {
      expect(line.selected).toBe(false)
      expect(line.marker).toBe('  ')
      expect(line.text.startsWith('  /')).toBe(true)
    }
    const shownNames = lines.map((line) => line.usage?.split(' ')[0])
    expect(shownNames).toEqual(COMMAND_METADATA.slice(0, 6).map((entry) => entry.name))
  })

  it('filters by command prefix case-insensitively and reports no match', () => {
    const agent = buildSlashMenu(stateOf('/ag'), config)
    expect(agent.entries.map((entry) => entry.name)).toEqual(['/agent'])

    const c = buildSlashMenu(stateOf('/C'), config)
    expect(c.entries.map((entry) => entry.name)).toEqual(['/ceo', '/context', '/cost', '/copy', '/clear', '/cwd', '/config'])

    const none = buildSlashMenu(stateOf('/zz'), config)
    expect(none.visible).toBe(true)
    expect(none.entries).toEqual([])
    expect(buildSlashMenuLines(none, 0, 80)).toEqual([
      { kind: 'no-match', text: SLASH_MENU_NO_MATCH, selected: false },
    ])
  })

  it('keeps the pinned completion cycle after Tab so the full candidate list stays reachable', () => {
    let state = reduceInput(stateOf('/'), { type: 'tab', completion: config }).state
    expect(state.value).toBe('/agent')
    const first = buildSlashMenu(state, config)
    expect(first.entries).toHaveLength(COMMAND_METADATA.length)
    expect(first.defaultIndex).toBe(0)
    expect(resolveSlashMenuSelection(first, undefined)).toBe(0)

    state = reduceInput(state, { type: 'tab', completion: config }).state
    expect(state.value).toBe('/ceo')
    const second = buildSlashMenu(state, config)
    expect(second.entries).toHaveLength(COMMAND_METADATA.length)
    expect(second.defaultIndex).toBe(1)
    expect(resolveSlashMenuSelection(second, undefined)).toBe(1)
    expect(buildSlashMenuLines(second, 1, 80)[1]?.selected).toBe(true)
  })
})

describe('slash menu selection window and width safety', () => {
  it('scrolls the six-row window to keep the selected command visible', () => {
    const model = buildSlashMenu(stateOf('/'), config)
    const total = model.entries.length
    expect(total).toBeGreaterThan(SLASH_MENU_MAX_ROWS)

    const middle = buildSlashMenuLines(model, 10, 80)
    expect(middle).toHaveLength(SLASH_MENU_MAX_ROWS)
    expect(middle.filter((line) => line.selected)).toHaveLength(1)
    expect(middle[SLASH_MENU_MAX_ROWS - 1]?.selected).toBe(true)
    expect(middle[SLASH_MENU_MAX_ROWS - 1]?.usage?.split(' ')[0]).toBe(model.entries[10]?.name)

    const last = buildSlashMenuLines(model, total - 1, 80)
    expect(last).toHaveLength(SLASH_MENU_MAX_ROWS)
    expect(last[SLASH_MENU_MAX_ROWS - 1]?.selected).toBe(true)
    expect(last[SLASH_MENU_MAX_ROWS - 1]?.usage?.split(' ')[0]).toBe(model.entries[total - 1]?.name)

    // Selection state is keyed to the model so stale indices clamp safely.
    expect(resolveSlashMenuSelection(model, { key: 'stale', index: 99 })).toBe(0)
    expect(resolveSlashMenuSelection(model, { key: model.key, index: 999 })).toBe(total - 1)
  })

  it('never overflows 46, 80 or tiny columns for any command row', () => {
    for (const columns of [46, 80]) {
      const model = buildSlashMenu(stateOf('/'), config)
      for (let selected = 0; selected < model.entries.length; selected += 1) {
        for (const line of buildSlashMenuLines(model, selected, columns)) {
          expect(line.kind).toBe('command')
          expect(displayWidth(line.text)).toBeLessThanOrEqual(columns)
        }
      }
      const noMatch = buildSlashMenuLines(buildSlashMenu(stateOf('/zz'), config), 0, columns)
      for (const line of noMatch) expect(displayWidth(line.text)).toBeLessThanOrEqual(columns)
    }

    const long = buildSlashMenu(stateOf('/a'), config)
    for (const columns of [1, 2, 3, 8, 12, 20, 30]) {
      for (let selected = 0; selected < long.entries.length; selected += 1) {
        for (const line of buildSlashMenuLines(long, selected, columns)) {
          expect(displayWidth(line.text)).toBeLessThanOrEqual(columns)
          expect(line.text).not.toContain('\n')
        }
      }
    }
  })

  it('drops a trailing parenthetical before truncating and never leaves a dangling opener', () => {
    const ask = buildSlashMenuLines(buildSlashMenu(stateOf('/as'), config), 0, 46)[0]
    // `/ask` keeps its lead sentence instead of cutting mid-parenthetical.
    expect(ask?.usage).toBe('/ask <id|序号> <消息>')
    expect(ask?.description).toBe('单次向指定角色提问')
    expect(ask?.description).not.toMatch(/[（(]$/)
    expect(displayWidth(ask?.text ?? '')).toBeLessThanOrEqual(46)

    const short = buildSlashMenuLines(buildSlashMenu(stateOf('/as'), config), 0, 30)[0]
    expect(short?.description).toBeDefined()
    expect(short?.description).not.toMatch(/[（(「『【\[]$/)
    expect(short?.description?.endsWith('…')).toBe(true)
    expect(displayWidth(short?.text ?? '')).toBeLessThanOrEqual(30)
  })
})
