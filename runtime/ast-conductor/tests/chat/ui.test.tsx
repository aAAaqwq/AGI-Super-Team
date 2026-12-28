import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type Receipt, type RoutingDecision, type RuntimeManifest } from '@ast/contracts'
import { createConductor, type ConductorEvent } from '../../packages/conductor/src/index.js'
import type { ApprovalRecord } from '../../packages/conductor/src/policy/approval.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import {
  applyConductorEvent,
  chatItemsFromSession,
  formatApprovalRecordLine,
  formatRoutingLines,
  routingBannerSummary,
  type ChatItem,
} from '../../packages/cli/src/render/chat.js'
import { interpretApprovalChoiceKey } from '../../packages/cli/src/ui/ApprovalPrompt.js'
import type { ChatSession } from '../../packages/cli/src/sessions/store.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')) as unknown,
)

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-chat-ui-'))
  tempDirs.push(dir)
  return dir
}

function decision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: '内部技术文档梳理',
    primary: 'ceo',
    supporting: ['cto'],
    team_size: 2,
    escalation_reason: '跨职能技术方案',
    confidence: 0.86,
    assumption: 'mock 路由假设：ceo + cto',
    policy_hash: manifest.sources.policy_hash,
    ...overrides,
  }
}

function baseEvent(seq: number, runId = 'run-1'): { runId: string; seq: number; at: string; state: ConductorEvent['state'] } {
  return { runId, seq, at: `2026-12-23T00:00:0${seq}.000Z`, state: 'running' }
}

describe('routing banner formatting', () => {
  it('prints primary/supporting/team_size/confidence/assumption', () => {
    const lines = formatRoutingLines(decision())
    const text = lines.join('\n')
    expect(text).toContain('primary: ceo')
    expect(text).toContain('supporting: cto')
    expect(text).toContain('team_size: 2')
    expect(text).toContain('confidence: 0.86')
    expect(text).toContain('assumption: mock 路由假设：ceo + cto')
    expect(routingBannerSummary(decision())).toBe(
      'primary=ceo · supporting=cto · team_size=2 · confidence=0.86',
    )
  })
})

describe('Conductor event transcript reducer', () => {
  it('folds routing, plan, indented tool/delegation/skill lines and streaming text', () => {
    const events: ConductorEvent[] = [
      { ...baseEvent(1), type: 'routing', decision: decision() },
      {
        ...baseEvent(2),
        type: 'plan',
        plan: {
          schemaVersion: 1,
          run_id: 'run-1',
          goal: 'g',
          contract_hash: manifest.contract_hash,
          policy_hash: manifest.sources.policy_hash,
          kit: null,
          decision: decision(),
          execution_policy: 'wave',
          effective_max_depth: 2,
          team_size: 2,
          member_roles: ['ceo', 'cto'],
          governor_review: { required: false, reviewer: null, task_id: null, added: false, reasons: [], note: null },
          tasks: [],
          waves: [],
        },
      },
      {
        ...baseEvent(3),
        type: 'task.status',
        taskId: 'task-1-ceo',
        role: 'ceo',
        status: 'running',
        wave: 0,
      },
      {
        ...baseEvent(4),
        type: 'tool',
        taskId: 'task-1-ceo',
        role: 'ceo',
        name: 'skill',
        phase: 'start',
        input: { skill_id: 'competitive-analysis' },
      },
      {
        ...baseEvent(5),
        type: 'tool',
        taskId: 'task-1-ceo',
        role: 'ceo',
        name: 'skill',
        phase: 'end',
        output: { loaded: true },
      },
      { ...baseEvent(6), type: 'text', taskId: 'task-1-ceo', role: 'ceo', text: '前半段' },
      { ...baseEvent(7), type: 'text', taskId: 'task-1-ceo', role: 'ceo', text: '后半段' },
      {
        ...baseEvent(8),
        type: 'delegation',
        taskId: 'task-1-ceo',
        role: 'ceo',
        toRole: 'cto',
        summary: '按任务包分派',
      },
      {
        ...baseEvent(9),
        type: 'artifact',
        taskId: 'task-1-ceo',
        role: 'ceo',
        name: '决策备忘录',
        path: 'out/ceo.md',
        sha256: 'a'.repeat(64),
      },
      {
        ...baseEvent(10),
        type: 'task.status',
        taskId: 'task-1-ceo',
        role: 'ceo',
        status: 'succeeded',
      },
      {
        ...baseEvent(11),
        type: 'receipt',
        state: 'done',
        receipt: {
          schemaVersion: 1,
          receipt_id: 'receipt-1',
          run_id: 'run-1',
          task_id: null,
          status: 'pending',
          contract_hash: manifest.contract_hash,
          policy_hash: manifest.sources.policy_hash,
          skill_refs: [{ skill_id: 'competitive-analysis', sha256: 'b'.repeat(64) }],
          agents_invoked: ['ceo'],
          skills_invoked: [{ skill_id: 'competitive-analysis', sha256: 'b'.repeat(64) }],
          artifacts: [{ name: '决策备忘录', path: 'out/ceo.md' }],
          evidence: [],
          approvals: [],
          extension_manifest: [],
          created_at: '2026-12-23T00:00:11.000Z',
        },
      },
    ]

    let items: ChatItem[] = []
    for (const event of events) items = applyConductorEvent(items, event)

    const kinds = items.map((item) => item.kind)
    expect(kinds[0]).toBe('routing')
    expect(kinds).toContain('plan')
    expect(kinds).toContain('assistant')
    expect(kinds).toContain('artifact')
    expect(kinds[kinds.length - 1]).toBe('receipt')

    const toolItems = items.filter((item) => item.kind === 'process' && item.toolPhase !== undefined)
    // start + end collapsed into one indented line that keeps the skill id
    expect(toolItems).toHaveLength(1)
    expect(toolItems[0]).toMatchObject({ kind: 'process', role: 'ceo', toolPhase: 'end', tone: 'success' })
    expect(toolItems[0]?.kind === 'process' ? toolItems[0].text : '').toContain('skill')
    expect(toolItems[0]?.kind === 'process' ? toolItems[0].text : '').toContain('competitive-analysis')
    expect(toolItems[0]?.kind === 'process' ? toolItems[0].text : '').toContain('完成')
    expect(toolItems[0]?.kind === 'process' ? toolItems[0].text : '').toMatch(/^ {2}⎿ ✓/)

    const processTexts = items
      .filter((item): item is Extract<ChatItem, { kind: 'process' }> => item.kind === 'process')
      .map((item) => item.text)
    expect(processTexts).toContain('  ⎿ 委派 ceo → cto：按任务包分派')
    const delegationRow = items.find((item) => item.kind === 'process' && item.text.startsWith('  ⎿ 委派'))
    expect(delegationRow?.kind === 'process' ? delegationRow.tone : '').toBe('accent')
    expect(processTexts.some((line) => line.includes('决策备忘录'))).toBe(false)

    const assistant = items.filter((item): item is Extract<ChatItem, { kind: 'assistant' }> => item.kind === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0]?.text).toBe('前半段后半段')
    expect(assistant[0]?.streaming).toBe(false)
  })

  it('shows tool errors and conductor errors as human text + AST code', () => {
    let items: ChatItem[] = []
    items = applyConductorEvent(items, {
      ...baseEvent(1),
      type: 'tool',
      taskId: 't1',
      role: 'cto',
      name: 'deploy',
      phase: 'error',
      error: 'permission denied',
    })
    items = applyConductorEvent(items, {
      ...baseEvent(2),
      type: 'error',
      code: 'AST_POLICY_DENIED',
      message: '人工拒绝执行：deploy',
    })
    const process = items.find((item) => item.kind === 'process')
    expect(process?.kind === 'process' ? process.text : '').toContain('失败')
    expect(process?.kind === 'process' ? process.tone : '').toBe('error')
    const error = items.find((item) => item.kind === 'error')
    expect(error?.kind === 'error' ? error.code : '').toBe('AST_POLICY_DENIED')
    expect(error?.kind === 'error' ? error.message : '').toContain('人工拒绝执行')
  })
})

describe('mock Conductor integration renders through the transcript reducer', () => {
  it('collects routing, skill loads, delegation, text, artifact and receipt items', async () => {
    const runRoot = tempRoot()
    const fixed = decision()
    const executor = new MockExecutor({
      scripts: {
        ceo: {
          events: [
            { type: 'tool', name: 'skill', phase: 'start', input: { skill_id: 'competitive-analysis' } },
            { type: 'tool', name: 'skill', phase: 'end', output: { loaded: true } },
            { type: 'text', text: '[mock] ceo 完成分析' },
            { type: 'delegation', toRole: 'cto', summary: '交给 CTO' },
            { type: 'artifact', name: '决策备忘录', path: 'out/ceo.md' },
          ],
          text: '[mock] done',
        },
        cto: {
          events: [{ type: 'text', text: '[mock] cto 完成分析' }],
          text: '[mock] done',
        },
      },
    })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot,
      workspace: tempRoot(),
    })
    const result = await conductor.executeDecision({
      decision: fixed,
      goal: '梳理内部技术文档结构并给出技术方案',
    })
    expect(result.receipt?.status).toBe('pending')
    const events: ConductorEvent[] = []
    for await (const event of conductor.events(result.runId)) events.push(event)

    let items: ChatItem[] = []
    for (const event of events) items = applyConductorEvent(items, event)

    const routing = items.find((item) => item.kind === 'routing')
    expect(routing?.kind === 'routing' ? routing.decision.primary : '').toBe('ceo')
    const assistantTexts = items
      .filter((item): item is Extract<ChatItem, { kind: 'assistant' }> => item.kind === 'assistant')
      .map((item) => item.text)
    expect(assistantTexts.join('\n')).toContain('[mock] ceo 完成分析')
    expect(assistantTexts.join('\n')).toContain('[mock] cto 完成分析')
    const processTexts = items
      .filter((item): item is Extract<ChatItem, { kind: 'process' }> => item.kind === 'process')
      .map((item) => item.text)
    expect(processTexts.some((line) => line.includes('skill') && line.includes('competitive-analysis'))).toBe(true)
    expect(processTexts.some((line) => line.includes('委派 ceo → cto'))).toBe(true)
    const receiptItems = items.filter((item): item is Extract<ChatItem, { kind: 'receipt' }> => item.kind === 'receipt')
    expect(receiptItems).toHaveLength(1)
    expect(receiptItems[0]?.receipt.status).toBe('pending')
  })
})

describe('approval prompt key mapping', () => {
  it('maps y/n/r and ignores control keys', () => {
    expect(interpretApprovalChoiceKey('y')).toEqual({ kind: 'grant' })
    expect(interpretApprovalChoiceKey('Y')).toEqual({ kind: 'grant' })
    expect(interpretApprovalChoiceKey('n')).toEqual({ kind: 'reject' })
    expect(interpretApprovalChoiceKey('r')).toEqual({ kind: 'enter-reason' })
    expect(interpretApprovalChoiceKey('y', true)).toEqual({ kind: 'ignore' })
    expect(interpretApprovalChoiceKey('x')).toEqual({ kind: 'ignore' })
  })

  it('formats approval records with hard-gate and outcome', () => {
    const record: ApprovalRecord = {
      id: 'approval-1',
      runId: 'run-1',
      action: 'deploy',
      toolName: 'deploy',
      category: 'deploy',
      hardGate: true,
      irreversible: true,
      reason: 'Human approval required',
      outcome: 'rejected',
      note: '风险太高',
      requestedAt: '2026-12-23T00:00:00.000Z',
      at: '2026-12-23T00:00:01.000Z',
    }
    const line = formatApprovalRecordLine(record)
    expect(line).toContain('硬门')
    expect(line).toContain('deploy')
    expect(line).toContain('已拒绝')
    expect(line).toContain('风险太高')
  })
})

describe('session resume reconstruction', () => {
  it('restores messages, routing, approvals and resume banner items', () => {
    const receipt: Receipt = {
      schemaVersion: 1,
      receipt_id: 'receipt-1',
      run_id: 'run-1',
      task_id: null,
      status: 'pending',
      contract_hash: manifest.contract_hash,
      policy_hash: manifest.sources.policy_hash,
      skill_refs: [],
      agents_invoked: ['ceo'],
      skills_invoked: [],
      artifacts: [],
      evidence: [],
      approvals: [{ action: 'deploy', granted: true, approver: 'user', at: '2026-12-23T00:00:02.000Z' }],
      extension_manifest: [],
      created_at: '2026-12-23T00:00:00.000Z',
    }
    const session: ChatSession = {
      schemaVersion: 1,
      id: 'chat-resume-test',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:02.000Z',
      mode: 'mock',
      messages: [
        { id: 'm1', role: 'user', text: '继续上一步', at: '2026-12-23T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: '已完成', at: '2026-12-23T00:00:01.000Z', runId: 'run-1' },
      ],
      runs: [
        {
          runId: 'run-1',
          goal: '继续上一步',
          mode: 'mock',
          startedAt: '2026-12-23T00:00:00.000Z',
          finishedAt: '2026-12-23T00:00:01.000Z',
          status: 'succeeded',
          receiptId: receipt.receipt_id,
          receiptStatus: 'pending',
          routing: decision(),
        },
      ],
      approvals: [
        {
          id: 'approval-1',
          runId: 'run-1',
          action: 'deploy',
          toolName: 'deploy',
          category: 'deploy',
          hardGate: true,
          irreversible: true,
          reason: 'deploy',
          outcome: 'granted',
          requestedAt: '2026-12-23T00:00:01.000Z',
          at: '2026-12-23T00:00:02.000Z',
        },
      ],
      events: [],
    }
    const items = chatItemsFromSession(session, { resumed: true })
    expect(items[0]?.kind === 'system' ? items[0].text : '').toContain('已恢复会话')
    expect(items.some((item) => item.kind === 'user' && item.text === '继续上一步')).toBe(true)
    expect(items.some((item) => item.kind === 'assistant' && item.text === '已完成')).toBe(true)
    const routing = items.find((item) => item.kind === 'routing')
    expect(routing?.kind === 'routing' ? routing.runId : '').toBe('run-1')
    expect(items.some((item) => item.kind === 'approval')).toBe(true)
  })
})
