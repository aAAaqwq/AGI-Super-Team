import type {
  ChatTurnDelegation,
  ChatTurnEvent,
  ChatTurnResult,
} from '@ast/conductor'
import { AST_ERROR_CODES, type Receipt } from '@ast/contracts'
import { redactPersonalPath } from '../config.js'

/**
 * Terminal + JSON rendering for `ast run`.
 *
 * `ast run` is a one-shot CEO `chatTurn`: the report carries the session turn
 * (final answer, agents, delegations), the process events and the receipt. It
 * replaces the old route/plan sections — routing decisions now live inside the
 * CEO's `ast_delegate` calls and each child run's own receipt.
 *
 * Plain output is intentionally ANSI-free so logs and tests stay readable; the
 * `--json` shape mirrors the same sections without terminal formatting.
 */

export type RunMode = 'mock' | 'live'

export interface RunReportInput {
  readonly mode: RunMode
  readonly workspace: string
  readonly home: string
  readonly goal: string
  readonly kitId: string | null
  readonly turn: ChatTurnResult
  readonly events: readonly ChatTurnEvent[]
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

function formatTurn(turn: ChatTurnResult): string[] {
  const lines: string[] = ['== 会话回合 ==']
  lines.push(`status: ${turn.status}`)
  lines.push(`runId: ${turn.runId}`)
  lines.push(`chatId: ${turn.chatId}`)
  lines.push(`agent: ${turn.agent}`)
  lines.push(`agents_invoked: ${turn.agents.length > 0 ? turn.agents.join(', ') : '(none)'}`)
  lines.push(`children: ${turn.children.length > 0 ? turn.children.join(', ') : '(none)'}`)
  lines.push('answer:')
  lines.push(turn.text.length > 0 ? turn.text : '(empty)')
  return lines
}

function formatDelegation(delegation: ChatTurnDelegation): string {
  const supporting = delegation.supporting.length > 0 ? delegation.supporting.join(',') : '(none)'
  const roles = delegation.roles.length > 0 ? delegation.roles.join(',') : '(none)'
  const governor = delegation.governor !== null ? ` governor=${delegation.governor.decision}` : ''
  const error = delegation.error !== null ? ` error=${delegation.error.code}: ${truncate(delegation.error.message)}` : ''
  return `- child=${delegation.childRunId} primary=${delegation.primary} supporting=${supporting} roles=${roles} status=${delegation.status} receipt=${delegation.receiptStatus}${governor}${error}`
}

function formatDelegations(delegations: readonly ChatTurnDelegation[]): string[] {
  const lines: string[] = ['== 委派 ==']
  if (delegations.length === 0) {
    lines.push('(none)')
    return lines
  }
  for (const delegation of delegations) lines.push(formatDelegation(delegation))
  return lines
}

function formatEventLine(event: ChatTurnEvent): string | null {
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
    case 'chat.turn.started':
      return `[${seq}] chat.turn.started chat=${event.chatId} agent=${event.agent}`
    case 'delegation.started':
      return `[${seq}] delegation.started ${event.fromRole} → ${event.children.join(', ')} child=${event.childRunId} team_size=${event.teamSize}`
    case 'delegation.finished': {
      const governor = event.governor !== null && event.governor !== undefined ? ` governor=${event.governor.decision}` : ''
      const error = event.error !== null && event.error !== undefined ? ` error=${event.error.code}` : ''
      return `[${seq}] delegation.finished child=${event.childRunId} status=${event.status} receipt=${event.receiptStatus}${governor}${error}`
    }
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

/** Plain-text transcript: session turn, delegations, process events and receipt. */
export function renderRunReport(input: RunReportInput): string {
  const { turn, events } = input
  const lines: string[] = []
  lines.push(`AST run (${input.mode})`)
  lines.push(`workspace: ${input.workspace}`)
  lines.push(`goal: ${input.goal}`)
  lines.push(`agent: ${turn.agent}`)
  if (input.kitId !== null) lines.push(`kit: ${input.kitId}`)
  lines.push('')
  lines.push(...formatTurn(turn))
  lines.push('')
  lines.push(...formatDelegations(turn.delegations))
  lines.push('')
  lines.push('== 过程事件 ==')
  for (const event of events) {
    const line = formatEventLine(event)
    if (line !== null) lines.push(line)
  }
  lines.push('')
  lines.push(...formatReceipt(turn.receipt, turn.runId, input.receiptPath))
  lines.push('')
  return redactPersonalPath(lines.join('\n'), input.home)
}

export interface SummarizedEvent {
  readonly seq: number
  readonly type: ChatTurnEvent['type']
  readonly state: ChatTurnEvent['state']
  readonly at: string
  readonly [key: string]: unknown
}

/** Compact, JSON-safe event summary for `ast run --json`. */
export function summarizeConductorEvent(event: ChatTurnEvent): SummarizedEvent {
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
        ...(event.childRunId !== undefined ? { childRunId: event.childRunId } : {}),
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
        ...(event.childRunId !== undefined ? { childRunId: event.childRunId } : {}),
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
    case 'chat.turn.started':
      return {
        ...base,
        chatId: event.chatId,
        agent: event.agent,
        userMessage: event.userMessage,
      }
    case 'delegation.started':
      return {
        ...base,
        childRunId: event.childRunId,
        fromRole: event.fromRole,
        primary: event.primary,
        supporting: event.supporting,
        children: event.children,
        brief: event.brief,
        intent: event.intent,
        assumption: event.assumption,
        teamSize: event.teamSize,
      }
    case 'delegation.finished':
      return {
        ...base,
        childRunId: event.childRunId,
        fromRole: event.fromRole,
        primary: event.primary,
        supporting: event.supporting,
        children: event.children,
        status: event.status,
        receiptStatus: event.receiptStatus,
        governor: event.governor ?? null,
        error: event.error ?? null,
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
      }
  }
}

export interface RunJsonReport {
  readonly ok: true
  readonly mode: RunMode
  readonly runId: string
  readonly chatId: string
  readonly goal: string
  readonly workspace: string
  readonly kitId: string | null
  readonly agent: string
  readonly status: Receipt['status']
  readonly text: string
  readonly agents: readonly string[]
  readonly children: readonly string[]
  readonly delegations: readonly ChatTurnDelegation[]
  readonly events: readonly SummarizedEvent[]
  readonly receipt: Receipt
  readonly receiptPath: string
  readonly eventsPath: string
  readonly contractHash: string
  readonly policyHash: string
}

/** Machine-readable report for `ast run --json` (no ANSI, same content as plain). */
export function buildRunJsonReport(input: RunReportInput): RunJsonReport {
  const redact = (text: string): string => redactPersonalPath(text, input.home)
  const { turn } = input
  return {
    ok: true,
    mode: input.mode,
    runId: turn.runId,
    chatId: turn.chatId,
    goal: input.goal,
    workspace: redact(input.workspace),
    kitId: input.kitId,
    agent: turn.agent,
    status: turn.receipt.status,
    text: turn.text,
    agents: turn.agents,
    children: turn.children,
    delegations: turn.delegations,
    events: input.events.map(summarizeConductorEvent),
    receipt: turn.receipt,
    receiptPath: redact(input.receiptPath),
    eventsPath: redact(input.eventsPath),
    contractHash: turn.receipt.contract_hash,
    policyHash: turn.receipt.policy_hash,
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
