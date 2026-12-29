/**
 * Role agent preset generator for @ast/runtime-dsh.
 *
 * One `ast-<role>` dsh agent-preset declaration per canonical AGI role plus one
 * leaf preset per manifest specialist, derived only from the generated
 * runtime-manifest. Specialists stay outside `manifest.roles` / `roster`; their
 * presets are leaf-shaped (no tool-subagent). Generated files live under
 * packages/runtime-dsh/presets/ and are applied by the bundle's
 * `dsh.bundle.patch` list (see package.json). Regeneration is deterministic and
 * idempotent; nothing here writes SKILL.md or the AGI source tree.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  validateRuntimeManifest,
  type Role,
  type RuntimeManifest,
  type SpecialistEntry,
} from '@ast/contracts'
import {
  AST_PRESET_PREFIX,
  SUBAGENT_PROVIDER,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_PACKAGE,
  buildRoleDelegationPolicy,
  type RoleDelegationPolicy,
} from './subagent-bridge.js'
import {
  DELEGATE_TOKEN_ENV,
  buildDelegateMcpClientPlugin,
  type DelegateMcpClientPluginRow,
  type DelegateMcpLaunchOptions,
} from './delegate-mcp.js'
import { RUNTIME_DHS_LAYOUT } from './package-root.js'

const PACKAGE_ROOT = RUNTIME_DHS_LAYOUT.packageRoot
const RUNTIME_ROOT = RUNTIME_DHS_LAYOUT.runtimeRoot

export const PRESET_GENERATED_HEADER = 'GENERATED — do not edit by hand; regenerate with `pnpm build:presets`'
export const PRESET_PREFIX = AST_PRESET_PREFIX
export const ROLE_PLUGIN_PACKAGE = '@ast/runtime-dsh/role-plugin'
export const AGENT_PRESET_PACKAGE = '@deepseek-ai/dsh-agent-preset'
export const TOOL_SUBAGENT_PACKAGE = SUBAGENT_TOOL_PACKAGE
export const COMPACTION_GROUP_ID = 'compaction'
export const COMPACTION_BASIC_PACKAGE = '@deepseek-ai/dsh-compaction-basic'
export const COMMAND_COMPACT_PACKAGE = '@deepseek-ai/dsh-command-compact'
export const TOOL_RESULT_PRUNER_PACKAGE = '@deepseek-ai/dsh-compaction-tool-result-pruner'
export const TOOL_WEB_PACKAGE = '@deepseek-ai/dsh-tool-web'
export const TOOL_WEB_CONFIG = Object.freeze({ fetch: true, searchTimeoutMs: 60_000 })
export const TOOL_FS_PACKAGE = '@deepseek-ai/dsh-tool-fs'
export const TOOL_FS_SEARCH_PACKAGE = '@deepseek-ai/dsh-tool-fs-search'
export const TOOL_BASH_PACKAGE = '@deepseek-ai/dsh-tool-bash'
export const TOOL_PWSH_PACKAGE = '@deepseek-ai/dsh-tool-pwsh'
export const TOOL_JOBS_PACKAGE = '@deepseek-ai/dsh-tool-jobs'
export const TOOL_FS_SEARCH_CONFIG = Object.freeze({ sampleOverCapGlobResults: false })
export const TOOL_RESULT_PRUNER_CONFIG = Object.freeze({
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
})
export const DEFAULT_MANIFEST_PATH = join(
  RUNTIME_ROOT,
  'packages',
  'contracts',
  'generated',
  'runtime-manifest.json',
)
export const DEFAULT_PRESETS_DIR = join(PACKAGE_ROOT, 'presets')
export const PRESET_FILE_PATTERN = /^ast-[a-z0-9-]+\.patch\.yml$/

const ROLE_ID_RE = /^[a-z0-9][a-z0-9-]*$/

export interface RolePresetSkills {
  readonly required: readonly string[]
  readonly optional: readonly string[]
  readonly harnessSpecific: readonly string[]
  readonly recommendedExternal: readonly string[]
}

export interface RolePreset {
  readonly roleId: string
  readonly presetId: string
  readonly order: number
  readonly name: string
  readonly description: string
  readonly persona: string
  readonly skills: RolePresetSkills
  readonly delegation: RoleDelegationPolicy
  /** Path relative to packages/runtime-dsh, e.g. presets/ast-ceo.patch.yml */
  readonly relativePath: string
  readonly content: string
}

export interface WritePresetsOptions {
  readonly manifestPath?: string
  readonly outDir?: string
  readonly manifest?: RuntimeManifest
}

export interface WritePresetsResult {
  readonly manifestPath: string | null
  readonly outDir: string
  readonly contractHash: string
  readonly presets: readonly RolePreset[]
  readonly written: readonly string[]
  readonly unchanged: readonly string[]
  readonly removed: readonly string[]
}

export interface RawYaml {
  /** Pre-rendered YAML scalar/expression, e.g. a Cordis `!!js` tag. */
  readonly __rawYaml: string
}
type YamlValue = string | number | boolean | null | RawYaml | readonly YamlValue[] | { readonly [key: string]: YamlValue }

function rawYaml(expression: string): RawYaml {
  return { __rawYaml: expression }
}

function isRawYaml(value: YamlValue): value is RawYaml {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { __rawYaml?: unknown }).__rawYaml === 'string' && Object.keys(value).length === 1
}

function isRecord(value: unknown): value is Record<string, YamlValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isYamlArray(value: YamlValue): value is readonly YamlValue[] {
  return Array.isArray(value)
}

const YAML_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/

function emitScalar(value: string | number | boolean | null): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

function emitBlockLines(text: string, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.length === 0 ? '' : `${pad}${line}`))
}

function emitObject(object: Record<string, YamlValue>, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined) continue
    const keyText = YAML_KEY_RE.test(key) ? key : JSON.stringify(key)
    if (isRawYaml(value)) {
      lines.push(`${pad}${keyText}: ${value.__rawYaml}`)
      continue
    }
    if (typeof value === 'string' && value.includes('\n')) {
      lines.push(`${pad}${keyText}: |-`)
      lines.push(...emitBlockLines(value, indent + 2))
    } else if (isYamlArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${keyText}: []`)
      } else {
        lines.push(`${pad}${keyText}:`)
        lines.push(...emitArray(value, indent + 2))
      }
    } else if (isRecord(value)) {
      if (Object.keys(value).length === 0) {
        lines.push(`${pad}${keyText}: {}`)
      } else {
        lines.push(`${pad}${keyText}:`)
        lines.push(...emitObject(value, indent + 2))
      }
    } else {
      lines.push(`${pad}${keyText}: ${emitScalar(value)}`)
    }
  }
  return lines
}

function emitArray(items: readonly YamlValue[], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of items) {
    if (isRawYaml(item)) {
      lines.push(`${pad}- ${item.__rawYaml}`)
    } else if (isYamlArray(item)) {
      if (item.length === 0) {
        lines.push(`${pad}- []`)
      } else {
        lines.push(`${pad}-`)
        lines.push(...emitArray(item, indent + 2))
      }
    } else if (isRecord(item)) {
      if (Object.keys(item).length === 0) {
        lines.push(`${pad}- {}`)
      } else {
        const objectLines = emitObject(item, indent + 2)
        const first = objectLines[0]
        if (first === undefined) continue
        objectLines[0] = `${pad}- ${first.slice(indent + 2)}`
        lines.push(...objectLines)
      }
    } else if (typeof item === 'string' && item.includes('\n')) {
      lines.push(`${pad}- |-`)
      lines.push(...emitBlockLines(item, indent + 2))
    } else {
      lines.push(`${pad}- ${emitScalar(item)}`)
    }
  }
  return lines
}

/** Deterministic YAML block serializer for the preset data shapes (no external dependency). */
export function toYaml(value: YamlValue): string {
  if (isRawYaml(value)) return `${value.__rawYaml}\n`
  if (isYamlArray(value)) return `${emitArray(value, 0).join('\n')}\n`
  if (isRecord(value)) return `${emitObject(value, 0).join('\n')}\n`
  return `${emitScalar(value)}\n`
}

function assertRoleId(roleId: string): void {
  if (!ROLE_ID_RE.test(roleId)) {
    throw new Error(`invalid canonical role id for preset generation: ${JSON.stringify(roleId)}`)
  }
}

export function presetIdForRole(roleId: string): string {
  assertRoleId(roleId)
  return `${PRESET_PREFIX}${roleId}`
}

export function presetFilenameForRole(roleId: string): string {
  return `${presetIdForRole(roleId)}.patch.yml`
}

export function buildRolePersona(
  role: Role,
  presetId: string = presetIdForRole(role.id),
  manifest?: RuntimeManifest,
): string {
  const outputs = role.outputs.map((output) => `- ${output}`).join('\n')
  const lines = [
    `你是 AGI-Super-Team 的 ${role.name}（角色 ID: ${role.id}），由 AST Conductor 的 ${presetId} preset 启动。`,
    `身份: ${role.name} (role: ${role.id})`,
    `focus: ${role.focus}`,
    `trigger: ${role.trigger}`,
    `outputs（交付型任务才产出以下 outputs 交付物；是否属于交付型任务由你判断）:\n${outputs}`,
    `boundary: ${role.boundary}`,
    `do_not_use_when: ${role.do_not_use_when}`,
    '只使用当前角色 scope 内由 AST skill provider 提供的 skill；不要加载或声称使用白名单之外的 skill，也不要越权代替其他角色作决定。',
  ]
  if (manifest !== undefined && role.id === manifest.hierarchy.coordinator) {
    lines.push(...coordinatorPersonaLines(manifest))
  }
  return lines.join('\n')
}

function coordinatorPersonaLines(manifest: RuntimeManifest): string[] {
  const lines = [
    '协调职责:',
    '- 简单问题或你本人足以判断的问题：直接回答，不要为了形式调用下级。',
    '- 用户意图不明确时：先只问一个澄清问题，不要猜测后直接委派。',
    '- 需要专业能力时：用 ast_delegate 组织下级 C-suite，写清任务背景和期望产出；拿到结果后综合作答，并说明关键分歧与未完成项。',
  ]
  const intent = manifest.intent
  if (intent === undefined || !Array.isArray(intent.routes) || intent.routes.length === 0) return lines
  lines.push('意图路由参考（来自 runtime manifest 的 intent 配置；这是参考，不是关键词表，不要机械匹配关键词，结合团队名册和你的判断决定由谁负责）:')
  lines.push(`policy: ${intent.policy}`)
  lines.push('routes:')
  for (const route of intent.routes) {
    const supporting = route.supporting.length > 0 ? route.supporting.join(', ') : '(无)'
    lines.push(
      `- intent: ${route.intent} | primary: ${route.primary} | supporting: ${supporting} | keywords（仅供参考）: ${route.keywords.join(', ')}`,
    )
  }
  lines.push(
    `escalation: primary=${intent.escalation.primary}; when: ${intent.escalation.when.join('；')}; keywords（仅供参考）: ${intent.escalation.keywords.join(', ')}`,
  )
  lines.push(`fallback: ${intent.fallback}`)
  return lines
}

function orderedCanonicalRoles(manifest: RuntimeManifest): Role[] {
  const canonical = manifest.roles
    .filter((role) => role.origin === 'canonical')
    .slice()
    .sort((left, right) => left.id.localeCompare(right.id))
  const rosterIds = [...manifest.roster.ids].sort()
  if (canonical.length !== rosterIds.length) {
    throw new Error(
      `canonical role count (${canonical.length}) does not match roster ids (${rosterIds.length}); regenerate runtime-manifest with pnpm sync:agi`,
    )
  }
  for (let index = 0; index < rosterIds.length; index += 1) {
    const role = canonical[index]
    const rosterId = rosterIds[index]
    if (role === undefined || rosterId === undefined || role.id !== rosterId) {
      throw new Error(
        `canonical roles do not match manifest roster at index ${index}: role=${role?.id ?? '(missing)'} roster=${rosterId ?? '(missing)'}`,
      )
    }
  }
  return canonical
}

function presetOrder(index: number): number {
  return 10 + index * 10
}

export type RolePresetConfig = {
  id: string
  name: string
  description: string
  order: number
  plugins: YamlValue[]
}

/**
 * Standard dsh compaction group: Host-level compaction rows are disabled by
 * sdk-preset and must be declared per preset, otherwise auto compact never
 * runs. Values match dsh's standard preset (compaction-basic uses its defaults:
 * thresholdRatio 0.8 / headroomTokens 65536 / retainRatio 0.16).
 */
export function buildCompactionGroup(): YamlValue {
  return {
    id: COMPACTION_GROUP_ID,
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, toolResultPruner: true },
    config: [
      {
        id: 'compaction-basic',
        name: COMPACTION_BASIC_PACKAGE,
      },
      {
        id: 'command-compact',
        name: COMMAND_COMPACT_PACKAGE,
      },
      {
        id: 'tool-result-pruner',
        name: TOOL_RESULT_PRUNER_PACKAGE,
        config: {
          thresholdChars: TOOL_RESULT_PRUNER_CONFIG.thresholdChars,
          headChars: TOOL_RESULT_PRUNER_CONFIG.headChars,
          tailChars: TOOL_RESULT_PRUNER_CONFIG.tailChars,
        },
      },
    ],
  }
}

/**
 * Execution tools every role preset mounts: filesystem read/write/edit/patch,
 * glob/grep discovery, shell bash (pwsh on Windows) and background job control.
 * Host services (sandbox policy, shell env, working directory) stay on the
 * host plane; AST's declaredTools allowlist in bundle.patch.yml must match.
 */
export function executionToolPlugins(): YamlValue[] {
  return [
    {
      id: 'tool-bash',
      name: TOOL_BASH_PACKAGE,
      disabled: rawYaml("!!js process.platform === 'win32'"),
    },
    {
      id: 'tool-pwsh',
      name: TOOL_PWSH_PACKAGE,
      disabled: rawYaml("!!js process.platform !== 'win32'"),
    },
    {
      id: 'tool-fs',
      name: TOOL_FS_PACKAGE,
    },
    {
      id: 'tool-fs-search',
      name: TOOL_FS_SEARCH_PACKAGE,
      config: {
        sampleOverCapGlobResults: TOOL_FS_SEARCH_CONFIG.sampleOverCapGlobResults,
      },
    },
    {
      id: 'tool-jobs',
      name: TOOL_JOBS_PACKAGE,
    },
  ]
}

function rolePresetSkills(role: Role): RolePresetSkills {
  return {
    required: [...role.skills.required],
    optional: [...role.skills.optional],
    harnessSpecific: [...role.skills.harness_specific],
    recommendedExternal: [...role.skills.recommended_external],
  }
}

export function buildRolePresetConfig(manifest: RuntimeManifest, role: Role, index: number): RolePresetConfig {
  const presetId = presetIdForRole(role.id)
  const order = presetOrder(index)
  const persona = buildRolePersona(role, presetId, manifest)
  const delegation = buildRoleDelegationPolicy(manifest, role.id)
  const skills = rolePresetSkills(role)
  const plugins: YamlValue[] = [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: persona },
    },
    {
      id: 'ast-role',
      name: ROLE_PLUGIN_PACKAGE,
      config: {
        role: role.id,
        preset: presetId,
        skills: {
          required: skills.required,
          optional: skills.optional,
          harnessSpecific: skills.harnessSpecific,
          recommendedExternal: skills.recommendedExternal,
        },
      },
    },
    {
      id: 'skill-filesystem',
      name: '@deepseek-ai/dsh-skill-filesystem',
      config: {
        includeDefaultRoots: false,
        customSkillDirs: [],
        watch: false,
      },
    },
    {
      id: 'tool-skill',
      name: '@deepseek-ai/dsh-tool-skill',
    },
    {
      id: 'tool-web',
      name: TOOL_WEB_PACKAGE,
      config: TOOL_WEB_CONFIG,
    },
    ...executionToolPlugins(),
  ]

  if (delegation.mountsSubagentTool) {
    // Bind a legal default because dsh inherits the parent preset when
    // `agent_preset` is omitted, which would let a role re-spawn itself.
    const defaultPreset = delegation.defaultAgentPreset
    if (defaultPreset === null) {
      throw new Error(`delegation policy for ${role.id} has no default agent preset`)
    }
    plugins.push({
      id: 'tool-subagent',
      name: SUBAGENT_TOOL_PACKAGE,
      config: {
        provider: SUBAGENT_PROVIDER,
        toolName: SUBAGENT_TOOL_NAME,
        agentPreset: defaultPreset,
        allowedAgentPresets: [...delegation.allowedAgentPresets],
        maxDepth: delegation.maxDepth,
      },
    })
  }

  plugins.push(buildCompactionGroup())

  return {
    id: presetId,
    name: role.name,
    description: role.focus,
    order,
    plugins,
  }
}

export interface SpecialistPresetEntry {
  readonly parentId: string
  readonly specialist: SpecialistEntry
}

function bulletLines(items: readonly string[]): string {
  return items.length === 0 ? '- (无)' : items.map((item) => `- ${item}`).join('\n')
}

export function buildSpecialistPersona(
  manifest: RuntimeManifest,
  specialist: SpecialistEntry,
  parentId: string,
  presetId: string = presetIdForRole(specialist.id),
): string {
  const parentRole = manifest.roles.find((role) => role.id === parentId)
  const parentLabel =
    parentRole === undefined
      ? `manager ${parentId}`
      : `${parentRole.name}（manager: ${parentId}）`
  const lines = [
    `你是 AGI-Super-Team 的 ${specialist.name}（specialist ID: ${specialist.id}），由 AST Conductor 的 ${presetId} preset 启动，由 ${parentLabel}调用。`,
    `身份: ${specialist.name} (role: ${specialist.id})`,
    `focus: ${specialist.trigger}`,
    `outputs（交付型任务才产出以下 outputs 交付物；是否属于交付型任务由你判断）:\n${bulletLines(specialist.outputs)}`,
    `boundary: ${specialist.boundary}`,
    `do_not_use_when: ${specialist.do_not_use_when}`,
    `required_inputs:\n${bulletLines(specialist.required_inputs)}`,
    `acceptance:\n${bulletLines(specialist.acceptance)}`,
    `partners: ${specialist.partners.length > 0 ? specialist.partners.join(', ') : '(无)'}`,
    `职责边界: 你是被 ${parentLabel}调用的叶子专家，不能再委派其他角色或专家；只完成本专业范围内的交付物，遇到越界任务如实说明，交由所属 manager 或 CEO 协调。`,
    '只使用当前角色 scope 内由 AST skill provider 提供的 skill；不要加载或声称使用白名单之外的 skill，也不要越权代替其他角色作决定。',
  ]
  return lines.join('\n')
}

function orderedSpecialists(manifest: RuntimeManifest): SpecialistPresetEntry[] {
  const entries: SpecialistPresetEntry[] = []
  const seen = new Set<string>()
  for (const [parentId, group] of Object.entries(manifest.specialists)) {
    for (const specialist of group.specialists) {
      if (seen.has(specialist.id)) {
        throw new Error(`duplicate specialist id in manifest: ${specialist.id}`)
      }
      seen.add(specialist.id)
      entries.push({ parentId, specialist })
    }
  }
  return entries.sort((left, right) => left.specialist.id.localeCompare(right.specialist.id))
}

function buildSpecialistPresetConfig(
  manifest: RuntimeManifest,
  entry: SpecialistPresetEntry,
  order: number,
): RolePresetConfig {
  const { parentId, specialist } = entry
  const presetId = presetIdForRole(specialist.id)
  const persona = buildSpecialistPersona(manifest, specialist, parentId, presetId)
  const plugins: YamlValue[] = [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: persona },
    },
    {
      id: 'ast-role',
      name: ROLE_PLUGIN_PACKAGE,
      config: {
        role: specialist.id,
        preset: presetId,
        skills: {
          required: [],
          optional: [],
          harnessSpecific: [],
          recommendedExternal: [],
        },
      },
    },
    {
      id: 'skill-filesystem',
      name: '@deepseek-ai/dsh-skill-filesystem',
      config: {
        includeDefaultRoots: false,
        customSkillDirs: [],
        watch: false,
      },
    },
    {
      id: 'tool-skill',
      name: '@deepseek-ai/dsh-tool-skill',
    },
    {
      id: 'tool-web',
      name: TOOL_WEB_PACKAGE,
      config: TOOL_WEB_CONFIG,
    },
    ...executionToolPlugins(),
    buildCompactionGroup(),
  ]
  return {
    id: presetId,
    name: specialist.name,
    description: specialist.trigger,
    order,
    plugins,
  }
}

function buildSpecialistPreset(
  manifest: RuntimeManifest,
  entry: SpecialistPresetEntry,
  index: number,
): RolePreset {
  const { specialist } = entry
  const presetId = presetIdForRole(specialist.id)
  const order = presetOrder(index)
  const persona = buildSpecialistPersona(manifest, specialist, entry.parentId, presetId)
  const delegation = buildRoleDelegationPolicy(manifest, specialist.id)
  const skills: RolePresetSkills = {
    required: [],
    optional: [],
    harnessSpecific: [],
    recommendedExternal: [],
  }
  const config = buildSpecialistPresetConfig(manifest, entry, order)
  const declaration: YamlValue = [
    {
      insert: [
        {
          id: `preset-${presetId}`,
          name: AGENT_PRESET_PACKAGE,
          config,
        },
      ],
    },
  ]
  const sourceCommit = manifest.source.commit.slice(0, 12)
  const content = [
    `# ${PRESET_GENERATED_HEADER}`,
    `# Source: packages/contracts/generated/runtime-manifest.json (${manifest.source.repo}@${sourceCommit}, contract_hash=${manifest.contract_hash})`,
    `# Specialist preset ${presetId}: ${specialist.name} (specialist=${specialist.id}, parent=${entry.parentId})`,
    toYaml(declaration).trimEnd(),
    '',
  ].join('\n')
  return {
    roleId: specialist.id,
    presetId,
    order,
    name: specialist.name,
    description: specialist.trigger,
    persona,
    skills,
    delegation,
    relativePath: `presets/${presetFilenameForRole(specialist.id)}`,
    content,
  }
}

function buildPreset(manifest: RuntimeManifest, role: Role, index: number): RolePreset {
  const presetId = presetIdForRole(role.id)
  const order = presetOrder(index)
  const persona = buildRolePersona(role, presetId, manifest)
  const delegation = buildRoleDelegationPolicy(manifest, role.id)
  const skills = rolePresetSkills(role)
  const config = buildRolePresetConfig(manifest, role, index)
  const declaration: YamlValue = [
    {
      insert: [
        {
          id: `preset-${presetId}`,
          name: AGENT_PRESET_PACKAGE,
          config,
        },
      ],
    },
  ]
  const sourceCommit = manifest.source.commit.slice(0, 12)
  const content = [
    `# ${PRESET_GENERATED_HEADER}`,
    `# Source: packages/contracts/generated/runtime-manifest.json (${manifest.source.repo}@${sourceCommit}, contract_hash=${manifest.contract_hash})`,
    `# Role preset ${presetId}: ${role.name} (role=${role.id})`,
    toYaml(declaration).trimEnd(),
    '',
  ].join('\n')
  return {
    roleId: role.id,
    presetId,
    order,
    name: role.name,
    description: role.focus,
    persona,
    skills,
    delegation,
    relativePath: `presets/${presetFilenameForRole(role.id)}`,
    content,
  }
}

export function buildRolePresets(manifest: RuntimeManifest): RolePreset[] {
  const roles = orderedCanonicalRoles(manifest)
  const canonicalPresets = roles.map((role, index) => buildPreset(manifest, role, index))
  const canonicalIds = new Set(roles.map((role) => role.id))
  const specialists = orderedSpecialists(manifest)
  for (const entry of specialists) {
    if (canonicalIds.has(entry.specialist.id)) {
      throw new Error(`specialist id collides with canonical role id: ${entry.specialist.id}`)
    }
    assertRoleId(entry.specialist.id)
  }
  const specialistPresets = specialists.map((entry, index) =>
    buildSpecialistPreset(manifest, entry, roles.length + index),
  )
  return [...canonicalPresets, ...specialistPresets]
}

/** Per-role process launch patch: `dsh --profile ast-conductor --patch <this file>`. */
export function renderRoleDefaultPatch(roleId: string): string {
  const presetId = presetIdForRole(roleId)
  const patch: YamlValue = [
    {
      id: 'agent-preset-registry',
      config: { default: presetId },
    },
  ]
  return [
    `# ${PRESET_GENERATED_HEADER}`,
    `# Per-role dsh process launch patch: agent-preset-registry.config.default = ${presetId}`,
    toYaml(patch).trimEnd(),
    '',
  ].join('\n')
}

export interface CeoDelegateMcpPatchOptions {
  readonly url?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly toolCallTimeoutMs?: number
  readonly childRunTimeoutMs?: number
}

/**
 * Per-process launch patch for the coordinator (CEO) session.
 *
 * dsh-mcp-client preset rows cannot be patched by id: `--patch` must restate
 * the whole preset declaration. This renders the complete coordinator preset
 * (including compaction) and appends the ast_delegate MCP client row with the
 * runtime URL. The bearer token stays a `${credential:...}` reference resolved
 * from the child process env, never a literal in this file.
 */
export function renderCeoDelegateMcpPatch(
  manifest: RuntimeManifest,
  options: CeoDelegateMcpPatchOptions = {},
): string {
  const roles = orderedCanonicalRoles(manifest)
  const coordinatorId = manifest.hierarchy.coordinator
  const index = roles.findIndex((role) => role.id === coordinatorId)
  const role = index === -1 ? undefined : roles[index]
  if (role === undefined) {
    throw new Error(`coordinator role ${JSON.stringify(coordinatorId)} has no canonical preset`)
  }
  const config = buildRolePresetConfig(manifest, role, index)
  const launchOptions: DelegateMcpLaunchOptions = {
    ...(options.url !== undefined ? { url: options.url } : {}),
    env: options.env ?? process.env,
    ...(options.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: options.toolCallTimeoutMs } : {}),
    ...(options.childRunTimeoutMs !== undefined ? { childRunTimeoutMs: options.childRunTimeoutMs } : {}),
  }
  const mcpRow: DelegateMcpClientPluginRow = buildDelegateMcpClientPlugin(launchOptions)
  config.plugins.push(mcpRow as unknown as YamlValue)
  const patch: YamlValue = [{ id: `preset-${config.id}`, config }]
  return [
    `# Generated launch patch: restates preset-${config.id} with the coordinator-only ast_delegate MCP client row.`,
    `# URL is supplied at runtime; the bearer token is referenced as \${credential:${DELEGATE_TOKEN_ENV}} and never written to disk.`,
    toYaml(patch).trimEnd(),
    '',
  ].join('\n')
}

export function loadRuntimeManifestFile(manifestPath: string = DEFAULT_MANIFEST_PATH): RuntimeManifest {
  if (!existsSync(manifestPath)) {
    throw new Error(`runtime-manifest not found at ${manifestPath}; run pnpm sync:agi first`)
  }
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return validateRuntimeManifest(parsed)
}

export function writePresets(options: WritePresetsOptions = {}): WritePresetsResult {
  const outDir = resolve(options.outDir ?? DEFAULT_PRESETS_DIR)
  const manifestPath = options.manifest === undefined ? resolve(options.manifestPath ?? DEFAULT_MANIFEST_PATH) : null
  const manifest = options.manifest ?? loadRuntimeManifestFile(manifestPath ?? DEFAULT_MANIFEST_PATH)
  const presets = buildRolePresets(manifest)
  mkdirSync(outDir, { recursive: true })

  const written: string[] = []
  const unchanged: string[] = []
  const wanted = new Set<string>()
  for (const preset of presets) {
    const filename = basename(preset.relativePath)
    wanted.add(filename)
    const target = join(outDir, filename)
    if (existsSync(target) && readFileSync(target, 'utf8') === preset.content) {
      unchanged.push(filename)
      continue
    }
    writeFileSync(target, preset.content, 'utf8')
    written.push(filename)
  }

  const removed: string[] = []
  for (const filename of readdirSync(outDir).sort()) {
    if (!PRESET_FILE_PATTERN.test(filename) || wanted.has(filename)) continue
    const target = join(outDir, filename)
    const firstLine = readFileSync(target, 'utf8').split('\n', 1)[0] ?? ''
    if (!firstLine.includes('GENERATED — do not edit by hand')) continue
    unlinkSync(target)
    removed.push(filename)
  }

  return {
    manifestPath,
    outDir,
    contractHash: manifest.contract_hash,
    presets,
    written,
    unchanged,
    removed,
  }
}
