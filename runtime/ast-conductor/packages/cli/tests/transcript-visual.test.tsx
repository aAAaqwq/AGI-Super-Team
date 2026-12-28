import { afterEach, describe, expect, it } from 'vitest'
import { Box, Text } from 'ink'
import {
  EventList,
  approvalRecordSummary,
  planActiveWindow,
  systemInfoLineKind,
  systemInfoLineStyle,
} from '../src/ui/EventList.js'
import {
  APPROVAL_KEY_HINT,
  ApprovalPrompt,
  approvalBoxWidth,
  approvalKeyHintLines,
  approvalTitle,
  humanApprovalReason,
} from '../src/ui/ApprovalPrompt.js'
import { KeyHintParts } from '../src/ui/KeyHint.js'
import { PROCESS_COLORS, UI_COLORS } from '../src/ui/theme.js'
import { displayWidth } from '../src/render/width.js'
import type { ChatItem } from '../src/render/chat.js'
import type { ApprovalPromptResult, ApprovalRecord, ApprovalPromptView } from '@ast/conductor/approval'
import { renderInk, settle } from './helpers/ink-harness.js'
import {
  cleanupVisual,
  makeReceipt,
  now,
  plainLines,
  trackInstance,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

interface TextStyleNode {
  readonly text: string
  readonly color?: string | undefined
  readonly bold?: boolean | undefined
}

/** Collects Text props from an unrendered React element tree (test frames have no ANSI colors). */
function collectTextStyles(node: unknown, out: TextStyleNode[] = []): TextStyleNode[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const child of node) collectTextStyles(child, out)
    return out
  }
  if (typeof node === 'object') {
    const element = node as { readonly props?: { readonly children?: unknown; readonly color?: string; readonly bold?: boolean } }
    const children = element.props?.children
    if (typeof children === 'string') {
      out.push({ text: children, color: element.props?.color, bold: element.props?.bold })
    } else if (children !== undefined) {
      collectTextStyles(children, out)
    }
  }
  return out
}

describe('transcript hierarchy and spacing', () => {
  it('keeps delegation top-level, role rows indented, and maps each tone token', async () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u', text: '/agent cto', at: now() },
      { kind: 'process', id: 'p1', runId: 'r', role: 'ceo', taskId: 't', text: '⏺ ast_delegate → CTO', at: now(2), tone: 'accent' },
      { kind: 'process', id: 'p2', runId: 'r', role: 'cto', taskId: 't', text: '  ⎿ ▸ cto 开始执行', at: now(2), tone: 'info' },
      { kind: 'process', id: 'p3', runId: 'r', role: 'cto', taskId: 't', text: '  ⎿ ✓ cto skill · api-design 完成', at: now(3), tone: 'success' },
      { kind: 'process', id: 'p4', runId: 'r', role: 'governor', taskId: 't', text: '  ⎿ Governor 未通过 — 证据不足', at: now(4), tone: 'warn' },
      { kind: 'process', id: 'p5', runId: 'r', role: 'cto', taskId: 't', text: '  ⎿ ✗ cto skill · x 失败', at: now(5), tone: 'error' },
    ]
    const instance = trackInstance(
      renderInk(<EventList items={items} width={80} />, { columns: 80, rows: 20 }),
    )
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')

    // One blank row separates the user block from the top-level delegation;
    // child rows stay attached to it.
    expect(lines).toEqual([
      '› /agent cto',
      '',
      '⏺ ast_delegate → CTO',
      '  ⎿ ▸ cto 开始执行',
      '  ⎿ ✓ cto skill · api-design 完成',
      '  ⎿ Governor 未通过 — 证据不足',
      '  ⎿ ✗ cto skill · x 失败',
    ])
    expect(PROCESS_COLORS.accent).toBe(UI_COLORS.accent)
    expect(PROCESS_COLORS.info).toBe(UI_COLORS.secondary)
    expect(PROCESS_COLORS.success).toBe(UI_COLORS.success)
    expect(PROCESS_COLORS.warn).toBe(UI_COLORS.warn)
    expect(PROCESS_COLORS.error).toBe(UI_COLORS.error)
  })

  it('separates output blocks (user, error, receipt) with a consistent blank row', async () => {
    const receipt = makeReceipt('run-spacing', { status: 'pending', agents: ['ceo'] })
    const items: ChatItem[] = [
      { kind: 'user', id: 'u', text: 'hello', at: now() },
      { kind: 'error', id: 'e', runId: 'run-spacing', code: 'AST_SCHEMA_INVALID', message: '执行器不可用', at: now(2) },
      { kind: 'receipt', id: 'r', runId: 'run-spacing', receipt, at: now(3) },
    ]
    const instance = trackInstance(
      renderInk(<EventList items={items} width={80} />, { columns: 80, rows: 20 }),
    )
    await settle()
    expect(plainLines(instance.lastFrame() ?? '')).toEqual([
      '› hello',
      '',
      '✗ 执行器不可用 [AST_SCHEMA_INVALID]',
      '  ⎿ 回执 receipt-run-spacing · ceo · /receipt',
    ])
    expect(planActiveWindow(items, 80, 20).hiddenItems).toBe(0)
  })

  it('accounts for block spacing in the active viewport budget', () => {
    const receiptItem: ChatItem = {
      kind: 'receipt',
      id: 'r',
      runId: 'r',
      receipt: makeReceipt('r'),
      at: now(),
    }
    // Leading-spaced receipt: 1 row + 1 margin, so a 1-row viewport elides it.
    const plan = planActiveWindow([receiptItem], 80, 1, true)
    expect(plan.items).toHaveLength(0)
    expect(plan.hiddenItems).toBe(1)
    expect(plan.notice).toContain('上方还有 1 项（2 行）')
  })

  it('folds detail behind (ctrl+o 展开) and reveals receipt/tool fields when expanded', async () => {
    const processItem: ChatItem = {
      kind: 'process',
      id: 'p',
      runId: 'r',
      role: 'cto',
      taskId: 'task-1-cto',
      text: '  ⎿ ✓ cto 完成（2.4s）',
      at: now(2),
      tone: 'success',
      tree: 'child',
      detail: ['任务：task-1-cto', '任务说明：内部机密'],
    }
    const topItem: ChatItem = {
      kind: 'process',
      id: 'top',
      runId: 'r',
      role: 'ceo',
      taskId: 't',
      text: '⏺ ast_delegate → CTO',
      at: now(1),
      tone: 'accent',
      tree: 'top',
      detail: ['任务：run-child-1'],
    }
    const receiptItem: ChatItem = {
      kind: 'receipt',
      id: 'r1',
      runId: 'r',
      receipt: makeReceipt('r', { status: 'pending', agents: ['ceo', 'cto'] }),
      at: now(3),
      detail: ['receipt_id: receipt-r', 'contract_hash: abc'],
    }
    const collapsed = trackInstance(
      renderInk(<EventList items={[topItem, processItem, receiptItem]} width={80} />, { columns: 80, rows: 20 }),
    )
    await settle()
    const collapsedLines = plainLines(collapsed.lastFrame() ?? '')
    expect(collapsedLines).toEqual([
      '⏺ ast_delegate → CTO (ctrl+o 展开)',
      '  ⎿ ✓ cto 完成（2.4s）',
      '  ⎿ 回执 receipt-r · ceo、cto · /receipt (ctrl+o 展开)',
    ])
    expect(collapsedLines.join('\n')).not.toContain('任务：')
    expect(collapsedLines.join('\n')).not.toContain('receipt_id')

    const expanded = trackInstance(
      renderInk(<EventList items={[topItem, processItem, receiptItem]} width={80} expanded />, {
        columns: 80,
        rows: 20,
      }),
    )
    await settle()
    const expandedLines = plainLines(expanded.lastFrame() ?? '')
    expect(expandedLines).toEqual([
      '⏺ ast_delegate → CTO (ctrl+o 收起)',
      '  任务：run-child-1',
      '  ⎿ ✓ cto 完成（2.4s）',
      '    任务：task-1-cto',
      '    任务说明：内部机密',
      '  ⎿ 回执 receipt-r · ceo、cto · /receipt (ctrl+o 收起)',
      '    receipt_id: receipt-r',
      '    contract_hash: abc',
    ])
  })

  it('indents assistant Markdown by two spaces and keeps tables inside the terminal width', async () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u', text: '审查限流', at: now() },
      {
        kind: 'assistant',
        id: 'a',
        runId: 'r',
        taskId: 'r',
        role: 'ceo',
        streaming: false,
        at: now(2),
        text: '## 结论\n\n| 维度 | 当前 | 建议 |\n| :--- | :--- | :--- |\n| 突发 | 无 | 令牌桶与滑动窗口组合 |\n\n```ts\nconst limit = allow(user) ? 100 : 0\n```',
      },
    ]
    const instance = trackInstance(
      renderInk(<EventList items={items} width={46} />, { columns: 46, rows: 20 }),
    )
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines[0]).toBe('› 审查限流')
    expect(lines[1]).toBe('')
    expect(lines[2]).toBe('⏺ ceo')
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    const body = lines.slice(3).filter((line) => line.trim().length > 0)
    expect(body.length).toBeGreaterThan(0)
    for (const line of body) expect(line.startsWith('  ')).toBe(true)
    expect(lines.join('\n')).toContain('令牌桶')
  })

  it('renders operator-facing approval records without gate/tool internals', () => {
    const record: ApprovalRecord = {
      id: 'a1',
      runId: 'r',
      action: 'deploy',
      toolName: 'deploy',
      category: 'deploy',
      hardGate: true,
      irreversible: true,
      reason: 'mock 审批：deploy',
      outcome: 'rejected',
      note: '风险太高',
      requestedAt: now(),
      at: now(2),
    }
    const line = approvalRecordSummary(record)
    expect(line).toContain('审批结果：deploy → 已拒绝 · 风险太高')
    expect(line).not.toContain('硬门')
    expect(line).not.toContain('mock 审批')
    const { note: _note, ...withoutNote } = record
    expect(approvalRecordSummary({ ...withoutNote, outcome: 'granted' })).toBe('审批结果：deploy → 已批准')
    expect(approvalRecordSummary({ ...record, outcome: 'cancelled', note: '审批超时或取消（fail-closed）' })).toBe(
      '审批结果：deploy → 已取消 · 审批超时或取消',
    )
  })
})

describe('system info line hierarchy', () => {
  it('styles /help command rows as accent+bold and hints as secondary, leaving other output neutral', () => {
    const command = '  /agent [id|序号] · /ceo      查看角色索引、切换角色或切回 CEO'
    const hint = '提示：直接输入任务开始运行；Ctrl-C 取消当前回合或退出。'
    const heading = '可用命令：'

    expect(systemInfoLineKind(command)).toBe('command')
    expect(systemInfoLineStyle(command)).toEqual({ color: UI_COLORS.accent, bold: true })
    expect(systemInfoLineKind(hint)).toBe('hint')
    expect(systemInfoLineStyle(hint)).toEqual({ color: UI_COLORS.secondary })
    expect(systemInfoLineKind('  提示：保留记录')).toBe('hint')
    expect(systemInfoLineStyle('  提示：保留记录')).toEqual({ color: UI_COLORS.secondary })

    expect(systemInfoLineKind(heading)).toBe('normal')
    expect(systemInfoLineStyle(heading)).toEqual({})
    // Title and command rows must stay visually distinct.
    expect(systemInfoLineStyle(heading)).not.toEqual(systemInfoLineStyle(command))

    // /agent index rows, /team fields and plain command output stay neutral.
    for (const line of [
      '  1  ceo         Elon Musk  跨职能决策',
      '  子 run    run-325e3336',
      '当前角色：ceo',
      '  执行状态  已完成',
    ]) {
      expect(systemInfoLineKind(line)).toBe('normal')
      expect(systemInfoLineStyle(line)).toEqual({})
    }
  })

  it('renders multi-line help and /agent system info with blank rows and order intact', async () => {
    const helpText = [
      '可用命令：',
      '  /agent [id|序号] · /ceo      查看角色索引、切换角色或切回 CEO',
      '  /help · /quit                帮助 / 退出（有运行任务时先取消）',
      '',
      '提示：直接输入任务开始运行；Ctrl-C 取消当前回合或退出。',
    ].join('\n')
    const agentText = '当前角色：ceo\n\n  1  ceo  Elon Musk  跨职能决策'
    const items: ChatItem[] = [
      { kind: 'system', id: 'sys-help', text: helpText, at: now(), tone: 'info' },
      { kind: 'system', id: 'sys-agent', text: agentText, at: now(2), tone: 'info' },
    ]
    const instance = trackInstance(
      renderInk(<EventList items={items} width={100} />, { columns: 100, rows: 20 }),
    )
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines).toEqual([...helpText.split('\n'), '', ...agentText.split('\n')])
  })
})

describe('approval prompt copy and keys', () => {
  const mockView: ApprovalPromptView = {
    id: 'approval-1',
    action: 'deploy',
    toolName: 'deploy',
    category: 'deploy',
    hardGate: true,
    irreversible: true,
    reason: 'mock 审批：deploy',
    role: 'ceo',
  }

  it('translates internal approval reasons to operator copy', () => {
    expect(approvalTitle(mockView)).toBe('需要你批准：deploy')
    expect(humanApprovalReason(mockView)).toBe('演练模式：模拟一次需要你确认的操作。')
    expect(humanApprovalReason({ action: 'deploy', reason: 'Approval required for deploy (deploy)', irreversible: true })).toBe(
      '该操作需要你确认后才会执行。',
    )
    expect(humanApprovalReason({ action: 'deploy', reason: '   ', irreversible: true })).toBe(
      '该操作需要你确认后才会执行。',
    )
    expect(humanApprovalReason({ action: 'deploy', reason: '生产环境发布需要人工确认', irreversible: true })).toBe(
      '生产环境发布需要人工确认',
    )
  })

  it('renders friendly copy inside 46 columns with no leaked internal fields', async () => {
    const instance = trackInstance(
      renderInk(<ApprovalPrompt view={mockView} onDecision={() => {}} width={46} />, { columns: 46, rows: 20 }),
    )
    await settle()
    const frame = instance.lastFrame() ?? ''
    const lines = plainLines(frame)
    expect(frame).toContain('需要你批准：deploy')
    expect(frame).toContain('原因：演练模式：模拟一次需要你确认的操作。')
    // Key hints wrap at separators and use the unified esc cancel key.
    expect(approvalKeyHintLines(38)).toEqual(['y 批准本次 · n 拒绝', 'r 填原因 · esc 取消'])
    expect(frame).toContain('y 批准本次 · n 拒绝')
    expect(frame).toContain('r 填原因 · esc 取消')
    expect(frame).toContain('esc 取消')
    expect(frame).not.toContain('Ctrl-C 取消')
    expect(frame).not.toContain('.ast')
    expect(frame).not.toContain('硬门')
    expect(frame).not.toContain('工具：')
    expect(frame).not.toContain('类别：')
    expect(frame).not.toContain('mock 审批')
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    const borderLine = lines.find((line) => line.startsWith('╭'))
    expect(borderLine).toBeDefined()
    expect(displayWidth(borderLine!)).toBe(46)
  })

  it('caps the prompt width on wide terminals and keeps the esc cancel hint on one line', async () => {
    expect(approvalBoxWidth(100)).toBe(66)
    expect(approvalBoxWidth(80)).toBe(66)
    expect(approvalBoxWidth(46)).toBe(46)
    expect(approvalBoxWidth(20)).toBe(20)
    expect(APPROVAL_KEY_HINT).toContain('esc 取消')
    expect(APPROVAL_KEY_HINT).not.toContain('Ctrl-C')
    expect(approvalKeyHintLines(58)).toEqual([APPROVAL_KEY_HINT])

    const instance = trackInstance(
      renderInk(<ApprovalPrompt view={mockView} onDecision={() => {}} width={100} />, {
        columns: 100,
        rows: 20,
      }),
    )
    await settle()
    const frame = instance.lastFrame() ?? ''
    const lines = plainLines(frame)
    expect(frame).toContain(APPROVAL_KEY_HINT)
    const borders = lines.filter((line) => line.startsWith('╭') || line.startsWith('╰'))
    expect(borders).toHaveLength(2)
    for (const border of borders) expect(displayWidth(border)).toBe(66)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(66)
  })

  it('r key collects a rejection reason and Esc cancels it', async () => {
    const decisions: ApprovalPromptResult[] = []
    const instance = trackInstance(
      renderInk(<ApprovalPrompt view={mockView} onDecision={(result) => decisions.push(result)} width={80} />, {
        columns: 80,
        rows: 20,
      }),
    )
    await settle()
    instance.stdin.type('r')
    await settle()
    expect(instance.lastFrame() ?? '').toContain('拒绝原因：')
    instance.stdin.type('风险过高')
    await settle()
    instance.stdin.type('\u001b')
    await new Promise((resolveWait) => setTimeout(resolveWait, 80))
    await settle()
    expect(instance.lastFrame() ?? '').toContain('y 批准本次')

    instance.stdin.type('r')
    await settle()
    // Esc cancelled the previous draft, so the reason starts empty again.
    expect(instance.lastFrame() ?? '').not.toContain('风险过高')
    instance.stdin.type('风险过高')
    await settle()
    instance.stdin.type('\r')
    await settle()
    expect(decisions).toEqual([{ granted: false, note: '风险过高' }])
  })

  it('leaves a blank row above and below the approval box and colors keys with the shared style', async () => {
    const instance = trackInstance(
      renderInk(
        <Box flexDirection="column">
          <ApprovalPrompt view={mockView} onDecision={() => {}} width={80} />
          <Text>AFTER</Text>
        </Box>,
        { columns: 80, rows: 20 },
      ),
    )
    await settle()
    const frame = instance.lastFrame() ?? ''
    const lines = plainLines(frame)
    const top = lines.findIndex((line) => line.startsWith('╭'))
    const bottom = lines.findIndex((line) => line.startsWith('╰'))
    expect(top).toBeGreaterThan(0)
    expect(lines[top - 1]).toBe('')
    expect(lines[bottom + 1]).toBe('')
    expect(lines[bottom + 2]).toBe('AFTER')
    // Shared key styling: key names are brand bold, labels/separators secondary.
    const parts = [
      { key: 'y', label: '批准本次' },
      { key: 'n', label: '拒绝' },
      { key: 'esc', label: '取消' },
    ] as const
    const styled = collectTextStyles(KeyHintParts({ parts }))
    expect(styled.some((node) => node.text === 'y' && node.color === UI_COLORS.brand && node.bold === true)).toBe(true)
    expect(styled.some((node) => node.text === ' 批准本次' && node.color === UI_COLORS.secondary)).toBe(true)
    expect(styled.some((node) => node.text === ' · ' && node.color === UI_COLORS.secondary)).toBe(true)
    const reasonMode = trackInstance(
      renderInk(<ApprovalPrompt view={mockView} onDecision={() => {}} width={80} />, {
        columns: 80,
        rows: 20,
      }),
    )
    await settle()
    reasonMode.stdin.type('r')
    await settle()
    expect(plainLines(reasonMode.lastFrame() ?? '').join('\n')).toContain('Esc 取消')
  })
})
