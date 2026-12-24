import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  TaskPacketSchema,
  isAstError,
  validateRoutingDecision,
  validateRuntimeManifest,
  validateTaskPacket,
  type AstError,
  type RoutingDecision,
  type RuntimeManifest,
  type TaskPacket,
} from '@ast/contracts'
import {
  assembleTeam,
  type RunPlan,
} from '../packages/conductor/src/assembler/assembler.js'
import { bindSkills } from '../packages/conductor/src/skills/binder.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function loadRealManifest(): RuntimeManifest {
  const path = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return validateRuntimeManifest(raw)
}

function captureAstError(fn: () => unknown): AstError {
  try {
    fn()
  } catch (error) {
    if (isAstError(error)) return error
    throw error
  }
  throw new Error('Expected an AstError')
}

function decision(
  primary: string,
  supporting: string[] = [],
  overrides: Partial<RoutingDecision> = {},
): RoutingDecision {
  const base: RoutingDecision = {
    schemaVersion: 1,
    intent: '测试任务',
    primary,
    supporting,
    team_size: 1 + supporting.length,
    escalation_reason: primary === 'ceo' ? '跨领域协调与资源取舍' : null,
    confidence: 0.9,
    assumption: null,
  }
  const mergedSupporting = overrides.supporting ?? supporting
  const mergedPrimary = overrides.primary ?? primary
  return {
    ...base,
    ...overrides,
    primary: mergedPrimary,
    supporting: mergedSupporting,
    team_size: overrides.team_size ?? 1 + mergedSupporting.length,
    escalation_reason:
      overrides.escalation_reason !== undefined
        ? overrides.escalation_reason
        : mergedPrimary === 'ceo'
          ? '跨领域协调与资源取舍'
          : null,
  }
}

function expectTaskPacketValid(packet: TaskPacket, manifest: RuntimeManifest): void {
  const parsed = TaskPacketSchema.safeParse(packet)
  expect(parsed.success).toBe(true)
  expect(() => validateTaskPacket(packet, manifest)).not.toThrow()
  expect(packet.task_id.length).toBeGreaterThan(0)
  expect(packet.run_id.length).toBeGreaterThan(0)
  expect(packet.goal.length).toBeGreaterThan(0)
  expect(packet.artifacts.length).toBeGreaterThan(0)
  expect(packet.boundaries.length).toBeGreaterThan(0)
  expect(packet.acceptance.length).toBeGreaterThan(0)
  expect(packet.return_format.length).toBeGreaterThan(0)
}

function expectPlanConsistent(plan: RunPlan, manifest: RuntimeManifest): void {
  for (const planned of plan.tasks) {
    expectTaskPacketValid(planned.task, manifest)
  }

  const byId = new Map(plan.tasks.map((planned) => [planned.task.task_id, planned]))
  expect(byId.size).toBe(plan.tasks.length)

  for (const planned of plan.tasks) {
    expect(planned.task.run_id).toBe(plan.run_id)
    for (const dependency of planned.task.dependencies) {
      const upstream = byId.get(dependency)
      expect(upstream).toBeDefined()
      expect(upstream?.task.wave).toBeLessThan(planned.task.wave)
    }
    if (planned.task.parent_task_id !== null) {
      const parent = byId.get(planned.task.parent_task_id)
      expect(parent).toBeDefined()
      expect(parent?.task.wave).toBeLessThan(planned.task.wave)
      expect(planned.task.depth).toBe((parent?.task.depth ?? 0) + 1)
    }
  }

  const flattened = plan.waves.flatMap((wave) => wave.task_ids)
  expect(flattened).toHaveLength(plan.tasks.length)
  expect(new Set(flattened)).toEqual(new Set(plan.tasks.map((planned) => planned.task.task_id)))
  expect(plan.waves.map((wave) => wave.wave)).toEqual([...plan.waves.map((wave) => wave.wave)].sort((a, b) => a - b))
}

const realManifest = loadRealManifest()

describe('TeamAssembler', () => {
  it('produces a single minimal task for a single-domain decision', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('cco'),
      goal: '撰写三篇产品种草文案',
      runId: 'run-single',
    })

    expect(plan.team_size).toBe(1)
    expect(plan.member_roles).toEqual(['cco'])
    expect(plan.tasks).toHaveLength(1)
    expect(plan.governor_review.required).toBe(false)
    expect(plan.governor_review.added).toBe(false)
    expect(plan.execution_policy).toBe('wave')
    expect(plan.effective_max_depth).toBe(2)

    const only = plan.tasks[0]
    expect(only).toBeDefined()
    if (only === undefined) return
    expect(only.node).toBe('primary')
    expect(only.task.role).toBe('cco')
    expect(only.task.depth).toBe(0)
    expect(only.task.wave).toBe(0)
    expect(only.task.parent_task_id).toBeNull()
    expect(only.task.dependencies).toEqual([])
    expect(only.task.goal).toContain('撰写三篇产品种草文案')
    expect(only.task.skill_allowlist).toEqual(bindSkills({ manifest: realManifest, roleId: 'cco' }).allowlist)
    expect(plan.waves).toEqual([{ wave: 0, task_ids: [only.task.task_id], roles: ['cco'] }])
    // A matched kit is reference only and must not inflate a one-role plan.
    if (plan.kit !== null) {
      expect(plan.kit.agents.length).toBeGreaterThan(1)
    }
    expectPlanConsistent(plan, realManifest)
  })

  it('assembles a cross-domain team with hierarchy depth, dependencies and waves', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('ceo', ['cpo', 'cto', 'pe'], {
        escalation_reason: '跨产品与技术领域交付',
        intent: '跨领域产品交付',
      }),
      goal: '重构结算服务的领域模型与接口并补充回归测试',
      runId: 'run-cross',
    })

    expect(plan.team_size).toBe(4)
    expect(plan.member_roles).toEqual(['ceo', 'cpo', 'cto', 'pe'])
    expect(plan.tasks).toHaveLength(4)

    const byRole = new Map(plan.tasks.map((planned) => [planned.task.role, planned]))
    const ceo = byRole.get('ceo')
    const cpo = byRole.get('cpo')
    const cto = byRole.get('cto')
    const pe = byRole.get('pe')
    expect(ceo).toBeDefined()
    expect(cpo).toBeDefined()
    expect(cto).toBeDefined()
    expect(pe).toBeDefined()
    if (ceo === undefined || cpo === undefined || cto === undefined || pe === undefined) return

    expect(ceo.task.depth).toBe(0)
    expect(ceo.task.wave).toBe(0)
    expect(cpo.task.depth).toBe(1)
    expect(cpo.task.wave).toBe(1)
    expect(cto.task.depth).toBe(1)
    expect(cto.task.wave).toBe(1)
    expect(pe.task.depth).toBe(2)
    expect(pe.task.wave).toBe(2)

    expect(cpo.task.parent_task_id).toBe(ceo.task.task_id)
    expect(cto.task.parent_task_id).toBe(ceo.task.task_id)
    // cto.role_refs includes pe, so PE sits under CTO at depth 2.
    expect(pe.task.parent_task_id).toBe(cto.task.task_id)
    expect(pe.task.dependencies).toContain(cto.task.task_id)
    expect(cpo.task.dependencies).toEqual([ceo.task.task_id])
    expect(cto.task.dependencies).toEqual([ceo.task.task_id])

    expect(plan.waves.map((wave) => wave.wave)).toEqual([0, 1, 2])
    expect(plan.waves[1]).toMatchObject({ wave: 1, roles: ['cpo', 'cto'] })
    expect(plan.waves[2]).toMatchObject({ wave: 2, roles: ['pe'] })

    expect(ceo.canDelegate).toBe(true)
    expect(ceo.isLeaf).toBe(false)
    expect(pe.isLeaf).toBe(true)
    expect(pe.canDelegate).toBe(false)
    expect(pe.children).toEqual([])
    expect(pe.task.boundaries).toContain('叶子任务：不得再委派子任务')
    expect(cto.children).toEqual([pe.task.task_id])

    expectPlanConsistent(plan, realManifest)
  })

  it('uses an explicit kit as reference only and keeps the minimal routed team', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('ceo', ['cpo', 'cto', 'pe'], {
        escalation_reason: '跨领域产品交付',
        intent: '产品交付',
      }),
      goal: '整理接口设计与回归测试方案',
      runId: 'run-kit',
      kitId: 'product-delivery',
    })

    expect(plan.kit).toMatchObject({ id: 'product-delivery', source: 'explicit', coordinator: 'ceo' })
    expect(plan.tasks).toHaveLength(4)
    expect(plan.tasks.map((planned) => planned.task.role)).not.toContain('cdo')
    expectPlanConsistent(plan, realManifest)
  })

  it('rejects invalid kits with AST_KIT_INVALID', () => {
    const unknown = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cco'),
        goal: '撰写产品文案',
        runId: 'run-kit-unknown',
        kitId: 'no-such-kit',
      }),
    )
    expect(unknown.code).toBe(AST_ERROR_CODES.AST_KIT_INVALID)

    const brokenManifest = structuredClone(realManifest)
    const brokenKit = brokenManifest.kits.find((kit) => kit.id === 'product-delivery')
    expect(brokenKit).toBeDefined()
    brokenKit?.agents.push('ghost-role')
    const broken = captureAstError(() =>
      assembleTeam({
        manifest: brokenManifest,
        decision: decision('ceo', ['cpo', 'cto'], { escalation_reason: '跨领域' }),
        goal: '整理接口设计',
        runId: 'run-kit-broken',
        kitId: 'product-delivery',
      }),
    )
    expect(broken.code).toBe(AST_ERROR_CODES.AST_KIT_INVALID)

    const uncovered = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cfo'),
        goal: '整理季度费用明细表',
        runId: 'run-kit-uncovered',
        kitId: 'content-creator',
      }),
    )
    expect(uncovered.code).toBe(AST_ERROR_CODES.AST_KIT_INVALID)
  })

  it('rejects unknown roles with AST_UNKNOWN_ROLE and ambiguous decisions with AST_ROUTE_AMBIGUOUS', () => {
    const unknownPrimary = captureAstError(() =>
      assembleTeam({ manifest: realManifest, decision: decision('ghost'), goal: '撰写文案', runId: 'run-unknown-primary' }),
    )
    expect(unknownPrimary.code).toBe(AST_ERROR_CODES.AST_UNKNOWN_ROLE)

    const unknownSupporting = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cco', ['ghost']),
        goal: '撰写文案',
        runId: 'run-unknown-supporting',
      }),
    )
    expect(unknownSupporting.code).toBe(AST_ERROR_CODES.AST_UNKNOWN_ROLE)

    const duplicate = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cco', ['ceo', 'ceo']),
        goal: '撰写文案',
        runId: 'run-ambiguous-duplicate',
      }),
    )
    expect(duplicate.code).toBe(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS)

    const mismatchedSize = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cco', ['cto'], { team_size: 5 }),
        goal: '撰写文案',
        runId: 'run-ambiguous-size',
      }),
    )
    expect(mismatchedSize.code).toBe(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS)

    // Sanity check: the helper's valid decision really is accepted by the contract validator.
    expect(() =>
      validateRoutingDecision(decision('ceo', ['cto'], { escalation_reason: '跨领域' }), realManifest),
    ).not.toThrow()
  })

  it('rejects plans that exceed hierarchy max_depth', () => {
    const shallow = structuredClone(realManifest)
    shallow.hierarchy.max_depth = 1
    shallow.policy.maxDepth = 1

    const error = captureAstError(() =>
      assembleTeam({
        manifest: shallow,
        decision: decision('ceo', ['cto', 'pe'], { escalation_reason: '跨领域' }),
        goal: '重构接口边界',
        runId: 'run-depth',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DEPTH_EXCEEDED)
    expect(error.details).toMatchObject({ role: 'pe', depth: 2, max_depth: 1 })
  })

  it("rejects plans that exceed a manager's required_max_depth", () => {
    const limited = structuredClone(realManifest)
    const ctoGroup = limited.specialists['cto']
    expect(ctoGroup).toBeDefined()
    if (ctoGroup !== undefined) ctoGroup.required_max_depth = 1

    const error = captureAstError(() =>
      assembleTeam({
        manifest: limited,
        decision: decision('ceo', ['cto', 'pe'], { escalation_reason: '跨领域' }),
        goal: '重构接口边界',
        runId: 'run-required-depth',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DEPTH_EXCEEDED)
    expect(error.details).toMatchObject({ role: 'pe', parent: 'cto', depth: 2, required_max_depth: 1 })
  })

  it("rejects delegations that exceed a manager's max_concurrent_children", () => {
    const error = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cto', ['pe', 'cdo', 'cfo'], { intent: '跨领域技术协调' }),
        goal: '梳理架构与数据接口',
        runId: 'run-concurrency',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
    expect(error.details).toMatchObject({ parent: 'cto', max_concurrent_children: 2 })
  })

  it('rejects teams that exceed recommended_max_threads', () => {
    const error = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('ceo', ['cto', 'cpo', 'cfo', 'cco'], { escalation_reason: '跨领域资源取舍' }),
        goal: '协调多部门交付计划',
        runId: 'run-threads',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
    expect(error.details).toMatchObject({ team_size: 5, recommended_max_threads: 4 })
  })

  it('rejects leaf-role redelegation with AST_DELEGATION_FORBIDDEN', () => {
    const error = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('pe', ['cto']),
        goal: '实现单一模块',
        runId: 'run-leaf-delegate',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
    expect(error.details).toMatchObject({ role: 'pe' })

    const soloLeaf = assembleTeam({
      manifest: realManifest,
      decision: decision('pe'),
      goal: '实现单一模块',
      runId: 'run-leaf-solo',
    })
    expect(soloLeaf.tasks).toHaveLength(1)
    expect(soloLeaf.tasks[0]?.isLeaf).toBe(true)
    expect(soloLeaf.tasks[0]?.canDelegate).toBe(false)
    expect(soloLeaf.tasks[0]?.task.boundaries).toContain('叶子任务：不得再委派子任务')
  })

  it('adds a governor review node for release / funding / legal / security / completion goals', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('cco'),
      goal: '撰写新品公告并发布上线',
      runId: 'run-governor',
    })

    expect(plan.governor_review.required).toBe(true)
    expect(plan.governor_review.added).toBe(true)
    expect(plan.governor_review.reviewer).toBe('governor')
    expect(plan.governor_review.task_id).toBeTruthy()
    expect(plan.governor_review.reasons).toContain('publish')
    expect(plan.tasks).toHaveLength(2)

    const producer = plan.tasks.find((planned) => planned.task.role === 'cco')
    const governor = plan.tasks.find((planned) => planned.node === 'governor_review')
    expect(producer).toBeDefined()
    expect(governor).toBeDefined()
    if (producer === undefined || governor === undefined) return

    expect(governor.task.role).toBe('governor')
    expect(governor.task.task_id).toBe(plan.governor_review.task_id)
    expect(governor.task.wave).toBe(1)
    expect(governor.task.parent_task_id).toBeNull()
    expect(governor.task.dependencies).toContain(producer.task.task_id)
    expect(governor.task.skill_allowlist).toEqual(bindSkills({ manifest: realManifest, roleId: 'governor' }).allowlist)
    expect(governor.isLeaf).toBe(true)
    expect(governor.canDelegate).toBe(false)
    expect(plan.waves.map((wave) => wave.wave)).toEqual([0, 1])
    expectPlanConsistent(plan, realManifest)
  })

  it('detects major conclusion, funding, legal, security and completion review triggers', () => {
    const cases: Array<{ goal: string; trigger: string }> = [
      { goal: '评估这笔资金的预算并给出最终结论', trigger: 'funding' },
      { goal: '审查合同条款与法律合规风险', trigger: 'legal' },
      { goal: '排查系统安全漏洞并给出最终决策', trigger: 'security' },
      { goal: '发布新版本并声明完成', trigger: 'completion' },
      { goal: '给出重大结论的放行门意见', trigger: 'major_conclusion' },
    ]
    for (const testCase of cases) {
      const plan = assembleTeam({
        manifest: realManifest,
        decision: decision('cco'),
        goal: testCase.goal,
        runId: `run-trigger-${testCase.trigger}`,
      })
      expect(plan.governor_review.required).toBe(true)
      expect(plan.governor_review.reasons).toContain(testCase.trigger)
      expect(plan.tasks.some((planned) => planned.node === 'governor_review')).toBe(true)
    }
  })

  it('reuses an explicit governor role instead of adding a duplicate review task', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('ceo', ['governor'], {
        escalation_reason: '用户明确要求独立复核',
        intent: '发布前复核',
      }),
      goal: '发布新品公告',
      runId: 'run-governor-team',
    })

    expect(plan.tasks).toHaveLength(2)
    expect(plan.tasks.filter((planned) => planned.task.role === 'governor')).toHaveLength(1)
    expect(plan.governor_review.required).toBe(true)
    expect(plan.governor_review.added).toBe(false)
    const governor = plan.tasks.find((planned) => planned.task.role === 'governor')
    const ceo = plan.tasks.find((planned) => planned.task.role === 'ceo')
    expect(governor).toBeDefined()
    expect(ceo).toBeDefined()
    if (governor === undefined || ceo === undefined) return
    expect(plan.governor_review.task_id).toBe(governor.task.task_id)
    expect(governor.task.dependencies).toContain(ceo.task.task_id)
    expect(governor.task.wave).toBe(1)
    expectPlanConsistent(plan, realManifest)
  })

  it('marks review as required but unschedulable when the manifest has no governor role', () => {
    const withoutGovernor = structuredClone(realManifest)
    withoutGovernor.roles = withoutGovernor.roles.filter((role) => role.id !== 'governor')

    const plan = assembleTeam({
      manifest: withoutGovernor,
      decision: decision('cco'),
      goal: '发布新品公告',
      runId: 'run-no-governor',
    })

    expect(plan.governor_review.required).toBe(true)
    expect(plan.governor_review.reviewer).toBeNull()
    expect(plan.governor_review.task_id).toBeNull()
    expect(plan.governor_review.added).toBe(false)
    expect(plan.governor_review.note).toContain('governor')
    expect(plan.tasks).toHaveLength(1)
    expectPlanConsistent(plan, withoutGovernor)
  })

  it('validates the policy hash and stamps it onto the run plan', () => {
    const plan = assembleTeam({
      manifest: realManifest,
      decision: decision('cco'),
      goal: '撰写产品文案',
      runId: 'run-policy-ok',
      policyHash: realManifest.sources.policy_hash,
    })
    expect(plan.policy_hash).toBe(realManifest.sources.policy_hash)
    expect(plan.contract_hash).toBe(realManifest.contract_hash)

    const error = captureAstError(() =>
      assembleTeam({
        manifest: realManifest,
        decision: decision('cco'),
        goal: '撰写产品文案',
        runId: 'run-policy-stale',
        policyHash: '0'.repeat(64),
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_CONTRACT_STALE)
  })

  it('rejects non-wave execution policies', () => {
    const broken = structuredClone(realManifest)
    ;(broken.hierarchy as { execution_policy: string }).execution_policy = 'parallel'
    const error = captureAstError(() =>
      assembleTeam({
        manifest: broken,
        decision: decision('cco'),
        goal: '撰写产品文案',
        runId: 'run-policy-wave',
      }),
    )
    expect(error.code).toBe(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
  })
})
