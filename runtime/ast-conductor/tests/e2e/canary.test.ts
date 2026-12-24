import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateReceipt, validateRuntimeManifest, type RoutingDecision } from '@ast/contracts'
import { createConductor, type ConductorEvent, type ConductorRunError } from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import {
  CANARY_GOAL,
  CANARY_STAGES,
  buildCanaryDecision,
  buildCanaryMockScripts,
  executeCanaryMock,
  loadCanaryContext,
  previewCanaryPlan,
  runCanary,
  type CanaryFlowOptions,
  type CanaryIo,
  type CanaryReport,
} from '../../scripts/canary.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const tempDirs: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-canary-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function captureIo(): { io: CanaryIo; stdout: () => string; stderr: () => string } {
  let out = ''
  let err = ''
  return {
    io: {
      writeStdout: (text) => {
        out += text
      },
      writeStderr: (text) => {
        err += text
      },
    },
    stdout: () => out,
    stderr: () => err,
  }
}

function forbidNetwork(): void {
  vi.stubGlobal('fetch', () => {
    throw new Error('network access is forbidden in canary tests')
  })
}

function roleAllowedSkills(
  manifest: ReturnType<typeof loadCanaryContext>['manifest'],
  roleId: string,
): Set<string> {
  const role = manifest.roles.find((candidate) => candidate.id === roleId)
  if (role === undefined) return new Set()
  return new Set([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
}

describe('AST Conductor canary (mock, offline)', () => {
  it('runs ast-ceo -> manager-output -> ast-governor -> ast-ceo-synthesis and emits a verified receipt', async () => {
    forbidNetwork()
    const root = tempRoot()
    const runsDir = join(root, 'runs')
    const home = join(root, 'home')
    const capture = captureIo()

    const code = await runCanary(['--mock', '--json', '--runs-dir', runsDir], { cwd: root, home, env: {} }, capture.io)

    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    const stdout = capture.stdout()
    expect(stdout).not.toMatch(/\u001b\[/)
    expect(stdout).not.toContain(home)
    const report = JSON.parse(stdout) as CanaryReport

    expect(report.ok).toBe(true)
    expect(report.mode).toBe('mock')
    expect(report.goal).toBe(CANARY_GOAL)

    // Stage order, roles, waves and artifact sequence follow the required flow.
    expect(report.stages.map((stage) => stage.stage)).toEqual([...CANARY_STAGES])
    expect(report.stages.map((stage) => stage.role)).toEqual(['ceo', 'cto', 'governor', 'ceo'])
    expect(report.stages.map((stage) => stage.status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded',
    ])
    expect(report.stages.map((stage) => stage.wave)).toEqual([0, 1, 2, 3])
    expect(report.artifactSequence).toEqual([
      'ceo-decision.json',
      'manager-output.json',
      'governor-review.json',
      'ceo-synthesis.json',
    ])

    // Manifest binding (includes examples/project-overlay effective roles/skills/hash).
    const context = loadCanaryContext({ cwd: root, home, packageRoot })
    const manifest = context.manifest
    expect(validateRuntimeManifest(manifest).contract_hash).toBe(manifest.contract_hash)
    expect(report.manifest.contractHash).toBe(manifest.contract_hash)
    expect(report.manifest.sourceCommit).toBe(manifest.source.commit)
    expect(report.manifest.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(report.manifest.roleCount).toBe(15)
    expect(report.manifest.skillCount).toBe(881)

    // Skill whitelist: each task allowlist and observed skill call stays within its role manifest whitelist.
    expect(report.skills.passed).toBe(true)
    expect(report.skills.tasks).toHaveLength(4)
    for (const stage of report.stages) {
      const allowed = roleAllowedSkills(manifest, stage.role)
      expect(stage.allowlistSubsetOfManifest).toBe(true)
      expect(stage.invokedSkillsAllowed).toBe(true)
      expect(stage.skillAllowlist.length).toBeGreaterThan(0)
      expect(stage.skillAllowlist.every((skillId) => allowed.has(skillId))).toBe(true)
      expect(stage.skillsInvoked.length).toBeGreaterThan(0)
      expect(stage.skillsInvoked.every((skillId) => stage.skillAllowlist.includes(skillId))).toBe(true)
    }

    // Governor decision and human approval floor recorded on the report.
    expect(report.governor.decision).toBe('approve')
    expect(report.governor.reviewer).toBe('governor')
    expect(report.governor.approved).toBe(true)
    expect(report.governor.effectiveDecision).toBe('approve')
    expect(report.governor.artifactPresent).toBe(true)
    expect(report.governor.rationale).toBeTruthy()
    expect(report.governor.reviewChecks.length).toBeGreaterThan(0)
    expect(report.governor.reviewChecks.every((check) => check.passed)).toBe(true)
    expect(report.governor.reviewedArtifacts).toEqual(
      expect.arrayContaining(['ceo-decision.json', 'manager-output.json']),
    )
    expect(report.humanApproval.passed).toBe(true)
    expect(report.humanApproval.floor).toEqual(
      expect.arrayContaining(['publish', 'deploy', 'payment', 'live-trade']),
    )

    // Receipt is persisted, schema-valid and legitimately verified.
    expect(report.receiptStatus).toBe('verified')
    const receipt = validateReceipt(report.receipt)
    expect(receipt.status).toBe('verified')
    expect(receipt.run_id).toBe(report.runId)
    expect(receipt.contract_hash).toBe(manifest.contract_hash)
    expect(receipt.policy_hash).toBe(manifest.sources.policy_hash)
    expect(receipt.governor).toMatchObject({ decision: 'approve', reviewer: 'governor' })
    expect(receipt.governor?.rationale).toBeTruthy()
    expect(receipt.verification?.verified_by).toBe('governor')
    const checkNames = receipt.verification?.checks.map((check) => check.name) ?? []
    expect(checkNames).toEqual(
      expect.arrayContaining([
        'tasks_succeeded',
        'governor_review_present',
        'governor_review_succeeded',
        'governor_review_approved',
        'skill_allowlist_enforced',
        'human_approval_floor_intact',
        'contract_binding',
      ]),
    )
    expect(receipt.verification?.checks.every((check) => check.passed)).toBe(true)
    const bindingCheck = receipt.verification?.checks.find((check) => check.name === 'contract_binding')
    expect(bindingCheck?.detail).toContain(manifest.contract_hash)
    expect(bindingCheck?.detail).toContain(manifest.source.commit)
    expect(receipt.evidence.length).toBeGreaterThanOrEqual(5)
    expect(receipt.evidence.some((item) => item.kind === 'review')).toBe(true)
    expect(receipt.evidence.some((item) => item.kind === 'file' && item.ref === manifest.source.commit)).toBe(true)
    expect(receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto', 'governor']))
    expect(receipt.skills_invoked.length).toBeGreaterThan(0)
    const manifestSkillSha = new Map(manifest.skills.map((skill) => [skill.id, skill.sha256]))
    for (const ref of receipt.skills_invoked) {
      expect(manifestSkillSha.get(ref.skill_id)).toBe(ref.sha256)
    }
    expect(receipt.artifacts.map((artifact) => artifact.name)).toEqual(
      expect.arrayContaining([
        'ceo-decision.json',
        'manager-output.json',
        'governor-review.json',
        'ceo-synthesis.json',
      ]),
    )

    expect(report.receiptPath.endsWith(join(report.runId, 'receipt.json'))).toBe(true)
    expect(existsSync(report.receiptPath)).toBe(true)
    expect(existsSync(join(runsDir, report.runId, 'events.jsonl'))).toBe(true)
    const stored = validateReceipt(JSON.parse(readFileSync(report.receiptPath, 'utf8')) as unknown)
    expect(stored).toEqual(receipt)
  })

  it('prints a plain-text canary summary with stages, skills, governor and verified status', async () => {
    forbidNetwork()
    const root = tempRoot()
    const runsDir = join(root, 'runs')
    const home = join(root, 'home')
    const capture = captureIo()

    const code = await runCanary(['--mock', '--runs-dir', runsDir], { cwd: root, home, env: {} }, capture.io)

    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    const out = capture.stdout()
    expect(out).not.toMatch(/\u001b\[/)
    expect(out).not.toContain(home)
    expect(out).toContain('stages:')
    for (const stage of CANARY_STAGES) expect(out).toContain(stage)
    expect(out).toContain('skills whitelist: PASS')
    expect(out).toContain('governor: decision=approve')
    expect(out).toContain('human approval floor: INTACT')
    expect(out).toContain('status=verified')
    expect(out).toContain('note: mock 模式未调用网络')
  })

  it('does not verify when Governor rejects, recording the rejection and keeping the receipt pending', async () => {
    forbidNetwork()
    const root = tempRoot()
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), packageRoot })
    const run = await executeCanaryMock({
      manifest: context.manifest,
      workspace: context.effectiveWorkspace,
      runRoot: join(root, 'runs'),
      flow: { governor: 'reject' },
    })

    expect(run.result.summary.status).toBe('succeeded')
    const receipt = validateReceipt(run.result.receipt)
    expect(receipt.status).toBe('pending')
    expect(receipt.status).not.toBe('verified')
    expect(receipt.governor).toMatchObject({ decision: 'reject', reviewer: 'governor' })
    expect(receipt.governor?.rationale).toContain('拒绝放行')
    const approvalCheck = receipt.verification?.checks.find((check) => check.name === 'governor_review_approved')
    expect(approvalCheck?.passed).toBe(false)
    expect(run.governorReview.effectiveDecision).toBe('reject')
    expect(run.governorReview.approved).toBe(false)
    // Synthesis still ran after the review, but the rejection stays on the receipt.
    expect(run.stages[run.stages.length - 1]?.stage).toBe('ast-ceo-synthesis')
    expect(run.stages[run.stages.length - 1]?.status).toBe('succeeded')
  })

  it('does not verify without structured Governor evidence (missing tool verdict or artifact)', async () => {
    forbidNetwork()
    const root = tempRoot()
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), packageRoot })

    const cases: Array<{ flow: CanaryFlowOptions; expectedDetail: RegExp }> = [
      { flow: { governor: 'no-evidence' }, expectedDetail: /governor\.review/ },
      { flow: { governor: 'missing-artifact' }, expectedDetail: /governor-review\.json/ },
      { flow: { governor: 'failed-check' }, expectedDetail: /failed checks/ },
    ]
    for (const [index, testCase] of cases.entries()) {
      const run = await executeCanaryMock({
        manifest: context.manifest,
        workspace: context.effectiveWorkspace,
        runRoot: join(root, `runs-${index}`),
        flow: testCase.flow,
      })
      const receipt = validateReceipt(run.result.receipt)
      expect(receipt.status).toBe('pending')
      expect(receipt.status).not.toBe('verified')
      expect(receipt.governor?.decision).toBe('pending')
      const approvalCheck = receipt.verification?.checks.find((check) => check.name === 'governor_review_approved')
      expect(approvalCheck?.passed).toBe(false)
      expect(`${approvalCheck?.detail ?? ''}`).toMatch(testCase.expectedDetail)
      expect(run.governorReview.approved).toBe(false)
    }
  })

  it('keeps a pending receipt (never verified) when the plan has no Governor task', async () => {
    forbidNetwork()
    const root = tempRoot()
    const workspace = join(root, 'plain-workspace')
    mkdirSync(workspace, { recursive: true })
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), workspace, packageRoot })
    const manifest = context.manifest
    expect(manifest.roles.some((role) => role.id === 'governor')).toBe(true)

    const decision: RoutingDecision = {
      schemaVersion: 1,
      intent: 'internal technical documentation',
      primary: 'cto',
      supporting: [],
      team_size: 1,
      escalation_reason: null,
      confidence: 0.92,
      assumption: null,
      policy_hash: manifest.sources.policy_hash,
    }
    const executor = new MockExecutor({
      scripts: { cto: { events: [{ type: 'text', text: '[mock] cto' }], text: 'done' } },
    })
    const conductor = createConductor({
      manifest,
      router: { route: () => Promise.resolve(decision) },
      executor,
      runRoot: join(root, 'runs'),
      workspace,
    })

    const result = await conductor.run({ goal: '整理内部技术文档结构' })
    expect(result.plan.governor_review.required).toBe(false)
    expect(result.plan.tasks.some((planned) => planned.task.role === 'governor')).toBe(false)
    expect(result.receipt.status).toBe('pending')
    expect(result.receipt.governor).toBeUndefined()
    expect(result.receipt.verification).toBeUndefined()
    expect(validateReceipt(result.receipt)).toEqual(result.receipt)
  })

  it('fails the run with a failed receipt when a canary task fails', async () => {
    forbidNetwork()
    const root = tempRoot()
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), packageRoot })
    const manifest = context.manifest
    const decision = buildCanaryDecision(manifest)
    const planPreview = previewCanaryPlan(manifest, decision, CANARY_GOAL)
    const scripts = buildCanaryMockScripts(manifest, planPreview, { failStage: 'manager-output' })
    const executor = new MockExecutor({ scripts })
    const conductor = createConductor({
      manifest,
      router: { route: () => Promise.resolve(decision) },
      executor,
      runRoot: join(root, 'runs'),
      workspace: context.effectiveWorkspace,
    })

    let caught: unknown
    try {
      await conductor.run({ goal: CANARY_GOAL, workspace: context.effectiveWorkspace, synthesis: true })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const failure = caught as ConductorRunError
    expect(failure.code).toBe('AST_EXECUTOR_FAILED')
    expect(failure.runId).toMatch(/^run-/)
    expect(failure.receipt?.status).toBe('failed')
    expect(failure.receipt?.error).toEqual({
      code: 'AST_EXECUTOR_FAILED',
      message: 'canary scripted failure at manager-output',
    })
    expect(validateReceipt(failure.receipt)).toEqual(failure.receipt)

    const events: ConductorEvent[] = []
    for await (const event of conductor.events(failure.runId)) events.push(event)
    expect(events.some((event) => event.type === 'error')).toBe(true)
    expect(events[events.length - 1]).toMatchObject({
      type: 'receipt',
      state: 'failed',
      receipt: failure.receipt,
    })
    expect(await conductor.listSessions()).toEqual([
      expect.objectContaining({ run_id: failure.runId, state: 'failed', receipt_status: 'failed' }),
    ])
  })

  it('withholds verified when an unauthorized skill call is observed during the canary', async () => {
    forbidNetwork()
    const root = tempRoot()
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), packageRoot })
    const manifest = context.manifest
    const ctoAllowed = roleAllowedSkills(manifest, 'cto')
    // executive-decision-system is a CEO skill, absent from CTO's manifest whitelist.
    expect(manifest.skills.some((skill) => skill.id === 'executive-decision-system')).toBe(true)
    expect(ctoAllowed.has('executive-decision-system')).toBe(false)

    const run = await executeCanaryMock({
      manifest,
      workspace: context.effectiveWorkspace,
      runRoot: join(root, 'runs'),
      flow: { invalidSkill: { stage: 'manager-output', skillId: 'executive-decision-system' } },
    })

    expect(run.result.summary.status).toBe('succeeded')
    expect(run.skillReport.passed).toBe(false)
    const ctoReport = run.skillReport.tasks.find((task) => task.role === 'cto')
    expect(ctoReport?.passed).toBe(false)
    expect(ctoReport?.invalidInvocations).toContain('executive-decision-system')

    const receipt = validateReceipt(run.result.receipt)
    expect(receipt.status).toBe('pending')
    const skillCheck = receipt.verification?.checks.find((check) => check.name === 'skill_allowlist_enforced')
    expect(skillCheck?.passed).toBe(false)
    expect(skillCheck?.detail).toContain('executive-decision-system')
  })

  it('fails loudly in --live mode without model config or credentials and makes no network call', async () => {
    forbidNetwork()
    const root = tempRoot()
    const workspace = join(root, 'workspace')
    const home = join(root, 'home')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(home, { recursive: true })

    const captureJson = captureIo()
    const codeJson = await runCanary(
      ['--live', '--json', '--runs-dir', join(root, 'runs-1'), '--workspace', workspace],
      { cwd: root, home, env: {} },
      captureJson.io,
    )
    expect(codeJson).toBe(1)
    expect(captureJson.stderr()).toBe('')
    const parsed = JSON.parse(captureJson.stdout()) as {
      ok: boolean
      mode: string
      error: { code: string; message: string }
    }
    expect(parsed.ok).toBe(false)
    expect(parsed.mode).toBe('live')
    expect(parsed.error.code).toBe('AST_CONFIG_MISSING')
    expect(parsed.error.message).toContain('模型配置')
    expect(captureJson.stdout()).not.toContain(home)

    // Config present but credential env var missing -> AST_MISSING_CREDENTIAL, still no fetch.
    mkdirSync(join(workspace, '.ast'), { recursive: true })
    writeFileSync(
      join(workspace, '.ast', 'config.json'),
      `${JSON.stringify({
        models: {
          baseURL: 'https://relay.invalid/v1',
          apiKeyEnv: 'CANARY_TEST_KEY',
          defaultModel: 'canary-model',
        },
      })}\n`,
      'utf8',
    )
    const capturePlain = captureIo()
    const codePlain = await runCanary(
      ['--live', '--runs-dir', join(root, 'runs-2'), '--workspace', workspace],
      { cwd: root, home, env: {} },
      capturePlain.io,
    )
    expect(codePlain).toBe(1)
    expect(capturePlain.stdout()).toBe('')
    expect(capturePlain.stderr()).toContain('AST_MISSING_CREDENTIAL')
    expect(capturePlain.stderr()).toContain('CANARY_TEST_KEY')
    expect(capturePlain.stderr()).not.toContain(home)
  })
})
