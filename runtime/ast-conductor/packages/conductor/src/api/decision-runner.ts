import {
  AST_ERROR_CODES,
  AstError,
  SHA256_HEX_RE,
  isSafeRelativePath,
  validateRoutingDecision,
  type AstErrorCode,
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
import { assembleTeam, type PlannedTask, type RunPlan } from '../assembler/assembler.js'
import type { PolicyGuard } from '../policy/guard.js'
import {
  ConductorRunError,
  normalizeFailure,
  type NormalizedRunFailure,
} from '../run/errors.js'
import {
  buildReceipt,
  type ConductorReceipt,
  type ReceiptLineage,
} from '../run/receipt.js'
import { RunRecorder } from '../run/recorder.js'
import type { RunStore } from '../run/store.js'
import type { ConductorEvent, ConductorEventBus } from './events.js'
import {
  SCHEDULER_ERROR_CODES,
  Scheduler,
  type RunSummary as SchedulerRunSummary,
} from '../scheduler/scheduler.js'
import type {
  DecisionRunResult,
  DecisionTaskOutcome,
} from '../chat/types.js'
import { deriveReceiptVerification, mergeReceiptEvidence } from './receipt-verification.js'

export interface DecisionExecutionParams {
  readonly goal: string
  readonly decision: RoutingDecision
  readonly parentRunId?: string | undefined
  readonly kitId?: string | undefined
  readonly workspace?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly executor?: ExecutorAdapter | undefined
  readonly onEvent?: ((event: ConductorEvent) => void) | undefined
  readonly lineage?: ReceiptLineage | undefined
}

export type InternalDecisionResult = Omit<DecisionRunResult, 'routing'> & { readonly routing: RoutingDecision }

export interface DecisionRunnerOptions {
  readonly manifest: RuntimeManifest
  readonly executor: ExecutorAdapter
  readonly store: RunStore
  readonly bus: ConductorEventBus
  readonly policyGuard: PolicyGuard | undefined
  readonly model: string | undefined
  readonly workspace: string | undefined
  readonly policyHash: string
}

const AST_ERROR_CODE_RE = /^AST_[A-Z0-9_]+$/
const AST_ERROR_CODE_VALUES: ReadonlySet<string> = new Set(Object.values(AST_ERROR_CODES))

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

interface FailureContext {
  readonly plan?: RunPlan | undefined
  readonly summary?: SchedulerRunSummary | undefined
  readonly originalError?: unknown
  readonly lineage?: ReceiptLineage | undefined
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
  receipt: ConductorReceipt | undefined,
): Error {
  const details: Record<string, unknown> = {
    ...(failure.details ?? {}),
    runId,
    ...(receipt !== undefined ? { receipt } : {}),
  }
  if (original instanceof AstError) {
    return new AstError(original.code, original.message, {
      ...(original.details ?? {}),
      ...details,
    })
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

export class DecisionRunner {
  private readonly manifest: RuntimeManifest
  private readonly executor: ExecutorAdapter
  private readonly store: RunStore
  private readonly bus: ConductorEventBus
  private readonly policyGuard: PolicyGuard | undefined
  private readonly model: string | undefined
  private readonly workspace: string | undefined
  private readonly policyHash: string

  constructor(options: DecisionRunnerOptions) {
    this.manifest = options.manifest
    this.executor = options.executor
    this.store = options.store
    this.bus = options.bus
    this.policyGuard = options.policyGuard
    this.model = options.model
    this.workspace = options.workspace
    this.policyHash = options.policyHash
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

  /**
   * Shared decision execution: assembleTeam -> enforcePolicy -> Scheduler ->
   * deriveReceiptVerification -> writeReceipt. Used by `ast_delegate` with an
   * explicit CEO decision. Never throws for run/task failures; returns the
   * failed receipt and `failure` so the tool result can carry structured errors.
   */
  async run(
    runId: string,
    params: DecisionExecutionParams,
  ): Promise<{ result: InternalDecisionResult; failure?: Error }> {
    const recorder = new RunRecorder(
      runId,
      this.store,
      this.bus,
      params.onEvent !== undefined
        ? { onEvent: (event) => params.onEvent?.(event as unknown as ConductorEvent) }
        : {},
    )
    let terminalRecorded = false
    const decision: RoutingDecision = params.decision
    let plan: RunPlan | undefined
    let summary: SchedulerRunSummary | undefined
    const hasLineage =
      params.parentRunId !== undefined ||
      (params.lineage !== undefined && Object.keys(params.lineage).length > 0)
    const lineage: ReceiptLineage = {
      ...(params.parentRunId !== undefined ? { parent_run_id: params.parentRunId } : {}),
      ...(params.lineage ?? {}),
    }

    const toTasks = (runSummary: SchedulerRunSummary | undefined): DecisionTaskOutcome[] =>
      runSummary === undefined
        ? []
        : runSummary.tasks.map((task) => ({
            taskId: task.taskId,
            role: task.role,
            status: task.status,
            wave: task.wave,
            text: task.text,
            artifacts: [...task.artifacts],
            sessionId: task.sessionId,
            error: task.error,
          }))

    const buildResult = (
      receipt: ConductorReceipt | undefined,
      error?: NormalizedRunFailure,
    ): InternalDecisionResult => ({
      runId,
      routing: decision,
      ...(params.parentRunId !== undefined ? { parentRunId: params.parentRunId } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(summary !== undefined ? { summary } : {}),
      receipt: receipt ?? null,
      tasks: toTasks(summary),
      children: [],
      ...(error !== undefined
        ? {
            error: {
              code: error.code,
              message: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          }
        : {}),
    })

    try {
      const goal = typeof params.goal === 'string' ? params.goal.trim() : ''
      if (goal === '') {
        throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing goal must not be empty')
      }

      const validatedDecision: RoutingDecision = validateRoutingDecision(decision, this.manifest)
      if (
        validatedDecision.policy_hash !== undefined &&
        validatedDecision.policy_hash !== this.policyHash
      ) {
        throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'Routing decision policy_hash does not match the active policy', {
          expected: this.policyHash,
          actual: validatedDecision.policy_hash,
        })
      }
      recorder.emit(
        (base) => ({
          ...base,
          type: 'routing',
          decision: validatedDecision,
          ...(params.parentRunId !== undefined ? { parentRunId: params.parentRunId } : {}),
          message: `Delegated to ${validatedDecision.primary}${
            validatedDecision.supporting.length > 0 ? ` + ${validatedDecision.supporting.join(', ')}` : ''
          }`,
        }),
        'routed',
      )

      const assembled = assembleTeam({
        manifest: this.manifest,
        decision: validatedDecision,
        goal,
        runId,
        ...(params.kitId !== undefined ? { kitId: params.kitId } : {}),
        policyHash: this.policyHash,
      })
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

      const forwarding = new EventForwardingExecutor(params.executor ?? this.executor, assembled, recorder)
      const scheduler = new Scheduler({
        concurrencyLimits: { maxThreads: this.manifest.hierarchy.recommended_max_threads },
        workspace: params.workspace ?? this.workspace ?? process.cwd(),
        ...(this.model !== undefined ? { model: this.model } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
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
        const failure = failureFromSummary(runSummary)
        const cancelled = runSummary.status === 'cancelled'
        const lineageForFailure = hasLineage
          ? { ...lineage, ...(cancelled ? { cancelled: true } : {}) }
          : undefined
        const outcome = this.recordFailure(runId, recorder, failure, {
          plan: assembled,
          summary: runSummary,
          ...(lineageForFailure !== undefined ? { lineage: lineageForFailure } : {}),
        })
        terminalRecorded = outcome.terminalRecorded
        return { result: buildResult(outcome.receipt, failure), failure: outcome.error }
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
        ...(hasLineage ? lineage : {}),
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
      return { result: buildResult(written) }
    } catch (error) {
      const failure = normalizeFailure(error)
      const outcome = this.recordFailure(runId, recorder, failure, {
        ...(plan !== undefined ? { plan } : {}),
        ...(summary !== undefined ? { summary } : {}),
        originalError: error,
        ...(hasLineage ? { lineage } : {}),
      })
      terminalRecorded = outcome.terminalRecorded
      return { result: buildResult(outcome.receipt, failure), failure: outcome.error }
    } finally {
      if (!terminalRecorded) this.bus.closeRun(runId)
    }
  }

  private recordFailure(
    runId: string,
    recorder: RunRecorder,
    failure: NormalizedRunFailure,
    context: FailureContext,
  ): { error: Error; receipt: ConductorReceipt | undefined; terminalRecorded: boolean } {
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

    let receipt: ConductorReceipt | undefined
    try {
      const built = buildReceipt({
        run_id: runId,
        task_id: null,
        status: 'failed',
        contract_hash: this.manifest.contract_hash,
        policy_hash: this.policyHash,
        error: { code: failure.code, message: failure.message },
        ...buildReceiptContext(context.plan, context.summary),
        ...(context.lineage ?? {}),
        completed_at: new Date().toISOString(),
      })
      receipt = built
      this.store.writeReceipt(runId, built)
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
      receipt,
      terminalRecorded,
    }
  }
}
