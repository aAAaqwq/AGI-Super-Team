import {
  AST_ERROR_CODES,
  AstError,
  validateRoutingDecision,
  validateTaskPacket,
  type Kit,
  type Role,
  type RoutingDecision,
  type RuntimeManifest,
  type TaskArtifact,
  type TaskInput,
  type TaskPacket,
} from '@ast/contracts'
import { bindSkills, type SkillBinding } from '../skills/binder.js'

export const GOVERNOR_ROLE_ID = 'governor'

export type PlannedTaskNode = 'primary' | 'supporting' | 'governor_review'

export interface PlannedTask {
  task: TaskPacket
  node: PlannedTaskNode
  /** True when the task has no remaining delegation authority (leaf role or depth limit reached). */
  isLeaf: boolean
  /** True when this task may delegate to child tasks under the hierarchy limits. */
  canDelegate: boolean
  /** Direct child task ids in this plan. */
  children: string[]
  skill_binding: SkillBinding
}

export interface PlanWave {
  wave: number
  task_ids: string[]
  roles: string[]
}

export interface GovernorReviewPlan {
  required: boolean
  reviewer: string | null
  task_id: string | null
  added: boolean
  reasons: string[]
  /** Set when review is required but the manifest has no governor role to schedule. */
  note: string | null
}

export interface KitReference {
  id: string
  source: 'explicit' | 'matched'
  coordinator: string
  reviewers: string[]
  agents: string[]
  outputs: string[]
  checks: string[]
}

export interface RunPlan {
  schemaVersion: 1
  run_id: string
  goal: string
  contract_hash: string
  policy_hash: string
  kit: KitReference | null
  decision: RoutingDecision
  execution_policy: 'wave'
  effective_max_depth: number
  team_size: number
  member_roles: string[]
  governor_review: GovernorReviewPlan
  tasks: PlannedTask[]
  waves: PlanWave[]
}

export interface AssembleTeamInput {
  manifest: RuntimeManifest
  decision: RoutingDecision
  goal: string
  runId: string
  kitId?: string
  policyHash?: string
}

interface ReviewTriggerPattern {
  id: string
  pattern: RegExp
}

/**
 * Safety signals that require an independent Governor review node (SPEC §1.2, §5.2).
 * These are review triggers, not routing rules: routing stays model-driven and vertical-agnostic.
 */
const REVIEW_TRIGGER_PATTERNS: ReadonlyArray<ReviewTriggerPattern> = [
  { id: 'publish', pattern: /发布|上线|publish|release|deploy|launch/i },
  {
    id: 'funding',
    pattern: /资金|预算|融资|付款|支付|报价|定价|交易|下单|实盘|funding|budget|payment|invoice|pricing|trade|live[-_ ]?trade/i,
  },
  { id: 'legal', pattern: /法律|法务|合规|合同|协议|隐私|legal|contract|compliance|gdpr|privacy/i },
  { id: 'security', pattern: /安全|漏洞|泄露|攻防|security|vulnerability|breach/i },
  {
    id: 'major_conclusion',
    pattern: /重大结论|最终结论|最终决策|裁决|放行门|major conclusion|final decision|final verdict|go-no-go/i,
  },
  {
    id: 'completion',
    pattern: /完成声明|声明完成|已完成|交付完成|验收|completion claim|sign-off|final delivery/i,
  },
]

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function detectReviewTriggers(goal: string, intent: string, manifest: RuntimeManifest): string[] {
  const haystack = `${goal}\n${intent}`
  const reasons: string[] = []
  const seen = new Set<string>()

  for (const trigger of REVIEW_TRIGGER_PATTERNS) {
    if (trigger.pattern.test(haystack) && !seen.has(trigger.id)) {
      seen.add(trigger.id)
      reasons.push(trigger.id)
    }
  }

  // Irreversible actions listed by the manifest policy also require independent review.
  for (const action of [...manifest.policy.humanApprovalRequired].sort()) {
    if (seen.has(`policy:${action}`)) continue
    const normalized = escapeRegex(action).replace(/[-_]+/g, '[-_ ]?')
    if (new RegExp(normalized, 'i').test(haystack)) {
      seen.add(`policy:${action}`)
      reasons.push(`policy:${action}`)
    }
  }

  return reasons
}

function validateKitStructure(kit: Kit, manifest: RuntimeManifest, rosterIds: ReadonlySet<string>): void {
  const referenced: Array<{ field: string; id: string }> = [
    { field: 'coordinator', id: kit.coordinator },
    ...kit.reviewers.map((id) => ({ field: 'reviewers', id })),
    ...kit.core_agents.map((id) => ({ field: 'core_agents', id })),
    ...kit.agents.map((id) => ({ field: 'agents', id })),
  ]
  for (const ref of referenced) {
    if (!rosterIds.has(ref.id)) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} references unknown role: ${ref.id}`, {
        kit: kit.id,
        role: ref.id,
        field: ref.field,
      })
    }
  }
  if (!kit.agents.includes(kit.coordinator)) {
    throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} coordinator must be listed in agents`, {
      kit: kit.id,
      coordinator: kit.coordinator,
    })
  }
  for (const coreAgent of kit.core_agents) {
    if (!kit.agents.includes(coreAgent)) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} core agent is not in agents: ${coreAgent}`, {
        kit: kit.id,
        role: coreAgent,
      })
    }
  }
}

function resolveKit(
  manifest: RuntimeManifest,
  requestedKitId: string | undefined,
  selectedRoles: ReadonlyArray<string>,
  rosterIds: ReadonlySet<string>,
): KitReference | null {
  let kit: Kit
  let source: 'explicit' | 'matched'

  if (requestedKitId !== undefined) {
    const found = manifest.kits.find((candidate) => candidate.id === requestedKitId)
    if (found === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Unknown kit: ${requestedKitId}`, { kit: requestedKitId })
    }
    kit = found
    source = 'explicit'
    validateKitStructure(kit, manifest, rosterIds)
    const uncovered = selectedRoles.filter((roleId) => !kit.agents.includes(roleId))
    if (uncovered.length > 0) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} does not cover routing roles: ${uncovered.join(', ')}`, {
        kit: kit.id,
        roles: uncovered,
      })
    }
  } else {
    // Match kits by roster membership only; pick the smallest covering kit. Never inflate
    // the team from a kit — the routing decision still decides the minimal sufficient set.
    const candidates = manifest.kits
      .filter((candidate) => selectedRoles.every((roleId) => candidate.agents.includes(roleId)))
      .sort((left, right) => left.agents.length - right.agents.length || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    const matched = candidates[0]
    if (matched === undefined) return null
    kit = matched
    source = 'matched'
    validateKitStructure(kit, manifest, rosterIds)
  }

  return {
    id: kit.id,
    source,
    coordinator: kit.coordinator,
    reviewers: [...kit.reviewers],
    agents: [...kit.agents],
    outputs: [...kit.outputs],
    checks: [...kit.checks],
  }
}

function buildInputs(goal: string, dependencies: ReadonlyArray<string>): TaskInput[] {
  const inputs: TaskInput[] = [{ kind: 'text', content: goal, description: '用户任务目标' }]
  for (const dependency of dependencies) {
    inputs.push({ kind: 'artifact', ref: dependency, description: `上游任务 ${dependency} 的交付物` })
  }
  return inputs
}

/**
 * Assembles a validated, wave-scheduled RunPlan from a routing decision.
 * Kit is optional reference only; team membership always follows the decision and
 * hierarchy limits (depth, per-manager concurrency, max threads). All failures are loud AST_* errors.
 */
export function assembleTeam(input: AssembleTeamInput): RunPlan {
  const { manifest, decision, goal, runId } = input

  if (goal.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'goal must be a non-empty string', { field: 'goal' })
  }
  if (runId.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'runId must be a non-empty string', { field: 'runId' })
  }

  const executionPolicy: string = manifest.hierarchy.execution_policy
  if (executionPolicy !== 'wave') {
    throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Unsupported execution_policy: ${executionPolicy} (expected wave)`, {
      execution_policy: executionPolicy,
    })
  }

  // Structural decision checks reuse the contract validator (single source of truth).
  const parsedDecision = validateRoutingDecision(decision)

  const expectedPolicyHash = manifest.sources.policy_hash
  for (const provided of [input.policyHash, parsedDecision.policy_hash]) {
    if (provided !== undefined && provided !== expectedPolicyHash) {
      throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'Policy hash does not match the runtime manifest', {
        expected: expectedPolicyHash,
        actual: provided,
      })
    }
  }
  const policyHash = input.policyHash ?? parsedDecision.policy_hash ?? expectedPolicyHash

  const rosterIds = new Set(manifest.roster.ids)
  const roleById = new Map<string, Role>(manifest.roles.map((role) => [role.id, role]))
  const selected = [parsedDecision.primary, ...parsedDecision.supporting]

  for (const roleId of selected) {
    if (!rosterIds.has(roleId) || !roleById.has(roleId)) {
      throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Routing decision references unknown role: ${roleId}`, {
        role: roleId,
      })
    }
  }

  const maxThreads = manifest.hierarchy.recommended_max_threads
  if (parsedDecision.team_size > maxThreads) {
    throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Team size ${parsedDecision.team_size} exceeds recommended_max_threads ${maxThreads}`, {
      team_size: parsedDecision.team_size,
      recommended_max_threads: maxThreads,
    })
  }

  const managers = manifest.hierarchy.managers
  const coordinator = manifest.hierarchy.coordinator
  const isDelegatingRole = (roleId: string): boolean =>
    roleId === coordinator || Object.prototype.hasOwnProperty.call(managers, roleId)

  if (parsedDecision.supporting.length > 0 && !isDelegatingRole(parsedDecision.primary)) {
    throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Leaf role ${parsedDecision.primary} cannot delegate to supporting roles`, {
      role: parsedDecision.primary,
      supporting: [...parsedDecision.supporting],
    })
  }

  const kit = resolveKit(manifest, input.kitId, selected, rosterIds)

  const effectiveMaxDepth = Math.min(manifest.hierarchy.max_depth, manifest.policy.maxDepth)

  // Build the delegation tree: explicit role_refs (e.g. cto -> pe) win, otherwise
  // supporting roles report to the primary role.
  const parentRoleOf = new Map<string, string | null>()
  parentRoleOf.set(parsedDecision.primary, null)
  for (const roleId of parsedDecision.supporting) {
    let hierarchyParent: string | undefined
    for (const candidate of selected) {
      if (candidate === roleId) continue
      const manager = managers[candidate]
      if (manager !== undefined && manager.role_refs.includes(roleId)) {
        hierarchyParent = candidate
        break
      }
    }
    parentRoleOf.set(roleId, hierarchyParent ?? parsedDecision.primary)
  }

  const depthByRole = new Map<string, number>([[parsedDecision.primary, 0]])
  const depthFor = (roleId: string, stack: Set<string>): number => {
    const cached = depthByRole.get(roleId)
    if (cached !== undefined) return cached
    if (stack.has(roleId)) {
      throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Delegation cycle detected at role ${roleId}`, { role: roleId })
    }
    const parent = parentRoleOf.get(roleId)
    if (parent === null || parent === undefined) {
      depthByRole.set(roleId, 0)
      return 0
    }
    stack.add(roleId)
    const depth = depthFor(parent, stack) + 1
    stack.delete(roleId)
    depthByRole.set(roleId, depth)
    return depth
  }
  for (const roleId of selected) depthFor(roleId, new Set())

  for (const roleId of selected) {
    const depth = depthByRole.get(roleId) ?? 0
    if (depth > effectiveMaxDepth) {
      throw new AstError(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, `Task depth ${depth} for role ${roleId} exceeds max depth ${effectiveMaxDepth}`, {
        role: roleId,
        depth,
        max_depth: manifest.hierarchy.max_depth,
        policy_max_depth: manifest.policy.maxDepth,
      })
    }
    const parentRole = parentRoleOf.get(roleId)
    if (parentRole !== null && parentRole !== undefined) {
      if (!isDelegatingRole(parentRole)) {
        throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Leaf role ${parentRole} cannot delegate to ${roleId}`, {
          parent: parentRole,
          child: roleId,
        })
      }
      const group = manifest.specialists[parentRole]
      if (group !== undefined && depth > group.required_max_depth) {
        throw new AstError(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, `Task depth ${depth} for role ${roleId} exceeds required_max_depth ${group.required_max_depth} under ${parentRole}`, {
          role: roleId,
          parent: parentRole,
          depth,
          required_max_depth: group.required_max_depth,
        })
      }
    }
  }

  const childrenByParent = new Map<string, string[]>()
  for (const roleId of selected) {
    const parentRole = parentRoleOf.get(roleId)
    if (parentRole === null || parentRole === undefined) continue
    const children = childrenByParent.get(parentRole) ?? []
    children.push(roleId)
    childrenByParent.set(parentRole, children)
  }
  for (const [parentRole, children] of childrenByParent) {
    const manager = managers[parentRole]
    if (manager !== undefined) {
      if (children.length > manager.max_concurrent_children) {
        throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Role ${parentRole} delegated ${children.length} children, exceeding max_concurrent_children ${manager.max_concurrent_children}`, {
          parent: parentRole,
          children,
          max_concurrent_children: manager.max_concurrent_children,
        })
      }
    } else if (parentRole !== coordinator) {
      throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Leaf role ${parentRole} cannot delegate to ${children.join(', ')}`, {
        parent: parentRole,
        children,
      })
    }
  }

  interface TaskDraft {
    roleId: string
    node: PlannedTaskNode
    depth: number
    parentRole: string | null
    taskId: string
  }

  const drafts: TaskDraft[] = []
  const taskIdByRole = new Map<string, string>()
  const nextTaskId = (suffix: string): string => `task-${drafts.length + 1}-${suffix}`

  for (const roleId of selected) {
    const taskId = `task-${drafts.length + 1}-${roleId}`
    taskIdByRole.set(roleId, taskId)
    drafts.push({
      roleId,
      node: roleId === parsedDecision.primary ? 'primary' : 'supporting',
      depth: depthByRole.get(roleId) ?? 0,
      parentRole: parentRoleOf.get(roleId) ?? null,
      taskId,
    })
  }

  const governorInTeam = selected.includes(GOVERNOR_ROLE_ID)
  const governorAvailable = roleById.has(GOVERNOR_ROLE_ID)
  const reviewReasons = detectReviewTriggers(goal, parsedDecision.intent, manifest)
  const reviewRequired = reviewReasons.length > 0 || governorInTeam

  let governorReview: GovernorReviewPlan
  if (governorInTeam) {
    governorReview = {
      required: reviewRequired,
      reviewer: GOVERNOR_ROLE_ID,
      task_id: taskIdByRole.get(GOVERNOR_ROLE_ID) ?? null,
      added: false,
      reasons: reviewReasons,
      note: null,
    }
  } else if (reviewRequired && governorAvailable) {
    const taskId = nextTaskId('governor-review')
    drafts.push({
      roleId: GOVERNOR_ROLE_ID,
      node: 'governor_review',
      depth: Math.min(1, effectiveMaxDepth),
      parentRole: null,
      taskId,
    })
    governorReview = {
      required: true,
      reviewer: GOVERNOR_ROLE_ID,
      task_id: taskId,
      added: true,
      reasons: reviewReasons,
      note: null,
    }
  } else if (reviewRequired) {
    governorReview = {
      required: true,
      reviewer: null,
      task_id: null,
      added: false,
      reasons: reviewReasons,
      note: 'Independent review is required but the manifest has no governor role',
    }
  } else {
    governorReview = { required: false, reviewer: null, task_id: null, added: false, reasons: [], note: null }
  }

  const dependenciesByTask = new Map<string, string[]>()
  for (const draft of drafts) {
    const dependencies = new Set<string>()
    if (draft.parentRole !== null) {
      const parentTaskId = taskIdByRole.get(draft.parentRole)
      if (parentTaskId !== undefined) dependencies.add(parentTaskId)
    }
    if (draft.node === 'governor_review') {
      for (const roleId of selected) {
        const producerTaskId = taskIdByRole.get(roleId)
        if (producerTaskId !== undefined) dependencies.add(producerTaskId)
      }
    } else if (draft.roleId === GOVERNOR_ROLE_ID && draft.node === 'supporting') {
      // An explicitly routed governor reviews every other producer's output.
      for (const roleId of selected) {
        if (roleId === GOVERNOR_ROLE_ID) continue
        const producerTaskId = taskIdByRole.get(roleId)
        if (producerTaskId !== undefined) dependencies.add(producerTaskId)
      }
    }
    dependencies.delete(draft.taskId)
    dependenciesByTask.set(draft.taskId, [...dependencies])
  }

  const waveByTask = new Map<string, number>()
  let remaining = drafts.length
  while (remaining > 0) {
    let progressed = false
    for (const draft of drafts) {
      if (waveByTask.has(draft.taskId)) continue
      const dependencies = dependenciesByTask.get(draft.taskId) ?? []
      if (!dependencies.every((dependency) => waveByTask.has(dependency))) continue
      const maxDependencyWave = dependencies.reduce((max, dependency) => Math.max(max, waveByTask.get(dependency) ?? 0), -1)
      waveByTask.set(draft.taskId, maxDependencyWave + 1)
      remaining -= 1
      progressed = true
    }
    if (!progressed) {
      throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'Task dependency cycle detected', {
        tasks: drafts.filter((draft) => !waveByTask.has(draft.taskId)).map((draft) => draft.taskId),
      })
    }
  }

  const maxWaveSize = new Map<number, number>()
  for (const draft of drafts) {
    const wave = waveByTask.get(draft.taskId) ?? 0
    maxWaveSize.set(wave, (maxWaveSize.get(wave) ?? 0) + 1)
  }
  for (const [wave, count] of maxWaveSize) {
    if (count > maxThreads) {
      throw new AstError(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `Wave ${wave} has ${count} concurrent tasks, exceeding recommended_max_threads ${maxThreads}`, {
        wave,
        tasks: count,
        recommended_max_threads: maxThreads,
      })
    }
  }

  const canRoleDelegate = (roleId: string, depth: number): boolean => {
    if (roleId === GOVERNOR_ROLE_ID) return false
    if (!isDelegatingRole(roleId)) return false
    if (depth >= effectiveMaxDepth) return false
    const group = manifest.specialists[roleId]
    if (group !== undefined && depth >= group.required_max_depth) return false
    return true
  }

  const draftOrder = new Map(drafts.map((draft, index) => [draft.taskId, index]))
  const planned: PlannedTask[] = drafts.map((draft) => {
    const role = roleById.get(draft.roleId)
    if (role === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role while planning: ${draft.roleId}`, { role: draft.roleId })
    }
    const binding = bindSkills({ manifest, roleId: role.id, layer: 'standard' })
    const dependencies = dependenciesByTask.get(draft.taskId) ?? []
    const wave = waveByTask.get(draft.taskId) ?? 0
    const childRoles = childrenByParent.get(role.id) ?? []
    const childTaskIds = childRoles
      .map((childRole) => taskIdByRole.get(childRole))
      .filter((childTaskId): childTaskId is string => childTaskId !== undefined)
    const canDelegate = canRoleDelegate(role.id, draft.depth)
    const isLeaf = !canDelegate
    const isGovernor = role.id === GOVERNOR_ROLE_ID

    let goalText: string
    if (draft.node === 'primary') {
      goalText = `作为主责 ${role.name}（${role.id}），${goal}`
    } else if (draft.node === 'governor_review') {
      goalText = `作为独立复核者 ${role.name}，复核「${goal}」的重大结论、证据与放行条件`
    } else if (isGovernor) {
      goalText = `作为复核者 ${role.name}，独立复核「${goal}」的交付结论与证据`
    } else {
      goalText = `作为协作角色 ${role.name}（${role.id}），为「${goal}」提供 ${role.outputs.join('、')}`
    }

    const allowedSources = [...new Set([role.path, ...(role.source_files?.map((file) => file.path) ?? [])])]
    const artifacts: TaskArtifact[] = role.outputs.map((output) => ({
      name: output,
      description: `${role.name} 的交付物：${output}`,
      required: true,
    }))
    const boundaries = [role.boundary, `不适用范围：${role.do_not_use_when}`]
    if (!canDelegate) boundaries.push('叶子任务：不得再委派子任务')
    if (isGovernor) boundaries.push('独立复核：不得修改被审交付物，复核结论不受主责覆盖')
    const acceptance = isGovernor
      ? [
          `给出放行门决定：approve/reject/pending（覆盖 ${role.outputs.join('、')}）`,
          '逐条核对原始声明与可复核证据，记录异议与风险升级',
        ]
      : [`交付 ${role.outputs.join('、')}`, '结论附可复核证据，并列出未决风险']
    const returnFormat = isGovernor
      ? 'markdown：放行门决定 + 逐条证据核对 + 异议与风险升级'
      : `markdown：任务结论 + 证据 + 产物清单（${role.outputs.join('、')}）+ 未决风险`

    const parentTaskId = draft.parentRole === null ? null : (taskIdByRole.get(draft.parentRole) ?? null)
    const packet: TaskPacket = {
      schemaVersion: 1,
      task_id: draft.taskId,
      run_id: runId,
      parent_task_id: parentTaskId,
      role: role.id,
      depth: draft.depth,
      wave,
      goal: goalText,
      inputs: buildInputs(goal, dependencies),
      allowed_sources: allowedSources,
      artifacts,
      boundaries,
      acceptance,
      dependencies,
      return_format: returnFormat,
      skill_allowlist: binding.allowlist,
    }
    const validated = validateTaskPacket(packet, manifest)
    return {
      task: validated,
      node: draft.node,
      isLeaf,
      canDelegate,
      children: childTaskIds,
      skill_binding: binding,
    }
  })

  planned.sort((left, right) => {
    const waveDelta = left.task.wave - right.task.wave
    if (waveDelta !== 0) return waveDelta
    return (draftOrder.get(left.task.task_id) ?? 0) - (draftOrder.get(right.task.task_id) ?? 0)
  })

  const waveNumbers = [...new Set(planned.map((task) => task.task.wave))].sort((left, right) => left - right)
  const waves: PlanWave[] = waveNumbers.map((wave) => {
    const tasksInWave = planned.filter((task) => task.task.wave === wave)
    return {
      wave,
      task_ids: tasksInWave.map((task) => task.task.task_id),
      roles: tasksInWave.map((task) => task.task.role),
    }
  })

  return {
    schemaVersion: 1,
    run_id: runId,
    goal,
    contract_hash: manifest.contract_hash,
    policy_hash: policyHash,
    kit,
    decision: { ...parsedDecision, supporting: [...parsedDecision.supporting] },
    execution_policy: 'wave',
    effective_max_depth: effectiveMaxDepth,
    team_size: parsedDecision.team_size,
    member_roles: [...selected],
    governor_review: governorReview,
    tasks: planned,
    waves,
  }
}
