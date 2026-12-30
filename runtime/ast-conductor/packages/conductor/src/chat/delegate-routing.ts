import type { TaskPacket } from '@ast/contracts'
import type { AstModelConfig } from '@ast/runtime-dsh/provider-config'
import { GOVERNOR_ROLE_ID, type RunPlan } from '../assembler/assembler.js'
import type { AstDelegateArguments } from '../delegate/schema.js'
import type { PolicyGuard } from '../policy/guard.js'

/** The assembled plan, not the requested roster, knows whether policy added a review. */
export function simpleDelegateTask(
  plan: RunPlan,
  complexity: AstDelegateArguments['complexity'],
): TaskPacket | undefined {
  if (complexity !== 'simple' || plan.governor_review.required || plan.decision.assumption !== null) return
  const [planned] = plan.tasks
  if (plan.tasks.length !== 1 || planned?.node !== 'primary') return
  const { task } = planned
  if (task.role === GOVERNOR_ROLE_ID || plan.kit?.reviewers.includes(task.role)) return
  if (task.depth !== 0 || task.parent_task_id !== null || task.dependencies.length !== 0) return
  return task
}

export type DelegateModelGuard = Pick<PolicyGuard, 'evaluate'>

export function isolatedTaskModel(input: {
  readonly role: string
  readonly simpleModel: string | undefined
  readonly config: AstModelConfig | undefined
  readonly chatModel: string | undefined
  readonly schedulerModel: string | undefined
  readonly policyGuard: DelegateModelGuard | undefined
}): string | undefined {
  const { role, simpleModel, config, chatModel, schedulerModel, policyGuard } = input
  if (!simpleModel || chatModel || config?.roleModels?.[role]) return
  // The CLI also passes its default through the scheduler. A different route is explicit.
  const model = schedulerModel && schedulerModel !== config?.defaultModel ? schedulerModel : simpleModel
  if (model === config?.defaultModel) return
  if (policyGuard && policyGuard.evaluate({ role, action: 'model', model }).decision !== 'allow') return
  return model
}
