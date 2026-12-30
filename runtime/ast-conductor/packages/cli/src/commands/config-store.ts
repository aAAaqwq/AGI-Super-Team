import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  LEARNING_CONFIG_FIELDS,
  LearningConfigSchema,
  RoleIdSchema,
  issuesFromZod,
  validateProjectConfig,
  type LearningConfigField,
} from '@ast/contracts'
import {
  MODEL_CONFIG_FIELDS,
  SECRET_FIELD_RE,
  apiKeyPresence,
  displayBaseUrl,
  validateModelField,
  type ApiKeyPresence,
  type ModelConfigField,
} from '../config.js'
import { CLI_ERROR_CODES } from '../codes.js'
import { CliError } from '../errors.js'
import { looksLikeProjectConfig } from '../workspace.js'

export const CONFIG_WRITE_SCOPES = ['user', 'project', 'local'] as const
export type ConfigWriteScope = (typeof CONFIG_WRITE_SCOPES)[number]
export type ResolvedConfigScope = ConfigWriteScope | 'env'

export const CONFIG_SETTABLE_KEYS = [
  'models.baseURL',
  'models.apiKeyEnv',
  'models.defaultModel',
  'models.roleModels',
  'models.roleModels.<role>',
  'models.timeoutMs',
  'models.streamIdleTimeoutMs',
  'learning',
  'learning.reviewInterval',
  'learning.autoEdit',
  'learning.userAutoEdit',
  'learning.curatorEnabled',
  'learning.intervalDays',
  'learning.staleDays',
  'learning.archiveDays',
  'learning.idleMinutes',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

export interface ConfigTarget {
  readonly scope: ResolvedConfigScope
  readonly requestedScope: ConfigWriteScope | undefined
  readonly path: string
  readonly displayPath: string
  readonly workspaceRoot: string
  readonly note?: string
}

export interface ResolveTargetOptions {
  readonly scope?: string | undefined
  readonly workspace?: string | undefined
  readonly cwd: string
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
}

function parseScope(raw: string | undefined): ConfigWriteScope | undefined {
  if (raw === undefined) return undefined
  if (raw === 'user' || raw === 'project' || raw === 'local') return raw
  throw new CliError(
    CLI_ERROR_CODES.AST_CONFIG_INVALID,
    `--scope 只能是 user、project 或 local，收到 ${JSON.stringify(raw)}`,
  )
}

function assertContained(child: string, parent: string): void {
  const rel = relative(parent, child)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, '配置目标路径越界，已拒绝写入')
  }
}

export function resolveConfigTarget(options: ResolveTargetOptions): ConfigTarget {
  const scope = parseScope(options.scope)
  const workspaceRoot = resolve(options.cwd, options.workspace ?? '.')
  if (scope === 'project') {
    const astDir = join(workspaceRoot, '.ast')
    const path = join(astDir, 'config.json')
    assertContained(path, astDir)
    return { scope: 'project', requestedScope: 'project', path, displayPath: '.ast/config.json', workspaceRoot }
  }
  if (scope === 'local') {
    const astDir = join(workspaceRoot, '.ast')
    const path = join(astDir, 'config.local.json')
    assertContained(path, astDir)
    return { scope: 'local', requestedScope: 'local', path, displayPath: '.ast/config.local.json', workspaceRoot }
  }
  if (scope === 'user') {
    const astDir = join(options.home, '.ast')
    const path = join(astDir, 'config.json')
    assertContained(path, astDir)
    return { scope: 'user', requestedScope: 'user', path, displayPath: '~/.ast/config.json', workspaceRoot }
  }
  const explicit = options.env.AST_CONFIG?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    const path = resolve(workspaceRoot, explicit)
    return {
      scope: 'env',
      requestedScope: undefined,
      path,
      displayPath: explicit,
      workspaceRoot,
      note: 'AST_CONFIG 已设置且未指定 --scope：使用该文件',
    }
  }
  const astDir = join(options.home, '.ast')
  const path = join(astDir, 'config.json')
  assertContained(path, astDir)
  return { scope: 'user', requestedScope: undefined, path, displayPath: '~/.ast/config.json', workspaceRoot }
}

export function assertTargetWritableLocation(target: ConfigTarget): void {
  if (target.scope === 'project' || target.scope === 'local') {
    if (!existsSync(target.workspaceRoot) || !statSync(target.workspaceRoot).isDirectory()) {
      throw new CliError(
        CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED,
        'workspace 不存在或不是目录',
      )
    }
  }
  if (existsSync(target.path)) {
    let stats
    try {
      stats = statSync(target.path)
    } catch (error) {
      throw new CliError(
        CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED,
        `无法检查配置目标 ${target.displayPath}：${errorMessage(error)}`,
      )
    }
    if (!stats.isFile()) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, `配置目标不是普通文件：${target.displayPath}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Secret field scanning
// ---------------------------------------------------------------------------

/** Recursively finds secret-like field names; roleModels/bindings keys are identifiers, not fields. */
export function findSecretField(value: unknown, path: string[] = [], skipCurrentKeys = false): string | null {
  if (!isRecord(value)) return null
  for (const [key, child] of Object.entries(value)) {
    if (!skipCurrentKeys && SECRET_FIELD_RE.test(key)) {
      return [...path, key].join('.') || key
    }
    const childSkip = key === 'roleModels' || key === 'bindings'
    const nested = findSecretField(child, [...path, key], childSkip)
    if (nested !== null) return nested
  }
  return null
}

export function assertNoSecretFields(value: unknown, label: string): void {
  const field = findSecretField(value)
  if (field !== null) {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET,
      `${label} 含禁止字段 ${field}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`,
      { field },
    )
  }
}

// ---------------------------------------------------------------------------
// Document reading and atomic writing
// ---------------------------------------------------------------------------

interface TargetDocument {
  readonly exists: boolean
  readonly doc: Record<string, unknown>
}

interface ModelBlockLocation {
  readonly block: Record<string, unknown>
  readonly projectConfig: boolean
  readonly wrapped: boolean
}

function readTargetDocument(target: ConfigTarget): TargetDocument {
  if (!existsSync(target.path)) return { exists: false, doc: {} }
  assertTargetWritableLocation(target)
  let text: string
  try {
    text = readFileSync(target.path, 'utf8')
  } catch (error) {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED,
      `无法读取配置目标 ${target.displayPath}：${errorMessage(error)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `配置文件不是合法 JSON：${target.displayPath}`)
  }
  if (!isRecord(parsed)) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `配置文件根节点必须是 JSON 对象：${target.displayPath}`)
  }
  return { exists: true, doc: parsed }
}

function locateModelBlock(doc: Record<string, unknown>, forWrite: boolean): ModelBlockLocation | null {
  const projectConfig = looksLikeProjectConfig(doc)
  if (projectConfig) {
    if ('models' in doc) {
      if (!isRecord(doc.models)) {
        throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'models 必须是 JSON 对象')
      }
      return { block: doc.models, projectConfig, wrapped: true }
    }
    if (!forWrite) return null
    const block: Record<string, unknown> = {}
    doc.models = block
    return { block, projectConfig, wrapped: true }
  }
  if ('models' in doc) {
    if (!isRecord(doc.models)) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'models 必须是 JSON 对象')
    }
    return { block: doc.models, projectConfig, wrapped: true }
  }
  if (MODEL_CONFIG_FIELDS.some((field) => field in doc)) {
    return { block: doc, projectConfig, wrapped: false }
  }
  if (!forWrite) return null
  const block: Record<string, unknown> = {}
  doc.models = block
  return { block, projectConfig, wrapped: true }
}

function fieldError(field: string, failure: { kind: 'invalid' | 'plaintext_secret'; message: string }): CliError {
  const code =
    failure.kind === 'plaintext_secret'
      ? CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET
      : CLI_ERROR_CODES.AST_CONFIG_INVALID
  return new CliError(code, failure.message, { field })
}

function validateModelBlockFields(block: Record<string, unknown>): void {
  for (const field of MODEL_CONFIG_FIELDS) {
    if (!(field in block)) continue
    const result = validateModelField(field, block[field])
    if (!result.ok) throw fieldError(`models.${field}`, result)
  }
}

function locateLearningBlock(doc: Record<string, unknown>, forWrite: boolean): Record<string, unknown> | null {
  if ('learning' in doc) {
    if (!isRecord(doc.learning)) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'learning 必须是 JSON 对象')
    }
    return doc.learning
  }
  if (!forWrite) return null
  const block: Record<string, unknown> = {}
  doc.learning = block
  return block
}

function assertLearningOwnership(block: Record<string, unknown>, target: ConfigTarget): void {
  if (target.scope !== 'user' && 'userAutoEdit' in block) {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_INVALID,
      'learning.userAutoEdit 只能写入用户配置（--scope user）；项目或本地配置不能授予全局技能自动写权限',
      { field: 'learning.userAutoEdit' },
    )
  }
}

function validateLearningBlock(doc: Record<string, unknown>, target: ConfigTarget): void {
  if (!('learning' in doc)) return
  if (!isRecord(doc.learning)) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'learning 必须是 JSON 对象')
  }
  assertLearningOwnership(doc.learning, target)
  const result = LearningConfigSchema.safeParse(doc.learning)
  if (!result.success) {
    const detail = issuesFromZod(result.error.issues)
      .map((issue) => (issue.path.length > 0 ? `learning.${issue.path}: ${issue.message}` : issue.message))
      .join('；')
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `learning 配置无效：${detail}`)
  }
}

function validateTargetDocument(
  doc: Record<string, unknown>,
  target: ConfigTarget,
  location: ModelBlockLocation | null,
): void {
  if (location !== null) validateModelBlockFields(location.block)
  validateLearningBlock(doc, target)
  if (!looksLikeProjectConfig(doc)) return
  try {
    validateProjectConfig(doc)
  } catch (error) {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_INVALID,
      `写入后会违反 ProjectConfigSchema：${errorMessage(error)}`,
    )
  }
}

function writeDocumentAtomic(target: ConfigTarget, doc: Record<string, unknown>): void {
  assertTargetWritableLocation(target)
  const directory = dirname(target.path)
  try {
    mkdirSync(directory, { recursive: true })
  } catch (error) {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED,
      `无法创建配置目录 ${target.displayPath}：${errorMessage(error)}`,
    )
  }
  const tempPath = join(
    directory,
    `.${basename(target.path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    writeFileSync(tempPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8' })
    renameSync(tempPath, target.path)
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // Best-effort cleanup; the original write error is the actionable one.
    }
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED,
      `写入配置失败 ${target.displayPath}：${errorMessage(error)}`,
    )
  }
}

export interface ModelWriteResult {
  readonly changed: boolean
  readonly scope: ResolvedConfigScope
  readonly path: string
  readonly displayPath: string
  readonly note?: string
}

function targetFields(target: ConfigTarget): Omit<ModelWriteResult, 'changed'> {
  return {
    scope: target.scope,
    path: target.path,
    displayPath: target.displayPath,
    ...(target.note !== undefined ? { note: target.note } : {}),
  }
}

function prepareWrite(target: ConfigTarget): TargetDocument {
  assertTargetWritableLocation(target)
  const read = readTargetDocument(target)
  assertNoSecretFields(read.doc, target.displayPath)
  return read
}

function finishWrite(
  target: ConfigTarget,
  read: TargetDocument,
  beforeCompact: string | null,
  location?: ModelBlockLocation | null,
): ModelWriteResult {
  assertNoSecretFields(read.doc, target.displayPath)
  const modelLocation = location === undefined ? locateModelBlock(read.doc, false) : location
  validateTargetDocument(read.doc, target, modelLocation)
  const changed = beforeCompact !== JSON.stringify(read.doc)
  if (changed) writeDocumentAtomic(target, read.doc)
  return { changed, ...targetFields(target) }
}

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

export type ParsedConfigKey =
  | { readonly kind: 'field'; readonly field: Exclude<ModelConfigField, 'roleModels'> }
  | { readonly kind: 'roleModels' }
  | { readonly kind: 'roleModel'; readonly role: string }
  | { readonly kind: 'learningBlock' }
  | { readonly kind: 'learning'; readonly field: LearningConfigField }

const EXACT_KEY_MAP: Readonly<Record<string, ParsedConfigKey>> = {
  'models.baseURL': { kind: 'field', field: 'baseURL' },
  'models.apiKeyEnv': { kind: 'field', field: 'apiKeyEnv' },
  'models.defaultModel': { kind: 'field', field: 'defaultModel' },
  'models.timeoutMs': { kind: 'field', field: 'timeoutMs' },
  'models.streamIdleTimeoutMs': { kind: 'field', field: 'streamIdleTimeoutMs' },
  'models.roleModels': { kind: 'roleModels' },
  learning: { kind: 'learningBlock' },
}

function unknownKey(raw: string): CliError {
  return new CliError(
    CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY,
    `未知配置键：${raw}；允许的键：${CONFIG_SETTABLE_KEYS.join(', ')}`,
    { key: raw },
  )
}

function secretKey(raw: string): CliError {
  return new CliError(
    CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET,
    `禁止使用明文字段 ${raw}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`,
    { key: raw },
  )
}

export function parseConfigKey(raw: string): ParsedConfigKey {
  const exact = EXACT_KEY_MAP[raw]
  if (exact !== undefined) return exact
  const rolePrefix = 'models.roleModels.'
  if (raw.startsWith(rolePrefix)) {
    const role = raw.slice(rolePrefix.length)
    if (role.length === 0 || role.includes('.')) throw unknownKey(raw)
    if (!RoleIdSchema.safeParse(role).success) {
      if (SECRET_FIELD_RE.test(role)) throw secretKey(raw)
      throw new CliError(
        CLI_ERROR_CODES.AST_CONFIG_INVALID,
        `roleModels 的角色名 ${role} 必须是 canonical kebab-case 或 local:/project: 前缀`,
        { key: raw },
      )
    }
    return { kind: 'roleModel', role }
  }
  const learningPrefix = 'learning.'
  if (raw.startsWith(learningPrefix)) {
    const field = raw.slice(learningPrefix.length)
    if ((LEARNING_CONFIG_FIELDS as readonly string[]).includes(field)) {
      return { kind: 'learning', field: field as LearningConfigField }
    }
    if (SECRET_FIELD_RE.test(field)) throw secretKey(raw)
    throw unknownKey(raw)
  }
  if (raw.split('.').some((segment) => SECRET_FIELD_RE.test(segment))) throw secretKey(raw)
  throw unknownKey(raw)
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

function parseJsonObjectValue(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `${label} 需要 JSON 对象，例如 {"ceo":"model-id"}`)
  }
  if (!isRecord(parsed)) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `${label} 需要 JSON 对象，例如 {"ceo":"model-id"}`)
  }
  return parsed
}

export interface SetOptions {
  readonly target: ConfigTarget
  readonly env: Readonly<Record<string, string | undefined>>
}

export interface SetModelResult extends ModelWriteResult {
  readonly key: string
  readonly value: unknown
  readonly apiKeyStatus?: ApiKeyPresence
}

export function setModelConfigValue(keyRaw: string, rawValue: string, options: SetOptions): SetModelResult {
  const parsed = parseConfigKey(keyRaw)
  let apply: (block: Record<string, unknown>) => void
  let outputValue: unknown
  let apiKeyStatus: ApiKeyPresence | undefined

  if (parsed.kind === 'roleModel') {
    const result = validateModelField('roleModels', { [parsed.role]: rawValue })
    if (!result.ok) throw fieldError(`models.roleModels.${parsed.role}`, result)
    const roleModels = result.value as Record<string, string>
    const model = roleModels[parsed.role]
    if (model === undefined) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `roleModels.${parsed.role} 必须是非空模型 id`)
    }
    outputValue = model
    apply = (block) => {
      const current = block.roleModels
      if (current !== undefined && !isRecord(current)) {
        throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'roleModels 必须是 角色→模型 的对象')
      }
      block.roleModels = { ...(current as Record<string, string> | undefined), [parsed.role]: model }
    }
  } else if (parsed.kind === 'roleModels') {
    const rawObject = parseJsonObjectValue(rawValue, 'models.roleModels')
    const result = validateModelField('roleModels', rawObject)
    if (!result.ok) throw fieldError('models.roleModels', result)
    const roleModels = result.value as Record<string, string>
    outputValue = { ...roleModels }
    apply = (block) => {
      block.roleModels = { ...roleModels }
    }
  } else if (parsed.kind === 'field') {
    const field = parsed.field
    let value: unknown = rawValue
    if (field === 'timeoutMs' || field === 'streamIdleTimeoutMs') {
      const trimmed = rawValue.trim()
      value = /^\d+$/.test(trimmed) ? Number(trimmed) : rawValue
    }
    const result = validateModelField(field, value)
    if (!result.ok) throw fieldError(`models.${field}`, result)
    const validated = result.value
    if (field === 'baseURL') {
      outputValue = displayBaseUrl(validated as string)
    } else if (field === 'apiKeyEnv') {
      outputValue = validated
      apiKeyStatus = apiKeyPresence(validated as string, options.env)
    } else {
      outputValue = validated
    }
    apply = (block) => {
      block[field] = validated
    }
  } else {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `请使用 learning 配置命令处理：${keyRaw}`)
  }

  const read = prepareWrite(options.target)
  const beforeCompact = read.exists ? JSON.stringify(read.doc) : null
  const location = locateModelBlock(read.doc, true)
  if (location === null) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, '无法定位 models 配置块')
  }
  apply(location.block)
  const result = finishWrite(options.target, read, beforeCompact, location)
  return {
    ...result,
    key: keyRaw,
    value: outputValue,
    ...(apiKeyStatus !== undefined ? { apiKeyStatus } : {}),
  }
}

export interface PatchResult extends ModelWriteResult {
  readonly applied: string[]
}

export function normalizePatchInput(raw: unknown): Partial<Record<ModelConfigField, unknown>> {
  if (!isRecord(raw)) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'patch 必须是 JSON 对象')
  }
  assertNoSecretFields(raw, 'patch')
  let partialRaw: Record<string, unknown>
  if ('models' in raw) {
    if (Object.keys(raw).length !== 1) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'patch 若使用 models 包装，不能同时包含其他顶层字段')
    }
    if (!isRecord(raw.models)) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'patch.models 必须是 JSON 对象')
    }
    partialRaw = raw.models
  } else {
    partialRaw = raw
  }
  const normalized: Partial<Record<ModelConfigField, unknown>> = {}
  for (const [key, value] of Object.entries(partialRaw)) {
    const field = (MODEL_CONFIG_FIELDS as readonly string[]).includes(key) ? (key as ModelConfigField) : null
    if (field === null) {
      if (SECRET_FIELD_RE.test(key)) {
        throw new CliError(
          CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET,
          `禁止使用明文字段 models.${key}：密钥不得写入配置，请改用 apiKeyEnv 指定环境变量名`,
          { field: `models.${key}` },
        )
      }
      throw new CliError(
        CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY,
        `未知配置键：models.${key}；允许的键：${CONFIG_SETTABLE_KEYS.join(', ')}`,
        { key: `models.${key}` },
      )
    }
    const result = validateModelField(field, value)
    if (!result.ok) throw fieldError(`models.${field}`, result)
    normalized[field] = result.value
  }
  return normalized
}

export function patchModelConfig(
  partial: Partial<Record<ModelConfigField, unknown>>,
  options: SetOptions,
): PatchResult {
  if (Object.keys(partial).length === 0) {
    return { changed: false, ...targetFields(options.target), applied: [] }
  }
  const read = prepareWrite(options.target)
  const beforeCompact = read.exists ? JSON.stringify(read.doc) : null
  const location = locateModelBlock(read.doc, true)
  if (location === null) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, '无法定位 models 配置块')
  }
  const applied: string[] = []
  for (const [field, value] of Object.entries(partial) as Array<[ModelConfigField, unknown]>) {
    applied.push(`models.${field}`)
    if (field === 'roleModels') {
      const current = location.block.roleModels
      if (current !== undefined && !isRecord(current)) {
        throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'roleModels 必须是 角色→模型 的对象')
      }
      location.block.roleModels = {
        ...(current as Record<string, string> | undefined),
        ...(value as Record<string, string>),
      }
    } else {
      location.block[field] = value
    }
  }
  const result = finishWrite(options.target, read, beforeCompact, location)
  return { ...result, applied }
}

export interface UnsetResult extends ModelWriteResult {
  readonly key: string
}

export function unsetModelConfigValue(keyRaw: string, options: { readonly target: ConfigTarget }): UnsetResult {
  const parsed = parseConfigKey(keyRaw)
  const target = options.target
  const read = prepareWrite(target)
  if (!read.exists) {
    return {
      changed: false,
      ...targetFields(target),
      key: keyRaw,
      note: `${target.displayPath} 不存在，无变更`,
    }
  }
  const beforeCompact = JSON.stringify(read.doc)
  const location = locateModelBlock(read.doc, false)
  if (location === null) {
    return {
      changed: false,
      ...targetFields(target),
      key: keyRaw,
      note: `${target.displayPath} 中未设置 ${keyRaw}，无变更`,
    }
  }

  let removed = false
  if (parsed.kind === 'learning' || parsed.kind === 'learningBlock') {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `请使用 learning 配置命令处理：${keyRaw}`)
  }
  if (parsed.kind === 'roleModels') {
    if ('roleModels' in location.block) {
      delete location.block.roleModels
      removed = true
    }
  } else if (parsed.kind === 'roleModel') {
    const roleModels = location.block.roleModels
    if (isRecord(roleModels) && parsed.role in roleModels) {
      delete roleModels[parsed.role]
      if (Object.keys(roleModels).length === 0) delete location.block.roleModels
      removed = true
    }
  } else if (parsed.kind === 'field' && parsed.field in location.block) {
    delete location.block[parsed.field]
    removed = true
  }

  if (!removed) {
    return {
      changed: false,
      ...targetFields(target),
      key: keyRaw,
      note: `${target.displayPath} 中未设置 ${keyRaw}，无变更`,
    }
  }

  const result = finishWrite(target, read, beforeCompact, location)
  return { ...result, key: keyRaw }
}

function parseLearningValue(field: LearningConfigField, raw: string): unknown {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  let candidate: unknown = raw
  if (lower === 'true') candidate = true
  else if (lower === 'false') candidate = false
  else if (/^-?\d+$/.test(trimmed)) candidate = Number(trimmed)
  const result = LearningConfigSchema.safeParse({ [field]: candidate })
  if (result.success) return (result.data as Record<string, unknown>)[field]
  const detail = issuesFromZod(result.error.issues)
    .map((issue) => (issue.path.length > 0 ? `learning.${field}: ${issue.message}` : issue.message))
    .join('；')
  throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `learning.${field} 无效：${detail}`, {
    field: `learning.${field}`,
  })
}

export interface SetLearningResult extends ModelWriteResult {
  readonly key: string
  readonly value: unknown
}

export function setLearningConfigValue(
  keyRaw: string,
  rawValue: string,
  options: { readonly target: ConfigTarget },
): SetLearningResult {
  const parsed = parseConfigKey(keyRaw)
  const target = options.target
  if (parsed.kind === 'learning') {
    const value = parseLearningValue(parsed.field, rawValue)
    if (parsed.field === 'userAutoEdit' && target.scope !== 'user') {
      throw new CliError(
        CLI_ERROR_CODES.AST_CONFIG_INVALID,
        'learning.userAutoEdit 只能写入用户配置（--scope user）；项目或本地配置不能授予全局技能自动写权限',
        { field: 'learning.userAutoEdit' },
      )
    }
    const read = prepareWrite(target)
    const beforeCompact = read.exists ? JSON.stringify(read.doc) : null
    const block = locateLearningBlock(read.doc, true)
    if (block === null) throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, '无法定位 learning 配置块')
    block[parsed.field] = value
    const result = finishWrite(target, read, beforeCompact)
    return { ...result, key: keyRaw, value }
  }
  if (parsed.kind === 'learningBlock') {
    const rawObject = parseJsonObjectValue(rawValue, 'learning')
    assertLearningOwnership(rawObject, target)
    const validation = LearningConfigSchema.safeParse(rawObject)
    if (!validation.success) {
      const detail = issuesFromZod(validation.error.issues)
        .map((issue) => (issue.path.length > 0 ? `learning.${issue.path}: ${issue.message}` : issue.message))
        .join('；')
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `learning 配置无效：${detail}`)
    }
    const value = { ...validation.data }
    const read = prepareWrite(target)
    const beforeCompact = read.exists ? JSON.stringify(read.doc) : null
    read.doc.learning = value
    const result = finishWrite(target, read, beforeCompact)
    return { ...result, key: keyRaw, value }
  }
  throw unknownKey(keyRaw)
}

export function unsetLearningConfigValue(
  keyRaw: string,
  options: { readonly target: ConfigTarget },
): UnsetResult {
  const parsed = parseConfigKey(keyRaw)
  const target = options.target
  if (parsed.kind !== 'learning' && parsed.kind !== 'learningBlock') throw unknownKey(keyRaw)
  if (parsed.kind === 'learning' && parsed.field === 'userAutoEdit' && target.scope !== 'user') {
    throw new CliError(
      CLI_ERROR_CODES.AST_CONFIG_INVALID,
      'learning.userAutoEdit 只能操作用户配置（--scope user）；项目或本地配置不能授予全局技能自动写权限',
      { field: 'learning.userAutoEdit' },
    )
  }
  const read = prepareWrite(target)
  if (!read.exists) {
    return {
      changed: false,
      ...targetFields(target),
      key: keyRaw,
      note: `${target.displayPath} 不存在，无变更`,
    }
  }
  const beforeCompact = JSON.stringify(read.doc)
  let removed = false
  if (parsed.kind === 'learningBlock') {
    if ('learning' in read.doc) {
      if (!isRecord(read.doc.learning)) {
        throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'learning 必须是 JSON 对象')
      }
      delete read.doc.learning
      removed = true
    }
  } else {
    const block = locateLearningBlock(read.doc, false)
    if (block !== null && parsed.field in block) {
      delete block[parsed.field]
      if (Object.keys(block).length === 0) delete read.doc.learning
      removed = true
    }
  }
  if (!removed) {
    return {
      changed: false,
      ...targetFields(target),
      key: keyRaw,
      note: `${target.displayPath} 中未设置 ${keyRaw}，无变更`,
    }
  }
  const result = finishWrite(target, read, beforeCompact)
  return { ...result, key: keyRaw }
}

/** Wizard save: replace the six managed model fields while preserving unknown fields. */
export function replaceWizardModels(
  models: Record<string, unknown>,
  options: { readonly target: ConfigTarget },
): ModelWriteResult {
  const target = options.target
  const read = prepareWrite(target)
  const beforeCompact = read.exists ? JSON.stringify(read.doc) : null
  const location = locateModelBlock(read.doc, true)
  if (location === null) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED, '无法定位 models 配置块')
  }
  for (const field of MODEL_CONFIG_FIELDS) {
    delete location.block[field]
  }
  for (const [field, value] of Object.entries(models)) {
    location.block[field] = value
  }
  return finishWrite(target, read, beforeCompact, location)
}
