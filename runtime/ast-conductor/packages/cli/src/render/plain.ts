import type {
  ConductorEvent,
  RunPlan,
  RunResult,
} from '@ast/conductor'
import { AST_ERROR_CODES, type Receipt, type RoutingDecision } from '@ast/contracts'
import { redactPersonalPath } from '../config.js'

/**
 * Terminal + JSON rendering for `ast run`.
 *
 * Plain output is intentionally ANSI-free so logs and tests stay readable; the
 * `--json` shape mirrors the same sections (routing / plan / events summary /
 * receipt) without any terminal formatting.
 */

export type RunMode = 'mock' | 'live'

export interface RunReportInput {
  readonly mode: RunMode
  readonly workspace: string
  readonly home: string
  readonly goal: string
  readonly kitId: string | null
  readonly runId: string
  readonly result: RunResult
  readonly events: readonly ConductorEvent[]
  readonly receiptPath: string
  readonly eventsPath: string
}

function truncate(text: string, max = 160): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function describeValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return truncate(value)
  try {
    return truncate(JSON.stringify(value) ?? String(value))
  } catch {
    return String(value)
  }
}

function formatRoute(decision: RoutingDecision): string[] {
  return [
    '== 路由假设 ==',
    `primary: ${decision.primary}`,
    `supporting: ${decision.supporting.length > 0 ? decision.supporting.join(', ') : '(none)'}`,
    `team_size: ${decision.team_size}`,
    `confidence: ${decision.confidence}`,
    `assumption: ${decision.assumption ?? '(none)'}`,
    `escalation_reason: ${decision.escalation_reason ?? '(none)'}`,
    `intent: ${decision.intent}`,
  ]
}

function formatPlan(plan: RunPlan): string[] {
  const lines: string[] = ['== 执行计划 ==']
  const review = plan.governor_review
  lines.push(
    `governor_review: required=${review.required} reviewer=${review.reviewer ?? '(none)'} added=${review.added}${
      review.reasons.length > 0 ? ` reasons=${review.reasons.join(',')}` : ''
    }`,
  )
  for (const planned of plan.tasks) {
    const { task, skill_binding: binding } = planned
    const skills = binding.skillRefs.map((ref) => ref.skill_id)
    const shown = skills.slice(0, 3).join(', ')
    const more = skills.length > 3 ? `, …(+${skills.length - 3})` : ''
    const parent = task.parent_task_id !== null ? ` parent=${task.parent_task_id}` : ''
    lines.push(
      `[wave ${task.wave}] ${task.task_id} | role=${task.role} | depth=${task.depth}${parent} | node=${planned.node} | skills=${skills.length}: ${
        skills.length > 0 ? `${shown}${more}` : '(none)'
      }`,
    )
  }
  return lines
}

function formatEventLine(event: ConductorEvent): string | null {
  const seq = String(event.seq).padStart(3, '0')
  switch (event.type) {
    case 'routing':
    case 'plan':
      return null
    case 'task.status': {
      const wave = event.wave !== undefined ? ` wave=${event.wave}` : ''
      return `[${seq}] task ${event.taskId} role=${event.role} status=${event.status}${wave}`
    }
    case 'text':
      return `[${seq}] text ${event.role}: ${truncate(event.text, 200)}`
    case 'tool': {
      let detail = ''
      if (event.phase === 'start' && event.input !== undefined) detail = ` input=${describeValue(event.input)}`
      if (event.phase === 'end' && event.output !== undefined) detail = ` output=${describeValue(event.output)}`
      if (event.phase === 'error' && event.error !== undefined) detail = ` error=${truncate(event.error)}`
      return `[${seq}] tool ${event.role} ${event.name} ${event.phase}${detail}`
    }
    case 'delegation':
      return `[${seq}] delegation ${event.role} → ${event.toRole}${
        event.summary !== undefined ? `：${truncate(event.summary)}` : ''
      }`
    case 'artifact':
      return `[${seq}] artifact ${event.role} ${event.name}${event.path !== undefined ? ` (${event.path})` : ''}${
        event.sha256 !== undefined ? ` sha256=${event.sha256.slice(0, 12)}…` : ''
      }`
    case 'receipt':
      return `[${seq}] receipt ${event.receipt.receipt_id} status=${event.receipt.status}`
    case 'error':
      return `[${seq}] error [${event.code}] ${truncate(event.message, 200)}`
  }
}

function formatReceipt(receipt: Receipt, runId: string, receiptPath: string): string[] {
  const lines: string[] = ['== 回执 ==']
  lines.push(`status: ${receipt.status}`)
  lines.push(`runId: ${runId}`)
  lines.push(`receipt: ${receiptPath}`)
  lines.push(`contract_hash: ${receipt.contract_hash}`)
  lines.push(`policy_hash: ${receipt.policy_hash}`)
  lines.push(`agents_invoked: ${receipt.agents_invoked.length > 0 ? receipt.agents_invoked.join(', ') : '(none)'}`)
  lines.push(`skills_invoked: ${receipt.skills_invoked.length}`)
  const artifactNames = receipt.artifacts.map((artifact) => artifact.name).join(', ')
  lines.push(`artifacts: ${receipt.artifacts.length}${artifactNames.length > 0 ? ` (${artifactNames})` : ''}`)
  return lines
}

/** Plain-text transcript: routing hypothesis first, then plan, process and receipt. */
export function renderRunReport(input: RunReportInput): string {
  const { result, events } = input
  const lines: string[] = []
  lines.push(`AST run (${input.mode})`)
  lines.push(`workspace: ${input.workspace}`)
  lines.push(`goal: ${input.goal}`)
  if (input.kitId !== null) lines.push(`kit: ${input.kitId}`)
  lines.push('')
  lines.push(...formatRoute(result.routing))
  lines.push('')
  lines.push(...formatPlan(result.plan))
  lines.push('')
  lines.push('== 过程事件 ==')
  for (const event of events) {
    const line = formatEventLine(event)
    if (line !== null) lines.push(line)
  }
  lines.push('')
  lines.push(...formatReceipt(result.receipt, input.runId, input.receiptPath))
  lines.push('')
  return redactPersonalPath(lines.join('\n'), input.home)
}

export interface SummarizedEvent {
  readonly seq: number
  readonly type: ConductorEvent['type']
  readonly state: ConductorEvent['state']
  readonly at: string
  readonly [key: string]: unknown
}

/** Compact, JSON-safe event summary for `ast run --json`. */
export function summarizeConductorEvent(event: ConductorEvent): SummarizedEvent {
  const base = { seq: event.seq, type: event.type, state: event.state, at: event.at }
  switch (event.type) {
    case 'routing':
      return {
        ...base,
        primary: event.decision.primary,
        supporting: event.decision.supporting,
        team_size: event.decision.team_size,
        confidence: event.decision.confidence,
        assumption: event.decision.assumption,
        escalation_reason: event.decision.escalation_reason,
      }
    case 'plan':
      return {
        ...base,
        task_count: event.plan.tasks.length,
        wave_count: event.plan.waves.length,
      }
    case 'task.status':
      return {
        ...base,
        taskId: event.taskId,
        role: event.role,
        status: event.status,
        ...(event.wave !== undefined ? { wave: event.wave } : {}),
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
      }
    case 'text':
      return { ...base, taskId: event.taskId, role: event.role, text: truncate(event.text, 300) }
    case 'tool':
      return {
        ...base,
        taskId: event.taskId,
        role: event.role,
        name: event.name,
        phase: event.phase,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
      }
    case 'delegation':
      return {
        ...base,
        taskId: event.taskId,
        role: event.role,
        toRole: event.toRole,
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
      }
    case 'artifact':
      return {
        ...base,
        taskId: event.taskId,
        role: event.role,
        name: event.name,
        ...(event.path !== undefined ? { path: event.path } : {}),
        ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
      }
    case 'receipt':
      return {
        ...base,
        receipt_id: event.receipt.receipt_id,
        status: event.receipt.status,
      }
    case 'error':
      return {
        ...base,
        code: event.code,
        message: event.message,
        ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
        ...(event.role !== undefined ? { role: event.role } : {}),
      }
  }
}

export interface RunJsonPlan {
  readonly run_id: string
  readonly goal: string
  readonly contract_hash: string
  readonly policy_hash: string
  readonly kit: string | null
  readonly team_size: number
  readonly member_roles: readonly string[]
  readonly governor_review: RunPlan['governor_review']
  readonly waves: RunPlan['waves']
  readonly tasks: ReadonlyArray<{
    readonly task_id: string
    readonly role: string
    readonly wave: number
    readonly depth: number
    readonly parent_task_id: string | null
    readonly node: string
    readonly skills: ReadonlyArray<{ readonly skill_id: string; readonly sha256: string }>
    readonly artifacts: readonly string[]
  }>
}

export interface RunJsonReport {
  readonly ok: true
  readonly mode: RunMode
  readonly runId: string
  readonly goal: string
  readonly workspace: string
  readonly kitId: string | null
  readonly routing: RoutingDecision
  readonly plan: RunJsonPlan
  readonly events: readonly SummarizedEvent[]
  readonly receipt: Receipt
  readonly receiptPath: string
  readonly eventsPath: string
  readonly status: Receipt['status']
  readonly contractHash: string
  readonly policyHash: string
}

function summarizePlan(plan: RunPlan): RunJsonPlan {
  return {
    run_id: plan.run_id,
    goal: plan.goal,
    contract_hash: plan.contract_hash,
    policy_hash: plan.policy_hash,
    kit: plan.kit?.id ?? null,
    team_size: plan.team_size,
    member_roles: plan.member_roles,
    governor_review: plan.governor_review,
    waves: plan.waves,
    tasks: plan.tasks.map((planned) => ({
      task_id: planned.task.task_id,
      role: planned.task.role,
      wave: planned.task.wave,
      depth: planned.task.depth,
      parent_task_id: planned.task.parent_task_id,
      node: planned.node,
      skills: planned.skill_binding.skillRefs.map((ref) => ({ skill_id: ref.skill_id, sha256: ref.sha256 })),
      artifacts: planned.task.artifacts.map((artifact) => artifact.name),
    })),
  }
}

/** Machine-readable report for `ast run --json` (no ANSI, same content as plain). */
export function buildRunJsonReport(input: RunReportInput): RunJsonReport {
  const redact = (text: string): string => redactPersonalPath(text, input.home)
  return {
    ok: true,
    mode: input.mode,
    runId: input.runId,
    goal: input.goal,
    workspace: redact(input.workspace),
    kitId: input.kitId,
    routing: input.result.routing,
    plan: summarizePlan(input.result.plan),
    events: input.events.map(summarizeConductorEvent),
    receipt: input.result.receipt,
    receiptPath: redact(input.receiptPath),
    eventsPath: redact(input.eventsPath),
    status: input.result.receipt.status,
    contractHash: input.result.receipt.contract_hash,
    policyHash: input.result.receipt.policy_hash,
  }
}

export interface RunErrorJson {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
    readonly runId?: string
  }
  readonly receipt?: Receipt | null
  readonly receiptPath?: string
}

export function buildRunErrorJson(
  code: string,
  message: string,
  extra: { readonly runId?: string; readonly receipt?: Receipt | null; readonly receiptPath?: string } = {},
): RunErrorJson {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(extra.runId !== undefined ? { runId: extra.runId } : {}),
    },
    ...(extra.receipt !== undefined ? { receipt: extra.receipt } : {}),
    ...(extra.receiptPath !== undefined ? { receiptPath: extra.receiptPath } : {}),
  }
}

export const UNEXPECTED_ERROR_CODE = AST_ERROR_CODES.AST_SCHEMA_INVALID
