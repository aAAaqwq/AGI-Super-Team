import { AST_ERROR_CODES, AstError, RoleIdSchema } from '@ast/contracts'

export const ROLE_BUDGET_EXCEEDED = 'AST_ROLE_BUDGET_EXCEEDED'

export interface RoleBudgets {
  readonly mode: 'soft' | 'hard'
  readonly limits: Readonly<Record<string, number>>
}

export type RoleBudgetStatus = {
  readonly role: string
  readonly used: number
  readonly limit: number
  readonly mode: RoleBudgets['mode']
  readonly reached: boolean
  readonly blocked: boolean
}

export function parseRoleBudgets(env: Readonly<Record<string, string | undefined>> = process.env): RoleBudgets {
  const mode = env.AST_BUDGET_MODE?.trim() || 'soft'
  if (mode !== 'soft' && mode !== 'hard') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'AST_BUDGET_MODE 必须是 soft 或 hard')
  }
  const raw = env.AST_ROLE_TOKEN_BUDGETS?.trim()
  if (!raw) return { mode, limits: {} }
  const invalid = () => new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'AST_ROLE_TOKEN_BUDGETS 必须是角色 ID 到正整数的 JSON 对象')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw invalid()
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid()
  for (const [role, limit] of Object.entries(value)) {
    if (!RoleIdSchema.safeParse(role).success || !Number.isSafeInteger(limit) || limit <= 0) throw invalid()
  }
  return { mode, limits: value as Record<string, number> }
}

export function roleBudgetStatus(
  role: string,
  used: number,
  budgets: RoleBudgets = parseRoleBudgets(),
): RoleBudgetStatus | undefined {
  const limit = budgets.limits[role]
  if (typeof limit !== 'number') return undefined
  const reached = used >= limit
  return { role, used, limit, mode: budgets.mode, reached, blocked: reached && budgets.mode === 'hard' }
}
