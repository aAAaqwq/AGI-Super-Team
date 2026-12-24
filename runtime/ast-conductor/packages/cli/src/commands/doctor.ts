import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  AST_ERROR_CODES,
  checkManifestFile,
  hashCanonicalJson,
  isAstError,
  readOverlayDirectory,
  validateRuntimeManifest,
  type ManifestCheckResult,
  type OverlayInput,
  type PolicyConfig,
  type ProjectConfig,
  type RuntimeManifest,
} from '@ast/contracts'
import { apiKeyPresence, displayBaseUrl, loadConfig, redactPersonalPath, type LoadedConfig } from '../config.js'
import { CLI_ERROR_CODES } from '../codes.js'
import {
  DEFAULT_AGI_ROOT,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_PROFILE_NAME,
  DSH_EXPECTED_VERSION,
  NODE_REQUIRED_RANGE,
  RUNTIME_ROOT,
} from '../paths.js'
import { loadWorkspaceManifest } from '../workspace.js'

// ---------------------------------------------------------------------------
// Semver (minimal, dependency-free; enough for the dsh Node engines range)
// ---------------------------------------------------------------------------

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: ReadonlyArray<string>
}

const VERSION_RE = /^[v=\s]*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseVersion(input: string): ParsedVersion | null {
  const match = VERSION_RE.exec(input.trim())
  if (match === null) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prereleaseText = match[4]
  const prerelease = prereleaseText === undefined ? [] : prereleaseText.split('.').filter((part) => part.length > 0)
  return { major, minor, patch, prerelease }
}

function comparePrerelease(left: ReadonlyArray<string>, right: ReadonlyArray<string>): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const delta = Number(a) - Number(b)
      if (delta !== 0) return delta < 0 ? -1 : 1
    } else if (aNumeric) {
      return -1
    } else if (bNumeric) {
      return 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

export function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1
  return comparePrerelease(left.prerelease, right.prerelease)
}

const NODE_MIN_24: ParsedVersion = { major: 24, minor: 22, patch: 3, prerelease: [] }
const NODE_MIN_26: ParsedVersion = { major: 26, minor: 13, patch: 1, prerelease: [] }

/**
 * dsh 0.3.0-rc.4 declares engines.node = "^24.22.3 || >=26.13.1".
 * 25.x is intentionally outside both arms.
 */
export function isNodeVersionSupported(input: string): boolean {
  const version = parseVersion(input)
  if (version === null) return false
  const supported24 = version.major === 24 && compareVersions(version, NODE_MIN_24) >= 0
  const supported26 = compareVersions(version, NODE_MIN_26) >= 0
  return supported24 || supported26
}

// ---------------------------------------------------------------------------
// dsh probe
// ---------------------------------------------------------------------------

export interface DshProbeResult {
  found: boolean
  version?: string
  detail?: string
}

const DSH_VERSION_RE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

/** Read-only probe: runs `dsh --version`; never installs or modifies dsh. */
export function defaultProbeDsh(
  env: Record<string, string | undefined> = process.env,
): DshProbeResult {
  const result = spawnSync('dsh', ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env: env as NodeJS.ProcessEnv,
  })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { found: false, detail: 'PATH 中未找到 dsh 可执行文件' }
    return { found: false, detail: `无法执行 dsh：${result.error.message}` }
  }
  if (result.status !== 0) {
    return { found: false, detail: `dsh --version 退出码 ${result.status ?? 'null'}` }
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const match = DSH_VERSION_RE.exec(output)
  if (match?.[1] === undefined) {
    return { found: true, detail: 'dsh --version 未输出可识别的版本号' }
  }
  return { found: true, version: match[1] }
}

// ---------------------------------------------------------------------------
// Report model
// ---------------------------------------------------------------------------

export type CheckStatus = 'ok' | 'warn' | 'error' | 'info'

export interface DoctorCheck {
  id: string
  status: CheckStatus
  title: string
  detail: string
  code?: string
  data?: Record<string, unknown>
}

export interface DoctorIssue {
  code: string
  message: string
}

export type EffectiveFieldSource = 'canonical' | '.ast' | 'default'

export interface EffectiveField {
  source: EffectiveFieldSource
  canonical: unknown
  effective: unknown
}

export interface EffectivePolicySnapshot {
  preset: 'standard' | 'strict'
  humanApprovalRequired: string[]
  maxDepth: number
  maxConcurrentChildren: number
  allowUndeclaredTools: boolean
}

export type EffectiveOverlayStatus = 'no-ast' | 'no-overlay' | 'model-config-only' | 'applied' | 'rejected'

export interface EffectiveConfigReport {
  workspace: string
  status: EffectiveOverlayStatus
  applied: boolean
  namespace: 'project' | 'local'
  config_path: '.ast/config.json' | null
  overlay_hash: string | null
  contract: {
    status: 'canonical' | 'matched' | 'mismatch' | 'unknown'
    canonical_hash: string | null
    effective_hash: string | null
    changed: boolean
    manifest_commit: string | null
    pinned_ref: string | null
  }
  team: {
    canonical: { roles: number; skills: number }
    effective: { roles: number; skills: number }
  }
  /** Flat field -> source view (`canonical` vs `.ast`/config source labels). */
  sources: Record<string, string>
  fields: Record<string, EffectiveField>
  diff: {
    roles_added: string[]
    skills_added: string[]
    bindings_added: Record<string, string[]>
    policy: {
      preset_before: 'standard' | 'strict'
      preset_after: 'standard' | 'strict'
      approvals_added: string[]
      max_depth_before: number
      max_depth_after: number
      max_concurrent_children_before: number
      max_concurrent_children_after: number
      allow_undeclared_tools_before: boolean
      allow_undeclared_tools_after: boolean
      changed: boolean
    }
  }
  error?: { code: string; message: string }
}

export interface DoctorReport {
  ok: boolean
  strict: boolean
  nodeVersion: string
  contractHash: string | null
  checks: DoctorCheck[]
  effective: EffectiveConfigReport | null
  errors: DoctorIssue[]
  warnings: DoctorIssue[]
  exitCode: number
}

export interface DoctorDeps {
  nodeVersion: string
  cwd: string
  home: string
  env: Record<string, string | undefined>
  manifestPath: string
  agiRoot: string
  ref: string
  /** Project workspace holding `.ast/` (defaults to cwd). */
  workspace: string
  checkManifest: (agiRoot: string, ref: string, manifestPath: string) => ManifestCheckResult
  probeDsh: (env: Record<string, string | undefined>) => DshProbeResult
  loadConfig: (options: {
    cwd: string
    home: string
    env: Record<string, string | undefined>
  }) => LoadedConfig
}

export type PartialDoctorDeps = Partial<DoctorDeps>

function resolveDeps(overrides: PartialDoctorDeps = {}): DoctorDeps {
  return {
    nodeVersion: overrides.nodeVersion ?? process.versions.node,
    cwd: overrides.cwd ?? process.cwd(),
    home: overrides.home ?? homedir(),
    env: overrides.env ?? process.env,
    manifestPath: overrides.manifestPath ?? DEFAULT_MANIFEST_PATH,
    agiRoot: overrides.agiRoot ?? DEFAULT_AGI_ROOT,
    ref: overrides.ref ?? 'HEAD',
    workspace: overrides.workspace ?? overrides.cwd ?? process.cwd(),
    checkManifest: overrides.checkManifest ?? checkManifestFile,
    probeDsh: overrides.probeDsh ?? defaultProbeDsh,
    loadConfig: overrides.loadConfig ?? loadConfig,
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function displayWorkspacePath(workspace: string, cwd: string): string {
  const rel = relative(cwd, workspace)
  if (rel.length === 0) return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel.split('\\').join('/')
  // Never echo an absolute host path (it may contain the user's home directory).
  const name = basename(workspace)
  return name.length > 0 ? name : '.'
}

function policySnapshot(policy: PolicyConfig): EffectivePolicySnapshot {
  return {
    preset: policy.preset,
    humanApprovalRequired: [...policy.humanApprovalRequired],
    maxDepth: policy.maxDepth,
    maxConcurrentChildren: policy.maxConcurrentChildren,
    allowUndeclaredTools: policy.allowUndeclaredTools,
  }
}

function overlayContentText(content: string | Uint8Array): string {
  return typeof content === 'string' ? content : Buffer.from(content).toString('base64')
}

function computeOverlayHash(input: OverlayInput): string {
  const roles = (input.roles ?? [])
    .slice()
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((role) => {
      const files = role.files ?? {}
      return {
        id: role.id,
        files: Object.keys(files)
          .sort()
          .map((name) => ({ name, content: overlayContentText(files[name] ?? '') })),
      }
    })
  const skills = (input.skills ?? [])
    .slice()
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((skill) => ({
      id: skill.id,
      path: skill.path ?? null,
      content: overlayContentText(skill.content),
    }))
  return hashCanonicalJson({
    namespace: input.namespace ?? 'project',
    config: input.config ?? null,
    roles,
    skills,
  })
}

function roleAllowlist(role: RuntimeManifest['roles'][number]): Set<string> {
  return new Set([
    ...role.skills.required,
    ...role.skills.optional,
    ...role.skills.harness_specific,
    ...role.skills.recommended_external,
  ])
}

function buildEffectiveConfigReport(
  deps: DoctorDeps,
  baseManifest: RuntimeManifest,
  modelSources: string[],
  sanitize: (text: string) => string,
): { check: DoctorCheck; effective: EffectiveConfigReport } {
  const workspace = deps.workspace
  const astDir = join(workspace, '.ast')
  const configPath = join(astDir, 'config.json')
  const configExists = existsSync(configPath)
  const astExists = isDirectory(astDir)
  const workspaceLabel = displayWorkspacePath(workspace, deps.cwd)
  const modelSourceLabel = modelSources.length > 0 ? modelSources.join(' + ') : 'none'
  const basePolicy = policySnapshot(baseManifest.policy)
  const baseTeam = { roles: baseManifest.roles.length, skills: baseManifest.skills.length }

  const canonicalFields = (): Record<string, EffectiveField> => ({
    contract: {
      source: 'canonical',
      canonical: { source: baseManifest.source.repo, ref: baseManifest.source.commit },
      effective: { source: baseManifest.source.repo, ref: baseManifest.source.commit },
    },
    kit: { source: 'canonical', canonical: null, effective: null },
    execution: { source: 'default', canonical: null, effective: null },
    roles: {
      source: 'canonical',
      canonical: { count: baseTeam.roles },
      effective: { count: baseTeam.roles, added: [] },
    },
    skills: {
      source: 'canonical',
      canonical: { count: baseTeam.skills },
      effective: { count: baseTeam.skills, added: [] },
    },
    skills_bindings: { source: 'canonical', canonical: null, effective: {} },
    policy: {
      source: 'canonical',
      canonical: basePolicy,
      effective: basePolicy,
    },
    policy_preset: {
      source: 'canonical',
      canonical: basePolicy.preset,
      effective: basePolicy.preset,
    },
    policy_human_approval_required: {
      source: 'canonical',
      canonical: basePolicy.humanApprovalRequired,
      effective: basePolicy.humanApprovalRequired,
    },
    policy_max_depth: {
      source: 'canonical',
      canonical: basePolicy.maxDepth,
      effective: basePolicy.maxDepth,
    },
    policy_max_concurrent_children: {
      source: 'canonical',
      canonical: basePolicy.maxConcurrentChildren,
      effective: basePolicy.maxConcurrentChildren,
    },
    policy_allow_undeclared_tools: {
      source: 'canonical',
      canonical: basePolicy.allowUndeclaredTools,
      effective: basePolicy.allowUndeclaredTools,
    },
    memory: { source: 'canonical', canonical: null, effective: null },
    ui: { source: 'canonical', canonical: null, effective: null },
  })

  const canonicalSources = (): Record<string, string> => ({
    contract: 'canonical',
    kit: 'canonical',
    execution: 'default',
    roles: 'canonical',
    skills: 'canonical',
    skills_bindings: 'canonical',
    policy: 'canonical',
    policy_preset: 'canonical',
    policy_human_approval_required: 'canonical',
    policy_max_depth: 'canonical',
    policy_max_concurrent_children: 'canonical',
    policy_allow_undeclared_tools: 'canonical',
    memory: 'canonical',
    ui: 'canonical',
    models: modelSourceLabel,
  })

  const emptyPolicyDiff: EffectiveConfigReport['diff']['policy'] = {
    preset_before: basePolicy.preset,
    preset_after: basePolicy.preset,
    approvals_added: [],
    max_depth_before: basePolicy.maxDepth,
    max_depth_after: basePolicy.maxDepth,
    max_concurrent_children_before: basePolicy.maxConcurrentChildren,
    max_concurrent_children_after: basePolicy.maxConcurrentChildren,
    allow_undeclared_tools_before: basePolicy.allowUndeclaredTools,
    allow_undeclared_tools_after: basePolicy.allowUndeclaredTools,
    changed: false,
  }

  const buildCanonicalReport = (
    status: EffectiveOverlayStatus,
    configPathValue: '.ast/config.json' | null,
    overrides: {
      contractStatus?: EffectiveConfigReport['contract']['status']
      pinnedRef?: string | null
      error?: { code: string; message: string }
    } = {},
  ): EffectiveConfigReport => ({
    workspace: workspaceLabel,
    status,
    applied: false,
    namespace: 'project',
    config_path: configPathValue,
    overlay_hash: null,
    contract: {
      status: overrides.contractStatus ?? 'canonical',
      canonical_hash: baseManifest.contract_hash,
      effective_hash: baseManifest.contract_hash,
      changed: false,
      manifest_commit: baseManifest.source.commit,
      pinned_ref: overrides.pinnedRef ?? null,
    },
    team: { canonical: baseTeam, effective: baseTeam },
    sources: canonicalSources(),
    fields: canonicalFields(),
    diff: {
      roles_added: [],
      skills_added: [],
      bindings_added: {},
      policy: emptyPolicyDiff,
    },
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
  })

  const infoCheck = (title: string, detail: string, effective: EffectiveConfigReport): { check: DoctorCheck; effective: EffectiveConfigReport } => ({
    check: {
      id: 'overlay',
      status: 'info',
      title,
      detail: sanitize(detail),
      data: { ...effective },
    },
    effective,
  })

  if (!astExists && !configExists) {
    const effective = buildCanonicalReport('no-ast', null)
    return infoCheck(
      '.ast overlay 未配置',
      `未发现 .ast 目录；使用 canonical 团队配置（roles=${baseTeam.roles} skills=${baseTeam.skills} policy=${baseManifest.policy.preset}）`,
      effective,
    )
  }

  if (!configExists) {
    const effective = buildCanonicalReport('no-overlay', null)
    return infoCheck(
      '.ast overlay 未应用',
      `未发现 .ast/config.json；使用 canonical 团队配置（roles=${baseTeam.roles} skills=${baseTeam.skills} policy=${baseManifest.policy.preset}）`,
      effective,
    )
  }

  let rawConfig: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    if (isPlainObject(parsed)) rawConfig = parsed
  } catch {
    rawConfig = undefined
  }
  const rawPinnedRef =
    rawConfig !== undefined && isPlainObject(rawConfig.contract) && typeof rawConfig.contract.ref === 'string'
      ? rawConfig.contract.ref
      : null

  let loadedWorkspace: ReturnType<typeof loadWorkspaceManifest>
  try {
    loadedWorkspace = loadWorkspaceManifest(baseManifest, workspace)
  } catch (error) {
    const code = isAstError(error) ? error.code : AST_ERROR_CODES.AST_OVERLAY_INVALID
    const message = sanitize(error instanceof Error ? error.message : String(error))
    const contractStatus: EffectiveConfigReport['contract']['status'] =
      code === AST_ERROR_CODES.AST_CONTRACT_STALE ? 'mismatch' : 'unknown'
    const effective = buildCanonicalReport('rejected', '.ast/config.json', {
      contractStatus,
      pinnedRef: rawPinnedRef,
      error: { code, message },
    })
    const detail = `overlay 校验失败：${message}`
    return {
      check: {
        id: 'overlay',
        status: 'error',
        title: '.ast overlay 被拒绝',
        detail: sanitize(detail),
        code,
        data: { ...effective },
      },
      effective,
    }
  }

  const { manifest: effectiveManifest, projectConfig } = loadedWorkspace
  const overlay = readOverlayDirectory(astDir)
  const effectiveOverlayInput: OverlayInput = {
    namespace: overlay.namespace ?? 'project',
    ...(projectConfig !== null && overlay.config !== undefined ? { config: overlay.config } : {}),
    ...(overlay.roles !== undefined ? { roles: overlay.roles } : {}),
    ...(overlay.skills !== undefined ? { skills: overlay.skills } : {}),
  }
  const localRoles = effectiveOverlayInput.roles ?? []
  const localSkills = effectiveOverlayInput.skills ?? []
  const applied = projectConfig !== null || localRoles.length > 0 || localSkills.length > 0

  if (!applied) {
    const effective = buildCanonicalReport('model-config-only', '.ast/config.json')
    return infoCheck(
      '.ast overlay 未应用',
      `.ast/config.json 仅包含模型配置；使用 canonical 团队配置（roles=${baseTeam.roles} skills=${baseTeam.skills} policy=${baseManifest.policy.preset}）`,
      effective,
    )
  }

  const baseRoleIds = new Set(baseManifest.roles.map((role) => role.id))
  const baseSkillIds = new Set(baseManifest.skills.map((skill) => skill.id))
  const rolesAdded = effectiveManifest.roles.map((role) => role.id).filter((id) => !baseRoleIds.has(id))
  const skillsAdded = effectiveManifest.skills.map((skill) => skill.id).filter((id) => !baseSkillIds.has(id))

  const bindingsAdded: Record<string, string[]> = {}
  for (const roleId of Object.keys(projectConfig?.skills?.bindings ?? {}).sort()) {
    const skillIds = projectConfig?.skills?.bindings[roleId] ?? []
    const baseRole = baseManifest.roles.find((role) => role.id === roleId)
    const allowed = baseRole !== undefined ? roleAllowlist(baseRole) : new Set<string>()
    const added = skillIds.filter((skillId) => !allowed.has(skillId))
    if (added.length > 0) bindingsAdded[roleId] = added
  }

  const effectivePolicy = policySnapshot(effectiveManifest.policy)
  const policyOverlay = projectConfig?.policy
  const policyChanged =
    basePolicy.preset !== effectivePolicy.preset ||
    basePolicy.maxDepth !== effectivePolicy.maxDepth ||
    basePolicy.maxConcurrentChildren !== effectivePolicy.maxConcurrentChildren ||
    basePolicy.allowUndeclaredTools !== effectivePolicy.allowUndeclaredTools ||
    effectivePolicy.humanApprovalRequired.some((approval) => !basePolicy.humanApprovalRequired.includes(approval))

  const contractEffective =
    projectConfig !== null
      ? { source: projectConfig.contract.source, ref: projectConfig.contract.ref }
      : { source: baseManifest.source.repo, ref: baseManifest.source.commit }

  const fields: Record<string, EffectiveField> = {
    contract: {
      source: projectConfig !== null ? '.ast' : 'canonical',
      canonical: { source: baseManifest.source.repo, ref: baseManifest.source.commit },
      effective: contractEffective,
    },
    kit: {
      source: projectConfig?.kit !== undefined ? '.ast' : 'canonical',
      canonical: null,
      effective: projectConfig?.kit ?? null,
    },
    execution: {
      source: projectConfig !== null ? '.ast' : 'default',
      canonical: null,
      effective: projectConfig?.execution ?? null,
    },
    roles: {
      source: localRoles.length > 0 ? '.ast' : 'canonical',
      canonical: { count: baseTeam.roles },
      effective: { count: effectiveManifest.roles.length, added: rolesAdded },
    },
    skills: {
      source: localSkills.length > 0 ? '.ast' : 'canonical',
      canonical: { count: baseTeam.skills },
      effective: { count: effectiveManifest.skills.length, added: skillsAdded },
    },
    skills_bindings: {
      source: Object.keys(bindingsAdded).length > 0 ? '.ast' : 'canonical',
      canonical: null,
      effective: bindingsAdded,
    },
    policy: {
      source: policyOverlay !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy,
      effective: effectivePolicy,
    },
    policy_preset: {
      source: policyOverlay?.preset !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy.preset,
      effective: effectivePolicy.preset,
    },
    policy_human_approval_required: {
      source: policyOverlay?.humanApprovalRequired !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy.humanApprovalRequired,
      effective: effectivePolicy.humanApprovalRequired,
    },
    policy_max_depth: {
      source: policyOverlay?.maxDepth !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy.maxDepth,
      effective: effectivePolicy.maxDepth,
    },
    policy_max_concurrent_children: {
      source: policyOverlay?.maxConcurrentChildren !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy.maxConcurrentChildren,
      effective: effectivePolicy.maxConcurrentChildren,
    },
    policy_allow_undeclared_tools: {
      source: policyOverlay?.allowUndeclaredTools !== undefined ? '.ast' : 'canonical',
      canonical: basePolicy.allowUndeclaredTools,
      effective: effectivePolicy.allowUndeclaredTools,
    },
    memory: {
      source: projectConfig?.memory !== undefined ? '.ast' : 'canonical',
      canonical: null,
      effective: projectConfig?.memory ?? null,
    },
    ui: {
      source: projectConfig?.ui !== undefined ? '.ast' : 'canonical',
      canonical: null,
      effective: projectConfig?.ui ?? null,
    },
  }

  const sources: Record<string, string> = {}
  for (const [field, value] of Object.entries(fields)) sources[field] = value.source
  sources.models = modelSourceLabel

  const overlayHash = computeOverlayHash(effectiveOverlayInput)
  const approvalsAdded = effectivePolicy.humanApprovalRequired.filter(
    (approval) => !basePolicy.humanApprovalRequired.includes(approval),
  )
  const effectiveReport: EffectiveConfigReport = {
    workspace: workspaceLabel,
    status: 'applied',
    applied: true,
    namespace: effectiveOverlayInput.namespace ?? 'project',
    config_path: '.ast/config.json',
    overlay_hash: overlayHash,
    contract: {
      status: projectConfig !== null ? 'matched' : 'canonical',
      canonical_hash: baseManifest.contract_hash,
      effective_hash: effectiveManifest.contract_hash,
      changed: effectiveManifest.contract_hash !== baseManifest.contract_hash,
      manifest_commit: baseManifest.source.commit,
      pinned_ref: projectConfig?.contract.ref ?? null,
    },
    team: {
      canonical: baseTeam,
      effective: { roles: effectiveManifest.roles.length, skills: effectiveManifest.skills.length },
    },
    sources,
    fields,
    diff: {
      roles_added: rolesAdded,
      skills_added: skillsAdded,
      bindings_added: bindingsAdded,
      policy: {
        preset_before: basePolicy.preset,
        preset_after: effectivePolicy.preset,
        approvals_added: approvalsAdded,
        max_depth_before: basePolicy.maxDepth,
        max_depth_after: effectivePolicy.maxDepth,
        max_concurrent_children_before: basePolicy.maxConcurrentChildren,
        max_concurrent_children_after: effectivePolicy.maxConcurrentChildren,
        allow_undeclared_tools_before: basePolicy.allowUndeclaredTools,
        allow_undeclared_tools_after: effectivePolicy.allowUndeclaredTools,
        changed: policyChanged,
      },
    },
  }

  const detail =
    `roles=+${rolesAdded.length} (${baseTeam.roles}→${effectiveManifest.roles.length})；skills=+${skillsAdded.length} (${baseTeam.skills}→${effectiveManifest.skills.length})；` +
    `policy=${basePolicy.preset}→${effectivePolicy.preset}${policyChanged ? '' : '（未改动）'}；` +
    `contract_hash=${effectiveManifest.contract_hash.slice(0, 12)}…；overlay_hash=${overlayHash.slice(0, 12)}…`
  return {
    check: {
      id: 'overlay',
      status: 'ok',
      title: '.ast overlay 已应用',
      detail: sanitize(detail),
      data: { ...effectiveReport },
    },
    effective: effectiveReport,
  }
}

/**
 * A packaged CLI runs against its own bundled AGI snapshot: agiRoot is the
 * installed package root and there is no .git metadata to compare against
 * HEAD. Dev runs leave agiRoot at the AGI checkout, which has .git.
 */
export function isDoctorSnapshotMode(agiRoot: string, runtimeRoot: string = RUNTIME_ROOT): boolean {
  return resolve(agiRoot) === resolve(runtimeRoot) && !existsSync(join(agiRoot, '.git'))
}

function buildManifestCheck(
  deps: DoctorDeps,
  sanitize: (text: string) => string,
): { check: DoctorCheck; contractHash: string | null; manifest: RuntimeManifest | null } {
  const fail = (title: string, code: string, detail: string, data?: Record<string, unknown>): DoctorCheck => ({
    id: 'manifest',
    status: 'error',
    title,
    detail: sanitize(detail),
    code,
    ...(data !== undefined ? { data } : {}),
  })

  if (!existsSync(deps.manifestPath)) {
    return {
      check: fail(
        'runtime-manifest 缺失',
        AST_ERROR_CODES.AST_MANIFEST_INVALID,
        '未找到 packages/contracts/generated/runtime-manifest.json；先运行 pnpm sync:agi',
      ),
      contractHash: null,
      manifest: null,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(deps.manifestPath, 'utf8'))
  } catch {
    return {
      check: fail(
        'runtime-manifest 无法解析',
        AST_ERROR_CODES.AST_MANIFEST_INVALID,
        'runtime-manifest.json 不是合法 JSON；运行 pnpm sync:agi 重新生成',
      ),
      contractHash: null,
      manifest: null,
    }
  }

  let manifest: RuntimeManifest
  try {
    manifest = validateRuntimeManifest(parsed)
  } catch (error) {
    if (isAstError(error)) {
      return {
        check: fail('runtime-manifest 校验失败', error.code, `runtime-manifest 校验失败：${error.message}`),
        contractHash: null,
        manifest: null,
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      check: fail('runtime-manifest 校验失败', AST_ERROR_CODES.AST_MANIFEST_INVALID, `runtime-manifest 校验失败：${message}`),
      contractHash: null,
      manifest: null,
    }
  }

  const sourceLabel = `${manifest.source.repo}@${manifest.source.commit}`
  const hash = manifest.contract_hash

  if (isDoctorSnapshotMode(deps.agiRoot)) {
    // validateRuntimeManifest above already verified schema + contract_hash
    // self-consistency. There is no git checkout to recompile against, so do
    // not claim freshness vs HEAD.
    return {
      check: {
        id: 'manifest',
        status: 'ok',
        title: 'runtime-manifest 就绪（snapshot）',
        detail: `contract_hash=${hash}；source=${sourceLabel}；roles=${manifest.inventory.roles} skills=${manifest.inventory.skills} managers=${manifest.inventory.managers} specialists=${manifest.inventory.specialists} kits=${manifest.inventory.kits}；snapshot 模式（打包快照无 .git）：跳过与 AGI HEAD 的新鲜度比对，仅完成 schema/hash 自检`,
        data: {
          contract_hash: hash,
          source: { repo: manifest.source.repo, commit: manifest.source.commit },
          inventory: manifest.inventory,
          fresh: null,
          snapshot: true,
        },
      },
      contractHash: hash,
      manifest,
    }
  }

  let result: ManifestCheckResult
  try {
    result = deps.checkManifest(deps.agiRoot, deps.ref, deps.manifestPath)
  } catch (error) {
    const code = isAstError(error) ? error.code : AST_ERROR_CODES.AST_CONTRACT_STALE
    const message = isAstError(error)
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error)
    return {
      check: fail(
        'runtime-manifest 新鲜度校验失败',
        code,
        `无法从 AGI 快照 ${deps.ref} 编译校验：${message}`,
        { contract_hash: hash },
      ),
      contractHash: hash,
      manifest,
    }
  }

  if (!result.fresh) {
    return {
      check: fail(
        'runtime-manifest 已过期',
        AST_ERROR_CODES.AST_CONTRACT_STALE,
        `runtime-manifest 与当前 AGI 快照不一致：${result.reason ?? '内容不同'}（expected=${result.expectedHash} existing=${result.existingHash ?? '(missing or invalid)'}）；运行 pnpm sync:agi --ref ${deps.ref}`,
        {
          contract_hash: hash,
          expected_hash: result.expectedHash,
          existing_hash: result.existingHash ?? null,
          fresh: false,
        },
      ),
      contractHash: hash,
      manifest,
    }
  }

  return {
    check: {
      id: 'manifest',
      status: 'ok',
      title: 'runtime-manifest 就绪',
      detail: `contract_hash=${hash}；source=${sourceLabel}；roles=${manifest.inventory.roles} skills=${manifest.inventory.skills} managers=${manifest.inventory.managers} specialists=${manifest.inventory.specialists} kits=${manifest.inventory.kits}；fresh`,
      data: {
        contract_hash: hash,
        source: { repo: manifest.source.repo, commit: manifest.source.commit },
        inventory: manifest.inventory,
        fresh: true,
      },
    },
    contractHash: hash,
    manifest,
  }
}

export interface BuildDoctorOptions {
  strict?: boolean
}

export function buildDoctorReport(
  overrides: PartialDoctorDeps = {},
  options: BuildDoctorOptions = {},
): DoctorReport {
  const deps = resolveDeps(overrides)
  const strict = options.strict === true
  const sanitize = (text: string): string => redactPersonalPath(text, deps.home)
  const checks: DoctorCheck[] = []
  const loaded = deps.loadConfig({ cwd: deps.workspace, home: deps.home, env: deps.env })

  // 1. Node version
  const nodeSupported = isNodeVersionSupported(deps.nodeVersion)
  checks.push(
    nodeSupported
      ? {
          id: 'node',
          status: 'ok',
          title: `Node ${deps.nodeVersion}`,
          detail: `满足 dsh ${DSH_EXPECTED_VERSION} 要求的 ${NODE_REQUIRED_RANGE}`,
          data: { version: deps.nodeVersion, required: NODE_REQUIRED_RANGE, supported: true },
        }
      : {
          id: 'node',
          status: 'warn',
          title: `Node ${deps.nodeVersion}`,
          detail: `不满足 dsh ${DSH_EXPECTED_VERSION} 声明范围 ${NODE_REQUIRED_RANGE}；请升级到受支持版本（默认仅告警，--strict 下退出非 0）`,
          code: CLI_ERROR_CODES.AST_NODE_UNSUPPORTED,
          data: { version: deps.nodeVersion, required: NODE_REQUIRED_RANGE, supported: false },
        },
  )

  // 2. runtime-manifest
  const manifestResult = buildManifestCheck(deps, sanitize)
  checks.push(manifestResult.check)

  // 2b. .ast overlay / effective config (canonical + project overlay)
  let effectiveReport: EffectiveConfigReport | null = null
  if (manifestResult.manifest !== null) {
    const overlayResult = buildEffectiveConfigReport(
      deps,
      manifestResult.manifest,
      loaded.displayPaths,
      sanitize,
    )
    effectiveReport = overlayResult.effective
    checks.push(overlayResult.check)
  }

  // 3. dsh executable/version (probe only; never installs or mutates)
  const dsh = deps.probeDsh(deps.env)
  if (!dsh.found) {
    checks.push({
      id: 'dsh',
      status: 'warn',
      title: 'dsh 不可用',
      detail: `${dsh.detail ?? '未找到 dsh'}；期望 @deepseek-ai/dsh@${DSH_EXPECTED_VERSION}（本命令不安装/不修改 dsh）`,
      code: CLI_ERROR_CODES.AST_DSH_MISSING,
      data: { found: false, expected: DSH_EXPECTED_VERSION },
    })
  } else if (dsh.version !== DSH_EXPECTED_VERSION) {
    checks.push({
      id: 'dsh',
      status: 'warn',
      title: `dsh ${dsh.version ?? 'unknown'}`,
      detail: `dsh 版本 ${dsh.version ?? '未知'} 与锁定版本 ${DSH_EXPECTED_VERSION} 不一致；安装 @deepseek-ai/dsh@${DSH_EXPECTED_VERSION}（本命令不修改 dsh）`,
      code: CLI_ERROR_CODES.AST_DSH_VERSION_MISMATCH,
      data: { found: true, version: dsh.version ?? null, expected: DSH_EXPECTED_VERSION },
    })
  } else {
    checks.push({
      id: 'dsh',
      status: 'ok',
      title: `dsh ${dsh.version}`,
      detail: `与锁定版本 ${DSH_EXPECTED_VERSION} 一致`,
      data: { found: true, version: dsh.version, expected: DSH_EXPECTED_VERSION },
    })
  }

  // 4. Model config
  if (loaded.issues.length > 0 || loaded.models === null) {
    const firstCode = loaded.issues[0]?.code ?? AST_ERROR_CODES.AST_SCHEMA_INVALID
    const detail =
      loaded.issues.length > 0
        ? loaded.issues.map((issue) => `${issue.source}：${issue.message}`).join('；')
        : '模型配置无效'
    checks.push({
      id: 'config',
      status: 'error',
      title: '模型配置',
      detail: sanitize(detail),
      code: firstCode,
      data: {
        sources: loaded.displayPaths,
        issues: loaded.issues.map((issue) => ({
          code: issue.code,
          source: issue.source,
          message: sanitize(issue.message),
        })),
      },
    })
  } else {
    const models = loaded.models
    const presence = apiKeyPresence(models.apiKeyEnv, deps.env)
    const roleModelCount = Object.keys(models.roleModels).length
    checks.push({
      id: 'config',
      status: 'ok',
      title: '模型配置',
      detail: `已加载 ${loaded.displayPaths.join(' + ')}；baseURL=${displayBaseUrl(models.baseURL)}；defaultModel=${models.defaultModel}；roleModels=${roleModelCount} 个；apiKeyEnv=${models.apiKeyEnv}（${presence}）`,
      data: {
        sources: loaded.displayPaths,
        baseURL: displayBaseUrl(models.baseURL),
        defaultModel: models.defaultModel,
        roleModels: models.roleModels,
        apiKeyEnv: models.apiKeyEnv,
        apiKeyStatus: presence,
      },
    })

    // 5. Credential presence (never reads/prints the value)
    if (presence === 'missing (redacted)') {
      checks.push({
        id: 'credentials',
        status: 'warn',
        title: '模型密钥环境变量',
        detail: `环境变量 ${models.apiKeyEnv} 未设置（missing (redacted)）；密钥只从环境变量读取，不写入配置或日志`,
        code: CLI_ERROR_CODES.AST_MISSING_CREDENTIAL,
        data: { apiKeyEnv: models.apiKeyEnv, presence },
      })
    } else {
      checks.push({
        id: 'credentials',
        status: 'ok',
        title: '模型密钥环境变量',
        detail: `环境变量 ${models.apiKeyEnv} 已设置（present (redacted)）`,
        data: { apiKeyEnv: models.apiKeyEnv, presence },
      })
    }
  }

  // 6. Profile / DSH_HOME existence (strictly read-only)
  const dshHomeEnv = deps.env.DSH_HOME?.trim()
  const hasCustomDshHome = dshHomeEnv !== undefined && dshHomeEnv.length > 0
  const dshHome = hasCustomDshHome ? resolve(deps.cwd, dshHomeEnv) : join(deps.home, '.dsh')
  const dshHomeLabel = hasCustomDshHome ? '$DSH_HOME' : '~/.dsh'
  const dshHomeExists = isDirectory(dshHome)
  const profileExists = isDirectory(join(dshHome, 'profiles', DEFAULT_PROFILE_NAME))
  if (profileExists) {
    checks.push({
      id: 'profile',
      status: 'ok',
      title: `profile ${DEFAULT_PROFILE_NAME}`,
      detail: `${dshHomeLabel}/profiles/${DEFAULT_PROFILE_NAME} 存在（只读检查）`,
      data: {
        dshHomeLabel,
        dshHomeExists: true,
        profileName: DEFAULT_PROFILE_NAME,
        profileExists: true,
      },
    })
  } else {
    checks.push({
      id: 'profile',
      status: 'warn',
      title: `profile ${DEFAULT_PROFILE_NAME} 未初始化`,
      detail: `${dshHomeLabel} ${dshHomeExists ? '存在' : '不存在'}；${dshHomeLabel}/profiles/${DEFAULT_PROFILE_NAME} 不存在。本次仅只读检查，未创建/覆盖任何文件；ast doctor --init-profile 由 T3.1 实现`,
      code: CLI_ERROR_CODES.AST_PROFILE_MISSING,
      data: {
        dshHomeLabel,
        dshHomeExists,
        profileName: DEFAULT_PROFILE_NAME,
        profileExists: false,
      },
    })
  }

  const errors: DoctorIssue[] = checks
    .filter((check) => check.status === 'error')
    .map((check) => ({ code: check.code ?? AST_ERROR_CODES.AST_SCHEMA_INVALID, message: check.detail }))
  const warnings: DoctorIssue[] = checks
    .filter((check) => check.status === 'warn')
    .map((check) => ({ code: check.code ?? 'AST_WARNING', message: check.detail }))

  const exitCode = errors.length > 0 ? 1 : strict && warnings.length > 0 ? 1 : 0

  return {
    ok: exitCode === 0,
    strict,
    nodeVersion: deps.nodeVersion,
    contractHash: manifestResult.contractHash,
    checks,
    effective: effectiveReport,
    errors,
    warnings,
    exitCode,
  }
}

const STATUS_TAG: Record<CheckStatus, string> = {
  ok: 'ok',
  warn: 'warn',
  error: 'error',
  info: 'info',
}

export function renderDoctorReport(report: DoctorReport): string {
  const lines: string[] = ['AST doctor', '']
  for (const check of report.checks) {
    const code = check.code !== undefined ? ` [${check.code}]` : ''
    lines.push(`[${STATUS_TAG[check.status]}] ${check.title} — ${check.detail}${code}`)
  }
  if (report.effective !== null) {
    const effective = report.effective
    lines.push('')
    lines.push('== effective config ==')
    const overlayState = effective.applied ? 'applied' : effective.status
    lines.push(
      `overlay: ${overlayState}${effective.overlay_hash !== null ? `；overlay_hash=${effective.overlay_hash}` : ''}${effective.error !== undefined ? `；error=${effective.error.code}` : ''}`,
    )
    lines.push(
      `contract: canonical=${effective.contract.canonical_hash ?? '(none)'}；effective=${effective.contract.effective_hash ?? '(none)'}；status=${effective.contract.status}${effective.contract.pinned_ref !== null ? `；pinned_ref=${effective.contract.pinned_ref}` : ''}`,
    )
    lines.push(
      `team: canonical roles=${effective.team.canonical.roles} skills=${effective.team.canonical.skills} → effective roles=${effective.team.effective.roles} skills=${effective.team.effective.skills}`,
    )
    const diff = effective.diff
    const policyDiff = diff.policy
    lines.push(
      `diff: roles_added=${diff.roles_added.length > 0 ? diff.roles_added.join(', ') : '(none)'}；skills_added=${diff.skills_added.length > 0 ? diff.skills_added.join(', ') : '(none)'}；policy=${policyDiff.preset_before}→${policyDiff.preset_after}${policyDiff.approvals_added.length > 0 ? ` (+${policyDiff.approvals_added.join(',')})` : ''}`,
    )
    const sourceText = Object.entries(effective.sources)
      .map(([field, source]) => `${field}=${source}`)
      .join('；')
    lines.push(`sources: ${sourceText}`)
    if (!effective.applied) {
      lines.push('提示：未发现可应用的 .ast overlay；以上均为 canonical 配置（可在 workspace 的 .ast/config.json + .ast/roles + .ast/skills 中定义）。')
    }
    if (effective.error !== undefined) {
      lines.push(`error: ${effective.error.message} [${effective.error.code}]`)
    }
  }
  lines.push('')
  const hashSuffix = report.contractHash !== null ? `；contract_hash=${report.contractHash}` : ''
  lines.push(
    `结果：${report.errors.length} 个错误，${report.warnings.length} 个警告${report.strict ? '（strict）' : ''}${hashSuffix}`,
  )
  if (report.exitCode !== 0 && report.strict && report.errors.length === 0) {
    lines.push('提示：--strict 下警告视为失败；去掉 --strict 仅告警。')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI entry for `ast doctor`
// ---------------------------------------------------------------------------

export const DOCTOR_HELP = `Usage: ast doctor [--workspace <dir>] [--json] [--strict] [--init-profile]

Read-only environment checks (never installs dsh, never creates/overwrites profiles):
  - Node version against dsh ${DSH_EXPECTED_VERSION} requirement ${NODE_REQUIRED_RANGE}
  - runtime-manifest presence, contract_hash and freshness (AST_CONTRACT_STALE)
  - effective config: canonical + .ast overlay status, field sources, diff and hashes
  - dsh executable + version (expected ${DSH_EXPECTED_VERSION})
  - model config from ~/.ast/config.json, .ast/config.json, or AST_CONFIG
  - apiKeyEnv presence (present/missing, redacted; never prints secret values)
  - DSH_HOME / profile ${DEFAULT_PROFILE_NAME} existence

Options:
  --workspace <dir>  Project workspace containing .ast/ (default: current directory)
  --json             Print a machine-readable report
  --strict           Exit non-zero on warnings (e.g. unsupported Node)
  --init-profile     Reserved for T3.1 (not implemented; performs no writes)
  -h, --help         Show this help`

export interface DoctorIo {
  writeStdout: (text: string) => void
  writeStderr: (text: string) => void
}

const defaultIo: DoctorIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface DoctorFlags {
  workspace: string | undefined
  json: boolean
  strict: boolean
  initProfile: boolean
  help: boolean
}

function parseDoctorArgs(args: string[]): DoctorFlags {
  const parsed = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      json: { type: 'boolean' },
      strict: { type: 'boolean' },
      'init-profile': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })
  return {
    workspace: parsed.values.workspace,
    json: parsed.values.json === true,
    strict: parsed.values.strict === true,
    initProfile: parsed.values['init-profile'] === true,
    help: parsed.values.help === true,
  }
}

export function runDoctor(
  argv: string[],
  deps: PartialDoctorDeps = {},
  io: DoctorIo = defaultIo,
): number {
  let flags: DoctorFlags
  try {
    flags = parseDoctorArgs(argv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.writeStderr(
      `参数错误：${message} [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]\n运行 ast doctor --help 查看用法\n`,
    )
    return 1
  }

  if (flags.help) {
    io.writeStdout(`${DOCTOR_HELP}\n`)
    return 0
  }

  if (flags.initProfile) {
    const message =
      'ast doctor --init-profile 由 T3.1 实现；本版本不创建/修改任何 profile 或 DSH_HOME 文件'
    if (flags.json) {
      io.writeStdout(
        `${JSON.stringify(
          { ok: false, error: { code: CLI_ERROR_CODES.AST_NOT_IMPLEMENTED, message } },
          null,
          2,
        )}\n`,
      )
    } else {
      io.writeStderr(`${message} [${CLI_ERROR_CODES.AST_NOT_IMPLEMENTED}]\n`)
    }
    return 1
  }

  const report = buildDoctorReport(
    {
      ...deps,
      ...(flags.workspace !== undefined
        ? { workspace: resolve(deps.cwd ?? process.cwd(), flags.workspace) }
        : {}),
    },
    { strict: flags.strict },
  )
  if (flags.json) {
    io.writeStdout(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    io.writeStdout(`${renderDoctorReport(report)}\n`)
  }
  return report.exitCode
}
