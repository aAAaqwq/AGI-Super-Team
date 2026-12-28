import type { ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Conductor } from '@ast/conductor'
import { App } from '../src/ui/App.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import {
  cleanupVisual,
  makeHarness,
  manifest,
  now,
  plainLines,
  renderApp,
  replyConductor,
  submit,
  trackInstance,
  waitForFrame,
  type AppHarness,
} from './helpers/visual-harness.js'
import type { ChatSession } from '../src/sessions/store.js'

afterEach(cleanupVisual)

function renderChat(harness: AppHarness, session: ChatSession, conductor: Conductor): InkTestInstance {
  const element = (
    <App
      session={session}
      resumed={false}
      mode="mock"
      workspace={harness.workspace}
      configWorkspace={harness.workspace}
      conductor={conductor}
      broker={harness.broker}
      sessionStore={harness.store}
      manifest={manifest}
      model="mock"
      version="0.0.0"
      home={harness.home}
    />
  ) as ReactElement
  return trackInstance(renderInk(element, { columns: 100, rows: 32 }))
}

describe('session model/effort commands and rewind', () => {
  it('applies /model and /effort to the next chatTurn and shows them in the footer', async () => {
    const harness = makeHarness()
    const calls: Parameters<Conductor['chatTurn']>[0][] = []
    const conductor = replyConductor('模型回复', (input) => {
      calls.push(input)
    })
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })

    await submit(instance, '/model override-model')
    await waitForFrame(instance, (frame) => frame.includes('已切换当前会话模型：override-model'))
    await submit(instance, '/effort high')
    const applied = await waitForFrame(instance, (frame) => frame.includes('已设置思考强度：high'))
    expect(applied).toContain('override-model · effort high')

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('模型回复'))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ message: '你好', model: 'override-model', reasoningEffort: 'high' })
    const stored = harness.store.load(harness.session.id).session
    expect(stored).toMatchObject({ model: 'override-model', effort: 'high' })

    await submit(instance, '/model default')
    await waitForFrame(instance, (frame) => frame.includes('已恢复默认模型'))
    await submit(instance, '/effort default')
    const cleared = await waitForFrame(instance, (frame) => frame.includes('已恢复默认思考强度'))
    expect(plainLines(cleared).at(-1) ?? '').not.toContain('effort high')
    expect(plainLines(cleared).at(-1) ?? '').toContain('mock · ceo')
    await submit(instance, '第二轮')
    await waitForFrame(instance, (frame) => frame.includes('模型回复') && calls.length === 2)
    expect(calls[1]?.model).toBeUndefined()
    expect(calls[1]?.reasoningEffort).toBeUndefined()
  })

  it('/rewind resets the live chat and shows only messages before the chosen turn', async () => {
    const harness = makeHarness()
    const session = harness.store.save({
      ...harness.session,
      messages: [
        { id: 'u1', role: 'user', text: '第一轮问题', at: now(1) },
        { id: 'a1', role: 'assistant', text: '第一轮回答', at: now(2), agent: 'ceo' },
        { id: 'u2', role: 'user', text: '第二轮问题', at: now(3) },
        { id: 'a2', role: 'assistant', text: '第二轮回答', at: now(4), agent: 'cto' },
      ],
      agentSessions: { ceo: 'session-1', cto: 'session-2' },
      agentSeen: { ceo: 2, cto: 4 },
    })
    let resets = 0
    const base = replyConductor('不应调用')
    const conductor = {
      ...base,
      resetChat: async () => {
        resets += 1
      },
    } as unknown as Conductor
    const instance = renderChat(harness, session, conductor)
    await settle()

    await submit(instance, '/rewind')
    const listed = await waitForFrame(instance, (frame) => frame.includes('可回退对话'))
    expect(listed).toContain('第一轮问题')
    expect(listed).toContain('第二轮问题')

    await submit(instance, '/rewind 2')
    const rewound = await waitForFrame(instance, (frame) => frame.includes('已回到第 2 轮之前'))
    expect(resets).toBe(1)
    const lines = plainLines(rewound)
    expect(lines.some((line) => line.includes('第一轮问题'))).toBe(true)
    expect(lines.some((line) => line.includes('第二轮问题'))).toBe(false)
    const stored = harness.store.load(session.id).session
    expect(stored.messages.map((message) => message.text)).toEqual(['第一轮问题', '第一轮回答'])
    expect(stored.agentSessions).toEqual({})
    expect(stored.agentSeen).toEqual({})
  })
})
