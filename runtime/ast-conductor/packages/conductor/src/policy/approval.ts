import { randomUUID } from 'node:crypto'
import {
  AST_ERROR_CODES,
  AstError,
  PolicyConfigSchema,
  type PolicyConfig,
  type Receipt,
  type ReceiptApproval,
  type RuntimeManifest,
} from '@ast/contracts'
import { validateReceipt } from '../run/receipt.js'

/**
 * Human approval gate for irreversible actions (SPEC §0.6, §5.2 step 7; T5.3).
 *
 * Policy semantics stay single-sourced: the required categories are the union of
 * the effective manifest policy, the active preset and the canonical absolute
 * floor (`PolicyGuard` applies the same union). `.ast` overlays can only add
 * approvals; the floor list is always part of `hardGateCategories`, so even a
 * tampered policy object cannot relax publish/deploy/payment/trading gates.
 *
 * Fail-closed invariants:
 * - only an explicit boolean `granted: true` (or the string `granted`) grants;
 * - malformed prompt responses, prompt exceptions and missing handlers reject;
 * - timeout and external cancellation resolve as `cancelled` (never granted);
 * - there is deliberately no bypass/auto-approve switch.
 */

export type ApprovalOutcome = 'granted' | 'rejected' | 'cancelled'

export interface ApprovalCategoryMatch {
  readonly category: string
  readonly hardGate: boolean
}

export interface ApprovalClassification {
  readonly required: boolean
  readonly hardGate: boolean
  readonly matchedCategory: string | null
  readonly irreversible: boolean
}

export interface ApprovalRequestInput {
  readonly runId?: string
  readonly sessionId?: string
  readonly role?: string
  readonly toolName: string
  readonly action?: string
  readonly category?: string
  readonly reason?: string
  readonly irreversible?: boolean
}

export interface ApprovalPromptView {
  readonly id: string
  readonly action: string
  readonly toolName: string
  readonly category: string | null
  readonly hardGate: boolean
  readonly irreversible: boolean
  readonly reason: string
  readonly role?: string
  readonly sessionId?: string
  readonly runId?: string
}

export interface ApprovalPromptResponse {
  readonly granted: boolean
  readonly note?: string
}

export type ApprovalPromptResult = ApprovalPromptResponse | ApprovalOutcome

export type ApprovalPromptHandler = (
  view: ApprovalPromptView,
  context: { readonly signal: AbortSignal },
) => Promise<ApprovalPromptResult> | ApprovalPromptResult

export interface ApprovalRecord {
  readonly id: string
  readonly runId?: string
  readonly sessionId?: string
  readonly role?: string
  readonly action: string
  readonly toolName: string
  readonly category: string | null
  readonly hardGate: boolean
  readonly irreversible: boolean
  readonly reason: string
  readonly outcome: ApprovalOutcome
  readonly note?: string
  readonly requestedAt: string
  /** Decision time (ISO). */
  readonly at: string
}

export interface ApprovalGateOptions {
  readonly policy?: PolicyConfig
  readonly manifest?: Pick<RuntimeManifest, 'policy'>
  /** Default 5 minutes; use a short value in tests. */
  readonly timeoutMs?: number
  readonly clock?: () => Date
  readonly onRequest?: (view: ApprovalPromptView) => void
  readonly onRecord?: (record: ApprovalRecord) => void
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000

function uniqueStrings(values: ReadonlyArray<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}

/**
 * Delimiter-aware category match, same semantics as `PolicyGuard`:
 * `payment` matches `payment.create` but not `prepayment`.
 */
export function matchesApprovalCategory(candidate: string, category: string): boolean {
  const normalizedCandidate = candidate.trim().toLowerCase()
  const normalizedCategory = category.trim().toLowerCase()
  if (normalizedCandidate.length === 0 || normalizedCategory.length === 0) return false
  if (normalizedCandidate === normalizedCategory) return true
  const categoryTokens = tokenize(normalizedCategory)
  if (categoryTokens.length === 0) return normalizedCandidate.includes(normalizedCategory)
  const candidateTokens = tokenize(candidate)
  if (candidateTokens.length < categoryTokens.length) return false
  for (let start = 0; start <= candidateTokens.length - categoryTokens.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < categoryTokens.length; offset += 1) {
      if (candidateTokens[start + offset] !== categoryTokens[offset]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

export function resolveApprovalPolicy(
  options: Pick<ApprovalGateOptions, 'policy' | 'manifest'>,
): PolicyConfig {
  const raw = options.policy ?? options.manifest?.policy
  if (raw === undefined) {
    throw new AstError(
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
      'ApprovalGate requires a manifest or policy configuration',
    )
  }
  const parsed = PolicyConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid approval policy configuration', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map((part) => String(part)).join('.'),
        message: issue.message,
      })),
    })
  }
  return parsed.data
}

/** Effective approval categories: policy ∪ active preset ∪ absolute floor. */
export function effectiveApprovalCategories(policy: PolicyConfig): string[] {
  const preset = policy.presets[policy.preset]
  return uniqueStrings([
    ...policy.humanApprovalRequired,
    ...preset.humanApprovalRequired,
    ...policy.absoluteFloor.humanApprovalRequired,
  ])
}

/** Categories that can never be relaxed by `.ast`: the canonical absolute floor. */
export function hardGateCategories(policy: PolicyConfig): string[] {
  return uniqueStrings(policy.absoluteFloor.humanApprovalRequired)
}

function normalizePromptResult(
  result: unknown,
): { outcome: ApprovalOutcome; note?: string } | null {
  if (result === 'granted' || result === 'rejected' || result === 'cancelled') {
    return { outcome: result }
  }
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const record = result as { granted?: unknown; note?: unknown }
    if (typeof record.granted !== 'boolean') return null
    const note = typeof record.note === 'string' && record.note.trim().length > 0 ? record.note.trim() : undefined
    return {
      outcome: record.granted ? 'granted' : 'rejected',
      ...(note !== undefined ? { note } : {}),
    }
  }
  return null
}

function toReceiptApproval(record: ApprovalRecord): ReceiptApproval {
  return {
    action: record.action,
    granted: record.outcome === 'granted',
    approver: 'user',
    at: record.at,
  }
}

/**
 * Merge approval records into a receipt without mutating the original. Records
 * for other runs are ignored; duplicates are de-duplicated by action/outcome/time.
 */
export function mergeApprovalsIntoReceipt(
  receipt: Receipt,
  records: ReadonlyArray<ApprovalRecord>,
): Receipt {
  const relevant = records.filter((record) => record.runId === undefined || record.runId === receipt.run_id)
  if (relevant.length === 0) return receipt
  const seen = new Set(
    receipt.approvals.map((approval) => `${approval.action}\u0000${String(approval.granted)}\u0000${approval.at ?? ''}`),
  )
  const approvals: ReceiptApproval[] = [...receipt.approvals]
  for (const record of relevant) {
    const mapped = toReceiptApproval(record)
    const key = `${mapped.action}\u0000${String(mapped.granted)}\u0000${mapped.at ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    approvals.push(mapped)
  }
  return validateReceipt({ ...receipt, approvals })
}

/**
 * Asynchronous, fail-closed approval gate. One instance can serve a whole chat
 * session; records carry `runId` so each run's receipt only gets its own
 * decisions.
 */
export class ApprovalGate {
  private readonly requiredCategories: ReadonlyArray<string>
  private readonly hardGates: ReadonlyArray<string>
  private readonly timeoutMs: number
  private readonly clock: () => Date
  private readonly onRequest: ((view: ApprovalPromptView) => void) | undefined
  private readonly onRecord: ((record: ApprovalRecord) => void) | undefined
  private readonly records: ApprovalRecord[] = []
  private readonly pending = new Map<string, (note: string) => void>()

  constructor(options: ApprovalGateOptions) {
    const policy = resolveApprovalPolicy(options)
    this.requiredCategories = effectiveApprovalCategories(policy)
    this.hardGates = hardGateCategories(policy)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Approval timeoutMs must be a positive number')
    }
    this.clock = options.clock ?? (() => new Date())
    this.onRequest = options.onRequest
    this.onRecord = options.onRecord
  }

  get allRecords(): ReadonlyArray<ApprovalRecord> {
    return [...this.records]
  }

  recordsForRun(runId: string): ApprovalRecord[] {
    return this.records.filter((record) => record.runId === runId)
  }

  /** True for canonical floor categories, which `.ast` can never relax. */
  isHardGate(candidate: string): boolean {
    return this.matchCategories(candidate, this.hardGates) !== null
  }

  matchCategories(candidate: string, categories: ReadonlyArray<string> = this.requiredCategories): string | null {
    for (const category of categories) {
      if (matchesApprovalCategory(candidate, category)) return category
    }
    return null
  }

  classify(input: {
    readonly action?: string
    readonly toolName?: string
    readonly category?: string
    readonly irreversible?: boolean
  }): ApprovalClassification {
    const candidates = [nonEmpty(input.category), nonEmpty(input.action), nonEmpty(input.toolName)].filter(
      (value): value is string => value !== undefined,
    )
    let matchedCategory: string | null = null
    let hardGate = false
    for (const candidate of candidates) {
      const effectiveMatch = this.matchCategories(candidate, this.requiredCategories)
      if (effectiveMatch !== null) {
        matchedCategory = matchedCategory ?? effectiveMatch
        if (this.isHardGate(candidate)) hardGate = true
      }
      if (this.isHardGate(candidate)) hardGate = true
    }
    const irreversible = input.irreversible === true
    return {
      required: matchedCategory !== null || hardGate || irreversible,
      hardGate,
      matchedCategory,
      irreversible,
    }
  }

  /**
   * Ask the user. Never auto-approves; the caller only invokes this when a tool
   * or executor requested approval, and any uncertain outcome is non-granted.
   */
  async request(
    input: ApprovalRequestInput,
    prompt: ApprovalPromptHandler,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const id = `approval-${randomUUID()}`
    const requestedAt = this.clock().toISOString()
    const toolName = nonEmpty(input.toolName) ?? '(unknown)'
    const action = nonEmpty(input.action) ?? (toolName === '(unknown)' ? '' : toolName)
    if (action.length === 0) {
      return this.finish(
        {
          id,
          toolName,
          action: '(unknown)',
          category: null,
          hardGate: false,
          irreversible: input.irreversible === true,
          reason: nonEmpty(input.reason) ?? '无效的审批请求',
          requestedAt,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
        },
        'rejected',
        '无效的审批请求（fail-closed）',
      )
    }
    const classification = this.classify({
      action,
      toolName,
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.irreversible !== undefined ? { irreversible: input.irreversible } : {}),
    })
    const reason =
      nonEmpty(input.reason) ??
      `Approval required for ${toolName}${classification.matchedCategory !== null ? ` (${classification.matchedCategory})` : ''}`
    const view: ApprovalPromptView = {
      id,
      action,
      toolName,
      category: classification.matchedCategory,
      hardGate: classification.hardGate,
      irreversible: classification.irreversible,
      reason,
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
    }
    const baseRecord = {
      id,
      toolName,
      action,
      category: classification.matchedCategory,
      hardGate: classification.hardGate,
      irreversible: classification.irreversible,
      reason,
      requestedAt,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
    }

    try {
      this.onRequest?.(view)
    } catch {
      // Observer errors must never turn into an implicit approval.
    }

    const decided = await this.awaitDecision(view, prompt, signal)
    return this.finish(baseRecord, decided.outcome, decided.note)
  }

  /** Cancel every pending prompt (fail-closed). Used on Ctrl-C / shutdown. */
  cancelPending(note = '已取消（默认拒绝）'): void {
    for (const cancel of [...this.pending.values()]) cancel(note)
  }

  private finish(
    base: Omit<ApprovalRecord, 'outcome' | 'at' | 'note'>,
    outcome: ApprovalOutcome,
    note?: string,
  ): ApprovalOutcome {
    const at = this.clock().toISOString()
    const record: ApprovalRecord = {
      ...base,
      outcome,
      at,
      ...(note !== undefined && note.trim().length > 0 ? { note: note.trim() } : {}),
    }
    this.records.push(record)
    try {
      this.onRecord?.(record)
    } catch {
      // Observers are best-effort; the decision itself is already final.
    }
    return outcome
  }

  private awaitDecision(
    view: ApprovalPromptView,
    prompt: ApprovalPromptHandler,
    externalSignal: AbortSignal | undefined,
  ): Promise<{ outcome: ApprovalOutcome; note?: string }> {
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const controller = new AbortController()

      const cancel = (note: string): void => {
        if (settled) return
        settled = true
        cleanup()
        controller.abort(new Error(note))
        resolve({ outcome: 'cancelled', note })
      }
      const settle = (outcome: ApprovalOutcome, note?: string): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ outcome, ...(note !== undefined ? { note } : {}) })
      }
      const onExternalAbort = (): void => cancel('运行已取消（默认拒绝）')

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        externalSignal?.removeEventListener('abort', onExternalAbort)
        this.pending.delete(view.id)
      }

      this.pending.set(view.id, cancel)

      if (externalSignal?.aborted === true) {
        cancel('运行已取消（默认拒绝）')
        return
      }
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
      timer = setTimeout(() => cancel('审批超时（默认拒绝）'), this.timeoutMs)

      let result: Promise<ApprovalPromptResult>
      try {
        result = Promise.resolve(prompt(view, { signal: controller.signal }))
      } catch {
        settle('rejected', '审批交互失败（fail-closed）')
        return
      }
      result.then(
        (raw) => {
          const normalized = normalizePromptResult(raw)
          if (normalized === null) {
            settle('rejected', '无效的审批响应（fail-closed）')
            return
          }
          settle(normalized.outcome, normalized.note)
        },
        () => settle('rejected', '审批交互失败（fail-closed）'),
      )
    })
  }
}
