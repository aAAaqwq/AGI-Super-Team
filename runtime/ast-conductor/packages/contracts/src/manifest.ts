import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AST_ERROR_CODES, AstError, issuesFromZod } from './errors.js'
import { summarizeSkill } from './frontmatter.js'
import {
  computeManifestContractHash,
  hashCanonicalJson,
  hashFileContent,
  hashTree,
} from './hash.js'
import {
  GENERATED_HEADER,
  PolicyConfigSchema,
  type FileHash,
  type Hierarchy,
  type IntentRouting,
  type Kit,
  type Manager,
  type Origin,
  type PolicyConfig,
  type Role,
  type RuntimeManifest,
  type SkillIndexEntry,
  type SkillProvenance,
  type SpecialistEntry,
  type SpecialistGroup,
  type TaxonomySummary,
} from './schema.js'
import { validateRuntimeManifest } from './validate.js'

export const DEFAULT_REPO_NAME = 'AGI-Super-Team'
export const DEFAULT_POLICY_FILE = 'config/policy/default-policy.json'
export const DEFAULT_MANIFEST_RELATIVE_PATH = 'packages/contracts/generated/runtime-manifest.json'

export interface ManifestFileInput {
  path: string
  content: string | Uint8Array
}

export interface ManifestSkillInput extends ManifestFileInput {
  id: string
}

export interface ManifestScopedFileInput extends ManifestFileInput {
  owner: string
}

export interface BuildRuntimeManifestInput {
  repo?: string
  commit: string
  configFiles: ReadonlyArray<ManifestFileInput>
  skillFiles: ReadonlyArray<ManifestSkillInput>
  agentFiles?: ReadonlyArray<ManifestScopedFileInput>
  kitFiles?: ReadonlyArray<ManifestScopedFileInput>
  policy?: unknown
}

export interface CompileRuntimeManifestOptions {
  agiRoot: string
  ref?: string
  repo?: string
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function badManifest(message: string, details?: Record<string, unknown>): never {
  throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, message, details)
}

function toBuffer(content: string | Uint8Array): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
}

function parseJsonObject(content: string | Uint8Array, path: string): JsonRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(toBuffer(content).toString('utf8'))
  } catch (error) {
    badManifest(`Invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`, { path })
  }
  if (!isRecord(parsed)) badManifest(`Expected JSON object in ${path}`, { path })
  return parsed
}

function requireString(record: JsonRecord, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) badManifest(`Missing string ${label}.${key}`)
  return value
}

function optionalString(record: JsonRecord, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function requireArray(record: JsonRecord, key: string, label: string): unknown[] {
  const value = record[key]
  if (!Array.isArray(value)) badManifest(`Missing array ${label}.${key}`)
  return value
}

function requireStringArray(record: JsonRecord, key: string, label: string): string[] {
  const raw = requireArray(record, key, label)
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') badManifest(`Non-string item in ${label}.${key}`)
    result.push(item)
  }
  return result
}

function optionalStringArray(record: JsonRecord, key: string): string[] {
  const value = record[key]
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string') result.push(item)
  }
  return result
}

function sortedObject<T>(record: Record<string, T>): Record<string, T> {
  const result: Record<string, T> = {}
  for (const key of Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    result[key] = record[key] as T
  }
  return result
}

function filesForOwner(files: ReadonlyArray<ManifestScopedFileInput> | undefined, owner: string): FileHash[] {
  if (files === undefined) return []
  const result: FileHash[] = []
  for (const file of files) {
    if (file.owner !== owner) continue
    const bytes = toBuffer(file.content)
    result.push({
      path: file.path,
      sha256: hashFileContent(file.path, bytes),
      bytes: bytes.length,
    })
  }
  result.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return result
}

const PACKAGE_NAME = 'ast-conductor'

function packageNameAt(dir: string): string | null {
  const packagePath = join(dir, 'package.json')
  if (!existsSync(packagePath)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
    const name = typeof parsed === 'object' && parsed !== null ? (parsed as { name?: unknown }).name : undefined
    return typeof name === 'string' ? name : null
  } catch {
    return null
  }
}

export interface DefaultPolicyPathOptions {
  moduleUrl?: string | URL
  env?: Readonly<Record<string, string | undefined>>
}

/**
 * Resolve the bundled/workspace default policy file. Dev layout resolves from
 * packages/contracts/src (../../../config/policy); the bundled dist resolves
 * from the package root (../config/policy or nearest ast-conductor package.json).
 * Explicit AST_POLICY_PATH wins; missing files fail loud with the candidate list.
 */
export function resolveDefaultPolicyPath(options: DefaultPolicyPathOptions = {}): string {
  const env = options.env ?? process.env
  const fromEnv = env.AST_POLICY_PATH?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const resolved = resolve(fromEnv)
    if (!existsSync(resolved)) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `default policy config not found at AST_POLICY_PATH: ${resolved}`, {
        path: resolved,
      })
    }
    return resolved
  }
  const moduleUrl = options.moduleUrl ?? import.meta.url
  const moduleDir = dirname(fileURLToPath(moduleUrl))
  const candidates: string[] = [
    resolve(moduleDir, '..', '..', '..', DEFAULT_POLICY_FILE),
    resolve(moduleDir, '..', DEFAULT_POLICY_FILE),
  ]
  let current = moduleDir
  while (true) {
    if (packageNameAt(current) === PACKAGE_NAME) {
      const candidate = resolve(current, DEFAULT_POLICY_FILE)
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, 'default policy config not found', {
      candidates,
    })
  }
  return found
}

export function loadDefaultPolicy(options: DefaultPolicyPathOptions = {}): PolicyConfig {
  const policyPath = resolveDefaultPolicyPath(options)
  const raw: unknown = JSON.parse(readFileSync(policyPath, 'utf8'))
  const parsed = PolicyConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid default policy config', {
      contract: 'policy',
      issues: issuesFromZod(parsed.error.issues),
    })
  }
  return parsed.data
}

function parsePolicyOverride(policy: unknown): PolicyConfig {
  const parsed = PolicyConfigSchema.safeParse(policy)
  if (!parsed.success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid runtime policy', {
      contract: 'policy',
      issues: issuesFromZod(parsed.error.issues),
    })
  }
  return parsed.data
}

function parseRoleSource(
  raw: unknown,
  agentFiles: ReadonlyArray<ManifestScopedFileInput> | undefined,
): Role {
  if (!isRecord(raw)) badManifest('team-manifest agents[] entry must be an object')
  const id = requireString(raw, 'id', 'agent')
  const skillsRaw = raw.skills
  if (!isRecord(skillsRaw)) badManifest(`agent ${id} is missing skills`)
  const sourceFiles = filesForOwner(agentFiles, id)
  return {
    id,
    name: requireString(raw, 'name', `agent ${id}`),
    path: requireString(raw, 'path', `agent ${id}`),
    origin: 'canonical',
    focus: requireString(raw, 'focus', `agent ${id}`),
    trigger: requireString(raw, 'trigger', `agent ${id}`),
    outputs: requireStringArray(raw, 'outputs', `agent ${id}`),
    boundary: requireString(raw, 'boundary', `agent ${id}`),
    do_not_use_when: requireString(raw, 'doNotUseWhen', `agent ${id}`),
    skills: {
      required: optionalStringArray(skillsRaw, 'required'),
      optional: optionalStringArray(skillsRaw, 'optional'),
      harness_specific: optionalStringArray(skillsRaw, 'harnessSpecific'),
      recommended_external: optionalStringArray(skillsRaw, 'recommendedExternal'),
    },
    ...(sourceFiles.length > 0 ? { source_files: sourceFiles } : {}),
  }
}

function parseKitSource(raw: unknown, kitFiles: ReadonlyArray<ManifestScopedFileInput> | undefined): Kit {
  if (!isRecord(raw)) badManifest('team-manifest kits[] entry must be an object')
  const id = requireString(raw, 'id', 'kit')
  const sourceFiles = filesForOwner(kitFiles, id)
  return {
    id,
    name: requireString(raw, 'name', `kit ${id}`),
    outcome: requireString(raw, 'outcome', `kit ${id}`),
    entrypoint: requireString(raw, 'entrypoint', `kit ${id}`),
    coordinator: requireString(raw, 'coordinator', `kit ${id}`),
    reviewers: requireStringArray(raw, 'reviewers', `kit ${id}`),
    core_agents: requireStringArray(raw, 'coreAgents', `kit ${id}`),
    agents: requireStringArray(raw, 'agents', `kit ${id}`),
    outputs: requireStringArray(raw, 'outputs', `kit ${id}`),
    checks: requireStringArray(raw, 'checks', `kit ${id}`),
    ...(sourceFiles.length > 0 ? { source_files: sourceFiles } : {}),
  }
}

function parseHierarchy(raw: JsonRecord): Hierarchy {
  const managersRaw = raw.managers
  if (!isRecord(managersRaw)) badManifest('agent-hierarchy managers must be an object')
  const managers: Record<string, Manager> = {}
  for (const managerId of Object.keys(managersRaw)) {
    const managerRaw = managersRaw[managerId]
    if (!isRecord(managerRaw)) badManifest(`agent-hierarchy manager ${managerId} must be an object`)
    const maxConcurrent = managerRaw.maxConcurrentChildren
    if (typeof maxConcurrent !== 'number') badManifest(`manager ${managerId} is missing maxConcurrentChildren`)
    const subagents = requireStringArray(managerRaw, 'subagents', `manager ${managerId}`).slice().sort()
    managers[managerId] = {
      max_concurrent_children: maxConcurrent,
      routing_file: requireString(managerRaw, 'routingFile', `manager ${managerId}`),
      role_refs: requireStringArray(managerRaw, 'roleRefs', `manager ${managerId}`),
      subagents,
    }
  }
  const maxDepth = raw.requiredMaxDepth
  const maxThreads = raw.recommendedMaxThreads
  if (typeof maxDepth !== 'number') badManifest('agent-hierarchy is missing requiredMaxDepth')
  if (typeof maxThreads !== 'number') badManifest('agent-hierarchy is missing recommendedMaxThreads')
  return {
    coordinator: requireString(raw, 'coordinator', 'agent-hierarchy'),
    max_depth: maxDepth,
    recommended_max_threads: maxThreads,
    execution_policy: requireString(raw, 'executionPolicy', 'agent-hierarchy') as 'wave',
    managers: sortedObject(managers),
  }
}

function parseIntents(raw: JsonRecord): IntentRouting {
  const routesRaw = requireArray(raw, 'routes', 'intent-routing')
  const routes = routesRaw.map((routeRaw) => {
    if (!isRecord(routeRaw)) badManifest('intent-routing route must be an object')
    return {
      intent: requireString(routeRaw, 'intent', 'intent-routing.route'),
      primary: requireString(routeRaw, 'primary', 'intent-routing.route'),
      supporting: requireStringArray(routeRaw, 'supporting', 'intent-routing.route'),
      keywords: requireStringArray(routeRaw, 'keywords', 'intent-routing.route'),
    }
  })
  const escalationRaw = raw.escalation
  if (!isRecord(escalationRaw)) badManifest('intent-routing escalation must be an object')
  return {
    policy: requireString(raw, 'policy', 'intent-routing'),
    routes,
    escalation: {
      primary: requireString(escalationRaw, 'primary', 'intent-routing.escalation'),
      when: requireStringArray(escalationRaw, 'when', 'intent-routing.escalation'),
      keywords: requireStringArray(escalationRaw, 'keywords', 'intent-routing.escalation'),
    },
    fallback: requireString(raw, 'fallback', 'intent-routing'),
  }
}

function parseSpecialistEntry(raw: unknown, requireSourcePath: boolean): SpecialistEntry {
  if (!isRecord(raw)) badManifest('specialist entry must be an object')
  const id = requireString(raw, 'id', 'specialist')
  const sourcePath = optionalString(raw, 'sourcePath')
  if (requireSourcePath && sourcePath === undefined) {
    badManifest(`specialist ${id} is missing sourcePath`)
  }
  const sourceRole = optionalString(raw, 'sourceRole')
  const adaptation = optionalString(raw, 'adaptation')
  return {
    id,
    name: requireString(raw, 'name', `specialist ${id}`),
    trigger: requireString(raw, 'trigger', `specialist ${id}`),
    do_not_use_when: requireString(raw, 'doNotUseWhen', `specialist ${id}`),
    required_inputs: requireStringArray(raw, 'requiredInputs', `specialist ${id}`),
    outputs: requireStringArray(raw, 'outputs', `specialist ${id}`),
    acceptance: requireStringArray(raw, 'acceptance', `specialist ${id}`),
    partners: requireStringArray(raw, 'partners', `specialist ${id}`),
    boundary: requireString(raw, 'boundary', `specialist ${id}`),
    ...(sourcePath !== undefined ? { source_path: sourcePath } : {}),
    ...(sourceRole !== undefined ? { source_role: sourceRole } : {}),
    ...(adaptation !== undefined ? { adaptation } : {}),
  }
}

function parseSpecialistGroup(
  managerId: string,
  routingFile: string,
  raw: JsonRecord,
): SpecialistGroup {
  const parent = requireString(raw, 'parent', `specialists ${managerId}`)
  if (parent !== managerId) {
    badManifest(`Specialist routing file parent mismatch for ${managerId}`, { parent, manager: managerId })
  }
  const requiredMaxDepth = raw.requiredMaxDepth
  const maxConcurrentLeaves = raw.maxConcurrentLeaves
  if (typeof requiredMaxDepth !== 'number' || typeof maxConcurrentLeaves !== 'number') {
    badManifest(`Specialist routing file ${routingFile} is missing depth/concurrency limits`)
  }
  const roleRoutesRaw = Array.isArray(raw.roleRoutes) ? raw.roleRoutes : []
  const roleRoutes = roleRoutesRaw.map((entry) => parseSpecialistEntry(entry, false))
  const specialistsRaw = requireArray(raw, 'specialists', `specialists ${managerId}`)
  const specialists = specialistsRaw.map((entry) => parseSpecialistEntry(entry, true))
  return {
    routing_file: routingFile,
    parent,
    required_max_depth: requiredMaxDepth,
    max_concurrent_leaves: maxConcurrentLeaves,
    role_routes: roleRoutes,
    specialists,
    count: specialists.length,
  }
}

function parseTaxonomy(raw: JsonRecord | undefined): TaxonomySummary {
  if (raw === undefined) {
    return { schema_version: 2, categories: [], risk_labels: [], overrides: {}, risk_overrides: {} }
  }
  const schemaVersion = raw.schemaVersion
  if (typeof schemaVersion !== 'number') badManifest('skill-taxonomy is missing schemaVersion')
  const categories = requireArray(raw, 'categories', 'skill-taxonomy').map((categoryRaw) => {
    if (!isRecord(categoryRaw)) badManifest('skill-taxonomy category must be an object')
    return {
      id: requireString(categoryRaw, 'id', 'skill-taxonomy.category'),
      title: requireString(categoryRaw, 'title', 'skill-taxonomy.category'),
      description: requireString(categoryRaw, 'description', 'skill-taxonomy.category'),
    }
  })
  const riskLabels = requireArray(raw, 'riskLabels', 'skill-taxonomy').map((labelRaw) => {
    if (!isRecord(labelRaw)) badManifest('skill-taxonomy riskLabel must be an object')
    return {
      id: requireString(labelRaw, 'id', 'skill-taxonomy.riskLabel'),
      title: requireString(labelRaw, 'title', 'skill-taxonomy.riskLabel'),
    }
  })
  const overridesRaw = isRecord(raw.overrides) ? raw.overrides : {}
  const overrides: Record<string, string> = {}
  for (const key of Object.keys(overridesRaw).sort()) {
    const value = overridesRaw[key]
    if (typeof value !== 'string') badManifest(`skill-taxonomy override for ${key} must be a string`)
    overrides[key] = value
  }
  const riskOverridesRaw = isRecord(raw.riskOverrides) ? raw.riskOverrides : {}
  const riskOverrides: Record<string, string[]> = {}
  for (const key of Object.keys(riskOverridesRaw).sort()) {
    const value = riskOverridesRaw[key]
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      badManifest(`skill-taxonomy riskOverride for ${key} must be a string array`)
    }
    riskOverrides[key] = value as string[]
  }
  return {
    schema_version: schemaVersion,
    categories,
    risk_labels: riskLabels,
    overrides,
    risk_overrides: riskOverrides,
  }
}

function parseProvenance(raw: JsonRecord | undefined): Map<string, SkillProvenance> {
  const map = new Map<string, SkillProvenance>()
  if (raw === undefined) return map
  const entries = requireArray(raw, 'entries', 'skill-provenance')
  for (const entryRaw of entries) {
    if (!isRecord(entryRaw)) badManifest('skill-provenance entry must be an object')
    const skillId = requireString(entryRaw, 'skill_id', 'skill-provenance.entry')
    const originKind = requireString(entryRaw, 'origin_kind', `skill-provenance ${skillId}`)
    const reviewState = requireString(entryRaw, 'review_state', `skill-provenance ${skillId}`)
    const license = isRecord(entryRaw.license) ? entryRaw.license : undefined
    const spdx = license !== undefined ? optionalString(license, 'spdx') : undefined
    if (
      originKind !== 'project-original' &&
      originKind !== 'adapted' &&
      originKind !== 'collected' &&
      originKind !== 'unknown'
    ) {
      badManifest(`Unknown origin_kind in skill-provenance: ${originKind}`)
    }
    if (reviewState !== 'reviewed' && reviewState !== 'unreviewed') {
      badManifest(`Unknown review_state in skill-provenance: ${reviewState}`)
    }
    map.set(skillId, {
      origin_kind: originKind,
      review_state: reviewState,
      ...(spdx !== undefined ? { spdx } : {}),
    })
  }
  return map
}

/**
 * Pure manifest compiler: takes already-read AGI files (at a pinned commit) and builds the
 * read-only runtime manifest. No filesystem/network access; deterministic for identical input.
 */
export function buildRuntimeManifest(input: BuildRuntimeManifestInput): RuntimeManifest {
  const repo = input.repo ?? DEFAULT_REPO_NAME
  if (!/^[0-9a-f]{40}$/.test(input.commit)) badManifest('commit must be a 40-char lowercase git sha', { commit: input.commit })

  const configFiles = input.configFiles
    .map((file) => ({ path: file.path, bytes: toBuffer(file.content) }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const configMap = new Map<string, Buffer>()
  for (const file of configFiles) {
    if (configMap.has(file.path)) badManifest(`Duplicate config file: ${file.path}`)
    configMap.set(file.path, file.bytes)
  }

  const teamManifestRaw = configMap.get('config/team-manifest.json')
  const hierarchyRaw = configMap.get('config/agent-hierarchy.json')
  const intentRaw = configMap.get('config/intent-routing.json')
  if (teamManifestRaw === undefined) badManifest('Missing config/team-manifest.json in AGI snapshot')
  if (hierarchyRaw === undefined) badManifest('Missing config/agent-hierarchy.json in AGI snapshot')
  if (intentRaw === undefined) badManifest('Missing config/intent-routing.json in AGI snapshot')

  const teamManifest = parseJsonObject(teamManifestRaw, 'config/team-manifest.json')
  const hierarchyObject = parseJsonObject(hierarchyRaw, 'config/agent-hierarchy.json')
  const intentObject = parseJsonObject(intentRaw, 'config/intent-routing.json')

  const inventoryRaw = teamManifest.inventory
  if (!isRecord(inventoryRaw)) badManifest('team-manifest inventory must be an object')
  const declaredAgentCount = inventoryRaw.agentCount
  const declaredSkillCount = inventoryRaw.physicalSkillCount
  if (typeof declaredAgentCount !== 'number' || typeof declaredSkillCount !== 'number') {
    badManifest('team-manifest inventory must declare agentCount and physicalSkillCount')
  }

  const roles = requireArray(teamManifest, 'agents', 'team-manifest')
    .map((raw) => parseRoleSource(raw, input.agentFiles))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const kits = requireArray(teamManifest, 'kits', 'team-manifest')
    .map((raw) => parseKitSource(raw, input.kitFiles))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const hierarchy = parseHierarchy(hierarchyObject)
  const intent = parseIntents(intentObject)

  const specialists: Record<string, SpecialistGroup> = {}
  let specialistTotal = 0
  for (const managerId of Object.keys(hierarchy.managers).sort()) {
    const manager = hierarchy.managers[managerId]
    if (manager === undefined) continue
    const routingContent = configMap.get(manager.routing_file)
    if (routingContent === undefined) {
      badManifest(`Missing specialist routing file for manager ${managerId}: ${manager.routing_file}`, {
        manager: managerId,
        routingFile: manager.routing_file,
      })
    }
    const routingObject = parseJsonObject(routingContent, manager.routing_file)
    const group = parseSpecialistGroup(managerId, manager.routing_file, routingObject)
    specialists[managerId] = group
    specialistTotal += group.specialists.length
  }

  const skillFiles = input.skillFiles
    .slice()
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const seenSkillIds = new Set<string>()
  for (const skill of skillFiles) {
    if (seenSkillIds.has(skill.id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate skill id in AGI snapshot: ${skill.id}`, { skill: skill.id })
    }
    seenSkillIds.add(skill.id)
  }

  const taxonomyRawObject = configMap.get('config/skill-taxonomy.json')
  const taxonomy = parseTaxonomy(
    taxonomyRawObject !== undefined ? parseJsonObject(taxonomyRawObject, 'config/skill-taxonomy.json') : undefined,
  )
  const provenanceRawObject = configMap.get('config/skill-provenance.json')
  const provenance = parseProvenance(
    provenanceRawObject !== undefined ? parseJsonObject(provenanceRawObject, 'config/skill-provenance.json') : undefined,
  )

  const skills: SkillIndexEntry[] = skillFiles.map((skill) => {
    const bytes = toBuffer(skill.content)
    const summary = summarizeSkill(bytes.toString('utf8'), skill.id)
    const skillProvenance = provenance.get(skill.id)
    const categoryOverride = taxonomy.overrides[skill.id]
    const riskLabels = taxonomy.risk_overrides[skill.id]
    return {
      id: skill.id,
      name: summary.name,
      description: summary.description,
      path: skill.path,
      sha256: hashFileContent(skill.path, bytes),
      bytes: bytes.length,
      origin: 'canonical' as Origin,
      ...(skillProvenance !== undefined ? { provenance: skillProvenance } : {}),
      ...(riskLabels !== undefined && riskLabels.length > 0 ? { risk_labels: riskLabels } : {}),
      ...(categoryOverride !== undefined ? { category_override: categoryOverride } : {}),
    }
  })

  const policy = parsePolicyOverride(input.policy ?? loadDefaultPolicy())
  const policyHash = hashCanonicalJson(policy)
  const configHashes: FileHash[] = configFiles.map((file) => ({
    path: file.path,
    sha256: hashFileContent(file.path, file.bytes),
    bytes: file.bytes.length,
  }))
  const skillsHash = hashTree(
    skillFiles.map((skill) => ({ path: skill.path, content: toBuffer(skill.content) })),
  )

  if (declaredAgentCount !== roles.length) {
    badManifest(`team-manifest declares ${declaredAgentCount} agents but snapshot has ${roles.length}`, {
      declared: declaredAgentCount,
      actual: roles.length,
    })
  }
  if (declaredSkillCount !== skills.length) {
    badManifest(`team-manifest declares ${declaredSkillCount} physical skills but snapshot has ${skills.length}`, {
      declared: declaredSkillCount,
      actual: skills.length,
    })
  }

  const managerCount = Object.keys(hierarchy.managers).length
  const draft = {
    _generated: {
      header: GENERATED_HEADER,
      generator: 'ast-conductor/sync-agi' as const,
      schemaVersion: 1 as const,
    },
    schemaVersion: 1 as const,
    contract: 'runtime-manifest' as const,
    source: { repo, commit: input.commit },
    contract_hash: '0'.repeat(64),
    inventory: {
      roles: roles.length,
      skills: skills.length,
      managers: managerCount,
      specialists: specialistTotal,
      kits: kits.length,
    },
    roster: {
      count: roles.length,
      coordinator: hierarchy.coordinator,
      ids: roles.map((role) => role.id),
    },
    roles,
    hierarchy,
    intent,
    specialists,
    skills,
    kits,
    taxonomy,
    policy,
    sources: {
      config_files: configHashes,
      skills_hash: skillsHash,
      policy_hash: policyHash,
    },
  }
  const contractHash = computeManifestContractHash(draft as unknown as Record<string, unknown>)
  const manifest = { ...draft, contract_hash: contractHash }
  return validateRuntimeManifest(manifest)
}

// ---------------------------------------------------------------------------
// Git snapshot reader (read-only, never touches the AGI working tree)
// ---------------------------------------------------------------------------

export interface AgiSnapshot {
  commit: string
  configFiles: ManifestFileInput[]
  skillFiles: ManifestSkillInput[]
  agentFiles: ManifestScopedFileInput[]
  kitFiles: ManifestScopedFileInput[]
}

interface GitTreeEntry {
  mode: string
  type: string
  oid: string
  path: string
}

function runGit(agiRoot: string, args: string[], input?: string): Buffer {
  const result = spawnSync('git', ['-C', agiRoot, ...args], {
    input,
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error !== undefined) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `git ${args[0] ?? ''} failed: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const stderr = result.stderr.toString('utf8').trim()
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `git ${args[0] ?? ''} failed: ${stderr || 'unknown error'}`, {
      args,
    })
  }
  return result.stdout
}

export function resolveAgiCommit(agiRoot: string, ref = 'HEAD'): string {
  const output = runGit(agiRoot, ['rev-parse', '--verify', `${ref}^{commit}`]).toString('utf8').trim()
  if (!/^[0-9a-f]{40}$/.test(output)) {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Could not resolve AGI ref to a commit: ${ref}`, { ref })
  }
  return output
}

function listGitTree(agiRoot: string, commit: string): GitTreeEntry[] {
  const output = runGit(agiRoot, ['ls-tree', '-r', '-z', commit, '--', 'config', 'skills', 'agents', 'starter-kits'])
  const entries: GitTreeEntry[] = []
  for (const rawEntry of output.toString('utf8').split('\0')) {
    if (rawEntry.length === 0) continue
    const tab = rawEntry.indexOf('\t')
    if (tab < 0) continue
    const [mode = '', type = '', oid = ''] = rawEntry.slice(0, tab).split(' ')
    entries.push({ mode, type, oid, path: rawEntry.slice(tab + 1) })
  }
  return entries
}

function readGitBlobs(agiRoot: string, oids: ReadonlyArray<string>): Map<string, Buffer> {
  const unique = [...new Set(oids)]
  const result = new Map<string, Buffer>()
  if (unique.length === 0) return result
  const output = runGit(agiRoot, ['cat-file', '--batch'], `${unique.join('\n')}\n`)
  let offset = 0
  for (const oid of unique) {
    const newline = output.indexOf(0x0a, offset)
    if (newline < 0) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Unexpected git cat-file output for ${oid}`)
    }
    const header = output.subarray(offset, newline).toString('utf8')
    if (header.endsWith(' missing')) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Missing git object: ${oid}`)
    }
    const parts = header.split(' ')
    const size = Number.parseInt(parts[2] ?? '', 10)
    if (!Number.isFinite(size)) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Malformed git cat-file header: ${header}`)
    }
    const start = newline + 1
    result.set(oid, Buffer.from(output.subarray(start, start + size)))
    offset = start + size + 1
  }
  return result
}

/** Read AGI config, skills, role and kit files at a pinned ref via git plumbing (read-only). */
export function readAgiSnapshotFromGit(agiRoot: string, ref = 'HEAD'): AgiSnapshot {
  const commit = resolveAgiCommit(agiRoot, ref)
  const tree = listGitTree(agiRoot, commit)
  const configEntries: Array<{ path: string; oid: string }> = []
  const skillEntries: Array<{ id: string; path: string; oid: string }> = []
  const agentEntries: Array<{ owner: string; path: string; oid: string }> = []
  const kitEntries: Array<{ owner: string; path: string; oid: string }> = []

  for (const entry of tree) {
    if (entry.type !== 'blob' || entry.mode === '120000') continue
    if (/^config\/[^/]+\.json$/.test(entry.path)) {
      configEntries.push({ path: entry.path, oid: entry.oid })
      continue
    }
    const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(entry.path)
    if (skillMatch?.[1] !== undefined) {
      skillEntries.push({ id: skillMatch[1], path: entry.path, oid: entry.oid })
      continue
    }
    const agentMatch = /^agents\/([^/]+)\/[^/]+$/.exec(entry.path)
    if (agentMatch?.[1] !== undefined) {
      agentEntries.push({ owner: agentMatch[1], path: entry.path, oid: entry.oid })
      continue
    }
    const kitMatch = /^starter-kits\/([^/]+)\/[^/]+$/.exec(entry.path)
    if (kitMatch?.[1] !== undefined) {
      kitEntries.push({ owner: kitMatch[1], path: entry.path, oid: entry.oid })
    }
  }

  const allOids = [
    ...configEntries.map((entry) => entry.oid),
    ...skillEntries.map((entry) => entry.oid),
    ...agentEntries.map((entry) => entry.oid),
    ...kitEntries.map((entry) => entry.oid),
  ]
  const blobs = readGitBlobs(agiRoot, allOids)

  const blob = (oid: string): Buffer => {
    const content = blobs.get(oid)
    if (content === undefined) {
      throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `Missing blob ${oid} in AGI snapshot`)
    }
    return content
  }

  return {
    commit,
    configFiles: configEntries.map((entry) => ({ path: entry.path, content: blob(entry.oid) })),
    skillFiles: skillEntries.map((entry) => ({ id: entry.id, path: entry.path, content: blob(entry.oid) })),
    agentFiles: agentEntries.map((entry) => ({ owner: entry.owner, path: entry.path, content: blob(entry.oid) })),
    kitFiles: kitEntries.map((entry) => ({ owner: entry.owner, path: entry.path, content: blob(entry.oid) })),
  }
}

export function compileRuntimeManifest(options: CompileRuntimeManifestOptions): RuntimeManifest {
  const ref = options.ref ?? 'HEAD'
  const snapshot = readAgiSnapshotFromGit(options.agiRoot, ref)
  return buildRuntimeManifest({
    ...(options.repo !== undefined ? { repo: options.repo } : {}),
    commit: snapshot.commit,
    configFiles: snapshot.configFiles,
    skillFiles: snapshot.skillFiles,
    agentFiles: snapshot.agentFiles,
    kitFiles: snapshot.kitFiles,
  })
}

/** Stable pretty JSON text for the generated manifest (two spaces + trailing newline). */
export function serializeRuntimeManifest(manifest: RuntimeManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

export interface ManifestCheckResult {
  fresh: boolean
  expectedText: string
  expectedHash: string
  existingText?: string
  existingHash?: string
  reason?: string
}


function canonicalWithoutSourceCommit(manifest: RuntimeManifest): string {
  const clone = JSON.parse(JSON.stringify(manifest)) as RuntimeManifest
  delete (clone.source as { commit?: string }).commit
  return JSON.stringify(clone)
}

function sameManifestContentExceptSourceCommit(a: RuntimeManifest, b: RuntimeManifest): boolean {
  return canonicalWithoutSourceCommit(a) === canonicalWithoutSourceCommit(b)
}

/** Compare a generated manifest file with a fresh compile from `ref`. */
export function checkManifestFile(agiRoot: string, ref: string, manifestPath: string): ManifestCheckResult {
  const expected = compileRuntimeManifest({ agiRoot, ref })
  const expectedText = serializeRuntimeManifest(expected)
  let existingText: string
  try {
    existingText = readFileSync(manifestPath, 'utf8')
  } catch {
    return {
      fresh: false,
      expectedText,
      expectedHash: expected.contract_hash,
      reason: 'generated manifest file is missing',
    }
  }
  let existingHash: string | undefined
  let existingManifest: RuntimeManifest | undefined
  if (existingText === expectedText) {
    return {
      fresh: true,
      expectedText,
      expectedHash: expected.contract_hash,
      existingText,
      existingHash: expected.contract_hash,
    }
  }
  try {
    const parsed: unknown = JSON.parse(existingText)
    const manifest = validateRuntimeManifest(parsed, { verifyHash: false })
    existingHash = manifest.contract_hash
    existingManifest = manifest
  } catch {
    existingHash = undefined
  }
  // A branch/merge commit changes `source.commit` without changing canonical
  // content. Compare everything else (contract_hash already covers roles,
  // hierarchy, skills, kits, policy, taxonomy and config file hashes).
  if (
    existingManifest !== undefined &&
    existingHash === expected.contract_hash &&
    sameManifestContentExceptSourceCommit(existingManifest, expected)
  ) {
    return {
      fresh: true,
      expectedText,
      expectedHash: expected.contract_hash,
      existingText,
      existingHash: expected.contract_hash,
    }
  }
  const reason =
    existingHash === undefined
      ? 'generated manifest is unreadable or invalid'
      : existingHash === expected.contract_hash
        ? 'generated manifest content differs from compiler output'
        : 'generated manifest contract_hash differs from current AGI snapshot'
  return {
    fresh: false,
    expectedText,
    expectedHash: expected.contract_hash,
    existingText,
    ...(existingHash !== undefined ? { existingHash } : {}),
    reason,
  }
}
