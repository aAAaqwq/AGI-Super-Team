import {
  AST_ERROR_CODES,
  AstError,
  PolicyConfigSchema,
  isSafeRelativePath,
  type Hierarchy,
  type PolicyConfig,
  type RuntimeManifest,
} from '@ast/contracts'

export const POLICY_ACTIONS = ['tool', 'skill', 'subagent', 'model', 'file'] as const
export type PolicyAction = (typeof POLICY_ACTIONS)[number]
export type PolicyDecisionKind = 'allow' | 'deny' | 'ask'

export interface PolicyRequest {
  role: string
  action: PolicyAction
  toolName?: string
  skillId?: string
  subagentId?: string
  target?: string
  model?: string
  path?: string
  depth?: number
  concurrentChildren?: number
  irreversible?: boolean
  approvalAction?: string
  operation?: string
}

export interface PolicyDecision {
  decision: PolicyDecisionKind
  code?: string
  reason: string
}

export interface PolicyRoleLike {
  id: string
  skills: {
    required: ReadonlyArray<string>
    optional: ReadonlyArray<string>
    harness_specific: ReadonlyArray<string>
    recommended_external: ReadonlyArray<string>
  }
}

export type ScopedListInput =
  | ReadonlyArray<string>
  | Readonly<Record<string, ReadonlyArray<string>>>

export interface PolicyGuardContext {
  roles?: ReadonlyArray<PolicyRoleLike>
  roster?: ReadonlyArray<string>
  hierarchy?: Hierarchy
  skills?: ReadonlyArray<{ id: string }>
  /** Tools declared per role (or globally) — the only tools allowed when undeclared tools are off. */
  declaredTools?: ScopedListInput
  allowedModels?: ScopedListInput
  allowedPaths?: ScopedListInput
}

export type PolicyGuardSource = RuntimeManifest | PolicyConfig

interface NormalizedScopedList {
  global: ReadonlySet<string>
  byRole: ReadonlyMap<string, ReadonlySet<string>>
}

interface ApprovalCategory {
  category: string
  tokens: ReadonlyArray<string>
}

const KNOWN_ACTIONS: ReadonlySet<string> = new Set(POLICY_ACTIONS)
const APPROVAL_CANDIDATE_KEYS = [
  'approvalAction',
  'operation',
  'toolName',
  'skillId',
  'subagentId',
  'target',
  'model',
  'path',
] as const
const STRING_REQUEST_KEYS = [
  'role',
  'action',
  'toolName',
  'skillId',
  'subagentId',
  'target',
  'model',
  'path',
  'approvalAction',
  'operation',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isManifestLike(source: unknown): source is RuntimeManifest {
  return (
    isRecord(source) &&
    isRecord(source['policy']) &&
    Array.isArray(source['roles']) &&
    isRecord(source['hierarchy']) &&
    isRecord(source['roster'])
  )
}

function normalizeScopedList(input: ScopedListInput | undefined): NormalizedScopedList | null {
  if (input === undefined) return null
  if (Array.isArray(input)) {
    return { global: new Set(input), byRole: new Map() }
  }
  const byRole = new Map<string, ReadonlySet<string>>()
  for (const [role, items] of Object.entries(input)) {
    byRole.set(role, new Set(items))
  }
  return { global: new Set(), byRole }
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}

/**
 * Match an approval category (from policy config) against a request field using
 * delimiter-aware tokens so e.g. `payment` matches `payment.create` but not an
 * unrelated substring. Categories are config-driven; no single hardcoded lexicon.
 */
function matchesApprovalCategory(
  candidate: string,
  category: string,
  categoryTokens: ReadonlyArray<string>,
): boolean {
  const normalizedCandidate = candidate.trim().toLowerCase()
  const normalizedCategory = category.trim().toLowerCase()
  if (normalizedCandidate.length === 0 || normalizedCategory.length === 0) return false
  if (normalizedCandidate === normalizedCategory) return true
  if (categoryTokens.length === 0) return normalizedCandidate.includes(normalizedCategory)
  const candidateTokens = tokenize(candidate)
  if (candidateTokens.length < categoryTokens.length) return false
  for (let start = 0; start <= candidateTokens.length - categoryTokens.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < categoryTokens.length; offset += 1) {
      if (candidateTokens[start + offset] !== categoryTokens[offset]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

function nonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : value
}

function deny(code: string, reason: string): PolicyDecision {
  return { decision: 'deny', code, reason }
}

/**
 * PolicyGuard evaluates agent -> skill/subagent/tool/model/file requests against
 * the effective manifest policy. It can only tighten: effective approvals are the
 * union with the absolute floor, depth/concurrency take the strictest limit, and
 * undeclared tools stay denied because the floor fixes `allowUndeclaredTools=false`.
 * There is deliberately no override/relax method.
 */
export class PolicyGuard {
  private readonly roster: ReadonlySet<string>
  private readonly roleSkills: ReadonlyMap<string, ReadonlySet<string>>
  private readonly manifestSkills: ReadonlySet<string> | null
  private readonly hierarchy: Hierarchy | null
  private readonly approvalCategories: ReadonlyArray<ApprovalCategory>
  private readonly maxDepth: number
  private readonly maxConcurrentChildren: number
  private readonly allowUndeclaredTools: boolean
  private readonly declaredTools: NormalizedScopedList | null
  private readonly allowedModels: NormalizedScopedList | null
  private readonly allowedPaths: NormalizedScopedList | null

  constructor(source: PolicyGuardSource, context: PolicyGuardContext = {}) {
    if (!isRecord(source)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'PolicyGuard requires a manifest or policy config')
    }
    const manifest = isManifestLike(source) ? source : null
    const rawPolicy: unknown = manifest !== null ? manifest.policy : source
    const parsed = PolicyConfigSchema.safeParse(rawPolicy)
    if (!parsed.success) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid policy configuration', {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map((part) => String(part)).join('.'),
          message: issue.message,
        })),
      })
    }
    const policy = parsed.data
    const roles: ReadonlyArray<PolicyRoleLike> = manifest !== null ? manifest.roles : (context.roles ?? [])
    const rosterIds: ReadonlyArray<string> =
      manifest !== null ? manifest.roster.ids : (context.roster ?? roles.map((role) => role.id))
    const hierarchy: Hierarchy | null = manifest !== null ? manifest.hierarchy : (context.hierarchy ?? null)
    const skills: ReadonlyArray<{ id: string }> | undefined = manifest !== null ? manifest.skills : context.skills

    this.roster = new Set(rosterIds)
    const roleSkills = new Map<string, ReadonlySet<string>>()
    for (const role of roles) {
      roleSkills.set(
        role.id,
        new Set([
          ...role.skills.required,
          ...role.skills.optional,
          ...role.skills.harness_specific,
          ...role.skills.recommended_external,
        ]),
      )
    }
    this.roleSkills = roleSkills
    this.manifestSkills = skills !== undefined ? new Set(skills.map((skill) => skill.id)) : null
    this.hierarchy = hierarchy

    const preset = policy.presets[policy.preset]
    const effectiveApprovals = [
      ...new Set([
        ...policy.humanApprovalRequired,
        ...preset.humanApprovalRequired,
        ...policy.absoluteFloor.humanApprovalRequired,
      ]),
    ]
    this.approvalCategories = effectiveApprovals.map((category) => ({
      category,
      tokens: tokenize(category),
    }))
    this.maxDepth = Math.min(
      policy.maxDepth,
      preset.maxDepth,
      policy.absoluteFloor.maxDepth,
      hierarchy?.max_depth ?? Number.POSITIVE_INFINITY,
    )
    this.maxConcurrentChildren = Math.min(
      policy.maxConcurrentChildren,
      preset.maxConcurrentChildren,
      policy.absoluteFloor.maxConcurrentChildren,
    )
    this.allowUndeclaredTools = policy.allowUndeclaredTools && policy.absoluteFloor.allowUndeclaredTools

    this.declaredTools = normalizeScopedList(context.declaredTools)
    this.allowedModels = normalizeScopedList(context.allowedModels)
    this.allowedPaths = normalizeScopedList(context.allowedPaths)
    if (this.allowedPaths !== null) {
      for (const root of this.allowedPaths.global) {
        if (!isSafeRelativePath(root)) {
          throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Unsafe allowed path root: ${root}`, {
            path: root,
          })
        }
      }
      for (const roots of this.allowedPaths.byRole.values()) {
        for (const root of roots) {
          if (!isSafeRelativePath(root)) {
            throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Unsafe allowed path root: ${root}`, {
              path: root,
            })
          }
        }
      }
    }
  }

  evaluate(request: PolicyRequest): PolicyDecision {
    const raw: unknown = request
    if (!isRecord(raw)) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Malformed policy request')

    for (const key of STRING_REQUEST_KEYS) {
      const value = raw[key]
      if (value !== undefined && typeof value !== 'string') {
        return deny(AST_ERROR_CODES.AST_POLICY_DENIED, `${key} must be a string`)
      }
    }

    const role = nonEmptyString(raw, 'role')
    if (role === undefined) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Policy request requires a role')
    if (!this.roster.has(role)) return deny(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role: ${role}`)

    const action = nonEmptyString(raw, 'action')
    if (action === undefined || !KNOWN_ACTIONS.has(action)) {
      return deny(AST_ERROR_CODES.AST_POLICY_DENIED, `Unknown policy action: ${String(raw['action'])}`)
    }

    const depth = raw['depth']
    if (depth !== undefined) {
      if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0) {
        return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'depth must be a non-negative integer')
      }
      if (depth > this.maxDepth) {
        return deny(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, `Delegation depth ${depth} exceeds max depth ${this.maxDepth}`)
      }
    }

    const concurrentChildren = raw['concurrentChildren']
    if (concurrentChildren !== undefined) {
      if (
        typeof concurrentChildren !== 'number' ||
        !Number.isInteger(concurrentChildren) ||
        concurrentChildren < 0
      ) {
        return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'concurrentChildren must be a non-negative integer')
      }
      const manager = this.hierarchy?.managers[role]
      const limit = Math.min(
        this.maxConcurrentChildren,
        manager?.max_concurrent_children ?? Number.POSITIVE_INFINITY,
      )
      if (concurrentChildren > limit) {
        return deny(
          AST_ERROR_CODES.AST_POLICY_DENIED,
          `Concurrent children ${concurrentChildren} exceeds limit ${limit} for role ${role}`,
        )
      }
    }

    const irreversible = raw['irreversible']
    if (irreversible !== undefined && typeof irreversible !== 'boolean') {
      return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'irreversible must be a boolean')
    }

    switch (action as PolicyAction) {
      case 'tool': {
        const toolName = nonEmptyString(raw, 'toolName')
        if (toolName === undefined) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Tool request requires toolName')
        if (!this.allowUndeclaredTools && !this.isDeclaredTool(role, toolName)) {
          return deny(
            AST_ERROR_CODES.AST_POLICY_DENIED,
            `Tool ${toolName} is not declared for role ${role}`,
          )
        }
        break
      }
      case 'skill': {
        const skillId = nonEmptyString(raw, 'skillId')
        if (skillId === undefined) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Skill request requires skillId')
        const allowed = this.roleSkills.get(role)
        if (allowed === undefined || !allowed.has(skillId)) {
          return deny(
            AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED,
            `Skill ${skillId} is not allowed for role ${role}`,
          )
        }
        if (this.manifestSkills !== null && !this.manifestSkills.has(skillId)) {
          return deny(
            AST_ERROR_CODES.AST_SKILL_MISSING,
            `Skill ${skillId} is not present in the manifest skill index`,
          )
        }
        break
      }
      case 'subagent': {
        const subagentId = nonEmptyString(raw, 'subagentId')
        if (subagentId === undefined) {
          return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Subagent request requires subagentId')
        }
        if (!this.isDelegationAllowed(role, subagentId)) {
          return deny(
            AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
            `Role ${role} may not delegate to ${subagentId}`,
          )
        }
        break
      }
      case 'model': {
        const model = nonEmptyString(raw, 'model') ?? nonEmptyString(raw, 'target')
        if (model === undefined) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'Model request requires model')
        if (this.allowedModels !== null && !this.scopedContains(this.allowedModels, role, model)) {
          return deny(AST_ERROR_CODES.AST_POLICY_DENIED, `Model ${model} is not allowed for role ${role}`)
        }
        break
      }
      case 'file': {
        const filePath = nonEmptyString(raw, 'path') ?? nonEmptyString(raw, 'target')
        if (filePath === undefined) return deny(AST_ERROR_CODES.AST_POLICY_DENIED, 'File request requires path')
        if (!isSafeRelativePath(filePath)) {
          return deny(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Unsafe file path: ${filePath}`)
        }
        if (this.allowedPaths !== null && !this.isPathAllowed(role, filePath)) {
          return deny(
            AST_ERROR_CODES.AST_POLICY_DENIED,
            `File path ${filePath} is not allowed for role ${role}`,
          )
        }
        break
      }
    }

    // Denies above always win over ask: an unauthorized irreversible call must not be approvable.
    const approvalCategory = this.findApprovalCategory(raw)
    if (approvalCategory !== null || irreversible === true) {
      const reason =
        approvalCategory !== null
          ? `Human approval required for irreversible action: ${approvalCategory}`
          : 'Human approval required for irreversible action'
      return { decision: 'ask', code: AST_ERROR_CODES.AST_APPROVAL_REQUIRED, reason }
    }

    return { decision: 'allow', reason: `Allowed ${action} for role ${role}` }
  }

  private isDeclaredTool(role: string, toolName: string): boolean {
    if (this.declaredTools === null) return false
    return this.scopedContains(this.declaredTools, role, toolName)
  }

  private scopedContains(list: NormalizedScopedList, role: string, value: string): boolean {
    return list.global.has(value) || (list.byRole.get(role)?.has(value) ?? false)
  }

  private isDelegationAllowed(role: string, target: string): boolean {
    if (this.hierarchy === null) return false
    if (role === this.hierarchy.coordinator) {
      return target !== role && this.roster.has(target)
    }
    const manager = this.hierarchy.managers[role]
    if (manager === undefined) return false
    return manager.subagents.includes(target) || manager.role_refs.includes(target)
  }

  private isPathAllowed(role: string, filePath: string): boolean {
    if (this.allowedPaths === null) return true
    const roots = [...this.allowedPaths.global, ...(this.allowedPaths.byRole.get(role) ?? [])]
    return roots.some((root) => filePath === root || filePath.startsWith(`${root}/`))
  }

  private findApprovalCategory(raw: Record<string, unknown>): string | null {
    const candidates: string[] = []
    for (const key of APPROVAL_CANDIDATE_KEYS) {
      const value = raw[key]
      if (typeof value === 'string' && value.trim().length > 0) candidates.push(value)
    }
    for (const entry of this.approvalCategories) {
      for (const candidate of candidates) {
        if (matchesApprovalCategory(candidate, entry.category, entry.tokens)) return entry.category
      }
    }
    return null
  }
}
