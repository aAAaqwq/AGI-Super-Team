import type {
  Receipt,
  ReceiptEvidence,
  ReceiptVerificationCheck,
  RuntimeManifest,
  TaskPacket,
} from '@ast/contracts'
import type { ExecutorEvent } from '@ast/executors'
import { GOVERNOR_ROLE_ID, type PlannedTask, type RunPlan } from '../assembler/assembler.js'
import type { RunSummary as SchedulerRunSummary, TaskResult } from '../scheduler/scheduler.js'

/**
 * Structured Governor review protocol (`governor.review.v1`).
 *
 * A Governor task proves approval by emitting BOTH:
 *   1. a `tool` event `{name: 'governor.review', phase: 'end', output: GovernorReviewVerdict}`;
 *   2. an `artifact` event named `governor-review.json` (the review record).
 *
 * Approval is derived only from this structured payload plus a successful
 * Governor task, passing verification checks and a succeeded run. Missing
 * evidence, a reject verdict or any failed check keeps the receipt `pending`;
 * free-form text is never parsed to guess a decision.
 */
export const GOVERNOR_REVIEW_TOOL_NAME = 'governor.review'
export const GOVERNOR_REVIEW_ARTIFACT_NAME = 'governor-review.json'

type ReceiptGovernor = NonNullable<Receipt['governor']>

const RECEIPT_EVIDENCE_KINDS = new Set<ReceiptEvidence['kind']>([
  'command',
  'file',
  'url',
  'test',
  'review',
  'observation',
  'other',
])

export interface GovernorReviewCheck {
  readonly name: string
  readonly passed: boolean
  readonly detail?: string
}

export interface GovernorReviewVerdict {
  readonly schemaVersion: 1
  readonly decision: 'approve' | 'reject' | 'pending'
  readonly rationale: string
  readonly reviewedArtifacts: readonly string[]
  readonly checks: readonly GovernorReviewCheck[]
  readonly evidence: readonly ReceiptEvidence[]
}

export interface GovernorReviewEvaluation {
  readonly governorTask: PlannedTask | undefined
  readonly governorResult: TaskResult | undefined
  readonly artifactPresent: boolean
  readonly verdict: GovernorReviewVerdict | undefined
  readonly effectiveDecision: 'approve' | 'reject' | 'pending' | 'not_required'
  readonly approved: boolean
  readonly rationale: string | undefined
  readonly reason: string | undefined
}

export interface SkillWhitelistTaskReport {
  readonly taskId: string
  readonly role: string
  readonly allowlist: readonly string[]
  readonly invalidAllowlist: readonly string[]
  readonly invoked: readonly string[]
  readonly invalidInvocations: readonly string[]
  readonly passed: boolean
}

export interface SkillWhitelistReport {
  readonly passed: boolean
  readonly tasks: readonly SkillWhitelistTaskReport[]
}

export interface HumanApprovalFloorReport {
  readonly passed: boolean
  readonly floor: readonly string[]
  readonly detail: string
}

export interface DeriveReceiptVerificationInput {
  readonly manifest: RuntimeManifest
  readonly plan: RunPlan
  readonly summary: SchedulerRunSummary
  readonly policyHash: string
}

export interface DerivedReceiptVerification {
  readonly status: 'verified' | 'pending'
  readonly governor?: ReceiptGovernor
  readonly verification?: NonNullable<Receipt['verification']>
  readonly evidence: readonly ReceiptEvidence[]
}

interface ParsedVerdict {
  readonly verdict?: GovernorReviewVerdict
  readonly error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseChecks(raw: unknown): { checks?: GovernorReviewCheck[]; error?: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'checks must be a non-empty array' }
  const checks: GovernorReviewCheck[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) return { error: 'each check must be an object' }
    const name = nonEmptyString(entry['name'])
    if (name === undefined) return { error: 'each check requires a non-empty name' }
    if (typeof entry['passed'] !== 'boolean') return { error: `check ${name} requires boolean passed` }
    const detail = entry['detail']
    if (detail !== undefined && nonEmptyString(detail) === undefined) {
      return { error: `check ${name} detail must be a non-empty string` }
    }
    checks.push({
      name,
      passed: entry['passed'],
      ...(detail !== undefined ? { detail: detail as string } : {}),
    })
  }
  return { checks }
}

function parseEvidence(raw: unknown): { evidence?: ReceiptEvidence[]; error?: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'evidence must be a non-empty array' }
  const evidence: ReceiptEvidence[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) return { error: 'each evidence item must be an object' }
    const kind = entry['kind']
    if (typeof kind !== 'string' || !RECEIPT_EVIDENCE_KINDS.has(kind as ReceiptEvidence['kind'])) {
      return { error: `invalid evidence kind: ${String(kind)}` }
    }
    const description = nonEmptyString(entry['description'])
    if (description === undefined) return { error: 'evidence requires a non-empty description' }
    const ref = entry['ref']
    if (ref !== undefined && nonEmptyString(ref) === undefined) {
      return { error: 'evidence ref must be a non-empty string' }
    }
    evidence.push({
      kind: kind as ReceiptEvidence['kind'],
      description,
      ...(ref !== undefined ? { ref: ref as string } : {}),
    })
  }
  return { evidence }
}

function parseReviewedArtifacts(raw: unknown, required: boolean): { reviewedArtifacts?: string[]; error?: string } {
  if (raw === undefined && !required) return { reviewedArtifacts: [] }
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'reviewedArtifacts must be a non-empty array' }
  const reviewed: string[] = []
  for (const entry of raw) {
    const name = nonEmptyString(entry)
    if (name === undefined) return { error: 'reviewedArtifacts entries must be non-empty strings' }
    reviewed.push(name)
  }
  return { reviewedArtifacts: reviewed }
}

function parseVerdict(raw: unknown): ParsedVerdict {
  if (!isRecord(raw)) return { error: 'governor.review output must be an object' }
  const schemaVersion = raw['schemaVersion']
  if (schemaVersion !== undefined && schemaVersion !== 1) {
    return { error: `unsupported governor.review schemaVersion: ${String(schemaVersion)}` }
  }
  const decision = raw['decision']
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'pending') {
    return { error: `invalid governor decision: ${String(decision)}` }
  }
  const rationale = nonEmptyString(raw['rationale'])
  if (rationale === undefined) return { error: 'governor.review requires a non-empty rationale' }
  const strict = decision === 'approve'
  if (strict && schemaVersion !== 1) return { error: 'approve verdict requires schemaVersion: 1' }
  const reviewed = parseReviewedArtifacts(raw['reviewedArtifacts'], strict)
  if (reviewed.error !== undefined) return { error: reviewed.error }
  const checks =
    !strict && raw['checks'] === undefined ? { checks: [] as GovernorReviewCheck[] } : parseChecks(raw['checks'])
  if (checks.error !== undefined) return { error: checks.error }
  const evidence =
    !strict && raw['evidence'] === undefined ? { evidence: [] as ReceiptEvidence[] } : parseEvidence(raw['evidence'])
  if (evidence.error !== undefined) return { error: evidence.error }
  const reviewedArtifacts = reviewed.reviewedArtifacts ?? []
  const checkList = checks.checks ?? []
  const evidenceList = evidence.evidence ?? []
  return {
    verdict: {
      schemaVersion: 1,
      decision,
      rationale,
      reviewedArtifacts,
      checks: checkList,
      evidence: evidenceList,
    },
  }
}

function findReviewEvent(result: TaskResult): ExecutorEvent | undefined {
  let found: ExecutorEvent | undefined
  for (const event of result.events) {
    if (event.type === 'tool' && event.name === GOVERNOR_REVIEW_TOOL_NAME && event.phase === 'end') {
      found = event
    }
  }
  return found
}

function artifactNamesOfOtherTasks(
  plan: RunPlan,
  summary: SchedulerRunSummary,
  governorTaskId: string,
): Set<string> {
  const names = new Set<string>()
  // Declared task outputs count as artifacts even when the executor emitted no
  // artifact event (role sessions return text; their outputs are the artifact).
  for (const planned of plan.tasks) {
    if (planned.task.task_id === governorTaskId) continue
    for (const artifact of planned.task.artifacts) {
      const name = artifact.name.trim()
      if (name.length > 0) names.add(name)
    }
  }
  for (const task of summary.tasks) {
    if (task.taskId === governorTaskId) continue
    for (const artifact of task.artifacts) {
      const name = artifact.name.trim()
      if (name.length > 0) names.add(name)
    }
  }
  return names
}

/**
 * Evaluate the Governor review task in a run summary. Only a structured
 * approve verdict that references real upstream artifacts and passes all of
 * its own checks is treated as approved.
 */
export function evaluateGovernorReview(plan: RunPlan, summary: SchedulerRunSummary): GovernorReviewEvaluation {
  const governorTaskId = plan.governor_review.task_id
  const governorTask =
    governorTaskId === null ? undefined : plan.tasks.find((planned) => planned.task.task_id === governorTaskId)
  if (governorTask === undefined || governorTask.task.role !== GOVERNOR_ROLE_ID) {
    return {
      governorTask: undefined,
      governorResult: undefined,
      artifactPresent: false,
      verdict: undefined,
      effectiveDecision: 'not_required',
      approved: false,
      rationale: undefined,
      reason: 'RunPlan has no schedulable governor review task',
    }
  }
  const governorResult =
    summary.byTaskId[governorTask.task.task_id] ??
    summary.tasks.find((task) => task.taskId === governorTask.task.task_id)
  if (governorResult === undefined) {
    return {
      governorTask,
      governorResult: undefined,
      artifactPresent: false,
      verdict: undefined,
      effectiveDecision: 'pending',
      approved: false,
      rationale: undefined,
      reason: 'Governor task produced no execution result',
    }
  }
  if (governorResult.status !== 'succeeded') {
    return {
      governorTask,
      governorResult,
      artifactPresent: false,
      verdict: undefined,
      effectiveDecision: 'pending',
      approved: false,
      rationale: undefined,
      reason: `Governor task ended with status ${governorResult.status}`,
    }
  }

  const artifactPresent = governorResult.artifacts.some(
    (artifact) => artifact.name === GOVERNOR_REVIEW_ARTIFACT_NAME,
  )
  const reviewEvent = findReviewEvent(governorResult)
  if (reviewEvent === undefined) {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict: undefined,
      effectiveDecision: 'pending',
      approved: false,
      rationale: undefined,
      reason: `Missing structured ${GOVERNOR_REVIEW_TOOL_NAME} tool event`,
    }
  }
  const output = reviewEvent.type === 'tool' ? reviewEvent.output : undefined
  const parsed = parseVerdict(output)
  if (parsed.verdict === undefined) {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict: undefined,
      effectiveDecision: 'pending',
      approved: false,
      rationale: undefined,
      reason: parsed.error ?? 'Invalid governor.review payload',
    }
  }
  const verdict = parsed.verdict
  if (verdict.decision === 'reject') {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict,
      effectiveDecision: 'reject',
      approved: false,
      rationale: verdict.rationale,
      reason: undefined,
    }
  }
  if (verdict.decision === 'pending') {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict,
      effectiveDecision: 'pending',
      approved: false,
      rationale: verdict.rationale,
      reason: 'Governor returned a pending verdict',
    }
  }

  // decision === 'approve': every piece of structured evidence must line up.
  if (!artifactPresent) {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict,
      effectiveDecision: 'pending',
      approved: false,
      rationale: verdict.rationale,
      reason: `Missing ${GOVERNOR_REVIEW_ARTIFACT_NAME} artifact`,
    }
  }
  const failedChecks = verdict.checks.filter((check) => !check.passed)
  if (failedChecks.length > 0) {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict,
      effectiveDecision: 'pending',
      approved: false,
      rationale: verdict.rationale,
      reason: `Governor approve verdict contains failed checks: ${failedChecks.map((check) => check.name).join(', ')}`,
    }
  }
  const otherArtifacts = artifactNamesOfOtherTasks(plan, summary, governorTask.task.task_id)
  const unknownReviewed = verdict.reviewedArtifacts.filter((name) => !otherArtifacts.has(name))
  if (unknownReviewed.length > 0) {
    return {
      governorTask,
      governorResult,
      artifactPresent,
      verdict,
      effectiveDecision: 'pending',
      approved: false,
      rationale: verdict.rationale,
      reason: `Governor references unknown reviewed artifacts: ${unknownReviewed.join(', ')}`,
    }
  }
  return {
    governorTask,
    governorResult,
    artifactPresent,
    verdict,
    effectiveDecision: 'approve',
    approved: true,
    rationale: verdict.rationale,
    reason: undefined,
  }
}

function allowedSkillsForRole(manifest: RuntimeManifest, roleId: string): Set<string> | undefined {
  const role = manifest.roles.find((candidate) => candidate.id === roleId)
  if (role === undefined) return undefined
  return new Set([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
}

function skillCallsFromEvents(events: readonly ExecutorEvent[]): string[] {
  const invoked: string[] = []
  for (const event of events) {
    if (event.type !== 'tool' || event.name !== 'skill' || event.phase !== 'start') continue
    const input = event.input
    if (!isRecord(input)) continue
    const skillId =
      nonEmptyString(input['skill_id']) ??
      nonEmptyString(input['skillId']) ??
      nonEmptyString(input['skill']) ??
      nonEmptyString(input['name'])
    if (skillId !== undefined) invoked.push(skillId)
  }
  return invoked
}

/**
 * Single source for skill-whitelist checks: every planned task's
 * `skill_allowlist` must be a subset of the role's manifest whitelist, and
 * every skill tool call observed in the executor event stream must be in that
 * task's allowlist.
 */
export function evaluateSkillWhitelist(
  manifest: RuntimeManifest,
  plan: RunPlan,
  summary: SchedulerRunSummary,
): SkillWhitelistReport {
  const tasks: SkillWhitelistTaskReport[] = plan.tasks.map((planned) => {
    const task: TaskPacket = planned.task
    const allowlist = [...(task.skill_allowlist ?? [])]
    const roleAllowed = allowedSkillsForRole(manifest, task.role)
    const invalidAllowlist =
      roleAllowed === undefined ? allowlist : allowlist.filter((skillId) => !roleAllowed.has(skillId))
    const result =
      summary.byTaskId[task.task_id] ?? summary.tasks.find((candidate) => candidate.taskId === task.task_id)
    const invoked = result === undefined ? [] : skillCallsFromEvents(result.events)
    const allowSet = new Set(allowlist)
    const invalidInvocations = invoked.filter(
      (skillId) => !allowSet.has(skillId) || roleAllowed === undefined || !roleAllowed.has(skillId),
    )
    const passed = roleAllowed !== undefined && invalidAllowlist.length === 0 && invalidInvocations.length === 0
    return {
      taskId: task.task_id,
      role: task.role,
      allowlist,
      invalidAllowlist,
      invoked,
      invalidInvocations,
      passed,
    }
  })
  return { passed: tasks.every((task) => task.passed), tasks }
}

export function evaluateHumanApprovalFloor(manifest: RuntimeManifest): HumanApprovalFloorReport {
  const policy = manifest.policy
  const floor = [...new Set(policy.absoluteFloor.humanApprovalRequired)]
  const effective = new Set(policy.humanApprovalRequired)
  const standard = new Set(policy.presets.standard.humanApprovalRequired)
  const strict = new Set(policy.presets.strict.humanApprovalRequired)
  const presetsLocked = Object.values(policy.presets).every((preset) => preset.allowUndeclaredTools === false)
  const passed =
    floor.length > 0 &&
    floor.every((action) => effective.has(action) && standard.has(action) && strict.has(action)) &&
    policy.allowUndeclaredTools === false &&
    presetsLocked
  return {
    passed,
    floor,
    detail: `floor=[${floor.join(',')}] maxDepth=${policy.maxDepth} maxConcurrentChildren=${policy.maxConcurrentChildren} allowUndeclaredTools=${String(policy.allowUndeclaredTools)}`,
  }
}

function makeCheck(name: string, passed: boolean, detail?: string): ReceiptVerificationCheck {
  return { name, passed, ...(detail !== undefined ? { detail } : {}) }
}

function mergeEvidence(base: readonly ReceiptEvidence[], extra: readonly ReceiptEvidence[]): ReceiptEvidence[] {
  const seen = new Set<string>()
  const merged: ReceiptEvidence[] = []
  for (const item of [...base, ...extra]) {
    const key = `${item.kind}\u0000${item.description}\u0000${item.ref ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  return merged
}

export function mergeReceiptEvidence(
  base: readonly ReceiptEvidence[],
  extra: readonly ReceiptEvidence[],
): ReceiptEvidence[] {
  return mergeEvidence(base, extra)
}

/**
 * Derive the successful-run receipt status/governor/verification fields.
 * Never fabricates evidence: a `verified` status requires a succeeded
 * Governor review task with a structured approve verdict, all verification
 * checks passing and every task succeeding.
 */
export function deriveReceiptVerification(input: DeriveReceiptVerificationInput): DerivedReceiptVerification {
  const { manifest, plan, summary, policyHash } = input
  const governance = evaluateGovernorReview(plan, summary)
  if (governance.governorTask === undefined) {
    // No Governor review task was planned: keep the pre-existing pending shape.
    return { status: 'pending', evidence: [] }
  }

  const skillReport = evaluateSkillWhitelist(manifest, plan, summary)
  const humanGate = evaluateHumanApprovalFloor(manifest)
  const tasksSucceeded =
    summary.tasks.length > 0 &&
    summary.status === 'succeeded' &&
    summary.tasks.every((task) => task.status === 'succeeded')
  const governorSucceeded = governance.governorResult?.status === 'succeeded'
  const contractBound =
    plan.contract_hash === manifest.contract_hash &&
    plan.policy_hash === policyHash &&
    manifest.source.commit.length > 0

  const checks: ReceiptVerificationCheck[] = [
    makeCheck(
      'tasks_succeeded',
      tasksSucceeded,
      `${summary.tasks.filter((task) => task.status === 'succeeded').length}/${summary.tasks.length} tasks succeeded`,
    ),
    makeCheck(
      'governor_review_present',
      governance.governorTask !== undefined,
      `task_id=${governance.governorTask.task.task_id} role=${governance.governorTask.task.role}`,
    ),
    makeCheck(
      'governor_review_succeeded',
      governorSucceeded,
      governance.governorResult === undefined ? 'no result' : `status=${governance.governorResult.status}`,
    ),
    makeCheck(
      'governor_review_approved',
      governance.approved,
      governance.approved
        ? governance.rationale ?? 'Governor approved'
        : governance.reason ?? `decision=${governance.effectiveDecision}`,
    ),
    makeCheck(
      'skill_allowlist_enforced',
      skillReport.passed,
      skillReport.passed
        ? `${skillReport.tasks.length} task allowlist(s) and observed skill calls are within manifest/role allowlists`
        : skillReport.tasks
            .filter((task) => !task.passed)
            .map(
              (task) =>
                `${task.taskId}(${task.role}) invalidAllowlist=[${task.invalidAllowlist.join(',')}] invalidInvocations=[${task.invalidInvocations.join(',')}]`,
            )
            .join('; '),
    ),
    makeCheck('human_approval_floor_intact', humanGate.passed, humanGate.detail),
    makeCheck(
      'contract_binding',
      contractBound,
      `contract_hash=${manifest.contract_hash} source_commit=${manifest.source.commit}`,
    ),
  ]

  const allChecksPassed = checks.every((check) => check.passed)
  const verified = allChecksPassed && governance.approved && governorSucceeded && tasksSucceeded

  const decision: ReceiptGovernor['decision'] =
    governance.effectiveDecision === 'approve'
      ? 'approve'
      : governance.effectiveDecision === 'reject'
        ? 'reject'
        : 'pending'
  const rationale =
    decision === 'approve'
      ? governance.rationale ?? 'Governor approved the reviewed artifacts'
      : decision === 'reject'
        ? governance.rationale ?? 'Governor rejected the reviewed artifacts'
        : governance.reason ?? governance.rationale ?? 'Governor review evidence is incomplete'
  const governor: ReceiptGovernor = {
    decision,
    reviewer: GOVERNOR_ROLE_ID,
    rationale,
  }

  const extraEvidence: ReceiptEvidence[] = []
  const verdict = governance.verdict
  if (verdict !== undefined) {
    for (const item of verdict.evidence) extraEvidence.push({ ...item })
  }
  extraEvidence.push({
    kind: 'review',
    description: `Governor ${decision}: ${rationale}`,
    ref: governance.governorTask.task.task_id,
  })
  extraEvidence.push({
    kind: 'file',
    description: `Runtime manifest bound to ${manifest.source.repo}@${manifest.source.commit}`,
    ref: manifest.source.commit,
  })

  const verification: NonNullable<Receipt['verification']> = {
    checks,
    ...(verified ? { verified_by: GOVERNOR_ROLE_ID } : {}),
  }

  return {
    status: verified ? 'verified' : 'pending',
    governor,
    verification,
    evidence: extraEvidence,
  }
}
