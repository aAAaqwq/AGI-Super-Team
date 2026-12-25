import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RoutingDecisionSchema,
  parseRuntimeManifest,
  validateRoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import { createConductor, type Conductor } from '../../packages/conductor/src/index.js'
import { validateAstDelegateArguments } from '../../packages/conductor/src/delegate/schema.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import {
  EVAL_CATEGORIES,
  EVAL_ESCALATIONS,
  acceptableDelegationPrimaries,
  acceptablePrimaries,
  computeFixtureStats,
  evaluateDelegateArgs,
  evaluateFixtureWithMockCeo,
  expectsDirectAnswer,
  isEvalCase,
  loadEvalCases,
  mockCeoActionForFixture,
  type EvalCase,
} from '../../scripts/delegation-eval.js'
import { callAstDelegate, createFakeDshRuntime } from '../helpers/fake-dsh.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(testDir, '..', '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const fixturesPath = resolve(packageRoot, 'tests', 'fixtures', 'routing', 'cases.json')

const manifest: RuntimeManifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
const rawFixture: unknown = JSON.parse(readFileSync(fixturesPath, 'utf8'))
const rawList: unknown[] = Array.isArray(rawFixture) ? rawFixture : []
const cases: EvalCase[] = loadEvalCases(fixturesPath)

const roleIds = new Set(manifest.roles.map((role) => role.id))
const maxTeamSize = Math.min(manifest.hierarchy.recommended_max_threads, manifest.roles.length)

const tempDirs: string[] = []
const conductors: Conductor[] = []
const modelConfig = { baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE', defaultModel: 'fake' }

afterEach(async () => {
  for (const conductor of conductors.splice(0)) await conductor.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeChatHarness() {
  const runtime = createFakeDshRuntime()
  const workspace = tempDir('ast-delegation-eval-ws-')
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot: join(tempDir('ast-delegation-eval-runs-'), 'runs'),
    workspace,
    chat: {
      dsh: { modelConfig, sessionFactory: runtime.factory, initProfile: false },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { conductor, runtime, workspace }
}

function fixture(id: string): EvalCase {
  const found = cases.find((c) => c.id === id)
  if (found === undefined) throw new Error(`missing fixture ${id}`)
  return found
}

// ---------------------------------------------------------------------------
// Fixture hygiene
// ---------------------------------------------------------------------------

describe('delegation fixture hygiene', () => {
  it('has at least 30 well-formed cases with unique ids and non-empty goals', () => {
    expect(Array.isArray(rawFixture)).toBe(true)
    expect(cases.length).toBe(rawList.length)
    expect(cases.length).toBeGreaterThanOrEqual(30)
    const ids = cases.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    const goals = cases.map((c) => c.goal.trim())
    expect(new Set(goals).size).toBe(goals.length)
    for (const c of cases) {
      expect(c.id.trim().length).toBeGreaterThan(0)
      expect(c.goal.trim().length).toBeGreaterThan(0)
      expect(c.notes.trim().length).toBeGreaterThan(0)
    }
    expect(rawList.every(isEvalCase)).toBe(true)
  })

  it('covers every category with a balanced distribution and includes simple single-step tasks', () => {
    for (const category of EVAL_CATEGORIES) {
      const count = cases.filter((c) => c.category === category).length
      expect(count, `category ${category} should have at least 3 cases`).toBeGreaterThanOrEqual(3)
    }
    const singleDomain = cases.filter((c) => c.category === 'single-domain')
    expect(singleDomain.length).toBeGreaterThanOrEqual(12)
    const simpleCases = cases.filter((c) => c.simple === true)
    expect(simpleCases.length).toBeGreaterThanOrEqual(4)
    for (const c of simpleCases) {
      expect(c.category, `${c.id}: simple task should be single-domain`).toBe('single-domain')
      expect(c.team_size_range, `${c.id}: simple task must stay single role`).toEqual([1, 1])
      expect(c.expect_escalation, `${c.id}: simple task must not escalate`).toBe(false)
    }
  })

  it('uses only manifest role ids and covers all 14 roles', () => {
    for (const c of cases) {
      const acceptable = acceptablePrimaries(c)
      expect(acceptable.length, `${c.id}: acceptable primaries`).toBeGreaterThan(0)
      for (const id of acceptable) {
        expect(roleIds.has(id), `${c.id}: unknown role "${id}"`).toBe(true)
      }
      if (c.expected_primary !== undefined) {
        expect(roleIds.has(c.expected_primary), `${c.id}: unknown expected_primary "${c.expected_primary}"`).toBe(true)
        expect(acceptable, `${c.id}: expected_primary must be acceptable`).toContain(c.expected_primary)
      }
    }
    const covered = new Set(cases.flatMap((c) => acceptablePrimaries(c)))
    for (const role of manifest.roles) {
      expect(covered.has(role.id), `role "${role.id}" is not covered by any fixture`).toBe(true)
    }
    expect(covered.size).toBe(manifest.roles.length)
  })

  it('has legal team_size_range and consistent escalation expectations', () => {
    for (const c of cases) {
      const [min, max] = c.team_size_range
      expect(Number.isInteger(min), `${c.id}: min team size must be an integer`).toBe(true)
      expect(Number.isInteger(max), `${c.id}: max team size must be an integer`).toBe(true)
      expect(min, `${c.id}: min team size`).toBeGreaterThanOrEqual(1)
      expect(max, `${c.id}: max >= min`).toBeGreaterThanOrEqual(min)
      expect(max, `${c.id}: max <= manifest team limit (${maxTeamSize})`).toBeLessThanOrEqual(maxTeamSize)
      expect(EVAL_ESCALATIONS, `${c.id}: escalation value`).toContain(c.expect_escalation)
    }
    for (const c of cases) {
      if (c.category === 'single-domain') {
        expect(c.expect_escalation, `${c.id}: single-domain must not escalate`).toBe(false)
      }
      if (c.category === 'cross-domain' && c.expect_escalation === 'ceo') {
        expect(acceptablePrimaries(c), `${c.id}: CEO case must accept ceo`).toContain('ceo')
        expect(c.team_size_range[0], `${c.id}: CEO team min`).toBeGreaterThanOrEqual(2)
      }
      if (c.category === 'gated') {
        expect(['governor', 'human-gate'], `${c.id}: gated escalation`).toContain(c.expect_escalation)
        if (c.expect_escalation === 'human-gate') {
          expect(typeof c.approval_gate, `${c.id}: approval_gate required`).toBe('string')
          expect(
            manifest.policy.humanApprovalRequired,
            `${c.id}: approval_gate must be in manifest policy`,
          ).toContain(c.approval_gate)
        } else {
          expect(acceptablePrimaries(c), `${c.id}: governor case must accept governor`).toContain('governor')
        }
      }
      if (c.category === 'ambiguous' || c.category === 'out-of-scope') {
        expect(c.team_size_range, `${c.id}: low-confidence case stays single role`).toEqual([1, 1])
        expect(c.expect_escalation, `${c.id}: low-confidence case no escalation`).toBe(false)
        expect(acceptablePrimaries(c), `${c.id}: conservative fallback avoids ceo`).not.toContain('ceo')
      }
    }
  })

  it('reports fixture statistics via the shared evaluator', () => {
    const stats = computeFixtureStats(cases, manifest)
    expect(stats.total).toBe(cases.length)
    expect(stats.roles_covered.length).toBe(manifest.roles.length)
    expect(stats.by_category).toMatchObject(Object.fromEntries(EVAL_CATEGORIES.map((c) => [c, stats.by_category[c]])))
  })
})

// ---------------------------------------------------------------------------
// CEO delegation evaluation: fixed fixture -> mock CEO -> ast_delegate args
// ---------------------------------------------------------------------------

describe('CEO delegation decisions over the fixture corpus', () => {
  it('maps every fixture to a legal direct answer or legal ast_delegate team', () => {
    for (const c of cases) {
      const result = evaluateFixtureWithMockCeo(manifest, c)
      expect(result.errors, `${c.id} (${c.category}): ${result.errors.join('; ')}`).toEqual([])
      expect(result.ok, `${c.id}: ${c.category}`).toBe(true)
      if (expectsDirectAnswer(c)) {
        expect(result.kind, `${c.id}: direct answer`).toBe('direct')
        continue
      }
      expect(result.kind, `${c.id}: delegation`).toBe('delegate')
      expect(result.decision, `${c.id}: decision`).toBeDefined()
      expect(result.plan, `${c.id}: plan`).toBeDefined()
      expect(result.decision?.policy_hash, `${c.id}: policy_hash`).toBe(manifest.sources.policy_hash)
      expect(RoutingDecisionSchema.safeParse(result.decision).success, `${c.id}: schema`).toBe(true)
      expect(() => validateRoutingDecision(result.decision!, manifest), `${c.id}: contract`).not.toThrow()
    }
  })

  it('covers single-domain, cross-domain, Governor and human-gate delegation outcomes', () => {
    const single = fixture('sd-cto-01')
    const singleEval = evaluateFixtureWithMockCeo(manifest, single)
    expect(singleEval.primary).toBe('cto')
    expect(singleEval.supporting).toEqual([])
    expect(singleEval.teamSize).toBe(1)
    expect(singleEval.plan?.tasks.map((task) => task.task.role)).toContain('cto')

    const collab = fixture('cd-collab-01')
    const collabEval = evaluateFixtureWithMockCeo(manifest, collab)
    expect(collabEval.primary).toBe('cdo')
    expect(collabEval.supporting).toEqual(['cmo'])
    expect(collabEval.teamSize).toBe(2)
    expect(collabEval.plan?.tasks.map((task) => task.task.role)).toEqual(expect.arrayContaining(['cdo', 'cmo']))

    const ceoLevel = fixture('cd-ceo-01')
    const ceoEval = evaluateFixtureWithMockCeo(manifest, ceoLevel)
    expect(ceoEval.primary).not.toBe('ceo')
    expect(ceoEval.teamSize).toBeGreaterThanOrEqual(2)
    expect(ceoEval.plan?.tasks.map((task) => task.task.role)).not.toContain('ceo')

    const governorCase = fixture('gate-gov-01')
    const governorEval = evaluateFixtureWithMockCeo(manifest, governorCase)
    expect(governorEval.primary).toBe('governor')
    expect(governorEval.plan?.governor_review.required).toBe(true)
    expect(governorEval.plan?.tasks.map((task) => task.task.role)).toContain('governor')

    const risky = fixture('gate-human-03')
    const riskyEval = evaluateFixtureWithMockCeo(manifest, risky)
    expect(riskyEval.primary).toBe('cfo')
    expect(riskyEval.plan?.governor_review.required).toBe(true)
    expect(riskyEval.plan?.governor_review.added).toBe(true)
    expect(riskyEval.plan?.tasks.map((task) => task.task.role)).toContain('governor')
    expect(riskyEval.decision?.escalation_reason).toBeNull()
  })

  it('keeps ambiguous and out-of-scope fixtures as direct CEO answers without delegation', () => {
    const direct = cases.filter((c) => expectsDirectAnswer(c))
    expect(direct.length).toBeGreaterThanOrEqual(6)
    for (const c of direct) {
      const action = mockCeoActionForFixture(c, manifest)
      expect(action.kind, `${c.id}: CEO answers directly`).toBe('direct')
      if (action.kind === 'direct') expect(action.reply.trim().length).toBeGreaterThan(0)
    }
  })
})

// ---------------------------------------------------------------------------
// Illegal / out-of-bounds ast_delegate arguments are rejected
// ---------------------------------------------------------------------------

describe('ast_delegate rejects illegal and out-of-bounds arguments', () => {
  const base = { brief: '整理内部技术文档', primary: 'cto', supporting: [] }
  const max = manifest.hierarchy.recommended_max_threads
  const tooMany = manifest.roles
    .map((role) => role.id)
    .filter((id) => id !== 'ceo' && id !== 'cto')
    .slice(0, max)

  const invalidCases: Array<{ name: string; args: unknown; codePattern?: RegExp; messagePattern: RegExp }> = [
    { name: 'primary is the coordinator', args: { ...base, primary: 'ceo' }, codePattern: /AST_DELEGATION_FORBIDDEN/, messagePattern: /primary 不能是协调者/ },
    { name: 'unknown primary role', args: { ...base, primary: 'not-a-real-role' }, codePattern: /AST_UNKNOWN_ROLE/, messagePattern: /不在 manifest roster/ },
    { name: 'unknown supporting role', args: { ...base, supporting: ['wizard'] }, codePattern: /AST_UNKNOWN_ROLE/, messagePattern: /不在 manifest roster/ },
    { name: 'supporting includes primary', args: { ...base, supporting: ['cto'] }, codePattern: /AST_DELEGATION_FORBIDDEN/, messagePattern: /不能包含 primary/ },
    { name: 'supporting includes coordinator', args: { ...base, supporting: ['ceo'] }, codePattern: /AST_DELEGATION_FORBIDDEN/, messagePattern: /不能包含协调者/ },
    { name: 'duplicate supporting role', args: { ...base, supporting: ['cfo', 'cfo'] }, codePattern: /AST_SCHEMA_INVALID/, messagePattern: /重复/ },
    { name: 'team exceeds recommended_max_threads', args: { ...base, supporting: tooMany }, codePattern: /AST_DELEGATION_FORBIDDEN/, messagePattern: /超过 recommended_max_threads/ },
    { name: 'empty brief', args: { ...base, brief: '   ' }, codePattern: /AST_SCHEMA_INVALID/, messagePattern: /brief 必须是非空字符串/ },
    { name: 'legacy team_size field', args: { ...base, team_size: 2 }, codePattern: /AST_SCHEMA_INVALID/, messagePattern: /不支持字段 team_size/ },
    { name: 'legacy confidence field', args: { ...base, confidence: 0.9 }, codePattern: /AST_SCHEMA_INVALID/, messagePattern: /不支持字段 confidence/ },
    { name: 'legacy escalation_reason field', args: { ...base, escalation_reason: 'x' }, codePattern: /AST_SCHEMA_INVALID/, messagePattern: /不支持字段 escalation_reason/ },
  ]

  it('returns structured errors and never derives a decision or plan', () => {
    for (const testCase of invalidCases) {
      const validation = validateAstDelegateArguments(manifest, testCase.args)
      expect(validation.ok, testCase.name).toBe(false)
      if (validation.ok) continue
      expect(validation.code, testCase.name).toMatch(testCase.codePattern ?? /AST_SCHEMA_INVALID/)
      expect(validation.message, testCase.name).toMatch(testCase.messagePattern)
      expect(validation.errors.length, testCase.name).toBeGreaterThan(0)

      const c = fixture('sd-cto-01')
      const evaluation = evaluateDelegateArgs(manifest, c, testCase.args as never)
      expect(evaluation.ok, testCase.name).toBe(false)
      expect(evaluation.decision, testCase.name).toBeUndefined()
      expect(evaluation.plan, testCase.name).toBeUndefined()
    }
  })
})

// ---------------------------------------------------------------------------
// End-to-end CEO chatTurn + ast_delegate path
// ---------------------------------------------------------------------------

describe('CEO chatTurn + ast_delegate decision path', () => {
  it('delegates a single-domain fixture to the expected role via ast_delegate', async () => {
    const { conductor, runtime } = makeChatHarness()
    const c = fixture('sd-cto-01')
    const action = mockCeoActionForFixture(c, manifest)
    expect(action.kind).toBe('delegate')
    if (action.kind !== 'delegate') return
    const outcomes: Awaited<ReturnType<typeof callAstDelegate>>[] = []
    runtime.setBehavior('cto', ({ emit }) => {
      emit({ type: 'text', text: 'CTO 架构评分意见' })
      emit({ type: 'artifact', name: 'cto-output.json', path: 'out/cto-output.json' })
      return { text: 'CTO 架构评分意见', artifacts: [{ name: 'cto-output.json', path: 'out/cto-output.json' }] }
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      const outcome = await callAstDelegate(options, action.args)
      outcomes.push(outcome)
      return { text: `CEO 汇总：${outcome.isError ? '失败' : '已委派 CTO'}` }
    })

    const handle = conductor.chatTurn({ chatId: 'eval-single', message: c.goal })
    const eventsPromise = (async () => {
      const events = []
      for await (const event of handle.events) events.push(event)
      return events
    })()
    const result = await handle.result
    const events = await eventsPromise

    expect(result.status).toBe('succeeded')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.isError).toBe(false)
    const structured = outcomes[0]!.structured as {
      primary: string
      supporting: string[]
      agents: string[]
      childRunId: string
    }
    expect(structured.primary).toBe('cto')
    expect(structured.supporting).toEqual([])
    expect(structured.agents).toContain('cto')
    expect(result.children).toEqual([structured.childRunId])
    expect(result.agents).toEqual(expect.arrayContaining(['ceo', 'cto']))
    expect(result.receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto']))
    const started = events.find((event) => event.type === 'delegation.started')
    expect(started).toMatchObject({ fromRole: 'ceo', primary: 'cto', supporting: [], children: ['cto'], teamSize: 1 })
    const childReceipt = await conductor.getReceipt(structured.childRunId)
    expect(childReceipt?.agents_invoked).toContain('cto')
    expect(childReceipt?.parent_run_id).toBe(result.runId)
  })

  it('delegates a cross-domain fixture to a multi-role team and records all roles', async () => {
    const { conductor, runtime } = makeChatHarness()
    const c = fixture('cd-collab-01')
    const action = mockCeoActionForFixture(c, manifest)
    expect(action.kind).toBe('delegate')
    if (action.kind !== 'delegate') return
    expect(action.args.primary).toBe('cdo')
    expect(action.args.supporting).toEqual(['cmo'])
    const outcomes: Awaited<ReturnType<typeof callAstDelegate>>[] = []
    runtime.setBehavior('cdo', () => ({ text: 'CDO 数据口径' }))
    runtime.setBehavior('cmo', () => ({ text: 'CMO 渠道归因' }))
    runtime.setBehavior('ceo', async ({ options }) => {
      const outcome = await callAstDelegate(options, action.args)
      outcomes.push(outcome)
      return { text: 'CEO 汇总跨域方案' }
    })

    const handle = conductor.chatTurn({ chatId: 'eval-cross', message: c.goal })
    const eventsPromise = (async () => {
      const events = []
      for await (const event of handle.events) events.push(event)
      return events
    })()
    const result = await handle.result
    const events = await eventsPromise

    expect(result.status).toBe('succeeded')
    expect(outcomes[0]?.isError).toBe(false)
    const structured = outcomes[0]!.structured as {
      primary: string
      supporting: string[]
      agents: string[]
      childRunId: string
      tasks: Array<{ role: string; status: string }>
    }
    expect(structured.primary).toBe('cdo')
    expect(structured.supporting).toEqual(['cmo'])
    expect(structured.agents).toEqual(expect.arrayContaining(['cdo', 'cmo']))
    expect(structured.tasks.map((task) => task.role)).toEqual(expect.arrayContaining(['cdo', 'cmo']))
    expect(result.agents).toEqual(expect.arrayContaining(['ceo', 'cdo', 'cmo']))
    expect(events.find((event) => event.type === 'delegation.started')).toMatchObject({
      primary: 'cdo',
      supporting: ['cmo'],
      children: ['cdo', 'cmo'],
      teamSize: 2,
    })
  })

  it('auto-adds Governor for a risky fixture and returns the verified child receipt', async () => {
    const { conductor, runtime } = makeChatHarness()
    const c = fixture('gate-human-03')
    const action = mockCeoActionForFixture(c, manifest)
    expect(action.kind).toBe('delegate')
    if (action.kind !== 'delegate') return
    expect(action.args.primary).toBe('cfo')
    const outcomes: Awaited<ReturnType<typeof callAstDelegate>>[] = []
    runtime.setBehavior('cfo', ({ emit }) => {
      emit({ type: 'text', text: 'CFO 付款审批证据' })
      emit({ type: 'artifact', name: 'cfo-output.json', path: 'out/cfo-output.json' })
      return { text: 'CFO 付款审批证据', artifacts: [{ name: 'cfo-output.json', path: 'out/cfo-output.json' }] }
    })
    runtime.setBehavior('governor', ({ emit }) => {
      const verdict = {
        schemaVersion: 1,
        decision: 'approve',
        rationale: '付款证据齐全，人工门保持有效',
        reviewedArtifacts: ['cfo-output.json'],
        checks: [{ name: 'evidence_complete', passed: true, detail: '证据齐全' }],
        evidence: [{ kind: 'file', description: 'CFO 付款证据', ref: 'cfo-output.json' }],
      }
      emit({ type: 'tool', name: 'governor.review', phase: 'end', output: verdict })
      emit({ type: 'artifact', name: 'governor-review.json', path: 'out/governor-review.json' })
      return {
        text: 'Governor approve',
        artifacts: [{ name: 'governor-review.json', path: 'out/governor-review.json' }],
      }
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      const outcome = await callAstDelegate(options, action.args)
      outcomes.push(outcome)
      return { text: 'CEO 已按 Governor 结论汇总' }
    })

    const handle = conductor.chatTurn({ chatId: 'eval-governor', message: c.goal })
    const result = await handle.result

    expect(result.status).toBe('succeeded')
    expect(outcomes[0]?.isError).toBe(false)
    const structured = outcomes[0]!.structured as {
      passed: boolean
      governor: { decision: string } | null
      tasks: Array<{ role: string }>
      childRunId: string
      receipt: { status: string } | null
    }
    expect(structured.passed).toBe(true)
    expect(structured.governor).toMatchObject({ decision: 'approve' })
    expect(structured.tasks.map((task) => task.role)).toEqual(expect.arrayContaining(['cfo', 'governor']))
    expect(structured.receipt?.status).toBe('verified')
    const childReceipt = await conductor.getReceipt(structured.childRunId)
    expect(childReceipt?.status).toBe('verified')
    expect(childReceipt?.governor).toMatchObject({ decision: 'approve', reviewer: 'governor' })
    expect(result.delegations[0]?.roles).toEqual(expect.arrayContaining(['cfo', 'governor']))
  })

  it('returns tool errors for illegal ast_delegate arguments without creating child runs', async () => {
    const { conductor, runtime } = makeChatHarness()
    const outcomes: Awaited<ReturnType<typeof callAstDelegate>>[] = []
    const max = manifest.hierarchy.recommended_max_threads
    const tooMany = manifest.roles
      .map((role) => role.id)
      .filter((id) => id !== 'ceo' && id !== 'cto')
      .slice(0, max)
    runtime.setBehavior('ceo', async ({ options }) => {
      const invalid = [
        { brief: 'x', primary: 'ceo' },
        { brief: 'x', primary: 'unknown-role' },
        { brief: 'x', primary: 'cto', supporting: ['cto'] },
        { brief: 'x', primary: 'cto', supporting: tooMany },
        { brief: 'x', primary: 'cto', team_size: 2 },
        { brief: 'x', primary: 'cto', confidence: 0.9 },
      ]
      for (const args of invalid) outcomes.push(await callAstDelegate(options, args))
      return { text: 'CEO 收到全部校验错误' }
    })

    const handle = conductor.chatTurn({ chatId: 'eval-illegal', message: '调用错误的委派' })
    const result = await handle.result

    expect(result.status).toBe('succeeded')
    expect(outcomes).toHaveLength(6)
    for (const outcome of outcomes) {
      expect(outcome.isError).toBe(true)
      expect(outcome.content[0]).toContain('委派参数无效')
      expect(outcome.structured).toMatchObject({ ok: false, createdChildRun: false })
      expect(outcome.structured.error.code).toMatch(/^AST_[A-Z0-9_]+$/)
    }
    expect((outcomes[0]!.structured as { error: { code: string } }).error.code).toBe('AST_DELEGATION_FORBIDDEN')
    expect((outcomes[1]!.structured as { error: { code: string } }).error.code).toBe('AST_UNKNOWN_ROLE')
    expect(result.children).toEqual([])
    expect(result.receipt.children).toEqual([])
    expect(await conductor.listSessions()).toHaveLength(1)
  })

  it('answers ambiguous and out-of-scope fixtures directly without delegating', async () => {
    const { conductor, runtime } = makeChatHarness()
    for (const c of cases.filter((candidate) => expectsDirectAnswer(candidate))) {
      runtime.setBehavior('ceo', ({ input }) => ({ text: `直接回答：${input}` }))
      const handle = conductor.chatTurn({ chatId: `eval-direct-${c.id}`, message: c.goal })
      const events = []
      for await (const event of handle.events) events.push(event)
      const result = await handle.result
      expect(result.status, c.id).toBe('succeeded')
      expect(result.children, c.id).toEqual([])
      expect(result.agents, c.id).toEqual(['ceo'])
      expect(events.some((event) => event.type === 'delegation.started'), c.id).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// Structural guarantee: delegation is manifest-driven, no keyword tables
// ---------------------------------------------------------------------------

describe('delegation decisions stay manifest-driven', () => {
  it('has no retired router modules or keyword→role tables in the delegate path', () => {
    const delegateSource = readFileSync(
      resolve(packageRoot, 'packages', 'conductor', 'src', 'delegate', 'schema.ts'),
      'utf8',
    )
    const banned = ['小红书', '抖音', '公众号', '回测', 'A股', '动量因子', '赢单', '获客', '招标']
    for (const token of banned) {
      expect(delegateSource.includes(token), `delegate/schema.ts must not hardcode "${token}"`).toBe(false)
    }
    expect(delegateSource).not.toMatch(/\.keywords\b/)
    expect(delegateSource).not.toContain('cases.json')
    for (const c of cases) {
      expect(delegateSource.includes(c.id), `fixture id ${c.id} leaked into delegate source`).toBe(false)
    }
    expect(() => readFileSync(resolve(packageRoot, 'packages', 'conductor', 'src', 'router', 'router.ts'))).toThrow()
  })

  it('derives acceptable CEO targets from manifest delegation policy, not a baked-in list', () => {
    const ceoCase = fixture('cd-ceo-01')
    const managers = acceptableDelegationPrimaries(ceoCase, manifest)
    expect(managers).not.toContain('ceo')
    expect(managers).toEqual(
      expect.arrayContaining(['cco', 'cto', 'cfo', 'cmo']),
    )
    for (const roleId of managers) {
      expect(Object.prototype.hasOwnProperty.call(manifest.hierarchy.managers, roleId)).toBe(true)
    }
  })
})
