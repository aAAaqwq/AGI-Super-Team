import {
  AST_ERROR_CODES,
  AstError,
  type Origin,
  type Role,
  type RuntimeManifest,
  type SkillIndexEntry,
  type SkillProvenance,
} from '@ast/contracts'

/**
 * Skill visibility layers:
 * - core:     required skills only (smallest viable skill surface)
 * - standard: required + optional (default binding for an execution task)
 * - full:     required + optional + harness_specific
 *
 * `recommended_external` is always reported separately and never blocks binding:
 * those skills live outside the AGI snapshot and may not be installed.
 */
export type SkillLayer = 'core' | 'standard' | 'full'

export type SkillTier = 'required' | 'optional' | 'harness_specific' | 'recommended_external'

export interface BoundSkill {
  id: string
  sha256: string
  name: string
  description: string
  path: string
  bytes: number
  origin: Origin
  tier: SkillTier
  risk_labels?: string[]
  provenance?: SkillProvenance
}

export interface SkillRef {
  skill_id: string
  sha256: string
}

export interface RecommendedExternalSkill {
  id: string
  available: boolean
  sha256: string | null
}

export interface SkillBinding {
  roleId: string
  layer: SkillLayer
  declared: {
    required: string[]
    optional: string[]
    harness_specific: string[]
    recommended_external: string[]
  }
  /** Skills selected for the requested layer. Each entry carries its manifest sha256 and metadata. */
  skills: BoundSkill[]
  /** TaskPacket.skill_allowlist shape: ids of every bound skill (recommended_external excluded). */
  allowlist: string[]
  /** Receipt shape: id + sha256 pairs for every bound skill. */
  skillRefs: SkillRef[]
  /** External recommendations, annotated but never required to exist in the manifest. */
  recommendedExternal: RecommendedExternalSkill[]
}

export interface BindSkillsInput {
  manifest: RuntimeManifest
  roleId: string
  layer?: SkillLayer
}

const LAYER_TIERS: Record<SkillLayer, ReadonlyArray<'required' | 'optional' | 'harness_specific'>> = {
  core: ['required'],
  standard: ['required', 'optional'],
  full: ['required', 'optional', 'harness_specific'],
}

const IN_TREE_TIERS = ['required', 'optional', 'harness_specific'] as const

function unique(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)]
}

function requireRole(manifest: RuntimeManifest, roleId: string): Role {
  const role = manifest.roles.find((candidate) => candidate.id === roleId)
  if (role === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Unknown role for skill binding: ${roleId}`, { role: roleId })
  }
  return role
}

function skillIndex(manifest: RuntimeManifest): Map<string, SkillIndexEntry> {
  const index = new Map<string, SkillIndexEntry>()
  for (const skill of manifest.skills) {
    if (!index.has(skill.id)) index.set(skill.id, skill)
  }
  return index
}

function toBoundSkill(entry: SkillIndexEntry, tier: SkillTier): BoundSkill {
  return {
    id: entry.id,
    sha256: entry.sha256,
    name: entry.name,
    description: entry.description,
    path: entry.path,
    bytes: entry.bytes,
    origin: entry.origin,
    tier,
    ...(entry.risk_labels !== undefined ? { risk_labels: [...entry.risk_labels] } : {}),
    ...(entry.provenance !== undefined ? { provenance: { ...entry.provenance } } : {}),
  }
}

function assertLayer(layer: unknown): asserts layer is SkillLayer {
  if (layer !== 'core' && layer !== 'standard' && layer !== 'full') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid skill layer: ${String(layer)}`, { layer })
  }
}

/**
 * Resolves exactly one role's manifest allowlist for a layer. Fails loud when any
 * in-tree skill reference is missing; never leaks another role's skills.
 */
export function bindSkills(input: BindSkillsInput): SkillBinding {
  const layer = input.layer ?? 'standard'
  assertLayer(layer)

  const role = requireRole(input.manifest, input.roleId)
  const entries = skillIndex(input.manifest)

  // In-tree references are a manifest integrity invariant; validate every tier even
  // when the selected layer does not expose it, so a broken manifest cannot hide.
  for (const tier of IN_TREE_TIERS) {
    for (const skillId of role.skills[tier]) {
      if (!entries.has(skillId)) {
        throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Role ${role.id} references missing skill (${tier}): ${skillId}`, {
          role: role.id,
          skill: skillId,
          tier,
        })
      }
    }
  }

  const selectedTiers = LAYER_TIERS[layer]
  const seen = new Set<string>()
  const skills: BoundSkill[] = []
  for (const tier of selectedTiers) {
    for (const skillId of unique(role.skills[tier])) {
      if (seen.has(skillId)) continue
      const entry = entries.get(skillId)
      if (entry === undefined) {
        // Unreachable after the integrity pass above; kept as a fail-loud guard.
        throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Role ${role.id} references missing skill (${tier}): ${skillId}`, {
          role: role.id,
          skill: skillId,
          tier,
        })
      }
      seen.add(skillId)
      skills.push(toBoundSkill(entry, tier))
    }
  }

  const recommendedExternal = unique(role.skills.recommended_external).map((skillId) => {
    const entry = entries.get(skillId)
    return entry === undefined
      ? { id: skillId, available: false, sha256: null }
      : { id: skillId, available: true, sha256: entry.sha256 }
  })

  return {
    roleId: role.id,
    layer,
    declared: {
      required: unique(role.skills.required),
      optional: unique(role.skills.optional),
      harness_specific: unique(role.skills.harness_specific),
      recommended_external: unique(role.skills.recommended_external),
    },
    skills,
    allowlist: skills.map((skill) => skill.id),
    skillRefs: skills.map((skill) => ({ skill_id: skill.id, sha256: skill.sha256 })),
    recommendedExternal,
  }
}

/**
 * Whitelist enforcement for a single skill invocation.
 * - unknown role -> AST_UNKNOWN_ROLE
 * - skill outside the role's manifest lists -> AST_SKILL_NOT_ALLOWED
 * - allowlisted external recommendation not installed in manifest -> AST_SKILL_MISSING
 */
export function assertSkillAllowed(manifest: RuntimeManifest, roleId: string, skillId: string): SkillIndexEntry {
  const role = requireRole(manifest, roleId)
  const allowed = new Set<string>([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
  if (!allowed.has(skillId)) {
    throw new AstError(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED, `Skill ${skillId} is not allowed for role ${roleId}`, {
      role: roleId,
      skill: skillId,
    })
  }

  const entry = manifest.skills.find((skill) => skill.id === skillId)
  if (entry === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Skill ${skillId} is allowlisted for role ${roleId} but missing from the manifest`, {
      role: roleId,
      skill: skillId,
    })
  }
  return entry
}
