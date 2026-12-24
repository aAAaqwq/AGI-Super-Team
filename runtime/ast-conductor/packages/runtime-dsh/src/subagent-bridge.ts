/**
 * dsh subagent delegation bridge for @ast/runtime-dsh.
 *
 * Pure, dependency-free derivation of per-role delegation permissions from the
 * canonical runtime manifest:
 *   - who may delegate (coordinator + managers; leaves and Governor never),
 *   - which manifest targets each caller may reach (coordinator: any other
 *     canonical roster role; manager: `role_refs` + direct `subagents`),
 *   - which of those targets have an `ast-<role>` dsh preset available,
 *   - the absolute `maxDepth` cap (hierarchy + policy + specialist group),
 *   - per-role/tree concurrency limits.
 *
 * The same rules back both generated preset rows (`tool-subagent`) and runtime
 * validation (`assertDelegationAllowed`) so the config and the guard cannot
 * drift. dsh's own `subagent.maxActiveSubagents` is a Host-level per-tree cap
 * (default 8) and cannot be configured per preset; per-manager quotas are
 * enforced here and at the Conductor scheduler.
 */

import { AST_ERROR_CODES, AstError, type RuntimeManifest } from '@ast/contracts'

/** Prefix shared by every generated dsh role preset id (`ast-<role>`). */
export const AST_PRESET_PREFIX = 'ast-'

/** Reviewer role: independent by construction and never allowed to delegate. */
export const GOVERNOR_ROLE_ID = 'governor'

/** dsh provider with `agentPreset` + `depthLimit` capabilities (ADR 0001 §Q5). */
export const SUBAGENT_PROVIDER = 'spawn'
export const SUBAGENT_TOOL_NAME = 'subagent'
export const SUBAGENT_TOOL_PACKAGE = '@deepseek-ai/dsh-tool-subagent'

/** Host `subagent.maxActiveSubagents` default: shared by every tree under one root. */
export const HOST_MAX_ACTIVE_SUBAGENTS = 8

export const TREE_CONCURRENCY = {
  hostSetting: 'subagent.maxActiveSubagents',
  hostDefaultMaxActiveSubagents: HOST_MAX_ACTIVE_SUBAGENTS,
  scope: 'per-root-tree',
} as const

export type RoleDelegationKind = 'coordinator' | 'manager' | 'leaf' | 'governor'

export interface DelegationPolicyOptions {
  /**
   * Preset ids that actually exist in the target dsh profile. Defaults to one
   * `ast-<role>` preset per canonical role in the manifest. Targets without a
   * preset are omitted from `allowedAgentPresets` (e.g. specialists today).
   */
  readonly availablePresetIds?: readonly string[]
  /** Override the Host `subagent.maxActiveSubagents` cap for theoretical manifests. */
  readonly hostMaxActiveSubagents?: number
}

export interface RoleDelegationPolicy {
  readonly roleId: string
  readonly presetId: string
  readonly kind: RoleDelegationKind
  /** True when manifest semantics allow this role to delegate at all. */
  readonly canDelegate: boolean
  /** Absolute dsh depth cap for this role's delegation tool (`0` = no delegation). */
  readonly maxDepth: number
  /** Manifest-level allowed targets (canonical role ids and/or specialist ids). */
  readonly allowedTargets: readonly string[]
  /** Allowed targets that have a registered `ast-<role>` preset. */
  readonly allowedAgentPresets: readonly string[]
  /** Legal default for `tool-subagent.agentPreset` (first allowed preset, or null). */
  readonly defaultAgentPreset: string | null
  /** True when the generated preset should mount `@deepseek-ai/dsh-tool-subagent`. */
  readonly mountsSubagentTool: boolean
  /** Per-caller concurrent child cap (`recommended_max_threads` for the coordinator). */
  readonly maxConcurrentChildren: number
  /** Host-level per-tree hard cap (`subagent.maxActiveSubagents`, default 8). */
  readonly treeMaxActiveSubagents: number
  readonly recommendedMaxThreads: number
}

export interface DelegationRequest {
  readonly callerRole: string
  readonly targetRole: string
  /** Caller's current depth in the delegation tree (root = 0). */
  readonly currentDepth: number
  /** Number of caller's currently active children before this request. */
  readonly activeChildren: number
  /** Optional tree-wide active descendants before this request (Host cap). */
  readonly activeTreeChildren?: number
}

export interface DelegationDecision {
  readonly allowed: boolean
  readonly code?: string
  readonly reason: string
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function presetIdForRoleId(roleId: string): string {
  return `${AST_PRESET_PREFIX}${roleId}`
}

function manifestMaxDepth(manifest: RuntimeManifest): number {
  const preset = manifest.policy.presets[manifest.policy.preset]
  return Math.min(
    manifest.hierarchy.max_depth,
    manifest.policy.maxDepth,
    preset.maxDepth,
    manifest.policy.absoluteFloor.maxDepth,
  )
}

function availablePresetSet(manifest: RuntimeManifest, options: DelegationPolicyOptions): ReadonlySet<string> {
  if (options.availablePresetIds !== undefined) return new Set(options.availablePresetIds)
  return new Set(
    manifest.roles
      .filter((role) => role.origin === 'canonical')
      .map((role) => presetIdForRoleId(role.id)),
  )
}

function roleKindOf(manifest: RuntimeManifest, roleId: string): RoleDelegationKind {
  if (roleId === manifest.hierarchy.coordinator) return 'coordinator'
  if (roleId === GOVERNOR_ROLE_ID) return 'governor'
  if (Object.prototype.hasOwnProperty.call(manifest.hierarchy.managers, roleId)) return 'manager'
  return 'leaf'
}

function manifestTargetsFor(
  manifest: RuntimeManifest,
  roleId: string,
  kind: RoleDelegationKind,
): readonly string[] {
  if (kind === 'coordinator') {
    // Keep coordinator parity with PolicyGuard: any other canonical roster role
    // (C-suite managers, PE, Governor) is reachable; specialists are not roster roles.
    return [...new Set(manifest.roster.ids.filter((id) => id !== roleId))].sort()
  }
  if (kind === 'manager') {
    const manager = manifest.hierarchy.managers[roleId]
    if (manager === undefined) return []
    return [...new Set([...manager.role_refs, ...manager.subagents])].sort()
  }
  return []
}

function maxDepthFor(manifest: RuntimeManifest, roleId: string, kind: RoleDelegationKind): number {
  if (kind === 'leaf' || kind === 'governor') return 0
  const manifestDepth = manifestMaxDepth(manifest)
  if (kind === 'coordinator') return manifestDepth
  const group = manifest.specialists[roleId]
  const groupDepth = group !== undefined ? group.required_max_depth : manifestDepth
  return Math.min(manifestDepth, groupDepth)
}

function maxConcurrentChildrenFor(
  manifest: RuntimeManifest,
  roleId: string,
  kind: RoleDelegationKind,
): number {
  const recommended = manifest.hierarchy.recommended_max_threads
  if (kind === 'coordinator') return recommended
  if (kind === 'manager') {
    const manager = manifest.hierarchy.managers[roleId]
    if (manager === undefined) return 0
    return Math.min(manager.max_concurrent_children, recommended)
  }
  return 0
}

export function buildRoleDelegationPolicy(
  manifest: RuntimeManifest,
  roleId: string,
  options: DelegationPolicyOptions = {},
): RoleDelegationPolicy {
  if (!manifest.roster.ids.includes(roleId)) {
    throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role for delegation policy: ${roleId}`, {
      role: roleId,
    })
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
  const canDelegate = kind !== 'leaf' && kind !== 'governor' && maxDepth > 0 && allowedTargets.length > 0
  const hostMax = options.hostMaxActiveSubagents ?? HOST_MAX_ACTIVE_SUBAGENTS
  return {
    roleId,
    presetId: presetIdForRoleId(roleId),
    kind,
    canDelegate,
    maxDepth,
    allowedTargets,
    allowedAgentPresets,
    defaultAgentPreset: allowedAgentPresets[0] ?? null,
    mountsSubagentTool: canDelegate && allowedAgentPresets.length > 0,
    maxConcurrentChildren: maxConcurrentChildrenFor(manifest, roleId, kind),
    treeMaxActiveSubagents: hostMax,
    recommendedMaxThreads: manifest.hierarchy.recommended_max_threads,
  }
}

export function buildRoleDelegationPolicies(
  manifest: RuntimeManifest,
  options: DelegationPolicyOptions = {},
): Readonly<Record<string, RoleDelegationPolicy>> {
  const policies: Record<string, RoleDelegationPolicy> = {}
  for (const roleId of [...manifest.roster.ids].sort()) {
    policies[roleId] = buildRoleDelegationPolicy(manifest, roleId, options)
  }
  return policies
}

/**
 * Normalize a target: accept either a canonical role id (`cto`) or its preset id
 * (`ast-cto`) and return the underlying role id when known.
 */
function normalizeTargetRole(manifest: RuntimeManifest, targetRole: string): string {
  if (manifest.roster.ids.includes(targetRole)) return targetRole
  if (targetRole.startsWith(AST_PRESET_PREFIX)) {
    const stripped = targetRole.slice(AST_PRESET_PREFIX.length)
    if (manifest.roster.ids.includes(stripped)) return stripped
  }
  return targetRole
}

function decisionDeny(code: string, reason: string): DelegationDecision {
  return { allowed: false, code, reason }
}

export function evaluateDelegationAllowed(
  manifest: RuntimeManifest,
  request: DelegationRequest,
  options: DelegationPolicyOptions = {},
): DelegationDecision {
  const raw: unknown = request
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return decisionDeny(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'Malformed delegation request')
  }
  const { callerRole, targetRole, currentDepth, activeChildren } = request
  if (typeof callerRole !== 'string' || callerRole.length === 0) {
    return decisionDeny(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'Delegation request requires callerRole')
  }
  if (typeof targetRole !== 'string' || targetRole.length === 0) {
    return decisionDeny(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'Delegation request requires targetRole')
  }
  if (!manifest.roster.ids.includes(callerRole)) {
    return decisionDeny(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown caller role: ${callerRole}`)
  }
  if (!isNonNegativeInteger(currentDepth)) {
    return decisionDeny(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'currentDepth must be a non-negative integer')
  }
  if (!isNonNegativeInteger(activeChildren)) {
    return decisionDeny(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, 'activeChildren must be a non-negative integer')
  }
  if (request.activeTreeChildren !== undefined && !isNonNegativeInteger(request.activeTreeChildren)) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      'activeTreeChildren must be a non-negative integer',
    )
  }

  const policy = buildRoleDelegationPolicy(manifest, callerRole, options)
  if (policy.kind === 'governor') {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      `Role ${callerRole} (governor) may not delegate`,
    )
  }
  if (policy.kind === 'leaf' || !policy.canDelegate) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      `Leaf role ${callerRole} may not delegate`,
    )
  }

  const targetId = normalizeTargetRole(manifest, targetRole)
  if (!policy.allowedTargets.includes(targetId)) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      `Role ${callerRole} may not delegate to ${targetRole}`,
    )
  }

  const targetDepth = currentDepth + 1
  if (targetDepth > policy.maxDepth) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DEPTH_EXCEEDED,
      `Delegation depth ${targetDepth} for ${callerRole} -> ${targetId} exceeds maxDepth ${policy.maxDepth}`,
    )
  }

  if (activeChildren >= policy.maxConcurrentChildren) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      `Role ${callerRole} already has ${activeChildren} active children; limit is ${policy.maxConcurrentChildren}`,
    )
  }

  if (request.activeTreeChildren !== undefined && request.activeTreeChildren >= policy.treeMaxActiveSubagents) {
    return decisionDeny(
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
      `Delegation tree already has ${request.activeTreeChildren} active subagents; limit is ${policy.treeMaxActiveSubagents}`,
    )
  }

  return {
    allowed: true,
    reason: `Allowed delegation ${callerRole} -> ${targetId} at depth ${targetDepth}`,
  }
}

/**
 * Fail loud when a delegation request violates hierarchy, whitelist, depth, or
 * concurrency limits. Throws `AstError` with `AST_DELEGATION_FORBIDDEN` or
 * `AST_DEPTH_EXCEEDED`; returns `true` only for a legal request.
 */
export function assertDelegationAllowed(
  manifest: RuntimeManifest,
  request: DelegationRequest,
  options: DelegationPolicyOptions = {},
): true {
  const decision = evaluateDelegationAllowed(manifest, request, options)
  if (!decision.allowed) {
    const code = decision.code === AST_ERROR_CODES.AST_DEPTH_EXCEEDED
      ? AST_ERROR_CODES.AST_DEPTH_EXCEEDED
      : decision.code === AST_ERROR_CODES.AST_UNKNOWN_ROLE
        ? AST_ERROR_CODES.AST_UNKNOWN_ROLE
        : AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN
    throw new AstError(code, decision.reason, {
      callerRole: request.callerRole,
      targetRole: request.targetRole,
      currentDepth: request.currentDepth,
      activeChildren: request.activeChildren,
    })
  }
  return true
}
