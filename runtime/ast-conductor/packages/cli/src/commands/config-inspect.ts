import {
  AstModelConfigError,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  loadAstModelConfig,
  modelCredentialStatus,
  type AstModelConfig,
  type ModelCredentialStatus,
} from '@ast/runtime-dsh/provider-config'
import {
  apiKeyPresence,
  displayBaseUrl,
  loadConfig,
  redactPersonalPath,
  validateModelField,
  type ApiKeyPresence,
  type ConfigIssue,
  type ConfigSource,
  type LoadedConfig,
  type ModelConfigField,
  type ModelsConfig,
} from '../config.js'
import { CLI_ERROR_CODES } from '../codes.js'
import { CliError } from '../errors.js'
import { DSH_EXPECTED_VERSION } from '../paths.js'
import type { DshProbeResult } from './doctor.js'
import type { ParsedConfigKey } from './config-store.js'
import {
  SkillSettingsError,
  loadSkillSettingsReport,
  type SkillSettings,
  type SkillSettingsReport,
  type SkillSettingsSource,
} from '@ast/conductor'

/** Removes home paths and secret env values from any diagnostic text. */
export function sanitizeConfigText(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  let out = redactPersonalPath(text, home)
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < 6) continue
    if (!/(?:KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i.test(key)) continue
    out = out.split(value).join('[redacted]')
  }
  return out
}

// ---------------------------------------------------------------------------
// Effective config view (list / get)
// ---------------------------------------------------------------------------

export type EffectiveFieldSource = ConfigSource | 'default'

export interface EffectiveModelReport {
  readonly found: boolean
  readonly sources: ConfigSource[]
  readonly displayPaths: string[]
  readonly models: ModelsConfig | null
  readonly apiKeyStatus: ApiKeyPresence | null
  readonly fieldSources: Partial<Record<ModelConfigField, EffectiveFieldSource>>
  readonly roleModelSources: Record<string, ConfigSource>
  readonly timeoutMs: number | null
  readonly streamIdleTimeoutMs: number | null
  readonly issues: ConfigIssue[]
}

export function loadEffectiveModelConfig(options: {
  readonly cwd: string
  readonly home: string
  readonly env: Record<string, string | undefined>
}): EffectiveModelReport {
  const loaded: LoadedConfig = loadConfig(options)
  if (loaded.models === null) {
    return {
      found: loaded.found,
      sources: loaded.sources,
      displayPaths: loaded.displayPaths,
      models: null,
      apiKeyStatus: null,
      fieldSources: {},
      roleModelSources: {},
      timeoutMs: null,
      streamIdleTimeoutMs: null,
      issues: loaded.issues,
    }
  }
  const models = loaded.models
  const fieldSources: Partial<Record<ModelConfigField, EffectiveFieldSource>> = {
    ...(loaded.fieldSources ?? {}),
  }
  if (models.roleModels !== undefined && fieldSources.roleModels === undefined) {
    fieldSources.roleModels = 'default'
  }
  const timeoutMs = models.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const streamIdleTimeoutMs = models.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (models.timeoutMs === undefined) fieldSources.timeoutMs = 'default'
  if (models.streamIdleTimeoutMs === undefined) fieldSources.streamIdleTimeoutMs = 'default'
  return {
    found: loaded.found,
    sources: loaded.sources,
    displayPaths: loaded.displayPaths,
    models,
    apiKeyStatus: apiKeyPresence(models.apiKeyEnv, options.env),
    fieldSources,
    roleModelSources: loaded.roleModelSources ?? {},
    timeoutMs,
    streamIdleTimeoutMs,
    issues: loaded.issues,
  }
}

export interface SerializedModels {
  readonly baseURL: string
  readonly apiKeyEnv: string
  readonly apiKeyStatus: ApiKeyPresence
  readonly defaultModel: string
  readonly roleModels: Record<string, string>
  readonly timeoutMs: number
  readonly streamIdleTimeoutMs: number
}

export function serializeEffectiveModels(report: EffectiveModelReport): SerializedModels | null {
  const models = report.models
  if (
    models === null ||
    report.apiKeyStatus === null ||
    report.timeoutMs === null ||
    report.streamIdleTimeoutMs === null
  ) {
    return null
  }
  return {
    baseURL: displayBaseUrl(models.baseURL),
    apiKeyEnv: models.apiKeyEnv,
    apiKeyStatus: report.apiKeyStatus,
    defaultModel: models.defaultModel,
    roleModels: { ...models.roleModels },
    timeoutMs: report.timeoutMs,
    streamIdleTimeoutMs: report.streamIdleTimeoutMs,
  }
}

export interface ConfigValueResult {
  readonly key: string
  readonly value: unknown
  readonly source: EffectiveFieldSource | null
  readonly apiKeyStatus?: ApiKeyPresence
}

export function getConfigValue(report: EffectiveModelReport, parsed: ParsedConfigKey): ConfigValueResult {
  const models = report.models
  if (models === null) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_MISSING, '模型配置未加载')
  }
  if (parsed.kind === 'learning' || parsed.kind === 'learningBlock') {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'learning 配置键由 learning 配置解析器处理')
  }
  if (parsed.kind === 'roleModels') {
    return {
      key: 'models.roleModels',
      value: { ...models.roleModels },
      source: report.fieldSources.roleModels ?? 'default',
    }
  }
  if (parsed.kind === 'roleModel') {
    const value = models.roleModels[parsed.role]
    if (value === undefined) {
      return { key: `models.roleModels.${parsed.role}`, value: null, source: null }
    }
    return {
      key: `models.roleModels.${parsed.role}`,
      value,
      source: report.roleModelSources[parsed.role] ?? report.fieldSources.roleModels ?? 'default',
    }
  }
  switch (parsed.field) {
    case 'baseURL':
      return {
        key: 'models.baseURL',
        value: displayBaseUrl(models.baseURL),
        source: report.fieldSources.baseURL ?? 'default',
      }
    case 'apiKeyEnv':
      return {
        key: 'models.apiKeyEnv',
        value: models.apiKeyEnv,
        source: report.fieldSources.apiKeyEnv ?? 'default',
        ...(report.apiKeyStatus !== null ? { apiKeyStatus: report.apiKeyStatus } : {}),
      }
    case 'defaultModel':
      return {
        key: 'models.defaultModel',
        value: models.defaultModel,
        source: report.fieldSources.defaultModel ?? 'default',
      }
    case 'timeoutMs':
      return {
        key: 'models.timeoutMs',
        value: report.timeoutMs,
        source: report.fieldSources.timeoutMs ?? 'default',
      }
    case 'streamIdleTimeoutMs':
      return {
        key: 'models.streamIdleTimeoutMs',
        value: report.streamIdleTimeoutMs,
        source: report.fieldSources.streamIdleTimeoutMs ?? 'default',
      }
  }
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const MODEL_CONFIG_REQUIRED_FIELDS = ['baseURL', 'apiKeyEnv', 'defaultModel'] as const
export const ROLE_ID_PATTERN = '^(?:[a-z0-9]+(?:-[a-z0-9]+)*|(?:local|project):[a-z0-9]+(?:-[a-z0-9]+)*)$'

export const MODEL_CONFIG_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://ast-conductor.local/schemas/model-config.schema.json',
  title: 'AST Agent model config (models block)',
  description:
    'OpenAI-compatible relay settings. Secrets are never stored; apiKeyEnv names an environment variable.',
  type: 'object',
  additionalProperties: false,
  required: [...MODEL_CONFIG_REQUIRED_FIELDS],
  properties: {
    baseURL: {
      type: 'string',
      pattern: '^https?://[^\\s]+$',
      description: 'API root (no /chat/completions suffix; trailing slashes are stripped)',
    },
    apiKeyEnv: {
      type: 'string',
      pattern: '^[A-Z][A-Z0-9_]*$',
      description: 'Environment variable NAME holding the API key; never the key value',
    },
    defaultModel: { type: 'string', minLength: 1 },
    roleModels: {
      type: 'object',
      patternProperties: { [ROLE_ID_PATTERN]: { type: 'string', minLength: 1 } },
      additionalProperties: false,
      description: 'Per-role model overrides (keys are canonical or local:/project: role ids)',
    },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
    streamIdleTimeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
  },
} as const

// ---------------------------------------------------------------------------
// Validation (`ast config validate`)
// ---------------------------------------------------------------------------

export interface ConfigValidationIssue {
  readonly code: string
  readonly severity: 'error' | 'warn'
  readonly message: string
}

export interface ConfigValidationReport {
  readonly ok: boolean
  readonly valid: boolean
  readonly exitCode: number
  readonly sources: readonly string[]
  readonly displayPaths: readonly string[]
  readonly config: {
    readonly baseURL: string
    readonly apiKeyEnv: string
    readonly apiKeyStatus: ModelCredentialStatus
    readonly defaultModel: string
    readonly roleModels: Record<string, string>
    readonly timeoutMs: number
    readonly streamIdleTimeoutMs: number
  } | null
  readonly credentials: {
    readonly apiKeyEnv: string | null
    readonly status: ModelCredentialStatus | null
    readonly ok: boolean | null
  }
  readonly dsh: {
    readonly ok: boolean
    readonly status: 'ok' | 'warn'
    readonly found: boolean
    readonly version: string | null
    readonly expected: string
    readonly code: string | null
    readonly detail: string
  }
  readonly learning: SkillSettings | null
  readonly learningSources: Record<keyof SkillSettings, SkillSettingsSource> | null
  readonly issues: ConfigValidationIssue[]
}

export interface ValidateModelConfigOptions {
  readonly workspace: string
  readonly home: string
  readonly env: Record<string, string | undefined>
  readonly probeDsh: (env: Record<string, string | undefined>) => DshProbeResult
}

export function validateModelConfig(options: ValidateModelConfigOptions): ConfigValidationReport {
  const issues: ConfigValidationIssue[] = []
  let loaded: ReturnType<typeof loadAstModelConfig> | null = null
  let config: AstModelConfig | null = null

  try {
    loaded = loadAstModelConfig({ cwd: options.workspace, home: options.home, env: options.env })
    config = loaded.config
  } catch (error) {
    const maybeCode = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined
    const code =
      error instanceof AstModelConfigError
        ? error.code
        : typeof maybeCode === 'string'
          ? maybeCode
          : CLI_ERROR_CODES.AST_CONFIG_INVALID
    const message = sanitizeConfigText(
      error instanceof Error ? error.message : String(error),
      options.env,
      options.home,
    )
    issues.push({ code, severity: 'error', message })
  }

  if (config !== null) {
    const roles = config.roleModels ?? {}
    const roleCheck = validateModelField('roleModels', roles)
    if (!roleCheck.ok) {
      issues.push({
        code:
          roleCheck.kind === 'plaintext_secret'
            ? CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET
            : CLI_ERROR_CODES.AST_CONFIG_INVALID,
        severity: 'error',
        message: roleCheck.message,
      })
      config = null
    }
  }

  let credentials: ConfigValidationReport['credentials'] = { apiKeyEnv: null, status: null, ok: null }
  let configView: ConfigValidationReport['config'] = null
  if (config !== null) {
    const status = modelCredentialStatus(config, options.env)
    const credentialsOk = status === 'present (redacted)'
    credentials = { apiKeyEnv: config.apiKeyEnv, status, ok: credentialsOk }
    if (!credentialsOk) {
      issues.push({
        code: CLI_ERROR_CODES.AST_MISSING_CREDENTIAL,
        severity: 'error',
        message: `环境变量 ${config.apiKeyEnv} 未设置（密钥只从环境变量读取）`,
      })
    }
    configView = {
      baseURL: displayBaseUrl(config.baseURL),
      apiKeyEnv: config.apiKeyEnv,
      apiKeyStatus: status,
      defaultModel: config.defaultModel,
      roleModels: { ...(config.roleModels ?? {}) },
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    }
  }

  let learningReport: SkillSettingsReport | null = null
  try {
    learningReport = loadSkillSettingsReport({
      workspace: options.workspace,
      home: options.home,
      env: options.env,
    })
  } catch (error) {
    const code =
      error instanceof SkillSettingsError
        ? CLI_ERROR_CODES.AST_CONFIG_INVALID
        : error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
          ? ((error as Error & { code: string }).code)
          : CLI_ERROR_CODES.AST_CONFIG_INVALID
    issues.push({
      code,
      severity: 'error',
      message: sanitizeConfigText(error instanceof Error ? error.message : String(error), options.env, options.home),
    })
  }

  const probe = options.probeDsh(options.env)
  let dsh: ConfigValidationReport['dsh']
  if (!probe.found) {
    const code = CLI_ERROR_CODES.AST_DSH_MISSING
    const detail = `${probe.detail ?? '未找到 dsh'}；期望 @deepseek-ai/dsh@${DSH_EXPECTED_VERSION}`
    dsh = { ok: false, status: 'warn', found: false, version: null, expected: DSH_EXPECTED_VERSION, code, detail }
    issues.push({ code, severity: 'warn', message: detail })
  } else if (probe.version !== DSH_EXPECTED_VERSION) {
    const code = CLI_ERROR_CODES.AST_DSH_VERSION_MISMATCH
    const detail = `dsh ${probe.version ?? 'unknown'} 与锁定版本 ${DSH_EXPECTED_VERSION} 不一致`
    dsh = {
      ok: false,
      status: 'warn',
      found: true,
      version: probe.version ?? null,
      expected: DSH_EXPECTED_VERSION,
      code,
      detail,
    }
    issues.push({ code, severity: 'warn', message: detail })
  } else {
    dsh = {
      ok: true,
      status: 'ok',
      found: true,
      version: probe.version ?? null,
      expected: DSH_EXPECTED_VERSION,
      code: null,
      detail: `与锁定版本 ${DSH_EXPECTED_VERSION} 一致`,
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error')
  const exitCode = errors.length > 0 ? 1 : 0
  return {
    ok: exitCode === 0,
    valid: configView !== null,
    exitCode,
    sources: loaded?.sources ?? [],
    displayPaths: loaded?.displayPaths ?? [],
    config: configView,
    credentials,
    dsh,
    learning: learningReport?.settings ?? null,
    learningSources: learningReport?.fieldSources ?? null,
    issues,
  }
}
