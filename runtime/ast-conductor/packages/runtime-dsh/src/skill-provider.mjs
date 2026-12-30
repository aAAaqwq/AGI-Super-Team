/**
 * AST role-filtered skill provider core (shared by @ast/runtime-dsh's TS API
 * and the dsh-loadable Cordis plugin).
 *
 * Lives in plain ESM JS on purpose: dsh imports preset plugin rows directly
 * without a TypeScript build step, while `skill-provider.ts` re-exports this
 * module with full types. Keep Node-builtin-only imports here.
 *
 * Security invariants:
 * - Only manifest-allowlisted skills for one role are advertised; unknown ids
 *   and cross-role ids fail loud (never silently dropped).
 * - The catalog (`list`) carries metadata only; SKILL.md bodies are read on
 *   demand in `get()` and verified against the manifest sha256 (path + NUL +
 *   bytes, matching @ast/contracts `hashFileContent`).
 * - Host skill roots (`~/.agents/skills`, `~/.dsh/skills`, `.agents/skills`,
 *   `.dsh/skills`) are never scanned. The generated role presets also pin
 *   `includeDefaultRoots: false` on dsh-skill-filesystem.
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_PROVIDER_NAME = 'ast-role-skills'
export const SKILL_PROVIDER_RANK = 300
export const SKILL_PROVIDER_SOURCE = 'custom'
export const DEFAULT_SKILL_LAYER = 'full'

export const SKILL_LAYERS = Object.freeze({
  core: Object.freeze(['required']),
  standard: Object.freeze(['required', 'optional']),
  full: Object.freeze(['required', 'optional', 'harness_specific']),
})

export const IN_TREE_TIERS = Object.freeze(['required', 'optional', 'harness_specific'])

/** The provider never reads host skill roots; presets pin the filesystem provider to match. */
export const SKILL_PROVIDER_ISOLATION = Object.freeze({
  includeDefaultRoots: false,
  readsHostSkillRoots: false,
})

export const SKILL_INVOCATION = Object.freeze({
  modelInvocable: true,
  userInvocable: false,
})

export const SKILL_ERROR_CODES = Object.freeze({
  UNKNOWN_ROLE: 'AST_UNKNOWN_ROLE',
  SKILL_NOT_ALLOWED: 'AST_SKILL_NOT_ALLOWED',
  SKILL_MISSING: 'AST_SKILL_MISSING',
  HASH_MISMATCH: 'AST_HASH_MISMATCH',
  SCHEMA_INVALID: 'AST_SCHEMA_INVALID',
  MANIFEST_INVALID: 'AST_MANIFEST_INVALID',
  ABSOLUTE_PATH_FORBIDDEN: 'AST_ABSOLUTE_PATH_FORBIDDEN',
  NAMESPACE_COLLISION: 'AST_NAMESPACE_COLLISION',
})

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const DSH_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_RELATIVE_PATH_RE =
  /^(?!\/)(?!~)(?![A-Za-z]:)(?!.*\\)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/
const NAMESPACED_SKILL_ID_RE = /^(project|local|user):([a-z0-9]+(?:[-_][a-z0-9]+)*)$/
const LOCAL_SKILL_DIR = '.ast/skills'
const REGISTRY_PATH = '.ast/skills.json'

export function localSkillsConfigPath(root) {
  return join(root, REGISTRY_PATH)
}

function physicalRoot(root) {
  try {
    return realpathSync(root)
  } catch {
    return resolve(root)
  }
}

// A registry or body must not redirect through a link, even to another file under the same root.
function isPhysicalFile(root, path) {
  try {
    const parts = path.split('/')
    let dir = root
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part)
      if (!lstatSync(dir).isDirectory()) return false
    }
    const stat = lstatSync(join(root, path))
    return stat.isFile() && stat.nlink === 1
  } catch {
    return false
  }
}

function resolveUserRoot(explicit, env = process.env) {
  const home = explicit ?? env.AST_USER_ROOT
  return typeof home === 'string' && isAbsolute(home) ? home : homedir()
}

/** Manual additions are shared; automatic ones stay within their originating role. */
export function parseLocalSkillRegistry(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.enabled) || !raw.enabled.every((id) => typeof id === 'string' && id.trim())) {
    throw new Error('Invalid .ast/skills.json')
  }
  const learnedBy = raw.learnedBy === undefined ? {} : raw.learnedBy
  if (!isPlainObject(learnedBy) || !Object.values(learnedBy).every((role) => typeof role === 'string' && role.trim())) {
    throw new Error('Invalid .ast/skills.json learnedBy')
  }
  const enabled = [...new Set(raw.enabled.map((id) => id.startsWith('local:') ? id : `local:${id.trim()}`))]
  const visible = (id, role) => role === undefined || learnedBy[id] === undefined || learnedBy[id] === role
  return { enabled, visible, learnedBy }
}

export function localSkillCatalog(projectRoot) {
  if (!isPhysicalFile(projectRoot, REGISTRY_PATH)) return parseLocalSkillRegistry({ enabled: [] })
  try {
    return parseLocalSkillRegistry(JSON.parse(readFileSync(localSkillsConfigPath(projectRoot), 'utf8')))
  } catch {
    // Unreadable or malformed ownership must never widen access.
    return parseLocalSkillRegistry({ enabled: [] })
  }
}

export function enabledLocalSkillIds(projectRoot, role) {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0) return []
  const catalog = localSkillCatalog(projectRoot)
  return catalog.enabled.filter((id) => catalog.visible(id, role))
}

function localSkillPath(name) {
  return `${LOCAL_SKILL_DIR}/${name}/SKILL.md`
}

function registeredSkillFiles(root, role, scope) {
  if (typeof root !== 'string' || root.length === 0) return []
  const catalog = localSkillCatalog(root)
  const files = []
  for (const id of [...catalog.enabled].sort()) {
    const match = NAMESPACED_SKILL_ID_RE.exec(id)
    if (!match || match[1] !== 'local' || !catalog.visible(id, role)) continue
    const path = localSkillPath(match[2])
    if (!isPhysicalFile(root, path)) continue
    // Ownership is always keyed by the on-disk local: id, not the public user: alias.
    files.push({ id: `${scope}:${match[2]}`, file: join(root, path), visible: (owner) => catalog.visible(id, owner) })
  }
  return files
}

export function listLocalSkillIds(root, role) {
  return registeredSkillFiles(root, role, 'local').map(({ id }) => id)
}

export function listScopedSkillFiles(projectRoot, role, home) {
  const userRoot = resolveUserRoot(home)
  const personal = registeredSkillFiles(userRoot, role, 'user')
  if (physicalRoot(projectRoot) === physicalRoot(userRoot)) return personal
  return [...registeredSkillFiles(projectRoot, role, 'local'), ...personal]
}

export function listScopedSkillIds(projectRoot, role, home = homedir()) {
  return listScopedSkillFiles(projectRoot, role, home).map(({ id }) => id)
}

/** Fail-loud error carrying a stable AST error code (same shape as @ast/contracts AstError). */
export class SkillProviderError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'AstError'
    this.code = code
    this.details = details
  }

  toJSON() {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details }
  }
}

/** @param {unknown} value */
export function isSkillProviderError(value) {
  return value instanceof SkillProviderError
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {AbortSignal | undefined} signal */
function throwIfAborted(signal) {
  if (signal === undefined || !signal.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error('Skill lookup aborted')
  error.name = 'AbortError'
  throw error
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string[]} */
function stringArray(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, `${label} must be an array of non-empty strings`, {
      field: label,
    })
  }
  return [...new Set(value)]
}

/**
 * Normalize the preset role config shape (camelCase from generated presets, or
 * snake_case from the manifest) into concrete tier arrays.
 * @param {Record<string, unknown> | undefined} skills
 */
export function normalizeRoleSkills(skills) {
  if (skills === undefined || skills === null) return undefined
  if (!isPlainObject(skills)) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'role skills config must be an object')
  }
  const pick = (...keys) => {
    for (const key of keys) {
      if (skills[key] !== undefined) return skills[key]
    }
    return undefined
  }
  return {
    required: stringArray(pick('required'), 'skills.required'),
    optional: stringArray(pick('optional'), 'skills.optional'),
    harness_specific: stringArray(pick('harnessSpecific', 'harness_specific'), 'skills.harness_specific'),
    recommended_external: stringArray(
      pick('recommendedExternal', 'recommended_external'),
      'skills.recommended_external',
    ),
  }
}

/** Validate and normalize a manifest's minimal skill/role shape. */
export function assertManifestShape(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.skills)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.MANIFEST_INVALID,
      'runtime-manifest must be an object with a skills array',
    )
  }
  const ids = new Set()
  for (const entry of manifest.skills) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new SkillProviderError(SKILL_ERROR_CODES.MANIFEST_INVALID, 'manifest skill entry is missing a string id')
    }
    if (entry.id.startsWith('user:')) {
      throw new SkillProviderError(SKILL_ERROR_CODES.MANIFEST_INVALID, 'Only the personal skill registry can define user: IDs')
    }
    if (typeof entry.path !== 'string' || !isSafeRelativePath(entry.path)) {
      throw new SkillProviderError(
        SKILL_ERROR_CODES.MANIFEST_INVALID,
        `manifest skill ${entry.id} has an unsafe path: ${String(entry.path)}`,
        { skill: entry.id, path: entry.path },
      )
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      throw new SkillProviderError(
        SKILL_ERROR_CODES.MANIFEST_INVALID,
        `manifest skill ${entry.id} has an invalid sha256`,
        { skill: entry.id },
      )
    }
    if (typeof entry.description !== 'string' || entry.description.length === 0) {
      throw new SkillProviderError(
        SKILL_ERROR_CODES.MANIFEST_INVALID,
        `manifest skill ${entry.id} is missing a description`,
        { skill: entry.id },
      )
    }
    if (ids.has(entry.id)) {
      throw new SkillProviderError(SKILL_ERROR_CODES.MANIFEST_INVALID, `duplicate manifest skill id: ${entry.id}`, {
        skill: entry.id,
      })
    }
    ids.add(entry.id)
  }
  if (manifest.roles !== undefined) {
    if (!Array.isArray(manifest.roles)) {
      throw new SkillProviderError(SKILL_ERROR_CODES.MANIFEST_INVALID, 'manifest roles must be an array')
    }
    for (const role of manifest.roles) {
      if (!isPlainObject(role) || typeof role.id !== 'string' || !isPlainObject(role.skills)) {
        throw new SkillProviderError(SKILL_ERROR_CODES.MANIFEST_INVALID, 'manifest role entry is malformed')
      }
    }
  }
  return manifest
}

/** @param {string} moduleUrl */
function runtimeRootFrom(moduleUrl) {
  // <runtime>/packages/runtime-dsh/src/skill-provider.mjs -> <runtime>
  return resolve(dirname(fileURLToPath(moduleUrl)), '..', '..', '..')
}

/** @param {string} [moduleUrl] */
export function defaultManifestPath(moduleUrl = import.meta.url) {
  return join(runtimeRootFrom(moduleUrl), 'packages', 'contracts', 'generated', 'runtime-manifest.json')
}

/** @param {string} [moduleUrl] */
export function defaultAgiRoot(moduleUrl = import.meta.url) {
  // <AGI>/runtime/ast-conductor -> <AGI>
  return resolve(runtimeRootFrom(moduleUrl), '..', '..')
}

/**
 * Resolve the AGI checkout root that manifest skill paths are relative to.
 * Explicit option > AST_AGI_ROOT > inferred from manifestPath layout > default.
 * @param {{ agiRoot?: string, manifestPath?: string, env?: Record<string, string | undefined>, moduleUrl?: string }} [options]
 */
export function resolveAgiRoot(options = {}) {
  if (typeof options.agiRoot === 'string' && options.agiRoot.length > 0) return resolve(options.agiRoot)
  const env = options.env ?? process.env
  if (typeof env.AST_AGI_ROOT === 'string' && env.AST_AGI_ROOT.length > 0) return resolve(env.AST_AGI_ROOT)
  if (typeof options.manifestPath === 'string' && options.manifestPath.length > 0) {
    // <AGI>/runtime/ast-conductor/packages/contracts/generated/runtime-manifest.json
    return resolve(dirname(resolve(options.manifestPath)), '..', '..', '..', '..', '..')
  }
  return defaultAgiRoot(options.moduleUrl)
}

/** @param {string} manifestPath */
export function loadRuntimeManifest(manifestPath = defaultManifestPath()) {
  const resolved = resolve(manifestPath)
  if (!existsSync(resolved)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.MANIFEST_INVALID,
      `runtime-manifest not found at ${resolved}`,
      { path: resolved },
    )
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'))
  } catch (error) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.MANIFEST_INVALID,
      `runtime-manifest is not valid JSON at ${resolved}: ${errorMessage(error)}`,
      { path: resolved },
    )
  }
  return assertManifestShape(parsed)
}

/** @param {unknown} path */
export function isSafeRelativePath(path) {
  return typeof path === 'string' && path.length > 0 && !/[\\\u0000-\u001f]/.test(path) && SAFE_RELATIVE_PATH_RE.test(path)
}

/**
 * Deterministic skill file hash: sha256(path_utf8 + 0x00 + content_bytes).
 * Matches @ast/contracts `hashFileContent`, so manifest sha256 values verify.
 * @param {string} relativePath
 * @param {string | Uint8Array} content
 */
export function hashSkillContent(relativePath, content) {
  if (!isSafeRelativePath(relativePath)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.ABSOLUTE_PATH_FORBIDDEN,
      `Skill path must be a safe relative POSIX path: ${String(relativePath)}`,
      { path: relativePath },
    )
  }
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  return createHash('sha256')
    .update(Buffer.from(relativePath, 'utf8'))
    .update(Buffer.from([0x00]))
    .update(bytes)
    .digest('hex')
}

/**
 * Map a manifest skill id to a dsh-valid kebab-case skill name.
 * Namespaced IDs such as `user:team_notes` become `user-team-notes`;
 * collisions are rejected by the allowlist builder.
 * @param {string} skillId
 */
export function toDshSkillName(skillId) {
  if (typeof skillId !== 'string' || skillId.length === 0) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'skill id must be a non-empty string')
  }
  const name = skillId.replace(/:/g, '-').replace(/_/g, '-')
  if (!DSH_SKILL_NAME_RE.test(name)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SCHEMA_INVALID,
      `skill id ${JSON.stringify(skillId)} cannot be mapped to a dsh kebab-case skill name`,
      { skill: skillId },
    )
  }
  return name
}

/** Strip a leading YAML frontmatter block; returns the trimmed markdown body. */
export function stripSkillFrontmatter(markdown) {
  const text = markdown.replace(/\r\n?/g, '\n')
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4)
    if (end !== -1) {
      const after = text.slice(end + 4)
      return after.startsWith('\n') ? after.slice(1).trim() : after.trim()
    }
  }
  return text.trim()
}

const FRONTMATTER_LINE_RE = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/

function unquoteScalar(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

/** Minimal frontmatter parser for local `.ast/skills` discovery (only flat key: value). */
export function parseSkillFrontmatter(markdown) {
  const text = markdown.replace(/\r\n?/g, '\n')
  const result = {}
  if (!text.startsWith('---\n')) return result
  const end = text.indexOf('\n---', 4)
  if (end === -1) return result
  for (const line of text.slice(4, end).split('\n')) {
    const match = FRONTMATTER_LINE_RE.exec(line)
    if (match === null) continue
    const key = match[1]
    const raw = match[2]
    if (key === undefined || raw === undefined) continue
    result[key] = unquoteScalar(raw)
  }
  return result
}

function firstParagraph(markdown) {
  const body = stripSkillFrontmatter(markdown)
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith('```') || line.startsWith('|')) continue
    return line
  }
  return undefined
}

function manifestRole(manifest, roleId) {
  if (!Array.isArray(manifest.roles)) return undefined
  return manifest.roles.find((role) => role.id === roleId)
}

function manifestRoleDeclaredSkillIds(role) {
  if (!isPlainObject(role) || !isPlainObject(role.skills)) return new Set()
  return new Set([
    ...stringArray(role.skills.required, 'role.skills.required'),
    ...stringArray(role.skills.optional, 'role.skills.optional'),
    ...stringArray(role.skills.harness_specific, 'role.skills.harness_specific'),
  ])
}

function assertRoleSkillConfigMatchesManifest(manifestRoleEntry, config, roleId, manifestSkillIds) {
  if (manifestRoleEntry === undefined) return
  const declared = manifestRoleDeclaredSkillIds(manifestRoleEntry)
  for (const tier of IN_TREE_TIERS) {
    for (const skillId of config[tier]) {
      if (!manifestSkillIds.has(skillId)) {
        // Namespaced ids absent from the manifest are project-local `.ast/skills`
        // supplements resolved below; any other unknown id is a missing skill.
        if (NAMESPACED_SKILL_ID_RE.test(skillId)) continue
        throw new SkillProviderError(
          SKILL_ERROR_CODES.SKILL_MISSING,
          `Role ${roleId} references missing skill (${tier}): ${skillId}`,
          { role: roleId, skill: skillId, tier },
        )
      }
      if (declared.has(skillId)) continue
      throw new SkillProviderError(
        SKILL_ERROR_CODES.SKILL_NOT_ALLOWED,
        `Role ${roleId} config references skill ${skillId}, which the manifest does not declare for that role`,
        { role: roleId, skill: skillId, tier },
      )
    }
  }
}

function discoverLocalSkill(skillId, projectRoot, registeredFile) {
  const match = NAMESPACED_SKILL_ID_RE.exec(skillId)
  if (match === null) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SKILL_MISSING, `Skill ${skillId} is not in the manifest`, {
      skill: skillId,
    })
  }
  const namespace = match[1]
  const bare = match[2]
  const relativePath = localSkillPath(bare)
  // Only legacy project: bindings can refer to a file outside the registries.
  if (namespace !== 'project' && registeredFile === undefined) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SKILL_NOT_ALLOWED, `Skill ${skillId} is not enabled for this role`)
  }
  const absolutePath = registeredFile ?? join(projectRoot, relativePath)
  let bytes
  try {
    bytes = readFileSync(absolutePath)
  } catch {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SKILL_MISSING,
      `Skill ${skillId} is not present at ${relativePath} under its root`,
      { skill: skillId, path: relativePath },
    )
  }
  const markdown = bytes.toString('utf8')
  const frontmatter = parseSkillFrontmatter(markdown)
  const name = typeof frontmatter.name === 'string' && frontmatter.name.length > 0 ? frontmatter.name : bare
  const description =
    typeof frontmatter.description === 'string' && frontmatter.description.length > 0
      ? frontmatter.description
      : (firstParagraph(markdown) ?? `Skill ${skillId}`)
  return {
    id: skillId,
    name,
    description,
    path: relativePath,
    sha256: hashSkillContent(relativePath, bytes),
    bytes: bytes.length,
    origin: namespace,
  }
}

function toAllowedSkill(entry, tier, projectRoot) {
  const projectLocal = entry.path.startsWith('.ast/') || entry.origin === 'project' || entry.origin === 'local'
  const base = entry.id.startsWith('user:') ? 'user' : projectLocal ? 'project' : 'agi'
  if (base === 'project' && (typeof projectRoot !== 'string' || projectRoot.length === 0)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SCHEMA_INVALID,
      `Skill ${entry.id} is project-local but no projectRoot was provided`,
      { skill: entry.id, path: entry.path },
    )
  }
  return {
    skill_id: entry.id,
    name: toDshSkillName(entry.id),
    title: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
    description: entry.description,
    path: entry.path,
    sha256: entry.sha256,
    bytes: typeof entry.bytes === 'number' ? entry.bytes : 0,
    origin: typeof entry.origin === 'string' ? entry.origin : 'canonical',
    tier,
    base,
  }
}

/**
 * Build the single-role allowlist from the manifest plus the role's declared
 * skill config. Mirrors SkillBinder's semantics:
 * - all in-tree tiers (`required`/`optional`/`harness_specific`) must resolve;
 * - layer selects `core` = required, `standard` = required+optional,
 *   `full` (default, used by the dsh role provider) = all three;
 * - `recommended_external` is never exposed (it lives outside the manifest);
 * - any unknown id, or a config that widens the manifest role, fails loud.
 *
 * @param {{
 *   manifest: Record<string, any>,
 *   role: string,
 *   skills?: Record<string, unknown>,
 *   layer?: string,
 *   projectRoot?: string,
 *   userRoot?: string,
 *   agiRoot?: string,
 * }} input
 */
export function buildAllowedSkills(input) {
  if (!isPlainObject(input)) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'buildAllowedSkills requires an input object')
  }
  const manifest = input.manifest ?? loadRuntimeManifest()
  assertManifestShape(manifest)
  const roleId = input.role
  if (typeof roleId !== 'string' || roleId.length === 0) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'role must be a non-empty string')
  }
  const layer = input.layer ?? DEFAULT_SKILL_LAYER
  const selectedTiers = SKILL_LAYERS[layer]
  if (selectedTiers === undefined) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, `Invalid skill layer: ${String(layer)}`, {
      layer,
    })
  }
  const projectRoot = input.projectRoot ?? process.env.AST_PROJECT_ROOT ?? process.cwd()

  const byId = new Map(manifest.skills.map((entry) => [entry.id, entry]))
  const roleEntry = manifestRole(manifest, roleId)
  let config = normalizeRoleSkills(input.skills)
  if (config === undefined) {
    if (roleEntry === undefined) {
      throw new SkillProviderError(SKILL_ERROR_CODES.UNKNOWN_ROLE, `Unknown role for skill allowlist: ${roleId}`, {
        role: roleId,
      })
    }
    config = normalizeRoleSkills(roleEntry.skills)
  }
  const registeredFiles = new Map(
    listScopedSkillFiles(projectRoot, roleId, input.userRoot).map(({ id, file }) => [id, file]),
  )
  const localSkillIds = [...registeredFiles.keys()].filter(
    (id) => !config.required.includes(id) && !config.optional.includes(id) && !config.harness_specific.includes(id),
  )
  if (localSkillIds.length > 0) {
    config = { ...config, optional: [...config.optional, ...localSkillIds] }
  }
  assertRoleSkillConfigMatchesManifest(roleEntry, config, roleId, new Set(byId.keys()))

  // Validate every in-tree tier even when the selected layer does not expose it,
  // matching SkillBinder: a broken manifest/config cannot hide behind a layer.
  const resolved = new Map()
  const resolvedByTier = { required: [], optional: [], harness_specific: [] }
  for (const tier of IN_TREE_TIERS) {
    for (const skillId of config[tier]) {
      let entry = byId.get(skillId)
      if (entry === undefined) {
        if (NAMESPACED_SKILL_ID_RE.test(skillId)) {
          entry = discoverLocalSkill(skillId, projectRoot, registeredFiles.get(skillId))
          byId.set(skillId, entry)
        } else {
          throw new SkillProviderError(
            SKILL_ERROR_CODES.SKILL_MISSING,
            `Role ${roleId} references missing skill (${tier}): ${skillId}`,
            { role: roleId, skill: skillId, tier },
          )
        }
      }
      resolvedByTier[tier].push({ entry, tier })
      if (!resolved.has(skillId)) resolved.set(skillId, { entry, tier })
    }
  }

  const selected = []
  const seen = new Set()
  for (const tier of selectedTiers) {
    for (const { entry, tier: resolvedTier } of resolvedByTier[tier]) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      selected.push(toAllowedSkill(entry, resolvedTier, projectRoot))
    }
  }

  const nameToId = new Map()
  for (const skill of selected) {
    const existing = nameToId.get(skill.name)
    if (existing !== undefined && existing !== skill.skill_id) {
      throw new SkillProviderError(
        SKILL_ERROR_CODES.NAMESPACE_COLLISION,
        `Skills ${existing} and ${skill.skill_id} both map to dsh skill name ${skill.name}`,
        { name: skill.name, skills: [existing, skill.skill_id] },
      )
    }
    nameToId.set(skill.name, skill.skill_id)
  }

  return selected
}

/**
 * Read and verify one skill body on demand.
 * @param {{
 *   skill: Record<string, any>,
 *   agiRoot: string,
 *   projectRoot?: string,
 *   userRoot?: string,
 *   signal?: AbortSignal,
 *   readFileImpl?: (path: string) => Promise<string | Uint8Array>,
 * }} input
 */
export async function readSkillBody(input) {
  if (!isPlainObject(input) || !isPlainObject(input.skill)) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'readSkillBody requires a skill entry')
  }
  const skill = input.skill
  throwIfAborted(input.signal)
  if (typeof skill.skill_id !== 'string' || typeof skill.path !== 'string') {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'skill entry is missing skill_id/path')
  }
  if (!isSafeRelativePath(skill.path)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.ABSOLUTE_PATH_FORBIDDEN,
      `Skill ${skill.skill_id} has an unsafe path: ${skill.path}`,
      { skill: skill.skill_id, path: skill.path },
    )
  }
  const base = skill.base === 'user' ? resolveUserRoot(input.userRoot)
    : skill.base === 'project' ? input.projectRoot : input.agiRoot
  if (typeof base !== 'string' || base.length === 0) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SCHEMA_INVALID,
      `No base root available to read skill ${skill.skill_id}`,
      { skill: skill.skill_id, base: skill.base ?? null },
    )
  }
  const root = resolve(base)
  const absolutePath = resolve(root, skill.path)
  const rel = relative(root, absolutePath)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.ABSOLUTE_PATH_FORBIDDEN,
      `Skill ${skill.skill_id} path escapes its root: ${skill.path}`,
      { skill: skill.skill_id, path: skill.path },
    )
  }

  if (skill.base === 'user') {
    const match = NAMESPACED_SKILL_ID_RE.exec(skill.skill_id)
    if (match?.[1] !== 'user' || skill.path !== localSkillPath(match[2]) || !isPhysicalFile(root, skill.path)) {
      throw new SkillProviderError(SKILL_ERROR_CODES.ABSOLUTE_PATH_FORBIDDEN, `Unsafe personal skill path: ${skill.path}`)
    }
  }
  const reader = input.readFileImpl ?? ((path) => readFile(path))
  let rawBytes
  try {
    rawBytes = await reader(absolutePath)
  } catch (error) {
    throwIfAborted(input.signal)
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SKILL_MISSING,
      `Skill ${skill.skill_id} body could not be read at ${skill.path}: ${errorMessage(error)}`,
      { skill: skill.skill_id, path: skill.path },
    )
  }
  throwIfAborted(input.signal)
  const bytes = typeof rawBytes === 'string' ? Buffer.from(rawBytes, 'utf8') : Buffer.from(rawBytes)

  const actual = hashSkillContent(skill.path, bytes)
  if (typeof skill.sha256 !== 'string' || actual !== skill.sha256) {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.HASH_MISMATCH,
      `Skill ${skill.skill_id} content hash mismatch (manifest ${String(skill.sha256)}, actual ${actual})`,
      { skill: skill.skill_id, path: skill.path, expected: skill.sha256, actual },
    )
  }

  return {
    skill_id: skill.skill_id,
    name: skill.name,
    title: skill.title ?? skill.name,
    description: skill.description,
    content: stripSkillFrontmatter(bytes.toString('utf8')),
    sha256: actual,
    bytes: bytes.length,
    path: skill.path,
  }
}

/**
 * Create a dsh-compatible SkillProvider for exactly one role.
 *
 * @param {{
 *   manifest?: Record<string, any>,
 *   manifestPath?: string,
 *   agiRoot?: string,
 *   projectRoot?: string,
 *   userRoot?: string,
 *   role: string,
 *   preset?: string,
 *   skills?: Record<string, unknown>,
 *   layer?: string,
 *   providerName?: string,
 *   onLoad?: (event: Record<string, unknown>) => void | Promise<void>,
 *   events?: Record<string, unknown>[],
 *   readFileImpl?: (path: string) => Promise<string | Uint8Array>,
 *   controlSignal?: AbortSignal,
 *   env?: Record<string, string | undefined>,
 * }} options
 */
export function createRoleSkillProvider(options) {
  if (!isPlainObject(options)) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'createRoleSkillProvider requires options')
  }
  const effectiveManifestPath =
    options.manifest !== undefined
      ? options.manifestPath
      : (options.manifestPath ?? options.env?.AST_MANIFEST_PATH ?? defaultManifestPath())
  const manifest =
    options.manifest !== undefined
      ? assertManifestShape(options.manifest)
      : loadRuntimeManifest(effectiveManifestPath)
  const agiRoot = resolveAgiRoot({
    ...(options.agiRoot !== undefined ? { agiRoot: options.agiRoot } : {}),
    ...(effectiveManifestPath !== undefined ? { manifestPath: effectiveManifestPath } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
  const env = options.env ?? process.env
  const projectRoot = options.projectRoot ?? env.AST_PROJECT_ROOT ?? process.cwd()
  const userRoot = resolveUserRoot(options.userRoot, env)
  const providerName = options.providerName ?? SKILL_PROVIDER_NAME
  const layer = options.layer ?? DEFAULT_SKILL_LAYER
  const allowedSkills = buildAllowedSkills({
    manifest,
    role: options.role,
    skills: options.skills,
    layer,
    projectRoot,
    userRoot,
    agiRoot,
  })
  const events = Array.isArray(options.events) ? options.events : []
  const byDshName = new Map(allowedSkills.map((skill) => [skill.name, skill]))
  const bySkillId = new Map(allowedSkills.map((skill) => [skill.skill_id, skill]))
  const controlSignal = options.controlSignal

  function resolveCandidate(input) {
    let requestedName
    let candidateObject = null
    if (typeof input === 'string') {
      requestedName = input
    } else if (isPlainObject(input) && typeof input.name === 'string') {
      candidateObject = input
      requestedName = input.name
    } else {
      throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'skill candidate must carry a string name')
    }
    const skill = byDshName.get(requestedName) ?? bySkillId.get(requestedName)
    if (skill === undefined) {
      throw new SkillProviderError(
        SKILL_ERROR_CODES.SKILL_NOT_ALLOWED,
        `Skill ${requestedName} is not allowed for role ${options.role}`,
        { role: options.role, skill: requestedName },
      )
    }
    if (candidateObject !== null && isPlainObject(candidateObject.locator)) {
      const locator = candidateObject.locator
      if (typeof locator.skill_id === 'string' && locator.skill_id !== skill.skill_id) {
        throw new SkillProviderError(
          SKILL_ERROR_CODES.SKILL_NOT_ALLOWED,
          `Skill candidate ${requestedName} locator does not match allowed skill ${skill.skill_id}`,
          { role: options.role, skill: requestedName, locator: locator.skill_id },
        )
      }
      if (typeof locator.sha256 === 'string' && locator.sha256 !== skill.sha256) {
        throw new SkillProviderError(
          SKILL_ERROR_CODES.HASH_MISMATCH,
          `Skill ${skill.skill_id} candidate hash does not match the manifest`,
          { skill: skill.skill_id, expected: skill.sha256, actual: locator.sha256 },
        )
      }
      if (typeof locator.path === 'string' && locator.path !== skill.path) {
        throw new SkillProviderError(
          SKILL_ERROR_CODES.SKILL_NOT_ALLOWED,
          `Skill ${skill.skill_id} candidate path does not match the manifest`,
          { skill: skill.skill_id, path: locator.path },
        )
      }
    }
    return skill
  }

  async function list(lookupOptions = {}) {
    throwIfAborted(lookupOptions?.signal)
    throwIfAborted(controlSignal)
    return allowedSkills
      .slice()
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        invocation: { modelInvocable: true, userInvocable: false },
        source: SKILL_PROVIDER_SOURCE,
        provider: providerName,
        rank: SKILL_PROVIDER_RANK,
        locator: {
          skill_id: skill.skill_id,
          sha256: skill.sha256,
          origin: skill.origin,
          path: skill.path,
        },
        metadata: {
          skill_id: skill.skill_id,
          sha256: skill.sha256,
          origin: skill.origin,
          tier: skill.tier,
        },
      }))
  }

  async function get(candidateInput, lookupOptions = {}) {
    throwIfAborted(lookupOptions?.signal)
    throwIfAborted(controlSignal)
    const skill = resolveCandidate(candidateInput)
    const body = await readSkillBody({
      skill,
      agiRoot,
      projectRoot,
      userRoot,
      ...(lookupOptions?.signal !== undefined ? { signal: lookupOptions.signal } : {}),
      ...(options.readFileImpl !== undefined ? { readFileImpl: options.readFileImpl } : {}),
    })
    throwIfAborted(lookupOptions?.signal)
    throwIfAborted(controlSignal)

    const event = {
      event: 'skill.loaded',
      skill_id: skill.skill_id,
      sha256: body.sha256,
      name: skill.name,
      title: skill.title,
      role: options.role,
      preset: options.preset ?? null,
      provider: providerName,
      path: skill.path,
    }
    events.push(event)
    if (typeof options.onLoad === 'function') await options.onLoad(event)

    return {
      name: skill.name,
      description: skill.description,
      invocation: { modelInvocable: true, userInvocable: false },
      source: SKILL_PROVIDER_SOURCE,
      provider: providerName,
      content: body.content,
      metadata: {
        skill_id: skill.skill_id,
        sha256: body.sha256,
        origin: skill.origin,
        tier: skill.tier,
        path: skill.path,
      },
    }
  }

  return {
    name: providerName,
    role: options.role,
    preset: options.preset ?? null,
    layer,
    allowedSkills: Object.freeze(allowedSkills.map((skill) => Object.freeze({ ...skill }))),
    events,
    isolation: SKILL_PROVIDER_ISOLATION,
    list,
    get,
  }
}
