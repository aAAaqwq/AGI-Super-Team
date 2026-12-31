/**
 * OpenAI-compatible Chat Completions client for the conductor router.
 * Zero deps (fetch only). ADR-0002 semantics: baseURL root probing, env-only
 * api keys (never logged, never echoed — baseURL redacted too), structured
 * output downgrade json_schema(strict) -> json_object -> text_json only on
 * 400/422, strict JSON + schema validation, retry on 429/5xx/network/timeout,
 * and terminal AbortSignal cancellation without retry.
 */
import { normalizeUsage, type ModelUsage } from './usage.js'

export type ChatRole = 'system' | 'user' | 'assistant'
export interface ChatMessage {
  role: ChatRole
  content: string
}
export interface RetryPolicy {
  /** Retries after the initial attempt. Default 3. */
  maxRetries?: number | undefined
  baseDelayMs?: number | undefined
  maxDelayMs?: number | undefined
  /** Cap applied to a server-provided Retry-After. Default 30000. */
  maxRetryAfterMs?: number | undefined
}
export interface FetchHeadersLike {
  get(name: string): string | null
}
export interface FetchResponseLike {
  ok: boolean
  status: number
  headers: FetchHeadersLike
  text(): Promise<string>
}
export interface FetchRequestInitLike {
  method: string
  headers: Record<string, string>
  body: string
  signal: AbortSignal
}
export type FetchLike = (url: string, init: FetchRequestInitLike) => Promise<FetchResponseLike>
export interface ChatClientConfig {
  baseURL: string
  /** Environment variable NAME holding the key, never the key itself. */
  apiKeyEnv: string
  defaultModel: string
  roleModels?: Record<string, string> | undefined
  timeoutMs?: number | undefined
  retry?: RetryPolicy | undefined
  headers?: Record<string, string> | undefined
  /** Injectable env/fetch for tests; default to process.env / globalThis.fetch. */
  env?: Record<string, string | undefined> | undefined
  fetch?: FetchLike | undefined
}
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: readonly string[] }
/** Validator function or any zod-like schema exposing `safeParse`. */
export type StructuredValidator<T> =
  | ((value: unknown) => ValidationResult<T>)
  | { safeParse(input: unknown): { success: true; data: T } | { success: false; error: unknown } }
export interface CompleteStructuredRequest<T> {
  /** One observation per transport attempt, including format fallback and correction. */
  onUsage?: ((usage: ModelUsage | null, model: string) => void) | undefined
  /** Explicit model id. Overrides roleModels[role] and defaultModel. */
  model?: string | undefined
  /** Optional role id used to resolve roleModels[role]. */
  role?: string | undefined
  messages: ChatMessage[]
  /** JSON Schema object sent in response_format and/or used for validation. */
  schema: Record<string, unknown>
  schemaName: string
  validate?: StructuredValidator<T> | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  /** Correction retries after a parse/validation failure, per mode. Default 1. */
  maxParseRetries?: number | undefined
}
export interface ChatClient {
  completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T>
}
export interface LlmClientErrorOptions {
  code: string
  type: string
  message: string
  httpStatus?: number | null | undefined
  retryable?: boolean | undefined
  param?: string | null | undefined
  upstreamCode?: string | null | undefined
}
/** Structured client error; shape follows ADR-0002 (`code/type/message/httpStatus/retryable`). */
export class LlmClientError extends Error {
  readonly code: string
  readonly type: string
  readonly httpStatus: number | null
  readonly retryable: boolean
  readonly param: string | null
  readonly upstreamCode: string | null
  constructor(options: LlmClientErrorOptions) {
    super(options.message)
    this.name = 'LlmClientError'
    this.code = options.code
    this.type = options.type
    this.httpStatus = options.httpStatus ?? null
    this.retryable = options.retryable ?? false
    this.param = options.param ?? null
    this.upstreamCode = options.upstreamCode ?? null
  }
  toJSON(): {
    code: string
    type: string
    message: string
    httpStatus: number | null
    retryable: boolean
    param?: string | null
    upstreamCode?: string | null
  } {
    return {
      code: this.code,
      type: this.type,
      message: this.message,
      httpStatus: this.httpStatus,
      retryable: this.retryable,
      ...(this.param !== null ? { param: this.param } : {}),
      ...(this.upstreamCode !== null ? { upstreamCode: this.upstreamCode } : {}),
    }
  }
}
export function isLlmClientError(value: unknown): value is LlmClientError { return value instanceof LlmClientError }
export const STRUCTURED_MODES = ['json_schema', 'json_object', 'text_json'] as const
export type StructuredMode = (typeof STRUCTURED_MODES)[number]
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_BASE_DELAY_MS = 250
const DEFAULT_MAX_DELAY_MS = 4_000
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000
// -- Config + endpoint helpers
function configError(message: string): LlmClientError {
  return new LlmClientError({ code: 'AST_INVALID_CONFIG', type: 'config_error', message, retryable: false })
}
function missingCredentialError(apiKeyEnv: string): LlmClientError {
  return new LlmClientError({
    code: 'AST_MISSING_CREDENTIAL',
    type: 'config_error',
    message: `Environment variable ${apiKeyEnv} is not set`,
    retryable: false,
  })
}
export function normalizeBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw configError('baseURL must be a non-empty string')
  }
  const base = raw.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(base)) {
    throw configError('baseURL must be the API root, not a full /chat/completions endpoint')
  }
  return base
}
/**
 * `/v1` base -> one endpoint. Otherwise probe `{base}/v1/chat/completions`
 * first, then `{base}/chat/completions`.
 */
export function buildChatEndpointCandidates(rawBase: string): string[] {
  const base = normalizeBaseUrl(rawBase)
  if (/\/v1$/i.test(base)) return [`${base}/chat/completions`]
  return [`${base}/v1/chat/completions`, `${base}/chat/completions`]
}
interface ResolvedRetryPolicy {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  maxRetryAfterMs: number
}
function resolveRetryPolicy(policy: RetryPolicy | undefined): ResolvedRetryPolicy {
  const maxRetries = policy?.maxRetries ?? DEFAULT_MAX_RETRIES
  const baseDelayMs = policy?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const maxDelayMs = policy?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const maxRetryAfterMs = policy?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw configError('retry.maxRetries must be a non-negative integer')
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) throw configError('retry.baseDelayMs must be a non-negative number')
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) throw configError('retry.maxDelayMs must be a non-negative number')
  if (!Number.isFinite(maxRetryAfterMs) || maxRetryAfterMs < 0) {
    throw configError('retry.maxRetryAfterMs must be a non-negative number')
  }
  return { maxRetries, baseDelayMs, maxDelayMs, maxRetryAfterMs }
}
// -- Strict JSON + JSON Schema subset validation
export type StrictJsonResult = { ok: true; value: unknown } | { ok: false; error: string }
export function extractStrictJson(text: string): StrictJsonResult {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: 'empty model output' }
  let candidate = text.trim()
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(candidate)
  if (fenced !== null && fenced[1] !== undefined) candidate = fenced[1].trim()
  if (!/^[[{]/.test(candidate)) {
    return { ok: false, error: 'output is not a single bare JSON object/array' }
  }
  try {
    return { ok: true, value: JSON.parse(candidate) as unknown }
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'number') : typeof value
}
function typeMatches(schemaType: string, actual: string): boolean {
  return schemaType === actual || (schemaType === 'number' && actual === 'integer')
}
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]))
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a)
    return aKeys.length === Object.keys(b).length && aKeys.every((key) => key in b && deepEqual(a[key], b[key]))
  }
  return false
}
function validateNode(value: unknown, schema: unknown, path: string): string[] {
  if (schema === true) return []
  if (schema === false) return [`${path}: no value is allowed`]
  if (!isRecord(schema)) return []
  const errors: string[] = []
  if ('const' in schema && !deepEqual(value, schema['const'])) {
    errors.push(`${path}: must equal ${JSON.stringify(schema['const'])}`)
  }
  if (Array.isArray(schema['enum']) && !schema['enum'].some((item) => deepEqual(item, value))) {
    errors.push(`${path}: value is not one of the allowed values`)
  }
  if (schema['type'] !== undefined) {
    const allowed = Array.isArray(schema['type']) ? schema['type'] : [schema['type']]
    const actual = jsonTypeOf(value)
    if (!allowed.some((type) => typeof type === 'string' && typeMatches(type, actual))) {
      errors.push(`${path}: expected ${allowed.map(String).join('|')}, got ${actual}`)
      return errors
    }
  }
  if (Array.isArray(schema['anyOf']) && !schema['anyOf'].some((branch) => validateNode(value, branch, path).length === 0)) {
    errors.push(`${path}: value does not match any allowed schema`)
  }
  if (typeof value === 'string') {
    const { minLength, maxLength, pattern } = schema
    if (typeof minLength === 'number' && value.length < minLength) errors.push(`${path}: string shorter than ${minLength}`)
    if (typeof maxLength === 'number' && value.length > maxLength) errors.push(`${path}: string longer than ${maxLength}`)
    if (typeof pattern === 'string') {
      try {
        if (!new RegExp(pattern).test(value)) errors.push(`${path}: string does not match pattern`)
      } catch {
        errors.push(`${path}: schema contains an invalid pattern`)
      }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      errors.push(`${path}: ${value} < minimum ${schema['minimum']}`)
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      errors.push(`${path}: ${value} > maximum ${schema['maximum']}`)
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) {
      errors.push(`${path}: array has fewer than ${schema['minItems']} items`)
    }
    if (schema['items'] !== undefined) {
      value.forEach((item, index) => errors.push(...validateNode(item, schema['items'], `${path}[${index}]`)))
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema['properties']) ? schema['properties'] : {}
    for (const key of Array.isArray(schema['required']) ? schema['required'] : []) {
      if (typeof key === 'string' && !(key in value)) errors.push(`${path}: missing required property "${key}"`)
    }
    for (const [key, item] of Object.entries(value)) {
      if (key in properties) errors.push(...validateNode(item, properties[key], `${path}.${key}`))
      else if (schema['additionalProperties'] === false) errors.push(`${path}: unexpected property "${key}"`)
      else if (isRecord(schema['additionalProperties'])) {
        errors.push(...validateNode(item, schema['additionalProperties'], `${path}.${key}`))
      }
    }
  }
  return errors
}
/** Built-in JSON Schema subset check used when no explicit validator is supplied. */
export function validateJsonSchema(value: unknown, schema: Record<string, unknown>): string[] {
  return validateNode(value, schema, '$')
}
function issuesFromError(error: unknown): string[] {
  if (isRecord(error) && Array.isArray(error['issues'])) {
    const issues = error['issues']
      .map((issue) => {
        if (!isRecord(issue)) return 'validation issue'
        const path = Array.isArray(issue['path']) ? issue['path'].map(String).join('.') : ''
        const message = typeof issue['message'] === 'string' ? issue['message'] : 'invalid value'
        return path.length > 0 ? `${path}: ${message}` : message
      })
      .filter((item): item is string => item.length > 0)
    if (issues.length > 0) return issues
  }
  if (error instanceof Error && error.message.length > 0) return [error.message]
  return ['schema validation failed']
}
function runValidator<T>(
  value: unknown,
  validate: StructuredValidator<T> | undefined,
  schema: Record<string, unknown>,
): ValidationResult<T> {
  if (validate !== undefined) {
    try {
      if (typeof validate === 'function') {
        const outcome = validate(value)
        if (isRecord(outcome) && 'ok' in outcome) {
          if (outcome['ok'] === true && 'value' in outcome) return { ok: true, value: outcome['value'] as T }
          if (outcome['ok'] === false) {
            const errors = Array.isArray(outcome['errors']) ? outcome['errors'].map(String) : ['validation failed']
            return { ok: false, errors: errors.length > 0 ? errors : ['validation failed'] }
          }
        }
        return { ok: false, errors: ['validator returned an unexpected result'] }
      }
      const parsed = validate.safeParse(value)
      if (parsed.success) return { ok: true, value: parsed.data }
      return { ok: false, errors: issuesFromError(parsed.error) }
    } catch (error) {
      return { ok: false, errors: issuesFromError(error) }
    }
  }
  const errors = validateJsonSchema(value, schema)
  return errors.length === 0 ? { ok: true, value: value as T } : { ok: false, errors }
}
// -- HTTP / retry core
interface UpstreamErrorInfo {
  type: string
  message: string
  param: string | null
  upstreamCode: string | null
  bodyHadErrorObject: boolean
}
interface AttemptContext {
  url: string
  apiKey: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  signal: AbortSignal | undefined
  fetchImpl: FetchLike
  sanitize: (text: string) => string
}
type AttemptOutcome =
  | { kind: 'ok'; status: number; content: string; usage: ModelUsage | null }
  | { kind: 'http_error'; status: number; headers: FetchHeadersLike; error: UpstreamErrorInfo }
  | { kind: 'network_error'; message: string }
  | { kind: 'invalid_response'; status: number; message: string }
  | { kind: 'timeout'; timeoutMs: number }
  | { kind: 'aborted' }
function parseOpenAiError(status: number, rawText: string, sanitize: (text: string) => string): UpstreamErrorInfo {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(rawText) as unknown
  } catch {
    parsed = null
  }
  const nested = isRecord(parsed) ? parsed['error'] : null
  if (isRecord(nested)) {
    const rawMessage = typeof nested['message'] === 'string' ? nested['message'] : ''
    const code = nested['code']
    return {
      type: typeof nested['type'] === 'string' ? nested['type'] : 'api_error',
      message: sanitize(rawMessage).slice(0, 300) || `HTTP ${status}`,
      param: typeof nested['param'] === 'string' ? nested['param'] : null,
      upstreamCode: typeof code === 'string' || typeof code === 'number' ? String(code) : null,
      bodyHadErrorObject: true,
    }
  }
  return {
    type: 'http_error',
    message: sanitize(typeof rawText === 'string' ? rawText.trim() : '').slice(0, 200) || `HTTP ${status}`,
    param: null,
    upstreamCode: null,
    bodyHadErrorObject: false,
  }
}
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}
function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}
function abortedError(): LlmClientError {
  return new LlmClientError({ code: 'AST_ABORTED', type: 'aborted', message: 'Request aborted by caller', retryable: false })
}
function timeoutError(timeoutMs: number): LlmClientError {
  return new LlmClientError({
    code: 'AST_TIMEOUT',
    type: 'timeout',
    message: `Request timed out after ${timeoutMs} ms`,
    retryable: true,
  })
}
async function attemptOnce(ctx: AttemptContext): Promise<AttemptOutcome> {
  if (ctx.signal?.aborted) return { kind: 'aborted' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ctx.timeoutMs)
  const onExternalAbort = (): void => controller.abort()
  if (ctx.signal !== undefined) ctx.signal.addEventListener('abort', onExternalAbort, { once: true })
  const classifyError = (): AttemptOutcome => {
    if (ctx.signal?.aborted) return { kind: 'aborted' }
    if (timedOut) return { kind: 'timeout', timeoutMs: ctx.timeoutMs }
    return { kind: 'network_error', message: 'Network error while contacting model relay' }
  }
  try {
    let response: FetchResponseLike
    let text: string
    try {
      response = await ctx.fetchImpl(ctx.url, {
        method: 'POST',
        headers: ctx.headers,
        body: ctx.body,
        signal: controller.signal,
      })
    } catch {
      return classifyError()
    }
    try {
      text = await response.text()
    } catch {
      return classifyError()
    }
    if (!response.ok) {
      return {
        kind: 'http_error',
        status: response.status,
        headers: response.headers,
        error: parseOpenAiError(response.status, text, ctx.sanitize),
      }
    }
    let data: unknown
    try {
      data = JSON.parse(text) as unknown
    } catch {
      return { kind: 'invalid_response', status: response.status, message: 'Model relay returned non-JSON body' }
    }
    const choices = isRecord(data) ? data['choices'] : undefined
    if (!Array.isArray(choices) || choices.length === 0) {
      return { kind: 'invalid_response', status: response.status, message: 'Model relay response is missing choices' }
    }
    const first = choices[0]
    const message = isRecord(first) ? first['message'] : undefined
    const content = isRecord(message) && typeof message['content'] === 'string' ? message['content'] : ''
    return { kind: 'ok', status: response.status, content, usage: normalizeUsage(isRecord(data) ? data.usage : undefined) }
  } finally {
    clearTimeout(timer)
    if (ctx.signal !== undefined) ctx.signal.removeEventListener('abort', onExternalAbort)
  }
}
function retryDelayMs(headers: FetchHeadersLike | null, retryNumber: number, policy: ResolvedRetryPolicy): number {
  const retryAfterRaw = headers?.get('retry-after')?.trim() ?? ''
  if (retryAfterRaw !== '') {
    const seconds = Number(retryAfterRaw)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, policy.maxRetryAfterMs)
    const dateMs = Date.parse(retryAfterRaw)
    if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), policy.maxRetryAfterMs)
  }
  return Math.min(policy.baseDelayMs * 2 ** Math.max(0, retryNumber - 1), policy.maxDelayMs)
}
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return signal?.aborted === true ? Promise.reject(abortedError()) : Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortedError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted === true) {
      clearTimeout(timer)
      reject(abortedError())
    } else if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
interface NormalizedConfig {
  baseURL: string
  apiKeyEnv: string
  defaultModel: string
  roleModels: Record<string, string>
  timeoutMs: number
  retry: ResolvedRetryPolicy
  headers: Record<string, string>
  env: Record<string, string | undefined>
  fetchImpl: FetchLike
  sanitize: (text: string) => string
}
function normalizeClientConfig(config: ChatClientConfig): NormalizedConfig {
  if (!isRecord(config)) throw configError('ChatClientConfig must be an object')
  const baseURL = normalizeBaseUrl(config.baseURL)
  if (typeof config.apiKeyEnv !== 'string' || config.apiKeyEnv.trim() === '') {
    throw configError('apiKeyEnv must be the name of an environment variable')
  }
  if (typeof config.defaultModel !== 'string' || config.defaultModel.trim() === '') {
    throw configError('defaultModel must be a non-empty model id')
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw configError('timeoutMs must be a positive number')
  const roleModels: Record<string, string> = {}
  for (const [role, model] of Object.entries(config.roleModels ?? {})) {
    if (typeof role !== 'string' || role === '' || typeof model !== 'string' || model === '') {
      throw configError('roleModels must map role ids to non-empty model ids')
    }
    roleModels[role] = model
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.headers ?? {})) if (typeof value === 'string') headers[key] = value
  const fetchImpl = config.fetch ?? (globalThis.fetch as unknown as FetchLike)
  if (typeof fetchImpl !== 'function') throw configError('fetch is unavailable in this runtime')
  // Never let baseURL/endpoints leak into messages or relayed error text.
  const endpointCandidates = buildChatEndpointCandidates(baseURL)
  return {
    baseURL,
    apiKeyEnv: config.apiKeyEnv,
    defaultModel: config.defaultModel,
    roleModels,
    timeoutMs,
    retry: resolveRetryPolicy(config.retry),
    headers,
    env: config.env ?? process.env,
    fetchImpl,
    sanitize: (text: string) => redactSensitive(text, [baseURL, ...endpointCandidates]),
  }
}
function redactSensitive(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join('[redacted]')
  return out
}
function resolveModel(config: NormalizedConfig, request: CompleteStructuredRequest<unknown>): string {
  if (request.model !== undefined) {
    if (typeof request.model !== 'string' || request.model.trim() === '') {
      throw configError('model must be a non-empty model id when provided')
    }
    return request.model
  }
  if (request.role !== undefined) {
    const mapped = config.roleModels[request.role]
    if (mapped !== undefined) return mapped
  }
  return config.defaultModel
}
interface ChatCompletionRequest {
  onUsage: CompleteStructuredRequest<unknown>['onUsage']
  model: string
  messages: ChatMessage[]
  responseFormat: Record<string, unknown> | undefined
  maxTokens?: number
  signal: AbortSignal | undefined
  timeoutMs: number | undefined
}
function buildResponseFormat(
  mode: StructuredMode,
  schema: Record<string, unknown>,
  schemaName: string,
): Record<string, unknown> | undefined {
  if (mode === 'json_schema') {
    return { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } }
  }
  if (mode === 'json_object') return { type: 'json_object' }
  return undefined
}
async function requestChat(config: NormalizedConfig, request: ChatCompletionRequest): Promise<{ content: string; httpStatus: number }> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw configError('messages must be a non-empty array')
  }
  const rawKey = config.env[config.apiKeyEnv]
  if (typeof rawKey !== 'string' || rawKey.length === 0) throw missingCredentialError(config.apiKeyEnv)
  const apiKey = rawKey
  const sanitize = (text: string): string => redactSensitive(config.sanitize(text), [apiKey])
  if (signalIsAborted(request.signal)) throw abortedError()
  const timeoutMs = request.timeoutMs ?? config.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw configError('timeoutMs must be a positive number')
  const candidates = buildChatEndpointCandidates(config.baseURL)
  const cache = endpointCacheFor(config)
  const orderedCandidates =
    cache.resolved !== null
      ? [cache.resolved, ...candidates.filter((candidate) => candidate !== cache.resolved)]
      : candidates
  const body = JSON.stringify({
    model: request.model,
    messages: request.messages,
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.responseFormat !== undefined ? { response_format: request.responseFormat } : {}),
  })
  let candidatePosition = 0
  let retryCount = 0
  const policy = config.retry
  const waitRetry = async (headers: FetchHeadersLike | null): Promise<void> => {
    retryCount += 1
    await sleep(retryDelayMs(headers, retryCount, policy), request.signal)
  }
  for (;;) {
    if (signalIsAborted(request.signal)) throw abortedError()
    const url = orderedCandidates[candidatePosition]
    if (url === undefined) throw configError('No chat completions endpoint candidate is available')
    const outcome = await attemptOnce({
      url,
      apiKey,
      headers: { ...config.headers, 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body,
      timeoutMs,
      signal: request.signal,
      fetchImpl: config.fetchImpl,
      sanitize,
    })
    request.onUsage?.(outcome.kind === 'ok' ? outcome.usage : null, request.model)
    if (outcome.kind === 'aborted') throw abortedError()
    if (outcome.kind === 'timeout') {
      if (retryCount < policy.maxRetries) {
        await waitRetry(null)
        continue
      }
      throw timeoutError(timeoutMs)
    }
    if (outcome.kind === 'network_error' || outcome.kind === 'invalid_response') {
      if (retryCount < policy.maxRetries) {
        await waitRetry(null)
        continue
      }
      if (outcome.kind === 'network_error') {
        throw new LlmClientError({ code: 'AST_NETWORK', type: 'network_error', message: outcome.message, retryable: true })
      }
      throw new LlmClientError({
        code: 'AST_INVALID_RESPONSE',
        type: 'invalid_response',
        message: outcome.message,
        httpStatus: outcome.status,
        retryable: true,
      })
    }
    if (outcome.kind === 'http_error') {
      // Plain-text 404 means the base path is wrong; switch endpoint candidate.
      if (outcome.status === 404 && !outcome.error.bodyHadErrorObject && candidatePosition < orderedCandidates.length - 1) {
        candidatePosition += 1
        continue
      }
      if (isRetryableStatus(outcome.status) && retryCount < policy.maxRetries) {
        await waitRetry(outcome.headers)
        continue
      }
      throw new LlmClientError({
        code: 'AST_HTTP_ERROR',
        type: outcome.error.type,
        message: outcome.error.message,
        httpStatus: outcome.status,
        retryable: isRetryableStatus(outcome.status),
        param: outcome.error.param,
        upstreamCode: outcome.error.upstreamCode,
      })
    }
    cache.resolved = url
    return { content: outcome.content, httpStatus: outcome.status }
  }
}
// Per-client endpoint cache. WeakMap keeps it off the config object and out of logs.
interface EndpointCache {
  resolved: string | null
}
const endpointCaches = new WeakMap<NormalizedConfig, EndpointCache>()
function endpointCacheFor(config: NormalizedConfig): EndpointCache {
  let cache = endpointCaches.get(config)
  if (cache === undefined) endpointCaches.set(config, (cache = { resolved: null }))
  return cache
}
// -- Structured completion
const JSON_OBJECT_INSTRUCTION =
  'Respond with only a single valid JSON object that matches the requested schema. No markdown fences, no commentary.'
function textJsonInstruction(schema: Record<string, unknown>): string {
  return 'Return only a single JSON object matching this JSON Schema. No markdown fences, no commentary.\n' + JSON.stringify(schema)
}
function structuredError(
  code: 'AST_STRUCTURED_PARSE_FAILED' | 'AST_STRUCTURED_INVALID',
  message: string,
  httpStatus: number,
): LlmClientError {
  return new LlmClientError({
    code,
    type: code === 'AST_STRUCTURED_PARSE_FAILED' ? 'parse_error' : 'validation_error',
    message,
    httpStatus,
    retryable: false,
  })
}
function feedbackMessages(base: ChatMessage[], previousContent: string, reason: string): ChatMessage[] {
  return [
    ...base,
    { role: 'assistant', content: previousContent },
    {
      role: 'user',
      content:
        `Your previous output was invalid (${reason}). ` +
        'Reply with only the corrected single JSON object matching the schema. No markdown fences, no prose.',
    },
  ]
}
export async function completeText(config: ChatClientConfig, input: {
  messages: ChatMessage[]
  maxTokens: number
  signal?: AbortSignal | undefined
  onUsage?: CompleteStructuredRequest<unknown>['onUsage']
}): Promise<string> {
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens <= 0) throw configError('Invalid output limit')
  const normalized = normalizeClientConfig({ ...config, retry: { maxRetries: 0 } })
  const result = await requestChat(normalized, {
    model: normalized.defaultModel, messages: input.messages, maxTokens: input.maxTokens,
    onUsage: input.onUsage, signal: input.signal, responseFormat: undefined, timeoutMs: undefined,
  })
  return redactSensitive(result.content, [normalized.env[normalized.apiKeyEnv] ?? ''])
}

export function createChatClient(config: ChatClientConfig): ChatClient {
  const normalized = normalizeClientConfig(config)
  async function completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T> {
    if (!isRecord(request) || !Array.isArray(request.messages) || request.messages.length === 0) {
      throw configError('messages must be a non-empty array')
    }
    if (!isRecord(request.schema)) throw configError('schema must be a JSON Schema object')
    if (typeof request.schemaName !== 'string' || request.schemaName.trim() === '') {
      throw configError('schemaName must be a non-empty string')
    }
    const normalizedMessages: ChatMessage[] = request.messages.map((message) => {
      if (
        !isRecord(message) ||
        (message['role'] !== 'system' && message['role'] !== 'user' && message['role'] !== 'assistant') ||
        typeof message['content'] !== 'string'
      ) {
        throw configError('each message must have a valid role and string content')
      }
      return { role: message['role'], content: message['content'] }
    })
    const model = resolveModel(normalized, request as CompleteStructuredRequest<unknown>)
    const maxParseRetries = request.maxParseRetries ?? 1
    if (!Number.isInteger(maxParseRetries) || maxParseRetries < 0) {
      throw configError('maxParseRetries must be a non-negative integer')
    }
    let lastError: LlmClientError | null = null
    for (const mode of STRUCTURED_MODES) {
      const modeBaseMessages: ChatMessage[] =
        mode === 'json_object'
          ? [...normalizedMessages, { role: 'system', content: JSON_OBJECT_INSTRUCTION }]
          : mode === 'text_json'
            ? [...normalizedMessages, { role: 'user', content: textJsonInstruction(request.schema) }]
            : [...normalizedMessages]
      let modeMessages = modeBaseMessages
      for (let parseAttempt = 0; parseAttempt <= maxParseRetries; parseAttempt += 1) {
        let response: { content: string; httpStatus: number }
        try {
          response = await requestChat(normalized, {
            model,
            onUsage: request.onUsage,
            messages: modeMessages,
            responseFormat: buildResponseFormat(mode, request.schema, request.schemaName),
            signal: request.signal,
            timeoutMs: request.timeoutMs,
          })
        } catch (error) {
          const clientError =
            error instanceof LlmClientError
              ? error
              : new LlmClientError({
                  code: 'AST_NETWORK',
                  type: 'network_error',
                  message: error instanceof Error ? error.message : 'Unknown transport error',
                  retryable: true,
                })
          // Only a relay 400/422 can be a format rejection -> downgrade mode.
          // Auth, quota exhausted, timeout, 5xx and aborts stop the chain.
          if ((clientError.httpStatus === 400 || clientError.httpStatus === 422) && mode !== 'text_json') {
            lastError = clientError
            break
          }
          throw clientError
        }
        const parsed = extractStrictJson(response.content)
        let failure: LlmClientError
        let failureForFeedback: string
        if (!parsed.ok) {
          failureForFeedback = parsed.error
          failure = structuredError(
            'AST_STRUCTURED_PARSE_FAILED',
            `Model output could not be parsed as one JSON object: ${parsed.error}`,
            response.httpStatus,
          )
        } else {
          const validation = runValidator(parsed.value, request.validate, request.schema)
          if (validation.ok) return validation.value
          failureForFeedback = validation.errors.slice(0, 5).join('; ')
          failure = structuredError(
            'AST_STRUCTURED_INVALID',
            `Model output failed schema validation: ${failureForFeedback}`,
            response.httpStatus,
          )
        }
        lastError = failure
        if (parseAttempt < maxParseRetries) {
          modeMessages = feedbackMessages(modeBaseMessages, response.content, failureForFeedback)
        }
      }
    }
    if (lastError !== null) throw lastError
    throw new LlmClientError({
      code: 'AST_STRUCTURED_FAILED',
      type: 'structured_error',
      message: 'All structured output modes failed',
      retryable: false,
    })
  }
  return { completeStructured }
}
