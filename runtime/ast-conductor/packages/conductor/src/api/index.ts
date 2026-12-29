import {
  AST_ERROR_CODES,
  AstError,
  validateMemoryEntry,
  validateRuntimeManifest,
  type MemoryEntry,
  type RuntimeManifest,
} from '@ast/contracts'
import type { ExecutorAdapter } from '@ast/executors'
import {
  MEMORY_ERROR_CODES,
  MemoryError,
  type CanonicalDiffProposal,
  type LowRiskPromotionResult,
  type MemoryCandidate,
} from '@ast/memory'
import type { PolicyGuard } from '../policy/guard.js'
import type { ConductorReceipt } from '../run/receipt.js'
import {
  RUN_STORE_ERROR_CODES,
  RunStore,
  RunStoreError,
  type RunSummary as StoreRunSummary,
} from '../run/store.js'
import { createRunId } from '../run/errors.js'
import type {
  ConductorMemoryAdapter,
  MemoryDiffDecisionInput,
  MemoryDiffDecisionResult,
  MemoryPromotionContext,
  MemoryReviewOptions,
  MemoryReviewQuery,
  MemoryReviewResult,
} from './memory.js'
import {
  ConductorEventBus,
  conductorEventFromRunEvent,
  type ChatTurnEvent,
  type ConductorEvent,
} from './events.js'
import { ChatController, type ConductorChatOptions } from '../chat/chat-controller.js'
import { DecisionRunner } from './decision-runner.js'
import type {
  ChatTurnHandle,
  ChatTurnInput,
  DecisionRunResult,
  ExecuteDecisionInput,
} from '../chat/types.js'
import type { ChatUsageSnapshot } from '../chat/session-pool.js'

export type {
  ConductorMemoryAdapter,
  MemoryDiffDecisionInput,
  MemoryDiffDecisionResult,
  MemoryPromotionContext,
  MemoryRecallQuery,
  MemoryRecallResult,
  MemoryReviewOptions,
  MemoryReviewQuery,
  MemoryReviewResult,
  MemoryReviewService,
  MemoryReviewServiceOptions,
  MemoryStatusFilter,
} from './memory.js'
export {
  createMemoryReviewService,
  defaultMemoryTargetPath,
} from './memory.js'
export type { RunPlan } from '../assembler/assembler.js'
export type { RunSummary as SchedulerRunSummary } from '../scheduler/scheduler.js'
export type {
  ChatAgentSessions,
  ChatTurnDelegation,
  ChatTurnHandle,
  ChatTurnInput,
  ChatTurnResult,
  DecisionRunResult,
  DecisionTaskOutcome,
  ExecuteDecisionInput,
} from '../chat/types.js'
export type { ConductorChatOptions } from '../chat/chat-controller.js'
export type { ConductorReceipt, ReceiptLineage } from '../run/receipt.js'
export { ConductorRunError } from '../run/errors.js'
export type { ConductorRunErrorOptions } from '../run/errors.js'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

// ---------------------------------------------------------------------------
// Dependency types
// ---------------------------------------------------------------------------

export interface ConductorDeps {
  manifest: RuntimeManifest
  executor: ExecutorAdapter
  runStore?: RunStore | undefined
  runRoot?: string | undefined
  policyGuard?: PolicyGuard | undefined
  /** Memory review seam: legacy list-only adapters or full review services. */
  memory?: ConductorMemoryAdapter | undefined
  workspace?: string | undefined
  model?: string | undefined
  policyHash?: string | undefined
  clock?: (() => Date) | undefined
  /** Chat control-plane options (SessionPool dsh runtime, DelegateServer, idle TTL). */
  chat?: ConductorChatOptions | undefined
}

export interface Conductor {
  /** Execute an explicit team decision without routing (used by ast_delegate). */
  executeDecision(input: ExecuteDecisionInput): Promise<DecisionRunResult>
  /** Persistent multi-turn chat with the CEO (default) or a chosen role. */
  chatTurn(input: ChatTurnInput): ChatTurnHandle
  /** Replay buffered/persisted events for a chat turn (includes chat control events). */
  turnEvents(runId: string): AsyncIterable<ChatTurnEvent>
  /** Current per-role dsh sessionIds for a chat (persist as ChatSession.agentSessions). */
  getAgentSessions(chatId: string): Record<string, string>
  /** Seed persisted agentSessions before the next chatTurn (e.g. --resume). */
  restoreAgentSessions(chatId: string, agentSessions: Readonly<Record<string, string>>): void
  /** Close a chat's delegate server and live dsh processes; persisted sessions stay resumable. */
  closeChat(chatId: string): Promise<void>
  /** In-memory per-role token usage for a chat. */
  getChatUsage(chatId: string): ChatUsageSnapshot
  /** Change a chat's dsh permission preset (applies to live and future role sessions). */
  setPermissionMode(chatId: string, preset: string): Promise<void>
  /** Switch a chat's working directory mid-conversation (returns the resolved absolute path). */
  setWorkspace(chatId: string, workspace: string): Promise<string>
  /** Drop a chat's live processes and session bindings so the next turn starts fresh (rewind). */
  resetChat(chatId: string): Promise<void>
  /** Close every chat's delegate server and live dsh processes. */
  shutdown(): Promise<void>
  events(runId: string): AsyncIterable<ConductorEvent>
  listSessions(): Promise<StoreRunSummary[]>
  getReceipt(runId: string): Promise<ConductorReceipt | null>
  memoryReview(options?: MemoryReviewOptions): Promise<MemoryReviewResult>
  listCandidates(query?: MemoryReviewQuery): Promise<MemoryEntry[]>
  proposeDiff(memoryId: string, targetPath?: string): Promise<CanonicalDiffProposal>
  approveDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult>
  rejectDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult>
  promoteLowRisk(
    candidates: ReadonlyArray<MemoryCandidate>,
    context?: MemoryPromotionContext,
  ): Promise<LowRiskPromotionResult>
}

// ---------------------------------------------------------------------------
// Dependency resolution
// ---------------------------------------------------------------------------

function resolveRunStore(deps: ConductorDeps): RunStore {
  if (deps.runStore !== undefined) return deps.runStore
  if (deps.runRoot !== undefined) {
    return new RunStore(deps.runRoot, deps.clock !== undefined ? { clock: deps.clock } : {})
  }
  throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'createConductor requires a runStore or runRoot')
}

function toMemoryQuery(options: MemoryReviewOptions): MemoryReviewQuery {
  const query: MemoryReviewQuery = {}
  if (options.status !== undefined) query.status = options.status
  if (options.scope !== undefined) query.scope = options.scope
  if (options.role !== undefined) query.role = options.role
  if (options.project !== undefined) query.project = options.project
  if (options.risk !== undefined) query.risk = options.risk
  if (options.tags !== undefined) query.tags = options.tags
  if (options.limit !== undefined) query.limit = options.limit
  if (options.includeExpired !== undefined) query.includeExpired = options.includeExpired
  if (options.includeRevoked !== undefined) query.includeRevoked = options.includeRevoked
  return query
}

function resolvePolicyHash(manifest: RuntimeManifest, provided: string | undefined): string {
  if (provided === undefined) return manifest.sources.policy_hash
  if (!SHA256_HEX_RE.test(provided)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'policyHash must be a lowercase 64-char sha256 hex digest')
  }
  if (provided !== manifest.sources.policy_hash) {
    throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'policyHash does not match the runtime manifest', {
      expected: manifest.sources.policy_hash,
      actual: provided,
    })
  }
  return provided
}

// ---------------------------------------------------------------------------
// Conductor implementation
// ---------------------------------------------------------------------------

interface ConductorImplConfig {
  readonly manifest: RuntimeManifest
  readonly executor: ExecutorAdapter
  readonly store: RunStore
  readonly policyGuard: PolicyGuard | undefined
  readonly memory: ConductorMemoryAdapter | undefined
  readonly workspace: string | undefined
  readonly model: string | undefined
  readonly policyHash: string
  readonly chat: ConductorChatOptions | undefined
}

class ConductorImpl implements Conductor {
  private readonly manifest: RuntimeManifest
  private readonly store: RunStore
  private readonly bus = new ConductorEventBus()
  private readonly memory: ConductorMemoryAdapter | undefined
  private readonly workspace: string | undefined
  private readonly chatOptions: ConductorChatOptions | undefined
  private readonly runner: DecisionRunner
  private readonly activeRuns = new Set<string>()
  private chatController: ChatController | undefined

  constructor(config: ConductorImplConfig) {
    this.manifest = config.manifest
    this.store = config.store
    this.memory = config.memory
    this.workspace = config.workspace
    this.chatOptions = config.chat
    this.runner = new DecisionRunner({
      manifest: config.manifest,
      executor: config.executor,
      store: config.store,
      bus: this.bus,
      policyGuard: config.policyGuard,
      model: config.model,
      workspace: config.workspace,
      policyHash: config.policyHash,
    })
  }

  async executeDecision(input: ExecuteDecisionInput): Promise<DecisionRunResult> {
    const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
    if (goal === '') {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Decision goal must not be empty', { field: 'goal' })
    }
    const runId = input.runId ?? createRunId()
    this.activeRuns.add(runId)
    try {
      const { result } = await this.runner.run(runId, {
        goal,
        decision: input.decision,
        ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
        ...(input.kitId !== undefined ? { kitId: input.kitId } : {}),
        ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.executor !== undefined ? { executor: input.executor } : {}),
        ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
      })
      return result
    } finally {
      this.activeRuns.delete(runId)
    }
  }

  chatTurn(input: ChatTurnInput): ChatTurnHandle {
    return this.getChatController().chatTurn(input)
  }

  turnEvents(runId: string): AsyncIterable<ChatTurnEvent> {
    return this.openTurnEvents(runId)
  }

  getAgentSessions(chatId: string): Record<string, string> {
    return this.getChatController().getAgentSessions(chatId)
  }

  restoreAgentSessions(chatId: string, agentSessions: Readonly<Record<string, string>>): void {
    this.getChatController().restoreAgentSessions(chatId, agentSessions)
  }

  async closeChat(chatId: string): Promise<void> {
    if (this.chatController === undefined) return
    await this.chatController.closeChat(chatId)
  }

  getChatUsage(chatId: string): ChatUsageSnapshot {
    if (this.chatController === undefined) {
      return {
        roles: {},
        totals: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          requests: 0,
          contextTokens: 0,
        },
      }
    }
    return this.chatController.getChatUsage(chatId)
  }

  async setPermissionMode(chatId: string, preset: string): Promise<void> {
    if (this.chatController === undefined) return
    await this.chatController.setPermissionMode(chatId, preset)
  }

  async setWorkspace(chatId: string, workspace: string): Promise<string> {
    if (this.chatController === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'chat controller is not configured')
    }
    return await this.chatController.setWorkspace(chatId, workspace)
  }

  async resetChat(chatId: string): Promise<void> {
    if (this.chatController === undefined) return
    await this.chatController.resetChat(chatId)
  }

  async shutdown(): Promise<void> {
    if (this.chatController === undefined) return
    await this.chatController.shutdown()
  }

  events(runId: string): AsyncIterable<ConductorEvent> {
    return this.openEvents(runId)
  }

  async listSessions(): Promise<StoreRunSummary[]> {
    return this.store.list()
  }

  async getReceipt(runId: string): Promise<ConductorReceipt | null> {
    try {
      return this.store.load(runId).receipt
    } catch (error) {
      if (error instanceof RunStoreError && error.code === RUN_STORE_ERROR_CODES.AST_RUN_NOT_FOUND) return null
      throw error
    }
  }

  async memoryReview(options: MemoryReviewOptions = {}): Promise<MemoryReviewResult> {
    if (this.memory === undefined) return { implemented: false, candidates: [] }
    const candidates = await this.listCandidates(toMemoryQuery(options))
    if (this.memory.proposeDiff === undefined) return { implemented: true, candidates }
    const diffs: CanonicalDiffProposal[] = []
    if (options.includeDiffs !== false) {
      for (const candidate of candidates) {
        diffs.push(await this.memory.proposeDiff(candidate.memory_id, options.targetPath))
      }
    }
    return { implemented: true, candidates, diffs }
  }

  async listCandidates(query: MemoryReviewQuery = {}): Promise<MemoryEntry[]> {
    const adapter = this.requireMemoryAdapter('listCandidates')
    const raw =
      adapter.listCandidates !== undefined
        ? await adapter.listCandidates(query)
        : await adapter.listReviewCandidates(query)
    return raw.map((entry) => validateMemoryEntry(entry))
  }

  async proposeDiff(memoryId: string, targetPath?: string): Promise<CanonicalDiffProposal> {
    const adapter = this.requireMemoryAdapter('proposeDiff')
    if (adapter.proposeDiff === undefined) throw this.unsupportedMemoryMethod('proposeDiff')
    return adapter.proposeDiff(memoryId, targetPath)
  }

  async approveDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult> {
    const adapter = this.requireMemoryAdapter('approveDiff')
    if (adapter.approveDiff === undefined) throw this.unsupportedMemoryMethod('approveDiff')
    return adapter.approveDiff(memoryId, input)
  }

  async rejectDiff(memoryId: string, input: MemoryDiffDecisionInput): Promise<MemoryDiffDecisionResult> {
    const adapter = this.requireMemoryAdapter('rejectDiff')
    if (adapter.rejectDiff === undefined) throw this.unsupportedMemoryMethod('rejectDiff')
    return adapter.rejectDiff(memoryId, input)
  }

  async promoteLowRisk(
    candidates: ReadonlyArray<MemoryCandidate>,
    context: MemoryPromotionContext = {},
  ): Promise<LowRiskPromotionResult> {
    const adapter = this.requireMemoryAdapter('promoteLowRisk')
    if (adapter.promoteLowRisk === undefined) throw this.unsupportedMemoryMethod('promoteLowRisk')
    return adapter.promoteLowRisk(candidates, context)
  }

  private requireMemoryAdapter(method: string): ConductorMemoryAdapter {
    if (this.memory === undefined) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE, 'Memory backend is not configured', {
        method,
      })
    }
    return this.memory
  }

  private unsupportedMemoryMethod(method: string): MemoryError {
    return new MemoryError(
      MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
      `Memory adapter does not support ${method}`,
      { method },
    )
  }

  private getChatController(): ChatController {
    if (this.chatController === undefined) {
      const chatOptions = this.chatOptions
      this.chatController = new ChatController({
        manifest: this.manifest,
        store: this.store,
        bus: this.bus,
        executeDecision: (input) => this.executeDecision(input),
        ...(this.workspace !== undefined ? { workspace: this.workspace } : {}),
        ...(chatOptions !== undefined ? { options: chatOptions } : {}),
        ...(this.memory !== undefined ? { memory: this.memory } : {}),
      })
    }
    return this.chatController
  }

  private openEvents(runId: string): AsyncIterable<ConductorEvent> {
    let initial: ChatTurnEvent[] = []
    try {
      const loaded = this.store.load(runId)
      initial = loaded.events.map((event) => conductorEventFromRunEvent(runId, event))
    } catch (error) {
      const active = this.activeRuns.has(runId)
      if (
        active &&
        error instanceof RunStoreError &&
        error.code === RUN_STORE_ERROR_CODES.AST_RUN_NOT_FOUND
      ) {
        initial = []
      } else {
        throw error
      }
    }
    return this.bus.stream(runId, {
      ...(initial.length > 0 ? { initial: initial as ReadonlyArray<ConductorEvent> } : {}),
    })
  }

  private openTurnEvents(runId: string): AsyncIterable<ChatTurnEvent> {
    let initial: ChatTurnEvent[] = []
    try {
      const loaded = this.store.load(runId)
      initial = loaded.events.map((event) => conductorEventFromRunEvent(runId, event))
    } catch (error) {
      const active = this.chatController?.isActiveRun(runId) === true
      if (
        active &&
        error instanceof RunStoreError &&
        error.code === RUN_STORE_ERROR_CODES.AST_RUN_NOT_FOUND
      ) {
        initial = []
      } else {
        throw error
      }
    }
    return this.bus.streamTurn(runId, { ...(initial.length > 0 ? { initial } : {}) })
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createConductor(deps: ConductorDeps): Conductor {
  if (deps === null || typeof deps !== 'object') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'createConductor requires a dependency object')
  }
  if (deps.executor === undefined || deps.executor === null) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'createConductor requires an executor adapter')
  }
  const manifest = validateRuntimeManifest(deps.manifest)
  const policyHash = resolvePolicyHash(manifest, deps.policyHash)
  const store = resolveRunStore(deps)
  return new ConductorImpl({
    manifest,
    executor: deps.executor,
    store,
    policyGuard: deps.policyGuard,
    memory: deps.memory,
    workspace: deps.workspace,
    model: deps.model,
    policyHash,
    chat: deps.chat,
  })
}
