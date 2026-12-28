import { useCallback, useRef, useState, type ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { EventList, settleUnfinishedItems, splitTranscript } from '../src/ui/EventList.js'
import { PromptInput } from '../src/ui/PromptInput.js'
import { createInputState, reduceInput, type InputAction, type InputState } from '../src/ui/input-model.js'
import type { ChatItem } from '../src/render/chat.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

function TranscriptHarness({
  items,
  busy,
  width = 80,
  onRenderItem,
}: {
  readonly items: readonly ChatItem[]
  readonly busy: boolean
  readonly width?: number
  readonly onRenderItem: (item: ChatItem) => void
}): ReactElement {
  const [inputState, setInputState] = useState<InputState>(() => createInputState())
  const inputRef = useRef(inputState)
  const applyAction = useCallback((action: InputAction) => {
    const transition = reduceInput(inputRef.current, action)
    inputRef.current = transition.state
    setInputState(transition.state)
  }, [])
  return (
    <>
      <EventList items={items} busy={busy} width={width} onRenderItem={onRenderItem} />
      <PromptInput state={inputState} onAction={applyAction} width={width} />
    </>
  )
}

function streamingAnswer(text: string, streaming: boolean): ChatItem {
  return {
    kind: 'assistant',
    id: 'a-live',
    runId: 'run-live',
    taskId: 'task-live',
    role: 'ceo',
    text,
    at: '2026-12-24T00:00:02.000Z',
    streaming,
  }
}

function bigMarkdown(prefix: string): string {
  const section = [
    `## ${prefix} 结论`,
    '',
    '这是 **重点** 与 `inline code`，还有中文说明。',
    '',
    '| 角色 | 任务 | 状态 |',
    '| :--- | :--- | :---: |',
    '| ceo | 整理并汇总团队方案 | done |',
    '| cto | 设计限流 API 与接口定义并评审可观测性 | running |',
    '',
    '```ts',
    `const marker = "${prefix}"`,
    'export function allow(user: string): boolean { return user.length > 0 }',
    '```',
    '',
  ].join('\n')
  return Array.from({ length: 20 }, (_, index) => `${section}第 ${index + 1} 段补充说明。\n`).join('\n')
}

describe('AC17: Static transcript render counts', () => {
  it('does not re-render history for 200 typed chars or a 5 KB streaming answer', async () => {
    const historyAnswer = bigMarkdown('历史回答')
    const historyReceipt: ChatItem = {
      kind: 'receipt',
      id: 'rcpt-history',
      runId: 'run-history',
      receipt: {
        schemaVersion: 1,
        receipt_id: 'receipt-history',
        run_id: 'run-history',
        task_id: null,
        status: 'pending',
        contract_hash: 'a'.repeat(64),
        policy_hash: 'b'.repeat(64),
        skill_refs: [],
        agents_invoked: ['ceo'],
        skills_invoked: [],
        artifacts: [],
        evidence: [],
        approvals: [],
        extension_manifest: [],
        created_at: '2026-12-24T00:00:01.000Z',
      },
      at: '2026-12-24T00:00:01.000Z',
    }
    const history: ChatItem[] = [
      { kind: 'user', id: 'u-history', text: '整理技术方案', at: '2026-12-24T00:00:00.000Z' },
      {
        kind: 'assistant',
        id: 'a-history',
        runId: 'run-history',
        taskId: 'task-history',
        role: 'ceo',
        text: historyAnswer,
        at: '2026-12-24T00:00:01.000Z',
        streaming: false,
      },
      historyReceipt,
    ]
    const counts = new Map<string, number>()
    const onRenderItem = (item: ChatItem): void => {
      counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
    }

    const instance = renderInk(<TranscriptHarness items={history} busy={false} onRenderItem={onRenderItem} />)
    instances.push(instance)
    await settle()
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    const initialFrame = instance.lastFrame() ?? ''
    expect(initialFrame).toContain('整理技术方案')
    expect(initialFrame).toContain('历史回答')

    // 200 individual keystrokes each re-render the harness (input lives in parent state).
    for (const character of 'x'.repeat(200)) instance.stdin.type(character)
    await settle()
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    expect(instance.lastFrame() ?? '').toContain('xxxxxxxxxx')

    const liveAnswer = bigMarkdown('新回答')
    expect(liveAnswer.length).toBeGreaterThan(5000)

    // Streaming begins: live item stays in the active area, never in Static.
    instance.rerender(
      <TranscriptHarness items={[...history, streamingAnswer('', true)]} busy onRenderItem={onRenderItem} />,
    )
    await settle()
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    expect(counts.get('a-live') ?? 0).toBe(0)

    // Streaming chunks grow to ~5 KB while the static history must stay untouched.
    instance.rerender(
      <TranscriptHarness
        items={[...history, streamingAnswer(liveAnswer.slice(0, Math.floor(liveAnswer.length / 2)), true)]}
        busy
        onRenderItem={onRenderItem}
      />,
    )
    await settle()
    instance.rerender(
      <TranscriptHarness items={[...history, streamingAnswer(liveAnswer, true)]} busy onRenderItem={onRenderItem} />,
    )
    await settle()
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    expect(counts.get('a-live') ?? 0).toBe(0)

    // Completion moves the 5 KB answer into Static exactly once.
    instance.rerender(
      <TranscriptHarness items={[...history, streamingAnswer(liveAnswer, false)]} busy={false} onRenderItem={onRenderItem} />,
    )
    await settle()
    expect(counts.get('a-live')).toBe(1)
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    expect(instance.lastFrame() ?? '').toContain('新回答 结论')

    // Typing after completion still never re-renders the committed history.
    for (const character of 'y'.repeat(120)) instance.stdin.type(character)
    await settle()
    expect(counts.get('u-history')).toBe(1)
    expect(counts.get('a-history')).toBe(1)
    expect(counts.get('rcpt-history')).toBe(1)
    expect(counts.get('a-live')).toBe(1)
    expect(instance.lastFrame() ?? '').toContain('yyyyyyyyyy')
  })
})

describe('welcome block static stability', () => {
  it('renders the welcome block once inside Static and never re-renders it while typing or streaming', async () => {
    const welcome: ChatItem = {
      kind: 'welcome',
      id: 'welcome:chat-a5d3b840-03a1-4e00-a64d-08e46781d368',
      at: '2026-12-24T00:00:00.000Z',
      state: 'waiting',
      mode: 'live',
      model: 'deepseek-flash',
      agent: 'ceo',
      workspace: '/Users/daniel/Documents/MyVault',
      home: '/Users/daniel',
      sessionId: 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368',
    }
    const user: ChatItem = { kind: 'user', id: 'u', text: '你好', at: '2026-12-24T00:00:01.000Z' }
    const counts = new Map<string, number>()
    const onRenderItem = (item: ChatItem): void => {
      counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
    }
    const instance = renderInk(
      <TranscriptHarness items={[welcome, user]} busy={false} onRenderItem={onRenderItem} />,
      { columns: 80, rows: 24 },
    )
    instances.push(instance)
    await settle()
    expect(counts.get(welcome.id)).toBe(1)
    const frame = instance.lastFrame() ?? ''
    expect(frame).toContain('AST Conductor')
    expect(frame).toContain('● live · deepseek-flash · ceo')
    expect(frame).toContain('~/Documents/MyVault · 会话 a5d3b840')
    expect(frame).toContain('╭─────╮')

    for (const character of 'x'.repeat(50)) instance.stdin.type(character)
    await settle()
    expect(counts.get(welcome.id)).toBe(1)

    instance.rerender(
      <TranscriptHarness items={[welcome, user, streamingAnswer('', true)]} busy onRenderItem={onRenderItem} />,
    )
    await settle()
    expect(counts.get(welcome.id)).toBe(1)
  })
})

describe('splitTranscript stability boundaries', () => {
  const user: ChatItem = { kind: 'user', id: 'u', text: 'hi', at: '2026-12-24T00:00:00.000Z' }
  const stableAssistant: ChatItem = {
    kind: 'assistant',
    id: 'a',
    runId: 'r',
    taskId: 't',
    role: 'ceo',
    text: 'answer',
    at: '2026-12-24T00:00:01.000Z',
    streaming: false,
  }
  const streamingAssistant: ChatItem = { ...stableAssistant, id: 'a-stream', streaming: true }
  const toolStart: ChatItem = {
    kind: 'process',
    id: 'p-start',
    runId: 'r',
    role: 'ceo',
    taskId: 't',
    text: '  ⎿ ▸ ceo tool · 进行中',
    at: '2026-12-24T00:00:02.000Z',
    tone: 'info',
    toolKey: 'k',
    toolPhase: 'start',
    toolLabel: 'tool',
  }
  const toolEnd: ChatItem = { ...toolStart, id: 'p-end', toolPhase: 'end', text: '  ⎿ ✓ ceo tool 完成' }
  const receipt: ChatItem = {
    kind: 'receipt',
    id: 'rcpt',
    runId: 'r',
    receipt: {
      schemaVersion: 1,
      receipt_id: 'receipt-1',
      run_id: 'r',
      task_id: null,
      status: 'pending',
      contract_hash: 'a'.repeat(64),
      policy_hash: 'b'.repeat(64),
      skill_refs: [],
      agents_invoked: ['ceo'],
      skills_invoked: [],
      artifacts: [],
      evidence: [],
      approvals: [],
      extension_manifest: [],
      created_at: '2026-12-24T00:00:03.000Z',
    },
    at: '2026-12-24T00:00:03.000Z',
  }

  it('commits everything when not busy', () => {
    const split = splitTranscript([user, streamingAssistant, toolStart, receipt], false)
    expect(split.completed).toHaveLength(4)
    expect(split.active).toEqual([])
  })

  it('keeps the unstable tail (streaming text, in-flight tool, unfinalized receipt) active', () => {
    const streaming = splitTranscript([user, streamingAssistant, stableAssistant], true)
    expect(streaming.completed.map((item) => item.id)).toEqual(['u'])
    expect(streaming.active.map((item) => item.id)).toEqual(['a-stream', 'a'])

    const tool = splitTranscript([user, stableAssistant, toolStart, toolEnd], true)
    expect(tool.completed.map((item) => item.id)).toEqual(['u', 'a'])
    expect(tool.active.map((item) => item.id)).toEqual(['p-start', 'p-end'])

    const receiptSplit = splitTranscript([user, stableAssistant, receipt], true)
    expect(receiptSplit.completed.map((item) => item.id)).toEqual(['u', 'a'])
    expect(receiptSplit.active.map((item) => item.id)).toEqual(['rcpt'])

    const stable = splitTranscript([user, stableAssistant, toolEnd], true)
    expect(stable.completed).toHaveLength(3)
    expect(stable.active).toEqual([])

    // A completed receipt from an earlier run stays static during a new run.
    const nextRunUser: ChatItem = { kind: 'user', id: 'u-next', text: 'next', at: '2026-12-24T00:01:00.000Z' }
    const nextRunReceipt: ChatItem = { ...receipt, id: 'rcpt-next', runId: 'run-next' }
    const withNextRun = splitTranscript(
      [user, stableAssistant, receipt, nextRunUser, streamingAssistant],
      true,
      'run-next',
    )
    expect(withNextRun.completed.map((item) => item.id)).toEqual(['u', 'a', 'rcpt', 'u-next'])
    expect(withNextRun.active.map((item) => item.id)).toEqual(['a-stream'])

    const currentReceipt = splitTranscript([user, nextRunUser, nextRunReceipt], true, 'run-next')
    expect(currentReceipt.completed.map((item) => item.id)).toEqual(['u', 'u-next'])
    expect(currentReceipt.active.map((item) => item.id)).toEqual(['rcpt-next'])
  })

  it('settles leftover streaming/tool-start items so a failed run cannot pin later history active', () => {
    const unfinished = [user, streamingAssistant, toolStart]
    const settled = settleUnfinishedItems(unfinished)
    expect(settled).not.toBe(unfinished)
    const assistant = settled[1]
    expect(assistant?.kind === 'assistant' ? assistant.streaming : true).toBe(false)
    const tool = settled[2]
    expect(tool?.kind === 'process' ? tool.toolPhase : 'missing').toBeUndefined()
    expect(tool?.kind === 'process' ? tool.tone : '').toBe('error')
    expect(tool?.kind === 'process' ? tool.text : '').toContain('未完成')
    expect(tool?.kind === 'process' ? tool.text : '').toBe('  ⎿ ✗ ceo tool（未完成）')
    // Already-stable transcripts keep their identity (no redundant state update).
    const stable = [user, stableAssistant, toolEnd]
    expect(settleUnfinishedItems(stable)).toBe(stable)
    // After settling, a new run's history is committed once and only new items are active.
    const nextRun = [...settled, { kind: 'user', id: 'u2', text: 'next', at: '2026-12-24T00:01:00.000Z' } as ChatItem]
    const split = splitTranscript(nextRun, true)
    expect(split.completed.map((item) => item.id)).toEqual(['u', 'a-stream', 'p-start', 'u2'])
    expect(split.active).toEqual([])
  })
})
