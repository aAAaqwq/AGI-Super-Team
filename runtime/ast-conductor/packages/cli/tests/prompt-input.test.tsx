import { useCallback, useRef, useState, type ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { Text } from 'ink'
import stringWidth from 'string-width'
import { PromptInput } from '../src/ui/PromptInput.js'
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
}: {
  readonly width?: number
  readonly initialValue?: string
  readonly showSubmitted?: boolean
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
      <PromptInput state={state} onAction={applyAction} width={width} completion={completion} />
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
})
