import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import {
  MEMORY_ERROR_CODES,
  MemoryError,
  approveCanonicalDiff,
  proposeCanonicalDiff,
  promoteLowRisk,
  rejectCanonicalDiff,
  type CanonicalDiffProposal,
  type DiffDecisionRecord,
  type LowRiskPromotionContext,
  type LowRiskPromotionResult,
  type MemoryAuditEvent,
  type MemoryCandidate,
  type MemoryListQuery,
  type MemoryRisk,
  type MemoryScope,
  type MemoryStatus,
  type MemoryStore,
} from '@ast/memory'

/**
 * Memory review API types. The conductor only depends on this seam and on the
 * pure @ast/memory modules; concrete SQLite wiring lives in a separate optional
 * entrypoint (`@ast/conductor/memory-sqlite`).
 */

export type MemoryStatusFilter = MemoryStatus | ReadonlyArray<MemoryStatus> | 'all'

export interface MemoryReviewQuery {
  status?: MemoryStatusFilter
  scope?: MemoryScope | ReadonlyArray<MemoryScope>
  role?: string
  project?: string
  risk?: MemoryRisk | ReadonlyArray<MemoryRisk>
  tags?: ReadonlyArray<string>
  limit?: number
  includeExpired?: boolean
  includeRevoked?: boolean
}

export interface MemoryReviewOptions extends MemoryReviewQuery {
  /** Full services compute pure diff proposals by default; set false to skip. */
  includeDiffs?: boolean
  /** Override the default target path used for diff proposals. */
  targetPath?: string
}

export interface MemoryDiffDecisionInput {
  reviewer: string
  reason: string
  targetPath?: string
}

export interface MemoryDiffDecisionResult {
  proposal: CanonicalDiffProposal
  /** Unified diff text (same as proposal.unified_diff), for convenience. */
  diff: string
  decision: DiffDecisionRecord
  audit: MemoryAuditEvent | null
  /** Always false: decisions never apply a patch. */
  applied: false
  /** Always false: decisions never write canonical/vault files. */
  written: false
}

export type MemoryPromotionContext = LowRiskPromotionContext

/**
 * Legacy Phase E seam plus optional review capabilities. Minimal adapters that
 * only implement `listReviewCandidates` keep working with `memoryReview()`.
 */
export interface ConductorMemoryAdapter {
  listReviewCandidates(query?: MemoryReviewQuery): Promise<ReadonlyArray<MemoryEntry>> | ReadonlyArray<MemoryEntry>
  listCandidates?(query?: MemoryReviewQuery): Promise<ReadonlyArray<MemoryEntry>> | ReadonlyArray<MemoryEntry>
  proposeDiff?(memoryId: string, targetPath?: string): Promise<CanonicalDiffProposal> | CanonicalDiffProposal
  approveDiff?(
    memoryId: string,
    input: MemoryDiffDecisionInput,
  ): Promise<MemoryDiffDecisionResult> | MemoryDiffDecisionResult
  rejectDiff?(
    memoryId: string,
    input: MemoryDiffDecisionInput,
  ): Promise<MemoryDiffDecisionResult> | MemoryDiffDecisionResult
  promoteLowRisk?(
    candidates: ReadonlyArray<MemoryCandidate>,
    context?: MemoryPromotionContext,
  ): Promise<LowRiskPromotionResult> | LowRiskPromotionResult
}

export interface MemoryReviewService extends ConductorMemoryAdapter {
  listCandidates(query?: MemoryReviewQuery): Promise<MemoryEntry[]> | MemoryEntry[]
  listReviewCandidates(query?: MemoryReviewQuery): Promise<MemoryEntry[]> | MemoryEntry[]
  proposeDiff(memoryId: string, targetPath?: string): Promise<CanonicalDiffProposal> | CanonicalDiffProposal
  approveDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult> | MemoryDiffDecisionResult
  rejectDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult> | MemoryDiffDecisionResult
  promoteLowRisk(
    candidates: ReadonlyArray<MemoryCandidate>,
    context?: MemoryPromotionContext,
  ): Promise<LowRiskPromotionResult> | LowRiskPromotionResult
}

export interface MemoryReviewResult {
  /** False when no memory adapter is injected; never fakes candidates. */
  implemented: boolean
  candidates: MemoryEntry[]
  /** Pure unified-diff proposals (never written) for full services. */
  diffs?: CanonicalDiffProposal[]
}

export interface MemoryReviewServiceOptions {
  store: MemoryStore
  /** Base directory for reading existing relative target files. Defaults to cwd. */
  targetRoot?: string
  clock?: () => Date
  /** Optional read-only file resolver for non-filesystem adapters/tests. */
  readExisting?: (targetPath: string) => string | null
}

const DEFAULT_VAULT_TARGET = 'vault/notes/memory-review.md'

function toStoreQuery(query: MemoryReviewQuery): MemoryListQuery {
  const storeQuery: MemoryListQuery = { layer: 'L3' }
  if (query.status !== undefined && query.status !== 'all') storeQuery.status = query.status
  if (query.scope !== undefined) storeQuery.scope = query.scope
  if (query.role !== undefined) storeQuery.role = query.role
  if (query.project !== undefined) storeQuery.project = query.project
  if (query.risk !== undefined) storeQuery.risk = query.risk
  if (query.tags !== undefined) storeQuery.tags = query.tags
  if (query.limit !== undefined) storeQuery.limit = query.limit
  if (query.includeExpired !== undefined) storeQuery.includeExpired = query.includeExpired
  if (query.includeRevoked !== undefined) storeQuery.includeRevoked = query.includeRevoked
  return storeQuery
}

export function defaultMemoryTargetPath(entry: Pick<MemoryEntry, 'role'>): string {
  return entry.role !== undefined ? `agents/${entry.role}/MEMORY.md` : DEFAULT_VAULT_TARGET
}

function readTargetContent(
  targetRoot: string,
  targetPath: string,
  readExisting: ((targetPath: string) => string | null) | undefined,
): string {
  if (readExisting !== undefined) {
    const provided = readExisting(targetPath)
    return provided ?? ''
  }
  if (
    typeof targetPath !== 'string' ||
    targetPath.length === 0 ||
    isAbsolute(targetPath) ||
    targetPath.startsWith('~') ||
    /^[A-Za-z]:/.test(targetPath) ||
    targetPath.includes('\\') ||
    targetPath.split('/').some((segment) => segment === '..')
  ) {
    // Invalid paths are rejected later by proposeCanonicalDiff; never read
    // outside the configured root while building the proposal.
    return ''
  }
  const root = resolve(targetRoot)
  const resolved = resolve(root, targetPath)
  const rel = relative(root, resolved)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return ''
  if (!existsSync(resolved)) return ''
  try {
    return readFileSync(resolved, 'utf8')
  } catch {
    return ''
  }
}

/**
 * Build a MemoryReviewService over any MemoryStore implementation. Diff
 * proposals are pure text operations and decisions only append audit rows;
 * canonical MEMORY.md and vault files are never written.
 */
export function createMemoryReviewService(options: MemoryReviewServiceOptions): MemoryReviewService {
  if (options === null || typeof options !== 'object' || options.store === undefined) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'createMemoryReviewService requires a MemoryStore')
  }
  const { store } = options
  const clock = options.clock ?? (() => new Date())
  const targetRoot = options.targetRoot ?? process.cwd()
  const nowIso = (): string => clock().toISOString()

  const listCandidates = async (query: MemoryReviewQuery = {}): Promise<MemoryEntry[]> => {
    const entries = store.list(toStoreQuery(query))
    return entries.map((entry) => validateMemoryEntry(entry))
  }

  const proposeDiff = async (memoryId: string, targetPath?: string): Promise<CanonicalDiffProposal> => {
    const id = typeof memoryId === 'string' ? memoryId.trim() : ''
    if (id.length === 0) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'memoryId must be a non-empty string', {
        field: 'memoryId',
      })
    }
    const raw = store.get(id)
    if (raw === null) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND, `Memory entry not found: ${id}`, { memoryId: id })
    }
    const memory = validateMemoryEntry(raw)
    const resolvedTarget = targetPath !== undefined ? targetPath : defaultMemoryTargetPath(memory)
    const existingContent = readTargetContent(targetRoot, resolvedTarget, options.readExisting)
    return proposeCanonicalDiff({
      targetPath: resolvedTarget,
      existingContent,
      memory,
      now: nowIso(),
    })
  }

  const decide = async (
    action: 'approved' | 'rejected',
    memoryId: string,
    input: MemoryDiffDecisionInput,
  ): Promise<MemoryDiffDecisionResult> => {
    if (input === null || typeof input !== 'object') {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'decision input must be an object')
    }
    const proposal = await proposeDiff(memoryId, input.targetPath)
    const decisionInput = {
      proposal,
      reviewer: input.reviewer,
      reason: input.reason,
      store,
      now: nowIso(),
    }
    const decision =
      action === 'approved' ? approveCanonicalDiff(decisionInput) : rejectCanonicalDiff(decisionInput)
    const expectedAction = action === 'approved' ? 'diff_approved' : 'diff_rejected'
    const audit =
      [...store.listAudit(decision.memory_id)]
        .reverse()
        .find(
          (event) =>
            event.action === expectedAction && event.details?.['proposal_id'] === proposal.proposal_id,
        ) ?? null
    return { proposal, diff: proposal.unified_diff, decision, audit, applied: false, written: false }
  }

  const promoteCandidates = async (
    candidates: ReadonlyArray<MemoryCandidate>,
    context: MemoryPromotionContext = {},
  ): Promise<LowRiskPromotionResult> => {
    const merged: LowRiskPromotionContext = {
      ...context,
      now: context.now ?? nowIso(),
    }
    return promoteLowRisk(store, candidates, merged)
  }

  return {
    listCandidates,
    listReviewCandidates: listCandidates,
    proposeDiff,
    approveDiff: (memoryId, input) => decide('approved', memoryId, input),
    rejectDiff: (memoryId, input) => decide('rejected', memoryId, input),
    promoteLowRisk: promoteCandidates,
  }
}
