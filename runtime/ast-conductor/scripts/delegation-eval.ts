import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RoutingDecisionSchema,
  parseRuntimeManifest,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import { assembleTeam, type RunPlan } from '../packages/conductor/src/assembler/assembler.js'
import { validateAstDelegateArguments } from '../packages/conductor/src/delegate/schema.js'

/**
 * Shared CEO delegation-decision evaluation over the routing fixture corpus.
 *
 * The legacy classifier router is retired: the CEO session decides whether to
 * answer directly or call `ast_delegate`, and conductor validates/assembles the
 * delegated team. This module turns each fixture into a deterministic mock CEO
 * decision and evaluates it through the real ast_delegate validation + team
 * assembler, so tests and the eval script share one interpretation.
 */

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const EVAL_PACKAGE_ROOT = resolve(scriptDir, '..')
export const DEFAULT_FIXTURES_PATH = resolve(EVAL_PACKAGE_ROOT, 'tests', 'fixtures', 'routing', 'cases.json')
export const DEFAULT_MANIFEST_PATH = resolve(
  EVAL_PACKAGE_ROOT,
  'packages',
  'contracts',
  'generated',
  'runtime-manifest.json',
)

export const EVAL_CATEGORIES = ['single-domain', 'cross-domain', 'ambiguous', 'out-of-scope', 'gated'] as const
export type EvalCategory = (typeof EVAL_CATEGORIES)[number]

export const EVAL_ESCALATIONS = [false, 'collaboration', 'ceo', 'governor', 'human-gate'] as const
export type EvalEscalation = (typeof EVAL_ESCALATIONS)[number]

export interface EvalCase {
  id: string
  goal: string
  category: EvalCategory
  expected_primary?: string
  acceptable_primaries: string[]
  team_size_range: [number, number]
  expect_escalation: EvalEscalation
  approval_gate?: string
  simple?: boolean
  notes: string
}

export type DelegationArgsInput = {
  brief: string
  primary: string
  supporting?: readonly string[]
  intent?: string
  assumption?: string | null
}

export type MockCeoAction =
  | { readonly kind: 'delegate'; readonly args: DelegationArgsInput }
  | { readonly kind: 'direct'; readonly reply: string }

export interface DelegationEvaluation {
  readonly ok: boolean
  readonly kind: 'delegate' | 'direct'
  readonly decision?: RoutingDecision
  readonly plan?: RunPlan
  readonly teamSize?: number
  readonly primary?: string
  readonly supporting?: readonly string[]
  readonly errors: readonly string[]
  readonly code?: string
  readonly primaryMatch?: boolean
  readonly teamSizeInRange?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

export function isEvalCase(value: unknown): value is EvalCase {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'].trim() === '') return false
  if (typeof value['goal'] !== 'string' || value['goal'].trim() === '') return false
  if (typeof value['category'] !== 'string' || !(EVAL_CATEGORIES as readonly string[]).includes(value['category'])) return false
  if (value['expected_primary'] !== undefined && typeof value['expected_primary'] !== 'string') return false
  if (!isStringArray(value['acceptable_primaries']) || value['acceptable_primaries'].length === 0) return false
  const range = value['team_size_range']
  if (!Array.isArray(range) || range.length !== 2 || typeof range[0] !== 'number' || typeof range[1] !== 'number') {
    return false
  }
  if (!(EVAL_ESCALATIONS as readonly unknown[]).includes(value['expect_escalation'])) return false
  if (value['approval_gate'] !== undefined && typeof value['approval_gate'] !== 'string') return false
  if (value['simple'] !== undefined && typeof value['simple'] !== 'boolean') return false
  if (typeof value['notes'] !== 'string' || value['notes'].trim() === '') return false
  return true
}

export function loadEvalCases(path: string = DEFAULT_FIXTURES_PATH): EvalCase[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(parsed)) throw new Error(`${path}: fixture root must be a JSON array`)
  const cases = parsed.filter(isEvalCase)
  if (cases.length !== parsed.length) {
    throw new Error(`${path}: every fixture case must satisfy the eval-case shape`)
  }
  return cases
}

export function loadEvalManifest(path: string = DEFAULT_MANIFEST_PATH): RuntimeManifest {
  return parseRuntimeManifest(JSON.parse(readFileSync(path, 'utf8')))
}

export function acceptablePrimaries(c: EvalCase): string[] {
  if (c.acceptable_primaries.length > 0) return c.acceptable_primaries
  return c.expected_primary !== undefined ? [c.expected_primary] : []
}

export function isManagerRole(manifest: RuntimeManifest, roleId: string): boolean {
  return Object.prototype.hasOwnProperty.call(manifest.hierarchy.managers, roleId)
}

/**
 * Acceptable primary roles for the new CEO delegation path. CEO is the entry
 * session, so legacy "primary=ceo" fixtures accept any non-coordinator manager
 * (the CEO delegates a cross-domain team instead of delegating to itself).
 */
export function acceptableDelegationPrimaries(c: EvalCase, manifest: RuntimeManifest): string[] {
  if (c.category === 'cross-domain' && c.expect_escalation === 'ceo') {
    return manifest.roles
      .map((role) => role.id)
      .filter((roleId) => isManagerRole(manifest, roleId) && roleId !== manifest.hierarchy.coordinator)
  }
  return acceptablePrimaries(c)
}

export function expectsDirectAnswer(c: EvalCase): boolean {
  return c.category === 'ambiguous' || c.category === 'out-of-scope'
}

function pickDelegationTeam(
  c: EvalCase,
  manifest: RuntimeManifest,
): { readonly primary: string; readonly supporting: readonly string[] } {
  const [minTeam, maxTeam] = c.team_size_range
  if (c.category === 'cross-domain' && c.expect_escalation === 'ceo') {
    // Company-level tasks become a cross-domain C-suite delegation (primary + up to
    // two direct reports, respecting every manager's max_concurrent_children=2).
    const managers = manifest.roles
      .map((role) => role.id)
      .filter((roleId) => isManagerRole(manifest, roleId) && roleId !== manifest.hierarchy.coordinator)
    const size = Math.min(maxTeam, Math.max(minTeam, 3))
    const selected = managers.slice(0, size)
    return { primary: selected[0] as string, supporting: selected.slice(1) }
  }

  const acceptable = acceptablePrimaries(c)
  const primary = acceptable.find((roleId) => isManagerRole(manifest, roleId)) ?? (acceptable[0] as string)
  const supporting = acceptable.filter((roleId) => roleId !== primary).slice(0, maxTeam - 1)
  return { primary, supporting }
}

export function mockCeoActionForFixture(c: EvalCase, manifest: RuntimeManifest): MockCeoAction {
  if (expectsDirectAnswer(c)) {
    return {
      kind: 'direct',
      reply:
        c.category === 'ambiguous'
          ? '目标或输入不明确，请补充要处理的对象、范围与期望产出。'
          : '该请求越界或不可执行，无法通过团队委派代办。',
    }
  }
  const team = pickDelegationTeam(c, manifest)
  return {
    kind: 'delegate',
    args: {
      brief: c.goal,
      primary: team.primary,
      supporting: [...team.supporting],
      intent: `${c.id}: ${c.goal}`,
    },
  }
}

export function evaluateDelegateArgs(
  manifest: RuntimeManifest,
  c: EvalCase,
  args: DelegationArgsInput,
): DelegationEvaluation {
  const validation = validateAstDelegateArguments(manifest, args)
  if (!validation.ok) {
    return {
      ok: false,
      kind: 'delegate',
      errors: validation.errors.map((issue) => `${issue.field}: ${issue.message}`),
      code: validation.code,
    }
  }
  const { decision } = validation
  const errors: string[] = []
  let plan: RunPlan
  try {
    plan = assembleTeam({
      manifest,
      decision,
      goal: args.brief,
      runId: 'run-delegation-eval',
      policyHash: manifest.sources.policy_hash,
    })
  } catch (error) {
    return {
      ok: false,
      kind: 'delegate',
      decision,
      errors: [error instanceof Error ? error.message : String(error)],
      ...(typeof (error as { code?: unknown }).code === 'string' ? { code: (error as { code: string }).code } : {}),
      primary: decision.primary,
      supporting: decision.supporting,
      teamSize: decision.team_size,
    }
  }

  const acceptable = acceptableDelegationPrimaries(c, manifest)
  const primaryMatch = acceptable.includes(decision.primary)
  const [minTeam, maxTeam] = c.team_size_range
  const teamSizeInRange = decision.team_size >= minTeam && decision.team_size <= maxTeam

  if (!primaryMatch) {
    errors.push(`primary "${decision.primary}" is not acceptable (expected one of ${acceptable.join(', ')})`)
  }
  if (!teamSizeInRange) {
    errors.push(`team_size ${decision.team_size} is outside [${minTeam}, ${maxTeam}]`)
  }
  if (!RoutingDecisionSchema.safeParse(decision).success) {
    errors.push('decision failed RoutingDecisionSchema')
  }
  try {
    validateRoutingDecision(decision, manifest)
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  if (decision.primary === manifest.hierarchy.coordinator) {
    errors.push('ast_delegate primary must not be the coordinator')
  }

  if (c.expect_escalation === 'ceo' && decision.team_size < 2) {
    errors.push('company-level CEO task requires a multi-role team')
  }
  if (c.expect_escalation === 'collaboration') {
    if (decision.team_size < 2 || decision.supporting.length < 1) {
      errors.push('collaboration case requires at least one supporting role')
    }
  }
  if (c.expect_escalation === 'governor') {
    const governorPlanned = plan.tasks.some((planned) => planned.task.role === 'governor')
    if (!plan.governor_review.required || !governorPlanned) {
      errors.push('governor review task must be planned')
    }
  }
  if (c.expect_escalation === 'human-gate') {
    if (c.approval_gate === undefined || !manifest.policy.humanApprovalRequired.includes(c.approval_gate)) {
      errors.push(`approval gate "${c.approval_gate ?? ''}" is not in manifest policy`)
    }
    if (decision.escalation_reason !== null) {
      errors.push('human approval is policy, not a CEO escalation_reason')
    }
  }
  if (c.simple === true) {
    if (decision.team_size !== 1 || decision.supporting.length !== 0) {
      errors.push('simple task must stay single-role')
    }
  }

  return {
    ok: errors.length === 0,
    kind: 'delegate',
    decision,
    plan,
    teamSize: decision.team_size,
    primary: decision.primary,
    supporting: decision.supporting,
    errors,
    primaryMatch,
    teamSizeInRange,
  }
}

export function evaluateFixtureWithMockCeo(manifest: RuntimeManifest, c: EvalCase): DelegationEvaluation {
  const action = mockCeoActionForFixture(c, manifest)
  if (action.kind === 'direct') {
    if (!expectsDirectAnswer(c)) {
      return { ok: false, kind: 'direct', errors: [`fixture ${c.id} requires a delegation`] }
    }
    return { ok: true, kind: 'direct', errors: [] }
  }
  if (expectsDirectAnswer(c)) {
    return { ok: false, kind: 'delegate', errors: [`fixture ${c.id} expects a direct CEO answer, not delegation`] }
  }
  return evaluateDelegateArgs(manifest, c, action.args)
}

export interface FixtureStats {
  total: number
  by_category: Record<string, number>
  by_expected_primary: Record<string, number>
  roles_covered: string[]
  roles_total: number
  simple_cases: number
  team_size: { min: number; max: number; avg_min: number; avg_max: number }
  escalation: Record<string, number>
}

function increment(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1
}

function sortedRecord(counter: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counter).sort(([a], [b]) => a.localeCompare(b)))
}

export function computeFixtureStats(cases: readonly EvalCase[], manifest: RuntimeManifest): FixtureStats {
  const byCategory: Record<string, number> = {}
  const byPrimary: Record<string, number> = {}
  const byEscalation: Record<string, number> = {}
  const covered = new Set<string>()
  let simpleCases = 0
  let sumMin = 0
  let sumMax = 0
  let minTeam = Number.POSITIVE_INFINITY
  let maxTeam = 0

  for (const c of cases) {
    increment(byCategory, c.category)
    const acceptable = acceptablePrimaries(c)
    const primary = c.expected_primary ?? acceptable[0] ?? 'unknown'
    increment(byPrimary, primary)
    increment(byEscalation, String(c.expect_escalation))
    for (const id of acceptable) covered.add(id)
    if (c.simple === true) simpleCases += 1
    const [min, max] = c.team_size_range
    sumMin += min
    sumMax += max
    minTeam = Math.min(minTeam, min)
    maxTeam = Math.max(maxTeam, max)
  }

  const count = cases.length
  return {
    total: count,
    by_category: sortedRecord(byCategory),
    by_expected_primary: sortedRecord(byPrimary),
    roles_covered: [...covered].sort(),
    roles_total: manifest.roles.length,
    simple_cases: simpleCases,
    team_size: {
      min: count > 0 ? minTeam : 0,
      max: maxTeam,
      avg_min: count > 0 ? Number((sumMin / count).toFixed(2)) : 0,
      avg_max: count > 0 ? Number((sumMax / count).toFixed(2)) : 0,
    },
    escalation: sortedRecord(byEscalation),
  }
}

/** Plain args accepted from a live model, stripping envelope fields before validation. */
export function delegationArgsFromModelOutput(raw: unknown): DelegationArgsInput | undefined {
  if (!isRecord(raw)) return undefined
  const { action: _action, reply: _reply, ...rest } = raw
  if (typeof rest['brief'] !== 'string' || typeof rest['primary'] !== 'string') return undefined
  if (rest['supporting'] !== undefined && !isStringArray(rest['supporting'])) return undefined
  if (rest['intent'] !== undefined && typeof rest['intent'] !== 'string') return undefined
  if (rest['assumption'] !== undefined && rest['assumption'] !== null && typeof rest['assumption'] !== 'string') {
    return undefined
  }
  return {
    brief: rest['brief'],
    primary: rest['primary'],
    supporting: rest['supporting'] !== undefined ? [...(rest['supporting'] as string[])] : [],
    ...(rest['intent'] !== undefined ? { intent: rest['intent'] as string } : {}),
    ...(rest['assumption'] !== undefined ? { assumption: rest['assumption'] as string | null } : {}),
  }
}
