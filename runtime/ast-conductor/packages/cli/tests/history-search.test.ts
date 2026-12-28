import { describe, expect, it } from 'vitest'
import { displayWidth } from '../src/render/width.js'
import {
  buildHistorySearchLines,
  backspaceHistorySearchQuery,
  createHistorySearch,
  currentHistorySearchMatch,
  cycleHistorySearchOlder,
  historySearchQueryLine,
  matchHistory,
  updateHistorySearchQuery,
} from '../src/ui/history-search.js'

const history = ['整理 API 限流方案', '写周报', '审查 API 限流设计', '买咖啡']

describe('history search state machine', () => {
  it('lists matches newest-first and filters case-insensitively', () => {
    expect(matchHistory(history, '')).toEqual([3, 2, 1, 0])
    expect(matchHistory(history, 'api')).toEqual([2, 0])
    expect(matchHistory(history, 'API 限流')).toEqual([2, 0])
    expect(matchHistory(history, 'missing')).toEqual([])
  })

  it('updates the query incrementally, supports grapheme backspace, and cycles to older matches', () => {
    let state = createHistorySearch(history)
    expect(state.matches).toEqual([3, 2, 1, 0])
    expect(currentHistorySearchMatch(state, history)).toBe('买咖啡')

    state = updateHistorySearchQuery(state, history, 'api')
    expect(state.query).toBe('api')
    expect(state.matches).toEqual([2, 0])
    expect(state.matchIndex).toBe(0)
    expect(currentHistorySearchMatch(state, history)).toBe('审查 API 限流设计')

    state = cycleHistorySearchOlder(state, history)
    expect(state.matchIndex).toBe(1)
    expect(currentHistorySearchMatch(state, history)).toBe('整理 API 限流方案')
    state = cycleHistorySearchOlder(state, history)
    expect(state.matchIndex).toBe(0)

    // A query change resets to the newest match.
    state = cycleHistorySearchOlder(state, history)
    state = updateHistorySearchQuery(state, history, ' ')
    expect(state.matchIndex).toBe(0)
    state = backspaceHistorySearchQuery(state, history)
    expect(state.query).toBe('api')

    // Backspace removes a whole emoji grapheme.
    let emoji = createHistorySearch(history)
    emoji = updateHistorySearchQuery(emoji, history, 'a😀')
    emoji = backspaceHistorySearchQuery(emoji, history)
    expect(emoji.query).toBe('a')
  })

  it('keeps the state unchanged when cycling with no matches and strips newlines from queries', () => {
    const empty = createHistorySearch(history)
    const noMatch = updateHistorySearchQuery(empty, history, 'zzz')
    expect(noMatch.matches).toEqual([])
    expect(cycleHistorySearchOlder(noMatch, history)).toBe(noMatch)
    expect(currentHistorySearchMatch(noMatch, history)).toBeUndefined()

    const withNewline = updateHistorySearchQuery(empty, history, 'a\nb\r\nc')
    expect(withNewline.query).toBe('a b c')
  })
})

describe('history search rendering lines', () => {
  it('renders the prompt line, match counter and full matched text preview', () => {
    let state = createHistorySearch(history)
    state = updateHistorySearchQuery(state, history, 'api')
    const lines = buildHistorySearchLines(state, history, 60)
    expect(lines[0]).toEqual({ kind: 'query', text: '历史搜索：api ▏' })
    expect(historySearchQueryLine(state, 60)).toBe('历史搜索：api ▏')
    expect(lines[1]).toEqual({ kind: 'match', text: '  1/2  审查 API 限流设计' })
    // Previews never reuse the user-message marker.
    expect(lines[1]?.text).not.toContain('›')

    state = cycleHistorySearchOlder(state, history)
    const older = buildHistorySearchLines(state, history, 60)
    expect(older[1]).toEqual({ kind: 'match', text: '  2/2  整理 API 限流方案' })
  })

  it('shows explicit hints for empty history and no matches', () => {
    const empty = buildHistorySearchLines(createHistorySearch([]), [], 60)
    expect(empty[0]?.text).toBe('历史搜索： ▏')
    expect(empty[1]?.kind).toBe('hint')
    expect(empty[1]?.text).toContain('没有可搜索的历史')

    const noMatchState = updateHistorySearchQuery(createHistorySearch(history), history, 'missing')
    const noMatch = buildHistorySearchLines(noMatchState, history, 60)
    expect(noMatch[1]?.kind).toBe('hint')
    expect(noMatch[1]?.text).toContain('无匹配消息')
  })

  it('wraps long matches and keeps every line within the terminal width', () => {
    const longHistory = ['第一行内容'.repeat(12), '2026 年计划：' + '很长的计划描述 '.repeat(30)]
    const state = createHistorySearch(longHistory)
    for (const columns of [80, 46, 32, 20]) {
      const lines = buildHistorySearchLines(state, longHistory, columns)
      expect(lines.length).toBeLessThanOrEqual(1 + 4)
      for (const line of lines) expect(displayWidth(line.text)).toBeLessThanOrEqual(columns)
    }
    const wide = buildHistorySearchLines(state, longHistory, 80)
    expect(wide[1]?.text).toContain('2026 年计划：')
    expect(wide.slice(1).at(-1)?.text).toContain('…')
  })

  it('truncates long queries from the left so the typed tail and cursor stay visible', () => {
    const longQuery = 'x'.repeat(120)
    let state = createHistorySearch(['ok'])
    state = updateHistorySearchQuery(state, ['ok'], longQuery)
    const line = historySearchQueryLine(state, 46)
    expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(line).toContain('…')
    expect(line.endsWith(' ▏')).toBe(true)
  })
})
