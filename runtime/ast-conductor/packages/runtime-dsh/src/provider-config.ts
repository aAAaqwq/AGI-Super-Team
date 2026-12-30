/**
 * Model configuration for the dsh execution plane (ADR-0002).
 *
 * This module is intentionally dependency-free: it only uses Node builtins and
 * the shared YAML serializer from `./presets.js`. It is the single place that
 * turns `~/.ast/config.json` / `.ast/config.json` / `.ast/config.local.json` into:
 *   - a validated `AstModelConfig` (key env NAME only — never a key value),
 *   - the per-role model id (`roleModels[role] ?? defaultModel`, no silent
 *     model substitution),
 *   - the `@deepseek-ai/dsh-llm-pi-ai` route patch and per-role `--patch`
 *     file used when launching `dsh --profile ast-conductor`.
 *
 * Secrets never enter config or generated patches. Only `apiKeyEnv` (the
 * environment variable NAME) is written; the dsh credential seam resolves it
 * per request.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { presetIdForRole, renderRoleDefaultPatch, toYaml } from './presets.js'

export const AST_MODEL_CONFIG_CODES = {
  AST_CONFIG_MISSING: 'AST_CONFIG_MISSING',
  AST_CONFIG_INVALID: 'AST_CONFIG_INVALID',
  AST_CONFIG_PLAINTEXT_SECRET: 'AST_CONFIG_PLAINTEXT_SECRET',
  AST_MISSING_CREDENTIAL: 'AST_MISSING_CREDENTIAL',
} as const

export type AstModelConfigErrorCode = (typeof AST_MODEL_CONFIG_CODES)[keyof typeof AST_MODEL_CONFIG_CODES]

export interface AstModelConfigErrorOptions {
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export class AstModelConfigError extends Error {
  readonly code: AstModelConfigErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: AstModelConfigErrorCode, message: string, options: AstModelConfigErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AstModelConfigError'
    this.code = code
    this.details = options.details
  }

  toJSON(): { code: AstModelConfigErrorCode; message: string; details?: Readonly<Record<string, unknown>> } {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details }
  }
}

export const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/
export const HTTP_URL_RE = /^https?:\/\/[^\s]+$/
export const RELAY_ROUTE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export const DEFAULT_RELAY_ROUTE = 'ast-relay'
export const DEFAULT_RELAY_DISPLAY_NAME = 'AST Relay'
export const DEFAULT_PI_AI_API = 'openai-completions' as const
export const DEFAULT_CONTEXT_WINDOW = 128_000
export const DEFAULT_MAX_TOKENS = 8_192
export const DEFAULT_TIMEOUT_MS = 60_000
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
export const DEFAULT_DSH_RETRY_MAX = 3
/**
 * Reasoning levels declared for every ast-relay model so `/effort` can select
 * one via `initialize.reasoningEffort`. DeepSeek V4 behind an OpenAI-compatible
 * gateway exposes low/high/max plus off (dsh providers guide).
 */
export const AST_REASONING_EFFORTS: Readonly<Record<string, string | null>> = Object.freeze({
  off: null,
  low: 'low',
  high: 'high',
  max: 'max',
})
export const AST_REASONING_EFFORT_LEVELS = ['off', 'low', 'high', 'max'] as const
export type AstReasoningEffort = (typeof AST_REASONING_EFFORT_LEVELS)[number]

/**
 * Config keys that look like raw secrets. Matched anywhere in a config object
 * so a pasted key is rejected instead of being silently ignored.
 */
const SECRET_FIELD_RE =
  /^(?:api[_-]?key|key|secret|client[_-]?secret|token|password|passwd|authorization|access[_-]?token|access[_-]?secret|bearer|credential)$/i

export interface AstModelProfile {
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
}

export interface AstModelRetryConfig {
  readonly mode?: 'normal' | 'always'
  readonly maxRetries?: number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
}

export interface AstModelConfig {
  /** OpenAI-compatible API root (without `/chat/completions`; trailing slashes are stripped). */
  readonly baseURL: string
  /** Environment variable NAME holding the API key — never the key value. */
  readonly apiKeyEnv: string
  readonly defaultModel: string
  readonly roleModels?: Readonly<Record<string, string>>
  readonly api?: typeof DEFAULT_PI_AI_API
  readonly timeoutMs?: number
  readonly streamIdleTimeoutMs?: number
  readonly retry?: AstModelRetryConfig
  /** Optional per-model metadata; referenced models always get a minimal entry in the patch. */
  readonly models?: Readonly<Record<string, AstModelProfile>>
}

export type ConfigSourceLabel = 'home' | 'project' | 'local' | 'env'

export interface LoadAstModelConfigOptions {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Explicit config file path; overrides home/project discovery. */
  readonly configPath?: string
  /** Fail with AST_MISSING_CREDENTIAL when the env var named by apiKeyEnv is unset. */
  readonly requireCredentials?: boolean
}

export interface LoadedAstModelConfig {
  readonly config: AstModelConfig
  readonly sources: readonly ConfigSourceLabel[]
  readonly displayPaths: readonly string[]
}

export const CONFIG_SOURCE_LABELS: Record<ConfigSourceLabel, string> = {
  home: '~/.ast/config.json',
  project: '.ast/config.json',
  local: '.ast/config.local.json',
  env: 'AST_CONFIG',
}

export function configFiles(cwd: string, home: string, explicit?: string): { path: string; source: ConfigSourceLabel }[] {
  if (explicit) return [{ path: resolve(cwd, explicit), source: 'env' }]
  const personal = { path: join(home, '.ast', 'config.json'), source: 'home' as const }
  if (resolve(cwd) === resolve(home)) return [personal]
  return [personal, { path: join(cwd, CONFIG_SOURCE_LABELS.project), source: 'project' },
    { path: join(cwd, CONFIG_SOURCE_LABELS.local), source: 'local' }]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(message: string, details?: Readonly<Record<string, unknown>>): never {
  throw new AstModelConfigError(
    AST_MODEL_CONFIG_CODES.AST_CONFIG_INVALID,
    message,
    details !== undefined ? { details } : undefined,
  )
}

function failSecret(field: string, source: string): never {
  throw new AstModelConfigError(
    AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET,
    `${source} 含禁止字段 ${field}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`,
    { details: { field, source } },
  )
}

/** Recursively reject secret-like fields; object keys are inspected, values are never echoed. */
function rejectSecrets(value: unknown, source: string, path: readonly string[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectSecrets(item, source, [...path, String(index)]))
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD_RE.test(key)) failSecret([...path, key].join('.'), source)
    rejectSecrets(child, source, [...path, key])
  }
}

export function normalizeBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('baseURL 必须是非空字符串')
  }
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!HTTP_URL_RE.test(trimmed)) fail('baseURL 必须是 http(s) URL')
  if (/\/chat\/completions$/i.test(trimmed)) {
    fail('baseURL 必须是 API root，不能是完整的 /chat/completions 地址')
  }
  return trimmed
}

function readDuration(
  block: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (!(field in block)) return undefined
  const value = block[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(`${field} 必须是 ${min}–${max} 的整数`)
  }
  return value
}

function validateRetry(raw: unknown): AstModelRetryConfig | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) fail('retry 必须是 JSON 对象')
  rejectSecrets(raw, 'models.retry')
  const retry: { mode?: 'normal' | 'always'; maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number } = {}
  if ('mode' in raw) {
    if (raw.mode !== 'normal' && raw.mode !== 'always') fail('retry.mode 只能是 normal 或 always')
    retry.mode = raw.mode
  }
  if ('maxRetries' in raw) {
    if (typeof raw.maxRetries !== 'number' || !Number.isInteger(raw.maxRetries) || raw.maxRetries < 0 || raw.maxRetries > 10) {
      fail('retry.maxRetries 必须是 0–10 的整数')
    }
    retry.maxRetries = raw.maxRetries
  }
  for (const field of ['baseDelayMs', 'maxDelayMs'] as const) {
    if (field in raw) {
      const value = raw[field]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 600_000) {
        fail(`retry.${field} 必须是 0–600000 的整数`)
      }
      retry[field] = value
    }
  }
  return retry
}

function validateModels(raw: unknown): Record<string, AstModelProfile> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) fail('models 必须是 模型id→配置 的对象')
  const models: Record<string, AstModelProfile> = {}
  for (const [modelId, profile] of Object.entries(raw)) {
    if (modelId.trim().length === 0) fail('models 的模型 id 不能为空')
    if (!isRecord(profile)) fail(`models.${modelId} 必须是 JSON 对象`)
    rejectSecrets(profile, `models.${modelId}`)
    const entry: { name?: string; contextWindow?: number; maxTokens?: number } = {}
    if ('name' in profile) {
      if (typeof profile.name !== 'string' || profile.name.trim().length === 0) {
        fail(`models.${modelId}.name 必须是非空字符串`)
      }
      entry.name = profile.name.trim()
    }
    for (const field of ['contextWindow', 'maxTokens'] as const) {
      if (field in profile) {
        const value = profile[field]
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
          fail(`models.${modelId}.${field} 必须是正整数`)
        }
        entry[field] = value
      }
    }
    models[modelId.trim()] = entry
  }
  return models
}

interface PartialAstModelConfig {
  readonly baseURL?: string
  readonly apiKeyEnv?: string
  readonly defaultModel?: string
  readonly roleModels?: Record<string, string>
  readonly api?: typeof DEFAULT_PI_AI_API
  readonly timeoutMs?: number
  readonly streamIdleTimeoutMs?: number
  readonly retry?: AstModelRetryConfig
  readonly models?: Record<string, AstModelProfile>
}

/** Validate fields present in an already-extracted config block (no `{models: ...}` wrapper). */
function validateConfigBlock(raw: unknown, source: string): PartialAstModelConfig {
  if (!isRecord(raw)) fail(`${source} 根节点必须是 JSON 对象`)
  rejectSecrets(raw, source)
  const block = raw

  if ('baseURL' in block && typeof block.baseURL !== 'string') fail('baseURL 必须是非空字符串')
  const baseURL = 'baseURL' in block ? normalizeBaseUrl(block.baseURL as string) : undefined

  let apiKeyEnv: string | undefined
  if ('apiKeyEnv' in block) {
    const value = block.apiKeyEnv
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail('apiKeyEnv 必须是环境变量名（大写字母、数字、下划线），不得写入密钥值')
    }
    if (!ENV_VAR_NAME_RE.test(value)) {
      throw new AstModelConfigError(
        AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET,
        'apiKeyEnv 必须是环境变量名（大写字母、数字、下划线），不得写入密钥值',
        { details: { field: 'apiKeyEnv', source } },
      )
    }
    apiKeyEnv = value
  }

  let defaultModel: string | undefined
  if ('defaultModel' in block) {
    if (typeof block.defaultModel !== 'string' || block.defaultModel.trim().length === 0) {
      fail('defaultModel 必须是非空字符串')
    }
    defaultModel = block.defaultModel.trim()
  }

  let roleModels: Record<string, string> | undefined
  if ('roleModels' in block) {
    if (!isRecord(block.roleModels)) fail('roleModels 必须是 角色→模型 的对象')
    const out: Record<string, string> = {}
    for (const [role, model] of Object.entries(block.roleModels)) {
      if (role.trim().length === 0 || typeof model !== 'string' || model.trim().length === 0) {
        fail(`roleModels.${role || '(empty)'} 必须是非空模型 id`)
      }
      out[role.trim()] = model.trim()
    }
    roleModels = out
  }

  let api: typeof DEFAULT_PI_AI_API | undefined
  if ('api' in block) {
    if (block.api !== DEFAULT_PI_AI_API) fail(`api 目前只支持 ${DEFAULT_PI_AI_API}`)
    api = DEFAULT_PI_AI_API
  }

  const timeoutMs = readDuration(block, 'timeoutMs', 1_000, 600_000)
  const streamIdleTimeoutMs = readDuration(block, 'streamIdleTimeoutMs', 1_000, 3_600_000)
  const retry = validateRetry(block.retry)
  const models = validateModels(block.models)

  return {
    ...(baseURL !== undefined ? { baseURL } : {}),
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(roleModels !== undefined ? { roleModels } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(models !== undefined ? { models } : {}),
  }
}

function unwrapConfigBlock(raw: unknown, source: string): unknown {
  if (!isRecord(raw)) fail(`${source} 根节点必须是 JSON 对象`)
  rejectSecrets(raw, source)
  const hasBareFields = 'baseURL' in raw || 'apiKeyEnv' in raw || 'defaultModel' in raw || 'roleModels' in raw
  if ('models' in raw && !hasBareFields) {
    if (!isRecord(raw.models)) fail('models 必须是 JSON 对象')
    return raw.models
  }
  return raw
}

function assertComplete(partial: PartialAstModelConfig, source: string): AstModelConfig {
  const missing: string[] = []
  if (partial.baseURL === undefined) missing.push('baseURL')
  if (partial.apiKeyEnv === undefined) missing.push('apiKeyEnv')
  if (partial.defaultModel === undefined) missing.push('defaultModel')
  if (missing.length > 0) fail(`模型配置缺少必填字段：${missing.join(', ')}`, { missing, source })
  return {
    baseURL: partial.baseURL as string,
    apiKeyEnv: partial.apiKeyEnv as string,
    defaultModel: partial.defaultModel as string,
    ...(partial.roleModels !== undefined ? { roleModels: partial.roleModels } : {}),
    ...(partial.api !== undefined ? { api: partial.api } : {}),
    ...(partial.timeoutMs !== undefined ? { timeoutMs: partial.timeoutMs } : {}),
    ...(partial.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: partial.streamIdleTimeoutMs } : {}),
    ...(partial.retry !== undefined ? { retry: partial.retry } : {}),
    ...(partial.models !== undefined ? { models: partial.models } : {}),
  }
}

/** Validate an already-extracted model config block (no `{models: ...}` wrapper). */
export function normalizeAstModelConfig(raw: unknown, source = 'config'): AstModelConfig {
  return assertComplete(validateConfigBlock(raw, source), source)
}

/**
 * Validate a config file object: either a bare models block or `{ models: {...} }`.
 * Secret-like keys are rejected anywhere in the document.
 */
export function parseAstModelConfig(raw: unknown, source = 'config'): AstModelConfig {
  return assertComplete(validateConfigBlock(unwrapConfigBlock(raw, source), source), source)
}

function readConfigFile(path: string, source: ConfigSourceLabel): PartialAstModelConfig {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new AstModelConfigError(AST_MODEL_CONFIG_CODES.AST_CONFIG_MISSING, `配置文件无法读取：${CONFIG_SOURCE_LABELS[source]}`, {
      details: { source },
      cause: error,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new AstModelConfigError(AST_MODEL_CONFIG_CODES.AST_CONFIG_INVALID, `配置文件不是合法 JSON：${CONFIG_SOURCE_LABELS[source]}`, {
      details: { source },
      cause: error,
    })
  }
  return validateConfigBlock(unwrapConfigBlock(parsed, CONFIG_SOURCE_LABELS[source]), CONFIG_SOURCE_LABELS[source])
}

function mergeConfigs(entries: ReadonlyArray<PartialAstModelConfig>): PartialAstModelConfig {
  const merged: {
    baseURL?: string
    apiKeyEnv?: string
    defaultModel?: string
    roleModels?: Record<string, string>
    api?: typeof DEFAULT_PI_AI_API
    timeoutMs?: number
    streamIdleTimeoutMs?: number
    retry?: AstModelRetryConfig
    models?: Record<string, AstModelProfile>
  } = {}
  const roleModels: Record<string, string> = {}
  const models: Record<string, AstModelProfile> = {}
  for (const entry of entries) {
    if (entry.baseURL !== undefined) merged.baseURL = entry.baseURL
    if (entry.apiKeyEnv !== undefined) merged.apiKeyEnv = entry.apiKeyEnv
    if (entry.defaultModel !== undefined) merged.defaultModel = entry.defaultModel
    if (entry.roleModels !== undefined) Object.assign(roleModels, entry.roleModels)
    if (entry.models !== undefined) Object.assign(models, entry.models)
    if (entry.api !== undefined) merged.api = entry.api
    if (entry.timeoutMs !== undefined) merged.timeoutMs = entry.timeoutMs
    if (entry.streamIdleTimeoutMs !== undefined) merged.streamIdleTimeoutMs = entry.streamIdleTimeoutMs
    if (entry.retry !== undefined) merged.retry = entry.retry
  }
  return {
    ...merged,
    ...(Object.keys(roleModels).length > 0 ? { roleModels } : {}),
    ...(Object.keys(models).length > 0 ? { models } : {}),
  }
}

/**
 * Load and validate model config. Later sources win (home -> project); an
 * explicit `AST_CONFIG` path or `configPath` is the sole source. Throws
 * `AstModelConfigError` with stable codes on missing/invalid config.
 */
export function loadAstModelConfig(options: LoadAstModelConfigOptions = {}): LoadedAstModelConfig {
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const explicit = options.configPath ?? env.AST_CONFIG?.trim()

  const candidates = configFiles(cwd, home, explicit)

  const found = candidates.filter((candidate) => existsSync(candidate.path))
  if (found.length === 0) {
    const display = candidates.map((candidate) => CONFIG_SOURCE_LABELS[candidate.source]).join(' / ')
    throw new AstModelConfigError(
      AST_MODEL_CONFIG_CODES.AST_CONFIG_MISSING,
      `未找到模型配置（${display}）：请创建 ~/.ast/config.json 或项目 .ast/config.json（或用 AST_CONFIG 指定文件），并配置 models.baseURL / apiKeyEnv / defaultModel`,
      { details: { candidates: candidates.map((candidate) => CONFIG_SOURCE_LABELS[candidate.source]) } },
    )
  }

  const configs: PartialAstModelConfig[] = []
  const sources: ConfigSourceLabel[] = []
  const displayPaths: string[] = []
  for (const candidate of found) {
    const partial = readConfigFile(candidate.path, candidate.source)
    if (candidate.source === 'local' && Object.keys(partial).length === 0) continue
    configs.push(partial)
    sources.push(candidate.source)
    displayPaths.push(CONFIG_SOURCE_LABELS[candidate.source])
  }

  const config = assertComplete(mergeConfigs(configs), displayPaths.join(' + '))
  if (options.requireCredentials === true) assertModelCredential(config, env)
  return { config, sources, displayPaths }
}

/** Returns `roleModels[role] ?? defaultModel`; never silently substitutes another model. */
export function resolveModelForRole(config: AstModelConfig, roleId: string): string {
  const mapped = config.roleModels?.[roleId]
  if (mapped !== undefined && mapped.trim().length > 0) return mapped.trim()
  return config.defaultModel
}

export type ModelCredentialStatus = 'present (redacted)' | 'missing (redacted)'

/** Checks whether the env var named by apiKeyEnv is set without returning its value. */
export function modelCredentialStatus(
  config: Pick<AstModelConfig, 'apiKeyEnv'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ModelCredentialStatus {
  const value = env[config.apiKeyEnv]
  return typeof value === 'string' && value.length > 0 ? 'present (redacted)' : 'missing (redacted)'
}

/** Throws AST_MISSING_CREDENTIAL when the configured env var is absent/empty. */
export function assertModelCredential(
  config: Pick<AstModelConfig, 'apiKeyEnv'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const value = env[config.apiKeyEnv]
  if (typeof value !== 'string' || value.length === 0) {
    throw new AstModelConfigError(
      AST_MODEL_CONFIG_CODES.AST_MISSING_CREDENTIAL,
      `环境变量 ${config.apiKeyEnv} 未设置（密钥只从环境变量读取）`,
      { details: { apiKeyEnv: config.apiKeyEnv } },
    )
  }
}

/** Collect environment values that must never appear in diagnostics. */
export function secretEnvValues(
  config: Pick<AstModelConfig, 'apiKeyEnv'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const values: string[] = []
  const named = env[config.apiKeyEnv]
  if (typeof named === 'string' && named.length > 0) values.push(named)
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length >= 8 && /(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)/i.test(key)) {
      values.push(value)
    }
  }
  return [...new Set(values)].sort((left, right) => right.length - left.length)
}

/**
 * pi-ai uses `baseURL` verbatim for model requests (it does not add `/v1`),
 * while its model discovery uses `GET {baseURL}/models`. The conductor client
 * probes `/v1` first, so a dsh route needs the resolved API version segment.
 * This appends `/v1` unless the configured root already ends with it.
 *
 * Pending real relay verification: a gateway whose API root omits `/v1` and
 * serves `/chat/completions` directly would need the raw root instead.
 */
export function normalizeDshBaseUrl(rawBaseUrl: string): string {
  const normalized = normalizeBaseUrl(rawBaseUrl)
  if (/\/v1$/i.test(normalized)) return normalized
  return `${normalized}/v1`
}

export interface PiAiModelEntry {
  readonly id: string
  readonly name: string
  readonly contextWindow: number
  readonly maxTokens: number
  readonly reasoningEfforts: Readonly<Record<string, string | null>>
}

export interface PiAiCompatConfig {
  readonly supportsDeveloperRole: boolean
  readonly supportsStore: boolean
  readonly supportsUsageInStreaming: boolean
  /** DeepSeek V4 gateways: thinking disabled/enabled beside reasoning_effort. */
  readonly thinkingFormat: 'deepseek'
}

export interface PiAiRetryPolicy {
  readonly mode: 'normal' | 'always'
  readonly maxRetries: number
}

export interface PiAiProviderConfig {
  readonly displayName: string
  readonly apiKeyEnv: string
  readonly api: typeof DEFAULT_PI_AI_API
  readonly baseURL: string
  readonly timeoutMs: number
  readonly streamIdleTimeoutMs: number
  readonly compat: PiAiCompatConfig
  readonly models: readonly PiAiModelEntry[]
  readonly retryPolicy: PiAiRetryPolicy
}

export interface PiAiProviderPatch {
  readonly id: 'llm-pi-ai'
  readonly config: {
    readonly providers: Readonly<Record<string, PiAiProviderConfig>>
  }
}

const PENDING_VERIFICATION_FIELDS =
  'baseURL (/v1 suffix), compat flags, retryPolicy maxRetries, and model contextWindow/maxTokens are pending real-relay verification (ADR-0002).'

function modelEntries(config: AstModelConfig): PiAiModelEntry[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  add(config.defaultModel)
  for (const role of Object.keys(config.roleModels ?? {}).sort()) {
    const model = config.roleModels?.[role]
    if (model !== undefined) add(model)
  }
  for (const id of Object.keys(config.models ?? {}).sort()) add(id)
  return ids.map((id) => {
    const profile = config.models?.[id]
    return {
      id,
      name: profile?.name ?? id,
      contextWindow: profile?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: profile?.maxTokens ?? DEFAULT_MAX_TOKENS,
      reasoningEfforts: AST_REASONING_EFFORTS,
    }
  })
}

/** Build the `llm-pi-ai` config patch carrying the `ast-relay` route (no secrets). */
export function buildPiAiProviderPatch(
  config: AstModelConfig,
  routeName: string = DEFAULT_RELAY_ROUTE,
): PiAiProviderPatch {
  const validated = normalizeAstModelConfig(config, 'models')
  if (!RELAY_ROUTE_RE.test(routeName)) {
    fail(`routeName 必须是小写连字符标识（[a-z][a-z0-9-]*），收到 ${JSON.stringify(routeName)}`)
  }
  const retry = validated.retry
  const dshRetryMax = Math.min(retry?.maxRetries ?? DEFAULT_DSH_RETRY_MAX, DEFAULT_DSH_RETRY_MAX)
  const provider: PiAiProviderConfig = {
    displayName: DEFAULT_RELAY_DISPLAY_NAME,
    apiKeyEnv: validated.apiKeyEnv,
    api: validated.api ?? DEFAULT_PI_AI_API,
    baseURL: normalizeDshBaseUrl(validated.baseURL),
    timeoutMs: validated.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    streamIdleTimeoutMs: validated.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsUsageInStreaming: true,
      thinkingFormat: 'deepseek',
    },
    models: modelEntries(validated),
    retryPolicy: {
      mode: retry?.mode ?? 'normal',
      maxRetries: dshRetryMax,
    },
  }
  return {
    id: 'llm-pi-ai',
    config: { providers: { [routeName]: provider } },
  }
}

type YamlValue = Parameters<typeof toYaml>[0]

function renderProviderEntry(patch: PiAiProviderPatch): string {
  return toYaml([patch] as unknown as YamlValue).trimEnd()
}

/** Render the provider patch as a top-level YAML array suitable for `--patch`. */
export function renderPiAiProviderPatch(
  config: AstModelConfig,
  routeName: string = DEFAULT_RELAY_ROUTE,
): string {
  const patch = buildPiAiProviderPatch(config, routeName)
  return [
    '# AST Conductor dsh-llm-pi-ai provider patch (generated; key is read from apiKeyEnv only).',
    `# Pending real relay verification: ${PENDING_VERIFICATION_FIELDS}`,
    renderProviderEntry(patch),
    '',
  ].join('\n')
}

/**
 * Per-role dsh launch patch: `agent-preset-registry.config.default = ast-<role>`
 * plus the `llm-pi-ai` provider route. Pass to `dsh --profile ast-conductor --patch`.
 */
export function buildRoleModelPatch(
  roleId: string,
  config: AstModelConfig,
  routeName: string = DEFAULT_RELAY_ROUTE,
): string {
  const presetId = presetIdForRole(roleId)
  const rolePatch = renderRoleDefaultPatch(roleId).trimEnd()
  const providerPatch = buildPiAiProviderPatch(config, routeName)
  return [
    rolePatch,
    `# Model relay route ${routeName} for preset ${presetId} (key via env ${config.apiKeyEnv}; no key value written).`,
    `# Pending real relay verification: ${PENDING_VERIFICATION_FIELDS}`,
    renderProviderEntry(providerPatch),
    '',
  ].join('\n')
}
