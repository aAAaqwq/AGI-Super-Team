import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { AST_ERROR_CODES, AstError, validateRoutingDecision, type ReceiptStatus, type RoutingDecision } from '@ast/contracts'
import { addReviewUsage, isReviewUsage, type ModelUsage, type ReviewUsage } from '../llm/usage.js'
import type { ApprovalOutcome, ApprovalRecord } from '../policy/approval.js'

/**
 * Local chat-session store (`<workspace>/.ast/chat-sessions/<session-id>.json`).
 *
 * Sessions hold transcript messages, run summaries, approval decisions and a
 * small event log. They never store API keys, model responses' raw diagnostics
 * or absolute workspace paths; ids are path-safe single segments and all writes
 * are atomic (tmp + fsync + rename) inside the session root.
 */

export const CHAT_SESSION_SCHEMA_VERSION = 1 as const
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const FORBIDDEN_ROOT_SEGMENTS = new Set(['.git', '.obsidian'])

export type ChatMode = 'mock' | 'live'
export type ChatRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface ChatMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly text: string
  readonly at: string
  readonly runId?: string
  /** Role that produced an assistant answer (used for handover labels). */
  readonly agent?: string
}

export interface ChatDelegationGovernor {
  readonly decision: string
  readonly reviewer?: string | undefined
  readonly rationale?: string | undefined
}

export interface ChatDelegationRecord {
  readonly childRunId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly receiptStatus: ReceiptStatus
  readonly primary: string
  readonly supporting: readonly string[]
  readonly roles: readonly string[]
  readonly governor: ChatDelegationGovernor | null
  readonly error: { readonly code: string; readonly message: string } | null
}

export interface ChatPlanTask {
  readonly task_id: string
  readonly role: string
  readonly wave: number
  readonly depth: number
  readonly node: string
  readonly skills: readonly string[]
  readonly artifacts: readonly string[]
}

export interface ChatGovernorReview {
  readonly required: boolean
  readonly reviewer: string | null
  readonly added: boolean
  readonly reasons: readonly string[]
}

export interface ChatRunRecord {
  readonly intent?: 'chat' | 'assignment'
  readonly contextRunId?: string
  readonly contextScope?: string
  readonly modelLabel?: string
  readonly runId: string
  readonly goal: string
  readonly mode: ChatMode
  readonly startedAt: string
  readonly finishedAt?: string
  readonly status: ChatRunStatus
  readonly receiptId?: string
  readonly receiptStatus?: ReceiptStatus
  readonly routing?: RoutingDecision
  readonly tasks?: readonly ChatPlanTask[]
  readonly governorReview?: ChatGovernorReview
  /** Role that answered this turn (defaults to activeAgent for pre-M2 runs). */
  readonly agent?: string
  /** Delegation child run ids from the chatTurn result. */
  readonly children?: readonly string[]
  /** Delegation outcomes from the chatTurn result (read by /team). */
  readonly delegations?: readonly ChatDelegationRecord[]
  readonly assistantText?: string
  readonly error?: { readonly code: string; readonly message: string }
}

export interface ChatSessionEvent {
  readonly seq: number
  readonly at: string
  readonly type: 'run.started' | 'run.finished' | 'approval.requested' | 'approval.decided' | 'command' | 'note'
  readonly runId?: string
  readonly approvalId?: string
  readonly action?: string
  readonly outcome?: ApprovalOutcome
  readonly message?: string
}

export interface ChatUsageRecord {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
  readonly requests: number
  readonly contextTokens: number
  readonly contextWindow?: number
  readonly provider?: string
  readonly model?: string
}

export interface ChatUsageState {
  readonly roles: Readonly<Record<string, ChatUsageRecord>>
  readonly totals: ChatUsageRecord
}

export interface ChatSession {
  readonly schemaVersion: typeof CHAT_SESSION_SCHEMA_VERSION
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly mode: ChatMode
  readonly messages: readonly ChatMessage[]
  readonly runs: readonly ChatRunRecord[]
  readonly approvals: readonly ApprovalRecord[]
  readonly events: readonly ChatSessionEvent[]
  /** Role the chat is currently talking to (defaults to ceo). */
  readonly activeAgent?: string
  /** Per-role persistent dsh session ids; absent in pre-M1c sessions. */
  readonly agentSessions?: Readonly<Record<string, string>>
  /** Per-role count of visible conversation entries already injected/seen. */
  readonly agentSeen?: Readonly<Record<string, number>>
  /** Session model override (absent = configured default/roleModels). */
  readonly model?: string
  /** Session reasoning effort override (absent = adapter default). */
  readonly effort?: string
  /** dsh permission preset for this chat (absent = dsh default workspace-write). */
  readonly permissionMode?: string
  /** Current working directory when switched mid-chat via /cwd (absent = CLI workspace). */
  readonly workspace?: string
  /** Last persisted per-role token/context snapshot for /cost and /context. */
  readonly usage?: ChatUsageState
  readonly reviewUsage?: ReviewUsage
}

/**
 * Role that produced an assistant message: message.agent wins, run.agent is the
 * fallback for older records. Pre-M2 sessions return undefined.
 */
export function resolveMessageAgent(session: ChatSession, message: ChatMessage): string | undefined {
  if (message.agent !== undefined && message.agent.trim().length > 0) return message.agent
  if (message.runId === undefined) return undefined
  return session.runs.find((run) => run.runId === message.runId)?.agent
}

export interface ChatSessionSummary {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly mode: ChatMode
  readonly messageCount: number
  readonly runCount: number
  readonly approvalCount: number
  readonly lastRunId: string | null
  readonly lastRunStatus: ChatRunStatus | null
  readonly lastReceiptStatus: ReceiptStatus | null
  readonly lastGoal: string | null
}

export interface SessionStoreOptions {
  readonly clock?: () => Date
}

export interface LoadedSession {
  readonly session: ChatSession
  readonly path: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isIsoLike(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function corrupt(id: string, reason: string): AstError {
  return new AstError(AST_ERROR_CODES.AST_SESSION_CORRUPT, `会话文件损坏（${id}）：${reason}`, { sessionId: id })
}

export function isSafeSessionId(id: string): boolean {
  return SAFE_SESSION_ID_RE.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}

function assertSafeSessionId(id: string): string {
  if (!isSafeSessionId(id)) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `不安全的会话 id：${String(id)}`, {
      sessionId: id,
    })
  }
  return id
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function normalizeRoot(root: string): string {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '会话存储目录不能为空')
  }
  const resolved = resolve(root)
  if (resolved === parse(resolved).root) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话存储目录不能是文件系统根目录')
  }
  if (resolved.split(sep).some((segment) => FORBIDDEN_ROOT_SEGMENTS.has(segment))) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话存储目录不能指向受保护目录')
  }
  if (existsSync(resolved)) {
    const stats = lstatSync(resolved)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话存储目录必须是真实目录')
    }
  }
  return resolved
}

/** Default `<workspace>/.ast/chat-sessions`, or explicit `--sessions-dir`. */
export function resolveSessionsRoot(workspace: string, sessionsDir?: string, cwd?: string): string {
  if (sessionsDir !== undefined) return resolve(cwd ?? workspace, sessionsDir)
  return join(resolve(workspace), '.ast', 'chat-sessions')
}

function validateRouting(value: unknown, id: string): RoutingDecision {
  try {
    return validateRoutingDecision(value)
  } catch (error) {
    throw corrupt(id, `routing 无效：${error instanceof Error ? error.message : String(error)}`)
  }
}

function validateTask(value: unknown, id: string): ChatPlanTask {
  if (!isRecord(value)) throw corrupt(id, 'tasks 条目必须是对象')
  const { task_id, role, wave, depth, node, skills, artifacts } = value
  if (
    !isString(task_id) ||
    !isString(role) ||
    typeof wave !== 'number' ||
    typeof depth !== 'number' ||
    !isString(node) ||
    !Array.isArray(skills) ||
    !skills.every(isString) ||
    !Array.isArray(artifacts) ||
    !artifacts.every(isString)
  ) {
    throw corrupt(id, 'tasks 条目字段无效')
  }
  return { task_id, role, wave, depth, node, skills: [...skills], artifacts: [...artifacts] }
}

function validateStringArray(value: unknown, id: string, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => !isString(entry))) {
    throw corrupt(id, `${field} 必须是字符串数组`)
  }
  return [...(value as string[])]
}

function validateGovernor(value: unknown, id: string): ChatDelegationGovernor | null {
  if (value === null) return null
  if (!isRecord(value) || !isString(value['decision'])) {
    throw corrupt(id, 'delegations.governor 无效')
  }
  return {
    decision: value['decision'],
    ...(isString(value['reviewer']) ? { reviewer: value['reviewer'] } : {}),
    ...(isString(value['rationale']) ? { rationale: value['rationale'] } : {}),
  }
}

function validateDelegation(value: unknown, id: string): ChatDelegationRecord {
  if (!isRecord(value)) throw corrupt(id, 'delegations 条目必须是对象')
  const { childRunId, status, receiptStatus, primary } = value
  if (
    !isString(childRunId) ||
    (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') ||
    (receiptStatus !== 'verified' && receiptStatus !== 'pending' && receiptStatus !== 'failed') ||
    !isString(primary)
  ) {
    throw corrupt(id, 'delegations 条目字段无效')
  }
  const errorRaw = value['error']
  let error: { readonly code: string; readonly message: string } | null = null
  if (errorRaw !== null && errorRaw !== undefined) {
    if (!isRecord(errorRaw) || !isString(errorRaw['code']) || !isString(errorRaw['message'])) {
      throw corrupt(id, 'delegations.error 无效')
    }
    error = { code: errorRaw['code'], message: errorRaw['message'] }
  }
  return {
    childRunId,
    status,
    receiptStatus,
    primary,
    supporting: validateStringArray(value['supporting'], id, 'delegations.supporting'),
    roles: validateStringArray(value['roles'], id, 'delegations.roles'),
    governor: validateGovernor(value['governor'], id),
    error,
  }
}

function validateRun(value: unknown, id: string): ChatRunRecord {
  if (!isRecord(value)) throw corrupt(id, 'run 必须是对象')
  const { runId, goal, mode, startedAt, status } = value
  if (!isString(runId) || !isString(goal) || (mode !== 'mock' && mode !== 'live') || !isIsoLike(startedAt)) {
    throw corrupt(id, 'run 缺少必填字段')
  }
  if (status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') {
    throw corrupt(id, 'run.status 无效')
  }
  const record: ChatRunRecord = {
    runId,
    goal,
    mode,
    startedAt,
    status,
    ...(value.intent === 'chat' || value.intent === 'assignment' ? { intent: value.intent } : {}),
    ...(isString(value.contextRunId) ? { contextRunId: value.contextRunId } : {}),
    ...(isString(value.contextScope) ? { contextScope: value.contextScope } : {}),
    ...(isString(value['modelLabel']) ? { modelLabel: value['modelLabel'] } : {}),
    ...(isString(value['agent']) ? { agent: value['agent'] } : {}),
    ...(Array.isArray(value['children'])
      ? { children: validateStringArray(value['children'], id, 'run.children') }
      : {}),
    ...(Array.isArray(value['delegations'])
      ? { delegations: value['delegations'].map((delegation) => validateDelegation(delegation, id)) }
      : {}),
    ...(isString(value['finishedAt']) ? { finishedAt: value['finishedAt'] } : {}),
    ...(isString(value['receiptId']) ? { receiptId: value['receiptId'] } : {}),
    ...(value['receiptStatus'] === 'verified' ||
    value['receiptStatus'] === 'pending' ||
    value['receiptStatus'] === 'failed'
      ? { receiptStatus: value['receiptStatus'] }
      : {}),
    ...(value['routing'] !== undefined ? { routing: validateRouting(value['routing'], id) } : {}),
    ...(Array.isArray(value['tasks'])
      ? { tasks: value['tasks'].map((task) => validateTask(task, id)) }
      : {}),
    ...(isRecord(value['governorReview']) &&
    typeof value['governorReview']['required'] === 'boolean' &&
    typeof value['governorReview']['added'] === 'boolean' &&
    Array.isArray(value['governorReview']['reasons']) &&
    value['governorReview']['reasons'].every(isString)
      ? {
          governorReview: {
            required: value['governorReview']['required'],
            reviewer: isString(value['governorReview']['reviewer']) ? value['governorReview']['reviewer'] : null,
            added: value['governorReview']['added'],
            reasons: [...value['governorReview']['reasons']],
          },
        }
      : {}),
    ...(isString(value['assistantText']) ? { assistantText: value['assistantText'] } : {}),
    ...(isRecord(value['error']) && isString(value['error']['code']) && isString(value['error']['message'])
      ? { error: { code: value['error']['code'], message: value['error']['message'] } }
      : {}),
  }
  return record
}

function validateMessage(value: unknown, id: string): ChatMessage {
  if (!isRecord(value)) throw corrupt(id, 'message 必须是对象')
  const { id: messageId, role, text, at } = value
  if (
    !isString(messageId) ||
    (role !== 'user' && role !== 'assistant' && role !== 'system') ||
    !isString(text) ||
    !isIsoLike(at)
  ) {
    throw corrupt(id, 'message 字段无效')
  }
  return {
    id: messageId,
    role,
    text,
    at,
    ...(isString(value['runId']) ? { runId: value['runId'] } : {}),
    ...(isString(value['agent']) ? { agent: value['agent'] } : {}),
  }
}

function validateApproval(value: unknown, id: string): ApprovalRecord {
  if (!isRecord(value)) throw corrupt(id, 'approval 必须是对象')
  const { id: approvalId, action, toolName, outcome, requestedAt, at } = value
  if (
    !isString(approvalId) ||
    !isString(action) ||
    !isString(toolName) ||
    (outcome !== 'granted' && outcome !== 'rejected' && outcome !== 'cancelled') ||
    !isIsoLike(requestedAt) ||
    !isIsoLike(at)
  ) {
    throw corrupt(id, 'approval 字段无效')
  }
  const reason = isString(value['reason']) ? value['reason'] : ''
  return {
    id: approvalId,
    action,
    toolName,
    category: isString(value['category']) ? value['category'] : null,
    hardGate: value['hardGate'] === true,
    irreversible: value['irreversible'] === true,
    reason,
    outcome,
    requestedAt,
    at,
    ...(isString(value['runId']) ? { runId: value['runId'] } : {}),
    ...(isString(value['sessionId']) ? { sessionId: value['sessionId'] } : {}),
    ...(isString(value['role']) ? { role: value['role'] } : {}),
    ...(isString(value['note']) ? { note: value['note'] } : {}),
  }
}

function validateEvent(value: unknown, id: string, index: number): ChatSessionEvent {
  if (!isRecord(value)) throw corrupt(id, 'event 必须是对象')
  const { seq, at, type } = value
  const allowedTypes = new Set([
    'run.started',
    'run.finished',
    'approval.requested',
    'approval.decided',
    'command',
    'note',
  ])
  if (typeof seq !== 'number' || !Number.isInteger(seq) || !isIsoLike(at) || !isString(type) || !allowedTypes.has(type)) {
    throw corrupt(id, `event 字段无效（#${index}）`)
  }
  return {
    seq,
    at,
    type: type as ChatSessionEvent['type'],
    ...(isString(value['runId']) ? { runId: value['runId'] } : {}),
    ...(isString(value['approvalId']) ? { approvalId: value['approvalId'] } : {}),
    ...(isString(value['action']) ? { action: value['action'] } : {}),
    ...(value['outcome'] === 'granted' || value['outcome'] === 'rejected' || value['outcome'] === 'cancelled'
      ? { outcome: value['outcome'] }
      : {}),
    ...(isString(value['message']) ? { message: value['message'] } : {}),
  }
}

function validateAgentSessions(value: unknown, id: string): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw corrupt(id, 'agentSessions 必须是角色到会话 id 的对象')
  const out: Record<string, string> = {}
  for (const [role, sessionId] of Object.entries(value)) {
    if (role.trim().length === 0) throw corrupt(id, 'agentSessions 的角色 id 不能为空')
    if (!isString(sessionId) || sessionId.trim().length === 0) {
      throw corrupt(id, `agentSessions[${role}] 必须是非空字符串`)
    }
    out[role] = sessionId
  }
  return out
}

function validateAgentSeen(value: unknown, id: string): Record<string, number> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw corrupt(id, 'agentSeen 必须是角色到进度的对象')
  const out: Record<string, number> = {}
  for (const [role, progress] of Object.entries(value)) {
    if (role.trim().length === 0) throw corrupt(id, 'agentSeen 的角色 id 不能为空')
    if (typeof progress !== 'number' || !Number.isInteger(progress) || progress < 0) {
      throw corrupt(id, `agentSeen[${role}] 必须是非负整数`)
    }
    out[role] = progress
  }
  return out
}

function validateUsageRecord(value: unknown, id: string, field: string): ChatUsageRecord {
  if (!isRecord(value)) throw corrupt(id, `${field} 必须是对象`)
  const counters = [
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'reasoningTokens',
    'totalTokens',
    'requests',
    'contextTokens',
  ] as const
  for (const key of counters) {
    const n = value[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw corrupt(id, `${field}.${key} 无效`)
  }
  return {
    inputTokens: value.inputTokens as number,
    outputTokens: value.outputTokens as number,
    cacheReadTokens: value.cacheReadTokens as number,
    cacheWriteTokens: value.cacheWriteTokens as number,
    reasoningTokens: value.reasoningTokens as number,
    totalTokens: value.totalTokens as number,
    requests: value.requests as number,
    contextTokens: value.contextTokens as number,
    ...(typeof value.contextWindow === 'number' && Number.isFinite(value.contextWindow) && value.contextWindow > 0
      ? { contextWindow: value.contextWindow }
      : {}),
    ...(isString(value.provider) ? { provider: value.provider } : {}),
    ...(isString(value.model) ? { model: value.model } : {}),
  }
}

function validateUsageState(value: unknown, id: string): ChatUsageState | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !isRecord(value.roles)) throw corrupt(id, 'usage 必须是 { roles, totals } 对象')
  const roles: Record<string, ChatUsageRecord> = {}
  for (const [role, record] of Object.entries(value.roles)) {
    roles[role] = validateUsageRecord(record, id, `usage.roles.${role}`)
  }
  return { roles, totals: validateUsageRecord(value.totals, id, 'usage.totals') }
}

export function validateChatSession(raw: unknown, expectedId?: string): ChatSession {
  if (!isRecord(raw)) throw corrupt(expectedId ?? '(unknown)', '根节点必须是 JSON 对象')
  const id = raw['id']
  if (!isString(id) || !isSafeSessionId(id)) throw corrupt(expectedId ?? '(unknown)', 'id 无效')
  if (expectedId !== undefined && id !== expectedId) {
    throw corrupt(expectedId, `id 与文件名不一致（文件内为 ${id}）`)
  }
  if (raw['schemaVersion'] !== CHAT_SESSION_SCHEMA_VERSION) {
    throw corrupt(id, `不支持的 schemaVersion：${String(raw['schemaVersion'])}`)
  }
  if (raw['mode'] !== 'mock' && raw['mode'] !== 'live') throw corrupt(id, 'mode 无效')
  if (!isIsoLike(raw['createdAt']) || !isIsoLike(raw['updatedAt'])) throw corrupt(id, '时间字段无效')
  for (const key of ['messages', 'runs', 'approvals', 'events']) {
    if (!Array.isArray(raw[key])) throw corrupt(id, `${key} 必须是数组`)
  }
  const activeAgentRaw = raw['activeAgent']
  if (activeAgentRaw !== undefined && (!isString(activeAgentRaw) || activeAgentRaw.trim().length === 0)) {
    throw corrupt(id, 'activeAgent 必须是非空字符串')
  }
  const agentSessions = validateAgentSessions(raw['agentSessions'], id)
  const agentSeen = validateAgentSeen(raw['agentSeen'], id)
  for (const field of ['model', 'effort', 'permissionMode', 'workspace'] as const) {
    const value = raw[field]
    if (value !== undefined && (!isString(value) || value.trim().length === 0)) {
      throw corrupt(id, `${field} 必须是非空字符串`)
    }
  }
  const usage = validateUsageState(raw['usage'], id)
  const reviewUsage = raw['reviewUsage']
  if (reviewUsage !== undefined && !isReviewUsage(reviewUsage)) throw corrupt(id, '复盘用量无效')
  return {
    schemaVersion: CHAT_SESSION_SCHEMA_VERSION,
    id,
    createdAt: raw['createdAt'],
    updatedAt: raw['updatedAt'],
    mode: raw['mode'],
    messages: (raw['messages'] as unknown[]).map((message) => validateMessage(message, id)),
    runs: (raw['runs'] as unknown[]).map((run) => validateRun(run, id)),
    approvals: (raw['approvals'] as unknown[]).map((approval) => validateApproval(approval, id)),
    events: (raw['events'] as unknown[]).map((event, index) => validateEvent(event, id, index)),
    ...(activeAgentRaw !== undefined ? { activeAgent: activeAgentRaw } : {}),
    ...(agentSessions !== undefined ? { agentSessions } : {}),
    ...(agentSeen !== undefined ? { agentSeen } : {}),
    ...(isString(raw['model']) ? { model: raw['model'].trim() } : {}),
    ...(isString(raw['effort']) ? { effort: raw['effort'].trim() } : {}),
    ...(isString(raw['permissionMode']) ? { permissionMode: raw['permissionMode'].trim() } : {}),
    ...(isString(raw['workspace']) ? { workspace: raw['workspace'].trim() } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(reviewUsage !== undefined ? { reviewUsage } : {}),
  }
}

export function summarizeChatSession(session: ChatSession): ChatSessionSummary {
  const lastRun = session.runs[session.runs.length - 1]
  return {
    id: session.id,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    mode: session.mode,
    messageCount: session.messages.length,
    runCount: session.runs.length,
    approvalCount: session.approvals.length,
    lastRunId: lastRun?.runId ?? null,
    lastRunStatus: lastRun?.status ?? null,
    lastReceiptStatus: lastRun?.receiptStatus ?? null,
    lastGoal: lastRun?.goal ?? null,
  }
}

export class SessionStore {
  readonly root: string
  private readonly clock: () => Date

  constructor(root: string, options: SessionStoreOptions = {}) {
    this.root = normalizeRoot(root)
    this.clock = options.clock ?? (() => new Date())
  }

  create(options: { readonly mode: ChatMode; readonly activeAgent?: string }): ChatSession {
    const now = this.clock().toISOString()
    return {
      schemaVersion: CHAT_SESSION_SCHEMA_VERSION,
      id: `chat-${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
      mode: options.mode,
      messages: [],
      runs: [],
      approvals: [],
      events: [],
      activeAgent: options.activeAgent ?? 'ceo',
      agentSessions: {},
    }
  }

  pathFor(id: string): string {
    const safeId = assertSafeSessionId(id)
    const dir = this.root
    if (existsSync(dir)) {
      const stats = lstatSync(dir)
      if (stats.isSymbolicLink()) {
        throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话目录不能是符号链接')
      }
    }
    const file = resolve(dir, `${safeId}.json`)
    if (!isWithin(dir, file)) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `会话路径越界：${safeId}`)
    }
    return file
  }

  private readonly reviews = new Map<string, ReviewUsage>()

  reviewUsage(id: string): ReviewUsage | undefined {
    return this.reviews.get(id)
  }

  recordReview(id: string, usage: ModelUsage | null, model: string, env: Readonly<Record<string, string | undefined>>): void {
    // A review can finish after the user has switched chats. Never patch the active chat by accident.
    const { session } = this.load(id)
    const reviewUsage = addReviewUsage(session.reviewUsage, usage, model, env.AST_REVIEW_USD_PER_MTOK)
    this.save({ ...session, reviewUsage })
    this.reviews.set(id, reviewUsage)
  }

  save(session: ChatSession): ChatSession {
    const latest = this.reviews.get(session.id)
    const validated = validateChatSession(latest && latest.requests > (session.reviewUsage?.requests ?? 0)
      ? { ...session, reviewUsage: latest } : session)
    const file = this.pathFor(validated.id)
    this.ensureRoot()
    const temp = resolve(this.root, `.${validated.id}.${process.pid}.${randomUUID()}.tmp`)
    if (!isWithin(this.root, temp)) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话临时路径越界')
    }
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx')
      writeSync(fd, `${JSON.stringify(validated, null, 2)}\n`, null, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temp, file)
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Best-effort; original error is rethrown.
        }
      }
      try {
        if (existsSync(temp)) unlinkSync(temp)
      } catch {
        // Best-effort cleanup.
      }
      throw error
    }
    return validated
  }

  load(id: string): LoadedSession {
    const safeId = assertSafeSessionId(id)
    const file = this.pathFor(safeId)
    if (!existsSync(file)) {
      throw new AstError(
        AST_ERROR_CODES.AST_SESSION_NOT_FOUND,
        `未找到会话：${safeId}；可用 ast sessions list 查看本工作区会话；用 /new 新建会话`,
        { sessionId: safeId },
      )
    }
    const stats = lstatSync(file)
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `会话文件必须是真实文件：${safeId}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      throw corrupt(safeId, '不是合法 JSON')
    }
    const session = validateChatSession(parsed, safeId)
    if (session.reviewUsage) this.reviews.set(safeId, session.reviewUsage)
    return { session, path: file }
  }

  exists(id: string): boolean {
    try {
      return existsSync(this.pathFor(id))
    } catch {
      return false
    }
  }

  *readSessions(onCorrupt?: () => void): Generator<ChatSession> {
    if (!existsSync(this.root)) return
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const id = entry.name.slice(0, -'.json'.length)
      if (!isSafeSessionId(id)) continue
      try {
        yield this.load(id).session
      } catch (error) {
        if (!onCorrupt || !(error instanceof AstError) || error.code !== AST_ERROR_CODES.AST_SESSION_CORRUPT) throw error
        onCorrupt()
      }
    }
  }

  list(): ChatSessionSummary[] {
    return Array.from(this.readSessions(), summarizeChatSession).sort(
      (left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    )
  }

  private ensureRoot(): void {
    if (existsSync(this.root)) {
      const stats = lstatSync(this.root)
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, '会话目录必须是真实目录')
      }
      return
    }
    mkdirSync(this.root, { recursive: true })
  }
}
