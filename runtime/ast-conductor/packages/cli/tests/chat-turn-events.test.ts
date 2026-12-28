import { describe, expect, it } from 'vitest'
import type { ChatTurnEvent } from '@ast/conductor'
import { applyConductorEvent, chatErrorText, formatReceiptSummary, type ChatItem } from '../src/render/chat.js'
import { settleUnfinishedItems } from '../src/ui/EventList.js'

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
    expect(processTexts(items)).toEqual(['⏺ ast_delegate → cto、cfo'])
    const started = items[0]
    expect(started?.kind === 'process' ? started.toolPhase : '').toBe('start')
    expect(started?.kind === 'process' ? started.tone : '').toBe('accent')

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
      summary: '子任务完成',
    })
    expect(items).toHaveLength(1)
    const finished = items[0]
    expect(finished?.kind === 'process' ? finished.text : '').toBe('⏺ ast_delegate → cto、cfo')
    expect(finished?.kind === 'process' ? finished.tone : '').toBe('success')
    expect(finished?.kind === 'process' ? finished.toolPhase : '').toBe('end')
  })

  it('marks Governor reject as 未通过 and pending as 待定 even when the child run succeeded', () => {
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
      const expected = decision === 'pending' ? '待定 — 尚未收到复核结论' : '未通过'
      expect(item?.kind === 'process' ? item.text : '').toBe(`⏺ ast_delegate → cto、governor · ${expected}`)
      expect(item?.kind === 'process' ? item.tone : '').toBe('warn')
    }
  })

  it('explains Governor failure reasons in human copy instead of raw internal English', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'delegation.started',
      childRunId: 'run-child-p',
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
      childRunId: 'run-child-p',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto', 'governor'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: {
        decision: 'pending',
        reviewer: 'governor',
        rationale: 'Missing structured governor.review tool event',
      },
      error: null,
    })
    const text = items[0]?.kind === 'process' ? items[0].text : ''
    expect(text).toBe('⏺ ast_delegate → cto、governor · 待定 — 尚未收到复核结论')
    expect(text).not.toContain('未通过复核')
    expect(text).not.toContain('结构化')
    expect(text).not.toContain('Missing structured')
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
    expect(processTexts(failed)).toEqual(['⏺ ast_delegate → cto 失败：子任务超时 [AST_EXECUTOR_TIMEOUT]'])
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
    expect(processTexts(cancelled)).toEqual(['⏺ ast_delegate → cfo 已取消：用户 Ctrl-C [AST_EXECUTOR_CANCELLED]'])
  })

  it('truncates long delegation summaries with a single-character ellipsis', () => {
    const items = applyConductorEvent([], {
      ...base(1),
      type: 'delegation.finished',
      childRunId: 'run-child-long',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto'],
      status: 'failed',
      receiptStatus: 'failed',
      governor: null,
      error: null,
      summary: '很长'.repeat(80),
    })
    const text = processTexts(items)[0] ?? ''
    expect(text).toContain('…')
    expect(text).not.toContain('...')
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

  it('keeps tool rows concise and single-line, drops payloads, and pairs parallel calls FIFO', () => {
    const longSkillOutput = `<skill_content name="architecture-decision">\n<skill_resources>\n${'x'.repeat(400)}\n</skill_resources>`
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'skill',
      phase: 'start',
      input: { name: 'architecture-decision', prompt: `多行\n${'参数'.repeat(80)}` },
    })
    items = applyConductorEvent(items, {
      ...base(2),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'skill',
      phase: 'end',
      output: longSkillOutput,
    })
    expect(items).toHaveLength(1)
    const skill = items[0]
    const skillText = skill?.kind === 'process' ? skill.text : ''
    expect(skillText).toContain('skill')
    expect(skillText).toContain('architecture-decision')
    expect(skillText).toContain('完成')
    expect(skillText.startsWith('  ⎿ ✓')).toBe(true)
    expect(skill?.kind === 'process' ? skill.tone : '').toBe('success')
    expect(skillText).not.toContain('\n')
    expect(skillText).not.toContain('<skill_content')
    expect(skillText).not.toContain('参数参数')

    // Two parallel subagent launches share the tool name; the first end must
    // complete the first start (FIFO), and a launch result is not "完成".
    let parallel: ChatItem[] = []
    parallel = applyConductorEvent(parallel, {
      ...base(1),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'subagent',
      phase: 'start',
      input: { description: '数据边界与契约深潜', prompt: '你是 backend-architect\n...' },
    })
    parallel = applyConductorEvent(parallel, {
      ...base(2),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'subagent',
      phase: 'start',
      input: { description: '可靠性交付与退出门深潜', prompt: '你是 devops-automator\n...' },
    })
    parallel = applyConductorEvent(parallel, {
      ...base(3),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'subagent',
      phase: 'end',
      output: 'started subagent svc-boundary-depth',
    })
    const afterFirstEnd = parallel.filter((item): item is Extract<ChatItem, { kind: 'process' }> => item.kind === 'process')
    expect(afterFirstEnd[0]).toMatchObject({ toolPhase: 'end', tone: 'info' })
    expect(afterFirstEnd[0]?.text).toContain('数据边界与契约深潜')
    expect(afterFirstEnd[0]?.text).toContain('已启动')
    expect(afterFirstEnd[0]?.text).not.toContain('完成')
    expect(afterFirstEnd[1]).toMatchObject({ toolPhase: 'start' })
    expect(afterFirstEnd[1]?.text).toContain('可靠性交付与退出门深潜')
    expect(afterFirstEnd[1]?.text).toContain('进行中')
    for (const item of afterFirstEnd) expect(item.text).not.toContain('\n')
  })

  it('folds a tool start and its error into one failed row with human copy + AST code', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'bash',
      phase: 'start',
      input: { command: 'ls -la' },
    })
    items = applyConductorEvent(items, {
      ...base(2),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'bash',
      phase: 'error',
      error: 'AST_POLICY_DENIED',
    })
    expect(items).toHaveLength(1)
    const row = items[0]
    expect(row?.kind === 'process' ? row.text : '').toBe('  ⎿ ✗ cto bash · ls -la 失败：策略拒绝 [AST_POLICY_DENIED]')
    expect(row?.kind === 'process' ? row.tone : '').toBe('error')
    expect(row?.kind === 'process' ? row.toolPhase : '').toBe('end')
    const settled = settleUnfinishedItems([...items])
    expect(settled[0]?.kind === 'process' ? settled[0].text : '').not.toContain('未完成')

    let withReason: ChatItem[] = []
    withReason = applyConductorEvent(withReason, {
      ...base(3),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'deploy',
      phase: 'start',
      input: { name: 'prod' },
    })
    withReason = applyConductorEvent(withReason, {
      ...base(4),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'deploy',
      phase: 'error',
      error: 'AST_POLICY_DENIED: 人工拒绝执行：deploy',
    })
    expect(processTexts(withReason)).toEqual([
      '  ⎿ ✗ cto deploy · prod 失败：策略拒绝 [AST_POLICY_DENIED]：人工拒绝执行：deploy',
    ])

    // Without a preceding start the error still renders as a settled row, and
    // free-text errors get a stable AST code.
    const standalone = applyConductorEvent([], {
      ...base(5),
      type: 'tool',
      taskId: 'task-cto',
      role: 'cto',
      name: 'bash',
      phase: 'error',
      error: 'permission denied',
    })
    expect(standalone).toHaveLength(1)
    expect(standalone[0]?.kind === 'process' ? standalone[0].text : '').toBe(
      '  ⎿ ✗ cto bash 失败：permission denied [AST_EXECUTOR_FAILED]',
    )
    expect(standalone[0]?.kind === 'process' ? standalone[0].toolPhase : '').toBe('end')
  })

  it('attaches late child rows and governor verdicts to their own delegation block', () => {
    let items: ChatItem[] = []
    const startDelegation = (seq: number, childRunId: string, primary: string) =>
      applyConductorEvent(items, {
        ...base(seq),
        type: 'delegation.started',
        childRunId,
        fromRole: 'ceo',
        primary,
        supporting: [],
        children: [primary],
        brief: primary,
        intent: primary,
        assumption: null,
        teamSize: 1,
      })
    const assign = (next: ChatItem[]) => {
      items = next
    }
    assign(startDelegation(1, 'run-a', 'cro'))
    assign(startDelegation(2, 'run-b', 'cpo'))
    // Late child rows from run-a arrive after run-b started.
    assign(
      applyConductorEvent(items, {
        ...base(3),
        type: 'task.status',
        taskId: 'task-1-cro',
        role: 'cro',
        status: 'running',
        childRunId: 'run-a',
      }),
    )
    assign(
      applyConductorEvent(items, {
        ...base(4),
        type: 'task.status',
        taskId: 'task-1-cro',
        role: 'cro',
        status: 'succeeded',
        childRunId: 'run-a',
      }),
    )
    assign(
      applyConductorEvent(items, {
        ...base(5),
        type: 'task.status',
        taskId: 'task-2-governor',
        role: 'governor',
        status: 'running',
        childRunId: 'run-a',
      }),
    )
    // run-b finishes first with a reject; it must not rewrite run-a's rows.
    assign(
      applyConductorEvent(items, {
        ...base(6),
        type: 'delegation.finished',
        childRunId: 'run-b',
        fromRole: 'ceo',
        primary: 'cpo',
        supporting: [],
        children: ['cpo', 'governor'],
        status: 'succeeded',
        receiptStatus: 'pending',
        governor: { decision: 'reject', reviewer: 'governor', rationale: '缺证据' },
        error: null,
      }),
    )
    assign(
      applyConductorEvent(items, {
        ...base(7),
        type: 'task.status',
        taskId: 'task-2-governor',
        role: 'governor',
        status: 'succeeded',
        childRunId: 'run-a',
      }),
    )
    assign(
      applyConductorEvent(items, {
        ...base(8),
        type: 'delegation.finished',
        childRunId: 'run-a',
        fromRole: 'ceo',
        primary: 'cro',
        supporting: [],
        children: ['cro', 'governor'],
        status: 'succeeded',
        receiptStatus: 'pending',
        governor: { decision: 'pending', reviewer: 'governor', rationale: '尚未收到复核结论' },
        error: null,
      }),
    )

    const texts = processTexts(items)
    const indexOf = (predicate: (text: string) => boolean): number => texts.findIndex(predicate)
    const rowA = indexOf((text) => text.includes('cro'))
    const rowB = indexOf((text) => text.includes('cpo'))
    const croStart = indexOf((text) => text.includes('cro 开始执行'))
    const croDone = indexOf((text) => text.includes('cro 完成'))
    const govStart = indexOf((text) => text.includes('governor 开始执行'))
    const govDone = indexOf((text) => text.includes('governor 待定'))
    expect(rowA).toBeGreaterThanOrEqual(0)
    expect(croStart).toBeGreaterThan(rowA)
    expect(croDone).toBeGreaterThan(croStart)
    expect(govStart).toBeGreaterThan(croDone)
    expect(govDone).toBeGreaterThan(govStart)
    // run-a's rows all stay before run-b's row, even though they arrived late.
    expect(govDone).toBeLessThan(rowB)
    expect(texts[rowB]).toContain('未通过')
    expect(texts[rowB]).toContain('缺证据')
    expect(texts[govDone]).toContain('待定')
  })

  it('never renders a succeeded Governor task as green/succeeded and applies the forwarded verdict', () => {
    const startDelegation = (seq: number): ChatTurnEvent => ({
      ...base(seq),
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
    const governorTask = (seq: number): ChatTurnEvent => ({
      ...base(seq),
      type: 'task.status',
      taskId: 'task-4-governor-review',
      role: 'governor',
      status: 'succeeded',
    })

    let before: ChatItem[] = []
    before = applyConductorEvent(before, startDelegation(1))
    before = applyConductorEvent(before, governorTask(2))
    const provisional = before.find((item) => item.kind === 'process' && item.role === 'governor')
    expect(provisional?.kind === 'process' ? provisional.text : '').not.toContain('succeeded')
    expect(provisional?.kind === 'process' ? provisional.text : '').not.toContain('✓')
    expect(provisional?.kind === 'process' ? provisional.tone : '').toBe('warn')

    const rejected = applyConductorEvent(before, {
      ...base(3),
      type: 'delegation.finished',
      childRunId: 'run-child-g',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto', 'governor'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: { decision: 'reject', reviewer: 'governor', rationale: '证据不足' },
      error: null,
    })
    const governed = rejected.find((item) => item.kind === 'process' && item.role === 'governor')
    expect(governed?.kind === 'process' ? governed.text : '').toBe('  ⎿ governor 未通过 — 证据不足')
    expect(governed?.kind === 'process' ? governed.text : '').not.toContain('succeeded')
    expect(governed?.kind === 'process' ? governed.text : '').not.toContain('task-4-governor-review')
    expect(governed?.kind === 'process' ? governed.tone : '').toBe('warn')

    const pending = applyConductorEvent(before, {
      ...base(4),
      type: 'delegation.finished',
      childRunId: 'run-child-g',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto', 'governor'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: { decision: 'pending', reviewer: 'governor' },
      error: null,
    })
    const pendingRow = pending.find((item) => item.kind === 'process' && item.role === 'governor')
    expect(pendingRow?.kind === 'process' ? pendingRow.text : '').toContain('governor 待定 — 尚未收到复核结论')
    expect(pendingRow?.kind === 'process' ? pendingRow.text : '').not.toContain('✓')
    expect(pendingRow?.kind === 'process' ? pendingRow.tone : '').toBe('warn')

    // Reverse arrival order: delegation.finished before the governor task row.
    let reverse: ChatItem[] = []
    reverse = applyConductorEvent(reverse, startDelegation(5))
    reverse = applyConductorEvent(reverse, {
      ...base(6),
      type: 'delegation.finished',
      childRunId: 'run-child-g',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto', 'governor'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: { decision: 'reject', reviewer: 'governor', rationale: '证据不足' },
      error: null,
    })
    reverse = applyConductorEvent(reverse, {
      ...base(7),
      type: 'task.status',
      taskId: 'task-4-governor-review',
      role: 'governor',
      status: 'succeeded',
    })
    const reverseRow = reverse.find((item) => item.kind === 'process' && item.role === 'governor')
    expect(reverseRow?.kind === 'process' ? reverseRow.text : '').toContain('governor 未通过 — 证据不足')
    expect(reverseRow?.kind === 'process' ? reverseRow.text : '').not.toContain('succeeded')
    expect(reverseRow?.kind === 'process' ? reverseRow.tone : '').toBe('warn')
  })

  it('collapses ast_delegate tool rows to target roles without leaking internal briefs', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'task-1-ceo',
      role: 'ceo',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'start',
      input: {
        brief: '对「API 限流设计」做一次简要架构评审，供 CEO 汇总后回复用户。 背景：内部机密背景',
        intent: 'api design',
        primary: 'cto',
        supporting: ['cfo'],
      },
    })
    const start = items[0]
    expect(start?.kind === 'process' ? start.text : '').toBe('⏺ ast_delegate → cto、cfo')
    expect(start?.kind === 'process' ? start.text : '').not.toContain('任务')
    expect(start?.kind === 'process' ? start.text : '').not.toContain('背景')
    expect(start?.kind === 'process' ? start.text : '').not.toContain('限流')
    expect(start?.kind === 'process' ? start.text : '').not.toContain('背景')
    expect(start?.kind === 'process' ? start.tone : '').toBe('accent')
    // Full brief/params are folded into detail, not the visible row.
    expect(start?.kind === 'process' ? start.detail?.join('\n') : '').toContain('任务说明：')
    expect(start?.kind === 'process' ? start.detail?.join('\n') : '').toContain('背景：内部机密背景')

    items = applyConductorEvent(items, {
      ...base(2),
      type: 'tool',
      taskId: 'task-1-ceo',
      role: 'ceo',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'end',
      output: '{"schemaVersion":1}',
    })
    expect(items).toHaveLength(1)
    const finished = items[0]
    expect(finished?.kind === 'process' ? finished.text : '').toBe('⏺ ast_delegate → cto、cfo')
    expect(finished?.kind === 'process' ? finished.tone : '').toBe('success')
    expect(finished?.kind === 'process' ? finished.toolPhase : '').toBe('end')
  })

  it('merges the ast_delegate tool call with delegation events into one top-level row', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'task-1-ceo',
      role: 'ceo',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'start',
      input: { brief: '设计限流 API', primary: 'cto', supporting: ['cfo'], intent: 'api design' },
    })
    items = applyConductorEvent(items, {
      ...base(2),
      type: 'delegation.started',
      childRunId: 'run-child-1',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: ['cfo'],
      children: ['cto', 'cfo'],
      brief: '设计限流 API',
      intent: 'api design',
      assumption: null,
      teamSize: 2,
    })
    items = applyConductorEvent(items, {
      ...base(3),
      type: 'task.status',
      taskId: 'task-1-cto',
      role: 'cto',
      status: 'running',
      childRunId: 'run-child-1',
    })
    items = applyConductorEvent(items, {
      ...base(4),
      type: 'task.status',
      taskId: 'task-1-cto',
      role: 'cto',
      status: 'succeeded',
      childRunId: 'run-child-1',
    })
    items = applyConductorEvent(items, {
      ...base(5),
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
      summary: '子任务完成',
    })
    // The raw tool/result arrives after delegation.finished and must not add a row.
    items = applyConductorEvent(items, {
      ...base(6),
      type: 'tool',
      taskId: 'task-1-ceo',
      role: 'ceo',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'end',
      output: '{"schemaVersion":1}',
    })
    const processes = items.filter(
      (item): item is Extract<ChatItem, { kind: 'process' }> => item.kind === 'process',
    )
    expect(processes.map((item) => item.text)).toEqual([
      '⏺ ast_delegate → cto、cfo',
      '  ⎿ ▸ cto 开始执行',
      '  ⎿ ✓ cto 完成（1.0s）',
    ])
    const top = processes[0]!
    expect(top.tone).toBe('success')
    expect(top.toolPhase).toBe('end')
    expect(top.tree).toBe('top')
    expect(top.governor).toEqual({ decision: 'approve', reviewer: 'governor' })
    const detail = top.detail?.join('\n') ?? ''
    expect(detail).toContain('任务说明：设计限流 API')
    expect(detail).toContain('任务：task-1-ceo')
    expect(detail).toContain('子任务：run-child-1')
    expect(detail).toContain('回执状态：待定')
    expect(top.text).not.toContain('设计限流 API')
    expect(processes[1]?.detail).toBeUndefined()
    expect(processes[2]?.detail?.join('\n')).toContain('任务：task-1-cto')
  })

  it('labels parent/child runs, strips Markdown from briefs, and translates pending in details', () => {
    const brief = '对 **简要的架构评审** 与 `api-design` 做一次评审'
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'run-parent-1',
      role: 'ceo',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'start',
      input: { primary: 'cto', brief, intent: '技术评审', assumption: '按通用场景' },
    })
    items = applyConductorEvent(items, {
      ...base(2),
      type: 'delegation.started',
      childRunId: 'run-child-1',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto'],
      brief,
      intent: '技术评审',
      assumption: '按通用场景',
      teamSize: 1,
    })
    items = applyConductorEvent(items, {
      ...base(3),
      type: 'delegation.finished',
      childRunId: 'run-child-1',
      fromRole: 'ceo',
      primary: 'cto',
      supporting: [],
      children: ['cto'],
      status: 'succeeded',
      receiptStatus: 'pending',
      governor: null,
      error: null,
      summary: '子 run run-child-1 完成（回执 pending）',
    })
    const top = items.find((item) => item.kind === 'process')
    expect(top?.kind === 'process' ? top.text : '').toBe('⏺ ast_delegate → cto')
    const detail = top?.kind === 'process' ? top.detail ?? [] : []
    expect(detail).toContain('主责：cto')
    expect(detail).toContain('任务：run-parent-1')
    expect(detail).toContain('子任务：run-child-1')
    expect(detail).toContain('任务说明：对 简要的架构评审 与 api-design 做一次评审')
    expect(detail).toContain('回执状态：待定')
    expect(detail).toContain('摘要：子任务 run-child-1 完成（回执 待定）')
    expect(detail.join('\n')).not.toContain('**')
    expect(detail.join('\n')).not.toContain('`')
    expect(detail.join('\n')).not.toContain('pending')
    expect(detail).not.toContain('任务：run-child-1')
  })

  it('folds tool parameters and receipt fields into detail without leaking them into row text', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...base(1),
      type: 'tool',
      taskId: 'task-1-cto',
      role: 'cto',
      name: 'skill',
      phase: 'start',
      input: { skill_id: 'api-design', prompt: 'internal prompt payload' },
    })
    items = applyConductorEvent(items, {
      ...base(2),
      type: 'tool',
      taskId: 'task-1-cto',
      role: 'cto',
      name: 'skill',
      phase: 'end',
      output: { loaded: true },
    })
    const tool = items[0]
    expect(tool?.kind === 'process' ? tool.text : '').not.toContain('internal prompt payload')
    expect(tool?.kind === 'process' ? tool.detail?.join('\n') : '').toContain('参数：')
    expect(tool?.kind === 'process' ? tool.detail?.join('\n') : '').toContain('任务：task-1-cto')

    const receipt = applyConductorEvent([], {
      ...base(3),
      type: 'receipt',
      state: 'done',
      receipt: {
        schemaVersion: 1,
        receipt_id: 'receipt-abc',
        run_id: 'run-chat-1',
        task_id: null,
        status: 'verified',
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
    })
    const item = receipt[0]
    expect(item?.kind).toBe('receipt')
    expect(item?.kind === 'receipt' ? item.detail?.join('\n') : '').toContain('receipt_id: receipt-abc')
    expect(item?.kind === 'receipt' ? item.detail?.join('\n') : '').toContain('contract_hash:')
  })

  it('hides internal task ids/waves and uses success/error tones for task rows', () => {
    let items = applyConductorEvent([], {
      ...base(1),
      type: 'task.status',
      taskId: 'task-1-cto',
      role: 'cto',
      status: 'running',
      wave: 0,
    })
    expect(processTexts(items)).toEqual(['  ⎿ ▸ cto 开始执行'])
    expect(items[0]?.kind === 'process' ? items[0].tone : '').toBe('info')

    items = applyConductorEvent(items, {
      ...base(2),
      type: 'task.status',
      taskId: 'task-1-cto',
      role: 'cto',
      status: 'succeeded',
    })
    expect(items[1]?.kind === 'process' ? items[1].text : '').toBe('  ⎿ ✓ cto 完成（1.0s）')
    expect(items[1]?.kind === 'process' ? items[1].tone : '').toBe('success')

    const failed = applyConductorEvent([], {
      ...base(3),
      type: 'task.status',
      taskId: 'task-2-cfo',
      role: 'cfo',
      status: 'failed',
      error: { code: 'AST_EXECUTOR_FAILED', message: 'boom' },
    })
    expect(failed[0]?.kind === 'process' ? failed[0].text : '').toContain('  ⎿ ✗ cfo 失败')
    expect(failed[0]?.kind === 'process' ? failed[0].tone : '').toBe('error')
    expect(failed[0]?.kind === 'process' ? failed[0].text : '').not.toContain('task-2-cfo')
  })

  it('summarizes a receipt in one line without hashes, timestamps or pending status', () => {
    const receipt = {
      schemaVersion: 1 as const,
      receipt_id: 'receipt-abc',
      run_id: 'run-1',
      task_id: null,
      status: 'pending' as const,
      contract_hash: 'a'.repeat(64),
      policy_hash: 'b'.repeat(64),
      skill_refs: [],
      agents_invoked: ['ceo', 'cto'],
      skills_invoked: [],
      artifacts: [],
      evidence: [],
      approvals: [],
      extension_manifest: [],
      created_at: '2026-12-24T00:00:00.000Z',
      completed_at: '2026-12-24T00:00:05.000Z',
    }
    const summary = formatReceiptSummary(receipt)
    expect(summary).toBe('回执 receipt-abc · ceo、cto · /receipt')
    expect(summary).not.toContain('\n')
    expect(summary).not.toContain('contract_hash')
    expect(summary).not.toContain('policy_hash')
    expect(summary).not.toContain('pending')
    expect(summary).not.toContain('2026-')
    expect(formatReceiptSummary({ ...receipt, status: 'failed' })).toContain('状态 failed')
  })

  it('renders cancelled receipts as 已取消 instead of failed', () => {
    const receipt = {
      schemaVersion: 1 as const,
      receipt_id: 'receipt-cancelled',
      run_id: 'run-1',
      task_id: null,
      status: 'failed' as const,
      contract_hash: 'a'.repeat(64),
      policy_hash: 'b'.repeat(64),
      skill_refs: [],
      agents_invoked: ['ceo'],
      skills_invoked: [],
      artifacts: [],
      evidence: [],
      approvals: [],
      extension_manifest: [],
      created_at: '2026-12-24T00:00:00.000Z',
    }
    const cancelledReceipt = { ...receipt, cancelled: true }
    const flagged = formatReceiptSummary(cancelledReceipt)
    expect(flagged).toContain('已取消')
    expect(flagged).not.toContain('failed')

    const coded = formatReceiptSummary({
      ...receipt,
      error: { code: 'AST_EXECUTOR_CANCELLED', message: '用户 Ctrl-C' },
    })
    expect(coded).toContain('已取消')
    expect(coded).not.toContain('failed')

    // A genuine failure keeps its status.
    const failed = formatReceiptSummary({
      ...receipt,
      error: { code: 'AST_EXECUTOR_FAILED', message: '执行失败' },
    })
    expect(failed).toContain('状态 failed')
  })
})
