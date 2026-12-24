import type { ConductorEvent, RunPlan } from '@ast/conductor'
import type { ApprovalRecord } from '@ast/conductor/approval'
import type { MemoryEntry, Receipt, RoutingDecision } from '@ast/contracts'
import type { ChatPlanTask, ChatRunRecord, ChatSession, ChatSessionEvent } from '../sessions/store.js'

/**
 * Pure formatting + transcript-state helpers shared by the Ink UI, slash
 * commands and the auxiliary CLI commands. Keeping them out of components
 * makes routing/event/receipt rendering deterministic and testable without a
 * terminal.
 */

export function truncate(text: string, max = 160): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function describeValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return truncate(value, 120)
  try {
    return truncate(JSON.stringify(value) ?? String(value), 120)
  } catch {
    return String(value)
  }
}

function valueOrNone(value: string | null | undefined): string {
  return value === null || value === undefined || value.trim().length === 0 ? '(none)' : value
}

export function formatRoutingLines(decision: RoutingDecision): string[] {
  return [
    `primary: ${decision.primary}`,
    `supporting: ${decision.supporting.length > 0 ? decision.supporting.join(', ') : '(none)'}`,
    `team_size: ${decision.team_size}`,
    `confidence: ${decision.confidence}`,
    `assumption: ${valueOrNone(decision.assumption)}`,
    `escalation_reason: ${valueOrNone(decision.escalation_reason)}`,
    `intent: ${decision.intent}`,
  ]
}

export function routingBannerSummary(decision: RoutingDecision): string {
  return [
    `primary=${decision.primary}`,
    `supporting=${decision.supporting.length > 0 ? decision.supporting.join(',') : 'none'}`,
    `team_size=${decision.team_size}`,
    `confidence=${decision.confidence}`,
  ].join(' · ')
}

export function formatTeamLines(run: ChatRunRecord): string[] {
  const lines: string[] = []
  if (run.routing !== undefined) {
    lines.push(
      `路由：primary=${run.routing.primary} supporting=${
        run.routing.supporting.length > 0 ? run.routing.supporting.join(', ') : '(none)'
      } team_size=${run.routing.team_size}`,
    )
  }
  const tasks = run.tasks ?? []
  if (tasks.length === 0) {
    if (lines.length === 0) return ['尚无团队计划；先发送一条任务。']
    lines.push('团队计划：尚未规划（仅路由假设）')
    return lines
  }
  for (const task of tasks) {
    const skills = task.skills.length > 0 ? task.skills.slice(0, 3).join(', ') : '(none)'
    const more = task.skills.length > 3 ? `, …(+${task.skills.length - 3})` : ''
    lines.push(
      `[wave ${task.wave}] ${task.task_id} · role=${task.role} · depth=${task.depth} · node=${task.node} · skills=${task.skills.length}: ${skills}${more}`,
    )
  }
  return lines
}

export function formatSkillsUsageLines(tasks: ReadonlyArray<ChatPlanTask>): string[] {
  if (tasks.length === 0) {
    return ['尚无技能加载记录；可用 ast skills list 查看角色白名单。']
  }
  const lines: string[] = []
  for (const task of tasks) {
    const skills = task.skills.length > 0 ? task.skills.join(', ') : '(none)'
    lines.push(`${task.role} (${task.task_id}): ${skills}`)
  }
  return lines
}

export function formatReceiptLines(receipt: Receipt): string[] {
  const lines: string[] = []
  lines.push(`status: ${receipt.status}`)
  lines.push(`receipt_id: ${receipt.receipt_id}`)
  lines.push(`run_id: ${receipt.run_id}`)
  lines.push(`contract_hash: ${receipt.contract_hash}`)
  lines.push(`policy_hash: ${receipt.policy_hash}`)
  lines.push(`agents_invoked: ${receipt.agents_invoked.length > 0 ? receipt.agents_invoked.join(', ') : '(none)'}`)
  const skillNames = receipt.skills_invoked.map((skill) => skill.skill_id)
  lines.push(
    `skills_invoked: ${receipt.skills_invoked.length}${
      skillNames.length > 0 ? ` (${skillNames.slice(0, 6).join(', ')}${skillNames.length > 6 ? ', …' : ''})` : ''
    }`,
  )
  const artifactNames = receipt.artifacts.map((artifact) => artifact.name)
  lines.push(
    `artifacts: ${receipt.artifacts.length}${artifactNames.length > 0 ? ` (${artifactNames.join(', ')})` : ''}`,
  )
  lines.push(`evidence: ${receipt.evidence.length}`)
  if (receipt.approvals.length === 0) {
    lines.push('approvals: (none)')
  } else {
    const summary = receipt.approvals
      .map((approval) => `${approval.action}=${approval.granted ? 'granted' : 'not-granted'}`)
      .join(', ')
    lines.push(`approvals: ${receipt.approvals.length} (${summary})`)
  }
  if (receipt.governor !== undefined) {
    lines.push(
      `governor: ${receipt.governor.decision}${receipt.governor.reviewer !== undefined ? ` by ${receipt.governor.reviewer}` : ''}${
        receipt.governor.rationale !== undefined ? ` — ${receipt.governor.rationale}` : ''
      }`,
    )
  }
  if (receipt.error !== undefined) lines.push(`error: ${receipt.error.message} [${receipt.error.code}]`)
  lines.push(`created_at: ${receipt.created_at}`)
  if (receipt.completed_at !== undefined) lines.push(`completed_at: ${receipt.completed_at}`)
  return lines
}

export interface MemoryReviewLike {
  readonly implemented: boolean
  readonly candidates: ReadonlyArray<MemoryEntry>
}

export function formatMemoryReviewLines(review: MemoryReviewLike): string[] {
  if (!review.implemented) {
    return ['记忆后端尚未接入（Phase E）；当前无待审候选。']
  }
  if (review.candidates.length === 0) return ['待审候选记忆：0']
  const lines = [`待审候选记忆：${review.candidates.length}`]
  for (const entry of review.candidates) {
    const scope = [entry.scope, entry.role].filter((part): part is string => part !== undefined).join('/')
    lines.push(
      `- ${entry.memory_id} · ${scope} · risk=${entry.risk ?? 'unknown'} · sources=${entry.source_event_ids.length} · ${truncate(
        entry.summary ?? entry.content,
        120,
      )}`,
    )
  }
  return lines
}

export function formatApprovalRecordLine(record: ApprovalRecord): string {
  const label = record.outcome === 'granted' ? '已批准' : record.outcome === 'rejected' ? '已拒绝' : '已取消'
  const gate = record.hardGate ? '硬门' : '审批'
  const note = record.note !== undefined ? ` · ${record.note}` : ''
  return `${gate} ${record.action}（${record.toolName}）→ ${label}${note}`
}

export function formatSessionEventLine(event: ChatSessionEvent): string {
  switch (event.type) {
    case 'run.started':
      return `run 开始：${event.runId ?? ''}${event.message !== undefined ? ` · ${event.message}` : ''}`
    case 'run.finished':
      return `run 结束：${event.runId ?? ''}${event.message !== undefined ? ` · ${event.message}` : ''}`
    case 'approval.requested':
      return `审批请求：${event.action ?? ''}（${event.approvalId ?? ''}）`
    case 'approval.decided':
      return `审批决定：${event.action ?? ''} → ${event.outcome ?? ''}`
    case 'command':
      return `命令：${event.message ?? ''}`
    case 'note':
      return event.message ?? ''
  }
}

// ---------------------------------------------------------------------------
// Transcript items + Conductor event reducer
// ---------------------------------------------------------------------------

export type ChatTone = 'info' | 'error'

export interface ChatUserItem {
  readonly kind: 'user'
  readonly id: string
  readonly text: string
  readonly at: string
}

export interface ChatAssistantItem {
  readonly kind: 'assistant'
  readonly id: string
  readonly runId: string
  readonly taskId: string
  readonly role: string
  readonly text: string
  readonly at: string
  readonly streaming: boolean
}

export interface ChatRoutingItem {
  readonly kind: 'routing'
  readonly id: string
  readonly runId: string
  readonly decision: RoutingDecision
  readonly at: string
}

export interface ChatPlanItem {
  readonly kind: 'plan'
  readonly id: string
  readonly runId: string
  readonly lines: readonly string[]
  readonly at: string
}

export interface ChatProcessItem {
  readonly kind: 'process'
  readonly id: string
  readonly runId: string
  readonly role: string
  readonly taskId: string
  readonly text: string
  readonly at: string
  readonly tone: ChatTone
  readonly toolKey?: string
  readonly toolPhase?: 'start' | 'end'
  readonly toolLabel?: string
}

export interface ChatArtifactItem {
  readonly kind: 'artifact'
  readonly id: string
  readonly runId: string
  readonly role: string
  readonly text: string
  readonly at: string
}

export interface ChatReceiptItem {
  readonly kind: 'receipt'
  readonly id: string
  readonly runId: string
  readonly receipt: Receipt
  readonly at: string
}

export interface ChatErrorItem {
  readonly kind: 'error'
  readonly id: string
  readonly runId?: string
  readonly code: string
  readonly message: string
  readonly at: string
}

export interface ChatSystemItem {
  readonly kind: 'system'
  readonly id: string
  readonly text: string
  readonly at: string
  readonly tone: ChatTone
}

export interface ChatApprovalItem {
  readonly kind: 'approval'
  readonly id: string
  readonly record: ApprovalRecord
  readonly at: string
}

export type ChatItem =
  | ChatUserItem
  | ChatAssistantItem
  | ChatRoutingItem
  | ChatPlanItem
  | ChatProcessItem
  | ChatArtifactItem
  | ChatReceiptItem
  | ChatErrorItem
  | ChatSystemItem
  | ChatApprovalItem

export function chatPlanTasksFromPlan(plan: RunPlan): {
  tasks: ChatPlanTask[]
  governorReview: NonNullable<ChatRunRecord['governorReview']>
} {
  return {
    tasks: plan.tasks.map((planned) => ({
      task_id: planned.task.task_id,
      role: planned.task.role,
      wave: planned.task.wave,
      depth: planned.task.depth,
      node: planned.node,
      skills: planned.skill_binding.skillRefs.map((ref) => ref.skill_id),
      artifacts: planned.task.artifacts.map((artifact) => artifact.name),
    })),
    governorReview: {
      required: plan.governor_review.required,
      reviewer: plan.governor_review.reviewer ?? null,
      added: plan.governor_review.added,
      reasons: [...plan.governor_review.reasons],
    },
  }
}

function planSummaryLines(plan: RunPlan): string[] {
  const tasks = plan.tasks
  const roles = [...new Set(tasks.map((planned) => planned.task.role))]
  const skills = new Set<string>()
  for (const planned of tasks) {
    for (const ref of planned.skill_binding.skillRefs) skills.add(ref.skill_id)
  }
  return [
    `计划：${tasks.length} 个任务 / ${plan.waves.length} 个 wave · 角色 ${roles.join(', ') || '(none)'} · 技能 ${skills.size} 项`,
    ...tasks.map((planned) => {
      const taskSkills = planned.skill_binding.skillRefs.map((ref) => ref.skill_id)
      return `  [wave ${planned.task.wave}] ${planned.task.role} · ${planned.task.task_id} · skills=${
        taskSkills.length > 0 ? taskSkills.slice(0, 3).join(', ') : '(none)'
      }${taskSkills.length > 3 ? ` …(+${taskSkills.length - 3})` : ''}`
    }),
  ]
}

function toolStartDetail(event: Extract<ConductorEvent, { type: 'tool' }>): string {
  if (event.input === undefined) return ''
  return ` · ${describeValue(event.input)}`
}

function toolEndDetail(event: Extract<ConductorEvent, { type: 'tool' }>): string {
  if (event.output === undefined) return ''
  return ` · ${describeValue(event.output)}`
}

function eventBase(event: ConductorEvent): { id: string; at: string; runId: string } {
  return { id: `${event.runId}:${event.seq}`, at: event.at, runId: event.runId }
}

/**
 * Immutably folds a Conductor event into transcript items. Tool start/end pairs
 * collapse into one indented process line; text chunks for the same task stream
 * into one assistant item. Deterministic and terminal-independent.
 */
export function applyConductorEvent(items: readonly ChatItem[], event: ConductorEvent): ChatItem[] {
  const base = eventBase(event)
  switch (event.type) {
    case 'routing':
      return [
        ...items,
        { kind: 'routing', id: `${base.id}:routing`, runId: event.runId, decision: event.decision, at: event.at },
      ]
    case 'plan':
      return [
        ...items,
        {
          kind: 'plan',
          id: `${base.id}:plan`,
          runId: event.runId,
          lines: planSummaryLines(event.plan),
          at: event.at,
        },
      ]
    case 'text': {
      const lastIndex = items.length - 1
      const last = items[lastIndex]
      if (
        last !== undefined &&
        last.kind === 'assistant' &&
        last.taskId === event.taskId &&
        last.role === event.role &&
        last.runId === event.runId
      ) {
        const merged: ChatAssistantItem = { ...last, text: `${last.text}${event.text}` }
        return [...items.slice(0, lastIndex), merged]
      }
      return [
        ...items,
        {
          kind: 'assistant',
          id: `${base.id}:text`,
          runId: event.runId,
          taskId: event.taskId,
          role: event.role,
          text: event.text,
          at: event.at,
          streaming: true,
        },
      ]
    }
    case 'tool': {
      const toolKey = `${event.taskId}\u0000${event.role}\u0000${event.name}`
      if (event.phase === 'start') {
        const label = `${event.name}${toolStartDetail(event)}`
        const item: ChatProcessItem = {
          kind: 'process',
          id: `${base.id}:tool`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ⚙ ${event.role} ${label} …`,
          at: event.at,
          tone: 'info',
          toolKey,
          toolPhase: 'start',
          toolLabel: label,
        }
        return [...items, item]
      }
      if (event.phase === 'end') {
        for (let index = items.length - 1; index >= 0; index -= 1) {
          const candidate = items[index]
          if (
            candidate !== undefined &&
            candidate.kind === 'process' &&
            candidate.toolKey === toolKey &&
            candidate.toolPhase === 'start' &&
            candidate.runId === event.runId
          ) {
            const label = candidate.toolLabel ?? event.name
            const replaced: ChatProcessItem = {
              ...candidate,
              text: `  ✓ ${event.role} ${label} 完成${toolEndDetail(event)}`,
              at: event.at,
              toolPhase: 'end',
            }
            return [...items.slice(0, index), replaced, ...items.slice(index + 1)]
          }
        }
        return [
          ...items,
          {
            kind: 'process',
            id: `${base.id}:tool`,
            runId: event.runId,
            role: event.role,
            taskId: event.taskId,
            text: `  ✓ ${event.role} ${event.name} 完成${toolEndDetail(event)}`,
            at: event.at,
            tone: 'info',
          },
        ]
      }
      return [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:tool`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ✗ ${event.role} ${event.name} 失败${event.error !== undefined ? `：${truncate(event.error, 120)}` : ''}`,
          at: event.at,
          tone: 'error',
        },
      ]
    }
    case 'delegation':
      return [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:delegation`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ⇢ 委派 ${event.role} → ${event.toRole}${event.summary !== undefined ? `：${truncate(event.summary, 120)}` : ''}`,
          at: event.at,
          tone: 'info',
        },
      ]
    case 'artifact':
      return [
        ...items,
        {
          kind: 'artifact',
          id: `${base.id}:artifact`,
          runId: event.runId,
          role: event.role,
          text: `  📄 产物 ${event.name}${event.path !== undefined ? ` (${event.path})` : ''}${
            event.sha256 !== undefined ? ` · sha256 ${event.sha256.slice(0, 12)}…` : ''
          }`,
          at: event.at,
        },
      ]
    case 'task.status': {
      if (event.status === 'running') {
        return [
          ...items,
          {
            kind: 'process',
            id: `${base.id}:task`,
            runId: event.runId,
            role: event.role,
            taskId: event.taskId,
            text: `  ▸ ${event.role} 开始执行（${event.taskId}${event.wave !== undefined ? ` · wave ${event.wave}` : ''}）`,
            at: event.at,
            tone: 'info',
          },
        ]
      }
      const tone: ChatTone = event.status === 'failed' || event.status === 'timed_out' ? 'error' : 'info'
      const ok = event.status === 'succeeded'
      const errorDetail = event.error !== null && event.error !== undefined ? ` · ${event.error.code}: ${event.error.message}` : ''
      return [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:task`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ${ok ? '✓' : '◇'} ${event.role} ${event.status}（${event.taskId}）${errorDetail}`,
          at: event.at,
          tone,
        },
      ]
    }
    case 'receipt': {
      const finished = items.map((item) =>
        item.kind === 'assistant' && item.streaming ? { ...item, streaming: false } : item,
      )
      return [
        ...finished,
        {
          kind: 'receipt',
          id: `${base.id}:receipt`,
          runId: event.runId,
          receipt: event.receipt,
          at: event.at,
        },
      ]
    }
    case 'error':
      return [
        ...items,
        {
          kind: 'error',
          id: `${base.id}:error`,
          runId: event.runId,
          code: event.code,
          message: event.message,
          at: event.at,
        },
      ]
  }
}

export function chatItemsFromSession(session: ChatSession, options: { readonly resumed?: boolean } = {}): ChatItem[] {
  const items: ChatItem[] = []
  if (options.resumed === true) {
    items.push({
      kind: 'system',
      id: `resume:${session.id}`,
      text: `已恢复会话 ${session.id}（${session.messages.length} 条消息，${session.runs.length} 次运行）`,
      at: session.updatedAt,
      tone: 'info',
    })
  }
  for (const message of session.messages) {
    if (message.role === 'user') {
      items.push({ kind: 'user', id: message.id, text: message.text, at: message.at })
    } else if (message.role === 'assistant') {
      items.push({
        kind: 'assistant',
        id: message.id,
        runId: message.runId ?? 'restored',
        taskId: message.runId ?? 'restored',
        role: 'assistant',
        text: message.text,
        at: message.at,
        streaming: false,
      })
    } else {
      items.push({ kind: 'system', id: message.id, text: message.text, at: message.at, tone: 'info' })
    }
  }
  const lastRun = session.runs[session.runs.length - 1]
  if (lastRun?.routing !== undefined) {
    items.push({
      kind: 'routing',
      id: `restored-routing:${lastRun.runId}`,
      runId: lastRun.runId,
      decision: lastRun.routing,
      at: lastRun.finishedAt ?? lastRun.startedAt,
    })
  }
  for (const approval of session.approvals) {
    items.push({ kind: 'approval', id: `restored-approval:${approval.id}`, record: approval, at: approval.at })
  }
  return items
}
