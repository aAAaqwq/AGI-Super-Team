import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

function renderChat(
  harness: AppHarness,
  session: ChatSession,
  conductor: Conductor,
  options: { readonly resumePicker?: boolean; readonly columns?: number; readonly rows?: number } = {},
): InkTestInstance {
  const element = (
    <App
      session={session}
      resumed={false}
      {...(options.resumePicker !== undefined ? { resumePicker: options.resumePicker } : {})}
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
  return trackInstance(renderInk(element, { columns: options.columns ?? 100, rows: options.rows ?? 32 }))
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
    const listed = await waitForFrame(instance, (frame) => frame.includes('选择回退轮次'))
    expect(listed).toContain('第一轮问题')
    expect(listed).toContain('第二轮问题')

    instance.stdin.type('\u001b[B')
    await settle()
    instance.stdin.type('\r')
    await settle()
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

  it('/resume opens a session picker with previews and switches on Enter', async () => {
    const harness = makeHarness()
    harness.store.save({
      ...harness.session,
      id: 'chat-preview-a',
      updatedAt: now(1),
      messages: [{ id: 'a1', role: 'user', text: '会话 A 的原始问题', at: now(1) }],
    })
    harness.store.save({
      ...harness.session,
      id: 'chat-preview-b',
      updatedAt: now(2),
      messages: [{ id: 'b1', role: 'user', text: '会话 B 的原始问题', at: now(2) }],
    })
    const instance = renderChat(harness, harness.session, replyConductor('不应调用'))
    await settle()

    await submit(instance, '/resume')
    const opened = await waitForFrame(instance, (frame) => frame.includes('选择会话') && frame.includes('预览'))
    expect(opened).toContain('chat-preview-b')
    expect(opened).toContain('会话 B 的原始问题')

    instance.stdin.type('\u001b[B')
    await settle()
    const moved = await waitForFrame(instance, (frame) => frame.includes('会话 A 的原始问题'))
    expect(moved).toContain('chat-preview-a')

    instance.stdin.type('\r')
    await settle()
    const resumed = await waitForFrame(instance, (frame) => frame.includes('已恢复会话 chat-preview-a'))
    expect(resumed).toContain('会话 A 的原始问题')
  })

  it('/rewind opens a turn picker with the selected exchange preview', async () => {
    const harness = makeHarness()
    const session = harness.store.save({
      ...harness.session,
      messages: [
        { id: 'u1', role: 'user', text: '第一轮问题', at: now(1) },
        { id: 'a1', role: 'assistant', text: '第一轮回答', at: now(2), agent: 'ceo' },
        { id: 'u2', role: 'user', text: '第二轮问题', at: now(3) },
        { id: 'a2', role: 'assistant', text: '第二轮回答', at: now(4), agent: 'cto' },
      ],
    })
    const base = replyConductor('不应调用')
    const conductor = { ...base, resetChat: async () => {} } as unknown as Conductor
    const instance = renderChat(harness, session, conductor)
    await settle()

    await submit(instance, '/rewind')
    const opened = await waitForFrame(instance, (frame) => frame.includes('选择回退轮次') && frame.includes('预览'))
    expect(opened).toContain('第一轮问题')
    expect(opened).toContain('第一轮回答')

    instance.stdin.type('\u001b[B')
    await settle()
    const moved = await waitForFrame(instance, (frame) => frame.includes('第二轮回答'))
    expect(moved).toContain('第二轮问题')

    instance.stdin.type('\r')
    await settle()
    await waitForFrame(instance, (frame) => frame.includes('已回到第 2 轮之前'))
    expect(harness.store.load(session.id).session.messages.map((message) => message.text)).toEqual([
      '第一轮问题',
      '第一轮回答',
    ])
  })

  it('opens the resume picker on startup and Esc returns to the composer', async () => {
    const harness = makeHarness()
    harness.store.save({
      ...harness.session,
      id: 'chat-startup-preview',
      updatedAt: now(2),
      messages: [{ id: 's1', role: 'user', text: '启动预览内容', at: now(2) }],
    })
    const instance = renderChat(harness, harness.session, replyConductor('不应调用'), { resumePicker: true })
    const opened = await waitForFrame(instance, (frame) => frame.includes('选择会话') && frame.includes('启动预览内容'))
    expect(opened).not.toContain(harness.session.id)

    instance.stdin.type('\u001b')
    await settle()
    const closed = await waitForFrame(instance, (frame) => frame.includes('输入任务，/help 查看命令'))
    expect(closed).not.toContain('选择会话')
  })

  it('explains when startup resume has no sessions or cannot read the store', async () => {
    const empty = makeHarness()
    const emptyInstance = renderChat(empty, empty.session, replyConductor('不应调用'), { resumePicker: true })
    await waitForFrame(emptyInstance, (frame) => frame.includes('没有可恢复的会话；已打开新会话。'))

    const broken = makeHarness()
    vi.spyOn(broken.store, 'list').mockImplementation(() => {
      throw new Error('session store unavailable')
    })
    const brokenInstance = renderChat(broken, broken.session, replyConductor('不应调用'), { resumePicker: true })
    await waitForFrame(brokenInstance, (frame) => frame.includes('读取会话列表失败：session store unavailable'))
  })
})
