import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { AST_ERROR_CODES, RoleIdSchema } from '@ast/contracts'
import { CLI_ERROR_CODES } from './codes.js'

/**
 * Model config loading/merging for `ast doctor` (ADR-0002).
 *
 * Sources, in merge order (later wins, roleModels keys merge):
 *   1. `~/.ast/config.json`
 *   2. `<cwd>/.ast/config.json`
 * If `AST_CONFIG` is set it is the sole source (explicit override).
 *
 * Secrets never live in config: only the env var NAME (`apiKeyEnv`) is stored.
 * This module never returns or formats an API key value; presence is checked
 * separately by `apiKeyPresence`, which only returns a redacted status string.
 */

export const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/
export const HTTP_URL_RE = /^https?:\/\/[^\s]+$/

/** Fields that must never appear in config (secrets belong in env vars). */
export const SECRET_FIELD_RE =
  /^(?:api[_-]?key|key|secret|client[_-]?secret|token|password|passwd|authorization|access[_-]?token|access[_-]?secret|bearer|credential)$/i

export const MODEL_CONFIG_FIELDS = [
  'baseURL',
  'apiKeyEnv',
  'defaultModel',
  'roleModels',
  'timeoutMs',
  'streamIdleTimeoutMs',
] as const

export type ModelConfigField = (typeof MODEL_CONFIG_FIELDS)[number]

const CONFIG_SOURCE_LABELS = {
  home: '~/.ast/config.json',
  project: '.ast/config.json',
  env: 'AST_CONFIG',
} as const

export type ConfigSource = keyof typeof CONFIG_SOURCE_LABELS

export interface ModelsConfig {
  baseURL: string
  apiKeyEnv: string
  defaultModel: string
  roleModels: Record<string, string>
  timeoutMs?: number
  streamIdleTimeoutMs?: number
}

export interface ConfigIssue {
  code: string
  source: ConfigSource
  message: string
  /** Distinguishes pasted-secret failures without changing doctor's AST_SCHEMA_INVALID contract. */
  kind?: 'invalid' | 'plaintext_secret'
}

export interface LoadedConfig {
  found: boolean
  sources: ConfigSource[]
  displayPaths: string[]
  models: ModelsConfig | null
  issues: ConfigIssue[]
  /** Merge source per field (explicit/default sources are added by the config command). */
  fieldSources?: Partial<Record<ModelConfigField, ConfigSource>>
  roleModelSources?: Record<string, ConfigSource>
}

export interface ModelFieldValues {
  baseURL: string
  apiKeyEnv: string
  defaultModel: string
  roleModels: Record<string, string>
  timeoutMs: number
  streamIdleTimeoutMs: number
}

export type ModelFieldValidation<K extends ModelConfigField> =
  | { ok: true; value: ModelFieldValues[K] }
  | { ok: false; kind: 'invalid' | 'plaintext_secret'; message: string }

/**
 * Single field validation source shared by config loading (`ast doctor`) and
 * the `ast config` write commands. Secret-looking values are never echoed.
 */
export function validateModelField<K extends ModelConfigField>(
  field: K,
  raw: unknown,
): ModelFieldValidation<K> {
  const invalid = (message: string): ModelFieldValidation<K> => ({ ok: false, kind: 'invalid', message })
  const secret = (message: string): ModelFieldValidation<K> => ({
    ok: false,
    kind: 'plaintext_secret',
    message,
  })

  switch (field) {
    case 'baseURL': {
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        return invalid('baseURL 必须是非空字符串')
      }
      const trimmed = raw.trim().replace(/\/+$/, '')
      if (!HTTP_URL_RE.test(trimmed)) return invalid('baseURL 必须是 http(s) URL')
      if (/\/chat\/completions$/i.test(trimmed)) {
        return invalid('baseURL 必须是 API root，不能是完整的 /chat/completions 地址')
      }
      return { ok: true, value: trimmed as ModelFieldValues[K] }
    }
    case 'apiKeyEnv': {
      // Never echo the value: a user may paste a real key here by mistake.
      if (typeof raw !== 'string' || !ENV_VAR_NAME_RE.test(raw)) {
        return secret('apiKeyEnv 必须是环境变量名（大写字母、数字、下划线），不得写入密钥值')
      }
      return { ok: true, value: raw as ModelFieldValues[K] }
    }
    case 'defaultModel': {
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        return invalid('defaultModel 必须是非空字符串')
      }
      return { ok: true, value: raw.trim() as ModelFieldValues[K] }
    }
    case 'roleModels': {
      if (!isRecord(raw)) return invalid('roleModels 必须是 角色→模型 的对象')
      const roleModels: Record<string, string> = {}
      for (const [role, model] of Object.entries(raw)) {
        if (!RoleIdSchema.safeParse(role).success) {
          if (SECRET_FIELD_RE.test(role)) {
            return secret(`roleModels 含禁止字段 ${role}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`)
          }
          return invalid(`roleModels.${role || '(empty)'} 的角色名必须是 canonical kebab-case 或 local:/project: 前缀`)
        }
        if (typeof model !== 'string' || model.trim().length === 0) {
          return invalid(`roleModels.${role} 必须是非空模型 id`)
        }
        roleModels[role] = model.trim()
      }
      return { ok: true, value: roleModels as ModelFieldValues[K] }
    }
    case 'timeoutMs': {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1000 || raw > 600000) {
        return invalid('timeoutMs 必须是 1000–600000 的整数')
      }
      return { ok: true, value: raw as ModelFieldValues[K] }
    }
    case 'streamIdleTimeoutMs': {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1000 || raw > 3600000) {
        return invalid('streamIdleTimeoutMs 必须是 1000–3600000 的整数')
      }
      return { ok: true, value: raw as ModelFieldValues[K] }
    }
  }
}

export interface LoadConfigOptions {
  cwd?: string
  home?: string
  env?: Record<string, string | undefined>
}

type RawBlock = Record<string, unknown>

interface PartialModels {
  baseURL?: string
  apiKeyEnv?: string
  defaultModel?: string
  roleModels?: Record<string, string>
  timeoutMs?: number
  streamIdleTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function secretFieldIssue(key: string, source: ConfigSource): ConfigIssue {
  return {
    code: AST_ERROR_CODES.AST_SCHEMA_INVALID,
    source,
    message: `配置含禁止字段 ${key}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`,
    kind: 'plaintext_secret',
  }
}

interface RawFileResult {
  source: ConfigSource
  block?: RawBlock
  issues: ConfigIssue[]
}

function extractRawBlock(raw: unknown, source: ConfigSource): { block?: RawBlock; issues: ConfigIssue[] } {
  if (!isRecord(raw)) {
    return {
      issues: [{ code: AST_ERROR_CODES.AST_SCHEMA_INVALID, source, message: '配置根节点必须是 JSON 对象' }],
    }
  }
  const issues: ConfigIssue[] = []
  let block: RawBlock
  if ('models' in raw) {
    if (!isRecord(raw.models)) {
      return {
        issues: [{ code: AST_ERROR_CODES.AST_SCHEMA_INVALID, source, message: 'models 必须是 JSON 对象' }],
      }
    }
    block = raw.models
    for (const key of Object.keys(raw)) {
      if (key !== 'models' && SECRET_FIELD_RE.test(key)) issues.push(secretFieldIssue(key, source))
    }
  } else {
    block = raw
  }
  for (const key of Object.keys(block)) {
    if (SECRET_FIELD_RE.test(key)) issues.push(secretFieldIssue(key, source))
  }
  if (issues.length > 0) return { issues }
  return { block, issues: [] }
}

function readConfigFile(path: string, source: ConfigSource): RawFileResult {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {
      source,
      issues: [{ code: AST_ERROR_CODES.AST_SCHEMA_INVALID, source, message: '配置文件无法读取' }],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {
      source,
      issues: [{ code: AST_ERROR_CODES.AST_SCHEMA_INVALID, source, message: '配置文件不是合法 JSON' }],
    }
  }
  const extracted = extractRawBlock(parsed, source)
  return {
    source,
    ...(extracted.block !== undefined ? { block: extracted.block } : {}),
    issues: extracted.issues,
  }
}

function validateBlockFields(
  block: RawBlock,
  source: ConfigSource,
): { partial?: PartialModels; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = []
  const partial: PartialModels = {}

  for (const field of MODEL_CONFIG_FIELDS) {
    if (!(field in block)) continue
    const result = validateModelField(field, block[field])
    if (!result.ok) {
      issues.push({
        code: AST_ERROR_CODES.AST_SCHEMA_INVALID,
        source,
        message: result.message,
        kind: result.kind,
      })
      continue
    }
    switch (field) {
      case 'baseURL':
        partial.baseURL = result.value as string
        break
      case 'apiKeyEnv':
        partial.apiKeyEnv = result.value as string
        break
      case 'defaultModel':
        partial.defaultModel = result.value as string
        break
      case 'roleModels':
        partial.roleModels = result.value as Record<string, string>
        break
      case 'timeoutMs':
        partial.timeoutMs = result.value as number
        break
      case 'streamIdleTimeoutMs':
        partial.streamIdleTimeoutMs = result.value as number
        break
    }
  }

  if (issues.length > 0) return { issues }
  return { partial, issues: [] }
}

function mergePartials(entries: ReadonlyArray<PartialModels>): PartialModels {
  const merged: PartialModels = {}
  for (const partial of entries) {
    if (partial.baseURL !== undefined) merged.baseURL = partial.baseURL
    if (partial.apiKeyEnv !== undefined) merged.apiKeyEnv = partial.apiKeyEnv
    if (partial.defaultModel !== undefined) merged.defaultModel = partial.defaultModel
    if (partial.timeoutMs !== undefined) merged.timeoutMs = partial.timeoutMs
    if (partial.streamIdleTimeoutMs !== undefined) merged.streamIdleTimeoutMs = partial.streamIdleTimeoutMs
    if (partial.roleModels !== undefined) {
      merged.roleModels = { ...(merged.roleModels ?? {}), ...partial.roleModels }
    }
  }
  return merged
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? homedir()
  const env = options.env ?? process.env

  const explicit = env.AST_CONFIG?.trim()
  const candidates: Array<{ path: string; source: ConfigSource }> = []
  if (explicit !== undefined && explicit.length > 0) {
    candidates.push({ path: resolve(cwd, explicit), source: 'env' })
  } else {
    candidates.push({ path: join(home, '.ast', 'config.json'), source: 'home' })
    candidates.push({ path: join(cwd, '.ast', 'config.json'), source: 'project' })
  }

  const issues: ConfigIssue[] = []
  const partialEntries: Array<{ source: ConfigSource; partial: PartialModels }> = []
  const sources: ConfigSource[] = []
  const displayPaths: string[] = []

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) {
      if (candidate.source === 'env') {
        issues.push({
          code: CLI_ERROR_CODES.AST_CONFIG_MISSING,
          source: 'env',
          message: 'AST_CONFIG 指向的配置文件不存在',
        })
      }
      continue
    }
    const fileResult = readConfigFile(candidate.path, candidate.source)
    if (fileResult.issues.length > 0) {
      issues.push(...fileResult.issues)
      continue
    }
    if (fileResult.block === undefined) continue
    const fieldResult = validateBlockFields(fileResult.block, candidate.source)
    if (fieldResult.issues.length > 0) {
      issues.push(...fieldResult.issues)
      continue
    }
    if (fieldResult.partial !== undefined) {
      partialEntries.push({ source: candidate.source, partial: fieldResult.partial })
      sources.push(candidate.source)
      displayPaths.push(CONFIG_SOURCE_LABELS[candidate.source])
    }
  }

  if (issues.length > 0) {
    return { found: sources.length > 0, sources, displayPaths, models: null, issues }
  }

  if (partialEntries.length === 0) {
    return {
      found: false,
      sources: [],
      displayPaths: [],
      models: null,
      issues: [
        {
          code: CLI_ERROR_CODES.AST_CONFIG_MISSING,
          source: 'project',
          message:
            '未找到模型配置：请创建 ~/.ast/config.json 或项目 .ast/config.json（或用 AST_CONFIG 指定文件），并配置 models.baseURL / apiKeyEnv / defaultModel',
        },
      ],
    }
  }

  const merged = mergePartials(partialEntries.map((entry) => entry.partial))
  const fieldSources: Partial<Record<ModelConfigField, ConfigSource>> = {}
  const roleModelSources: Record<string, ConfigSource> = {}
  for (const { source, partial } of partialEntries) {
    if (partial.baseURL !== undefined) fieldSources.baseURL = source
    if (partial.apiKeyEnv !== undefined) fieldSources.apiKeyEnv = source
    if (partial.defaultModel !== undefined) fieldSources.defaultModel = source
    if (partial.timeoutMs !== undefined) fieldSources.timeoutMs = source
    if (partial.streamIdleTimeoutMs !== undefined) fieldSources.streamIdleTimeoutMs = source
    if (partial.roleModels !== undefined) {
      fieldSources.roleModels = source
      for (const role of Object.keys(partial.roleModels)) roleModelSources[role] = source
    }
  }
  const missing: string[] = []
  if (merged.baseURL === undefined) missing.push('baseURL')
  if (merged.apiKeyEnv === undefined) missing.push('apiKeyEnv')
  if (merged.defaultModel === undefined) missing.push('defaultModel')
  if (missing.length > 0) {
    return {
      found: true,
      sources,
      displayPaths,
      models: null,
      issues: [
        {
          code: AST_ERROR_CODES.AST_SCHEMA_INVALID,
          source: sources[0] ?? 'project',
          message: `模型配置缺少必填字段：${missing.join(', ')}`,
        },
      ],
    }
  }

  const models: ModelsConfig = {
    baseURL: merged.baseURL as string,
    apiKeyEnv: merged.apiKeyEnv as string,
    defaultModel: merged.defaultModel as string,
    roleModels: merged.roleModels ?? {},
    ...(merged.timeoutMs !== undefined ? { timeoutMs: merged.timeoutMs } : {}),
    ...(merged.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: merged.streamIdleTimeoutMs }
      : {}),
  }
  return { found: true, sources, displayPaths, models, issues: [], fieldSources, roleModelSources }
}

export type ApiKeyPresence = 'present (redacted)' | 'missing (redacted)'

/** Checks whether the env var named by apiKeyEnv is set without returning its value. */
export function apiKeyPresence(
  apiKeyEnv: string,
  env: Record<string, string | undefined> = process.env,
): ApiKeyPresence {
  const value = env[apiKeyEnv]
  return typeof value === 'string' && value.length > 0 ? 'present (redacted)' : 'missing (redacted)'
}

/** Displays baseURL without credentials, query string, hash, or trailing slash. */
export function displayBaseUrl(baseURL: string): string {
  try {
    const url = new URL(baseURL)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/+$/, '')
  } catch {
    return '(invalid)'
  }
}

export function redactPersonalPath(text: string, home: string): string {
  if (home.length === 0) return text
  return text.split(home).join('~')
}
