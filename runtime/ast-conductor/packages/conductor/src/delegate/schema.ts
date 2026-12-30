import {
  AST_ERROR_CODES,
  AstError,
  RoutingDecisionSchema,
  generateJsonSchema,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import { evaluateDelegationAllowed } from './delegation-bridge.js'

export const AST_DELEGATE_TOOL_NAME = 'ast_delegate'

const ALLOWED_FIELDS = new Set(['brief', 'primary', 'supporting', 'intent', 'assumption', 'complexity'])
const COMPLEXITIES = ['simple', 'standard', 'complex'] as const

/** Trimmed, validated ast_delegate arguments before server-side team_size/decision derivation. */
export interface AstDelegateArguments {
  readonly brief: string
  readonly primary: string
  readonly supporting: readonly string[]
  readonly intent: string | null
  readonly assumption: string | null
  readonly complexity?: (typeof COMPLEXITIES)[number]
}

export interface AstDelegateValidationIssue {
  readonly field: string
  readonly code: string
  readonly message: string
}

export type AstDelegateValidationResult =
  | {
      readonly ok: true
      readonly args: AstDelegateArguments
      readonly decision: RoutingDecision
      readonly teamSize: number
    }
  | {
      readonly ok: false
      readonly errors: readonly AstDelegateValidationIssue[]
      readonly code: string
      readonly message: string
    }

const ROUTING_PROPERTIES = (() => {
  const generated = generateJsonSchema('routing-decision') as { properties?: Record<string, Record<string, unknown>> }
  return generated.properties ?? {}
})()

function propertySchema(name: string): Record<string, unknown> {
  const property = ROUTING_PROPERTIES[name]
  return property === undefined ? {} : structuredClone(property)
}

/**
 * Tool input schema derived from the contracts `routing-decision` JSON Schema:
 * Complexity is only a model hint; it never alters the contract RoutingDecision.
 * `team_size` is computed server-side; confidence/escalation_reason are gone.
 */
export function astDelegateInputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      brief: {
        type: 'string',
        minLength: 1,
        description: '交给下级团队的任务说明，必须写清背景、约束和期望产出。',
      },
      primary: {
        ...propertySchema('primary'),
        description: '主责角色 id（manifest roster 中的角色，不能是 ceo）。',
      },
      supporting: {
        ...propertySchema('supporting'),
        description: '协作角色 id 列表；不能重复，不能包含 primary 或 ceo。可省略。',
        default: [],
      },
      intent: {
        ...propertySchema('intent'),
        description: '可选：这次委派的意图（参考信息，不是关键词表）。',
      },
      complexity: {
        type: 'string',
        enum: [...COMPLEXITIES],
        description: '只将目标明确、独立、低风险且无需复核的单人任务标为 simple；有疑问时省略。',
      },
      assumption: {
        ...propertySchema('assumption'),
        description: '可选：如果任务说明有未确认假设，写在这里；否则省略或 null。',
      },
    },
    required: ['brief', 'primary'],
    additionalProperties: false,
  }
}

export function astDelegateToolDefinition(): {
  name: string
  description: string
  inputSchema: Record<string, unknown>
} {
  return {
    name: AST_DELEGATE_TOOL_NAME,
    description:
      '把需要专业能力的工作委派给一个或多个 C-suite 角色，由 AST Conductor 调度执行并返回每个任务的结果、产物与复核结论。' +
      '简单问题不要调用本工具，直接回答。每次调用只接一个 brief：primary 与 supporting 共同完成同一份任务，' +
      '不会各自拆分工作线；多条互不依赖的工作线必须分别多次调用 ast_delegate，并按意图路由为每条工作线指定对应的主责角色' +
      '（参考 orchestrate-agi-super-team 的意图路由表）。' +
      'brief 必须写清背景与期望产出；primary 是主责角色（不能是 ceo）；supporting 是协作角色。' +
      '团队规模由服务端计算，不要传 team_size / confidence / escalation_reason。',
    inputSchema: astDelegateInputJsonSchema(),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function issue(field: string, code: string, message: string): AstDelegateValidationIssue {
  return { field, code, message }
}

function failure(errors: readonly AstDelegateValidationIssue[]): AstDelegateValidationResult {
  const first = errors[0]
  const code = first?.code ?? AST_ERROR_CODES.AST_SCHEMA_INVALID
  const message = `委派参数未通过校验（${errors.length} 项）：${errors.map((item) => item.message).join('；')}`
  return { ok: false, errors, code, message }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function validateRoleId(field: string, value: unknown, errors: AstDelegateValidationIssue[]): string | undefined {
  const schema = RoutingDecisionSchema.shape.primary
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const detail = parsed.error.issues[0]?.message ?? 'role id 格式非法'
    errors.push(issue(field, AST_ERROR_CODES.AST_SCHEMA_INVALID, `${field} must be a role id (${detail})`))
    return undefined
  }
  return parsed.data
}

function checkRoster(field: string, roleId: string, roster: ReadonlySet<string>, errors: AstDelegateValidationIssue[]): boolean {
  if (roster.has(roleId)) return true
  errors.push(
    issue(field, AST_ERROR_CODES.AST_UNKNOWN_ROLE, `${field} 角色 "${roleId}" 不在 manifest roster 中`),
  )
  return false
}

/**
 * Validate raw `ast_delegate` arguments and derive the contract RoutingDecision.
 *
 * Rules (spec §3.4): roster membership; supporting distinct and excluding
 * primary; primary != coordinator; team_size computed and bounded by
 * recommended_max_threads; evaluateDelegationAllowed must pass for every target.
 * No child run is created unless validation succeeds.
 */
export function validateAstDelegateArguments(
  manifest: RuntimeManifest,
  raw: unknown,
): AstDelegateValidationResult {
  const errors: AstDelegateValidationIssue[] = []
  if (!isRecord(raw)) {
    return failure([issue('', AST_ERROR_CODES.AST_SCHEMA_INVALID, '入参必须是 JSON 对象')])
  }

  for (const key of Object.keys(raw)) {
    if (ALLOWED_FIELDS.has(key)) continue
    const hint = key === 'team_size' ? '（team_size 由服务端计算）' : key === 'confidence' || key === 'escalation_reason' ? '（不再需要）' : ''
    errors.push(issue(key, AST_ERROR_CODES.AST_SCHEMA_INVALID, `不支持字段 ${key}${hint}`))
  }

  let brief: string | undefined
  if (typeof raw['brief'] !== 'string' || raw['brief'].trim().length === 0) {
    errors.push(issue('brief', AST_ERROR_CODES.AST_SCHEMA_INVALID, 'brief 必须是非空字符串'))
  } else {
    brief = raw['brief'].trim()
  }

  const coordinator = manifest.hierarchy.coordinator
  const roster = new Set(manifest.roster.ids)
  const roleIds = new Set(manifest.roles.map((role) => role.id))

  const primary = validateRoleId('primary', raw['primary'], errors)
  let primaryOk = false
  if (primary !== undefined) {
    primaryOk = checkRoster('primary', primary, roster, errors)
    if (primary === coordinator) {
      errors.push(
        issue('primary', AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `primary 不能是协调者 ${coordinator}，请指定具体执行角色`),
      )
      primaryOk = false
    }
  }

  const supporting: string[] = []
  const rawSupporting = raw['supporting']
  if (rawSupporting === undefined) {
    // Default to an empty supporting list.
  } else if (!Array.isArray(rawSupporting)) {
    errors.push(issue('supporting', AST_ERROR_CODES.AST_SCHEMA_INVALID, 'supporting 必须是角色 id 数组'))
  } else {
    const seen = new Set<string>()
    rawSupporting.forEach((entry, index) => {
      const field = `supporting[${index}]`
      const roleId = validateRoleId(field, entry, errors)
      if (roleId === undefined) return
      checkRoster(field, roleId, roster, errors)
      if (roleId === coordinator) {
        errors.push(
          issue(field, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `supporting 不能包含协调者 ${coordinator}`),
        )
        return
      }
      if (primary !== undefined && roleId === primary) {
        errors.push(issue(field, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, `supporting 不能包含 primary（${roleId}）`))
        return
      }
      if (seen.has(roleId)) {
        errors.push(issue(field, AST_ERROR_CODES.AST_SCHEMA_INVALID, `supporting 中角色 "${roleId}" 重复`))
        return
      }
      seen.add(roleId)
      supporting.push(roleId)
    })
  }

  const teamSize = 1 + supporting.length
  const maxThreads = manifest.hierarchy.recommended_max_threads
  if (teamSize > maxThreads) {
    errors.push(
      issue(
        'supporting',
        AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
        `团队规模 ${teamSize} 超过 recommended_max_threads（${maxThreads}）`,
      ),
    )
  }

  let intent: string | null = null
  const rawIntent = raw['intent']
  if (rawIntent !== undefined) {
    const parsed = RoutingDecisionSchema.shape.intent.safeParse(rawIntent)
    if (!parsed.success) {
      errors.push(issue('intent', AST_ERROR_CODES.AST_SCHEMA_INVALID, 'intent 必须是非空字符串'))
    } else {
      intent = parsed.data
    }
  }

  const rawComplexity = Object.hasOwn(raw, 'complexity') ? raw['complexity'] : undefined
  const complexity = COMPLEXITIES.find((value) => value === rawComplexity)
  if (rawComplexity !== undefined && complexity === undefined) {
    errors.push(issue('complexity', AST_ERROR_CODES.AST_SCHEMA_INVALID, `complexity 必须是 ${COMPLEXITIES.join('、')} 之一`))
  }

  let assumption: string | null = null
  const rawAssumption = raw['assumption']
  if (rawAssumption !== undefined && rawAssumption !== null) {
    const parsed = RoutingDecisionSchema.shape.assumption.safeParse(rawAssumption)
    if (!parsed.success || parsed.data === null) {
      errors.push(issue('assumption', AST_ERROR_CODES.AST_SCHEMA_INVALID, 'assumption 必须是非空字符串或 null'))
    } else {
      assumption = parsed.data
    }
  }

  // Delegation authority: the coordinator must be allowed to reach every target.
  const targets: Array<{ field: string; role: string }> = []
  if (primary !== undefined) targets.push({ field: 'primary', role: primary })
  supporting.forEach((role, index) => targets.push({ field: `supporting[${index}]`, role }))
  for (const target of targets) {
    const decision = evaluateDelegationAllowed(manifest, {
      callerRole: coordinator,
      targetRole: target.role,
      currentDepth: 0,
      activeChildren: 0,
    })
    if (decision.allowed) continue
    const code = decision.code === AST_ERROR_CODES.AST_DEPTH_EXCEEDED
      ? AST_ERROR_CODES.AST_DEPTH_EXCEEDED
      : decision.code === AST_ERROR_CODES.AST_UNKNOWN_ROLE
        ? AST_ERROR_CODES.AST_UNKNOWN_ROLE
        : AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN
    errors.push(issue(target.field, code, `无法委派给 ${target.role}：${decision.reason}`))
  }

  if (errors.length > 0 || brief === undefined || primary === undefined || !primaryOk) {
    if (errors.length === 0) {
      errors.push(issue('', AST_ERROR_CODES.AST_SCHEMA_INVALID, '委派参数无效'))
    }
    return failure(errors)
  }

  // Ensure every target is a real manifest role (roster entries may be overlays).
  for (const roleId of [primary, ...supporting]) {
    if (!roleIds.has(roleId)) {
      errors.push(issue('', AST_ERROR_CODES.AST_UNKNOWN_ROLE, `角色 "${roleId}" 没有 manifest 角色定义`))
    }
  }
  if (errors.length > 0) return failure(errors)

  const derivedIntent = intent ?? truncate(`delegate: ${brief}`, 200)
  const decision: RoutingDecision = {
    schemaVersion: 1,
    intent: derivedIntent,
    primary,
    supporting,
    team_size: teamSize,
    escalation_reason: null,
    // The coordinator explicitly chose this team; no model confidence applies.
    confidence: 1,
    assumption,
    policy_hash: manifest.sources.policy_hash,
  }
  try {
    validateRoutingDecision(decision, manifest)
  } catch (error) {
    const code = error instanceof AstError ? error.code : AST_ERROR_CODES.AST_SCHEMA_INVALID
    const message = error instanceof Error ? error.message : '委派决策未通过契约校验'
    return failure([issue('', code, message)])
  }

  return {
    ok: true,
    args: { brief, primary, supporting, intent: derivedIntent, assumption, ...(complexity ? { complexity } : {}) },
    decision,
    teamSize,
  }
}
