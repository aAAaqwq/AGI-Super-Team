import type { ChatTurnEvent, RunPlan } from '@ast/conductor'
import type { ApprovalRecord } from '@ast/conductor/approval'
import type { MemoryEntry, Receipt, RoutingDecision } from '@ast/contracts'
import {
  resolveMessageAgent,
  type ChatDelegationGovernor,
  type ChatPlanTask,
  type ChatRunRecord,
  type ChatSession,
  type ChatSessionEvent,
} from '../sessions/store.js'
import { parseInline, spansToPlainText } from './markdown-inline.js'
import { displayWidth, segmentGraphemes } from './width.js'

/**
 * Pure formatting + transcript-state helpers shared by the Ink UI, slash
 * commands and the auxiliary CLI commands. Keeping them out of components
 * makes routing/event/receipt rendering deterministic and testable without a
 * terminal.
 */

export function truncate(text: string, max = 160): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Collapses control characters/newlines so transcript process rows stay one line. */
export function singleLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * Folded details render as plain text, so Markdown markers in model-supplied
 * briefs/intents (`**bold**`, inline code) must not leak literally. Reuse the
 * transcript inline parser to keep the text without the syntax.
 */
function plainDetailText(text: string): string {
  return spansToPlainText(parseInline(singleLine(text)))
}

const RECEIPT_STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: '待定',
  verified: '已验证',
  failed: '失败',
}

function receiptStatusText(status: string): string {
  return RECEIPT_STATUS_LABELS[status] ?? status
}

/**
 * Conductor summaries use internal wording (`子 run run-…`, `回执 pending`);
 * normalize the user-visible copy while `/receipt` keeps raw field values.
 */
function userEventText(text: string): string {
  return singleLine(text)
    .replace(/子\s*run\b/g, '子任务')
    .replace(
      /回执[\s:：]+(verified|pending|failed)\b/g,
      (_match: string, status: string) => `回执 ${receiptStatusText(status)}`,
    )
}

const CLOSING_PUNCTUATION = new Set(['。', '，', '、', '；', '：', '！', '？', '）', '》', '」', '』', '】', '”', '’'])

/**
 * Wraps prose to a display-cell budget without ellipsis. Callers own the
 * hanging indent so continuation rows stay visually attached to their label.
 * A trailing closing punctuation mark is kept with the preceding character
 * instead of landing alone on a continuation row.
 */
export function wrapDisplayLines(text: string, maxWidth: number): string[] {
  const normalized = singleLine(text)
  if (normalized.length === 0) return ['']
  const budget = Math.floor(maxWidth)
  if (budget <= 1 || displayWidth(normalized) <= budget) return [normalized]
  const lines: string[] = []
  let current: string[] = []
  let used = 0
  for (const segment of segmentGraphemes(normalized)) {
    if (used > 0 && used + segment.width > budget) {
      const carried = current[current.length - 1]
      if (
        CLOSING_PUNCTUATION.has(segment.text) &&
        current.length > 1 &&
        carried !== undefined &&
        displayWidth(carried) + segment.width <= budget
      ) {
        current.pop()
        lines.push(current.join('').trimEnd())
        current = [carried, segment.text]
        used = displayWidth(carried) + segment.width
      } else {
        lines.push(current.join('').trimEnd())
        const next = segment.text.trimStart()
        current = next.length > 0 ? [next] : []
        used = displayWidth(next)
      }
      continue
    }
    current.push(segment.text)
    used += segment.width
  }
  if (current.length > 0) lines.push(current.join('').trimEnd())
  return lines.length > 0 ? lines : ['']
}

/**
 * UUID-like run ids appear as their first 8 hex characters in operator copy;
 * `/receipt` keeps the full ids. Short fixture ids stay untouched.
 */
export function shortRunId(runId: string): string {
  const prefixed = /^run-([0-9a-f]{8})-[0-9a-f-]+$/i.exec(runId)
  if (prefixed !== null) return `run-${prefixed[1]}`
  if (/^[0-9a-f]{8}-[0-9a-f-]{8,}$/i.test(runId)) return runId.slice(0, 8)
  return runId
}

/** Short session label: the first 8 hex chars of a `chat-<uuid>` id. */
export function shortSessionId(id: string): string {
  const prefixed = /^chat-([0-9a-f]{8})(?:-|$)/i.exec(id)
  if (prefixed !== null) return prefixed[1] as string
  const bare = /^([0-9a-f]{8})-[0-9a-f-]{8,}$/i.exec(id)
  if (bare !== null) return bare[1] as string
  return id
}

/**
 * `~` for paths under home, otherwise the basename: status lines stay short
 * and portable instead of echoing the whole absolute workspace path.
 */
export function shortWorkspacePath(workspace: string, home?: string | undefined): string {
  const trimmed = workspace.length > 1 ? workspace.replace(/[\\/]+$/, '') : workspace
  if (home !== undefined && home.length > 0) {
    const normalizedHome = home.length > 1 ? home.replace(/[\\/]+$/, '') : home
    if (trimmed === normalizedHome) return '~'
    if (trimmed.startsWith(`${normalizedHome}/`) || trimmed.startsWith(`${normalizedHome}\\`)) {
      return `~${trimmed.slice(normalizedHome.length)}`
    }
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const segments = trimmed.split(/[\\/]/).filter((segment) => segment.length > 0)
    return segments[segments.length - 1] ?? trimmed
  }
  return trimmed
}

export function describeValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return truncate(singleLine(value), 120)
  try {
    return truncate(singleLine(JSON.stringify(value) ?? String(value)), 120)
  } catch {
    return singleLine(String(value))
  }
}

const TOOL_SUMMARY_KEYS = ['skill_id', 'name', 'description', 'command', 'query', 'path', 'url', 'brief', 'prompt'] as const

/**
 * Only the identifying argument of a tool call is shown in the transcript;
 * full input/output payloads (skill XML, subagent prompts, bash output) belong
 * in logs, not in the activity viewport.
 */
function summarizeToolInput(input: unknown): string {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') return truncate(singleLine(input), 60)
  if (typeof input !== 'object' || Array.isArray(input)) return ''
  const record = input as Record<string, unknown>
  for (const key of TOOL_SUMMARY_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return truncate(singleLine(value), 60)
  }
  return ''
}

function toolDisplayName(name: string): string {
  const parts = name.split('__')
  return parts[parts.length - 1] ?? name
}

const TOOL_ERROR_LABELS: Readonly<Record<string, string>> = {
  AST_POLICY_DENIED: '策略拒绝',
  AST_APPROVAL_REQUIRED: '需要人工审批',
  AST_DELEGATION_FORBIDDEN: '禁止委派',
  AST_DEPTH_EXCEEDED: '超过委派深度',
  AST_SKILL_NOT_ALLOWED: '技能不在允许列表',
  AST_SKILL_MISSING: '缺少技能',
  AST_ROUTE_AMBIGUOUS: '路由不明确',
  AST_EXECUTOR_FAILED: '执行失败',
  AST_EXECUTOR_TIMEOUT: '执行超时',
  AST_EXECUTOR_CANCELLED: '已取消',
  AST_EXECUTOR_SESSION_FAILED: '执行会话失败',
  AST_EXECUTOR_RESUME_FAILED: '会话无法恢复',
}

/** Tool errors arrive as a raw AST code, a code plus reason, or free text. */
function toolErrorDetail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const text = singleLine(raw)
  if (text.length === 0) return undefined
  const match = /\b(AST_[A-Z0-9_]+)\b/.exec(text)
  if (match === null) return `${truncate(text, 100)} [AST_EXECUTOR_FAILED]`
  const code = match[1] as string
  const label = TOOL_ERROR_LABELS[code] ?? '工具执行失败'
  const reason = singleLine(
    text
      .replace(new RegExp(`[\\[(（]?\\b${code}\\b[\\])）]?`, 'g'), ' ')
      .replace(/^[\s:：\-—]+|[\s:：\-—]+$/g, ''),
  )
  return `${label} [${code}]${reason.length > 0 && reason !== label ? `：${truncate(reason, 80)}` : ''}`
}

/** Parallel calls of the same tool share one name; pair the oldest open start FIFO. */
function findOpenToolIndex(items: readonly ChatItem[], toolKey: string, runId: string): number {
  for (let index = 0; index < items.length; index += 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.toolKey === toolKey &&
      candidate.toolPhase === 'start' &&
      candidate.runId === runId
    ) {
      return index
    }
  }
  return -1
}

function subagentLaunch(output: unknown): boolean {
  if (typeof output !== 'string') return false
  return /^started subagent\b/i.test(output.trim())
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

const GOVERNOR_REASON_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Missing structured governor\.review tool event$/i, '尚未收到复核结论'],
  [/^Governor returned a pending verdict$/i, '尚未收到复核结论'],
  [/^Missing governor-review\.json artifact$/i, '缺少复核记录文件'],
  [/^Governor task ended with status (.+)$/i, '复核任务未正常完成'],
  [/^Invalid governor\.review payload$/i, '复核结论格式无效'],
  [/^governor\.review output must be an object$/i, '复核结论格式无效'],
  [/^unsupported governor\.review schemaVersion/i, '复核结论版本不受支持'],
]

/** Turns known internal governor reasons into human copy; other rationale is kept verbatim. */
function governorReasonText(rationale: string | undefined): string | undefined {
  const trimmed = rationale?.trim()
  if (trimmed === undefined || trimmed.length === 0) return undefined
  for (const [pattern, label] of GOVERNOR_REASON_PATTERNS) {
    if (pattern.test(trimmed)) return label
  }
  const failedChecks = /^Governor approve verdict contains failed checks: (.+)$/i.exec(trimmed)
  if (failedChecks !== null) return `复核检查未通过：${failedChecks[1] ?? ''}`
  const unknownArtifacts = /^Governor references unknown reviewed artifacts: (.+)$/i.exec(trimmed)
  if (unknownArtifacts !== null) return `复核引用了未识别的交付物：${unknownArtifacts[1] ?? ''}`
  return trimmed
}

interface GovernorVerdictCopy {
  readonly state: string
  readonly reason: string | undefined
}

/**
 * One verdict vocabulary for `/team` rows and live delegation rows. `pending`
 * means the review has not concluded yet, so it must never read "未通过";
 * only `reject` is a failed review.
 */
function governorVerdictCopy(governor: ChatDelegationGovernor): GovernorVerdictCopy {
  const reason = governorReasonText(governor.rationale)
  switch (governor.decision) {
    case 'approve':
      return { state: '通过复核', reason }
    case 'not_required':
      return { state: '无需复核', reason }
    case 'reject':
      return { state: '未通过', reason }
    case 'pending':
      return { state: '待定', reason: reason ?? '尚未收到复核结论' }
    default:
      return { state: `未通过（${governor.decision}）`, reason }
  }
}

function formatGovernorOutcome(
  governor: ChatDelegationGovernor | null,
  roles: readonly string[] = [],
): string {
  if (governor === null) return '无需复核'
  const { state, reason } = governorVerdictCopy(governor)
  const details: string[] = []
  const reviewer = governor.reviewer?.trim()
  // The role list already names the governor in the common case; only mention
  // the reviewer when it adds information.
  if (reviewer !== undefined && reviewer.length > 0 && !roles.includes(reviewer)) {
    details.push(`复核人 ${reviewer}`)
  }
  if (reason !== undefined) details.push(reason)
  return details.length > 0 ? `${state} — ${details.join('；')}` : state
}

const DELEGATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  succeeded: '已完成',
  running: '进行中',
  failed: '失败',
  cancelled: '已取消',
}

function delegationStatusText(status: string): string {
  return DELEGATION_STATUS_LABELS[status] ?? status
}

const TEAM_LABEL_WIDTH = 8

/** Two-column team row: label column + value column, indented under the run heading. */
function teamRow(label: string, value: string): string {
  const gap = Math.max(1, TEAM_LABEL_WIDTH - displayWidth(label) + 2)
  return `  ${label}${' '.repeat(gap)}${value}`
}

/** `/team` reads a run's delegations/children, never legacy routing/tasks. */
export function formatTeamLines(run: ChatRunRecord): string[] {
  const delegations = run.delegations ?? []
  const children = run.children ?? []
  if (delegations.length === 0) {
    return [
      children.length > 0
        ? `子任务：${children.map(shortRunId).join('、')}（无委派明细）`
        : '尚未发生委派。',
    ]
  }
  const lines: string[] = []
  for (const [position, delegation] of delegations.entries()) {
    if (position > 0) lines.push('')
    const roles =
      delegation.roles.length > 0
        ? delegation.roles
        : [...new Set([delegation.primary, ...delegation.supporting])]
    // `pending` is the absence of a final receipt, not a meaningful outcome;
    // show it only when a receipt actually finished (verified/failed).
    const receipt = delegation.receiptStatus === 'pending' ? '' : ` · 回执 ${delegation.receiptStatus}`
    lines.push(teamRow('子任务', shortRunId(delegation.childRunId)))
    lines.push(teamRow('执行状态', `${delegationStatusText(delegation.status)}${receipt}`))
    lines.push(teamRow('角色', roles.join('、') || '未记录'))
    lines.push(teamRow('复核', formatGovernorOutcome(delegation.governor, roles)))
    if (delegation.error !== null) {
      lines.push(teamRow('失败', `${delegation.error.message} [${delegation.error.code}]`))
    }
  }
  return lines
}

export function formatSkillsUsageLines(tasks: ReadonlyArray<ChatPlanTask>): string[] {
  if (tasks.length === 0) {
    return ['尚无技能加载记录；可用 ast skills list 查看各角色白名单。']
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
  const lineage = receipt as Receipt & {
    readonly parent_run_id?: string
    readonly children?: readonly string[]
    readonly cancelled?: boolean
  }
  if (lineage.parent_run_id !== undefined) lines.push(`parent_run_id: ${lineage.parent_run_id}`)
  if (lineage.children !== undefined && lineage.children.length > 0) {
    lines.push(`children: ${lineage.children.join(', ')}`)
  }
  if (lineage.cancelled === true) lines.push('cancelled: true')
  lines.push(`created_at: ${receipt.created_at}`)
  if (receipt.completed_at !== undefined) lines.push(`completed_at: ${receipt.completed_at}`)
  return lines
}

function isCancelledReceipt(receipt: Receipt): boolean {
  const lineage = receipt as Receipt & { readonly cancelled?: boolean }
  if (lineage.cancelled === true) return true
  if ((receipt.status as string) === 'cancelled') return true
  return receipt.error?.code.includes('CANCELLED') === true || receipt.error?.code.includes('ABORTED') === true
}

/** One-line transcript summary; full hashes/timestamps stay behind receipts. */
export function formatReceiptSummary(receipt: Receipt): string {
  const id = receipt.receipt_id.length > 20 ? `${receipt.receipt_id.slice(0, 16)}…` : receipt.receipt_id
  const agents = receipt.agents_invoked.length > 0 ? receipt.agents_invoked.join('、') : '(none)'
  const status = isCancelledReceipt(receipt)
    ? ' · 已取消'
    : receipt.status === 'pending'
      ? ''
      : ` · 状态 ${receipt.status}`
  return `回执 ${id} · ${agents}${status} · /receipt`
}

export interface MemoryReviewLike {
  readonly implemented: boolean
  readonly candidates: ReadonlyArray<MemoryEntry>
}

export function formatMemoryReviewLines(review: MemoryReviewLike): string[] {
  if (!review.implemented) {
    return ['暂无待审候选记忆。']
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

/** Verified memories injected into new sessions (shown by `/memory`). */
export function formatRecalledMemoryLines(review: MemoryReviewLike): string[] {
  if (!review.implemented) return []
  if (review.candidates.length === 0) return ['长期记忆：0']
  const lines = [`长期记忆：${review.candidates.length}`]
  for (const entry of review.candidates) {
    const date = entry.created_at.slice(0, 10)
    lines.push(
      `- ${date} · ${entry.scope}${entry.role !== undefined ? `/${entry.role}` : ''} · ${truncate(
        (entry.summary ?? entry.content).replace(/\s+/g, ' '),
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

/**
 * Visual tone for transcript rows. UI maps each value to a color:
 * `info` neutral/gray, `accent` delegation/flow highlight, `success` done,
 * `warn` pending/needs attention, `error` failed/rejected.
 */
export type ChatTone = 'info' | 'error' | 'warn' | 'success' | 'accent'

/** Mascot state shared by the welcome block and the footer status face. */
export type ChatMascotState = 'waiting' | 'thinking' | 'approval' | 'done' | 'error'

export interface ChatWelcomeItem {
  readonly kind: 'welcome'
  readonly id: string
  readonly at: string
  readonly state: ChatMascotState
  readonly mode: 'mock' | 'live'
  readonly model: string
  readonly agent: string
  readonly workspace: string
  readonly sessionId: string
  readonly home?: string | undefined
}

export interface ChatWelcomeInput {
  readonly sessionId: string
  readonly mode: 'mock' | 'live'
  readonly model: string
  readonly agent: string
  readonly workspace: string
  readonly home?: string | undefined
  readonly state?: ChatMascotState
  readonly at?: string
  readonly id?: string
}

/** Session-top welcome block; lives in <Static> so it scrolls with the transcript. */
export function makeWelcomeItem(input: ChatWelcomeInput): ChatWelcomeItem {
  return {
    kind: 'welcome',
    id: input.id ?? `welcome:${input.sessionId}`,
    at: input.at ?? new Date().toISOString(),
    state: input.state ?? 'waiting',
    mode: input.mode,
    model: input.model,
    agent: input.agent,
    workspace: input.workspace,
    sessionId: input.sessionId,
    ...(input.home !== undefined ? { home: input.home } : {}),
  }
}

export interface ChatUserItem {
  readonly kind: 'user'
  readonly id: string
  readonly text: string
  readonly at: string
  /** Queued behind an active turn (rendered dimmed until the turn starts). */
  readonly queued?: boolean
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
  /** Full display row, including the `⏺ ` or `  ⎿ ` tree prefix. */
  readonly text: string
  readonly at: string
  readonly tone: ChatTone
  readonly toolKey?: string
  readonly toolPhase?: 'start' | 'end'
  readonly toolLabel?: string
  /** Tree position: top-level `⏺ ` rows vs child `  ⎿ ` rows. */
  readonly tree?: 'top' | 'child'
  readonly toolName?: string
  /** Links the delegation events to the row that renders them. */
  readonly delegationKey?: string | undefined
  readonly childRunId?: string | undefined
  /** Folded internal details: full args, task ids, receipt fields. */
  readonly detail?: readonly string[]
  /** Governor verdict carried by delegation.finished so task rows can style it. */
  readonly governor?: ChatDelegationGovernor | null
}

export interface ChatArtifactItem {
  readonly kind: 'artifact'
  readonly id: string
  readonly runId: string
  readonly role: string
  readonly text: string
  readonly at: string
  readonly detail?: readonly string[]
}

export interface ChatReceiptItem {
  readonly kind: 'receipt'
  readonly id: string
  readonly runId: string
  readonly receipt: Receipt
  readonly at: string
  readonly detail?: readonly string[]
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
  | ChatWelcomeItem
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

/** Folded detail rows for a transcript item (empty when none exist). */
export function itemDetailLines(item: ChatItem): readonly string[] {
  if (item.kind === 'process' || item.kind === 'artifact' || item.kind === 'receipt') return item.detail ?? []
  return []
}

/** Child rows hang off the preceding block and never get a blank line before them. */
export function isChildProcessItem(item: ChatProcessItem): boolean {
  return item.tree === 'child' || item.text.startsWith('  ')
}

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

/** Target role(s) from an ast_delegate call; brief/intent stay out of the activity row. */
function astDelegateTarget(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const roles: string[] = []
  const primary = record['primary']
  if (typeof primary === 'string' && primary.trim().length > 0) roles.push(roleLabel(primary.trim()))
  const supporting = record['supporting']
  if (Array.isArray(supporting)) {
    for (const role of supporting) {
      if (typeof role === 'string' && role.trim().length > 0) roles.push(roleLabel(role.trim()))
    }
  }
  return roles.length > 0 ? roles.join('、') : undefined
}

/** Folded readable arguments for ast_delegate; the row itself only shows targets. */
function astDelegateDetail(input: unknown): string[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return []
  const record = input as Record<string, unknown>
  const lines: string[] = []
  const primary = record['primary']
  if (typeof primary === 'string' && primary.trim().length > 0) lines.push(`主责：${roleLabel(primary.trim())}`)
  const supporting = record['supporting']
  if (Array.isArray(supporting)) {
    const roles = supporting
      .filter((role): role is string => typeof role === 'string' && role.trim().length > 0)
      .map((role) => roleLabel(role.trim()))
    if (roles.length > 0) lines.push(`协作：${roles.join('、')}`)
  }
  const brief = record['brief']
  if (typeof brief === 'string' && brief.trim().length > 0) lines.push(`任务说明：${plainDetailText(brief)}`)
  const intent = record['intent']
  if (typeof intent === 'string' && intent.trim().length > 0) lines.push(`意图：${plainDetailText(intent)}`)
  const assumption = record['assumption']
  if (typeof assumption === 'string' && assumption.trim().length > 0) lines.push(`假设：${plainDetailText(assumption)}`)
  return lines
}

function mergeDetail(existing: readonly string[] | undefined, added: readonly string[] | undefined): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const line of [...(existing ?? []), ...(added ?? [])]) {
    if (line.length === 0 || seen.has(line)) continue
    seen.add(line)
    merged.push(line)
  }
  return merged
}

function delegationRoles(event: Extract<ChatTurnEvent, { type: 'delegation.started' | 'delegation.finished' }>): string[] {
  return event.children.length > 0 ? [...event.children] : [event.primary, ...event.supporting]
}

function delegationLabel(roles: readonly string[]): string {
  return `ast_delegate → ${delegationRolesLabel(roles)}`
}

function delegationStartedDetail(event: Extract<ChatTurnEvent, { type: 'delegation.started' }>): string[] {
  const roles = delegationRoles(event)
  return [
    `子任务：${event.childRunId}`,
    `角色：${delegationRolesLabel(roles)}`,
    ...(event.brief.trim().length > 0 ? [`任务说明：${plainDetailText(event.brief)}`] : []),
    ...(event.intent.trim().length > 0 ? [`意图：${plainDetailText(event.intent)}`] : []),
    ...(event.assumption !== null && event.assumption.trim().length > 0
      ? [`假设：${plainDetailText(event.assumption)}`]
      : []),
    `团队规模：${event.teamSize}`,
  ]
}

function delegationFinishedDetail(event: Extract<ChatTurnEvent, { type: 'delegation.finished' }>): string[] {
  const roles = delegationRoles(event)
  const lines = [
    `子任务：${event.childRunId}`,
    `执行状态：${delegationStatusText(event.status)}`,
    `回执状态：${receiptStatusText(event.receiptStatus)}`,
  ]
  if (event.governor !== undefined && event.governor !== null) {
    lines.push(`复核：${formatGovernorOutcome(event.governor, roles)}`)
  }
  if (event.error !== null && event.error !== undefined) {
    lines.push(`错误：${userEventText(event.error.message)} [${event.error.code}]`)
  } else if (event.summary !== undefined && event.summary.trim().length > 0) {
    lines.push(`摘要：${userEventText(event.summary)}`)
  }
  return lines
}

/**
 * Process-tool row label + tree level. ast_delegate collapses to its target
 * roles so internal task briefs/background never leak into the transcript;
 * other tools keep just their identifying argument.
 */
function toolStartRow(
  role: string,
  displayName: string,
  input: unknown,
): { readonly label: string; readonly tree: 'top' | 'child' } {
  if (displayName === 'ast_delegate') {
    const target = astDelegateTarget(input)
    return {
      label: `ast_delegate${target !== undefined ? ` → ${target}` : ''}`,
      tree: 'top',
    }
  }
  const summary = summarizeToolInput(input)
  return {
    label: `${role} ${displayName}${summary.length > 0 ? ` · ${summary}` : ''}`,
    tree: 'child',
  }
}

function fullSingleLine(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return singleLine(value)
  try {
    return singleLine(JSON.stringify(value) ?? String(value))
  } catch {
    return singleLine(String(value))
  }
}

function toolDetailLines(
  input: unknown,
  output: unknown,
  taskId: string,
  childRunId?: string,
  error?: string,
): string[] {
  const lines: string[] = []
  if (input !== undefined) {
    const inputLines = astDelegateDetail(input)
    if (inputLines.length > 0) lines.push(...inputLines)
    else {
      const described = fullSingleLine(input)
      if (described.length > 0) lines.push(`参数：${described}`)
    }
  }
  if (output !== undefined) {
    const described = fullSingleLine(output)
    if (described.length > 0) lines.push(`输出：${described}`)
  }
  if (error !== undefined) {
    const described = singleLine(error)
    if (described.length > 0) lines.push(`错误：${described}`)
  }
  lines.push(`任务：${taskId}`)
  if (childRunId !== undefined) lines.push(`子任务：${childRunId}`)
  return lines
}

function eventBase(event: ChatTurnEvent): { id: string; at: string; runId: string } {
  return { id: `${event.runId}:${event.seq}`, at: event.at, runId: event.runId }
}

/**
 * User-facing error copy: human message + AST code (displayed next to it).
 * Resume failures always offer the only recovery action that keeps history
 * honest: create a fresh chat with /new.
 */
export function chatErrorText(code: string, message: string): string {
  const resumeFailure = code === 'AST_DSH_RESUME_FAILED' || code === 'AST_EXECUTOR_RESUME_FAILED'
  if (resumeFailure && !message.includes('/new')) return `${message}；请使用 /new 新建会话`
  return message
}

/** Process rows show the same lowercase role ids as prompt, footer and /team. */
function roleLabel(role: string): string {
  return role.trim().toLowerCase()
}

function delegationRolesLabel(roles: readonly string[]): string {
  return roles.map(roleLabel).join('、')
}

function governorNotPassed(
  governor: ChatDelegationGovernor | null | undefined,
): governor is ChatDelegationGovernor {
  return governor !== null && governor !== undefined && (governor.decision === 'reject' || governor.decision === 'pending')
}

function delegationFinishedText(event: Extract<ChatTurnEvent, { type: 'delegation.finished' }>): {
  readonly label: string
  readonly text: string
  readonly tone: ChatTone
} {
  const label = delegationLabel(delegationRoles(event))
  if (event.status === 'succeeded') {
    if (governorNotPassed(event.governor)) {
      const { state, reason } = governorVerdictCopy(event.governor)
      return {
        label,
        text: `⏺ ${label} · ${state}${reason !== undefined ? ` — ${truncate(singleLine(reason), 80)}` : ''}`,
        tone: 'warn',
      }
    }
    return { label, text: `⏺ ${label}`, tone: 'success' }
  }
  const detail =
    event.error !== null && event.error !== undefined
      ? `：${userEventText(chatErrorText(event.error.code, event.error.message))} [${event.error.code}]`
      : event.summary !== undefined && event.summary.length > 0
        ? `：${truncate(userEventText(event.summary), 120)}`
        : ''
  const verb = event.status === 'cancelled' ? '已取消' : '失败'
  return {
    label,
    text: `⏺ ${label} ${verb}${detail}`,
    tone: event.status === 'cancelled' ? 'warn' : 'error',
  }
}

function governorVerdictLine(governor: ChatDelegationGovernor | null | undefined): {
  readonly text: string
  readonly tone: ChatTone
} {
  if (governor === null || governor === undefined) {
    return { text: '  ⎿ governor 复核结束', tone: 'warn' }
  }
  switch (governor.decision) {
    case 'approve':
      return { text: '  ⎿ governor 通过复核', tone: 'success' }
    case 'reject':
    case 'pending': {
      const { state, reason } = governorVerdictCopy(governor)
      return {
        text: `  ⎿ governor ${state}${reason !== undefined ? ` — ${truncate(singleLine(reason), 80)}` : ''}`,
        tone: 'warn',
      }
    }
    case 'not_required':
      return { text: '  ⎿ governor 无需复核', tone: 'info' }
    default:
      // Governor task succeeded but its verdict has not been forwarded yet.
      return { text: '  ⎿ governor 复核结束', tone: 'warn' }
  }
}

function latestDelegationGovernor(
  items: readonly ChatItem[],
  runId: string,
  childRunId?: string,
): ChatDelegationGovernor | null | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === runId &&
      (childRunId === undefined || candidate.childRunId === childRunId) &&
      (candidate.delegationKey?.startsWith('delegation:') === true ||
        candidate.toolKey?.startsWith('delegation:') === true) &&
      candidate.governor !== undefined
    ) {
      return candidate.governor
    }
  }
  return undefined
}

function findDelegationItemIndex(items: readonly ChatItem[], runId: string, childRunId: string): number {
  const key = `delegation:${childRunId}`
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === runId &&
      (candidate.delegationKey === key || candidate.toolKey === key)
    ) {
      return index
    }
  }
  // Fallback: a tool/call row arrived without a delegation.started event.
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === runId &&
      candidate.toolName === 'ast_delegate' &&
      candidate.toolPhase === 'start' &&
      candidate.delegationKey === undefined
    ) {
      return index
    }
  }
  return -1
}

/**
 * Insert a child-run row into the delegation block that owns it (matching
 * childRunId), not at the transcript tail: concurrent ast_delegate calls emit
 * interleaved child events, and tail insertion made an earlier delegation's
 * late task rows appear under a later delegation row.
 */
function insertDelegationChild(
  items: readonly ChatItem[],
  runId: string,
  childRunId: string | undefined,
  item: ChatProcessItem,
): ChatItem[] {
  if (childRunId === undefined) return [...items, item]
  const rowIndex = findDelegationItemIndex(items, runId, childRunId)
  if (rowIndex === -1) return [...items, item]
  let insertAfter = rowIndex
  for (let index = rowIndex + 1; index < items.length; index += 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.childRunId === childRunId
    ) {
      insertAfter = index
      continue
    }
    break
  }
  return [...items.slice(0, insertAfter + 1), item, ...items.slice(insertAfter + 1)]
}

function withGovernorTaskStatus(
  items: readonly ChatItem[],
  event: Extract<ChatTurnEvent, { type: 'delegation.finished' }>,
): readonly ChatItem[] {
  if (event.governor === undefined || event.governor === null) return items
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === event.runId &&
      (candidate.childRunId === undefined || candidate.childRunId === event.childRunId) &&
      candidate.role === 'governor' &&
      candidate.toolKey === undefined &&
      candidate.text.includes('复核')
    ) {
      const verdict = governorVerdictLine(event.governor)
      const replaced: ChatProcessItem = { ...candidate, text: verdict.text, tone: verdict.tone }
      return [...items.slice(0, index), replaced, ...items.slice(index + 1)]
    }
  }
  return items
}

const AST_DELEGATE_TOOL = 'ast_delegate'

function findToolItemIndex(items: readonly ChatItem[], toolKey: string, runId: string): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.toolKey === toolKey &&
      candidate.runId === runId
    ) {
      return index
    }
  }
  return -1
}

/** Open ast_delegate row that has not yet been linked to a delegation.started event. */
function findOpenAstDelegateToolIndex(items: readonly ChatItem[], runId: string): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === runId &&
      candidate.toolName === AST_DELEGATE_TOOL &&
      candidate.toolPhase === 'start' &&
      candidate.delegationKey === undefined
    ) {
      return index
    }
  }
  return -1
}

/** Open ast_delegate row created by delegation.started before its tool/call event. */
function findOpenDelegationWithoutToolIndex(items: readonly ChatItem[], runId: string): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === runId &&
      candidate.toolName === AST_DELEGATE_TOOL &&
      candidate.toolPhase === 'start' &&
      candidate.toolKey === undefined &&
      candidate.delegationKey !== undefined
    ) {
      return index
    }
  }
  return -1
}

function findRunningTaskStart(
  items: readonly ChatItem[],
  event: Extract<ChatTurnEvent, { type: 'task.status' }>,
): ChatProcessItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]
    if (
      candidate !== undefined &&
      candidate.kind === 'process' &&
      candidate.runId === event.runId &&
      candidate.role === event.role &&
      candidate.taskId === event.taskId &&
      candidate.childRunId === event.childRunId &&
      candidate.toolKey === undefined &&
      candidate.text.includes('开始执行')
    ) {
      return candidate
    }
  }
  return undefined
}

function taskDurationSuffix(startAt: string | undefined, endAt: string): string {
  if (startAt === undefined) return ''
  const start = Date.parse(startAt)
  const end = Date.parse(endAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return ''
  const delta = end - start
  if (delta <= 0 || delta > 24 * 60 * 60 * 1000) return ''
  return `（${(delta / 1000).toFixed(1)}s）`
}

function taskDetailLines(event: Extract<ChatTurnEvent, { type: 'task.status' }>): string[] {
  const lines: string[] = [`任务：${event.taskId}`, `角色：${event.role}`]
  if (event.wave !== undefined) lines.push(`wave：${event.wave}`)
  if (event.childRunId !== undefined) lines.push(`子任务：${event.childRunId}`)
  if (event.sessionId !== undefined && event.sessionId !== null) lines.push(`会话：${event.sessionId}`)
  if (event.error !== null && event.error !== undefined) {
    lines.push(`错误：${event.error.code} ${userEventText(event.error.message)}`)
  }
  return lines
}

/**
 * Immutably folds a Conductor event into transcript items. Tool start/end pairs
 * collapse into one child row; delegation start/finished pairs share one
 * top-level `⏺ ast_delegate → …` row (merging the raw ast_delegate tool call so
 * it never duplicates); text chunks for the same task stream into one
 * assistant item. Deterministic and terminal-independent.
 */
export function applyConductorEvent(items: readonly ChatItem[], event: ChatTurnEvent): ChatItem[] {
  const base = eventBase(event)
  switch (event.type) {
    case 'chat.turn.started':
      return [...items]
    case 'delegation.started': {
      const label = delegationLabel(delegationRoles(event))
      const delegationKey = `delegation:${event.childRunId}`
      const detail = delegationStartedDetail(event)
      const openIndex = findOpenAstDelegateToolIndex(items, event.runId)
      if (openIndex !== -1) {
        const candidate = items[openIndex] as ChatProcessItem
        const replaced: ChatProcessItem = {
          ...candidate,
          text: `⏺ ${label}`,
          tone: 'accent',
          toolLabel: label,
          delegationKey,
          childRunId: event.childRunId,
          detail: mergeDetail(candidate.detail, detail),
        }
        return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
      }
      return [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:delegation`,
          runId: event.runId,
          role: event.fromRole,
          taskId: event.childRunId,
          text: `⏺ ${label}`,
          at: event.at,
          tone: 'accent',
          toolKey: delegationKey,
          delegationKey,
          toolPhase: 'start',
          toolLabel: label,
          toolName: AST_DELEGATE_TOOL,
          childRunId: event.childRunId,
          tree: 'top',
          detail,
        },
      ]
    }
    case 'delegation.finished': {
      const { label, text, tone } = delegationFinishedText(event)
      const delegationKey = `delegation:${event.childRunId}`
      const detail = delegationFinishedDetail(event)
      const existingIndex = findDelegationItemIndex(items, event.runId, event.childRunId)
      if (existingIndex !== -1) {
        const candidate = items[existingIndex] as ChatProcessItem
        const replaced: ChatProcessItem = {
          ...candidate,
          text,
          tone,
          at: event.at,
          toolPhase: 'end',
          toolLabel: label,
          delegationKey,
          childRunId: event.childRunId,
          governor: event.governor ?? null,
          detail: mergeDetail(candidate.detail, detail),
        }
        const next = [...items.slice(0, existingIndex), replaced, ...items.slice(existingIndex + 1)]
        return [...withGovernorTaskStatus(next, event)]
      }
      const next: ChatItem[] = [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:delegation`,
          runId: event.runId,
          role: event.fromRole,
          taskId: event.childRunId,
          text,
          at: event.at,
          tone,
          toolKey: delegationKey,
          delegationKey,
          toolPhase: 'end',
          toolLabel: label,
          toolName: AST_DELEGATE_TOOL,
          childRunId: event.childRunId,
          tree: 'top',
          detail,
          governor: event.governor ?? null,
        },
      ]
      return [...withGovernorTaskStatus(next, event)]
    }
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
      const displayName = toolDisplayName(event.name)
      const isAstDelegate = displayName === AST_DELEGATE_TOOL
      if (event.phase === 'start') {
        const { label, tree } = toolStartRow(event.role, displayName, event.input)
        const detail = toolDetailLines(event.input, undefined, event.taskId, event.childRunId)
        if (isAstDelegate) {
          // delegation.started may have arrived before this tool/call event.
          const openIndex = findOpenDelegationWithoutToolIndex(items, event.runId)
          if (openIndex !== -1) {
            const candidate = items[openIndex] as ChatProcessItem
            const replaced: ChatProcessItem = {
              ...candidate,
              toolKey,
              toolName: AST_DELEGATE_TOOL,
              detail: mergeDetail(candidate.detail, detail),
            }
            return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
          }
          return [
            ...items,
            {
              kind: 'process',
              id: `${base.id}:tool`,
              runId: event.runId,
              role: event.role,
              taskId: event.taskId,
              text: `⏺ ${label}`,
              at: event.at,
              tone: 'accent',
              toolKey,
              toolPhase: 'start',
              toolLabel: label,
              toolName: AST_DELEGATE_TOOL,
              childRunId: event.childRunId,
              tree: 'top',
              detail,
            },
          ]
        }
        const item: ChatProcessItem = {
          kind: 'process',
          id: `${base.id}:tool`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ⎿ ▸ ${label} · 进行中`,
          at: event.at,
          tone: 'info',
          toolKey,
          toolPhase: 'start',
          toolLabel: label,
          toolName: displayName,
          childRunId: event.childRunId,
          tree: 'child',
          detail,
        }
        return insertDelegationChild(items, event.runId, event.childRunId, item)
      }
      const fallback = toolStartRow(event.role, displayName, undefined)
      if (event.phase === 'end') {
        if (isAstDelegate) {
          const itemIndex = findToolItemIndex(items, toolKey, event.runId)
          const openIndex = itemIndex === -1 ? findOpenAstDelegateToolIndex(items, event.runId) : itemIndex
          const outputDetail = toolDetailLines(undefined, event.output, event.taskId, event.childRunId)
          if (openIndex !== -1) {
            const candidate = items[openIndex] as ChatProcessItem
            const linked = candidate.delegationKey !== undefined
            const replaced: ChatProcessItem = {
              ...candidate,
              text: linked ? candidate.text : `⏺ ${candidate.toolLabel ?? fallback.label}`,
              tone: linked ? candidate.tone : 'success',
              at: event.at,
              toolPhase: 'end',
              detail: mergeDetail(candidate.detail, outputDetail),
            }
            return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
          }
          return [
            ...items,
            {
              kind: 'process',
              id: `${base.id}:tool`,
              runId: event.runId,
              role: event.role,
              taskId: event.taskId,
              text: `⏺ ${fallback.label}`,
              at: event.at,
              tone: 'success',
              toolKey,
              toolPhase: 'end',
              toolLabel: fallback.label,
              toolName: AST_DELEGATE_TOOL,
              childRunId: event.childRunId,
              tree: 'top',
              detail: outputDetail,
            },
          ]
        }
        const openIndex = findOpenToolIndex(items, toolKey, event.runId)
        const launched = subagentLaunch(event.output)
        const endDetail = toolDetailLines(undefined, event.output, event.taskId, event.childRunId)
        if (openIndex !== -1) {
          const candidate = items[openIndex] as ChatProcessItem
          const label = candidate.toolLabel ?? fallback.label
          const replaced: ChatProcessItem = {
            ...candidate,
            text: launched ? `  ⎿ ▸ ${label} 已启动` : `  ⎿ ✓ ${label} 完成`,
            at: event.at,
            tone: launched ? 'info' : 'success',
            toolPhase: 'end',
            detail: mergeDetail(candidate.detail, endDetail),
          }
          return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
        }
        return insertDelegationChild(items, event.runId, event.childRunId, {
          kind: 'process',
          id: `${base.id}:tool`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: launched ? `  ⎿ ▸ ${fallback.label} 已启动` : `  ⎿ ✓ ${fallback.label} 完成`,
          at: event.at,
          tone: launched ? 'info' : 'success',
          toolKey,
          toolPhase: 'end',
          toolLabel: fallback.label,
          toolName: displayName,
          childRunId: event.childRunId,
          tree: 'child',
          detail: endDetail,
        })
      }
      const detail = toolErrorDetail(event.error)
      const suffix = detail !== undefined ? `：${detail}` : ''
      const errorDetail = toolDetailLines(undefined, undefined, event.taskId, event.childRunId, event.error)
      if (isAstDelegate) {
        const itemIndex = findToolItemIndex(items, toolKey, event.runId)
        const openIndex = itemIndex === -1 ? findOpenAstDelegateToolIndex(items, event.runId) : itemIndex
        if (openIndex !== -1) {
          const candidate = items[openIndex] as ChatProcessItem
          if (candidate.delegationKey !== undefined) {
            const replaced: ChatProcessItem = {
              ...candidate,
              at: event.at,
              detail: mergeDetail(candidate.detail, errorDetail),
            }
            return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
          }
          const replaced: ChatProcessItem = {
            ...candidate,
            text: `⏺ ${candidate.toolLabel ?? fallback.label} 失败${suffix}`,
            at: event.at,
            tone: 'error',
            toolPhase: 'end',
            detail: mergeDetail(candidate.detail, errorDetail),
          }
          return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
        }
        return [
          ...items,
          {
            kind: 'process',
            id: `${base.id}:tool`,
            runId: event.runId,
            role: event.role,
            taskId: event.taskId,
            text: `⏺ ${fallback.label} 失败${suffix}`,
            at: event.at,
            tone: 'error',
            toolKey,
            toolPhase: 'end',
            toolLabel: fallback.label,
            toolName: AST_DELEGATE_TOOL,
            childRunId: event.childRunId,
            tree: 'top',
            detail: errorDetail,
          },
        ]
      }
      const openIndex = findOpenToolIndex(items, toolKey, event.runId)
      if (openIndex !== -1) {
        const candidate = items[openIndex] as ChatProcessItem
        const label = candidate.toolLabel ?? fallback.label
        const replaced: ChatProcessItem = {
          ...candidate,
          text: `  ⎿ ✗ ${label} 失败${suffix}`,
          at: event.at,
          tone: 'error',
          toolPhase: 'end',
          detail: mergeDetail(candidate.detail, errorDetail),
        }
        return [...items.slice(0, openIndex), replaced, ...items.slice(openIndex + 1)]
      }
      return insertDelegationChild(items, event.runId, event.childRunId, {
        kind: 'process',
        id: `${base.id}:tool`,
        runId: event.runId,
        role: event.role,
        taskId: event.taskId,
        text: `  ⎿ ✗ ${fallback.label} 失败${suffix}`,
        at: event.at,
        tone: 'error',
        toolKey,
        toolPhase: 'end',
        toolLabel: fallback.label,
        toolName: displayName,
        childRunId: event.childRunId,
        tree: 'child',
        detail: errorDetail,
      })
    }
    case 'delegation': {
      const summary = event.summary !== undefined ? `：${truncate(userEventText(event.summary), 120)}` : ''
      const detail: string[] = [`任务：${event.taskId}`]
      if (event.targetTaskId !== undefined) detail.push(`目标任务：${event.targetTaskId}`)
      if (event.summary !== undefined && event.summary.trim().length > 0) {
        detail.push(`摘要：${userEventText(event.summary)}`)
      }
      return [
        ...items,
        {
          kind: 'process',
          id: `${base.id}:delegation`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ⎿ 委派 ${event.role} → ${event.toRole}${summary}`,
          at: event.at,
          tone: 'accent',
          tree: 'child',
          detail,
        },
      ]
    }
    case 'artifact': {
      const detail: string[] = []
      if (event.path !== undefined) detail.push(`路径：${event.path}`)
      if (event.sha256 !== undefined) detail.push(`sha256：${event.sha256}`)
      if (event.description !== undefined && event.description.trim().length > 0) {
        detail.push(`说明：${singleLine(event.description)}`)
      }
      detail.push(`任务：${event.taskId}`)
      return [
        ...items,
        {
          kind: 'artifact',
          id: `${base.id}:artifact`,
          runId: event.runId,
          role: event.role,
          text: `  ⎿ 产物 ${event.name}${event.path !== undefined ? ` (${event.path})` : ''}${
            event.sha256 !== undefined ? ` · sha256 ${event.sha256.slice(0, 12)}…` : ''
          }`,
          at: event.at,
          detail,
        },
      ]
    }
    case 'task.status': {
      if (event.status === 'running') {
        return insertDelegationChild(items, event.runId, event.childRunId, {
          kind: 'process',
          id: `${base.id}:task`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: `  ⎿ ▸ ${event.role} 开始执行`,
          at: event.at,
          tone: 'info',
          tree: 'child',
          childRunId: event.childRunId,
        })
      }
      if (event.role === 'governor' && event.status === 'succeeded') {
        const verdict = governorVerdictLine(latestDelegationGovernor(items, event.runId, event.childRunId))
        return insertDelegationChild(items, event.runId, event.childRunId, {
          kind: 'process',
          id: `${base.id}:task`,
          runId: event.runId,
          role: event.role,
          taskId: event.taskId,
          text: verdict.text,
          at: event.at,
          tone: verdict.tone,
          tree: 'child',
          childRunId: event.childRunId,
        })
      }
      const failed = event.status === 'failed' || event.status === 'timed_out'
      const tone: ChatTone = failed
        ? 'error'
        : event.status === 'succeeded'
          ? 'success'
          : event.status === 'cancelled'
            ? 'warn'
            : 'info'
      const ok = event.status === 'succeeded'
      const statusLabel =
        event.status === 'succeeded'
          ? '完成'
          : event.status === 'failed'
            ? '失败'
            : event.status === 'cancelled'
              ? '已取消'
              : event.status === 'timed_out'
                ? '超时'
                : event.status === 'skipped'
                  ? '跳过'
                  : event.status
      const errorDetail =
        event.error !== null && event.error !== undefined
          ? ` · ${event.error.code}: ${truncate(singleLine(event.error.message), 80)}`
          : ''
      const duration = ok
        ? taskDurationSuffix(findRunningTaskStart(items, event)?.at, event.at)
        : ''
      const glyph = ok ? '✓' : failed ? '✗' : '◇'
      return insertDelegationChild(items, event.runId, event.childRunId, {
        kind: 'process',
        id: `${base.id}:task`,
        runId: event.runId,
        role: event.role,
        taskId: event.taskId,
        text: `  ⎿ ${glyph} ${event.role} ${statusLabel}${duration}${errorDetail}`,
        at: event.at,
        tone,
        tree: 'child',
        childRunId: event.childRunId,
        detail: taskDetailLines(event),
      })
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
          detail: formatReceiptLines(event.receipt),
        },
      ]
    }
    case 'error':
      // User cancellation is surfaced as "已取消" by App after the run settles.
      if (event.code === 'AST_EXECUTOR_CANCELLED') return [...items]
      return [
        ...items,
        {
          kind: 'error',
          id: `${base.id}:error`,
          runId: event.runId,
          code: event.code,
          message: chatErrorText(event.code, event.message),
          at: event.at,
        },
      ]
  }
}

/** Markdown transcript used by `/export`; messages are the canonical record. */
export function formatSessionMarkdown(session: ChatSession, exportedAt = new Date().toISOString()): string {
  const lines: string[] = [
    `# 会话 ${session.id}`,
    '',
    `- 模式：${session.mode}`,
    `- 导出时间：${exportedAt}`,
    `- 消息：${session.messages.length}`,
    '',
  ]
  for (const message of session.messages) {
    const agent = resolveMessageAgent(session, message)
    const heading =
      message.role === 'user'
        ? '用户'
        : message.role === 'assistant'
          ? agent !== undefined
            ? `助手（${agent}）`
            : '助手'
          : '系统'
    lines.push(`## ${heading}`)
    lines.push('')
    lines.push(message.text)
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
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
        role: resolveMessageAgent(session, message) ?? 'assistant',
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
