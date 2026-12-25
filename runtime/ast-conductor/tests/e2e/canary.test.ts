import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { validateReceipt, type ConductorReceipt } from '../../packages/conductor/src/run/receipt.js'
import {
  CANARY_GOAL,
  CANARY_STAGES,
  executeCanaryMock,
  loadCanaryContext,
  previewCanaryPlan,
  runCanary,
  type CanaryDelegateArgs,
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

const nativeFetch = globalThis.fetch.bind(globalThis)

function forbidNetwork(): void {
  vi.stubGlobal('fetch', (input: unknown, init?: unknown) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url: string }).url
    // ast_delegate reaches the per-chat loopback MCP DelegateServer; external network stays forbidden.
    if (raw.startsWith('http://127.0.0.1:')) {
      return (nativeFetch as (request: unknown, init?: unknown) => Promise<Response>)(input, init)
    }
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

describe('AST Conductor canary (CEO chatTurn -> ast_delegate -> Governor, mock offline)', () => {
  it('runs CEO -> manager-output -> Governor -> CEO synthesis and emits a verified child receipt', async () => {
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

    // Parent CEO turn delegated via ast_delegate and synthesized the final answer.
    expect(report.turn.agent).toBe('ceo')
    expect(report.turn.status).toBe('succeeded')
    expect(report.turn.children).toEqual([report.runId])
    expect(report.turn.text).toContain('ast-ceo-synthesis')
    expect(report.turn.receiptStatus).toBe('pending')
    expect(report.runId).not.toBe(report.turn.runId)
    expect(existsSync(report.turn.receiptPath)).toBe(true)
    expect(report.delegation).toMatchObject({
      childRunId: report.runId,
      primary: 'cto',
      supporting: [],
      teamSize: 1,
      status: 'succeeded',
      receiptStatus: 'verified',
    })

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

    // Skill whitelist: each child task allowlist and observed skill call stays within its role manifest whitelist.
    expect(report.skills.passed).toBe(true)
    expect(report.skills.tasks).toHaveLength(2)
    for (const stage of report.stages.filter((item) => item.node === 'primary' || item.node === 'governor_review')) {
      const allowed = roleAllowedSkills(manifest, stage.role)
      expect(stage.allowlistSubsetOfManifest).toBe(true)
      expect(stage.invokedSkillsAllowed).toBe(true)
      expect(stage.skillAllowlist.length).toBeGreaterThan(0)
      expect(stage.skillAllowlist.every((skillId) => allowed.has(skillId))).toBe(true)
      expect(stage.skillsInvoked.length).toBeGreaterThan(0)
      expect(stage.skillsInvoked.every((skillId) => stage.skillAllowlist.includes(skillId))).toBe(true)
    }
    for (const stage of report.stages.filter((item) => item.node === 'chat-turn' || item.node === 'synthesis')) {
      expect(stage.skillAllowlist).toEqual([])
      expect(stage.skillsInvoked).toEqual([])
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
    expect(report.governor.reviewedArtifacts).toEqual(['manager-output.json'])
    expect(report.humanApproval.passed).toBe(true)
    expect(report.humanApproval.floor).toEqual(
      expect.arrayContaining(['publish', 'deploy', 'payment', 'live-trade']),
    )

    // Child receipt is persisted, schema-valid and legitimately verified.
    expect(report.receiptStatus).toBe('verified')
    const receipt = validateReceipt(report.receipt) as ConductorReceipt
    expect(receipt.status).toBe('verified')
    expect(receipt.run_id).toBe(report.runId)
    expect(receipt.parent_run_id).toBe(report.turn.runId)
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
    expect(receipt.agents_invoked).toEqual(expect.arrayContaining(['cto', 'governor']))
    expect(receipt.skills_invoked.length).toBeGreaterThan(0)
    const manifestSkillSha = new Map(manifest.skills.map((skill) => [skill.id, skill.sha256]))
    for (const ref of receipt.skills_invoked) {
      expect(manifestSkillSha.get(ref.skill_id)).toBe(ref.sha256)
    }
    expect(receipt.artifacts.map((artifact) => artifact.name)).toEqual(
      expect.arrayContaining(['manager-output.json', 'governor-review.json']),
    )

    expect(report.receiptPath.endsWith(join(report.runId, 'receipt.json'))).toBe(true)
    expect(existsSync(report.receiptPath)).toBe(true)
    expect(existsSync(join(runsDir, report.runId, 'events.jsonl'))).toBe(true)
    const stored = validateReceipt(JSON.parse(readFileSync(report.receiptPath, 'utf8')) as unknown)
    expect(stored).toEqual(receipt)

    // The parent turn receipt links to the child run and records CEO lineage.
    const turnReceipt = validateReceipt(JSON.parse(readFileSync(report.turn.receiptPath, 'utf8')) as unknown) as ConductorReceipt
    expect(turnReceipt.run_id).toBe(report.turn.runId)
    expect(turnReceipt.children).toEqual([report.runId])
    expect(turnReceipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto', 'governor']))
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
    expect(out).toContain('turn: agent=ceo status=succeeded')
    expect(out).toContain('delegation: primary=cto')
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

    expect(run.turn.status).toBe('succeeded')
    expect(run.turn.text).toContain('Governor 异议')
    const receipt = validateReceipt(run.receipt)
    expect(receipt.status).toBe('pending')
    expect(receipt.status).not.toBe('verified')
    expect(receipt.governor).toMatchObject({ decision: 'reject', reviewer: 'governor' })
    expect(receipt.governor?.rationale).toContain('拒绝放行')
    const approvalCheck = receipt.verification?.checks.find((check) => check.name === 'governor_review_approved')
    expect(approvalCheck?.passed).toBe(false)
    expect(run.governorReview.effectiveDecision).toBe('reject')
    expect(run.governorReview.approved).toBe(false)
    // Synthesis still ran after the review, but the rejection stays on the receipt.
    const stages = run.stages.map((stage) => stage.stage)
    expect(stages).toEqual([...CANARY_STAGES])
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
      const receipt = validateReceipt(run.receipt)
      expect(receipt.status).toBe('pending')
      expect(receipt.status).not.toBe('verified')
      expect(receipt.governor?.decision).toBe('pending')
      const approvalCheck = receipt.verification?.checks.find((check) => check.name === 'governor_review_approved')
      expect(approvalCheck?.passed).toBe(false)
      expect(`${approvalCheck?.detail ?? ''}`).toMatch(testCase.expectedDetail)
      expect(run.governorReview.approved).toBe(false)
    }
  })

  it('keeps a pending receipt (never verified) when the delegated plan has no Governor task', async () => {
    forbidNetwork()
    const root = tempRoot()
    const workspace = join(root, 'plain-workspace')
    mkdirSync(workspace, { recursive: true })
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), workspace, packageRoot })
    const manifest = context.manifest
    expect(manifest.roles.some((role) => role.id === 'governor')).toBe(true)

    const goal = '整理内部技术文档结构并给出简洁说明'
    const delegateArgs: CanaryDelegateArgs = {
      brief: goal,
      primary: 'cto',
      supporting: [],
      intent: '技术文档整理',
    }
    const preview = previewCanaryPlan(manifest, delegateArgs, goal)
    expect(preview.plan.governor_review.required).toBe(false)
    expect(preview.plan.tasks.some((planned) => planned.task.role === 'governor')).toBe(false)

    const run = await executeCanaryMock({
      manifest,
      workspace,
      runRoot: join(root, 'runs'),
      goal,
      delegateArgs,
    })
    expect(run.turn.status).toBe('succeeded')
    expect(run.receipt.status).toBe('pending')
    expect(run.receipt.governor).toBeUndefined()
    expect(run.receipt.verification).toBeUndefined()
    expect(validateReceipt(run.receipt)).toEqual(run.receipt)
    expect(run.stages.map((stage) => stage.stage)).toEqual(['ast-ceo', 'manager-output', 'ast-ceo-synthesis'])
  })

  it('returns a scripted child failure inside the tool result while the CEO turn stays alive', async () => {
    forbidNetwork()
    const root = tempRoot()
    const context = loadCanaryContext({ cwd: root, home: join(root, 'home'), packageRoot })
    const manifest = context.manifest
    const run = await executeCanaryMock({
      manifest,
      workspace: context.effectiveWorkspace,
      runRoot: join(root, 'runs'),
      flow: { failStage: 'manager-output' },
    })

    expect(run.turn.status).toBe('succeeded')
    expect(run.outcomes).toHaveLength(1)
    expect(run.outcomes[0]?.isError).toBe(true)
    expect(run.outcomes[0]?.structured).toMatchObject({
      ok: false,
      status: 'failed',
      failure: { code: 'AST_EXECUTOR_FAILED', message: 'canary scripted failure at manager-output' },
    })
    const receipt = validateReceipt(run.receipt) as ConductorReceipt
    expect(receipt.status).toBe('failed')
    expect(receipt.run_id).toMatch(/^run-/)
    expect(receipt.parent_run_id).toBe(run.turn.runId)
    expect(receipt.error).toEqual({
      code: 'AST_EXECUTOR_FAILED',
      message: 'canary scripted failure at manager-output',
    })
    expect(validateReceipt(receipt)).toEqual(receipt)

    const managerStage = run.stages.find((stage) => stage.stage === 'manager-output')
    expect(managerStage?.status).toBe('failed')
    expect(run.stages.find((stage) => stage.stage === 'ast-ceo-synthesis')?.status).toBe('succeeded')
    expect(run.childEvents.some((event) => event.type === 'error')).toBe(true)
    expect(run.childEvents[run.childEvents.length - 1]).toMatchObject({
      type: 'receipt',
      state: 'failed',
      receipt,
    })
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

    expect(run.turn.status).toBe('succeeded')
    expect(run.skillReport.passed).toBe(false)
    const ctoReport = run.skillReport.tasks.find((task) => task.role === 'cto')
    expect(ctoReport?.passed).toBe(false)
    expect(ctoReport?.invalidInvocations).toContain('executive-decision-system')

    const receipt = validateReceipt(run.receipt)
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
