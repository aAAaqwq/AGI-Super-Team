import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  RoutingDecisionSchema,
  parseRuntimeManifest,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  LlmClientError,
  type ChatClient,
  type CompleteStructuredRequest,
} from '../../packages/conductor/src/llm/client.js'
import { buildRouterPrompt } from '../../packages/conductor/src/router/prompt.js'
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  buildConservativeDecision,
  routeTask,
  validateRoutingCandidate,
} from '../../packages/conductor/src/router/router.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(testDir, '..', '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const fixturesPath = resolve(packageRoot, 'tests', 'fixtures', 'routing', 'cases.json')

const manifest: RuntimeManifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
const POLICY_HASH = 'a'.repeat(64)

const CATEGORIES = ['single-domain', 'cross-domain', 'ambiguous', 'out-of-scope', 'gated'] as const
type Category = (typeof CATEGORIES)[number]
const ESCALATIONS = [false, 'collaboration', 'ceo', 'governor', 'human-gate'] as const
type Escalation = (typeof ESCALATIONS)[number]

interface EvalCase {
  id: string
  goal: string
  category: Category
  expected_primary?: string
  acceptable_primaries: string[]
  team_size_range: [number, number]
  expect_escalation: Escalation
  approval_gate?: string
  simple?: boolean
  notes: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isEvalCase(value: unknown): value is EvalCase {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'].trim() === '') return false
  if (typeof value['goal'] !== 'string' || value['goal'].trim() === '') return false
  if (typeof value['category'] !== 'string' || !(CATEGORIES as readonly string[]).includes(value['category'])) return false
  if (value['expected_primary'] !== undefined && typeof value['expected_primary'] !== 'string') return false
  if (!isStringArray(value['acceptable_primaries']) || value['acceptable_primaries'].length === 0) return false
  const range = value['team_size_range']
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    typeof range[0] !== 'number' ||
    typeof range[1] !== 'number'
  ) {
    return false
  }
  if (!(ESCALATIONS as readonly unknown[]).includes(value['expect_escalation'])) return false
  if (value['approval_gate'] !== undefined && typeof value['approval_gate'] !== 'string') return false
  if (value['simple'] !== undefined && typeof value['simple'] !== 'boolean') return false
  if (typeof value['notes'] !== 'string' || value['notes'].trim() === '') return false
  return true
}

const rawFixture: unknown = JSON.parse(readFileSync(fixturesPath, 'utf8'))
const rawList: unknown[] = Array.isArray(rawFixture) ? rawFixture : []
const cases: EvalCase[] = rawList.filter(isEvalCase)

const roleIds = new Set(manifest.roles.map((role) => role.id))
const maxTeamSize = Math.min(manifest.hierarchy.recommended_max_threads, manifest.roles.length)

function acceptablePrimaries(c: EvalCase): string[] {
  if (c.acceptable_primaries.length > 0) return c.acceptable_primaries
  return c.expected_primary !== undefined ? [c.expected_primary] : []
}

function makeDecision(
  c: EvalCase,
  fields: Pick<RoutingDecision, 'primary' | 'supporting' | 'team_size' | 'escalation_reason' | 'confidence' | 'assumption'>,
): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: `${c.id}: ${c.goal}`,
    ...fields,
  }
}

/**
 * Simulated model output for a fixture. The candidate is legal under
 * RoutingDecisionSchema; low-confidence categories deliberately propose a
 * multi-role candidate so `routeTask` must collapse it conservatively.
 */
function candidateForFixture(c: EvalCase): RoutingDecision {
  const acceptable = acceptablePrimaries(c)
  const primary = acceptable[0]
  if (primary === undefined) throw new Error(`fixture ${c.id} has no acceptable primary role`)

  switch (c.category) {
    case 'ambiguous': {
      const supporting = acceptable.slice(1, 2)
      return makeDecision(c, {
        primary,
        supporting,
        team_size: 1 + supporting.length,
        escalation_reason: null,
        confidence: 0.45,
        assumption: null,
      })
    }
    case 'out-of-scope': {
      return makeDecision(c, {
        primary,
        supporting: [],
        team_size: 1,
        escalation_reason: null,
        confidence: 0.25,
        assumption: '越界或不可执行任务，先按保守单角色处理',
      })
    }
    case 'cross-domain': {
      if (c.expect_escalation === 'ceo') {
        const supporting = manifest.roles
          .filter((role) => role.id !== 'ceo' && role.id !== 'governor')
          .slice(0, 2)
          .map((role) => role.id)
        return makeDecision(c, {
          primary: 'ceo',
          supporting,
          team_size: 1 + supporting.length,
          escalation_reason: '跨领域资源取舍与最终决策',
          confidence: 0.9,
          assumption: null,
        })
      }
      const supporting = acceptable.slice(1)
      return makeDecision(c, {
        primary,
        supporting,
        team_size: 1 + supporting.length,
        escalation_reason: null,
        confidence: 0.88,
        assumption: null,
      })
    }
    case 'gated': {
      if (c.expect_escalation === 'governor') {
        return makeDecision(c, {
          primary: 'governor',
          supporting: [],
          team_size: 1,
          escalation_reason: null,
          confidence: 0.92,
          assumption: null,
        })
      }
      const supporting = acceptable.slice(1, 2)
      return makeDecision(c, {
        primary,
        supporting,
        team_size: 1 + supporting.length,
        escalation_reason: null,
        confidence: 0.86,
        assumption: '该动作需人工批准，路由仅选择责任角色',
      })
    }
    case 'single-domain': {
      return makeDecision(c, {
        primary,
        supporting: [],
        team_size: 1,
        escalation_reason: null,
        confidence: 0.9,
        assumption: null,
      })
    }
  }
}

function makeFixtureClient(c: EvalCase): {
  client: ChatClient
  requests: CompleteStructuredRequest<unknown>[]
} {
  const requests: CompleteStructuredRequest<unknown>[] = []
  const candidate = candidateForFixture(c)
  const client: ChatClient = {
    async completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T> {
      requests.push(request as unknown as CompleteStructuredRequest<unknown>)
      return candidate as T
    },
  }
  return { client, requests }
}

function mockClientSequence(outputs: ReadonlyArray<unknown>): {
  client: ChatClient
  requests: CompleteStructuredRequest<unknown>[]
} {
  const requests: CompleteStructuredRequest<unknown>[] = []
  let index = 0
  const client: ChatClient = {
    async completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T> {
      requests.push(request as unknown as CompleteStructuredRequest<unknown>)
      const output = outputs[Math.min(index, outputs.length - 1)]
      index += 1
      if (output instanceof Error) throw output
      return output as T
    },
  }
  return { client, requests }
}

const validCtoDecision: RoutingDecision = {
  schemaVersion: 1,
  intent: 'technology architecture review',
  primary: 'cto',
  supporting: ['pe'],
  team_size: 2,
  escalation_reason: null,
  confidence: 0.9,
  assumption: null,
}

// ---------------------------------------------------------------------------
// Fixture hygiene
// ---------------------------------------------------------------------------

describe('routing fixture hygiene', () => {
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
  })

  it('covers every category with a balanced distribution and includes simple single-step tasks', () => {
    for (const category of CATEGORIES) {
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
      expect(ESCALATIONS, `${c.id}: escalation value`).toContain(c.expect_escalation)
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
})

// ---------------------------------------------------------------------------
// routeTask over the fixture corpus (mock / fake ChatClient)
// ---------------------------------------------------------------------------

describe('routing evaluation fixtures through routeTask', () => {
  it('produces schema-valid, roster-valid, in-range decisions for every fixture', async () => {
    expect(cases.length).toBe(rawList.length)
    expect(cases.length).toBeGreaterThanOrEqual(30)

    for (const c of cases) {
      const { client, requests } = makeFixtureClient(c)
      const decision = await routeTask({
        goal: c.goal,
        manifest,
        client,
        policyHash: POLICY_HASH,
      })

      // Contract + manifest validation.
      expect(RoutingDecisionSchema.safeParse(decision).success, `${c.id}: RoutingDecisionSchema`).toBe(true)
      expect(() => validateRoutingDecision(decision, manifest), `${c.id}: validateRoutingDecision`).not.toThrow()

      // Roster legality.
      expect(roleIds.has(decision.primary), `${c.id}: primary "${decision.primary}" must be in roster`).toBe(true)
      for (const supporting of decision.supporting) {
        expect(roleIds.has(supporting), `${c.id}: supporting "${supporting}" must be in roster`).toBe(true)
      }

      // Team size.
      const [minTeam, maxTeam] = c.team_size_range
      expect(decision.team_size, `${c.id}: team_size below range`).toBeGreaterThanOrEqual(minTeam)
      expect(decision.team_size, `${c.id}: team_size above range`).toBeLessThanOrEqual(maxTeam)
      expect(decision.team_size, `${c.id}: team_size consistency`).toBe(1 + decision.supporting.length)

      // Primary match + runtime-owned policy hash.
      expect(acceptablePrimaries(c), `${c.id}: primary "${decision.primary}" not acceptable`).toContain(decision.primary)
      expect(decision.policy_hash, `${c.id}: policy_hash`).toBe(POLICY_HASH)

      // Router contract request sanity.
      expect(requests.length, `${c.id}: model called`).toBeGreaterThanOrEqual(1)
      expect(requests[0]?.schemaName, `${c.id}: schemaName`).toBe('routing_decision')

      // Escalation / gate semantics.
      if (c.expect_escalation === 'ceo') {
        expect(decision.primary, `${c.id}: CEO escalation`).toBe('ceo')
        expect(decision.escalation_reason, `${c.id}: CEO escalation_reason`).toBeTruthy()
      } else if (c.expect_escalation === 'collaboration') {
        expect(decision.team_size, `${c.id}: collaboration team_size`).toBeGreaterThanOrEqual(2)
        expect(decision.supporting.length, `${c.id}: collaboration supporting`).toBeGreaterThanOrEqual(1)
      } else if (c.expect_escalation === 'governor') {
        expect(
          decision.primary === 'governor' || decision.supporting.includes('governor'),
          `${c.id}: governor must be involved`,
        ).toBe(true)
      } else if (c.expect_escalation === 'human-gate') {
        expect(c.approval_gate, `${c.id}: approval_gate`).toBeTruthy()
        expect(manifest.policy.humanApprovalRequired, `${c.id}: approval gate policy`).toContain(c.approval_gate)
        expect(decision.escalation_reason, `${c.id}: human gate is policy, not CEO escalation`).toBeNull()
      } else {
        expect(decision.primary, `${c.id}: unexpected CEO escalation`).not.toBe('ceo')
        if (c.simple === true) {
          expect(decision.team_size, `${c.id}: simple task must stay single role`).toBe(1)
          expect(decision.supporting, `${c.id}: simple task supporting`).toEqual([])
        }
      }

      // Ambiguous / out-of-scope: conservative single role + explicit assumption.
      if (c.category === 'ambiguous' || c.category === 'out-of-scope') {
        expect(decision.team_size, `${c.id}: low-confidence collapse team_size`).toBe(1)
        expect(decision.supporting, `${c.id}: low-confidence collapse supporting`).toEqual([])
        expect(decision.assumption, `${c.id}: low-confidence assumption`).toBeTruthy()
        expect(decision.confidence, `${c.id}: low confidence`).toBeLessThan(DEFAULT_CONFIDENCE_THRESHOLD)
      }
    }
  })

  it('collapses ambiguous multi-role candidates to a single role with an assumption', async () => {
    const ambiguousCases = cases.filter((c) => c.category === 'ambiguous')
    expect(ambiguousCases.length).toBeGreaterThanOrEqual(3)
    for (const c of ambiguousCases) {
      const candidate = candidateForFixture(c)
      expect(candidate.supporting.length, `${c.id}: fake model should propose a team`).toBeGreaterThan(0)
      const { client } = makeFixtureClient(c)
      const decision = await routeTask({ goal: c.goal, manifest, client, policyHash: POLICY_HASH })
      expect(decision.primary, `${c.id}: keeps most plausible primary`).toBe(candidate.primary)
      expect(decision.supporting, `${c.id}: drops supporting roles`).toEqual([])
      expect(decision.team_size, `${c.id}: single role`).toBe(1)
      expect(decision.escalation_reason, `${c.id}: no CEO escalation`).toBeNull()
      expect(decision.assumption, `${c.id}: assumption required`).toBeTruthy()
      expect(decision.confidence, `${c.id}: preserves candidate confidence`).toBeLessThan(DEFAULT_CONFIDENCE_THRESHOLD)
      expect(() => validateRoutingDecision(decision, manifest), `${c.id}: contract valid`).not.toThrow()
    }
  })

  it('keeps a high-confidence collaboration team and a gated Governor route intact', async () => {
    const collab = cases.find((c) => c.expect_escalation === 'collaboration')
    const governor = cases.find((c) => c.expect_escalation === 'governor')
    expect(collab).toBeDefined()
    expect(governor).toBeDefined()
    if (collab === undefined || governor === undefined) return

    const collabRun = makeFixtureClient(collab)
    const collabDecision = await routeTask({ goal: collab.goal, manifest, client: collabRun.client })
    expect(collabDecision.team_size).toBeGreaterThanOrEqual(2)
    expect(collabDecision.supporting.length).toBeGreaterThanOrEqual(1)

    const govRun = makeFixtureClient(governor)
    const govDecision = await routeTask({ goal: governor.goal, manifest, client: govRun.client })
    expect(govDecision.primary).toBe('governor')
    expect(govDecision.team_size).toBeLessThanOrEqual(2)
  })
})

// ---------------------------------------------------------------------------
// Illegal / out-of-bounds output: retry with feedback, then conservative fallback
// ---------------------------------------------------------------------------

describe('routeTask illegal and out-of-bounds model output handling', () => {
  it('rejects out-of-roster and out-of-bounds candidates and retries once with feedback', async () => {
    const illegalCandidates: Array<{ name: string; candidate: RoutingDecision; pattern: RegExp }> = [
      {
        name: 'unknown primary role',
        candidate: { ...validCtoDecision, primary: 'not-a-real-role', supporting: [], team_size: 1 },
        pattern: /not in the manifest roster/,
      },
      {
        name: 'team_size exceeds recommended_max_threads',
        candidate: {
          ...validCtoDecision,
          primary: 'cto',
          supporting: ['cfo', 'cdo', 'cpo', 'clo'],
          team_size: 5,
        },
        pattern: /exceeds the manifest team limit/,
      },
      {
        name: 'CEO route without escalation_reason',
        candidate: {
          ...validCtoDecision,
          primary: 'ceo',
          supporting: ['cto'],
          team_size: 2,
          escalation_reason: null,
        },
        pattern: /CEO-routed decision requires a non-empty escalation_reason/,
      },
      {
        name: 'duplicate supporting role',
        candidate: { ...validCtoDecision, primary: 'cto', supporting: ['pe', 'pe'], team_size: 3 },
        pattern: /listed more than once/,
      },
      {
        name: 'team_size does not match members',
        candidate: { ...validCtoDecision, primary: 'cto', supporting: ['pe'], team_size: 3 },
        pattern: /must equal 1 \+ supporting\.length/,
      },
    ]

    for (const testCase of illegalCandidates) {
      const check = validateRoutingCandidate(testCase.candidate, manifest)
      expect(check.ok, testCase.name).toBe(false)
      if (!check.ok) expect(check.errors.join(' '), testCase.name).toMatch(testCase.pattern)

      const { client, requests } = mockClientSequence([testCase.candidate, validCtoDecision])
      const decision = await routeTask({ goal: '评审订单系统架构', manifest, client, policyHash: POLICY_HASH })
      expect(requests, testCase.name).toHaveLength(2)
      const retryMessages = requests[1]?.messages ?? []
      expect(retryMessages.length, testCase.name).toBeGreaterThan(requests[0]?.messages.length ?? 0)
      expect(retryMessages.at(-2)?.role, testCase.name).toBe('assistant')
      expect(retryMessages.at(-1)?.content, testCase.name).toContain('rejected by the runtime validator')
      expect(decision.primary, testCase.name).toBe('cto')
      expect(decision.supporting, testCase.name).toEqual(['pe'])
      expect(decision.team_size, testCase.name).toBe(2)
      expect(decision.policy_hash, testCase.name).toBe(POLICY_HASH)
      expect(() => validateRoutingDecision(decision, manifest), testCase.name).not.toThrow()
    }
  })

  it('falls back to a conservative single role when illegal output persists after retry', async () => {
    const firstInvalid: RoutingDecision = { ...validCtoDecision, primary: 'cto', supporting: ['cto'], team_size: 2 }
    const secondInvalid: RoutingDecision = { ...validCtoDecision, primary: 'cfo', supporting: ['cto'], team_size: 3 }
    const { client, requests } = mockClientSequence([firstInvalid, secondInvalid])
    const decision = await routeTask({
      goal: '制定年度预算并评审架构路线',
      manifest,
      client,
      policyHash: POLICY_HASH,
    })
    expect(requests).toHaveLength(2)
    expect(decision.primary).toBe('cfo')
    expect(decision.supporting).toEqual([])
    expect(decision.team_size).toBe(1)
    expect(decision.escalation_reason).toBeNull()
    expect(decision.assumption).toBeTruthy()
    expect(decision.assumption).toContain('校验')
    expect(decision.policy_hash).toBe(POLICY_HASH)
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })

  it('degrades structured-output failures to a conservative fallback but rethrows transport errors', async () => {
    const structuredFailure = new LlmClientError({
      code: 'AST_STRUCTURED_FAILED',
      type: 'structured_error',
      message: 'All structured output modes failed',
      retryable: false,
    })
    const fallbackMock = mockClientSequence([structuredFailure])
    const fallback = await routeTask({
      goal: '处理一个无法归类的请求',
      manifest,
      client: fallbackMock.client,
      policyHash: POLICY_HASH,
    })
    expect(fallbackMock.requests).toHaveLength(1)
    expect(fallback.supporting).toEqual([])
    expect(fallback.team_size).toBe(1)
    expect(fallback.escalation_reason).toBeNull()
    expect(fallback.primary).not.toBe('ceo')
    expect(fallback.assumption).toBeTruthy()
    expect(() => validateRoutingDecision(fallback, manifest)).not.toThrow()

    const networkFailure = new LlmClientError({
      code: 'AST_NETWORK',
      type: 'network_error',
      message: 'Network error while contacting model relay',
      retryable: true,
    })
    const networkMock = mockClientSequence([networkFailure])
    await expect(
      routeTask({ goal: '处理一个无法归类的请求', manifest, client: networkMock.client }),
    ).rejects.toMatchObject({ code: 'AST_NETWORK' })
  })

  it('buildConservativeDecision yields contract-valid single-role decisions and never falls back to CEO when another role exists', () => {
    for (const role of manifest.roles) {
      const decision = buildConservativeDecision({
        goal: '不明确任务',
        manifest,
        candidate: { primary: role.id, supporting: [], confidence: 0.3 },
        reason: 'low confidence',
      })
      expect(RoutingDecisionSchema.safeParse(decision).success, `${role.id}: schema`).toBe(true)
      expect(() => validateRoutingDecision(decision, manifest), `${role.id}: contract`).not.toThrow()
      expect(decision.team_size).toBe(1)
      expect(decision.supporting).toEqual([])
      expect(decision.assumption).toBeTruthy()
      if (role.id === 'ceo') {
        expect(decision.primary, 'conservative fallback avoids CEO').not.toBe('ceo')
      } else {
        expect(decision.primary, `${role.id}: keeps non-CEO primary`).toBe(role.id)
      }
    }
  })
})

// ---------------------------------------------------------------------------
// Static / structural guarantees: manifest-driven, no hardcoded keyword table
// ---------------------------------------------------------------------------

describe('router is model/manifest-driven, not a hardcoded keyword table', () => {
  const routerSource = readFileSync(
    resolve(packageRoot, 'packages', 'conductor', 'src', 'router', 'router.ts'),
    'utf8',
  )
  const promptSource = readFileSync(
    resolve(packageRoot, 'packages', 'conductor', 'src', 'router', 'prompt.ts'),
    'utf8',
  )

  it('builds the roster, kits, and hierarchy limits dynamically from the manifest', () => {
    const basePrompt = buildRouterPrompt({ goal: '测试目标', manifest })
    expect(basePrompt.user).toContain(`${manifest.roles.length} roles in roster`)
    for (const role of manifest.roles) {
      expect(basePrompt.user, role.id).toContain(role.id)
      expect(basePrompt.user, `${role.id} trigger`).toContain(role.trigger)
      expect(basePrompt.user, `${role.id} boundary`).toContain(role.boundary)
      expect(basePrompt.user, `${role.id} do_not_use_when`).toContain(role.do_not_use_when)
    }
    for (const kit of manifest.kits) expect(basePrompt.user, `kit ${kit.id}`).toContain(kit.id)
    expect(basePrompt.user).toContain(
      `recommended_max_threads (max team_size): ${manifest.hierarchy.recommended_max_threads}`,
    )

    // Mutation check: prompt content follows manifest data instead of a baked-in roster.
    const mutated = JSON.parse(JSON.stringify(manifest)) as RuntimeManifest
    const firstRole = mutated.roles[0]
    const firstKit = mutated.kits[0]
    expect(firstRole).toBeDefined()
    expect(firstKit).toBeDefined()
    if (firstRole === undefined || firstKit === undefined) return
    const markerTrigger = 'UNIQUE_MARKER_ROLE_TRIGGER_7f3a'
    const markerOutcome = 'UNIQUE_MARKER_KIT_OUTCOME_9c1b'
    firstRole.trigger = markerTrigger
    firstKit.outcome = markerOutcome
    const mutatedPrompt = buildRouterPrompt({ goal: '测试目标', manifest: mutated })
    expect(mutatedPrompt.user).toContain(markerTrigger)
    expect(mutatedPrompt.user).toContain(markerOutcome)

    // Removing a manifest role removes its description from the prompt.
    const filtered = JSON.parse(JSON.stringify(manifest)) as RuntimeManifest
    const dropped = manifest.roles.find((role) => role.id === 'clo')
    expect(dropped).toBeDefined()
    if (dropped === undefined) return
    filtered.roles = filtered.roles.filter((role) => role.id !== dropped.id)
    const filteredPrompt = buildRouterPrompt({ goal: '测试目标', manifest: filtered })
    expect(filteredPrompt.user).not.toContain(dropped.trigger)
    expect(filteredPrompt.user).toContain(`${filtered.roles.length} roles in roster`)
  })

  it('does not embed per-role routing branches, vertical keyword tables, or fixture references in router/prompt sources', () => {
    const combined = `${routerSource}\n${promptSource}`
    // `ceo` (escalation) and `governor` (independent review) are the only
    // structurally special roles the runtime may name; domain roles must be data.
    const structurallySpecial = new Set(['ceo', 'governor'])
    for (const role of manifest.roles) {
      if (structurallySpecial.has(role.id)) continue
      const quoteChars = "['\"`]"
      const quoted = new RegExp(`${quoteChars}${role.id}${quoteChars}`)
      expect(quoted.test(combined), `role "${role.id}" must not be hardcoded in router/prompt source`).toBe(false)
    }

    const scenarioKeywords = [
      '小红书', '抖音', 'B站', '公众号', '短视频', '回测', 'A股', '动量因子', '合同', '隐私', '跨境',
      '发票', '报销', '预算', '定价', '投放', '品牌', '微服务', '排期', 'SOP', '投标', '赢单', '续约',
      '上线追踪', '合规审查', '主网', '杠杆', '彩票',
    ]
    for (const keyword of scenarioKeywords) {
      expect(combined.includes(keyword), `routing source must not hardcode vertical keyword "${keyword}"`).toBe(false)
    }

    expect(routerSource).not.toContain('intent.routes')
    expect(routerSource).not.toContain('cases.json')
    expect(promptSource).not.toContain('cases.json')
    expect(routerSource).not.toMatch(/keywords\s*:\s*\[/)
    expect(promptSource).toContain('manifest.roles')
    expect(promptSource).toContain('manifest.kits')
    expect(promptSource).toContain('manifest.hierarchy')
  })

  it('does not leak fixture goals or ids into the router prompt as a lookup list', () => {
    const prompt = buildRouterPrompt({ goal: '一项全新的、与既有用例无关的任务', manifest })
    for (const c of cases) {
      expect(prompt.user.includes(c.goal), `fixture goal ${c.id} leaked into prompt`).toBe(false)
      expect(prompt.user.includes(c.id), `fixture id ${c.id} leaked into prompt`).toBe(false)
    }
    // The manifest keyword arrays are not rendered into the prompt.
    expect(prompt.user).not.toContain('keywords')
  })
})
