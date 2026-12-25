import { describe, expect, it } from 'vitest'
import type { ChatTurnEvent } from '@ast/conductor'
import { applyConductorEvent, chatErrorText, type ChatItem } from '../src/render/chat.js'

function base(seq: number, runId = 'run-chat-1') {
  return {
    runId,
    seq,
    at: `2026-12-24T00:00:0${seq}.000Z`,
    state: 'chatting' as const,
  }
}

function processTexts(items: readonly ChatItem[]): string[] {
  return items
    .filter((item): item is Extract<ChatItem, { kind: 'process' }> => item.kind === 'process')
    .map((item) => item.text)
}

describe('chat turn event reducer (M1c)', () => {
  it('ignores chat.turn.started and renders delegation start/finish as one checked line', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'chat.turn.started',
      chatId: 'chat-1',
      agent: 'ceo',
      userMessage: '设计限流 API',
    })
    expect(items).toEqual([])

    items = applyConductorEvent(items, {
      ...base(2),
      type: 'delegation.started',
      childRunId: 'run-child-1',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: ['cfo'],
      children: ['cto', 'cfo'],
      brief: '设计限流 API',
      intent: '技术设计',
      assumption: null,
      teamSize: 2,
    })
    expect(processTexts(items)).toEqual(['  ⇢ CEO → CTO、CFO'])
    const started = items[0]
    expect(started?.kind === 'process' ? started.toolPhase : '').toBe('start')

    items = applyConductorEvent(items, {
      ...base(3),
      type: 'delegation.finished',
      childRunId: 'run-child-1',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: ['cfo'],
      children: ['cto', 'cfo'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: { decision: 'approve', reviewer: 'governor' },
      error: null,
      summary: '子 run 完成',
    })
    expect(items).toHaveLength(1)
    const finished = items[0]
    expect(finished?.kind === 'process' ? finished.text : '').toBe('  ✓ CEO → CTO、CFO 完成')
    expect(finished?.kind === 'process' ? finished.tone : '').toBe('info')
    expect(finished?.kind === 'process' ? finished.toolPhase : '').toBe('end')
  })

  it('marks Governor reject/pending as 未通过复核 even when the child run succeeded', () => {
    for (const decision of ['reject', 'pending'] as const) {
      let items: ChatItem[] = []
      items = applyConductorEvent(items, {
        ...base(1),
        type: 'delegation.started',
        childRunId: 'run-child-g',
        fromRole: 'ceo',
        primary: 'cto',
        supporting: [],
        children: ['cto'],
        brief: '评审',
        intent: '复核',
        assumption: null,
        teamSize: 1,
      })
      items = applyConductorEvent(items, {
        ...base(2),
        type: 'delegation.finished',
        childRunId: 'run-child-g',
        fromRole: 'ceo',
        primary: 'cto',
        supporting: [],
        children: ['cto', 'governor'],
        status: 'succeeded',
        receiptStatus: 'pending',
        governor: { decision },
        error: null,
      })
      expect(items).toHaveLength(1)
      const item = items[0]
      expect(item?.kind === 'process' ? item.text : '').toBe('  ✗ CEO → CTO、GOVERNOR · 未通过复核')
      expect(item?.kind === 'process' ? item.tone : '').toBe('error')
    }
  })

  it('shows failed/cancelled delegations with human error + AST code', () => {
    let failed: ChatItem[] = []
    failed = applyConductorEvent(failed, {
      ...base(1),
      type: 'delegation.finished',
      childRunId: 'run-child-f',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto'],
      status: 'failed',
      receiptStatus: 'failed',
      governor: null,
      error: { code: 'AST_EXECUTOR_TIMEOUT', message: '子任务超时' },
      summary: '子任务超时 [AST_EXECUTOR_TIMEOUT]',
    })
    expect(processTexts(failed)).toEqual(['  ✗ CEO → CTO 失败：子任务超时 [AST_EXECUTOR_TIMEOUT]'])
    expect(failed[0]?.kind === 'process' ? failed[0].tone : '').toBe('error')

    let cancelled: ChatItem[] = []
    cancelled = applyConductorEvent(cancelled, {
      ...base(2),
      type: 'delegation.finished',
      childRunId: 'run-child-c',
      fromRole: 'ceo',
      primary: 'cfo',
      supporting: [],
      children: ['cfo'],
      status: 'cancelled',
      receiptStatus: 'failed',
      governor: null,
      error: { code: 'AST_EXECUTOR_CANCELLED', message: '用户 Ctrl-C' },
    })
    expect(processTexts(cancelled)).toEqual(['  ✗ CEO → CFO 已取消：用户 Ctrl-C [AST_EXECUTOR_CANCELLED]'])
  })

  it('adds /new guidance to resume failures without duplicating an existing hint', () => {
    expect(chatErrorText('AST_DSH_RESUME_FAILED', '会话无法恢复：not found')).toBe(
      '会话无法恢复：not found；请使用 /new 新建会话',
    )
    expect(chatErrorText('AST_DSH_RESUME_FAILED', '会话无法恢复，请使用 /new 新建会话')).toBe(
      '会话无法恢复，请使用 /new 新建会话',
    )
    expect(chatErrorText('AST_EXECUTOR_RESUME_FAILED', '子会话无法恢复')).toBe(
      '子会话无法恢复；请使用 /new 新建会话',
    )
    expect(chatErrorText('AST_DSH_TIMEOUT', '超时')).toBe('超时')

    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'error',
      code: 'AST_DSH_RESUME_FAILED',
      message: '会话无法恢复：not found',
    })
    const error = items[0]
    expect(error?.kind === 'error' ? error.code : '').toBe('AST_DSH_RESUME_FAILED')
    expect(error?.kind === 'error' ? error.message : '').toContain('/new')
  })

  it('accepts a full chat turn sequence and closes streaming text on receipt', () => {
    const events: ChatTurnEvent[] = [
      { ...base(1), type: 'chat.turn.started', chatId: 'chat-1', agent: 'ceo', userMessage: 'hi' },
      { ...base(2), type: 'text', taskId: 'run-chat-1', role: 'ceo', text: '你好，' },
      { ...base(3), type: 'text', taskId: 'run-chat-1', role: 'ceo', text: '我是 CEO。' },
    ]
    let items: ChatItem[] = []
    for (const event of events) items = applyConductorEvent(items, event)
    expect(items).toHaveLength(1)
    expect(items[0]?.kind === 'assistant' ? items[0].text : '').toBe('你好，我是 CEO。')
    expect(items[0]?.kind === 'assistant' ? items[0].streaming : false).toBe(true)
  })
})
