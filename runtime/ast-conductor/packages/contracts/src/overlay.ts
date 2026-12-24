import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { AST_ERROR_CODES, AstError, issuesFromZod } from './errors.js'
import { summarizeSkill } from './frontmatter.js'
import { computeManifestContractHash, hashCanonicalJson, hashFileContent, isSafeRelativePath, normalizeRelativePath } from './hash.js'
import {
  RoleSchema,
  SkillIndexEntrySchema,
  type FileHash,
  type OverlaySummary,
  type PolicyConfig,
  type ProjectConfig,
  type Role,
  type RuntimeManifest,
  type SkillIndexEntry,
} from './schema.js'
import { validateProjectConfig, validateRuntimeManifest } from './validate.js'

export type OverlayNamespace = 'project' | 'local'

const PRESET_RANK: Record<'standard' | 'strict', number> = { standard: 0, strict: 1 }

const LocalRoleSkillListSchema = z.array(z.string().regex(/^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*|(?:local|project):[a-z0-9]+(?:[-_][a-z0-9]+)*)$/))

const LocalRoleMetadataSchema = z.strictObject({
  name: z.string().min(1).optional(),
  focus: z.string().min(1).optional(),
  trigger: z.string().min(1).optional(),
  outputs: z.array(z.string().min(1)).min(1).optional(),
  boundary: z.string().min(1).optional(),
  doNotUseWhen: z.string().min(1).optional(),
  skills: z
    .strictObject({
      required: LocalRoleSkillListSchema.optional(),
      optional: LocalRoleSkillListSchema.optional(),
      harnessSpecific: LocalRoleSkillListSchema.optional(),
      recommendedExternal: LocalRoleSkillListSchema.optional(),
    })
    .optional(),
})

export interface LocalRoleInput {
  /** Bare id or explicit `<namespace>:<id>` matching the overlay namespace. */
  id: string
  /** Relative file name inside `.ast/roles/<id>/` -> content (UTF-8 text or bytes). */
  files?: Record<string, string | Uint8Array>
  metadata?: unknown
}

export interface LocalSkillInput {
  id: string
  path?: string
  content: string | Uint8Array
}

export interface OverlayInput {
  namespace?: OverlayNamespace
  config?: unknown
  roles?: ReadonlyArray<LocalRoleInput>
  skills?: ReadonlyArray<LocalSkillInput>
}

function badOverlay(message: string, details?: Record<string, unknown>): never {
  throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, message, details)
}

function toText(content: string | Uint8Array): string {
  return typeof content === 'string' ? content : Buffer.from(content).toString('utf8')
}

function toBytes(content: string | Uint8Array): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
}

function firstNameHeading(text: string): string | undefined {
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const match = /^#\s+(.+)$/.exec(line.trim())
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

function firstParagraph(text: string): string | undefined {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const paragraph: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('#') || line.startsWith('|') || line.startsWith('```') || /^[-*_]{3,}$/.test(line)) {
      if (paragraph.length > 0) break
      continue
    }
    if (line.length === 0) {
      if (paragraph.length > 0) break
      continue
    }
    paragraph.push(line)
  }
  return paragraph.length > 0 ? paragraph.join(' ').replace(/\s+/g, ' ').trim() : undefined
}

function namespacedOverlayId(
  raw: string,
  namespace: OverlayNamespace,
  kind: 'role' | 'skill',
): { bare: string; id: string } {
  const colon = raw.indexOf(':')
  let bare = raw
  if (colon >= 0) {
    const prefix = raw.slice(0, colon)
    if (prefix !== namespace) {
      throw new AstError(
        AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
        `Overlay ${kind} id uses namespace "${prefix}" but overlay namespace is "${namespace}": ${raw}`,
        { id: raw, namespace },
      )
    }
    bare = raw.slice(colon + 1)
  }
  const bareRe = kind === 'role' ? /^[a-z0-9]+(?:-[a-z0-9]+)*$/ : /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
  if (!bareRe.test(bare)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid overlay ${kind} id: ${raw}`, {
      id: raw,
      kind,
    })
  }
  return { bare, id: `${namespace}:${bare}` }
}

function assertUniqueIds(ids: ReadonlyArray<string>, label: string): void {
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate ${label}: ${id}`, { id, label })
    }
    seen.add(id)
  }
}

function roleSourceFiles(bareId: string, files: Record<string, string | Uint8Array>): {
  hashes: FileHash[]
  contents: Map<string, string | Uint8Array>
} {
  const hashes: FileHash[] = []
  const contents = new Map<string, string | Uint8Array>()
  for (const name of Object.keys(files).sort()) {
    const rawName = name.replace(/\\/g, '/')
    if (!isSafeRelativePath(rawName)) {
      throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, `Unsafe role document path: ${name}`, { name })
    }
    const repoPath = normalizeRelativePath(`.ast/roles/${bareId}/${rawName}`)
    const content = files[name]
    if (content === undefined) continue
    const bytes = toBytes(content)
    hashes.push({ path: repoPath, sha256: hashFileContent(repoPath, bytes), bytes: bytes.length })
    contents.set(rawName, content)
  }
  return { hashes, contents }
}

function parseLocalRoleMetadata(raw: unknown): z.infer<typeof LocalRoleMetadataSchema> {
  const parsed = LocalRoleMetadataSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid local role metadata', {
      contract: 'local-role',
      issues: issuesFromZod(parsed.error.issues),
    })
  }
  return parsed.data
}

function buildLocalRole(roleInput: LocalRoleInput, namespace: OverlayNamespace): Role {
  const { bare, id } = namespacedOverlayId(roleInput.id, namespace, 'role')
  const files = roleInput.files ?? {}
  if (Object.keys(files).length === 0) badOverlay(`Local role ${id} must provide at least one document`, { role: id })
  const { hashes, contents } = roleSourceFiles(bare, files)

  let metadataRaw: unknown = roleInput.metadata
  if (metadataRaw === undefined) {
    const roleJson = contents.get('role.json')
    if (roleJson !== undefined) {
      try {
        metadataRaw = JSON.parse(toText(roleJson))
      } catch (error) {
        badOverlay(`Invalid role.json for ${id}: ${error instanceof Error ? error.message : String(error)}`, { role: id })
      }
    }
  }
  const metadata = metadataRaw === undefined ? {} : parseLocalRoleMetadata(metadataRaw)

  const identity = contents.get('IDENTITY.md')
  const identityText = identity !== undefined ? toText(identity) : ''
  const name = metadata.name ?? firstNameHeading(identityText) ?? bare
  const focus = metadata.focus ?? firstParagraph(identityText) ?? `Project-local role ${bare}.`
  const role: Role = {
    id,
    name,
    path: `.ast/roles/${bare}`,
    origin: namespace,
    focus,
    trigger: metadata.trigger ?? `Local ${namespace} role "${name}" defined under .ast/roles/${bare}.`,
    outputs: metadata.outputs ?? ['Local role output'],
    boundary: metadata.boundary ?? `Limited to ${namespace} overlay work; canonical policy and approval floors still apply.`,
    do_not_use_when:
      metadata.doNotUseWhen ?? `Do not use for canonical AGI work outside the ${namespace} overlay.`,
    skills: {
      required: metadata.skills?.required ?? [],
      optional: metadata.skills?.optional ?? [],
      harness_specific: metadata.skills?.harnessSpecific ?? [],
      recommended_external: metadata.skills?.recommendedExternal ?? [],
    },
    ...(hashes.length > 0 ? { source_files: hashes } : {}),
  }
  const parsed = RoleSchema.safeParse(role)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid local role ${id}`, {
      contract: 'local-role',
      issues: issuesFromZod(parsed.error.issues),
    })
  }
  return parsed.data
}

function buildLocalSkill(skillInput: LocalSkillInput, namespace: OverlayNamespace): SkillIndexEntry {
  const { bare, id } = namespacedOverlayId(skillInput.id, namespace, 'skill')
  const path = skillInput.path ?? `.ast/skills/${bare}/SKILL.md`
  if (!isSafeRelativePath(path) || !path.startsWith('.ast/skills/')) {
    throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, `Local skill path must be under .ast/skills/: ${path}`, {
      skill: id,
      path,
    })
  }
  const bytes = toBytes(skillInput.content)
  const summary = summarizeSkill(bytes.toString('utf8'), bare)
  const entry: SkillIndexEntry = {
    id,
    name: summary.name,
    description: summary.description,
    path: normalizeRelativePath(path),
    sha256: hashFileContent(path, bytes),
    bytes: bytes.length,
    origin: namespace,
  }
  const parsed = SkillIndexEntrySchema.safeParse(entry)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid local skill ${id}`, {
      contract: 'local-skill',
      issues: issuesFromZod(parsed.error.issues),
    })
  }
  return parsed.data
}

interface ResolvedPreset {
  preset: 'standard' | 'strict'
  approvals: string[]
  maxDepth: number
  maxConcurrentChildren: number
}

function resolvePreset(policy: PolicyConfig, preset: 'standard' | 'strict'): ResolvedPreset {
  const presetConfig = policy.presets[preset]
  const approvals = [...new Set([...presetConfig.humanApprovalRequired, ...policy.absoluteFloor.humanApprovalRequired])]
  return {
    preset,
    approvals,
    maxDepth: Math.min(presetConfig.maxDepth, policy.absoluteFloor.maxDepth),
    maxConcurrentChildren: Math.min(presetConfig.maxConcurrentChildren, policy.absoluteFloor.maxConcurrentChildren),
  }
}

function appendUnique(base: ReadonlyArray<string>, additions: ReadonlyArray<string>): string[] {
  const result = [...base]
  const seen = new Set(base)
  for (const item of additions) {
    if (!seen.has(item)) {
      result.push(item)
      seen.add(item)
    }
  }
  return result
}

/**
 * Overlay policy may only tighten: preset rank can only rise, approval lists are additive,
 * depth/concurrency can only shrink, and allowUndeclaredTools can never become true.
 */
function mergePolicy(base: PolicyConfig, overlay: NonNullable<ProjectConfig['policy']>): PolicyConfig {
  const baseRank = PRESET_RANK[base.preset]
  let presetAfter: 'standard' | 'strict' = base.preset
  let presetCandidate = resolvePreset(base, base.preset)

  if (overlay.preset !== undefined) {
    if (PRESET_RANK[overlay.preset] < baseRank) {
      throw new AstError(
        AST_ERROR_CODES.AST_POLICY_DENIED,
        `Overlay cannot lower policy preset from ${base.preset} to ${overlay.preset}`,
        { before: base.preset, after: overlay.preset },
      )
    }
    presetAfter = overlay.preset
    presetCandidate = resolvePreset(base, overlay.preset)
  }

  if (overlay.allowUndeclaredTools === true) {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'Overlay cannot allow undeclared tools', {
      allowUndeclaredTools: true,
    })
  }
  if (overlay.maxDepth !== undefined && overlay.maxDepth > base.maxDepth) {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, `Overlay cannot raise maxDepth from ${base.maxDepth} to ${overlay.maxDepth}`, {
      before: base.maxDepth,
      after: overlay.maxDepth,
    })
  }
  if (overlay.maxConcurrentChildren !== undefined && overlay.maxConcurrentChildren > base.maxConcurrentChildren) {
    throw new AstError(
      AST_ERROR_CODES.AST_POLICY_DENIED,
      `Overlay cannot raise maxConcurrentChildren from ${base.maxConcurrentChildren} to ${overlay.maxConcurrentChildren}`,
      { before: base.maxConcurrentChildren, after: overlay.maxConcurrentChildren },
    )
  }
  if (presetCandidate.maxDepth > base.maxDepth || presetCandidate.maxConcurrentChildren > base.maxConcurrentChildren) {
    throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, `Preset ${presetAfter} would widen effective policy limits`)
  }

  const approvalsAfter = appendUnique(
    appendUnique(base.humanApprovalRequired, presetCandidate.approvals),
    overlay.humanApprovalRequired ?? [],
  )
  const maxDepth = Math.min(base.maxDepth, presetCandidate.maxDepth, overlay.maxDepth ?? Number.POSITIVE_INFINITY)
  const maxConcurrentChildren = Math.min(
    base.maxConcurrentChildren,
    presetCandidate.maxConcurrentChildren,
    overlay.maxConcurrentChildren ?? Number.POSITIVE_INFINITY,
  )

  return {
    ...base,
    preset: presetAfter,
    humanApprovalRequired: approvalsAfter,
    maxDepth,
    maxConcurrentChildren,
    allowUndeclaredTools: false,
  }
}

function skillAllowedForRole(role: Role): Set<string> {
  return new Set([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
}

function withBoundSkill(role: Role, skillId: string): Role {
  if (skillAllowedForRole(role).has(skillId)) return role
  return { ...role, skills: { ...role.skills, optional: appendUnique(role.skills.optional, [skillId]) } }
}

/**
 * Apply an incremental `.ast/` overlay to a canonical (or already-overlaid) runtime manifest.
 * Returns a new manifest with updated contract_hash; never mutates the input.
 */
export function applyOverlay(manifest: RuntimeManifest, overlay: OverlayInput): RuntimeManifest {
  const namespace = overlay.namespace ?? 'project'
  if (namespace !== 'project' && namespace !== 'local') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Invalid overlay namespace: ${String(namespace)}`)
  }

  const config: ProjectConfig | undefined = overlay.config === undefined ? undefined : validateProjectConfig(overlay.config)
  const localRoles = (overlay.roles ?? []).map((role) => buildLocalRole(role, namespace))
  const localSkills = (overlay.skills ?? []).map((skill) => buildLocalSkill(skill, namespace))

  assertUniqueIds(
    localRoles.map((role) => role.id),
    'overlay role id',
  )
  assertUniqueIds(
    localSkills.map((skill) => skill.id),
    'overlay skill id',
  )

  const existingRoleIds = new Set(manifest.roles.map((role) => role.id))
  for (const role of localRoles) {
    if (existingRoleIds.has(role.id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Overlay role collides with existing role: ${role.id}`, {
        role: role.id,
      })
    }
    existingRoleIds.add(role.id)
  }
  const existingSkillIds = new Set(manifest.skills.map((skill) => skill.id))
  const existingSkillPaths = new Set(manifest.skills.map((skill) => skill.path))
  for (const skill of localSkills) {
    if (existingSkillIds.has(skill.id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Overlay skill collides with existing skill: ${skill.id}`, {
        skill: skill.id,
      })
    }
    if (existingSkillPaths.has(skill.path)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Overlay skill path collides with existing path: ${skill.path}`, {
        path: skill.path,
      })
    }
    existingSkillIds.add(skill.id)
    existingSkillPaths.add(skill.path)
  }

  const allRoles = [...manifest.roles, ...localRoles].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  )
  const allSkills = [...manifest.skills, ...localSkills].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  )
  const rolesById = new Map(allRoles.map((role) => [role.id, role]))
  const skillsById = new Map(allSkills.map((skill) => [skill.id, skill]))
  const localSkillIds = new Set(localSkills.map((skill) => skill.id))

  if (config !== undefined) {
    if (config.kit !== undefined && !manifest.kits.some((kit) => kit.id === config.kit)) {
      throw new AstError(AST_ERROR_CODES.AST_KIT_INVALID, `Project config selects unknown kit: ${config.kit}`, {
        kit: config.kit,
      })
    }
    if (config.roles !== undefined) {
      const declaredRoleIds = new Set(
        config.roles.extra.map((rolePath) => {
          const bare = rolePath.slice('.ast/roles/'.length)
          return `${namespace}:${bare}`
        }),
      )
      for (const roleId of declaredRoleIds) {
        if (!rolesById.has(roleId)) {
          throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, `Project config declares role not present in overlay: ${roleId}`, {
            role: roleId,
          })
        }
      }
    }
    if (config.skills !== undefined) {
      for (const [roleId, skillIds] of Object.entries(config.skills.bindings)) {
        const role = rolesById.get(roleId)
        if (role === undefined) {
          throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `Project config binds skills to unknown role: ${roleId}`, {
            role: roleId,
          })
        }
        for (const skillId of skillIds) {
          if (!skillsById.has(skillId)) {
            throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `Project config binds missing skill: ${skillId}`, {
              role: roleId,
              skill: skillId,
            })
          }
          if (role.origin === 'canonical') {
            const alreadyAllowed = skillAllowedForRole(role).has(skillId)
            if (!alreadyAllowed && !localSkillIds.has(skillId)) {
              throw new AstError(
                AST_ERROR_CODES.AST_POLICY_DENIED,
                `Overlay cannot widen canonical role ${roleId} to canonical skill ${skillId}`,
                { role: roleId, skill: skillId },
              )
            }
          }
          const current = rolesById.get(roleId)
          if (current !== undefined) rolesById.set(roleId, withBoundSkill(current, skillId))
        }
      }
    }
  }

  const newPolicy = config?.policy === undefined ? manifest.policy : mergePolicy(manifest.policy, config.policy)
  const rolesAfter = allRoles.map((role) => rolesById.get(role.id) ?? role)

  const previousOverlay = manifest.overlay
  const baseContractHash = previousOverlay?.base_contract_hash ?? manifest.contract_hash
  const baseSkillCount = previousOverlay?.base_skill_count ?? manifest.skills.length
  const addedRoles = [...new Set([...(previousOverlay?.added_roles ?? []), ...localRoles.map((role) => role.id)])].sort()
  const addedSkills = [
    ...new Set([...(previousOverlay?.added_skills ?? []), ...localSkills.map((skill) => skill.id)]),
  ].sort()
  const policyBeforePreset = previousOverlay?.policy.preset_before ?? manifest.policy.preset
  const policyBeforeApprovals = previousOverlay?.policy.approvals_before ?? manifest.policy.humanApprovalRequired
  const policySummary: OverlaySummary['policy'] = {
    preset_before: policyBeforePreset,
    preset_after: newPolicy.preset,
    approvals_before: policyBeforeApprovals,
    approvals_after: newPolicy.humanApprovalRequired,
    approvals_added: newPolicy.humanApprovalRequired.filter((approval) => !policyBeforeApprovals.includes(approval)),
  }
  const overlaySummary: OverlaySummary = {
    namespace,
    base_contract_hash: baseContractHash,
    base_skill_count: baseSkillCount,
    added_roles: addedRoles,
    added_skills: addedSkills,
    policy: policySummary,
  }

  const draft: RuntimeManifest = {
    _generated: manifest._generated,
    schemaVersion: manifest.schemaVersion,
    contract: manifest.contract,
    source: manifest.source,
    contract_hash: '0'.repeat(64),
    inventory: {
      ...manifest.inventory,
      roles: rolesAfter.length,
      skills: allSkills.length,
    },
    roster: {
      count: rolesAfter.length,
      coordinator: manifest.roster.coordinator,
      ids: rolesAfter.map((role) => role.id),
    },
    roles: rolesAfter,
    hierarchy: manifest.hierarchy,
    intent: manifest.intent,
    specialists: manifest.specialists,
    skills: allSkills,
    kits: manifest.kits,
    taxonomy: manifest.taxonomy,
    policy: newPolicy,
    sources: {
      ...manifest.sources,
      policy_hash: hashCanonicalJson(newPolicy),
    },
    overlay: overlaySummary,
  }
  const contractHash = computeManifestContractHash(draft as unknown as Record<string, unknown>)
  const effective = { ...draft, contract_hash: contractHash }
  return validateRuntimeManifest(effective)
}

/** Read `.ast/` config, role directories, and local skill files into an in-memory overlay input. */
export function readOverlayDirectory(astDir: string, options: { namespace?: OverlayNamespace } = {}): OverlayInput {
  const namespace = options.namespace ?? 'project'
  const overlay: OverlayInput = { namespace }

  const configPath = join(astDir, 'config.json')
  if (existsSync(configPath)) {
    try {
      overlay.config = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      badOverlay(`Invalid .ast/config.json: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const rolesDir = join(astDir, 'roles')
  if (existsSync(rolesDir) && statSync(rolesDir).isDirectory()) {
    const roles: LocalRoleInput[] = []
    for (const entry of readdirSync(rolesDir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const roleDir = join(rolesDir, entry.name)
      const files: Record<string, string> = {}
      for (const fileEntry of readdirSync(roleDir, { withFileTypes: true }).sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      )) {
        if (!fileEntry.isFile()) continue
        files[fileEntry.name] = readFileSync(join(roleDir, fileEntry.name), 'utf8')
      }
      roles.push({ id: entry.name, files })
    }
    if (roles.length > 0) overlay.roles = roles
  }

  const skillsDir = join(astDir, 'skills')
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    const skills: LocalSkillInput[] = []
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const skillFile = join(skillsDir, entry.name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      skills.push({
        id: entry.name,
        path: `.ast/skills/${entry.name}/SKILL.md`,
        content: readFileSync(skillFile, 'utf8'),
      })
    }
    if (skills.length > 0) overlay.skills = skills
  }

  return overlay
}

export function loadEffectiveManifest(
  manifest: RuntimeManifest,
  astDir: string,
  options: { namespace?: OverlayNamespace } = {},
): RuntimeManifest {
  const overlay = readOverlayDirectory(astDir, options)
  return applyOverlay(manifest, overlay)
}
