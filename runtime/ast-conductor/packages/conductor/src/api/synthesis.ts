import {
  AST_ERROR_CODES,
  AstError,
  validateTaskPacket,
  type RuntimeManifest,
  type TaskInput,
  type TaskPacket,
} from '@ast/contracts'
import { GOVERNOR_ROLE_ID, type PlanWave, type PlannedTask, type RunPlan } from '../assembler/assembler.js'

/**
 * Opt-in final synthesis node: the coordinator (typically CEO) synthesizes the
 * producers' outputs plus the Governor review after the review task completes.
 * This mirrors the canary flow `ast-ceo -> manager-output -> ast-governor ->
 * ast-ceo-synthesis` without changing the default plan shape.
 */
export const SYNTHESIS_NODE = 'synthesis' as const
export type SynthesisPlannedTask = Omit<PlannedTask, 'node'> & { readonly node: typeof SYNTHESIS_NODE }

export function withPrimarySynthesisTask(plan: RunPlan, manifest: RuntimeManifest): RunPlan {
  const governorTaskId = plan.governor_review.task_id
  if (governorTaskId === null) {
    throw new AstError(
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
      'Cannot append a synthesis task: RunPlan has no governor review task',
    )
  }
  if (plan.tasks.some((planned) => (planned.node as string) === SYNTHESIS_NODE)) return plan

  const primaryPlanned =
    plan.tasks.find((planned) => planned.node === 'primary' && planned.task.role === plan.decision.primary) ??
    plan.tasks.find((planned) => planned.node === 'primary') ??
    plan.tasks[0]
  if (primaryPlanned === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Cannot append a synthesis task to an empty RunPlan')
  }
  const roleId = primaryPlanned.task.role
  if (roleId === GOVERNOR_ROLE_ID) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Governor cannot aggregate a synthesis task')
  }

  const producerTasks = plan.tasks.filter(
    (planned) =>
      planned.task.role !== GOVERNOR_ROLE_ID && planned.task.task_id !== primaryPlanned.task.task_id,
  )
  const dependencies = [
    ...new Set([governorTaskId, ...producerTasks.map((planned) => planned.task.task_id)]),
  ]
  const nextWave =
    Math.max(0, ...plan.tasks.map((planned) => planned.task.wave), ...plan.waves.map((wave) => wave.wave)) + 1
  const taskId = `task-${plan.tasks.length + 1}-${roleId}-synthesis`
  const roleName = manifest.roles.find((role) => role.id === roleId)?.name ?? roleId
  const producerRoles = producerTasks.map((planned) => planned.task.role)

  const inputs: TaskInput[] = [
    { kind: 'text', content: plan.goal, description: '用户任务目标' },
    ...dependencies.map((dependency) => ({
      kind: 'artifact' as const,
      ref: dependency,
      description: `上游任务 ${dependency} 的交付物或复核结论`,
    })),
  ]
  const base = primaryPlanned.task
  const { skill_allowlist: baseAllowlist, ...rest } = base
  const draft: TaskPacket = {
    ...rest,
    task_id: taskId,
    parent_task_id: null,
    depth: base.depth,
    wave: nextWave,
    goal: `作为 ${roleName} 综合「${plan.goal}」：基于各角色产出与 Governor 复核结论形成最终结论，不得覆盖 Governor 的异议`,
    inputs,
    boundaries: [
      ...base.boundaries,
      '综合阶段：必须在 Governor 复核之后；Governor 反对或证据不足时不得宣称完成或 verified',
    ],
    acceptance: [
      `综合 ${producerRoles.join('、') || '各角色'} 的产出与 Governor 复核决定，交付最终结论`,
      '明确记录 Governor 决定；不得忽略或覆盖 Governor 的反对意见',
    ],
    dependencies,
    ...(baseAllowlist !== undefined ? { skill_allowlist: baseAllowlist } : {}),
  }
  const validated = validateTaskPacket(draft, manifest)
  const synthesis: SynthesisPlannedTask = {
    task: validated,
    node: SYNTHESIS_NODE,
    isLeaf: true,
    canDelegate: false,
    children: [],
    skill_binding: primaryPlanned.skill_binding,
  }

  const waves: PlanWave[] = [
    ...plan.waves,
    { wave: nextWave, task_ids: [taskId], roles: [roleId] },
  ]
  return {
    ...plan,
    tasks: [...plan.tasks, synthesis as unknown as PlannedTask],
    waves,
  }
}
