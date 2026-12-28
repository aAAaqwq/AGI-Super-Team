/**
 * dsh subagent delegation bridge for @ast/runtime-dsh.
 *
 * Typed public API over `./delegation-policy.mjs`, the single dependency-free
 * implementation of per-role delegation derivation. The dsh host plugin
 * (`plugin.mjs`) imports the same plain-ESM core directly, so generated preset
 * rows (`tool-subagent`), runtime validation (`assertDelegationAllowed`) and
 * role-prompt `[可调用]` markers cannot drift.
 *
 * dsh's own `subagent.maxActiveSubagents` is a Host-level per-tree cap
 * (default 8) and cannot be configured per preset; per-manager quotas are
 * enforced here and at the Conductor scheduler.
 */

import { AST_ERROR_CODES, AstError, type RuntimeManifest } from '@ast/contracts'
// @ts-expect-error -- shared plain-ESM core (no declarations; API typed below)
import * as core from './delegation-policy.mjs'

/** Prefix shared by every generated dsh role preset id (`ast-<role>`). */
export const AST_PRESET_PREFIX: string = core.AST_PRESET_PREFIX

/** Reviewer role: independent by construction and never allowed to delegate. */
export const GOVERNOR_ROLE_ID: string = core.GOVERNOR_ROLE_ID

/** Structured Governor review protocol identifiers shared with the dsh plugin. */
export const GOVERNOR_REVIEW_TOOL_NAME: string = core.GOVERNOR_REVIEW_TOOL_NAME
export const GOVERNOR_REVIEW_WIRE_TOOL_NAME: string = core.GOVERNOR_REVIEW_WIRE_TOOL_NAME
export const GOVERNOR_REVIEW_ARTIFACT_NAME: string = core.GOVERNOR_REVIEW_ARTIFACT_NAME

/** dsh provider with `agentPreset` + `depthLimit` capabilities (ADR 0001 §Q5). */
export const SUBAGENT_PROVIDER: 'spawn' = core.SUBAGENT_PROVIDER
export const SUBAGENT_TOOL_NAME: 'subagent' = core.SUBAGENT_TOOL_NAME
export const SUBAGENT_TOOL_PACKAGE: string = core.SUBAGENT_TOOL_PACKAGE

/** Host `subagent.maxActiveSubagents` default: shared by every tree under one root. */
export const HOST_MAX_ACTIVE_SUBAGENTS: 8 = core.HOST_MAX_ACTIVE_SUBAGENTS

export const TREE_CONCURRENCY = {
  hostSetting: 'subagent.maxActiveSubagents',
  hostDefaultMaxActiveSubagents: HOST_MAX_ACTIVE_SUBAGENTS,
  scope: 'per-root-tree',
} as const

export type RoleDelegationKind = 'coordinator' | 'manager' | 'leaf' | 'governor' | 'specialist'

export interface DelegationPolicyOptions {
  /**
   * Preset ids that actually exist in the target dsh profile. Defaults to one
   * `ast-<role>` preset per canonical role plus one per manifest specialist.
   * Targets without a preset are omitted from `allowedAgentPresets`.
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
  /** Legal default for `tool-subagent.agentPreset` (managers only; null when not mounted). */
  readonly defaultAgentPreset: string | null
  /**
   * True when the generated preset should mount `@deepseek-ai/dsh-tool-subagent`.
   * Managers mount it; the coordinator delegates through `ast_delegate` instead.
   */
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

/** True when `roleId` is one of the manifest's leaf specialists (not a roster role). */
export function isSpecialist(manifest: RuntimeManifest, roleId: string): boolean {
  return core.isSpecialist(manifest, roleId) as boolean
}

/** Specialist ids derived from `manifest.specialists[*].specialists[*].id`. */
export function specialistIds(manifest: RuntimeManifest): string[] {
  return core.specialistIds(manifest) as string[]
}

export function buildRoleDelegationPolicy(
  manifest: RuntimeManifest,
  roleId: string,
  options: DelegationPolicyOptions = {},
): RoleDelegationPolicy {
  try {
    return core.buildRoleDelegationPolicy(manifest, roleId, options) as RoleDelegationPolicy
  } catch (error) {
    if (error instanceof Error && (error as { code?: string }).code === AST_ERROR_CODES.AST_UNKNOWN_ROLE) {
      throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role for delegation policy: ${roleId}`, {
        role: roleId,
      })
    }
    throw error
  }
}

export function buildRoleDelegationPolicies(
  manifest: RuntimeManifest,
  options: DelegationPolicyOptions = {},
): Readonly<Record<string, RoleDelegationPolicy>> {
  return core.buildRoleDelegationPolicies(manifest, options) as Readonly<Record<string, RoleDelegationPolicy>>
}

export function evaluateDelegationAllowed(
  manifest: RuntimeManifest,
  request: DelegationRequest,
  options: DelegationPolicyOptions = {},
): DelegationDecision {
  return core.evaluateDelegationAllowed(manifest, request, options) as DelegationDecision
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
