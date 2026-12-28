/**
 * Shared delegation policy derivation for @ast/runtime-dsh.
 *
 * Dependency-free plain ESM so both the typed `subagent-bridge.ts` API and the
 * dsh host plugin (`plugin.mjs`, loaded by Node without a build step) read one
 * implementation. There must be exactly one answer to "who may call whom":
 * generated preset rows (`tool-subagent`), runtime delegation guards, and the
 * `[可调用]` markers in role system prompts all derive from this module.
 *
 * Rules (derived only from the canonical runtime manifest):
 *   - who may delegate (coordinator + managers; leaves, specialists and
 *     Governor never),
 *   - which manifest targets each caller may reach (coordinator: any other
 *     canonical roster role; manager: `role_refs` + direct `subagents`),
 *   - which of those targets have an `ast-<role>` dsh preset available
 *     (canonical roles + all manifest specialists),
 *   - the absolute `maxDepth` cap (hierarchy + policy + specialist group),
 *   - per-role/tree concurrency limits.
 *
 * Specialists stay out of `manifest.roles` / `manifest.roster` (roster semantics
 * and team-section counts are canonical-only), but are resolvable leaf roles:
 * each gets an `ast-<id>` preset and is accepted as a leaf caller/target.
 */

/** Prefix shared by every generated dsh role preset id (`ast-<role>`). */
export const AST_PRESET_PREFIX = 'ast-'

/** Reviewer role: independent by construction and never allowed to delegate. */
export const GOVERNOR_ROLE_ID = 'governor'

/** Structured Governor review protocol emitted by the governor-only tool. */
export const GOVERNOR_REVIEW_TOOL_NAME = 'governor.review'
/** OpenAI-compatible function names cannot contain dots; the wire tool uses an underscore. */
export const GOVERNOR_REVIEW_WIRE_TOOL_NAME = 'governor_review'
export const GOVERNOR_REVIEW_ARTIFACT_NAME = 'governor-review.json'

/** dsh provider with `agentPreset` + `depthLimit` capabilities (ADR 0001 §Q5). */
export const SUBAGENT_PROVIDER = 'spawn'
export const SUBAGENT_TOOL_NAME = 'subagent'
export const SUBAGENT_TOOL_PACKAGE = '@deepseek-ai/dsh-tool-subagent'

/** Host `subagent.maxActiveSubagents` default: shared by every tree under one root. */
export const HOST_MAX_ACTIVE_SUBAGENTS = 8

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function presetIdForRoleId(roleId) {
  return `${AST_PRESET_PREFIX}${roleId}`
}

/** Specialist ids derived from `manifest.specialists[*].specialists[*].id`. */
export function specialistIds(manifest) {
  const groups = isRecord(manifest?.specialists) ? manifest.specialists : {}
  const ids = []
  for (const group of Object.values(groups)) {
    if (!isRecord(group) || !Array.isArray(group.specialists)) continue
    for (const specialist of group.specialists) {
      if (isRecord(specialist) && typeof specialist.id === 'string' && specialist.id.length > 0) {
        ids.push(specialist.id)
      }
    }
  }
  return ids
}

/** True when `roleId` is one of the manifest's leaf specialists (not a roster role). */
export function isSpecialist(manifest, roleId) {
  return typeof roleId === 'string' && roleId.length > 0 && specialistIds(manifest).includes(roleId)
}

function manifestMaxDepth(manifest) {
  const preset = manifest?.policy?.presets?.[manifest?.policy?.preset]
  return Math.min(
    manifest.hierarchy.max_depth,
    manifest.policy.maxDepth,
    preset.maxDepth,
    manifest.policy.absoluteFloor.maxDepth,
  )
}

function availablePresetSet(manifest, options) {
  if (options?.availablePresetIds !== undefined) return new Set(options.availablePresetIds)
  return new Set([
    ...manifest.roles
      // A role without an explicit origin is a local/synthetic manifest role and
      // gets an ast-<id> preset just like canonical roles.
      .filter((role) => role.origin === undefined || role.origin === 'canonical')
      .map((role) => presetIdForRoleId(role.id)),
    ...specialistIds(manifest).map((id) => presetIdForRoleId(id)),
  ])
}

function roleKindOf(manifest, roleId) {
  if (roleId === manifest.hierarchy.coordinator) return 'coordinator'
  if (roleId === GOVERNOR_ROLE_ID) return 'governor'
  if (Object.prototype.hasOwnProperty.call(manifest.hierarchy.managers ?? {}, roleId)) return 'manager'
  if (isSpecialist(manifest, roleId)) return 'specialist'
  return 'leaf'
}

function manifestTargetsFor(manifest, roleId, kind) {
  if (kind === 'coordinator') {
    // Keep coordinator parity with PolicyGuard: any other canonical roster role
    // (C-suite managers, PE, Governor) is reachable; specialists are not roster roles.
    return [...new Set(manifest.roster.ids.filter((id) => id !== roleId))].sort()
  }
  if (kind === 'manager') {
    const manager = manifest.hierarchy.managers?.[roleId]
    if (manager === undefined) return []
    const roleRefs = Array.isArray(manager.role_refs) ? manager.role_refs : []
    const subagents = Array.isArray(manager.subagents) ? manager.subagents : []
    return [...new Set([...roleRefs, ...subagents])].sort()
  }
  return []
}

function maxDepthFor(manifest, roleId, kind) {
  if (kind === 'leaf' || kind === 'governor' || kind === 'specialist') return 0
  const manifestDepth = manifestMaxDepth(manifest)
  if (kind === 'coordinator') return manifestDepth
  const group = manifest.specialists?.[roleId]
  const groupDepth = group !== undefined ? group.required_max_depth : manifestDepth
  return Math.min(manifestDepth, groupDepth)
}

function maxConcurrentChildrenFor(manifest, roleId, kind) {
  const recommended = manifest.hierarchy.recommended_max_threads
  if (kind === 'coordinator') return recommended
  if (kind === 'manager') {
    const manager = manifest.hierarchy.managers?.[roleId]
    if (manager === undefined) return 0
    return Math.min(manager.max_concurrent_children, recommended)
  }
  return 0
}

export function buildRoleDelegationPolicy(manifest, roleId, options = {}) {
  const isRosterRole = Array.isArray(manifest?.roster?.ids) && manifest.roster.ids.includes(roleId)
  if (!isRosterRole && !isSpecialist(manifest, roleId)) {
    const error = new Error(`Unknown role for delegation policy: ${roleId}`)
    error.code = 'AST_UNKNOWN_ROLE'
    throw error
  }
  const kind = roleKindOf(manifest, roleId)
  const allowedTargets = manifestTargetsFor(manifest, roleId, kind)
  const presetsAvailable = availablePresetSet(manifest, options)
  const allowedAgentPresets = [...new Set(
    allowedTargets
      .map((target) => presetIdForRoleId(target))
      .filter((presetId) => presetsAvailable.has(presetId)),
  )].sort()
  const maxDepth = maxDepthFor(manifest, roleId, kind)
  const canDelegate = (kind === 'coordinator' || kind === 'manager') && maxDepth > 0 && allowedTargets.length > 0
  // The coordinator delegates through conductor's ast_delegate MCP tool, not
  // dsh's native tool-subagent; managers keep the native subagent row.
  // allowedAgentPresets still lists the coordinator's legal targets: it drives
  // ast_delegate validation and the prompt's callable markers.
  const mountsSubagentTool = kind === 'manager' && canDelegate && allowedAgentPresets.length > 0
  const defaultAgentPreset = mountsSubagentTool ? (allowedAgentPresets[0] ?? null) : null
  const hostMax = options.hostMaxActiveSubagents ?? HOST_MAX_ACTIVE_SUBAGENTS
  return {
    roleId,
    presetId: presetIdForRoleId(roleId),
    kind,
    canDelegate,
    maxDepth,
    allowedTargets,
    allowedAgentPresets,
    defaultAgentPreset,
    mountsSubagentTool,
    maxConcurrentChildren: maxConcurrentChildrenFor(manifest, roleId, kind),
    treeMaxActiveSubagents: hostMax,
    recommendedMaxThreads: manifest.hierarchy.recommended_max_threads,
  }
}

export function buildRoleDelegationPolicies(manifest, options = {}) {
  const policies = {}
  const ids = [...new Set([...manifest.roster.ids, ...specialistIds(manifest)])].sort()
  for (const roleId of ids) {
    policies[roleId] = buildRoleDelegationPolicy(manifest, roleId, options)
  }
  return policies
}

/**
 * Normalize a target: accept either a canonical role id (`cto`) or its preset id
 * (`ast-cto`) and return the underlying role id when known.
 */
export function normalizeTargetRole(manifest, targetRole) {
  const isKnown = (roleId) => manifest.roster.ids.includes(roleId) || isSpecialist(manifest, roleId)
  if (isKnown(targetRole)) return targetRole
  if (targetRole.startsWith(AST_PRESET_PREFIX)) {
    const stripped = targetRole.slice(AST_PRESET_PREFIX.length)
    if (isKnown(stripped)) return stripped
  }
  return targetRole
}

function decisionDeny(code, reason) {
  return { allowed: false, code, reason }
}

export function evaluateDelegationAllowed(manifest, request, options = {}) {
  const raw = request
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return decisionDeny('AST_DELEGATION_FORBIDDEN', 'Malformed delegation request')
  }
  const { callerRole, targetRole, currentDepth, activeChildren } = request
  if (typeof callerRole !== 'string' || callerRole.length === 0) {
    return decisionDeny('AST_DELEGATION_FORBIDDEN', 'Delegation request requires callerRole')
  }
  if (typeof targetRole !== 'string' || targetRole.length === 0) {
    return decisionDeny('AST_DELEGATION_FORBIDDEN', 'Delegation request requires targetRole')
  }
  if (!manifest.roster.ids.includes(callerRole) && !isSpecialist(manifest, callerRole)) {
    return decisionDeny('AST_UNKNOWN_ROLE', `Unknown caller role: ${callerRole}`)
  }
  if (!isNonNegativeInteger(currentDepth)) {
    return decisionDeny('AST_DELEGATION_FORBIDDEN', 'currentDepth must be a non-negative integer')
  }
  if (!isNonNegativeInteger(activeChildren)) {
    return decisionDeny('AST_DELEGATION_FORBIDDEN', 'activeChildren must be a non-negative integer')
  }
  if (request.activeTreeChildren !== undefined && !isNonNegativeInteger(request.activeTreeChildren)) {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      'activeTreeChildren must be a non-negative integer',
    )
  }

  const policy = buildRoleDelegationPolicy(manifest, callerRole, options)
  if (policy.kind === 'governor') {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Role ${callerRole} (governor) may not delegate`,
    )
  }
  if (policy.kind === 'specialist') {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Specialist role ${callerRole} may not delegate`,
    )
  }
  if (policy.kind === 'leaf' || !policy.canDelegate) {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Leaf role ${callerRole} may not delegate`,
    )
  }

  const targetId = normalizeTargetRole(manifest, targetRole)
  if (!policy.allowedTargets.includes(targetId)) {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Role ${callerRole} may not delegate to ${targetRole}`,
    )
  }

  const targetDepth = currentDepth + 1
  if (targetDepth > policy.maxDepth) {
    return decisionDeny(
      'AST_DEPTH_EXCEEDED',
      `Delegation depth ${targetDepth} for ${callerRole} -> ${targetId} exceeds maxDepth ${policy.maxDepth}`,
    )
  }

  if (activeChildren >= policy.maxConcurrentChildren) {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Role ${callerRole} already has ${activeChildren} active children; limit is ${policy.maxConcurrentChildren}`,
    )
  }

  if (request.activeTreeChildren !== undefined && request.activeTreeChildren >= policy.treeMaxActiveSubagents) {
    return decisionDeny(
      'AST_DELEGATION_FORBIDDEN',
      `Delegation tree already has ${request.activeTreeChildren} active subagents; limit is ${policy.treeMaxActiveSubagents}`,
    )
  }

  return {
    allowed: true,
    reason: `Allowed delegation ${callerRole} -> ${targetId} at depth ${targetDepth}`,
  }
}
