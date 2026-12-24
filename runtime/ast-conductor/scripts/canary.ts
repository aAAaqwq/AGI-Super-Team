/**
 * AST Conductor canary: `ast-ceo -> manager-output -> ast-governor -> ast-ceo-synthesis`.
 *
 * Default (`--mock`) runs fully offline with the real runtime manifest, a
 * fixed valid cross-domain routing decision (ceo + cto, which triggers the
 * independent Governor review node) and a scripted MockExecutor. It prints the
 * stage order, roles, skill-whitelist checks, Governor decision, human-approval
 * floor and receipt path/status.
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
  validateReceipt,
  validateRoutingDecision,
  type Receipt,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import { loadWorkspaceContext, type WorkspaceContext } from '../packages/cli/src/workspace.js'
import { assembleTeam, GOVERNOR_ROLE_ID, type PlannedTask, type RunPlan } from '../packages/conductor/src/assembler/assembler.js'
import { withPrimarySynthesisTask } from '../packages/conductor/src/api/synthesis.js'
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
  type ConductorEvent,
  type ConductorRouter,
  type RunResult,
} from '../packages/conductor/src/index.js'
import { createChatClient } from '../packages/conductor/src/llm/client.js'
import type { RunSummary as SchedulerRunSummary } from '../packages/conductor/src/scheduler/scheduler.js'
import { DshExecutor } from '../packages/executors/src/dsh.js'
import { MockExecutor, type MockEventTemplate, type MockScript } from '../packages/executors/src/mock.js'
import { loadAstModelConfig } from '../packages/runtime-dsh/src/provider-config.js'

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

Runs the canary flow ast-ceo -> manager-output -> ast-governor -> ast-ceo-synthesis
against the real runtime manifest with a scripted MockExecutor.

Options:
  --mock              Offline mode (default): fixed valid route + MockExecutor (no network, no dsh)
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
// Fixtures / manifest / routing / plan helpers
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

export function buildCanaryDecision(
  manifest: RuntimeManifest,
  _goal: string = CANARY_GOAL,
): RoutingDecision {
  const raw = readFixture<Record<string, unknown>>('routing-ceo-cto.json')
  return validateRoutingDecision({ ...raw, policy_hash: manifest.sources.policy_hash }, manifest)
}

export function previewCanaryPlan(
  manifest: RuntimeManifest,
  decision: RoutingDecision,
  goal: string = CANARY_GOAL,
): RunPlan {
  const base = assembleTeam({
    manifest,
    decision,
    goal,
    runId: 'run-canary-preview',
    policyHash: manifest.sources.policy_hash,
  })
  return withPrimarySynthesisTask(base, manifest)
}

export function classifyCanaryStage(plan: RunPlan, planned: PlannedTask): string {
  if ((planned.node as string) === 'synthesis' || planned.task.task_id.endsWith('-synthesis')) {
    return 'ast-ceo-synthesis'
  }
  if (plan.governor_review.task_id !== null && planned.task.task_id === plan.governor_review.task_id) {
    return 'ast-governor'
  }
  if (planned.task.role === GOVERNOR_ROLE_ID) return 'ast-governor'
  if (planned.node === 'primary') return planned.task.role === 'ceo' ? 'ast-ceo' : 'primary'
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

function artifactEvent(name: string, path: string, sha256: string, description: string): MockEventTemplate {
  return { type: 'artifact', name, path, sha256, description }
}

function skillEvents(manifest: RuntimeManifest, task: PlannedTask): MockEventTemplate[] {
  const skillId = canarySkillForTask(manifest, task)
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

/**
 * Build deterministic MockExecutor scripts keyed by planned task id so the
 * four canary stages produce CEO decision, manager output, Governor review and
 * CEO synthesis artifacts in dependency order.
 */
export function buildCanaryMockScripts(
  manifest: RuntimeManifest,
  plan: RunPlan,
  options: CanaryFlowOptions = {},
): Record<string, MockScript> {
  const governorMode = options.governor ?? 'approve'
  const scripts: Record<string, MockScript> = {}

  for (const planned of plan.tasks) {
    const stage = classifyCanaryStage(plan, planned)
    const events: MockEventTemplate[] = [...skillEvents(manifest, planned)]

    if (options.invalidSkill !== undefined && options.invalidSkill.stage === stage) {
      events.push(
        { type: 'tool', name: 'skill', phase: 'start', input: { skill_id: options.invalidSkill.skillId } },
        { type: 'tool', name: 'skill', phase: 'end', output: { loaded: true, unauthorized: true } },
      )
    }

    if (stage === 'ast-ceo') {
      events.push({ type: 'text', text: '[canary] ast-ceo 输出路由假设、团队与决策约束' })
      const supporting = plan.decision.supporting[0]
      if (supporting !== undefined) {
        events.push({ type: 'delegation', toRole: supporting, summary: 'CEO 向 Manager 分派交付任务并约定证据回传' })
      }
      events.push(
        artifactEvent(
          'ceo-decision.json',
          'out/ceo-decision.json',
          sha256Hex('canary:ceo-decision'),
          'CEO 决策：路由假设、团队与执行约束',
        ),
      )
    } else if (stage === 'manager-output') {
      events.push({ type: 'text', text: '[canary] manager-output 输出技术方案与执行证据' })
      events.push(
        artifactEvent(
          'manager-output.json',
          'out/manager-output.json',
          sha256Hex('canary:manager-output'),
          'Manager（cto）交付物：技术方案与执行证据',
        ),
      )
    } else if (stage === 'ast-governor') {
      const verdict = verdictForMode(governorMode)
      events.push({ type: 'text', text: `[canary] ast-governor 独立复核：decision=${verdict.decision}` })
      if (governorMode !== 'no-evidence') {
        events.push({
          type: 'tool',
          name: GOVERNOR_REVIEW_TOOL_NAME,
          phase: 'end',
          output: verdict,
        })
      }
      if (governorMode !== 'missing-artifact') {
        events.push(
          artifactEvent(
            GOVERNOR_REVIEW_ARTIFACT_NAME,
            'out/governor-review.json',
            sha256Hex(JSON.stringify(verdict)),
            `Governor review: ${verdict.decision}`,
          ),
        )
      }
    } else if (stage === 'ast-ceo-synthesis') {
      events.push({
        type: 'text',
        text:
          governorMode === 'reject'
            ? '[canary] ast-ceo-synthesis 记录 Governor 异议，结论保持待定'
            : '[canary] ast-ceo-synthesis 综合各角色产出与 Governor 复核结论',
      })
      events.push(
        artifactEvent(
          'ceo-synthesis.json',
          'out/ceo-synthesis.json',
          sha256Hex('canary:ceo-synthesis'),
          'CEO 综合结论：基于 Governor 复核决定',
        ),
      )
    } else {
      events.push({ type: 'text', text: `[canary] ${planned.task.role} 完成 ${stage}` })
      events.push(
        artifactEvent(
          `${planned.task.role}-output.json`,
          `out/${planned.task.role}-output.json`,
          sha256Hex(`canary:${planned.task.role}`),
          `${planned.task.role} 交付物`,
        ),
      )
    }

    const fail = options.failStage === stage
    scripts[planned.task.task_id] = {
      events,
      text: fail ? `[canary-mock] ${stage}` : `[canary-mock] ${stage} done`,
      ...(fail
        ? { error: { code: 'AST_EXECUTOR_FAILED', message: `canary scripted failure at ${stage}` } }
        : {}),
    }
  }
  return scripts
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
  readonly routing: {
    readonly intent: string
    readonly primary: string
    readonly supporting: readonly string[]
    readonly teamSize: number
    readonly escalationReason: string | null
    readonly confidence: number
  }
  readonly stages: readonly CanaryStageReport[]
  readonly artifactSequence: readonly string[]
  readonly skills: SkillWhitelistReport
  readonly governor: CanaryGovernorReport
  readonly humanApproval: HumanApprovalFloorReport
  readonly receiptPath: string
  readonly receiptStatus: Receipt['status']
  readonly receipt: Receipt
}

export interface CanaryMockRunResult {
  readonly goal: string
  readonly decision: RoutingDecision
  readonly result: RunResult
  readonly events: readonly ConductorEvent[]
  readonly stages: readonly CanaryStageReport[]
  readonly artifactSequence: readonly string[]
  readonly skillReport: SkillWhitelistReport
  readonly governorReview: GovernorReviewEvaluation
  readonly humanApproval: HumanApprovalFloorReport
}

export interface CanaryMockRunOptions {
  readonly manifest: RuntimeManifest
  readonly workspace: string
  readonly runRoot: string
  readonly goal?: string
  readonly decision?: RoutingDecision
  readonly synthesis?: boolean
  readonly flow?: CanaryFlowOptions
  readonly timeoutMs?: number
}

function buildStageReports(
  plan: RunPlan,
  summary: SchedulerRunSummary,
  skillReport: SkillWhitelistReport,
): CanaryStageReport[] {
  const skillByTask = new Map(skillReport.tasks.map((entry) => [entry.taskId, entry]))
  return plan.tasks.map((planned) => {
    const taskId = planned.task.task_id
    const result = summary.byTaskId[taskId] ?? summary.tasks.find((candidate) => candidate.taskId === taskId)
    const skillEntry = skillByTask.get(taskId)
    const artifacts = result === undefined ? [] : [...new Set(result.artifacts.map((artifact) => artifact.name))]
    return {
      stage: classifyCanaryStage(plan, planned),
      taskId,
      role: planned.task.role,
      node: planned.node as string,
      wave: planned.task.wave,
      status: result?.status ?? 'missing',
      artifacts,
      skillAllowlist: skillEntry?.allowlist ?? [...(planned.task.skill_allowlist ?? [])],
      skillsInvoked: skillEntry?.invoked ?? [],
      allowlistSubsetOfManifest: (skillEntry?.invalidAllowlist.length ?? 0) === 0,
      invokedSkillsAllowed: (skillEntry?.invalidInvocations.length ?? 0) === 0,
    }
  })
}

function artifactSequenceOf(events: readonly ConductorEvent[]): string[] {
  const sequence: string[] = []
  for (const event of events) {
    if (event.type === 'artifact') sequence.push(event.name)
  }
  return sequence
}

function makeMockRunResult(
  manifest: RuntimeManifest,
  goal: string,
  decision: RoutingDecision,
  result: RunResult,
  events: readonly ConductorEvent[],
): CanaryMockRunResult {
  const skillReport = evaluateSkillWhitelist(manifest, result.plan, result.summary)
  const stages = buildStageReports(result.plan, result.summary, skillReport)
  const governorReview = evaluateGovernorReview(result.plan, result.summary)
  const humanApproval = evaluateHumanApprovalFloor(manifest)
  return {
    goal,
    decision,
    result,
    events,
    stages,
    artifactSequence: artifactSequenceOf(events),
    skillReport,
    governorReview,
    humanApproval,
  }
}

/**
 * Execute the mock canary flow against an injected manifest/workspace/runRoot.
 * Exported so e2e tests can run variants (Governor reject, missing evidence,
 * task failure, unauthorized skill) through the real Conductor API.
 */
export async function executeCanaryMock(options: CanaryMockRunOptions): Promise<CanaryMockRunResult> {
  const goal = options.goal ?? CANARY_GOAL
  const synthesis = options.synthesis !== false
  const decision = options.decision ?? buildCanaryDecision(options.manifest, goal)
  const preview =
    synthesis
      ? previewCanaryPlan(options.manifest, decision, goal)
      : assembleTeam({
          manifest: options.manifest,
          decision,
          goal,
          runId: 'run-canary-preview',
          policyHash: options.manifest.sources.policy_hash,
        })
  const scripts = buildCanaryMockScripts(options.manifest, preview, options.flow ?? {})
  const executor = new MockExecutor({
    id: 'canary-mock',
    scripts,
    defaultScript: { text: '[canary-mock] done' },
  })
  const router: ConductorRouter = { route: () => Promise.resolve(decision) }
  const conductor = createConductor({
    manifest: options.manifest,
    router,
    executor,
    runRoot: options.runRoot,
    workspace: options.workspace,
  })
  const events: ConductorEvent[] = []
  const handle = conductor.submit({
    goal,
    workspace: options.workspace,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(synthesis ? { synthesis: true } : {}),
  })
  for await (const event of handle.events) events.push(event)
  const result = await handle.result
  return makeMockRunResult(options.manifest, goal, decision, result, events)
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

function buildCanaryReport(input: {
  readonly mode: 'mock' | 'live'
  readonly goal: string
  readonly manifest: RuntimeManifest
  readonly result: RunResult
  readonly events: readonly ConductorEvent[]
  readonly receiptPath: string
  readonly home: string
}): CanaryReport {
  const { mode, goal, manifest, result, events, receiptPath, home } = input
  const receipt = validateReceipt(result.receipt)
  const skillReport = evaluateSkillWhitelist(manifest, result.plan, result.summary)
  const stages = buildStageReports(result.plan, result.summary, skillReport)
  const governorReview = evaluateGovernorReview(result.plan, result.summary)
  const humanApproval = evaluateHumanApprovalFloor(manifest)
  const governor: CanaryGovernorReport = {
    decision: receipt.governor?.decision ?? governorReview.effectiveDecision,
    ...(receipt.governor?.reviewer !== undefined ? { reviewer: receipt.governor.reviewer } : {}),
    ...(receipt.governor?.rationale !== undefined ? { rationale: receipt.governor.rationale } : {}),
    approved: governorReview.approved,
    effectiveDecision: governorReview.effectiveDecision,
    artifactPresent: governorReview.artifactPresent,
    reviewChecks: governorReview.verdict?.checks ?? [],
    reviewedArtifacts: governorReview.verdict?.reviewedArtifacts ?? [],
  }
  return {
    ok: true,
    mode,
    goal,
    runId: result.runId,
    manifest: {
      contractHash: manifest.contract_hash,
      sourceCommit: manifest.source.commit,
      roleCount: manifest.roles.length,
      skillCount: manifest.skills.length,
    },
    contractHash: result.receipt.contract_hash,
    sourceCommit: manifest.source.commit,
    routing: {
      intent: result.routing.intent,
      primary: result.routing.primary,
      supporting: [...result.routing.supporting],
      teamSize: result.routing.team_size,
      escalationReason: result.routing.escalation_reason,
      confidence: result.routing.confidence,
    },
    stages,
    artifactSequence: artifactSequenceOf(events),
    skills: skillReport,
    governor,
    humanApproval,
    receiptPath: redactHome(receiptPath, home),
    receiptStatus: receipt.status,
    receipt,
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
    `route: primary=${report.routing.primary} supporting=${report.routing.supporting.join(',') || '(none)'} team_size=${report.routing.teamSize}`,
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
  lines.push(`runId: ${report.runId}`)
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

    let goal = CANARY_GOAL
    let result: RunResult
    let events: ConductorEvent[] = []

    if (mode === 'mock') {
      const run = await executeCanaryMock({
        manifest: context.manifest,
        workspace: context.effectiveWorkspace,
        runRoot,
      })
      goal = run.goal
      result = run.result
      events = [...run.events]
    } else {
      // Fail loudly before any network request when config/credentials are absent.
      const loaded = loadAstModelConfig({
        cwd: context.effectiveWorkspace,
        home,
        env,
        requireCredentials: true,
      })
      const modelConfig = loaded.config
      const llm = createChatClient({
        baseURL: modelConfig.baseURL,
        apiKeyEnv: modelConfig.apiKeyEnv,
        defaultModel: modelConfig.defaultModel,
        ...(modelConfig.roleModels !== undefined ? { roleModels: { ...modelConfig.roleModels } } : {}),
        ...(modelConfig.timeoutMs !== undefined ? { timeoutMs: modelConfig.timeoutMs } : {}),
        env,
      })
      const executor = new DshExecutor({
        manifest: context.manifest,
        profile: context.projectConfig?.execution.profile ?? 'ast-conductor',
        modelConfig,
        env,
      })
      const conductor = createConductor({
        manifest: context.manifest,
        llm,
        executor,
        runRoot,
        workspace: context.effectiveWorkspace,
        model: modelConfig.defaultModel,
      })
      const handle = conductor.submit({
        goal: CANARY_GOAL,
        workspace: context.effectiveWorkspace,
        synthesis: true,
      })
      for await (const event of handle.events) events.push(event)
      result = await handle.result
    }

    const receiptPath = resolve(runRoot, result.runId, 'receipt.json')
    const report = buildCanaryReport({
      mode,
      goal,
      manifest: context.manifest,
      result,
      events,
      receiptPath,
      home,
    })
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
