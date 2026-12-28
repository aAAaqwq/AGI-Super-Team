import { useCallback, useRef, useState, type ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { Text } from 'ink'
import stringWidth from 'string-width'
import { PromptInput, promptCursorActive } from '../src/ui/PromptInput.js'
import {
  createInputState,
  reduceInput,
  type CompletionConfig,
  type InputAction,
  type InputState,
} from '../src/ui/input-model.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

const completion: CompletionConfig = {
  commands: ['/route', '/team', '/help', '/history'],
  argCompletions: { agent: ['ceo', 'cto'], ask: ['cfo'] },
}

function InputHarness({
  width = 40,
  initialValue = '',
  showSubmitted = true,
  completionConfig = completion,
  busy = false,
  shortcutsEnabled = false,
  onShortcuts,
  escapeToApp = false,
}: {
  readonly width?: number
  readonly initialValue?: string
  readonly showSubmitted?: boolean
  readonly completionConfig?: CompletionConfig
  readonly busy?: boolean
  readonly shortcutsEnabled?: boolean
  readonly onShortcuts?: () => void
  readonly escapeToApp?: boolean
}): ReactElement {
  const [state, setState] = useState<InputState>(() => createInputState({ initialValue }))
  const stateRef = useRef(state)
  const [submitted, setSubmitted] = useState<string[]>([])
  const applyAction = useCallback((action: InputAction) => {
    const transition = reduceInput(stateRef.current, action)
    stateRef.current = transition.state
    setState(transition.state)
    if (transition.effect?.type === 'submit') {
      setSubmitted((previous) => [...previous, transition.effect!.value])
    }
  }, [])
  return (
    <>
      <PromptInput
        state={state}
        onAction={applyAction}
        width={width}
        completion={completionConfig}
        busy={busy}
        shortcutsEnabled={shortcutsEnabled}
        {...(onShortcuts !== undefined ? { onShortcuts } : {})}
        escapeToApp={escapeToApp}
      />
      {showSubmitted ? <Text>{`SUBMITTED:${submitted.join('|')}`}</Text> : null}
    </>
  )
}

function mount(element: ReactElement, columns = 80): InkTestInstance {
  const instance = renderInk(element, { columns })
  instances.push(instance)
  return instance
}

function frame(instance: InkTestInstance): string {
  return instance.lastFrame() ?? ''
}

function cleanFrame(instance: InkTestInstance): string {
  // Strip SGR/erase sequences so assertions look at visible text (widths use string-width).
  return frame(instance).replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
}

describe('PromptInput (Ink)', () => {
  it('types CJK + emoji, moves with arrows and deletes the right grapheme', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('你好😀')
    await settle()
    expect(cleanFrame(instance)).toContain('你好😀')

    instance.stdin.type('\u001B[D') // left arrow: cursor before 😀
    await settle()
    instance.stdin.type('中')
    await settle()
    expect(cleanFrame(instance)).toContain('你好中😀')

    instance.stdin.type('\u007F') // backspace removes 中
    await settle()
    expect(cleanFrame(instance)).toContain('你好😀')
    expect(cleanFrame(instance)).not.toContain('你好中😀')

    instance.stdin.type('\u001B[3~') // cursor is before 😀 after backspace; delete forward
    await settle()
    expect(cleanFrame(instance)).toContain('你好')
    expect(cleanFrame(instance)).not.toContain('😀')
  })

  it('inserts a bracketed paste as one block without submitting', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('\u001B[200~第一行\n第二行 😀\u001B[201~')
    await settle()
    const text = cleanFrame(instance)
    expect(text).toContain('第一行')
    expect(text).toContain('第二行 😀')
    expect(text).toContain('SUBMITTED:')
    expect(text).not.toContain('SUBMITTED:第一行')
  })

  it('completes a slash command with Tab and submits on Enter', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('/he')
    await settle()
    instance.stdin.type('\t')
    await settle()
    expect(cleanFrame(instance)).toContain('/help')
    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance)).toContain('SUBMITTED:/help')
  })

  it('completes manifest role ids for /agent', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('/agent ct')
    await settle()
    instance.stdin.type('\t')
    await settle()
    expect(cleanFrame(instance)).toContain('/agent cto')
  })

  it('walks submitted history with up/down arrows', async () => {
    const instance = mount(<InputHarness showSubmitted={false} />)
    await settle()
    instance.stdin.type('first')
    instance.stdin.type('\r')
    await settle()
    instance.stdin.type('second')
    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance)).not.toContain('first')

    instance.stdin.type('\u001B[A')
    await settle()
    expect(cleanFrame(instance)).toContain('second')
    instance.stdin.type('\u001B[A')
    await settle()
    expect(cleanFrame(instance)).toContain('first')
    instance.stdin.type('\u001B[B')
    await settle()
    expect(cleanFrame(instance)).toContain('second')
    instance.stdin.type('\u001B[B')
    await settle()
    expect(cleanFrame(instance)).not.toContain('second')
  })

  it('inserts newlines on Shift+Enter (kitty) and meta+Enter, then submits the block', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('第一行')
    instance.stdin.type('\u001B[13;2u')
    instance.stdin.type('第二行')
    await settle()
    const multiline = cleanFrame(instance)
    expect(multiline).toContain('第一行')
    expect(multiline).toContain('第二行')
    expect(multiline).not.toContain('SUBMITTED:第一行')

    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance)).toContain('SUBMITTED:第一行\n第二行')
  })

  it('keeps wrapped rows within the terminal width for CJK input', async () => {
    const width = 12
    const instance = mount(<InputHarness width={width} showSubmitted={false} />, width)
    await settle()
    instance.stdin.type('中文输入测试😀😀😀中文输入测试')
    await settle()
    const visible = cleanFrame(instance).split('\n')
    expect(visible.length).toBeGreaterThan(1)
    for (const line of visible) {
      expect(stringWidth(line)).toBeLessThanOrEqual(width)
    }

    // Terminal narrower: the same input state reflows to the new width.
    instance.rerender(<InputHarness width={8} showSubmitted={false} />)
    await settle()
    const resized = cleanFrame(instance).split('\n')
    expect(resized.length).toBeGreaterThan(visible.length)
    for (const line of resized) {
      expect(stringWidth(line)).toBeLessThanOrEqual(8)
    }
  })

  it('moves within multiline input with up/down before history and restores the draft from the last line', async () => {
    const instance = mount(<InputHarness showSubmitted={false} />)
    await settle()
    instance.stdin.type('older')
    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance)).not.toContain('older')

    instance.stdin.type('line1')
    instance.stdin.type('\u001B[13;2u')
    instance.stdin.type('line2')
    await settle()
    expect(cleanFrame(instance)).toContain('line1')
    expect(cleanFrame(instance)).toContain('line2')

    // Up on the last row moves within the draft, not into history.
    instance.stdin.type('\u001B[A')
    await settle()
    expect(cleanFrame(instance)).not.toContain('older')
    instance.stdin.type('X')
    await settle()
    expect(cleanFrame(instance)).toContain('line1X')
    expect(cleanFrame(instance)).toContain('line2')
    expect(cleanFrame(instance)).not.toContain('older')

    // Down moves to the next row and clamps the longer column to its length.
    instance.stdin.type('\u001B[B')
    await settle()
    instance.stdin.type('Y')
    await settle()
    expect(cleanFrame(instance)).toContain('line2Y')

    // Up on the first row enters history and saves the multiline draft.
    instance.stdin.type('\u001B[A')
    instance.stdin.type('\u001B[A')
    await settle()
    expect(cleanFrame(instance)).toContain('older')
    expect(cleanFrame(instance)).not.toContain('line1X')

    // Down on the single-line history entry restores the multiline draft.
    instance.stdin.type('\u001B[B')
    await settle()
    expect(cleanFrame(instance)).toContain('line1X')
    expect(cleanFrame(instance)).toContain('line2Y')
  })

  it('moves across CJK wrapped rows with up/down instead of walking history', async () => {
    const width = 8
    const instance = mount(<InputHarness width={width} showSubmitted={false} />, width)
    await settle()
    instance.stdin.type('older')
    instance.stdin.type('\r')
    await settle()

    instance.stdin.type('一二三四五六七八')
    await settle()
    expect(cleanFrame(instance)).toContain('四五六')

    instance.stdin.type('\u001B[A') // row 3 col 4 -> row 2 col 4 (before 六)
    await settle()
    expect(cleanFrame(instance)).not.toContain('older')
    instance.stdin.type('X')
    await settle()
    expect(cleanFrame(instance)).toContain('四五X')
    expect(cleanFrame(instance)).not.toContain('older')

    instance.stdin.type('\u001B[A') // row 3 col 0 -> row 2 col 0 (before 四)
    await settle()
    instance.stdin.type('A')
    await settle()
    expect(cleanFrame(instance)).toContain('A四五X')
    expect(cleanFrame(instance)).not.toContain('older')

    instance.stdin.type('\u001B[B') // row 2 col 1 -> row 3 col 1, clamped before 六
    await settle()
    instance.stdin.type('B')
    await settle()
    expect(cleanFrame(instance)).toContain('B六七')
  })

  it('shows completion candidates with the active one marked and cycles on Tab', async () => {
    const instance = mount(<InputHarness width={40} showSubmitted={false} />)
    await settle()
    instance.stdin.type('/')
    await settle()
    instance.stdin.type('\t')
    await settle()
    const first = cleanFrame(instance)
    expect(first).toContain('▸ /route')
    expect(first).toContain('/team')
    expect(first).toContain('/help')
    expect(first).toContain('/history')
    expect(first.split('\n').filter((line) => line.includes('▸'))).toHaveLength(1)

    instance.stdin.type('\t')
    await settle()
    const second = cleanFrame(instance)
    expect(second).toContain('▸ /team')
    expect(second).not.toContain('▸ /route')

    const single = mount(<InputHarness width={40} showSubmitted={false} />)
    await settle()
    single.stdin.type('/he')
    await settle()
    single.stdin.type('\t')
    await settle()
    expect(cleanFrame(single)).toContain('▸ /help')
  })

  it('keeps candidate rows within 80 columns and truncates long lists around the selection', async () => {
    const many: CompletionConfig = {
      commands: Array.from({ length: 24 }, (_, index) => `/command-${String(index).padStart(2, '0')}-long-name`),
    }
    const width = 80
    const instance = mount(<InputHarness width={width} showSubmitted={false} completionConfig={many} />, width)
    await settle()
    instance.stdin.type('/')
    await settle()
    instance.stdin.type('\t')
    await settle()
    const lines = cleanFrame(instance).split('\n')
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width)
    const candidateLines = lines.filter((line) => line.includes('▸'))
    expect(candidateLines).toHaveLength(1)
    expect(candidateLines[0]).toContain('▸ /command-00-long-name')
    expect(candidateLines[0]).toContain('…')

    instance.stdin.type('\t')
    await settle()
    const nextLines = cleanFrame(instance).split('\n')
    for (const line of nextLines) expect(stringWidth(line)).toBeLessThanOrEqual(width)
    expect(nextLines.some((line) => line.includes('▸ /command-01-long-name'))).toBe(true)
  })

  it('renders the idle placeholder inline on the input row and removes it on typing', async () => {
    const instance = mount(<InputHarness showSubmitted={false} />, 60)
    await settle()
    const idle = cleanFrame(instance)
    const idleLines = idle.split('\n')
    expect(idleLines).toHaveLength(1)
    expect(idleLines[0]).toBe('› 输入任务，/help 查看命令')
    expect(stringWidth(idleLines[0]!)).toBeLessThanOrEqual(60)

    instance.stdin.type('x')
    await settle()
    const typed = cleanFrame(instance)
    expect(typed).not.toContain('输入任务，/help 查看命令')
    expect(typed).toContain('› x')
  })

  it('hides the cursor and keeps the draft editable while busy, ignoring Enter', async () => {
    expect(promptCursorActive(true, 0, 0)).toBe(false)
    expect(promptCursorActive(false, 0, 0)).toBe(true)
    expect(promptCursorActive(false, 1, 0)).toBe(false)

    const instance = mount(<InputHarness busy initialValue="待发送草稿" />)
    await settle()
    const visible = cleanFrame(instance)
    expect(visible).toContain('待发送草稿')
    // The old separate busy-hint row is gone; the App status line owns it.
    expect(visible).not.toContain('输入任务，/help 查看命令')
    expect(visible).not.toContain('回车暂不可提交')

    instance.stdin.type('\r')
    await settle()
    const after = cleanFrame(instance)
    expect(after).toContain('待发送草稿')
    expect(after).not.toContain('SUBMITTED:待发送草稿')
  })

  it('keeps the inline placeholder while busy with an empty draft and still ignores Enter', async () => {
    const instance = mount(<InputHarness busy />, 60)
    await settle()
    const visible = cleanFrame(instance)
    expect(visible).toContain('› 输入任务，/help 查看命令')
    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance).split('\n')[1]).toBe('SUBMITTED:')
  })

  it('shows a short no-match hint on Tab without candidates and clears it on edit', async () => {
    const instance = mount(<InputHarness width={40} showSubmitted={false} />)
    await settle()
    instance.stdin.type('/agent zz')
    await settle()
    instance.stdin.type('\t')
    await settle()
    let visible = cleanFrame(instance)
    expect(visible).toContain('无匹配命令/角色')
    expect(visible).toContain('/agent zz')

    instance.stdin.type('x')
    await settle()
    visible = cleanFrame(instance)
    expect(visible).not.toContain('无匹配命令/角色')
    expect(visible).toContain('/agent zzx')

    const unknown = mount(<InputHarness width={40} showSubmitted={false} />)
    await settle()
    unknown.stdin.type('/zz')
    await settle()
    unknown.stdin.type('\t')
    await settle()
    expect(cleanFrame(unknown)).toContain('无匹配命令/角色')
    expect(cleanFrame(unknown)).toContain('/zz')
  })

  it('inserts newlines on alt+enter (legacy meta+return and kitty alt) without submitting', async () => {
    const instance = mount(<InputHarness />)
    await settle()
    instance.stdin.type('第一行')
    instance.stdin.type('\x1b\r')
    instance.stdin.type('第二行')
    instance.stdin.type('\x1b[13;3u')
    instance.stdin.type('第三行')
    await settle()
    const multiline = cleanFrame(instance)
    expect(multiline).toContain('第一行')
    expect(multiline).toContain('第二行')
    expect(multiline).toContain('第三行')
    expect(multiline).not.toContain('SUBMITTED:第一行')

    instance.stdin.type('\r')
    await settle()
    expect(cleanFrame(instance)).toContain('SUBMITTED:第一行\n第二行\n第三行')
  })

  it('only intercepts ? when shortcuts are enabled and can hand Esc to App', async () => {
    let opened = 0
    const intercepted = mount(
      <InputHarness shortcutsEnabled onShortcuts={() => { opened += 1 }} showSubmitted={false} />,
    )
    await settle()
    intercepted.stdin.type('?')
    await settle()
    expect(opened).toBe(1)
    expect(cleanFrame(intercepted)).toContain('输入任务，/help 查看命令')
    expect(cleanFrame(intercepted)).not.toContain('› ?')

    const plain = mount(<InputHarness showSubmitted={false} />)
    await settle()
    plain.stdin.type('?')
    await settle()
    expect(cleanFrame(plain)).toContain('› ?')

    const esc = mount(<InputHarness initialValue="abc" escapeToApp showSubmitted={false} />)
    await settle()
    esc.stdin.type('\x1b')
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 60))
    await settle()
    expect(cleanFrame(esc)).toContain('abc')
  })
})
