import { afterEach, describe, expect, it } from 'vitest'
import type { Receipt } from '@ast/contracts'
import { EventList, planActiveWindow } from '../src/ui/EventList.js'
import { Markdown } from '../src/ui/Markdown.js'
import { computeActiveRowsBudget } from '../src/ui/App.js'
import type { ChatItem } from '../src/render/chat.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

function plainLines(frame: string): string[] {
  const stripped = frame.replace(ANSI_RE, '').replace(/\n$/, '')
  return stripped.length === 0 ? [] : stripped.split('\n')
}

function numberedList(count: number, prefix = '第'): string {
  return Array.from({ length: count }, (_, index) => `- ${prefix} ${index + 1} 行`).join('\n')
}

function streamingAssistant(text: string, id = 'a-stream'): ChatItem {
  return {
    kind: 'assistant',
    id,
    runId: 'run-live',
    taskId: 'task-live',
    role: 'ceo',
    text,
    at: '2026-12-24T00:00:02.000Z',
    streaming: true,
  }
}

function runningTool(id: string, index: number): ChatItem {
  return {
    kind: 'process',
    id,
    runId: 'run-live',
    role: 'ceo',
    taskId: 'task-live',
    text: `  ⚙ ceo skill · tool-${index} · 进行中`,
    at: '2026-12-24T00:00:02.000Z',
    tone: 'info',
    toolKey: `k-${index}`,
    toolPhase: 'start',
    toolLabel: `skill · tool-${index}`,
  }
}

function pendingReceipt(): Receipt {
  return {
    schemaVersion: 1,
    receipt_id: 'receipt-1',
    run_id: 'run-1',
    task_id: null,
    status: 'pending',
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
}

describe('Markdown maxLines tail window', () => {
  it('keeps the tail, shows an above-count hint, and leaves the cursor on the last visible line', async () => {
    const instance = renderInk(
      <Markdown source={numberedList(20)} width={80} maxLines={5} showCursor />,
      { columns: 80, rows: 20 },
    )
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines).toHaveLength(5)
    expect(lines[0]).toContain('… 上方还有 16 行')
    expect(lines.join('\n')).toContain('第 17 行')
    expect(lines.join('\n')).toContain('第 20 行')
    expect(lines.join('\n')).not.toContain('第 16 行')
    expect(lines[4]).toContain('▌')
  })

  it('renders everything when maxLines covers the document, and only the hint when capped to one row', async () => {
    const full = renderInk(<Markdown source={numberedList(4)} width={80} maxLines={10} />, { columns: 80, rows: 20 })
    instances.push(full)
    await settle()
    const fullLines = plainLines(full.lastFrame() ?? '')
    expect(fullLines).toHaveLength(4)
    expect(fullLines.join('\n')).not.toContain('上方还有')
    expect(fullLines.join('\n')).toContain('第 1 行')

    const tiny = renderInk(<Markdown source={numberedList(4)} width={80} maxLines={1} showCursor />, {
      columns: 80,
      rows: 20,
    })
    instances.push(tiny)
    await settle()
    const tinyLines = plainLines(tiny.lastFrame() ?? '')
    expect(tinyLines).toHaveLength(1)
    expect(tinyLines[0]).toContain('… 上方还有 4 行')
    expect(tinyLines[0]).toContain('▌')
  })
})

describe('active viewport budget', () => {
  it('plans a tail window for a long streaming answer within rows', () => {
    const items = [streamingAssistant(numberedList(30))]
    const plan = planActiveWindow(items, 80, 10)
    expect(plan.items).toHaveLength(1)
    expect(plan.hiddenItems).toBe(0)
    expect(plan.maxLines.get('a-stream')).toBe(8)
    expect(2 + (plan.maxLines.get('a-stream') ?? 0)).toBeLessThanOrEqual(10)
  })

  it('keeps active rows inside rows for a long answer and renders a single notice + tail', async () => {
    const instance = renderInk(
      <EventList items={[streamingAssistant(numberedList(30))]} busy width={80} rows={10} />,
      { columns: 80, rows: 24 },
    )
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines.length).toBeLessThanOrEqual(10)
    const text = lines.join('\n')
    expect(text).toContain('● ceo')
    expect(text).toContain('… 上方还有 23 行')
    expect(text).toContain('第 30 行')
    expect(text).not.toContain('第 1 行')
  })

  it('elides the oldest active process rows behind a notice when one-line rows alone overflow', async () => {
    const tools = Array.from({ length: 8 }, (_, index) => runningTool(`p-${index}`, index + 1))
    const items: ChatItem[] = [...tools, streamingAssistant(numberedList(30))]
    const plan = planActiveWindow(items, 80, 10)
    expect(plan.hiddenItems).toBeGreaterThan(0)
    expect(plan.notice).toContain('上方还有')
    expect(plan.maxLines.get('a-stream')).toBe(1)

    const instance = renderInk(<EventList items={items} busy width={80} rows={10} />, { columns: 80, rows: 24 })
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines.length).toBeLessThanOrEqual(10)
    const text = lines.join('\n')
    expect(text).toContain('上方还有 2 项')
    expect(text).toContain('… 上方还有 30 行')
  })

  it('fits normal 80x30, 100x32 and 110x34 viewports with room to spare', () => {
    for (const [columns, windowRows] of [
      [80, 30],
      [100, 32],
      [110, 34],
    ] as const) {
      const activeRows = computeActiveRowsBudget({
        windowRows,
        columns,
        busy: true,
        inputRows: 1,
        hasCompletion: false,
        hasApproval: false,
        showHint: false,
      })
      // mascot(6) + spinner(2) + prompt(1 margin + 1 row) + safety(2)
      expect(activeRows + 6 + 2 + 2 + 2).toBeLessThanOrEqual(windowRows)
      const answer = Array.from({ length: 200 }, (_, index) => `- 回答 ${index + 1}`).join('\n')
      const plan = planActiveWindow([streamingAssistant(answer)], columns, activeRows)
      const renderedHeight = 2 + (plan.maxLines.get('a-stream') ?? 0)
      expect(renderedHeight).toBeLessThanOrEqual(activeRows)
      expect(activeRows).toBeGreaterThanOrEqual(15)
    }
  })
})

describe('compact active rows', () => {
  it('truncates process rows to one display line and renders receipts as a one-line summary', async () => {
    const longProcess: ChatItem = {
      kind: 'process',
      id: 'p-long',
      runId: 'run-1',
      role: 'cto',
      taskId: 'task-1',
      text: `  ✓ cto subagent · ${'很长的载荷'.repeat(40)} 完成`,
      at: '2026-12-24T00:00:01.000Z',
      tone: 'info',
      toolPhase: 'end',
    }
    const receiptItem: ChatItem = {
      kind: 'receipt',
      id: 'r-1',
      runId: 'run-1',
      receipt: pendingReceipt(),
      at: '2026-12-24T00:00:05.000Z',
    }
    const instance = renderInk(
      <EventList items={[longProcess, receiptItem]} busy={false} width={50} />,
      { columns: 50, rows: 20 },
    )
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('…')
    expect(lines[1]).toBe('')
    expect(lines[2]).toBe('回执 receipt-1 · agents: ceo, cto · 详情 /receipt')
    expect(lines.join('\n')).not.toContain('status: pending')
    expect(lines.join('\n')).not.toContain('contract_hash')
  })
})
