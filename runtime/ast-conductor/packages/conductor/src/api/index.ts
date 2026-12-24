import { randomUUID } from 'node:crypto'
import {
  AST_ERROR_CODES,
  AstError,
  isSafeRelativePath,
  validateMemoryEntry,
  validateRoutingDecision,
  validateRuntimeManifest,
  type AstErrorCode,
  type MemoryEntry,
  type Receipt,
  type ReceiptArtifact,
  type ReceiptEvidence,
  type ReceiptSkillRef,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import type {
  ExecutorAdapter,
  ExecutorEvent,
  ExecutorPromptOptions,
  ExecutorPromptResult,
  ExecutorSession,
  ExecutorSessionInput,
} from '@ast/executors'
import {
  MEMORY_ERROR_CODES,
  MemoryError,
  type CanonicalDiffProposal,
  type LowRiskPromotionResult,
  type MemoryCandidate,
} from '@ast/memory'
import { assembleTeam, type PlannedTask, type RunPlan } from '../assembler/assembler.js'
import type { ChatClient } from '../llm/client.js'
import type { PolicyGuard } from '../policy/guard.js'
import { routeTask } from '../router/router.js'
import { buildReceipt } from '../run/receipt.js'
import { deriveReceiptVerification, mergeReceiptEvidence } from './receipt-verification.js'
import { withPrimarySynthesisTask } from './synthesis.js'
import {
  RUN_STORE_ERROR_CODES,
  RunStore,
  RunStoreError,
  type RunStoreEventInput,
  type RunSummary as StoreRunSummary,
} from '../run/store.js'
import type { RunState } from '../run/state.js'
import {
  SCHEDULER_ERROR_CODES,
  Scheduler,
  type RunSummary as SchedulerRunSummary,
} from '../scheduler/scheduler.js'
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
  toStoredEventData,
  type ConductorEvent,
  type ConductorEventBase,
} from './events.js'

export type {
  ConductorMemoryAdapter,
  MemoryDiffDecisionInput,
  MemoryDiffDecisionResult,
  MemoryPromotionContext,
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const AST_ERROR_CODE_RE = /^AST_[A-Z0-9_]+$/
const AST_ERROR_CODE_VALUES: ReadonlySet<string> = new Set(Object.values(AST_ERROR_CODES))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createRunId(): string {
  return `run-${randomUUID()}`
}

// ---------------------------------------------------------------------------
// Dependency types
// ---------------------------------------------------------------------------

export interface ConductorRouteInput {
  goal: string
  manifest: RuntimeManifest
  model?: string | undefined
  policyHash?: string | undefined
  confidenceThreshold?: number | undefined
  signal?: AbortSignal | undefined
}

export interface ConductorRouter {
  route(input: ConductorRouteInput): Promise<RoutingDecision>
}

export type ConductorRouterFn = (input: ConductorRouteInput) => Promise<RoutingDecision>
export type RouterInjection = ConductorRouter | ConductorRouterFn

export interface ConductorDeps {
  manifest: RuntimeManifest
  llm?: ChatClient | undefined
  router?: RouterInjection | undefined
  executor: ExecutorAdapter
  runStore?: RunStore | undefined
  runRoot?: string | undefined
  policyGuard?: PolicyGuard | undefined
  /** Memory review seam: legacy list-only adapters or full review services. */
  memory?: ConductorMemoryAdapter | undefined
  workspace?: string | undefined
  model?: string | undefined
  policyHash?: string | undefined
  confidenceThreshold?: number | undefined
  clock?: (() => Date) | undefined
}

export interface RoutePreviewOptions {
  signal?: AbortSignal | undefined
  confidenceThreshold?: number | undefined
  policyHash?: string | undefined
}

export interface RunInput {
  goal: string
  kitId?: string | undefined
  workspace?: string | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  /**
   * Opt-in post-review synthesis node: append a primary-role task that depends
   * on every producer and the Governor review (canary flow). Requires the plan
   * to include a Governor review task.
   */
  synthesis?: boolean | undefined
}

export interface ChatInput {
  message: string
  kitId?: string | undefined
  workspace?: string | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}

export interface RunResult {
  runId: string
  routing: RoutingDecision
  plan: RunPlan
  summary: SchedulerRunSummary
  receipt: Receipt
}

export interface SubmitHandle {
  runId: string
  events: AsyncIterable<ConductorEvent>
  result: Promise<RunResult>
  cancel(reason?: string): void
}

export interface Conductor {
  routePreview(goal: string, opts?: RoutePreviewOptions): Promise<RoutingDecision>
  run(input: RunInput): Promise<RunResult>
  submit(input: RunInput): SubmitHandle
  startChat(input: ChatInput): SubmitHandle
  events(runId: string): AsyncIterable<ConductorEvent>
  listSessions(): Promise<StoreRunSummary[]>
  getReceipt(runId: string): Promise<Receipt | null>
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
// Errors
// ---------------------------------------------------------------------------

export interface ConductorRunErrorOptions {
  code: string
  message: string
  details?: Record<string, unknown> | undefined
  runId: string
  receipt: Receipt | null
  cause?: unknown
}

/**
 * Failure of a run that already produced a persisted receipt/event trail.
 * Shape mirrors AstError (code/message/details) while carrying runId + receipt.
 */
export class ConductorRunError extends Error {
  readonly code: string
  readonly details: Record<string, unknown> | undefined
  readonly runId: string
  readonly receipt: Receipt | null

  constructor(options: ConductorRunErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ConductorRunError'
    this.code = options.code
    this.details = options.details
    this.runId = options.runId
    this.receipt = options.receipt
  }

  toJSON(): {
    code: string
    message: string
    runId: string
    receipt: Receipt | null
    details?: Record<string, unknown>
  } {
    return {
      code: this.code,
      message: this.message,
      runId: this.runId,
      receipt: this.receipt,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

interface NormalizedRunFailure {
  readonly code: string
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>> | undefined
}

interface FailureContext {
  readonly plan?: RunPlan | undefined
  readonly summary?: SchedulerRunSummary | undefined
  readonly originalError?: unknown
}

function toAstErrorCode(code: string | undefined): AstErrorCode | undefined {
  if (code !== undefined && AST_ERROR_CODE_VALUES.has(code)) return code as AstErrorCode
  return undefined
}

function toReceiptErrorCode(raw: string | undefined, fallback: string): string {
  if (raw !== undefined && AST_ERROR_CODE_RE.test(raw)) return raw
  if (AST_ERROR_CODE_RE.test(fallback)) return fallback
  return AST_ERROR_CODES.AST_SCHEMA_INVALID
}

function normalizeFailure(error: unknown): NormalizedRunFailure {
  if (isRecord(error)) {
    const rawCode = typeof error['code'] === 'string' ? error['code'] : ''
    const code = AST_ERROR_CODE_RE.test(rawCode) ? rawCode : AST_ERROR_CODES.AST_SCHEMA_INVALID
    const rawMessage = typeof error['message'] === 'string' ? error['message'].trim() : ''
    const message = rawMessage.length > 0 ? rawMessage : 'Run failed'
    const details = isRecord(error['details']) ? { ...error['details'] } : undefined
    return { code, message, ...(details !== undefined ? { details } : {}) }
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return { code: AST_ERROR_CODES.AST_SCHEMA_INVALID, message: error.trim() }
  }
  return { code: AST_ERROR_CODES.AST_SCHEMA_INVALID, message: 'Run failed' }
}

function failureFromSummary(summary: SchedulerRunSummary): NormalizedRunFailure {
  const taskErrors = summary.tasks
    .filter((task) => task.status !== 'succeeded' && task.error !== null)
    .map((task) => ({ taskId: task.taskId, role: task.role, status: task.status, error: task.error }))
  const primaryTask =
    summary.status === 'cancelled'
      ? (summary.tasks.find((task) => task.status === 'cancelled' && task.error !== null) ??
        summary.tasks.find((task) => task.status !== 'succeeded' && task.error !== null))
      : (summary.tasks.find((task) => (task.status === 'failed' || task.status === 'timed_out') && task.error !== null) ??
        summary.tasks.find((task) => task.status !== 'succeeded' && task.error !== null))
  const firstError = primaryTask?.error ?? null
  if (summary.status === 'cancelled') {
    return {
      code: toReceiptErrorCode(firstError?.code, SCHEDULER_ERROR_CODES.CANCELLED),
      message: firstError?.message ?? 'Run cancelled',
      details: { summaryStatus: summary.status, taskErrors },
    }
  }
  return {
    code: toReceiptErrorCode(firstError?.code, SCHEDULER_ERROR_CODES.FAILED),
    message: firstError?.message ?? 'One or more tasks failed',
    details: { summaryStatus: summary.status, taskErrors },
  }
}

function createFailureError(
  failure: NormalizedRunFailure,
  original: unknown,
  runId: string,
  receipt: Receipt | undefined,
): Error {
  const details: Record<string, unknown> = {
    ...(failure.details ?? {}),
    runId,
    ...(receipt !== undefined ? { receipt } : {}),
  }
  if (original instanceof AstError) {
    return new AstError(original.code, original.message, { ...(original.details ?? {}), ...details })
  }
  return new ConductorRunError({
    code: failure.code,
    message: failure.message,
    details,
    runId,
    receipt: receipt ?? null,
    ...(original !== undefined ? { cause: original } : {}),
  })
}

// ---------------------------------------------------------------------------
// Signal linking (external AbortSignal + submit.cancel)
// ---------------------------------------------------------------------------

interface LinkedSignal {
  readonly signal: AbortSignal
  cancel(reason?: string): void
  dispose(): void
}

function createLinkedSignal(external: AbortSignal | undefined): LinkedSignal {
  const controller = new AbortController()
  const forward = (): void => {
    controller.abort(external?.reason ?? new Error('Run cancelled'))
  }
  let listenerAttached = false
  if (external !== undefined) {
    if (external.aborted) controller.abort(external.reason ?? new Error('Run cancelled'))
    else {
      external.addEventListener('abort', forward, { once: true })
      listenerAttached = true
    }
  }
  return {
    signal: controller.signal,
    cancel(reason?: string): void {
      if (!controller.signal.aborted) controller.abort(new Error(reason ?? 'Run cancelled'))
    },
    dispose(): void {
      if (listenerAttached && external !== undefined) external.removeEventListener('abort', forward)
    },
  }
}

// ---------------------------------------------------------------------------
// Event recorder: append to RunStore first (seq/at authority), then publish
// ---------------------------------------------------------------------------

class RunRecorder {
  private state: RunState = 'created'

  constructor(
    private readonly runId: string,
    private readonly store: RunStore,
    private readonly bus: ConductorEventBus,
  ) {}

  get currentState(): RunState {
    return this.state
  }

  emit(make: (base: ConductorEventBase) => ConductorEvent, targetState?: RunState): ConductorEvent {
    const nextState = targetState ?? this.state
    const provisional = make({
      runId: this.runId,
      seq: 0,
      at: new Date(0).toISOString(),
      state: nextState,
    })
    const input: RunStoreEventInput = {
      type: provisional.type,
      state: nextState,
      ...(provisional.message !== undefined ? { message: provisional.message } : {}),
      data: toStoredEventData(provisional),
    }
    const stored = this.store.appendEvent(this.runId, input)
    this.state = stored.state
    const event = {
      ...provisional,
      seq: stored.seq,
      at: stored.at,
      state: stored.state,
    } as ConductorEvent
    this.bus.publish(event)
    return event
  }
}

// ---------------------------------------------------------------------------
// Executor wrapper: forwards live executor events as Conductor events while
// preserving the ExecutorAdapter contract consumed by Scheduler.
// ---------------------------------------------------------------------------

class EventForwardingExecutor implements ExecutorAdapter {
  readonly id: string
  readonly capabilities: ExecutorAdapter['capabilities']
  private readonly waves = new Map<string, number>()

  constructor(
    private readonly inner: ExecutorAdapter,
    plan: RunPlan,
    private readonly recorder: RunRecorder,
  ) {
    this.id = inner.id
    this.capabilities = inner.capabilities
    for (const planned of plan.tasks) this.waves.set(planned.task.task_id, planned.task.wave)
  }

  async createSession(input: ExecutorSessionInput): Promise<ExecutorSession> {
    const session = await this.inner.createSession(input)
    if (input.signal?.aborted !== true) {
      const wave = this.waves.get(input.task.task_id) ?? input.task.wave
      this.recorder.emit(
        (base) => ({
          ...base,
          type: 'task.status',
          taskId: input.task.task_id,
          role: input.role,
          status: 'running',
          wave,
          sessionId: session.id,
        }),
        'running',
      )
    }
    return session
  }

  prompt(session: ExecutorSession, text: string, options?: ExecutorPromptOptions): Promise<ExecutorPromptResult> {
    return this.inner.prompt(session, text, options)
  }

  cancel(session: ExecutorSession, reason?: string): Promise<void> {
    return this.inner.cancel(session, reason)
  }

  events(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    return this.forwardEvents(session)
  }

  close(session: ExecutorSession): Promise<void> {
    return this.inner.close(session)
  }

  private async *forwardEvents(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    for await (const event of this.inner.events(session)) {
      this.recordExecutorEvent(session, event)
      yield event
    }
  }

  private recordExecutorEvent(session: ExecutorSession, event: ExecutorEvent): void {
    const taskId = session.taskId
    const role = session.role
    switch (event.type) {
      case 'text':
        this.recorder.emit((base) => ({ ...base, type: 'text', taskId, role, text: event.text }))
        return
      case 'tool':
        this.recorder.emit((base) => ({
          ...base,
          type: 'tool',
          taskId,
          role,
          name: event.name,
          phase: event.phase,
          ...(event.input !== undefined ? { input: event.input } : {}),
          ...(event.output !== undefined ? { output: event.output } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        }))
        return
      case 'delegation':
        this.recorder.emit((base) => ({
          ...base,
          type: 'delegation',
          taskId,
          role,
          toRole: event.toRole,
          // Executor events carry the source taskId in the envelope; only treat a
          // distinct taskId as the delegation target id.
          ...(event.taskId !== undefined && event.taskId !== taskId ? { targetTaskId: event.taskId } : {}),
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
        }))
        return
      case 'artifact':
        this.recorder.emit((base) => ({
          ...base,
          type: 'artifact',
          taskId,
          role,
          name: event.name,
          ...(event.path !== undefined ? { path: event.path } : {}),
          ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
          ...(event.description !== undefined ? { description: event.description } : {}),
        }))
        return
      case 'error':
        this.recorder.emit((base) => ({
          ...base,
          type: 'error',
          code: event.code,
          message: event.message,
          taskId,
          role,
          ...(event.details !== undefined ? { details: event.details } : {}),
        }))
        return
      case 'status':
        // Final task statuses are emitted deterministically from the run summary.
        return
      default: {
        const exhaustive: never = event
        void exhaustive
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Receipt assembly helpers
// ---------------------------------------------------------------------------

interface ReceiptContextArrays {
  skill_refs: ReceiptSkillRef[]
  agents_invoked: string[]
  skills_invoked: ReceiptSkillRef[]
  artifacts: ReceiptArtifact[]
  evidence: ReceiptEvidence[]
}

function buildReceiptContext(plan?: RunPlan, summary?: SchedulerRunSummary): ReceiptContextArrays {
  const planByTaskId = new Map<string, PlannedTask>()
  if (plan !== undefined) {
    for (const planned of plan.tasks) planByTaskId.set(planned.task.task_id, planned)
  }
  const invokedTasks =
    summary === undefined
      ? []
      : summary.tasks.filter(
          (task) => task.sessionId !== null || task.status === 'failed' || task.status === 'timed_out',
        )

  const agents: string[] = []
  const seenAgents = new Set<string>()
  const skills: ReceiptSkillRef[] = []
  const seenSkills = new Set<string>()
  for (const task of invokedTasks) {
    if (!seenAgents.has(task.role)) {
      seenAgents.add(task.role)
      agents.push(task.role)
    }
    const planned = planByTaskId.get(task.taskId)
    for (const ref of planned?.skill_binding.skillRefs ?? []) {
      const key = `${ref.skill_id}\u0000${ref.sha256}`
      if (seenSkills.has(key)) continue
      seenSkills.add(key)
      skills.push({ skill_id: ref.skill_id, sha256: ref.sha256 })
    }
  }

  const artifacts: ReceiptArtifact[] = []
  const seenArtifacts = new Set<string>()
  if (summary !== undefined) {
    for (const task of summary.tasks) {
      for (const artifact of task.artifacts) {
        const name = artifact.name.trim()
        if (name.length === 0) continue
        // Receipt contract requires safe relative paths and 64-hex hashes; drop
        // invalid optional metadata instead of emitting an unvalidatable receipt.
        const path = artifact.path !== undefined && isSafeRelativePath(artifact.path) ? artifact.path : undefined
        const sha256 = artifact.sha256 !== undefined && SHA256_HEX_RE.test(artifact.sha256) ? artifact.sha256 : undefined
        const description =
          artifact.description !== undefined && artifact.description.trim().length > 0
            ? artifact.description
            : undefined
        const key = `${name}\u0000${path ?? ''}\u0000${sha256 ?? ''}`
        if (seenArtifacts.has(key)) continue
        seenArtifacts.add(key)
        artifacts.push({
          name,
          ...(path !== undefined ? { path } : {}),
          ...(sha256 !== undefined ? { sha256 } : {}),
          ...(description !== undefined ? { description } : {}),
        })
      }
    }
  }

  const evidence: ReceiptEvidence[] =
    summary === undefined
      ? []
      : summary.tasks.map((task) => ({
          kind: 'observation' as const,
          description: `Task ${task.taskId} (${task.role}) ended with status ${task.status}`,
          ref: task.taskId,
        }))

  return {
    skill_refs: skills,
    agents_invoked: agents,
    skills_invoked: skills,
    artifacts,
    evidence,
  }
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

function resolveRouter(deps: ConductorDeps): (input: ConductorRouteInput) => Promise<RoutingDecision> {
  if (deps.router !== undefined) {
    const injected = deps.router
    return typeof injected === 'function' ? injected : (input) => injected.route(input)
  }
  const llm = deps.llm
  if (llm === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'createConductor requires an llm client or a router')
  }
  return (input) =>
    routeTask({
      goal: input.goal,
      manifest: input.manifest,
      client: llm,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.policyHash !== undefined ? { policyHash: input.policyHash } : {}),
      ...(input.confidenceThreshold !== undefined ? { confidenceThreshold: input.confidenceThreshold } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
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
  readonly router: (input: ConductorRouteInput) => Promise<RoutingDecision>
  readonly executor: ExecutorAdapter
  readonly store: RunStore
  readonly policyGuard: PolicyGuard | undefined
  readonly memory: ConductorMemoryAdapter | undefined
  readonly workspace: string | undefined
  readonly model: string | undefined
  readonly policyHash: string
  readonly confidenceThreshold: number | undefined
}

class ConductorImpl implements Conductor {
  private readonly manifest: RuntimeManifest
  private readonly router: (input: ConductorRouteInput) => Promise<RoutingDecision>
  private readonly executor: ExecutorAdapter
  private readonly store: RunStore
  private readonly bus = new ConductorEventBus()
  private readonly policyGuard: PolicyGuard | undefined
  private readonly memory: ConductorMemoryAdapter | undefined
  private readonly workspace: string | undefined
  private readonly model: string | undefined
  private readonly policyHash: string
  private readonly confidenceThreshold: number | undefined
  private readonly activeRuns = new Set<string>()

  constructor(config: ConductorImplConfig) {
    this.manifest = config.manifest
    this.router = config.router
    this.executor = config.executor
    this.store = config.store
    this.policyGuard = config.policyGuard
    this.memory = config.memory
    this.workspace = config.workspace
    this.model = config.model
    this.policyHash = config.policyHash
    this.confidenceThreshold = config.confidenceThreshold
  }

  async routePreview(goal: string, opts: RoutePreviewOptions = {}): Promise<RoutingDecision> {
    return this.performRoute(goal, opts)
  }

  async run(input: RunInput): Promise<RunResult> {
    const runId = createRunId()
    this.activeRuns.add(runId)
    try {
      return await this.executeRun(runId, input)
    } finally {
      this.activeRuns.delete(runId)
    }
  }

  submit(input: RunInput): SubmitHandle {
    const linked = createLinkedSignal(input.signal)
    const runId = createRunId()
    this.activeRuns.add(runId)
    const events = this.openEvents(runId)
    const effectiveInput: RunInput = { ...input, signal: linked.signal }
    const result = this.executeRun(runId, effectiveInput).finally(() => {
      this.activeRuns.delete(runId)
      linked.dispose()
    })
    // The events stream is the primary interface for submit; do not surface an
    // unhandled rejection when a caller only consumes events.
    void result.catch(() => {})
    return {
      runId,
      events,
      result,
      cancel: (reason?: string): void => linked.cancel(reason),
    }
  }

  startChat(input: ChatInput): SubmitHandle {
    const runInput: RunInput = {
      goal: input.message,
      ...(input.kitId !== undefined ? { kitId: input.kitId } : {}),
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    }
    return this.submit(runInput)
  }

  events(runId: string): AsyncIterable<ConductorEvent> {
    return this.openEvents(runId)
  }

  async listSessions(): Promise<StoreRunSummary[]> {
    return this.store.list()
  }

  async getReceipt(runId: string): Promise<Receipt | null> {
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

  private openEvents(runId: string): AsyncIterable<ConductorEvent> {
    let initial: ConductorEvent[] = []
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
    return this.bus.stream(runId, { initial })
  }

  private async performRoute(goal: string, opts: RoutePreviewOptions): Promise<RoutingDecision> {
    const trimmed = typeof goal === 'string' ? goal.trim() : ''
    if (trimmed === '') {
      throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing goal must not be empty')
    }
    if (opts.policyHash !== undefined && !SHA256_HEX_RE.test(opts.policyHash)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'policyHash must be a lowercase 64-char sha256 hex digest')
    }
    const policyHash = opts.policyHash ?? this.policyHash
    const confidenceThreshold = opts.confidenceThreshold ?? this.confidenceThreshold
    const routeInput: ConductorRouteInput = {
      goal: trimmed,
      manifest: this.manifest,
      policyHash,
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    }
    const raw = await this.router(routeInput)
    const decision = validateRoutingDecision(raw, this.manifest)
    if (decision.policy_hash !== undefined && decision.policy_hash !== policyHash) {
      throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'Routing decision policy_hash does not match the active policy', {
        expected: policyHash,
        actual: decision.policy_hash,
      })
    }
    return decision
  }

  private enforcePolicy(plan: RunPlan): void {
    if (this.policyGuard === undefined) return
    for (const planned of plan.tasks) {
      for (const skillId of planned.task.skill_allowlist ?? []) {
        const decision = this.policyGuard.evaluate({
          role: planned.task.role,
          action: 'skill',
          skillId,
        })
        if (decision.decision === 'allow') continue
        if (decision.decision === 'ask') {
          throw new AstError(AST_ERROR_CODES.AST_APPROVAL_REQUIRED, decision.reason, {
            role: planned.task.role,
            skillId,
            ...(decision.code !== undefined ? { policyCode: decision.code } : {}),
          })
        }
        const code = toAstErrorCode(decision.code) ?? AST_ERROR_CODES.AST_POLICY_DENIED
        throw new AstError(code, decision.reason, { role: planned.task.role, skillId })
      }
    }
  }

  private async executeRun(runId: string, input: RunInput): Promise<RunResult> {
    const recorder = new RunRecorder(runId, this.store, this.bus)
    let terminalRecorded = false
    let failureRecorded = false
    let routing: RoutingDecision | undefined
    let plan: RunPlan | undefined
    let summary: SchedulerRunSummary | undefined

    try {
      const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
      if (goal === '') {
        throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing goal must not be empty')
      }

      const decision = await this.performRoute(goal, {
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      })
      routing = decision
      recorder.emit(
        (base) => ({
          ...base,
          type: 'routing',
          decision,
          message: `Routed to ${decision.primary}${
            decision.supporting.length > 0 ? ` + ${decision.supporting.join(', ')}` : ''
          }`,
        }),
        'routed',
      )

      const assembledBase = assembleTeam({
        manifest: this.manifest,
        decision,
        goal,
        runId,
        ...(input.kitId !== undefined ? { kitId: input.kitId } : {}),
        policyHash: this.policyHash,
      })
      const assembled =
        input.synthesis === true ? withPrimarySynthesisTask(assembledBase, this.manifest) : assembledBase
      plan = assembled
      recorder.emit(
        (base) => ({
          ...base,
          type: 'plan',
          plan: assembled,
          message: `${assembled.tasks.length} task(s) in ${assembled.waves.length} wave(s)`,
        }),
        'planned',
      )

      this.enforcePolicy(assembled)

      const forwarding = new EventForwardingExecutor(this.executor, assembled, recorder)
      const scheduler = new Scheduler({
        concurrencyLimits: { maxThreads: this.manifest.hierarchy.recommended_max_threads },
        workspace: input.workspace ?? this.workspace ?? process.cwd(),
        ...(this.model !== undefined ? { model: this.model } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
      const runSummary = await scheduler.runPlan(
        { runId, tasks: assembled.tasks.map((planned) => planned.task) },
        forwarding,
      )
      summary = runSummary

      if (runSummary.tasks.length === 0) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run plan produced no tasks', { runId })
      }
      const lastIndex = runSummary.tasks.length - 1
      for (let index = 0; index < runSummary.tasks.length; index += 1) {
        const result = runSummary.tasks[index]
        if (result === undefined) continue
        const enterReview = runSummary.status === 'succeeded' && index === lastIndex
        recorder.emit(
          (base) => ({
            ...base,
            type: 'task.status',
            taskId: result.taskId,
            role: result.role,
            status: result.status,
            wave: result.wave,
            ...(result.sessionId !== null ? { sessionId: result.sessionId } : {}),
            ...(result.error !== null ? { error: result.error } : {}),
          }),
          enterReview ? 'review' : 'running',
        )
      }

      if (runSummary.status !== 'succeeded') {
        const outcome = this.recordFailure(runId, recorder, failureFromSummary(runSummary), {
          plan: assembled,
          summary: runSummary,
        })
        failureRecorded = true
        terminalRecorded = outcome.terminalRecorded
        throw outcome.error
      }

      // Derive verified status strictly from structured Governor evidence and
      // passing checks; never invent evidence when the review is missing.
      const receiptContext = buildReceiptContext(assembled, runSummary)
      const derived = deriveReceiptVerification({
        manifest: this.manifest,
        plan: assembled,
        summary: runSummary,
        policyHash: this.policyHash,
      })
      const receipt = buildReceipt({
        run_id: runId,
        task_id: null,
        status: derived.status,
        contract_hash: this.manifest.contract_hash,
        policy_hash: this.policyHash,
        ...receiptContext,
        evidence: mergeReceiptEvidence(receiptContext.evidence, derived.evidence),
        ...(derived.governor !== undefined ? { governor: derived.governor } : {}),
        ...(derived.verification !== undefined ? { verification: derived.verification } : {}),
        completed_at: new Date().toISOString(),
      })
      const written = this.store.writeReceipt(runId, receipt)
      recorder.emit(
        (base) => ({
          ...base,
          type: 'receipt',
          receipt: written,
          message: `Receipt ${written.receipt_id} (${written.status})`,
        }),
        'done',
      )
      terminalRecorded = true
      return { runId, routing: decision, plan: assembled, summary: runSummary, receipt: written }
    } catch (error) {
      if (failureRecorded) throw error
      const outcome = this.recordFailure(runId, recorder, normalizeFailure(error), {
        ...(plan !== undefined ? { plan } : {}),
        ...(summary !== undefined ? { summary } : {}),
        originalError: error,
      })
      terminalRecorded = outcome.terminalRecorded
      throw outcome.error
    } finally {
      if (!terminalRecorded) this.bus.closeRun(runId)
    }
  }

  private recordFailure(
    runId: string,
    recorder: RunRecorder,
    failure: NormalizedRunFailure,
    context: FailureContext,
  ): { error: Error; terminalRecorded: boolean } {
    try {
      recorder.emit(
        (base) => ({
          ...base,
          type: 'error',
          code: failure.code,
          message: failure.message,
          ...(failure.details !== undefined ? { details: failure.details } : {}),
        }),
        recorder.currentState === 'failed' ? undefined : 'failed',
      )
    } catch {
      // Best-effort error event; the failed receipt and thrown error still follow.
    }

    let receipt: Receipt | undefined
    try {
      const built = buildReceipt({
        run_id: runId,
        task_id: null,
        status: 'failed',
        contract_hash: this.manifest.contract_hash,
        policy_hash: this.policyHash,
        error: { code: failure.code, message: failure.message },
        ...buildReceiptContext(context.plan, context.summary),
        completed_at: new Date().toISOString(),
      })
      this.store.writeReceipt(runId, built)
      receipt = built
    } catch {
      // If the store itself is unavailable, still surface the original failure.
    }

    let terminalRecorded = false
    if (receipt !== undefined) {
      try {
        recorder.emit(
          (base) => ({
            ...base,
            type: 'receipt',
            receipt,
            message: `Receipt ${receipt.receipt_id} (${receipt.status})`,
          }),
          recorder.currentState === 'failed' ? undefined : 'failed',
        )
        terminalRecorded = true
      } catch {
        terminalRecorded = false
      }
    }

    return {
      error: createFailureError(failure, context.originalError, runId, receipt),
      terminalRecorded,
    }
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
  const router = resolveRouter(deps)
  const store = resolveRunStore(deps)
  return new ConductorImpl({
    manifest,
    router,
    executor: deps.executor,
    store,
    policyGuard: deps.policyGuard,
    memory: deps.memory,
    workspace: deps.workspace,
    model: deps.model,
    policyHash,
    confidenceThreshold: deps.confidenceThreshold,
  })
}
