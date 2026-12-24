import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { AST_ERROR_CODES } from '@ast/contracts'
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
const SECRET_FIELD_RE = /^(?:api[_-]?key|key|secret|token|password|authorization|access[_-]?token|access[_-]?secret)$/i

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
}

export interface LoadedConfig {
  found: boolean
  sources: ConfigSource[]
  displayPaths: string[]
  models: ModelsConfig | null
  issues: ConfigIssue[]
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
  const fail = (message: string): void => {
    issues.push({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID, source, message })
  }
  const partial: PartialModels = {}

  if ('baseURL' in block) {
    const value = block.baseURL
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail('baseURL 必须是非空字符串')
    } else {
      const trimmed = value.trim().replace(/\/+$/, '')
      if (!HTTP_URL_RE.test(trimmed)) {
        fail('baseURL 必须是 http(s) URL')
      } else if (/\/chat\/completions$/i.test(trimmed)) {
        fail('baseURL 必须是 API root，不能是完整的 /chat/completions 地址')
      } else {
        partial.baseURL = trimmed
      }
    }
  }

  if ('apiKeyEnv' in block) {
    const value = block.apiKeyEnv
    // Never echo the value: a user may paste a real key here by mistake.
    if (typeof value !== 'string' || !ENV_VAR_NAME_RE.test(value)) {
      fail('apiKeyEnv 必须是环境变量名（大写字母、数字、下划线），不得写入密钥值')
    } else {
      partial.apiKeyEnv = value
    }
  }

  if ('defaultModel' in block) {
    const value = block.defaultModel
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail('defaultModel 必须是非空字符串')
    } else {
      partial.defaultModel = value.trim()
    }
  }

  if ('roleModels' in block) {
    const value = block.roleModels
    if (!isRecord(value)) {
      fail('roleModels 必须是 角色→模型 的对象')
    } else {
      const roleModels: Record<string, string> = {}
      for (const [role, model] of Object.entries(value)) {
        if (role.trim().length === 0 || typeof model !== 'string' || model.trim().length === 0) {
          fail(`roleModels.${role || '(empty)'} 必须是非空模型 id`)
        } else {
          roleModels[role] = model.trim()
        }
      }
      if (issues.length === 0) partial.roleModels = roleModels
    }
  }

  if ('timeoutMs' in block) {
    const value = block.timeoutMs
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 600000) {
      fail('timeoutMs 必须是 1000–600000 的整数')
    } else {
      partial.timeoutMs = value
    }
  }

  if ('streamIdleTimeoutMs' in block) {
    const value = block.streamIdleTimeoutMs
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 3600000) {
      fail('streamIdleTimeoutMs 必须是 1000–3600000 的整数')
    } else {
      partial.streamIdleTimeoutMs = value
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
  const partials: PartialModels[] = []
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
      partials.push(fieldResult.partial)
      sources.push(candidate.source)
      displayPaths.push(CONFIG_SOURCE_LABELS[candidate.source])
    }
  }

  if (issues.length > 0) {
    return { found: sources.length > 0, sources, displayPaths, models: null, issues }
  }

  if (partials.length === 0) {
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

  const merged = mergePartials(partials)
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
  return { found: true, sources, displayPaths, models, issues: [] }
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
