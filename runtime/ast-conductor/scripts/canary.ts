/**
 * AST Conductor canary: CEO `chatTurn` -> `ast_delegate` child run
 * (`cto` manager-output -> auto-added `governor`) -> CEO synthesis reply.
 *
 * The legacy static route + `synthesis.ts` task appended after Governor are
 * retired. The CEO session decides to call `ast_delegate`; conductor assembles
 * and executes the child run (with Governor review when triggered) and returns
 * the structured tool result to the CEO, which then synthesizes the answer.
 *
 * Default (`--mock`) runs fully offline with the real runtime manifest, a
 * scripted CEO/CTO/Governor dsh session runtime and the real loopback
 * DelegateServer (`ast_delegate`). It prints the stage order, roles,
 * skill-whitelist checks, Governor decision, human-approval floor and receipt
 * path/status.
 *
 * `--live` never runs implicitly: it requires explicit `--live`, model config
 * (home/project `.ast/config.json` or `AST_CONFIG`) and the `apiKeyEnv`
 * credential in the environment. Real relay calls cost money and require the
 * user's model/cost approval first; missing config fails loudly before any
 * network request.
 *
 * Usage: pnpm canary [--mock] [--json] [--runs-dir <dir>] [--workspace <dir>] [--manifest <path>]
 */

import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  AST_ERROR_CODES,
  AstError,
  sha256Hex,
  type Receipt,
  type RoutingDecision,
  type RuntimeManifest,
  type TaskPacket,
} from '@ast/contracts'
import { loadWorkspaceContext, type WorkspaceContext } from '../packages/cli/src/workspace.js'
import {
  assembleTeam,
  GOVERNOR_ROLE_ID,
  type PlannedTask,
  type RunPlan,
} from '../packages/conductor/src/assembler/assembler.js'
import {
  evaluateGovernorReview,
  evaluateHumanApprovalFloor,
  evaluateSkillWhitelist,
  GOVERNOR_REVIEW_ARTIFACT_NAME,
  GOVERNOR_REVIEW_TOOL_NAME,
  type GovernorReviewCheck,
  type GovernorReviewEvaluation,
  type GovernorReviewVerdict,
  type HumanApprovalFloorReport,
  type SkillWhitelistReport,
} from '../packages/conductor/src/api/receipt-verification.js'
import {
  createConductor,
  type ChatTurnEvent,
  type ChatTurnResult,
  type ConductorEvent,
} from '../packages/conductor/src/index.js'
import {
  validateReceipt,
  type ConductorReceipt,
} from '../packages/conductor/src/run/receipt.js'
import { validateAstDelegateArguments } from '../packages/conductor/src/delegate/schema.js'
import type { RunSummary as SchedulerRunSummary, TaskExecutionStatus, TaskResult } from '../packages/conductor/src/scheduler/scheduler.js'
import { DshExecutor } from '../packages/executors/src/dsh.js'
import { MockExecutor } from '../packages/executors/src/mock.js'
import { loadAstModelConfig } from '../packages/runtime-dsh/src/provider-config.js'
import type { DshArtifact, DshSessionEvent } from '../packages/runtime-dsh/src/session.js'
import { callAstDelegate, createFakeDshRuntime, type FakeDshRuntime } from '../tests/helpers/fake-dsh.js'

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const CANARY_PACKAGE_ROOT = resolve(scriptDir, '..')

export const CANARY_GOAL = '评审跨职能产品发布方案并给出重大结论与最终决策'

export const CANARY_STAGES = [
  'ast-ceo',
  'manager-output',
  'ast-governor',
  'ast-ceo-synthesis',
] as const
export type CanaryStage = (typeof CANARY_STAGES)[number]

export type CanaryGovernorMode = 'approve' | 'reject' | 'no-evidence' | 'missing-artifact' | 'failed-check'

export interface CanaryFlowOptions {
  readonly governor?: CanaryGovernorMode
  readonly failStage?: CanaryStage
  readonly invalidSkill?: { readonly stage: CanaryStage; readonly skillId: string }
}

export interface CanaryDelegateArgs {
  readonly brief: string
  readonly primary: string
  readonly supporting?: readonly string[]
  readonly intent?: string
}

export interface CanaryRunDeps {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface CanaryIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: CanaryIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export const CANARY_HELP = `Usage: pnpm canary [options]

Runs the canary flow CEO chatTurn -> ast_delegate -> manager-output -> Governor
-> CEO synthesis against the real runtime manifest, with a scripted CEO/CTO/
Governor dsh runtime and the real loopback DelegateServer.

Options:
  --mock              Offline mode (default): scripted sessions (no network, no real dsh)
  --live              Explicit live mode: requires model config and apiKeyEnv in env
  --json              Machine-readable JSON output (no ANSI)
  --runs-dir <dir>    Run store root (default: a fresh temp directory)
  --workspace <dir>   Workspace whose .ast overlay is applied (default: examples/project-overlay)
  --manifest <path>   runtime-manifest path (default: generated/runtime-manifest.json)
  -h, --help          Show this help

Live mode never runs implicitly and never sends a request when model config or
credentials are missing. Real relay calls cost money: confirm the model and cost
budget with the user before running --live.`

// ---------------------------------------------------------------------------
// Fixtures / manifest / plan helpers
// ---------------------------------------------------------------------------

function fixturePath(name: string): string {
  return join(CANARY_PACKAGE_ROOT, 'tests', 'fixtures', 'canary', name)
}

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8')) as T
}

export interface CanaryContextOptions {
  readonly cwd?: string
  readonly home?: string
  readonly workspace?: string
  readonly manifest?: string
  readonly packageRoot?: string
}

/** Load the real manifest (+ optional `.ast` overlay) through the same path as `ast run`. */
export function loadCanaryContext(options: CanaryContextOptions = {}): WorkspaceContext {
  const root = options.packageRoot ?? CANARY_PACKAGE_ROOT
  const cwd = options.cwd ?? root
  const home = options.home ?? homedir()
  const workspace =
    options.workspace !== undefined ? resolve(cwd, options.workspace) : join(root, 'examples', 'project-overlay')
  return loadWorkspaceContext({
    cwd,
    home,
    workspace,
    ...(options.manifest !== undefined ? { manifest: resolve(cwd, options.manifest) } : {}),
  })
}

export function buildCanaryDelegateArgs(goal: string = CANARY_GOAL): CanaryDelegateArgs {
  return {
    brief: goal,
    primary: 'cto',
    supporting: [],
    intent: '跨职能产品发布评审：技术交付与产品结论冲突裁决',
  }
}

export interface CanaryPlanPreview {
  readonly decision: RoutingDecision
  readonly plan: RunPlan
}

export function previewCanaryPlan(
  manifest: RuntimeManifest,
  args: CanaryDelegateArgs = buildCanaryDelegateArgs(),
  goal: string = CANARY_GOAL,
): CanaryPlanPreview {
  const validation = validateAstDelegateArguments(manifest, { ...args, supporting: args.supporting ?? [] })
  if (!validation.ok) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `canary delegate args invalid: ${validation.message}`)
  }
  const plan = assembleTeam({
    manifest,
    decision: validation.decision,
    goal: goal.trim().length > 0 ? goal : args.brief,
    runId: 'run-canary-preview',
    policyHash: manifest.sources.policy_hash,
  })
  return { decision: validation.decision, plan }
}

export function classifyCanaryStage(plan: RunPlan, planned: PlannedTask): string {
  if (plan.governor_review.task_id !== null && planned.task.task_id === plan.governor_review.task_id) {
    return 'ast-governor'
  }
  if (planned.task.role === GOVERNOR_ROLE_ID) return 'ast-governor'
  if (planned.node === 'primary') return planned.task.role === 'ceo' ? 'ast-ceo' : 'manager-output'
  if (planned.node === 'supporting') return 'manager-output'
  return planned.node
}

function canarySkillForTask(manifest: RuntimeManifest, planned: PlannedTask): string | undefined {
  const known = new Set(manifest.skills.map((skill) => skill.id))
  const allowlist = planned.task.skill_allowlist ?? []
  const fromAllowlist = allowlist.find((skillId) => known.has(skillId)) ?? allowlist[0]
  if (fromAllowlist !== undefined) return fromAllowlist
  const role = manifest.roles.find((candidate) => candidate.id === planned.task.role)
  return role?.skills.required[0] ?? role?.skills.optional[0] ?? role?.skills.harness_specific[0]
}

function fixtureVerdict(name: string): GovernorReviewVerdict {
  return readFixture<GovernorReviewVerdict>(name)
}

function verdictForMode(mode: CanaryGovernorMode): GovernorReviewVerdict {
  if (mode === 'reject') return fixtureVerdict('governor-reject.json')
  const approve = fixtureVerdict('governor-approve.json')
  if (mode === 'failed-check') {
    const first = approve.checks[0]
    if (first === undefined) return approve
    return {
      ...approve,
      checks: [{ ...first, passed: false, detail: 'canary: scripted failed verification check' }, ...approve.checks.slice(1)],
    }
  }
  return approve
}

function skillEventsFor(manifest: RuntimeManifest, planned: PlannedTask): DshSessionEvent[] {
  const skillId = canarySkillForTask(manifest, planned)
  if (skillId === undefined) return []
  const sha = manifest.skills.find((skill) => skill.id === skillId)?.sha256
  return [
    { type: 'tool', name: 'skill', phase: 'start', input: { skill_id: skillId } },
    {
      type: 'tool',
      name: 'skill',
      phase: 'end',
      output: { loaded: true, ...(sha !== undefined ? { sha256: sha } : {}) },
    },
  ]
}

// ---------------------------------------------------------------------------
// Scripted offline dsh runtime for the canary flow
// ---------------------------------------------------------------------------

export interface CanaryMockScriptContext {
  readonly manifest: RuntimeManifest
  readonly plan: RunPlan
  readonly options: CanaryFlowOptions
  readonly delegateArgs: CanaryDelegateArgs
  readonly goal: string
  readonly outcomes: Array<Awaited<ReturnType<typeof callAstDelegate>>>
}

/**
 * Build a scripted dsh runtime that exercises the real chatTurn + DelegateServer
 * + SessionPoolExecutor path without network or real dsh processes.
 */
export function createCanaryMockRuntime(context: CanaryMockScriptContext): FakeDshRuntime {
  const { manifest, plan, options, delegateArgs, goal, outcomes } = context
  const runtime = createFakeDshRuntime()
  const governorMode = options.governor ?? 'approve'
  const ctoPlanned = plan.tasks.find((planned) => planned.task.role === 'cto')
  const governorPlanned = plan.tasks.find((planned) => planned.task.role === GOVERNOR_ROLE_ID)
  // Let the SessionPool forwarder drain queued session events before prompt settles.
  const drainEvents = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  runtime.setBehavior('ceo', async ({ options: sessionOptions, emit }) => {
    if (options.failStage === 'ast-ceo') {
      throw new Error('canary scripted failure at ast-ceo')
    }
    const ceoArtifacts: DshArtifact[] = []
    emit({
      type: 'artifact',
      name: 'ceo-decision.json',
      path: 'out/ceo-decision.json',
      sha256: sha256Hex('canary:ceo-decision'),
      description: 'CEO 决策：委派目标与执行约束',
    })
    ceoArtifacts.push({ name: 'ceo-decision.json', path: 'out/ceo-decision.json', sha256: sha256Hex('canary:ceo-decision') })
    emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'start', input: delegateArgs })
    emit({ type: 'text', text: '[canary] ast-ceo 通过 ast_delegate 组织跨职能评审' })
    const outcome = await callAstDelegate(sessionOptions, delegateArgs)
    outcomes.push(outcome)
    emit({
      type: 'tool',
      name: 'mcp__ast_delegate__ast_delegate',
      phase: 'end',
      output: outcome.content[0] ?? '',
    })
    if (options.failStage === 'ast-ceo-synthesis') {
      throw new Error('canary scripted failure at ast-ceo-synthesis')
    }
    emit({
      type: 'artifact',
      name: 'ceo-synthesis.json',
      path: 'out/ceo-synthesis.json',
      sha256: sha256Hex('canary:ceo-synthesis'),
      description: 'CEO 综合结论：基于 Governor 复核决定',
    })
    ceoArtifacts.push({ name: 'ceo-synthesis.json', path: 'out/ceo-synthesis.json', sha256: sha256Hex('canary:ceo-synthesis') })
    const structured = outcome.structured as { governor?: { decision?: string } | null; passed?: boolean } | undefined
    const governorRejected = structured?.governor?.decision === 'reject'
    const finalText = governorRejected
      ? '[canary] ast-ceo-synthesis 记录 Governor 异议，结论保持待定'
      : '[canary] ast-ceo-synthesis 综合各角色产出与 Governor 复核结论'
    emit({ type: 'text', text: finalText })
    await drainEvents()
    return { text: finalText, artifacts: ceoArtifacts }
  })

  runtime.setBehavior('cto', async ({ emit }) => {
    if (ctoPlanned !== undefined) {
      for (const event of skillEventsFor(manifest, ctoPlanned)) emit(event)
    }
    if (options.invalidSkill !== undefined && options.invalidSkill.stage === 'manager-output') {
      emit({ type: 'tool', name: 'skill', phase: 'start', input: { skill_id: options.invalidSkill.skillId } })
      emit({ type: 'tool', name: 'skill', phase: 'end', output: { loaded: true, unauthorized: true } })
    }
    if (options.failStage === 'manager-output') {
      await drainEvents()
      throw new Error('canary scripted failure at manager-output')
    }
    emit({ type: 'text', text: '[canary] manager-output 输出技术方案与执行证据' })
    emit({
      type: 'artifact',
      name: 'manager-output.json',
      path: 'out/manager-output.json',
      sha256: sha256Hex('canary:manager-output'),
      description: 'Manager（cto）交付物：技术方案与执行证据',
    })
    await drainEvents()
    return {
      text: '[canary] manager-output done',
      artifacts: [
        {
          name: 'manager-output.json',
          path: 'out/manager-output.json',
          sha256: sha256Hex('canary:manager-output'),
        },
      ],
    }
  })

  runtime.setBehavior('governor', async ({ emit }) => {
    if (governorPlanned !== undefined) {
      for (const event of skillEventsFor(manifest, governorPlanned)) emit(event)
    }
    if (options.invalidSkill !== undefined && options.invalidSkill.stage === 'ast-governor') {
      emit({ type: 'tool', name: 'skill', phase: 'start', input: { skill_id: options.invalidSkill.skillId } })
      emit({ type: 'tool', name: 'skill', phase: 'end', output: { loaded: true, unauthorized: true } })
    }
    if (options.failStage === 'ast-governor') {
      await drainEvents()
      throw new Error('canary scripted failure at ast-governor')
    }
    const verdict = verdictForMode(governorMode)
    emit({ type: 'text', text: `[canary] ast-governor 独立复核：decision=${verdict.decision}` })
    const artifacts: DshArtifact[] = []
    if (governorMode !== 'no-evidence') {
      emit({
        type: 'tool',
        name: GOVERNOR_REVIEW_TOOL_NAME,
        phase: 'end',
        output: verdict,
      })
    }
    if (governorMode !== 'missing-artifact') {
      const sha = sha256Hex(JSON.stringify(verdict))
      emit({
        type: 'artifact',
        name: GOVERNOR_REVIEW_ARTIFACT_NAME,
        path: 'out/governor-review.json',
        sha256: sha,
        description: `Governor review: ${verdict.decision}`,
      })
      artifacts.push({ name: GOVERNOR_REVIEW_ARTIFACT_NAME, path: 'out/governor-review.json', sha256: sha })
    }
    await drainEvents()
    return { text: `[canary-mock] ast-governor done`, artifacts }
  })

  return runtime
}

// ---------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------

export interface CanaryStageReport {
  readonly stage: string
  readonly taskId: string
  readonly role: string
  readonly node: string
  readonly wave: number
  readonly status: string
  readonly artifacts: readonly string[]
  readonly skillAllowlist: readonly string[]
  readonly skillsInvoked: readonly string[]
  readonly allowlistSubsetOfManifest: boolean
  readonly invokedSkillsAllowed: boolean
}

export interface CanaryGovernorReport {
  readonly decision: string
  readonly reviewer?: string
  readonly rationale?: string
  readonly approved: boolean
  readonly effectiveDecision: string
  readonly artifactPresent: boolean
  readonly reviewChecks: readonly GovernorReviewCheck[]
  readonly reviewedArtifacts: readonly string[]
}

export interface CanaryReport {
  readonly ok: true
  readonly mode: 'mock' | 'live'
  readonly goal: string
  readonly runId: string
  readonly manifest: {
    readonly contractHash: string
    readonly sourceCommit: string
    readonly roleCount: number
    readonly skillCount: number
  }
  readonly contractHash: string
  readonly sourceCommit: string
  readonly turn: {
    readonly runId: string
    readonly chatId: string
    readonly agent: string
    readonly status: string
    readonly text: string
    readonly agents: readonly string[]
    readonly children: readonly string[]
    readonly receiptStatus: Receipt['status']
    readonly receiptPath: string
  }
  readonly delegation: {
    readonly childRunId: string
    readonly primary: string
    readonly supporting: readonly string[]
    readonly teamSize: number
    readonly brief: string
    readonly intent: string
    readonly assumption: string | null
    readonly status: string
    readonly receiptStatus: Receipt['status']
  }
  readonly stages: readonly CanaryStageReport[]
  readonly artifactSequence: readonly string[]
  readonly skills: SkillWhitelistReport
  readonly governor: CanaryGovernorReport
  readonly humanApproval: HumanApprovalFloorReport
  readonly receiptPath: string
  readonly receiptStatus: Receipt['status']
  readonly receipt: ConductorReceipt
}

export interface CanaryRunParts {
  readonly manifest: RuntimeManifest
  readonly mode: 'mock' | 'live'
  readonly goal: string
  readonly turn: ChatTurnResult
  readonly turnEvents: readonly ChatTurnEvent[]
  readonly childRunId: string
  readonly childEvents: readonly ConductorEvent[]
  readonly receipt: Receipt
  readonly receiptPath: string
  readonly home: string
}

export interface CanaryMockRunResult {
  readonly goal: string
  readonly delegateArgs: CanaryDelegateArgs
  readonly turn: ChatTurnResult
  readonly turnEvents: readonly ChatTurnEvent[]
  readonly childRunId: string
  readonly childEvents: readonly ConductorEvent[]
  readonly receipt: ConductorReceipt
  readonly stages: readonly CanaryStageReport[]
  readonly artifactSequence: readonly string[]
  readonly skillReport: SkillWhitelistReport
  readonly governorReview: GovernorReviewEvaluation
  readonly humanApproval: HumanApprovalFloorReport
  readonly outcomes: ReadonlyArray<Awaited<ReturnType<typeof callAstDelegate>>>
}

function planFromEvents(events: readonly ConductorEvent[]): RunPlan | undefined {
  for (const event of events) {
    if (event.type === 'plan') return event.plan
  }
  return undefined
}

function reconstructChildSummary(
  plan: RunPlan,
  childEvents: readonly ConductorEvent[],
  receipt: ConductorReceipt | null,
  runId: string,
): SchedulerRunSummary {
  const taskResults: TaskResult[] = plan.tasks.map((planned) => {
    const taskId = planned.task.task_id
    const taskEvents = childEvents.filter((event) => 'taskId' in event && event.taskId === taskId)
    const statusEvents = childEvents.filter(
      (event): event is Extract<ConductorEvent, { type: 'task.status' }> =>
        event.type === 'task.status' && event.taskId === taskId,
    )
    const lastStatus = statusEvents[statusEvents.length - 1]
    const rawStatus = lastStatus?.status
    const status: TaskExecutionStatus =
      rawStatus === 'succeeded' ||
      rawStatus === 'failed' ||
      rawStatus === 'timed_out' ||
      rawStatus === 'cancelled' ||
      rawStatus === 'skipped'
        ? rawStatus
        : receipt?.status === 'failed'
          ? 'failed'
          : 'succeeded'
    const artifacts = childEvents
      .filter((event): event is Extract<ConductorEvent, { type: 'artifact' }> => event.type === 'artifact' && event.taskId === taskId)
      .map((event) => ({
        name: event.name,
        ...(event.path !== undefined ? { path: event.path } : {}),
        ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
      }))
    const text = childEvents
      .filter((event): event is Extract<ConductorEvent, { type: 'text' }> => event.type === 'text' && event.taskId === taskId)
      .map((event) => event.text)
      .join('')
    const at = taskEvents[0]?.at ?? new Date().toISOString()
    return {
      taskId,
      runId,
      role: planned.task.role as TaskPacket['role'],
      wave: planned.task.wave,
      status,
      text,
      artifacts,
      events: taskEvents as unknown as TaskResult['events'],
      sessionId: lastStatus?.sessionId ?? null,
      error: lastStatus?.error ?? null,
      startedAt: at,
      completedAt: at,
      durationMs: 0,
    }
  })
  const byTaskId: Record<string, TaskResult> = {}
  for (const task of taskResults) byTaskId[task.taskId] = task
  const runStatus: SchedulerRunSummary['status'] =
    receipt?.cancelled === true || receipt?.error?.code === 'AST_EXECUTOR_CANCELLED'
      ? 'cancelled'
      : receipt?.status === 'failed'
        ? 'failed'
        : 'succeeded'
  const counts = {
    total: taskResults.length,
    succeeded: taskResults.filter((task) => task.status === 'succeeded').length,
    failed: taskResults.filter((task) => task.status === 'failed').length,
    timedOut: taskResults.filter((task) => task.status === 'timed_out').length,
    cancelled: taskResults.filter((task) => task.status === 'cancelled').length,
    skipped: taskResults.filter((task) => task.status === 'skipped').length,
  }
  const firstAt = childEvents[0]?.at ?? new Date().toISOString()
  const lastAt = childEvents[childEvents.length - 1]?.at ?? firstAt
  return { runId, status: runStatus, tasks: taskResults, byTaskId, counts, startedAt: firstAt, completedAt: lastAt, durationMs: 0 }
}

function parentArtifacts(turnEvents: readonly ChatTurnEvent[]): string[] {
  return turnEvents
    .filter((event): event is Extract<ChatTurnEvent, { type: 'artifact' }> => event.type === 'artifact')
    .map((event) => event.name)
}

function buildStageReports(
  plan: RunPlan,
  summary: SchedulerRunSummary,
  skillReport: SkillWhitelistReport,
  turn: ChatTurnResult,
  turnEvents: readonly ChatTurnEvent[],
): CanaryStageReport[] {
  const skillByTask = new Map(skillReport.tasks.map((entry) => [entry.taskId, entry]))
  const parentArtifactNames = parentArtifacts(turnEvents)
  const maxChildWave = Math.max(0, ...plan.tasks.map((planned) => planned.task.wave))
  const parentStage = (stage: CanaryStage, node: string, wave: number, artifactName: string): CanaryStageReport => ({
    stage,
    taskId: turn.runId,
    role: turn.agent,
    node,
    wave,
    status: turn.status,
    artifacts: parentArtifactNames.includes(artifactName) ? [artifactName] : [],
    skillAllowlist: [],
    skillsInvoked: [],
    allowlistSubsetOfManifest: true,
    invokedSkillsAllowed: true,
  })
  const childStages: CanaryStageReport[] = plan.tasks.map((planned) => {
    const taskId = planned.task.task_id
    const result = summary.byTaskId[taskId] ?? summary.tasks.find((candidate) => candidate.taskId === taskId)
    const skillEntry = skillByTask.get(taskId)
    const artifacts = result === undefined ? [] : [...new Set(result.artifacts.map((artifact) => artifact.name))]
    return {
      stage: classifyCanaryStage(plan, planned),
      taskId,
      role: planned.task.role,
      node: planned.node as string,
      wave: planned.task.wave + 1,
      status: result?.status ?? 'missing',
      artifacts,
      skillAllowlist: skillEntry?.allowlist ?? [...(planned.task.skill_allowlist ?? [])],
      skillsInvoked: skillEntry?.invoked ?? [],
      allowlistSubsetOfManifest: (skillEntry?.invalidAllowlist.length ?? 0) === 0,
      invokedSkillsAllowed: (skillEntry?.invalidInvocations.length ?? 0) === 0,
    }
  })
  return [
    parentStage('ast-ceo', 'chat-turn', 0, 'ceo-decision.json'),
    ...childStages,
    parentStage('ast-ceo-synthesis', 'synthesis', maxChildWave + 2, 'ceo-synthesis.json'),
  ]
}

function governorReport(
  receipt: ConductorReceipt | null,
  evaluation: GovernorReviewEvaluation,
): CanaryGovernorReport {
  const approvalCheck = receipt?.verification?.checks.find((check) => check.name === 'governor_review_approved')
  const approved = approvalCheck?.passed === true
  const decision = receipt?.governor?.decision ?? evaluation.effectiveDecision
  const effectiveDecision =
    receipt?.governor?.decision ??
    (evaluation.effectiveDecision === 'not_required' ? 'not_required' : 'pending')
  const verdict = evaluation.verdict
  return {
    decision,
    ...(receipt?.governor?.reviewer !== undefined ? { reviewer: receipt.governor.reviewer } : {}),
    ...(receipt?.governor?.rationale !== undefined ? { rationale: receipt.governor.rationale } : {}),
    approved,
    effectiveDecision,
    artifactPresent: evaluation.artifactPresent,
    reviewChecks: verdict?.checks ?? [],
    reviewedArtifacts: verdict?.reviewedArtifacts ?? [],
  }
}

export function buildCanaryReportFromParts(parts: CanaryRunParts): { report: CanaryReport; skillReport: SkillWhitelistReport; governorReview: GovernorReviewEvaluation; humanApproval: HumanApprovalFloorReport } {
  const { manifest, mode, goal, turn, turnEvents, childRunId, childEvents, receipt, receiptPath, home } = parts
  const plan = planFromEvents(childEvents)
  if (plan === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `canary child run ${childRunId} has no persisted plan event`)
  }
  const summary = reconstructChildSummary(plan, childEvents, receipt, childRunId)
  const skillReport = evaluateSkillWhitelist(manifest, plan, summary)
  const governorReview = evaluateGovernorReview(plan, summary)
  const humanApproval = evaluateHumanApprovalFloor(manifest)
  const stages = buildStageReports(plan, summary, skillReport, turn, turnEvents)
  const artifactSequence = stages.flatMap((stage) => stage.artifacts)
  const delegation = turn.delegations[0]
  const started = turnEvents.find((event) => event.type === 'delegation.started')
  const validatedReceipt = validateReceipt(receipt) as ConductorReceipt
  const report: CanaryReport = {
    ok: true,
    mode,
    goal,
    runId: childRunId,
    manifest: {
      contractHash: manifest.contract_hash,
      sourceCommit: manifest.source.commit,
      roleCount: manifest.roles.length,
      skillCount: manifest.skills.length,
    },
    contractHash: validatedReceipt.contract_hash,
    sourceCommit: manifest.source.commit,
    turn: {
      runId: turn.runId,
      chatId: turn.chatId,
      agent: turn.agent,
      status: turn.status,
      text: turn.text,
      agents: [...turn.agents],
      children: [...turn.children],
      receiptStatus: turn.receipt.status,
      receiptPath: redactHome(join(dirname(receiptPath), '..', turn.runId, 'receipt.json'), home),
    },
    delegation: {
      childRunId,
      primary: delegation?.primary ?? (started?.type === 'delegation.started' ? started.primary : plan.decision.primary),
      supporting:
        delegation?.supporting ??
        (started?.type === 'delegation.started' ? started.supporting : plan.decision.supporting),
      teamSize: started?.type === 'delegation.started' ? started.teamSize : plan.decision.team_size,
      brief: started?.type === 'delegation.started' ? started.brief : plan.goal,
      intent: started?.type === 'delegation.started' ? started.intent : plan.decision.intent,
      assumption: started?.type === 'delegation.started' ? started.assumption : plan.decision.assumption,
      status: delegation?.status ?? 'unknown',
      receiptStatus: validatedReceipt.status,
    },
    stages,
    artifactSequence,
    skills: skillReport,
    governor: governorReport(validatedReceipt, governorReview),
    humanApproval,
    receiptPath: redactHome(receiptPath, home),
    receiptStatus: validatedReceipt.status,
    receipt: validatedReceipt,
  }
  return { report, skillReport, governorReview, humanApproval }
}

// ---------------------------------------------------------------------------
// Mock execution
// ---------------------------------------------------------------------------

export interface CanaryMockRunOptions {
  readonly manifest: RuntimeManifest
  readonly workspace: string
  readonly runRoot: string
  readonly goal?: string
  readonly delegateArgs?: CanaryDelegateArgs
  readonly flow?: CanaryFlowOptions
  readonly timeoutMs?: number
}

/**
 * Execute the mock canary flow against an injected manifest/workspace/runRoot.
 * Exported so e2e tests can run variants (Governor reject, missing evidence,
 * task failure, unauthorized skill) through CEO chatTurn + ast_delegate.
 */
export async function executeCanaryMock(options: CanaryMockRunOptions): Promise<CanaryMockRunResult> {
  const goal = options.goal ?? CANARY_GOAL
  const delegateArgs = options.delegateArgs ?? buildCanaryDelegateArgs(goal)
  const preview = previewCanaryPlan(options.manifest, delegateArgs, goal)
  const outcomes: Array<Awaited<ReturnType<typeof callAstDelegate>>> = []
  const runtime = createCanaryMockRuntime({
    manifest: options.manifest,
    plan: preview.plan,
    options: options.flow ?? {},
    delegateArgs,
    goal,
    outcomes,
  })
  const conductor = createConductor({
    manifest: options.manifest,
    executor: new MockExecutor({ id: 'canary-unused', defaultScript: { text: '[canary] unused' } }),
    runRoot: options.runRoot,
    workspace: options.workspace,
    model: 'canary-mock',
    chat: {
      dsh: { sessionFactory: runtime.factory, initProfile: false },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  try {
    const handle = conductor.chatTurn({
      chatId: 'canary-run',
      agent: options.manifest.hierarchy.coordinator,
      message: goal,
      workspace: options.workspace,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    const turnEvents: ChatTurnEvent[] = []
    const eventsPromise = (async () => {
      for await (const event of handle.events) turnEvents.push(event)
    })()
    const turn = await handle.result
    await eventsPromise
    const childRunId = turn.children[0]
    if (childRunId === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'canary mock expected the CEO to call ast_delegate')
    }
    const childEvents: ConductorEvent[] = []
    for await (const event of conductor.events(childRunId)) childEvents.push(event)
    const receipt = await conductor.getReceipt(childRunId)
    if (receipt === null) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `canary child run ${childRunId} receipt missing`)
    }
    const validatedReceipt = validateReceipt(receipt) as ConductorReceipt
    const plan = planFromEvents(childEvents)
    if (plan === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `canary child run ${childRunId} has no plan event`)
    }
    const summary = reconstructChildSummary(plan, childEvents, validatedReceipt, childRunId)
    const skillReport = evaluateSkillWhitelist(options.manifest, plan, summary)
    const governorReview = evaluateGovernorReview(plan, summary)
    const humanApproval = evaluateHumanApprovalFloor(options.manifest)
    const stages = buildStageReports(plan, summary, skillReport, turn, turnEvents)
    const artifactSequence = stages.flatMap((stage) => stage.artifacts)
    return {
      goal,
      delegateArgs,
      turn,
      turnEvents,
      childRunId,
      childEvents,
      receipt: validatedReceipt,
      stages,
      artifactSequence,
      skillReport,
      governorReview,
      humanApproval,
      outcomes,
    }
  } finally {
    await conductor.shutdown().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// CLI / report rendering
// ---------------------------------------------------------------------------

interface CanaryFlags {
  readonly mock: boolean
  readonly live: boolean
  readonly json: boolean
  readonly runsDir: string | undefined
  readonly workspace: string | undefined
  readonly manifest: string | undefined
  readonly help: boolean
}

function parseCanaryArgs(argv: string[]): CanaryFlags {
  const parsed = parseArgs({
    args: argv,
    options: {
      mock: { type: 'boolean' },
      live: { type: 'boolean' },
      json: { type: 'boolean' },
      'runs-dir': { type: 'string' },
      workspace: { type: 'string' },
      manifest: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })
  return {
    mock: parsed.values.mock === true,
    live: parsed.values.live === true,
    json: parsed.values.json === true,
    runsDir: parsed.values['runs-dir'],
    workspace: parsed.values.workspace,
    manifest: parsed.values.manifest,
    help: parsed.values.help === true,
  }
}

function redactHome(text: string, home: string): string {
  if (home.length === 0) return text
  return text.split(home).join('~')
}

function errorInfo(error: unknown): { code: string; message: string } {
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; message?: unknown }
    const message =
      typeof record.message === 'string' && record.message.trim().length > 0 ? record.message.trim() : 'canary failed'
    const code = typeof record.code === 'string' && /^AST_[A-Z0-9_]+$/.test(record.code)
      ? record.code
      : AST_ERROR_CODES.AST_SCHEMA_INVALID
    return { code, message }
  }
  return {
    code: AST_ERROR_CODES.AST_SCHEMA_INVALID,
    message: typeof error === 'string' && error.trim().length > 0 ? error.trim() : 'canary failed',
  }
}

function renderCanaryText(report: CanaryReport): string {
  const lines: string[] = []
  lines.push(`== AST Conductor canary (${report.mode}${report.mode === 'mock' ? ', offline' : ''}) ==`)
  lines.push(
    `manifest: contract_hash=${report.manifest.contractHash} source_commit=${report.manifest.sourceCommit} roles=${report.manifest.roleCount} skills=${report.manifest.skillCount}`,
  )
  lines.push(`goal: ${report.goal}`)
  lines.push(
    `turn: agent=${report.turn.agent} status=${report.turn.status} children=${report.turn.children.join(',') || '(none)'}`,
  )
  lines.push(
    `delegation: primary=${report.delegation.primary} supporting=${report.delegation.supporting.join(',') || '(none)'} team_size=${report.delegation.teamSize} status=${report.delegation.status}`,
  )
  lines.push('stages:')
  report.stages.forEach((stage, index) => {
    lines.push(
      `  ${index + 1}. ${stage.stage} task=${stage.taskId} role=${stage.role} wave=${stage.wave} status=${stage.status} artifacts=${stage.artifacts.join(',') || '(none)'}`,
    )
  })
  lines.push(`skills whitelist: ${report.skills.passed ? 'PASS' : 'FAIL'}`)
  for (const task of report.skills.tasks) {
    lines.push(
      `  task=${task.taskId} role=${task.role} allowlist=${task.allowlist.length} invoked=${task.invoked.join(',') || '(none)'} subset=${task.invalidAllowlist.length === 0 ? 'ok' : `bad:${task.invalidAllowlist.join(',')}`} invocation=${task.invalidInvocations.length === 0 ? 'ok' : `bad:${task.invalidInvocations.join(',')}`}`,
    )
  }
  lines.push(
    `governor: decision=${report.governor.decision} reviewer=${report.governor.reviewer ?? '(none)'} approved=${String(report.governor.approved)} artifact=${report.governor.artifactPresent ? GOVERNOR_REVIEW_ARTIFACT_NAME : '(missing)'} review_checks=${report.governor.reviewChecks.filter((check) => check.passed).length}/${report.governor.reviewChecks.length}`,
  )
  if (report.governor.rationale !== undefined) lines.push(`  rationale: ${report.governor.rationale}`)
  lines.push(
    `human approval floor: ${report.humanApproval.passed ? 'INTACT' : 'BROKEN'} (${report.humanApproval.floor.join(',')})`,
  )
  lines.push(`receipt: ${report.receiptPath} status=${report.receiptStatus}`)
  lines.push(`runId: ${report.runId} turnRunId: ${report.turn.runId}`)
  lines.push(
    report.mode === 'mock'
      ? 'note: mock 模式未调用网络/dsh/真实模型；真实中转 live 需显式 --live + 模型配置，并先获用户批准模型与成本上限。'
      : 'note: live 模式已显式启用并调用真实模型；费用由用户批准后承担。',
  )
  return lines.join('\n')
}

export async function runCanary(
  argv: string[],
  deps: CanaryRunDeps = {},
  io: CanaryIo = defaultIo,
): Promise<number> {
  let flags: CanaryFlags
  try {
    flags = parseCanaryArgs(argv)
  } catch (error) {
    const info = errorInfo(error)
    if (argv.includes('--json')) {
      io.writeStdout(`${JSON.stringify({ ok: false, error: info }, null, 2)}\n`)
    } else {
      io.writeStderr(`${info.message} [${info.code}]\n运行 pnpm canary --help 查看用法\n`)
    }
    return 1
  }
  if (flags.help) {
    io.writeStdout(`${CANARY_HELP}\n`)
    return 0
  }

  const cwd = deps.cwd ?? process.cwd()
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  const mode: 'mock' | 'live' = flags.live ? 'live' : 'mock'

  try {
    if (flags.mock && flags.live) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--mock 与 --live 不能同时使用')
    }
    const context = loadCanaryContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    })
    const runRoot =
      flags.runsDir !== undefined
        ? resolve(cwd, flags.runsDir)
        : mkdtempSync(join(tmpdir(), 'ast-canary-runs-'))
    mkdirSync(runRoot, { recursive: true })

    let report: CanaryReport
    if (mode === 'mock') {
      const run = await executeCanaryMock({
        manifest: context.manifest,
        workspace: context.effectiveWorkspace,
        runRoot,
      })
      report = buildCanaryReportFromParts({
        manifest: context.manifest,
        mode: 'mock',
        goal: run.goal,
        turn: run.turn,
        turnEvents: run.turnEvents,
        childRunId: run.childRunId,
        childEvents: run.childEvents,
        receipt: run.receipt,
        receiptPath: join(runRoot, run.childRunId, 'receipt.json'),
        home,
      }).report
    } else {
      // Fail loudly before any network request when config/credentials are absent.
      const loaded = loadAstModelConfig({
        cwd: context.effectiveWorkspace,
        home,
        env,
        requireCredentials: true,
      })
      const modelConfig = loaded.config
      const conductor = createConductor({
        manifest: context.manifest,
        executor: new DshExecutor({
          manifest: context.manifest,
          profile: context.projectConfig?.execution.profile ?? 'ast-conductor',
          modelConfig,
          env,
        }),
        runRoot,
        workspace: context.effectiveWorkspace,
        model: modelConfig.defaultModel,
        chat: {
          dsh: {
            modelConfig,
            env,
            profile: context.projectConfig?.execution.profile ?? 'ast-conductor',
          },
          delegateServer: { port: 0 },
        },
      })
      try {
        const handle = conductor.chatTurn({
          chatId: `canary-live-${Date.now()}`,
          agent: context.manifest.hierarchy.coordinator,
          message: CANARY_GOAL,
          workspace: context.effectiveWorkspace,
        })
        const turnEvents: ChatTurnEvent[] = []
        const eventsPromise = (async () => {
          for await (const event of handle.events) turnEvents.push(event)
        })()
        const turn = await handle.result
        await eventsPromise
        const childRunId = turn.children[0]
        if (childRunId === undefined) {
          throw new AstError(
            AST_ERROR_CODES.AST_SCHEMA_INVALID,
            'canary live 需要 CEO 调用 ast_delegate 产生子 run 才能校验 Governor 与回执',
          )
        }
        const childEvents: ConductorEvent[] = []
        for await (const event of conductor.events(childRunId)) childEvents.push(event)
        const receipt = await conductor.getReceipt(childRunId)
        if (receipt === null) {
          throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `canary child run ${childRunId} receipt missing`)
        }
        report = buildCanaryReportFromParts({
          manifest: context.manifest,
          mode: 'live',
          goal: CANARY_GOAL,
          turn,
          turnEvents,
          childRunId,
          childEvents,
          receipt,
          receiptPath: join(runRoot, childRunId, 'receipt.json'),
          home,
        }).report
      } finally {
        await conductor.shutdown().catch(() => {})
      }
    }

    if (flags.json) {
      io.writeStdout(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      io.writeStdout(`${renderCanaryText(report)}\n`)
    }
    return 0
  } catch (error) {
    const info = errorInfo(error)
    const safeMessage = redactHome(info.message, home)
    if (flags.json) {
      io.writeStdout(
        `${JSON.stringify({ ok: false, mode, error: { code: info.code, message: safeMessage } }, null, 2)}\n`,
      )
    } else {
      io.writeStderr(`canary 失败：${safeMessage} [${info.code}]\n`)
    }
    return 1
  }
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  runCanary(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      const info = errorInfo(error)
      process.stderr.write(`canary 失败：${info.message} [${info.code}]\n`)
      process.exitCode = 1
    },
  )
}
