import type { z } from 'zod/v4'
import { AST_ERROR_CODES, AstError, issuesFromZod } from './errors.js'
import { computeManifestContractHash, hashCanonicalJson } from './hash.js'
import {
  DiyPluginSchema,
  MemoryEntrySchema,
  ProjectConfigSchema,
  ReceiptSchema,
  RoutingDecisionSchema,
  RuntimeManifestSchema,
  TaskPacketSchema,
  type DiyPlugin,
  type MemoryEntry,
  type ProjectConfig,
  type Receipt,
  type Role,
  type RoutingDecision,
  type RuntimeManifest,
  type TaskPacket,
} from './schema.js'

export const LOW_CONFIDENCE_THRESHOLD = 0.5

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseWithCode<T>(schema: z.ZodType<T>, input: unknown, contract: string): T {
  const result = schema.safeParse(input)
  if (result.success) return result.data
  const issues = issuesFromZod(result.error.issues)
  const first = issues[0]
  const summary = first === undefined ? 'schema validation failed' : `${first.path || '(root)'}: ${first.message}`
  throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid ${contract}: ${summary}`, { contract, issues })
}

function assertUnique(values: ReadonlyArray<string>, label: string): void {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate ${label}: ${value}`, { id: value, label })
    }
    seen.add(value)
  }
}

function findRole(manifest: RuntimeManifest, roleId: string): Role | undefined {
  return manifest.roles.find((role) => role.id === roleId)
}

function assertRoleKnown(manifest: RuntimeManifest, roleId: string, context: string): Role {
  const role = findRole(manifest, roleId)
  if (role === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role in ${context}: ${roleId}`, { role: roleId, context })
  }
  return role
}

// ---------------------------------------------------------------------------
// runtime-manifest
// ---------------------------------------------------------------------------

export function parseRuntimeManifest(input: unknown): RuntimeManifest {
  return parseWithCode(RuntimeManifestSchema, input, 'runtime-manifest')
}

export function computeRuntimeManifestHash(manifest: RuntimeManifest): string {
  return computeManifestContractHash(manifest as unknown as Record<string, unknown>)
}

export interface ValidateManifestOptions {
  /** Recompute contract_hash and reject mismatches (default true). */
  verifyHash?: boolean
  /** Expected contract hash (e.g. pinned by a project) -> AST_CONTRACT_STALE when different. */
  expectedContractHash?: string
}

export function validateRuntimeManifest(input: unknown, options: ValidateManifestOptions = {}): RuntimeManifest {
  const manifest = parseRuntimeManifest(input)

  assertUnique(
    manifest.roles.map((role) => role.id),
    'role id',
  )
  assertUnique(
    manifest.skills.map((skill) => skill.id),
    'skill id',
  )
  assertUnique(
    manifest.skills.map((skill) => skill.path),
    'skill path',
  )
  assertUnique(
    manifest.kits.map((kit) => kit.id),
    'kit id',
  )

  const roleIds = new Set(manifest.roles.map((role) => role.id))
  if (manifest.roster.ids.length !== manifest.roles.length || manifest.roster.count !== manifest.roles.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Manifest roster count does not match roles', {
      roster: manifest.roster.count,
      roles: manifest.roles.length,
    })
  }
  for (const id of manifest.roster.ids) {
    if (!roleIds.has(id)) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Roster references unknown role: ${id}`, { role: id })
    }
  }
  if (manifest.roster.coordinator !== manifest.hierarchy.coordinator) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Roster coordinator does not match hierarchy coordinator')
  }
  assertRoleKnown(manifest, manifest.hierarchy.coordinator, 'hierarchy.coordinator')

  for (const [managerId, manager] of Object.entries(manifest.hierarchy.managers)) {
    assertRoleKnown(manifest, managerId, 'hierarchy.managers')
    for (const roleRef of manager.role_refs) {
      assertRoleKnown(manifest, roleRef, `hierarchy.managers.${managerId}.role_refs`)
    }
    const routingFile = manifest.sources.config_files.find((file) => file.path === manager.routing_file)
    if (routingFile === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Missing specialist routing config: ${manager.routing_file}`, {
        manager: managerId,
        routingFile: manager.routing_file,
      })
    }
  }

  const managers = Object.keys(manifest.hierarchy.managers)
  if (Object.keys(manifest.specialists).length !== managers.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Specialist groups do not match hierarchy managers')
  }
  let specialistTotal = 0
  for (const managerId of managers) {
    const group = manifest.specialists[managerId]
    if (group === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Missing specialist group for manager: ${managerId}`, {
        manager: managerId,
      })
    }
    if (group.parent !== managerId) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Specialist group parent mismatch: ${managerId}`, {
        manager: managerId,
        parent: group.parent,
      })
    }
    const manager = manifest.hierarchy.managers[managerId]
    if (manager === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Specialist group has no hierarchy manager: ${managerId}`)
    }
    const allowlist = [...manager.subagents].sort()
    const specialistIds = group.specialists.map((specialist) => specialist.id).sort()
    if (allowlist.length !== specialistIds.length || allowlist.some((id, index) => id !== specialistIds[index])) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Specialist allowlist mismatch for manager: ${managerId}`, {
        manager: managerId,
      })
    }
    assertUnique(
      group.specialists.map((specialist) => specialist.id),
      `specialist id (${managerId})`,
    )
    for (const specialist of group.specialists) {
      if (specialist.source_path === undefined) {
        throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Specialist is missing source_path: ${managerId}/${specialist.id}`)
      }
    }
    if (group.count !== group.specialists.length) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Specialist count mismatch for manager: ${managerId}`)
    }
    specialistTotal += group.specialists.length
  }

  for (const route of manifest.intent.routes) {
    assertRoleKnown(manifest, route.primary, 'intent.routes.primary')
    for (const supporting of route.supporting) {
      assertRoleKnown(manifest, supporting, 'intent.routes.supporting')
    }
  }
  assertRoleKnown(manifest, manifest.intent.escalation.primary, 'intent.escalation.primary')

  for (const kit of manifest.kits) {
    for (const roleId of [kit.coordinator, ...kit.reviewers, ...kit.core_agents, ...kit.agents]) {
      if (!roleIds.has(roleId)) {
        throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} references unknown role: ${roleId}`, {
          kit: kit.id,
          role: roleId,
        })
      }
    }
    if (!kit.agents.includes(kit.coordinator)) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Kit ${kit.id} coordinator must be in agents`, { kit: kit.id })
    }
  }

  const skillIds = new Set(manifest.skills.map((skill) => skill.id))
  for (const skill of manifest.skills) {
    const namespaced = skill.id.startsWith('local:') || skill.id.startsWith('project:')
    if (skill.origin === 'canonical') {
      if (namespaced) {
        throw new AstError(AST_ERROR_CODES.AST_NAMESPACE_COLLISION, `Canonical skill uses a namespace: ${skill.id}`, {
          skill: skill.id,
        })
      }
      if (skill.path !== `skills/${skill.id}/SKILL.md`) {
        throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Canonical skill path mismatch: ${skill.id}`, {
          skill: skill.id,
          path: skill.path,
        })
      }
    } else if (!namespaced) {
      throw new AstError(AST_ERROR_CODES.AST_NAMESPACE_REQUIRED, `Overlay skill must be namespaced: ${skill.id}`, {
        skill: skill.id,
      })
    }
  }
  for (const role of manifest.roles) {
    const namespaced = role.id.startsWith('local:') || role.id.startsWith('project:')
    if (role.origin === 'canonical' && namespaced) {
      throw new AstError(AST_ERROR_CODES.AST_NAMESPACE_COLLISION, `Canonical role uses a namespace: ${role.id}`, {
        role: role.id,
      })
    }
    if (role.origin !== 'canonical' && !namespaced) {
      throw new AstError(AST_ERROR_CODES.AST_NAMESPACE_REQUIRED, `Overlay role must be namespaced: ${role.id}`, {
        role: role.id,
      })
    }
    // recommended_external points at skills outside the AGI tree; only in-tree groups must resolve.
    for (const skillId of [...role.skills.required, ...role.skills.optional, ...role.skills.harness_specific]) {
      if (!skillIds.has(skillId)) {
        throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Role ${role.id} references missing skill: ${skillId}`, {
          role: role.id,
          skill: skillId,
        })
      }
    }
  }

  const policy = manifest.policy
  const floorApprovals = new Set(policy.absoluteFloor.humanApprovalRequired)
  const standardApprovals = new Set(policy.presets.standard.humanApprovalRequired)
  const strictApprovals = new Set(policy.presets.strict.humanApprovalRequired)
  for (const approval of floorApprovals) {
    if (!standardApprovals.has(approval) || !strictApprovals.has(approval)) {
      throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, `Policy presets must include absolute-floor approval: ${approval}`, {
        approval,
      })
    }
    if (!policy.humanApprovalRequired.includes(approval)) {
      throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, `Effective policy is missing absolute-floor approval: ${approval}`, {
        approval,
      })
    }
  }
  if (policy.allowUndeclaredTools !== false) {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'Policy cannot allow undeclared tools')
  }
  for (const preset of Object.values(policy.presets)) {
    if (preset.allowUndeclaredTools !== false) {
      throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'Policy presets cannot allow undeclared tools')
    }
    if (preset.maxDepth > manifest.hierarchy.max_depth) {
      throw new AstError(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, 'Policy preset exceeds hierarchy max_depth')
    }
  }
  if (policy.maxDepth > manifest.hierarchy.max_depth) {
    throw new AstError(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, 'Effective policy exceeds hierarchy max_depth')
  }
  if (policy.maxConcurrentChildren > policy.absoluteFloor.maxConcurrentChildren) {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'Effective policy exceeds absolute-floor concurrency cap')
  }
  if (manifest.sources.policy_hash !== hashCanonicalJson(policy)) {
    throw new AstError(AST_ERROR_CODES.AST_HASH_MISMATCH, 'Manifest policy_hash does not match embedded policy', {
      expected: hashCanonicalJson(policy),
      actual: manifest.sources.policy_hash,
    })
  }

  if (manifest.inventory.roles !== manifest.roles.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Inventory role count mismatch')
  }
  if (manifest.inventory.skills !== manifest.skills.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Inventory skill count mismatch')
  }
  if (manifest.inventory.managers !== managers.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Inventory manager count mismatch')
  }
  if (manifest.inventory.specialists !== specialistTotal) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Inventory specialist count mismatch')
  }
  if (manifest.inventory.kits !== manifest.kits.length) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'Inventory kit count mismatch')
  }

  if (options.verifyHash !== false) {
    const computed = computeRuntimeManifestHash(manifest)
    if (computed !== manifest.contract_hash) {
      throw new AstError(AST_ERROR_CODES.AST_HASH_MISMATCH, 'runtime-manifest contract_hash does not match content', {
        expected: computed,
        actual: manifest.contract_hash,
      })
    }
  }
  if (options.expectedContractHash !== undefined && options.expectedContractHash !== manifest.contract_hash) {
    throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'runtime-manifest is stale for the pinned contract hash', {
      expected: options.expectedContractHash,
      actual: manifest.contract_hash,
    })
  }

  return manifest
}

export function assertManifestFresh(manifest: RuntimeManifest, expectedContractHash: string): void {
  if (manifest.contract_hash !== expectedContractHash) {
    throw new AstError(AST_ERROR_CODES.AST_CONTRACT_STALE, 'runtime-manifest is stale for the pinned contract hash', {
      expected: expectedContractHash,
      actual: manifest.contract_hash,
    })
  }
}

// ---------------------------------------------------------------------------
// routing-decision
// ---------------------------------------------------------------------------

export function parseRoutingDecision(input: unknown): RoutingDecision {
  return parseWithCode(RoutingDecisionSchema, input, 'routing-decision')
}

export function validateRoutingDecision(input: unknown, manifest?: RuntimeManifest): RoutingDecision {
  const decision = parseRoutingDecision(input)

  if (new Set(decision.supporting).size !== decision.supporting.length) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing decision lists a supporting role more than once')
  }
  if (decision.supporting.includes(decision.primary)) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing decision lists the primary role as supporting')
  }
  if (decision.team_size !== 1 + decision.supporting.length) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'team_size must equal 1 + supporting.length', {
      team_size: decision.team_size,
      supporting: decision.supporting.length,
    })
  }
  if (decision.primary === 'ceo' && (decision.escalation_reason === null || decision.escalation_reason.length === 0)) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'A CEO-routed decision requires an escalation_reason')
  }
  if (decision.confidence < LOW_CONFIDENCE_THRESHOLD && decision.team_size > 1) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Low-confidence routing must fall back to a single role', {
      confidence: decision.confidence,
      team_size: decision.team_size,
    })
  }
  if (decision.confidence < LOW_CONFIDENCE_THRESHOLD && (decision.assumption === null || decision.assumption.length === 0)) {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Low-confidence routing requires an explicit assumption')
  }

  if (manifest !== undefined) {
    assertRoleKnown(manifest, decision.primary, 'routing.primary')
    for (const supporting of decision.supporting) {
      assertRoleKnown(manifest, supporting, 'routing.supporting')
    }
    if (decision.team_size > manifest.hierarchy.recommended_max_threads) {
      throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing exceeds recommended_max_threads', {
        team_size: decision.team_size,
        recommended_max_threads: manifest.hierarchy.recommended_max_threads,
      })
    }
  }

  return decision
}

// ---------------------------------------------------------------------------
// task-packet
// ---------------------------------------------------------------------------

export function parseTaskPacket(input: unknown): TaskPacket {
  return parseWithCode(TaskPacketSchema, input, 'task-packet')
}

function allowedSkillsForRole(role: Role): Set<string> {
  return new Set([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
}

export function validateTaskPacket(input: unknown, manifest?: RuntimeManifest): TaskPacket {
  const packet = parseTaskPacket(input)

  if (packet.parent_task_id === packet.task_id) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'task-packet parent_task_id cannot equal task_id')
  }
  if (packet.dependencies.includes(packet.task_id)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'task-packet cannot depend on itself')
  }

  if (manifest !== undefined) {
    const role = assertRoleKnown(manifest, packet.role, 'task-packet.role')
    if (packet.depth > manifest.hierarchy.max_depth) {
      throw new AstError(AST_ERROR_CODES.AST_DEPTH_EXCEEDED, `Task depth ${packet.depth} exceeds max depth ${manifest.hierarchy.max_depth}`, {
        depth: packet.depth,
        max_depth: manifest.hierarchy.max_depth,
      })
    }
    if (packet.skill_allowlist !== undefined) {
      const manifestSkills = new Set(manifest.skills.map((skill) => skill.id))
      const allowed = allowedSkillsForRole(role)
      for (const skillId of packet.skill_allowlist) {
        if (!manifestSkills.has(skillId)) {
          throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Task packet references missing skill: ${skillId}`, {
            skill: skillId,
          })
        }
        if (!allowed.has(skillId)) {
          throw new AstError(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED, `Skill ${skillId} is not allowed for role ${role.id}`, {
            role: role.id,
            skill: skillId,
          })
        }
      }
    }
  }

  return packet
}

// ---------------------------------------------------------------------------
// receipt
// ---------------------------------------------------------------------------

export function parseReceipt(input: unknown): Receipt {
  return parseWithCode(ReceiptSchema, input, 'receipt')
}

export function validateReceipt(input: unknown): Receipt {
  const receipt = parseReceipt(input)
  if (receipt.status === 'verified') {
    if (receipt.evidence.length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Verified receipt requires at least one evidence item')
    }
    if (receipt.verification === undefined || receipt.verification.checks.length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Verified receipt requires verification checks')
    }
    if (receipt.verification.checks.some((check) => !check.passed)) {
      throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Verified receipt cannot contain failed verification checks')
    }
    if (receipt.error !== undefined) {
      throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Verified receipt cannot carry an error')
    }
    if (receipt.governor?.decision === 'reject') {
      throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Verified receipt cannot carry a Governor rejection')
    }
  }
  if (receipt.status === 'failed' && receipt.error === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, 'Failed receipt requires error code and message')
  }
  return receipt
}

// ---------------------------------------------------------------------------
// memory-entry
// ---------------------------------------------------------------------------

export function parseMemoryEntry(input: unknown): MemoryEntry {
  return parseWithCode(MemoryEntrySchema, input, 'memory-entry')
}

export function validateMemoryEntry(input: unknown): MemoryEntry {
  const entry = parseMemoryEntry(input)
  if (entry.layer === 'L1' && entry.status !== 'verified') {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'L1 canonical memory must be verified and read-only')
  }
  if (entry.promoted_at !== undefined && entry.promoted_by === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'promoted_at requires promoted_by')
  }
  return entry
}

// ---------------------------------------------------------------------------
// project-config
// ---------------------------------------------------------------------------

export function parseProjectConfig(input: unknown): ProjectConfig {
  return parseWithCode(ProjectConfigSchema, input, 'project-config')
}

export function validateProjectConfig(input: unknown): ProjectConfig {
  const config = parseProjectConfig(input)
  if (config.roles !== undefined) {
    assertUnique(config.roles.extra, 'extra role path')
  }
  if (config.skills !== undefined) {
    assertUnique(config.skills.extraRoots, 'extra skill root')
    for (const [roleId, skills] of Object.entries(config.skills.bindings)) {
      assertUnique(skills, `skill binding for ${roleId}`)
    }
  }
  return config
}

// ---------------------------------------------------------------------------
// diy-plugin
// ---------------------------------------------------------------------------

export function parseDiyPlugin(input: unknown): DiyPlugin {
  return parseWithCode(DiyPluginSchema, input, 'diy-plugin')
}

export function validateDiyPlugin(input: unknown): DiyPlugin {
  if (isRecord(input) && typeof input.id === 'string' && !/^(?:local|project):/.test(input.id)) {
    throw new AstError(AST_ERROR_CODES.AST_NAMESPACE_REQUIRED, `DIY plugin id must be namespaced as local:<name> or project:<name>: ${input.id}`, {
      id: input.id,
    })
  }
  return parseDiyPlugin(input)
}
