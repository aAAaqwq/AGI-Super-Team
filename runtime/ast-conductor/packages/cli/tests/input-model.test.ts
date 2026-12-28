import { describe, expect, it } from 'vitest'
import {
  createInputState,
  getCompletionCandidates,
  inputActionForKey,
  reduceInput,
  type CompletionConfig,
  type InputAction,
  type InputState,
} from '../src/ui/input-model.js'
import { layoutInput } from '../src/ui/input-layout.js'
import { displayWidth } from '../src/render/width.js'

function apply(state: InputState, ...actions: InputAction[]): { state: InputState; effects: string[] } {
  let current = state
  const effects: string[] = []
  for (const action of actions) {
    const transition = reduceInput(current, action)
    current = transition.state
    if (transition.effect?.type === 'submit') effects.push(transition.effect.value)
  }
  return { state: current, effects }
}

function text(state: InputState, value: string, cursor: number = value.length): InputState {
  return { ...state, value, cursor }
}

describe('AC18: grapheme-aware editing with CJK and emoji', () => {
  it('moves the cursor by grapheme cluster and inserts in place', () => {
    const initial = text(createInputState(), '你好😀世界')
    let state = apply(initial, { type: 'left' }, { type: 'left' }).state // before 世
    expect(state.cursor).toBe(4)
    state = apply(state, { type: 'left' }).state // before 😀
    expect(state.cursor).toBe(2)
    state = apply(state, { type: 'insert', text: '中' }).state
    expect(state.value).toBe('你好中😀世界')
    expect(state.cursor).toBe(3)
  })

  it('treats a ZWJ family emoji as one character for movement, insert and deletion', () => {
    const family = '👨‍👩‍👧'
    const value = `a${family}b`
    expect(displayWidth(family)).toBe(2)
    const initial = text(createInputState(), value)
    let state = apply(initial, { type: 'left' }, { type: 'left' }).state
    expect(state.cursor).toBe(1)
    state = apply(state, { type: 'insert', text: '中' }).state
    expect(state.value).toBe(`a中${family}b`)
    state = apply(state, { type: 'end' }, { type: 'backspace' }).state
    expect(state.value).toBe(`a中${family}`)
    state = apply(state, { type: 'backspace' }).state
    expect(state.value).toBe('a中')
    state = apply(state, { type: 'backspace' }).state
    expect(state.value).toBe('a')
  })

  it('deletes backwards and forwards at Chinese/emoji boundaries', () => {
    const initial = text(createInputState(), '你好😀世界', 4)
    let state = apply(initial, { type: 'backspace' }).state
    expect(state.value).toBe('你好世界')
    expect(state.cursor).toBe(2)
    state = apply(state, { type: 'delete' }).state
    expect(state.value).toBe('你好界')
    expect(state.cursor).toBe(2)
    state = apply(state, { type: 'delete' }, { type: 'delete' }).state
    expect(state.value).toBe('你好')
    expect(state.cursor).toBe(2)
  })

  it('reports display-column cursor positions using string-width widths', () => {
    const value = '你好😀世界'
    expect(displayWidth('你好')).toBe(4)
    expect(displayWidth('😀')).toBe(2)
    expect(layoutInput(value, 2, 20).cursorCol).toBe(4)
    expect(layoutInput(value, 4, 20).cursorCol).toBe(6)
    expect(layoutInput(value, value.length, 20).cursorCol).toBe(10)
    expect(layoutInput(value, 2, 20).cursorOffsetInRow).toBe(2)
  })

  it('wraps CJK and emoji at exact terminal cell widths without splitting clusters', () => {
    const layout = layoutInput('你好😀世界', 4, 6)
    expect(layout.rows.map((row) => row.text)).toEqual(['你好😀', '世界'])
    expect(layout.cursorRow).toBe(1)
    expect(layout.cursorCol).toBe(0)
    expect(layout.rows.every((row) => row.width <= 6)).toBe(true)

    const emojiWrap = layoutInput('ab😀cd', 7, 3)
    expect(emojiWrap.rows.map((row) => row.text)).toEqual(['ab', '😀c', 'd'])
    expect(emojiWrap.rows.every((row) => displayWidth(row.text) <= 3)).toBe(true)

    const fullRow = layoutInput('ab', 2, 2)
    expect(fullRow.rows.map((row) => row.text)).toEqual(['ab', ''])
    expect(fullRow.cursorRow).toBe(1)
    expect(fullRow.cursorCol).toBe(0)
  })

  it('reflows when the terminal width changes and scrolls to keep the cursor visible', () => {
    const value = '一二三四五六七八九十😀'
    const wide = layoutInput(value, value.length, 12)
    const narrow = layoutInput(value, value.length, 6)
    expect(wide.rows.every((row) => row.width <= 12)).toBe(true)
    expect(narrow.rows.every((row) => row.width <= 6)).toBe(true)
    expect(narrow.rows.length).toBeGreaterThan(wide.rows.length)

    const multiline = 'a\nb\nc\nd\ne'
    const scrolled = layoutInput(multiline, multiline.length, 20, { maxRows: 3 })
    expect(scrolled.rows.map((row) => row.text)).toEqual(['c', 'd', 'e'])
    expect(scrolled.cursorRow).toBe(2)
    const top = layoutInput(multiline, 0, 20, { maxRows: 3 })
    expect(top.rows.map((row) => row.text)).toEqual(['a', 'b', 'c'])
    expect(top.cursorRow).toBe(0)
  })

  it('supports Home/End per logical line and Alt+arrow word jumps', () => {
    const multiline = text(createInputState(), '第一行\n第二行😀')
    let state = apply(multiline, { type: 'home' }).state
    expect(state.cursor).toBe(4)
    state = apply(state, { type: 'end' }).state
    expect(state.cursor).toBe(multiline.value.length)
    state = apply(state, { type: 'home' }, { type: 'left' }).state
    expect(state.cursor).toBe(3)

    const words = text(createInputState(), 'hello 世界 😀 foo')
    state = apply(words, { type: 'word-left' }).state
    expect(words.value.slice(state.cursor)).toBe('foo')
    state = apply(state, { type: 'word-left' }).state
    expect(words.value.slice(state.cursor)).toBe('世界 😀 foo')
    state = apply(text(createInputState(), words.value, 0), { type: 'word-right' }).state
    expect(state.cursor).toBe(5)
    state = apply(state, { type: 'word-right' }).state
    expect(state.cursor).toBe(8)
    state = apply(text(createInputState(), 'hello 世界 foo'), { type: 'end' }, { type: 'delete-word' }).state
    expect(state.value).toBe('hello 世界 ')
  })
})

describe('AC18: key mapping, newline and paste', () => {
  it('maps Shift+Enter and Alt/Option+Enter to newline, plain Enter to submit', () => {
    expect(inputActionForKey('', { return: true, shift: true })).toEqual({ type: 'newline' })
    expect(inputActionForKey('', { return: true, meta: true })).toEqual({ type: 'newline' })
    expect(inputActionForKey('', { return: true })).toEqual({ type: 'enter' })
    expect(inputActionForKey('', { leftArrow: true, meta: true })).toEqual({ type: 'word-left' })
    expect(inputActionForKey('', { leftArrow: true })).toEqual({ type: 'left' })
    expect(inputActionForKey('', { backspace: true })).toEqual({ type: 'backspace' })
    expect(inputActionForKey('', { delete: true })).toEqual({ type: 'delete' })
    expect(inputActionForKey('', { tab: true })).toEqual({
      type: 'tab',
      completion: { commands: [] },
    })
  })

  it('inserts a newline on Shift+Enter and on trailing backslash + Enter without submitting', () => {
    let state = text(createInputState(), '第一行', 3)
    let transition = reduceInput(state, { type: 'newline' })
    expect(transition.effect).toBeUndefined()
    expect(transition.state.value).toBe('第一行\n')
    expect(transition.state.cursor).toBe(4)

    state = text(createInputState(), '第一行\\')
    transition = reduceInput(state, { type: 'enter' })
    expect(transition.effect).toBeUndefined()
    expect(transition.state.value).toBe('第一行\n')
    expect(transition.state.cursor).toBe(4)

    const continued = apply(transition.state, { type: 'insert', text: '第二行😀' }, { type: 'enter' })
    expect(continued.effects).toEqual(['第一行\n第二行😀'])
    expect(continued.state.value).toBe('')
    expect(continued.state.history).toEqual(['第一行\n第二行😀'])
  })

  it('inserts a whole pasted block, including newlines and emoji, without submitting', () => {
    const state = text(createInputState(), '请整理：', 4)
    const pasted = '第一行\n第二行 😀\n第三行'
    const { state: next, effects } = apply(state, { type: 'insert', text: pasted })
    expect(effects).toEqual([])
    expect(next.value).toBe(`请整理：${pasted}`)
    expect(next.cursor).toBe(next.value.length)
  })

  it('supports clear, ctrl+a/e/w/u mapping and leaves app shortcuts to the keymap', () => {
    expect(inputActionForKey('a', { ctrl: true })).toEqual({ type: 'home' })
    expect(inputActionForKey('e', { ctrl: true })).toEqual({ type: 'end' })
    expect(inputActionForKey('w', { ctrl: true })).toEqual({ type: 'delete-word' })
    expect(inputActionForKey('u', { ctrl: true })).toEqual({ type: 'clear' })
    expect(inputActionForKey('c', { ctrl: true })).toBeNull()
    for (const key of ['o', 'r', 'y', 'l', 'd']) {
      expect(inputActionForKey(key, { ctrl: true })).toBeNull()
    }
    const cleared = apply(text(createInputState(), 'abc'), { type: 'clear' }).state
    expect(cleared.value).toBe('')
    expect(cleared.cursor).toBe(0)
  })

  it('keeps plain Tab for completion, leaves Shift+Tab to the keymap, and maps alt+enter to newline', () => {
    const completion: CompletionConfig = { commands: ['/help'] }
    expect(inputActionForKey('', { tab: true }, completion)).toEqual({ type: 'tab', completion })
    expect(inputActionForKey('', { tab: true, shift: true }, completion)).toBeNull()
    expect(inputActionForKey('\r', { return: true, meta: true })).toEqual({ type: 'newline' })
    expect(inputActionForKey('\r', { return: true, shift: true })).toEqual({ type: 'newline' })
    expect(inputActionForKey('\r', { return: true })).toEqual({ type: 'enter' })
  })
})

describe('AC18: history navigation and completion', () => {
  it('walks history with up/down and restores the in-progress draft', () => {
    let state = createInputState()
    state = apply(state, { type: 'insert', text: 'first' }, { type: 'enter' }).state
    state = apply(state, { type: 'insert', text: 'second' }, { type: 'enter' }).state
    expect(state.history).toEqual(['first', 'second'])

    state = apply(state, { type: 'insert', text: 'draft' }, { type: 'up' }).state
    expect(state.value).toBe('second')
    expect(state.historyIndex).toBe(1)
    state = apply(state, { type: 'up' }).state
    expect(state.value).toBe('first')
    state = apply(state, { type: 'up' }).state
    expect(state.value).toBe('first')
    state = apply(state, { type: 'down' }).state
    expect(state.value).toBe('second')
    state = apply(state, { type: 'down' }).state
    expect(state.value).toBe('draft')
    expect(state.historyIndex).toBeNull()

    const empty = createInputState()
    expect(apply(empty, { type: 'up' }).state.value).toBe('')
  })

  it('ignores empty submissions in history and skips consecutive duplicates', () => {
    let state = createInputState()
    state = apply(state, { type: 'enter' }).state
    state = apply(state, { type: 'insert', text: 'same' }, { type: 'enter' }).state
    state = apply(state, { type: 'insert', text: 'same' }, { type: 'enter' }).state
    expect(state.history).toEqual(['same'])
  })

  const completion: CompletionConfig = {
    commands: ['/route', '/team', '/history', '/help', '/agent', '/ask', '/resume'],
    argCompletions: {
      agent: ['ceo', 'cco', 'cto', 'cfo'],
      ask: ['ceo', 'cfo'],
      resume: ['chat-a', 'chat-b'],
    },
  }

  it('completes slash commands case-insensitively and cycles multiple candidates', () => {
    const single = apply(text(createInputState(), '/HE'), { type: 'tab', completion }).state
    expect(single.value).toBe('/help')
    expect(single.cursor).toBe(5)

    let state = apply(text(createInputState(), '/'), { type: 'tab', completion }).state
    expect(state.value).toBe('/route')
    const seen = [state.value]
    for (let index = 0; index < 7; index += 1) {
      state = apply(state, { type: 'tab', completion }).state
      seen.push(state.value)
    }
    expect(seen).toEqual(['/route', '/team', '/history', '/help', '/agent', '/ask', '/resume', '/route'])
  })

  it('completes manifest role ids for /agent and /ask, and generic arg completions', () => {
    const agent = apply(text(createInputState(), '/agent ct'), { type: 'tab', completion }).state
    expect(agent.value).toBe('/agent cto')
    expect(agent.cursor).toBe('/agent cto'.length)

    const ask = apply(text(createInputState(), '/ask cf'), { type: 'tab', completion }).state
    expect(ask.value).toBe('/ask cfo')

    let resume = apply(text(createInputState(), '/resume chat-'), { type: 'tab', completion }).state
    expect(resume.value).toBe('/resume chat-a')
    resume = apply(resume, { type: 'tab', completion }).state
    expect(resume.value).toBe('/resume chat-b')

    const noMatch = apply(text(createInputState(), '/agent zz'), { type: 'tab', completion }).state
    expect(noMatch.value).toBe('/agent zz')
  })

  it('computes completion matches without mutating input', () => {
    const match = getCompletionCandidates('/agent ct', 9, completion)
    expect(match).toEqual({ start: 7, end: 9, token: 'ct', candidates: ['cto'] })
    expect(getCompletionCandidates('/agent ct', 9, { commands: completion.commands }).candidates).toEqual([])
    expect(getCompletionCandidates('hello', 5, completion).candidates).toEqual([])
    expect(getCompletionCandidates('/unknown ct', 11, completion).candidates).toEqual([])
  })

  it('stores the visible candidate cycle and reports no-match feedback until edited', () => {
    const single = apply(text(createInputState(), '/HE'), { type: 'tab', completion }).state
    expect(single.value).toBe('/help')
    expect(single.completion).toEqual({ start: 0, candidates: ['/help'], index: 0 })

    let cycle = apply(text(createInputState(), '/'), { type: 'tab', completion }).state
    expect(cycle.completion).toEqual({ start: 0, candidates: completion.commands, index: 0 })
    cycle = apply(cycle, { type: 'tab', completion }).state
    expect(cycle.value).toBe('/team')
    expect(cycle.completion).toEqual({ start: 0, candidates: completion.commands, index: 1 })

    const noMatch = apply(text(createInputState(), '/agent zz'), { type: 'tab', completion }).state
    expect(noMatch.value).toBe('/agent zz')
    expect(noMatch.cursor).toBe('/agent zz'.length)
    expect(noMatch.completion).toEqual({ noMatch: true })
    expect(apply(noMatch, { type: 'escape' }).state.completion).toBeUndefined()
    const edited = apply(noMatch, { type: 'insert', text: 'x' }).state
    expect(edited.completion).toBeUndefined()
    expect(edited.value).toBe('/agent zzx')

    const nonCommand = apply(text(createInputState(), 'hello'), { type: 'tab', completion }).state
    expect(nonCommand.completion).toEqual({ noMatch: true })
  })

  it('completes a chosen candidate with or without a pinned cycle, and submits explicit values', () => {
    const pinned = apply(text(createInputState(), '/'), {
      type: 'complete',
      replacement: '/ceo',
      candidates: ['/ceo', '/copy'],
      index: 0,
    }).state
    expect(pinned.value).toBe('/ceo')
    expect(pinned.cursor).toBe('/ceo'.length)
    expect(pinned.completion).toEqual({ start: 0, candidates: ['/ceo', '/copy'], index: 0 })

    const argCommand = apply(text(createInputState(), '/cop'), {
      type: 'complete',
      replacement: '/copy ',
    }).state
    expect(argCommand.value).toBe('/copy ')
    expect(argCommand.cursor).toBe('/copy '.length)
    expect(argCommand.completion).toBeUndefined()

    let submitted: InputState = createInputState({ history: ['/help'] })
    submitted = apply(submitted, { type: 'submit-value', value: '/copy' }).state
    expect(submitted.value).toBe('')
    expect(submitted.completion).toBeUndefined()
    expect(submitted.history).toEqual(['/help', '/copy'])

    // Explicit submissions skip consecutive duplicates and never add empty values.
    submitted = apply(submitted, { type: 'submit-value', value: '/copy' }).state
    expect(submitted.history).toEqual(['/help', '/copy'])
    const empty = apply(createInputState(), { type: 'submit-value', value: '  ' })
    expect(empty.state.value).toBe('')
    expect(empty.state.history).toEqual([])
    expect(empty.effects).toEqual(['  '])
  })
})

describe('visual-line cursor navigation', () => {
  it('moves between logical lines before walking history and restores the draft from the last line', () => {
    let state = createInputState({ history: ['older', 'one\ntwo'], initialValue: 'draft' })
    state = apply(state, { type: 'up' }).state
    expect(state.value).toBe('one\ntwo')
    expect(state.cursor).toBe('one\ntwo'.length)
    expect(state.historyIndex).toBe(1)

    // Up on a non-first row moves within the recalled entry first.
    state = apply(state, { type: 'up' }).state
    expect(state.value).toBe('one\ntwo')
    expect(state.cursor).toBe(3)
    expect(state.historyIndex).toBe(1)

    // Only once the cursor reaches the first row does Up enter history.
    state = apply(state, { type: 'up' }).state
    expect(state.value).toBe('older')
    expect(state.cursor).toBe('older'.length)
    expect(state.historyIndex).toBe(0)

    state = apply(state, { type: 'down' }).state
    expect(state.value).toBe('one\ntwo')
    expect(state.cursor).toBe('one\ntwo'.length)
    expect(state.historyIndex).toBe(1)

    // Down on the last row leaves history and restores the multiline draft.
    state = apply(state, { type: 'down' }).state
    expect(state.value).toBe('draft')
    expect(state.cursor).toBe('draft'.length)
    expect(state.historyIndex).toBeNull()
  })

  it('moves across CJK wrapped rows at the same display column and clamps long columns', () => {
    const value = '一二三四五六七八'
    let state = text(createInputState({ history: ['hist'] }), value, 7)
    state = apply(state, { type: 'up', width: 6 }).state
    expect(state.value).toBe(value)
    expect(state.cursor).toBe(4) // before 五 in 四五六
    state = apply(state, { type: 'up', width: 6 }).state
    expect(state.cursor).toBe(1) // before 二 in 一二三
    state = apply(state, { type: 'up', width: 6 }).state
    expect(state.value).toBe('hist') // first visual row falls through to history

    state = apply(state, { type: 'down', width: 6 }).state
    expect(state.value).toBe(value)
    expect(state.cursor).toBe(value.length)
    state = apply(state, { type: 'up', width: 6 }).state
    expect(state.cursor).toBe(5) // before 六 in 四五六
    state = apply(state, { type: 'down', width: 6 }).state
    expect(state.cursor).toBe(value.length)

    const longColumn = text(createInputState(), '一二\n三四五六', 6)
    expect(apply(longColumn, { type: 'up' }).state.cursor).toBe(2)
  })

  it('carries the wrap width on up/down key actions when provided', () => {
    expect(inputActionForKey('', { upArrow: true })).toEqual({ type: 'up' })
    expect(inputActionForKey('', { upArrow: true }, undefined, 12)).toEqual({ type: 'up', width: 12 })
    expect(inputActionForKey('', { downArrow: true }, undefined, 12)).toEqual({ type: 'down', width: 12 })
  })
})
