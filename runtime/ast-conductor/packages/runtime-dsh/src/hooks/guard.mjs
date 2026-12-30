/**
 * Dependency-free policy evaluator for the dsh host plugin.
 *
 * This mirrors the decision semantics of packages/conductor/src/policy/guard.ts
 * without importing the TypeScript workspace package (dsh loads this file
 * directly with Node, no build step). Both read the same runtime-manifest
 * policy: role skill whitelist, hierarchy delegation whitelist, undeclared tool
 * denial, and human approval categories. The floor is monotonic — callers may
 * only add approvals/narrow declared tools, never relax the manifest policy.
 */

import {
  DELEGATE_MCP_TOOLS,
  delegateMcpToolsForRole,
  isDelegateMcpToolForRole,
} from '../delegate-mcp.mjs'
import {
  GOVERNOR_REVIEW_TOOL_NAME,
  GOVERNOR_REVIEW_WIRE_TOOL_NAME,
  GOVERNOR_ROLE_ID,
  specialistIds,
} from '../delegation-policy.mjs'
import { listScopedSkillFiles, toDshSkillName } from '../skill-provider.mjs'

const POLICY_ACTIONS = new Set(['tool', 'skill', 'subagent', 'model', 'file'])
const DEFAULT_SKILL_TOOLS = ['skill']
const DEFAULT_SUBAGENT_TOOLS = ['subagent']
const APPROVAL_CANDIDATE_KEYS = [
  'approvalAction',
  'operation',
  'action',
  'toolName',
  'skillId',
  'subagentId',
  'target',
  'path',
  'command',
  'name',
]

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(record, key) {
  const value = record?.[key]
  if (typeof value !== 'string') return undefined
  return value.trim().length === 0 ? undefined : value
}

function tokenize(value) {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}

function matchesApprovalCategory(candidate, category, categoryTokens) {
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

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))]
}

function normalizeScopedList(input) {
  if (input === undefined || input === null) {
    return { global: new Set(), byRole: new Map() }
  }
  if (Array.isArray(input)) {
    return { global: new Set(input.filter((item) => typeof item === 'string')), byRole: new Map() }
  }
  const byRole = new Map()
  if (isRecord(input)) {
    for (const [role, items] of Object.entries(input)) {
      if (Array.isArray(items)) byRole.set(role, new Set(items.filter((item) => typeof item === 'string')))
    }
  }
  return { global: new Set(), byRole }
}

function scopedContains(list, role, value) {
  return list.global.has(value) || (list.byRole.get(role)?.has(value) ?? false)
}

function deny(code, message) {
  return {
    decision: 'deny',
    code,
    reason: `${code}: ${message}`,
    info: { name: 'AstPolicyGuard', code },
  }
}

function ask(code, message) {
  return {
    decision: 'ask',
    code,
    reason: `${code}: ${message}`,
    displayReason: message,
  }
}

function manifestError(message) {
  const error = new Error(`AST_MANIFEST_INVALID: ${message}`)
  error.code = 'AST_MANIFEST_INVALID'
  return error
}

function assertManifestShape(manifest) {
  if (!isRecord(manifest)) throw manifestError('manifest must be a JSON object')
  if (!isRecord(manifest.policy)) throw manifestError('manifest.policy is required')
  if (!Array.isArray(manifest.roles)) throw manifestError('manifest.roles must be an array')
  if (!Array.isArray(manifest.roster?.ids)) throw manifestError('manifest.roster.ids must be an array')
  if (!isRecord(manifest.hierarchy)) throw manifestError('manifest.hierarchy is required')
  if (!Array.isArray(manifest.skills)) throw manifestError('manifest.skills must be an array')
}

/**
 * Build an immutable policy evaluator from a runtime manifest.
 * @param {Record<string, any>} manifest loaded runtime-manifest.json
 * @param {{ declaredTools?: string[] | Record<string, string[]>, skillTools?: string[], subagentTools?: string[], policyPreset?: 'standard' | 'strict', extraApprovalRequired?: string[], mcpServers?: string[], localSkills?: string[], projectRoot?: string, userRoot?: string }} [options]
 */
export function createPolicyEvaluator(manifest, options = {}) {
  assertManifestShape(manifest)
  const policy = manifest.policy
  const configuredPreset = options.policyPreset
  const presetName = configuredPreset === 'strict' ? 'strict' : policy.preset
  const preset = policy.presets?.[presetName]
  if (!isRecord(preset) || !Array.isArray(preset.humanApprovalRequired)) {
    throw manifestError(`policy preset "${String(presetName)}" is missing or malformed`)
  }
  if (!isRecord(policy.absoluteFloor) || !Array.isArray(policy.absoluteFloor.humanApprovalRequired)) {
    throw manifestError('policy.absoluteFloor is missing or malformed')
  }
  if (policy.allowUndeclaredTools !== false || policy.absoluteFloor.allowUndeclaredTools !== false) {
    throw manifestError('policy cannot allow undeclared tools')
  }

  const approvalCategories = uniqueStrings([
    ...policy.humanApprovalRequired,
    ...preset.humanApprovalRequired,
    ...policy.absoluteFloor.humanApprovalRequired,
    ...(Array.isArray(options.extraApprovalRequired) ? options.extraApprovalRequired : []),
  ])
  const approvalMatchers = approvalCategories.map((category) => ({
    category,
    tokens: tokenize(category),
  }))

  const roster = new Set(manifest.roster.ids)
  const knownRoles = new Set([...roster, ...specialistIds(manifest)])
  const roleSkills = new Map()
  for (const role of manifest.roles) {
    if (!isRecord(role) || typeof role.id !== 'string') continue
    const skills = isRecord(role.skills) ? role.skills : {}
    roleSkills.set(
      role.id,
      new Set(
        uniqueStrings([
          ...(Array.isArray(skills.required) ? skills.required : []),
          ...(Array.isArray(skills.optional) ? skills.optional : []),
          ...(Array.isArray(skills.harness_specific) ? skills.harness_specific : []),
          ...(Array.isArray(skills.recommended_external) ? skills.recommended_external : []),
        ]),
      ),
    )
  }
  const manifestSkills = new Set(manifest.skills.map((skill) => (isRecord(skill) ? skill.id : undefined)).filter(Boolean))
  const projectRoot = options.projectRoot ?? process.env.AST_PROJECT_ROOT ?? process.cwd()
  const localSkills = new Map()
  for (const { id, visible } of listScopedSkillFiles(projectRoot, undefined, options.userRoot)) {
    localSkills.set(id, [visible])
    // Different owners can use the same kebab alias without seeing each other's skill.
    const alias = toDshSkillName(id)
    localSkills.set(alias, [...(localSkills.get(alias) ?? []), visible])
  }
  for (const id of Array.isArray(options.localSkills) ? options.localSkills : []) {
    if (typeof id !== 'string' || !id || /^user[:-]/.test(id) || localSkills.has(id)) continue
    const alias = id.startsWith('local:') ? toDshSkillName(id) : id
    if (localSkills.has(alias)) continue
    localSkills.set(id, [() => true])
    localSkills.set(alias, localSkills.get(id))
  }
  const localAllowed = (role, id) => localSkills.get(id)?.some((visible) => visible(role)) ?? false
  const mcpServers = new Set(
    (Array.isArray(options.mcpServers) ? options.mcpServers : []).filter(
      (name) => typeof name === 'string' && name.length > 0,
    ),
  )
  const hierarchy = manifest.hierarchy

  const maxDepth = Math.min(
    policy.maxDepth,
    preset.maxDepth,
    policy.absoluteFloor.maxDepth,
    typeof hierarchy.max_depth === 'number' ? hierarchy.max_depth : Number.POSITIVE_INFINITY,
  )
  const allowUndeclaredTools = false
  const declaredTools = normalizeScopedList(options.declaredTools)
  const skillTools = new Set(options.skillTools ?? DEFAULT_SKILL_TOOLS)
  const subagentTools = new Set(options.subagentTools ?? DEFAULT_SUBAGENT_TOOLS)

  function isDeclaredTool(role, toolName) {
    if (allowUndeclaredTools) return true
    // ast_delegate MCP tools are intrinsic to the coordinator preset and derive
    // from one shared module. Non-coordinators stay denied even if a config
    // accidentally declares the names globally.
    if (DELEGATE_MCP_TOOLS.includes(toolName)) {
      return isDelegateMcpToolForRole(manifest, role, toolName)
    }
    if (toolName === GOVERNOR_REVIEW_TOOL_NAME || toolName === GOVERNOR_REVIEW_WIRE_TOOL_NAME) {
      return role === GOVERNOR_ROLE_ID
    }
    if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
      const rest = toolName.slice('mcp__'.length)
      const separator = rest.indexOf('__')
      const server = separator > 0 ? rest.slice(0, separator) : ''
      if (server.length > 0 && mcpServers.has(server)) return true
    }
    return scopedContains(declaredTools, role, toolName)
  }

  function isDelegationAllowed(role, target) {
    if (role === hierarchy.coordinator) {
      return target !== role && roster.has(target)
    }
    const manager = hierarchy.managers?.[role]
    if (!isRecord(manager)) return false
    const children = [
      ...(Array.isArray(manager.subagents) ? manager.subagents : []),
      ...(Array.isArray(manager.role_refs) ? manager.role_refs : []),
    ]
    return children.includes(target)
  }

  function findApprovalCategory(role, toolName, args, target) {
    const candidates = [toolName]
    if (target !== undefined) candidates.push(target)
    if (isRecord(args)) {
      for (const key of APPROVAL_CANDIDATE_KEYS) {
        const value = args[key]
        if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === 'string' && item.trim().length > 0) candidates.push(item)
            if (candidates.length > 64) break
          }
        } else if (typeof value === 'string' && value.trim().length > 0) {
          candidates.push(value)
        }
      }
    }
    for (const matcher of approvalMatchers) {
      for (const candidate of candidates) {
        if (matchesApprovalCategory(candidate, matcher.category, matcher.tokens)) return matcher.category
      }
    }
    return null
  }

  /**
   * Evaluate a structured policy request (same semantics as PolicyGuard.evaluate).
   */
  function evaluate(request) {
    if (!isRecord(request)) return deny('AST_POLICY_DENIED', 'Malformed policy request')
    const role = nonEmptyString(request, 'role')
    if (role === undefined) return deny('AST_POLICY_DENIED', 'Policy request requires a role')
    if (!knownRoles.has(role)) return deny('AST_UNKNOWN_ROLE', `Unknown role: ${role}`)
    const action = nonEmptyString(request, 'action')
    if (action === undefined || !POLICY_ACTIONS.has(action)) {
      return deny('AST_POLICY_DENIED', `Unknown policy action: ${String(request.action)}`)
    }
    if (request.depth !== undefined) {
      if (!Number.isInteger(request.depth) || request.depth < 0) {
        return deny('AST_POLICY_DENIED', 'depth must be a non-negative integer')
      }
      if (request.depth > maxDepth) {
        return deny('AST_DEPTH_EXCEEDED', `Delegation depth ${request.depth} exceeds max depth ${maxDepth}`)
      }
    }

    if (action === 'tool') {
      const toolName = nonEmptyString(request, 'toolName')
      if (toolName === undefined) return deny('AST_POLICY_DENIED', 'Tool request requires toolName')
      if (!isDeclaredTool(role, toolName)) {
        return deny('AST_POLICY_DENIED', `Tool ${toolName} is not declared for role ${role}`)
      }
    } else if (action === 'skill') {
      const skillId = nonEmptyString(request, 'skillId')
      if (skillId === undefined) return deny('AST_POLICY_DENIED', 'Skill request requires skillId')
      const allowed = roleSkills.get(role)
      const local = localAllowed(role, skillId)
      if (!local && (allowed === undefined || !allowed.has(skillId))) {
        return deny('AST_SKILL_NOT_ALLOWED', `Skill ${skillId} is not allowed for role ${role}`)
      }
      if (!local && !manifestSkills.has(skillId)) {
        return deny('AST_SKILL_MISSING', `Skill ${skillId} is not present in the manifest skill index`)
      }
    } else if (action === 'subagent') {
      const subagentId = nonEmptyString(request, 'subagentId')
      if (subagentId === undefined) return deny('AST_POLICY_DENIED', 'Subagent request requires subagentId')
      if (!isDelegationAllowed(role, subagentId)) {
        return deny('AST_DELEGATION_FORBIDDEN', `Role ${role} may not delegate to ${subagentId}`)
      }
    } else if (action === 'model') {
      const model = nonEmptyString(request, 'model') ?? nonEmptyString(request, 'target')
      if (model === undefined) return deny('AST_POLICY_DENIED', 'Model request requires model')
    } else if (action === 'file') {
      const filePath = nonEmptyString(request, 'path') ?? nonEmptyString(request, 'target')
      if (filePath === undefined) return deny('AST_POLICY_DENIED', 'File request requires path')
      if (filePath.startsWith('/') || filePath.includes('..')) {
        return deny('AST_ABSOLUTE_PATH_FORBIDDEN', `Unsafe file path: ${filePath}`)
      }
    }

    const category = findApprovalCategory(role, action, request, undefined)
    if (category !== null || request.irreversible === true) {
      const message = category !== null
        ? `Human approval required for irreversible action: ${category}`
        : 'Human approval required for irreversible action'
      return ask('AST_APPROVAL_REQUIRED', message)
    }
    return { decision: 'allow', reason: `Allowed ${action} for role ${role}` }
  }

  /**
   * Evaluate one dsh `tools/pre-execute` call.
   * @param {{ role: string, toolName: string, args?: unknown, depth?: number }} call
   */
  function evaluateToolCall(call) {
    if (!isRecord(call)) return deny('AST_POLICY_DENIED', 'Malformed tool call')
    const role = nonEmptyString(call, 'role')
    if (role === undefined) return deny('AST_POLICY_DENIED', 'Tool call requires a resolved role')
    if (!knownRoles.has(role)) return deny('AST_UNKNOWN_ROLE', `Unknown role: ${role}`)
    const toolName = nonEmptyString(call, 'toolName')
    if (toolName === undefined) return deny('AST_POLICY_DENIED', 'Tool call requires toolName')
    const args = call.args === undefined ? {} : call.args
    if (!isRecord(args)) return deny('AST_POLICY_DENIED', 'Tool arguments must be an object')

    let target
    if (skillTools.has(toolName)) {
      const skillId = nonEmptyString(args, 'name') ?? nonEmptyString(args, 'skill') ?? nonEmptyString(args, 'skillId')
      if (skillId === undefined) return deny('AST_POLICY_DENIED', 'Skill tool call requires a skill name')
      target = skillId
      const allowed = roleSkills.get(role)
      const local = localAllowed(role, skillId)
      if (!local && (allowed === undefined || !allowed.has(skillId))) {
        return deny('AST_SKILL_NOT_ALLOWED', `Skill ${skillId} is not allowed for role ${role}`)
      }
      if (!local && !manifestSkills.has(skillId)) {
        return deny('AST_SKILL_MISSING', `Skill ${skillId} is not present in the manifest skill index`)
      }
    } else if (subagentTools.has(toolName)) {
      const rawTarget =
        nonEmptyString(args, 'agent_preset') ??
        nonEmptyString(args, 'agentPreset') ??
        nonEmptyString(args, 'subagent') ??
        nonEmptyString(args, 'target')
      if (rawTarget === undefined) {
        return deny('AST_POLICY_DENIED', `Delegation target is undeclared for role ${role}`)
      }
      target = rawTarget.startsWith('ast-') ? rawTarget.slice(4) : rawTarget
      if (!isDelegationAllowed(role, target)) {
        return deny('AST_DELEGATION_FORBIDDEN', `Role ${role} may not delegate to ${target}`)
      }
    } else if (!isDeclaredTool(role, toolName)) {
      return deny('AST_POLICY_DENIED', `Tool ${toolName} is not declared for role ${role}`)
    }

    if (call.depth !== undefined) {
      if (!Number.isInteger(call.depth) || call.depth < 0) {
        return deny('AST_POLICY_DENIED', 'depth must be a non-negative integer')
      }
      if (call.depth > maxDepth) {
        return deny('AST_DEPTH_EXCEEDED', `Delegation depth ${call.depth} exceeds max depth ${maxDepth}`)
      }
    }

    const category = findApprovalCategory(role, toolName, args, target)
    if (category !== null || args.irreversible === true) {
      const message = category !== null
        ? `Human approval required for irreversible action: ${category}`
        : 'Human approval required for irreversible action'
      return ask('AST_APPROVAL_REQUIRED', message)
    }
    return { decision: 'allow', reason: `Allowed ${toolName} for role ${role}` }
  }

  function allowedSkillsFor(role) {
    const skills = roleSkills.get(role)
    const out = skills === undefined ? [] : [...skills]
    for (const id of localSkills.keys()) {
      if (!/^(local|user):/.test(id) || !localAllowed(role, id)) continue
      if (!out.includes(id)) out.push(id)
    }
    return out
  }

  function declaredToolsFor(role) {
    const roleTools = declaredTools.byRole.get(role)
    const base = [...new Set([...declaredTools.global, ...(roleTools ?? []), ...delegateMcpToolsForRole(manifest, role)])]
    for (const server of mcpServers) {
      const pattern = `mcp__${server}__*`
      if (!base.includes(pattern)) base.push(pattern)
    }
    if (role === GOVERNOR_ROLE_ID && !base.includes(GOVERNOR_REVIEW_WIRE_TOOL_NAME)) {
      base.push(GOVERNOR_REVIEW_WIRE_TOOL_NAME)
    }
    return base
  }

  return {
    evaluate,
    evaluateToolCall,
    allowedSkillsFor,
    declaredToolsFor,
    policySummary: Object.freeze({
      preset: presetName,
      humanApprovalRequired: approvalCategories,
      maxDepth,
      maxConcurrentChildren: Math.min(
        policy.maxConcurrentChildren,
        preset.maxConcurrentChildren,
        policy.absoluteFloor.maxConcurrentChildren,
      ),
      allowUndeclaredTools,
      skillTools: [...skillTools],
      subagentTools: [...subagentTools],
      declaredTools: [...declaredTools.global],
      roleDeclaredTools: [...declaredTools.byRole.entries()].map(([role, set]) => [role, [...set]]),
      mcpServers: [...mcpServers],
      localSkills: [...localSkills.keys()],
    }),
  }
}

/** Convenience pure helper for tests and one-off checks. */
export function evaluateToolCall(manifest, call, options = {}) {
  return createPolicyEvaluator(manifest, options).evaluateToolCall(call)
}

export const GUARD_DEFAULTS = Object.freeze({
  skillTools: DEFAULT_SKILL_TOOLS,
  subagentTools: DEFAULT_SUBAGENT_TOOLS,
})
