import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  RoutingDecisionSchema,
  parseRuntimeManifest,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  LlmClientError,
  createChatClient,
  extractStrictJson,
  type ChatClient,
  type ChatClientConfig,
  type ChatMessage,
  type CompleteStructuredRequest,
  type FetchLike,
  type FetchRequestInitLike,
  type FetchResponseLike,
  type StructuredValidator,
} from '../../packages/conductor/src/llm/client.js'
import { buildRouterPrompt } from '../../packages/conductor/src/router/prompt.js'
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  buildConservativeDecision,
  routeTask,
  validateRoutingCandidate,
} from '../../packages/conductor/src/router/router.js'
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
const POLICY_HASH = 'a'.repeat(64)
const TEST_ENV = { TEST_RELAY_KEY: 'sk-test-secret-value' }
const baseDecision = {
  schemaVersion: 1,
  intent: 'technical architecture review',
  primary: 'cto',
  supporting: ['pe'],
  team_size: 2,
  escalation_reason: null,
  confidence: 0.9,
  assumption: null,
} satisfies Omit<RoutingDecision, 'policy_hash'>
// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------
interface RecordedRequest {
  url: string
  body: Record<string, unknown>
  headers: Record<string, string>
  signal: AbortSignal
}
function makeFetch(handler: (request: RecordedRequest, index: number) => FetchResponseLike | Promise<FetchResponseLike>): {
  fetchImpl: FetchLike
  requests: RecordedRequest[]
} {
  const requests: RecordedRequest[] = []
  const fetchImpl: FetchLike = async (url, init) => {
    const parsed = JSON.parse(init.body) as Record<string, unknown>
    const request: RecordedRequest = { url, body: parsed, headers: init.headers, signal: init.signal }
    requests.push(request)
    return handler(request, requests.length - 1)
  }
  return { fetchImpl, requests }
}
function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(payload),
  }
}
function completionResponse(content: string, model = 'router-model'): FetchResponseLike {
  return jsonResponse(200, {
    id: 'cmpl-test',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  })
}
function openAiError(
  status: number,
  error: { message: string; type?: string; code?: string | null; param?: string | null },
  headers: Record<string, string> = {},
): FetchResponseLike {
  return jsonResponse(
    status,
    {
      error: {
        message: error.message,
        type: error.type ?? 'invalid_request_error',
        code: error.code ?? null,
        param: error.param ?? null,
      },
    },
    headers,
  )
}
function plain404(): FetchResponseLike {
  return {
    ok: false,
    status: 404,
    headers: { get: () => null },
    text: async () => '404 page not found',
  }
}
function clientWith(
  fetchImpl: FetchLike,
  overrides: Partial<ChatClientConfig> = {},
): ReturnType<typeof createChatClient> {
  return createChatClient({
    baseURL: 'https://relay.example/api',
    apiKeyEnv: 'TEST_RELAY_KEY',
    defaultModel: 'router-model',
    env: TEST_ENV,
    fetch: fetchImpl,
    retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    ...overrides,
  })
}
function mockClientSequence(outputs: Array<unknown>): {
  client: ChatClient
  requests: CompleteStructuredRequest<unknown>[]
} {
  const requests: CompleteStructuredRequest<unknown>[] = []
  let index = 0
  const client: ChatClient = {
    async completeStructured<T>(request: CompleteStructuredRequest<T>): Promise<T> {
      requests.push(request as unknown as CompleteStructuredRequest<unknown>)
      const output = outputs[Math.min(index, outputs.length - 1)]
      index += 1
      if (output instanceof Error) throw output
      return output as T
    },
  }
  return { client, requests }
}
const answerSchema: Record<string, unknown> = {
  type: 'object',
  properties: { answer: { type: 'string', minLength: 1 } },
  required: ['answer'],
  additionalProperties: false,
}
const answerZodLike: StructuredValidator<{ answer: string }> = {
  safeParse(input: unknown) {
    if (typeof input === 'object' && input !== null && typeof (input as Record<string, unknown>)['answer'] === 'string') {
      return { success: true, data: { answer: String((input as Record<string, unknown>)['answer']) } }
    }
    return { success: false, error: { issues: [{ path: ['answer'], message: 'expected non-empty string' }] } }
  },
}
// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------
describe('router prompt', () => {
  it('includes every roster role trigger/boundary/do_not_use_when, hierarchy limits, kits and output contract', () => {
    const prompt = buildRouterPrompt({ goal: 'Review the billing API design', manifest })
    expect(manifest.roles).toHaveLength(14)
    expect(prompt.user).toContain('14 roles in roster')
    for (const role of manifest.roles) {
      expect(prompt.user).toContain(role.id)
      expect(prompt.user).toContain(role.trigger)
      expect(prompt.user).toContain(role.boundary)
      expect(prompt.user).toContain(role.do_not_use_when)
    }
    expect(prompt.user).toContain(`max_depth: ${manifest.hierarchy.max_depth}`)
    expect(prompt.user).toContain(`recommended_max_threads (max team_size): ${manifest.hierarchy.recommended_max_threads}`)
    expect(prompt.user).toContain('max_concurrent_children')
    expect(prompt.user).toContain('execution_policy: wave')
    expect(prompt.user).toContain('Kits (optional reference only')
    for (const kit of manifest.kits) expect(prompt.user).toContain(kit.id)
    // Output fields match RoutingDecisionSchema.
    for (const field of [
      'schemaVersion',
      'intent',
      'primary',
      'supporting',
      'team_size',
      'escalation_reason',
      'confidence',
      'assumption',
      'policy_hash',
    ]) {
      expect(`${prompt.system}\n${prompt.user}`).toContain(field)
    }
    expect(prompt.system).toContain('no fixed keyword lookup table')
    expect(prompt.system).toContain('how many roles are needed')
    expect(prompt.user).toContain('Return one JSON object')
  })
  it('includes manifest intent guidance only as optional reference and allows disabling it', () => {
    const withReference = buildRouterPrompt({ goal: 'Goal', manifest })
    expect(withReference.user).toContain(manifest.intent.policy)
    expect(withReference.user).toContain('optional reference only')
    for (const when of manifest.intent.escalation.when) expect(withReference.user).toContain(when)
    expect(withReference.user).not.toContain('keywords')
    expect(withReference.user).not.toContain('intent-routing')
    const withoutReference = buildRouterPrompt({ goal: 'Goal', manifest, includeIntentReference: false })
    expect(withoutReference.user).not.toContain(manifest.intent.policy)
  })
})
// ---------------------------------------------------------------------------
// Router — valid output + validation/retry + low-confidence fallback
// ---------------------------------------------------------------------------
describe('routeTask', () => {
  it('accepts a valid model decision and fills policy_hash from the runtime', async () => {
    const { client, requests } = mockClientSequence([
      { ...baseDecision, policy_hash: 'b'.repeat(64) },
    ])
    const decision = await routeTask({
      goal: 'Review the billing API design',
      manifest,
      client,
      model: 'routing-model-override',
      policyHash: POLICY_HASH,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.model).toBe('routing-model-override')
    expect(requests[0]?.schemaName).toBe('routing_decision')
    expect(requests[0]?.schema).toMatchObject({ type: 'object', additionalProperties: false })
    expect(decision).toMatchObject({
      schemaVersion: 1,
      primary: 'cto',
      supporting: ['pe'],
      team_size: 2,
      confidence: 0.9,
      policy_hash: POLICY_HASH,
    })
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
  it('strips a model-fabricated policy_hash when the runtime did not pass one', async () => {
    const { client } = mockClientSequence([{ ...baseDecision, policy_hash: 'b'.repeat(64) }])
    const decision = await routeTask({ goal: 'Review the billing API design', manifest, client })
    expect('policy_hash' in decision).toBe(false)
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
  it('rejects illegal role/team candidates and retries once with feedback', async () => {
    const cases: Array<{ name: string; candidate: Record<string, unknown>; errorPattern: RegExp }> = [
      {
        name: 'unknown primary role',
        candidate: { ...baseDecision, primary: 'does-not-exist', supporting: [], team_size: 1 },
        errorPattern: /not in the manifest roster/,
      },
      {
        name: 'supporting contains primary',
        candidate: { ...baseDecision, primary: 'cto', supporting: ['cto'], team_size: 2 },
        errorPattern: /must not include the primary role/,
      },
      {
        name: 'team_size does not match member count',
        candidate: { ...baseDecision, primary: 'cto', supporting: ['pe'], team_size: 3 },
        errorPattern: /team_size .* must equal 1 \+ supporting.length/,
      },
      {
        name: 'team_size exceeds recommended_max_threads',
        candidate: {
          ...baseDecision,
          primary: 'cto',
          supporting: ['pe', 'cfo', 'cpo', 'cdo'],
          team_size: 5,
        },
        errorPattern: /exceeds the manifest team limit/,
      },
      {
        name: 'CEO route without escalation_reason',
        candidate: { ...baseDecision, primary: 'ceo', supporting: ['cto'], team_size: 2, escalation_reason: null },
        errorPattern: /CEO-routed decision requires a non-empty escalation_reason/,
      },
    ]
    for (const testCase of cases) {
      const check = validateRoutingCandidate(testCase.candidate, manifest)
      expect(check.ok, testCase.name).toBe(false)
      if (!check.ok) expect(check.errors.join(' '), testCase.name).toMatch(testCase.errorPattern)
      const { client, requests } = mockClientSequence([testCase.candidate, baseDecision])
      const decision = await routeTask({ goal: 'Review the billing API design', manifest, client })
      expect(requests, testCase.name).toHaveLength(2)
      const secondMessages = requests[1]?.messages ?? []
      expect(secondMessages.length, testCase.name).toBeGreaterThan(requests[0]?.messages.length ?? 0)
      expect(secondMessages.at(-2)?.role, testCase.name).toBe('assistant')
      expect(secondMessages.at(-1)?.content, testCase.name).toContain('rejected by the runtime validator')
      expect(decision.primary, testCase.name).toBe('cto')
      expect(decision.supporting, testCase.name).toEqual(['pe'])
      expect(decision.team_size, testCase.name).toBe(2)
      expect(() => validateRoutingDecision(decision, manifest), testCase.name).not.toThrow()
    }
  })
  it('falls back to a conservative single role when the retry is still invalid', async () => {
    const firstInvalid = { ...baseDecision, primary: 'cto', supporting: ['cto'], team_size: 2 }
    const secondInvalid = { ...baseDecision, primary: 'cto', supporting: ['pe'], team_size: 3 }
    const { client, requests } = mockClientSequence([firstInvalid, secondInvalid])
    const decision = await routeTask({
      goal: 'Review the billing API design',
      manifest,
      client,
      policyHash: POLICY_HASH,
    })
    expect(requests).toHaveLength(2)
    expect(decision.primary).toBe('cto')
    expect(decision.supporting).toEqual([])
    expect(decision.team_size).toBe(1)
    expect(decision.escalation_reason).toBeNull()
    expect(decision.assumption).toBeTruthy()
    expect(decision.assumption).toContain('校验')
    expect(decision.policy_hash).toBe(POLICY_HASH)
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
  it('falls back to a single role with assumption on low confidence (default threshold 0.6)', async () => {
    const lowConfidence = {
      ...baseDecision,
      primary: 'cto',
      supporting: ['cfo'],
      team_size: 2,
      confidence: 0.55,
      assumption: null,
    }
    const { client, requests } = mockClientSequence([lowConfidence])
    const decision = await routeTask({
      goal: 'Decide whether to fund the billing rewrite',
      manifest,
      client,
      policyHash: POLICY_HASH,
    })
    expect(DEFAULT_CONFIDENCE_THRESHOLD).toBe(0.6)
    expect(requests).toHaveLength(1)
    expect(decision.primary).toBe('cto')
    expect(decision.supporting).toEqual([])
    expect(decision.team_size).toBe(1)
    expect(decision.escalation_reason).toBeNull()
    expect(decision.confidence).toBe(0.55)
    expect(decision.assumption).toBeTruthy()
    expect(decision.assumption).toContain('0.55')
    expect(decision.assumption).toContain('cto')
    expect(decision.policy_hash).toBe(POLICY_HASH)
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
  it('keeps a multi-role decision at or above the confidence threshold', async () => {
    const { client } = mockClientSequence([{ ...baseDecision, confidence: 0.65 }])
    const decision = await routeTask({ goal: 'Review the billing API design', manifest, client })
    expect(decision.team_size).toBe(2)
    expect(decision.supporting).toEqual(['pe'])
    expect(decision.assumption).toBeNull()
  })
  it('does not keep CEO in a low-confidence conservative fallback', async () => {
    const ceoCandidate = {
      ...baseDecision,
      primary: 'ceo',
      supporting: ['cto'],
      team_size: 2,
      escalation_reason: '跨领域取舍',
      confidence: 0.2,
      assumption: null,
    }
    const { client } = mockClientSequence([ceoCandidate])
    const decision = await routeTask({ goal: 'Something ambiguous across domains', manifest, client })
    expect(decision.primary).toBe('cto')
    expect(decision.supporting).toEqual([])
    expect(decision.team_size).toBe(1)
    expect(decision.escalation_reason).toBeNull()
    expect(decision.assumption).toBeTruthy()
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
  it('degrades structured client failures to a conservative fallback but rethrows transport/auth errors', async () => {
    const structuredFailure = new LlmClientError({
      code: 'AST_STRUCTURED_FAILED',
      type: 'structured_error',
      message: 'All structured output modes failed',
      retryable: false,
    })
    const fallbackMock = mockClientSequence([structuredFailure])
    const fallback = await routeTask({ goal: 'Handle an unclear request', manifest, client: fallbackMock.client })
    expect(fallbackMock.requests).toHaveLength(1)
    expect(fallback.supporting).toEqual([])
    expect(fallback.team_size).toBe(1)
    expect(fallback.escalation_reason).toBeNull()
    expect(manifest.roles.some((role) => role.id === fallback.primary)).toBe(true)
    expect(fallback.primary).not.toBe('ceo')
    expect(fallback.assumption).toBeTruthy()
    expect(() => validateRoutingDecision(fallback, manifest)).not.toThrow()
    const networkFailure = new LlmClientError({
      code: 'AST_NETWORK',
      type: 'network_error',
      message: 'Network error while contacting model relay',
      retryable: true,
    })
    const networkMock = mockClientSequence([networkFailure])
    await expect(
      routeTask({ goal: 'Handle an unclear request', manifest, client: networkMock.client }),
    ).rejects.toMatchObject({ code: 'AST_NETWORK' })
  })
  it('propagates an already-aborted signal without calling the model', async () => {
    const controller = new AbortController()
    controller.abort()
    const { client, requests } = mockClientSequence([baseDecision])
    await expect(
      routeTask({
        goal: 'Review the billing API design',
        manifest,
        client,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'AST_ABORTED', retryable: false })
    expect(requests).toHaveLength(0)
  })
  it('buildConservativeDecision produces a contract-valid single-role decision', () => {
    const decision = buildConservativeDecision({
      goal: 'Ambiguous task',
      manifest,
      candidate: { primary: 'ceo', supporting: ['cfo'], confidence: 0.3, intent: 'finance' },
      reason: 'low confidence',
      policyHash: POLICY_HASH,
    })
    expect(decision.primary).toBe('cfo')
    expect(decision.supporting).toEqual([])
    expect(decision.team_size).toBe(1)
    expect(decision.escalation_reason).toBeNull()
    expect(decision.assumption).toContain('low confidence')
    expect(decision.policy_hash).toBe(POLICY_HASH)
    expect(() => validateRoutingDecision(decision, manifest)).not.toThrow()
  })
})
// ---------------------------------------------------------------------------
// LLM client — structured output downgrade, validation, retry, abort
// ---------------------------------------------------------------------------
describe('ChatClient structured output', () => {
  it('downgrades json_schema -> json_object -> text_json only on 400/422 format rejection', async () => {
    const { fetchImpl, requests } = makeFetch((request) => {
      const responseFormat = request.body['response_format'] as { type?: string } | undefined
      if (responseFormat?.type === 'json_schema') {
        return openAiError(400, {
          message: 'response_format json_schema is not supported',
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'unsupported_response_format',
        })
      }
      if (responseFormat?.type === 'json_object') {
        return openAiError(422, {
          message: 'json_object response_format is unsupported',
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'unsupported_response_format',
        })
      }
      return completionResponse('{"answer":"ok"}')
    })
    const client = clientWith(fetchImpl)
    const result = await client.completeStructured<{ answer: string }>({
      model: 'router-model',
      messages: [{ role: 'user', content: 'Return the answer.' }],
      schema: answerSchema,
      schemaName: 'answer',
    })
    expect(result).toEqual({ answer: 'ok' })
    expect(requests).toHaveLength(3)
    expect(requests[0]?.url).toBe('https://relay.example/api/v1/chat/completions')
    expect(requests[0]?.body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: { name: 'answer', strict: true, schema: answerSchema },
    })
    expect(requests[1]?.body['response_format']).toEqual({ type: 'json_object' })
    const jsonObjectMessages = requests[1]?.body['messages'] as Array<{ role: string; content: string }>
    expect(jsonObjectMessages.at(-1)?.content).toContain('single valid JSON object')
    expect(requests[2]?.body['response_format']).toBeUndefined()
    const textMessages = requests[2]?.body['messages'] as Array<{ role: string; content: string }>
    expect(textMessages.at(-1)?.content).toContain('Return only a single JSON object')
    expect(textMessages.at(-1)?.content).toContain('"answer"')
    expect(requests[0]?.headers['authorization']).toBe('Bearer sk-test-secret-value')
  })
  it('stops the downgrade chain without retrying on auth errors', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      openAiError(401, { message: 'invalid api key', type: 'authentication_error', code: 'invalid_api_key' }),
    )
    const client = clientWith(fetchImpl, { retry: { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 } })
    await expect(
      client.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      }),
    ).rejects.toMatchObject({
      code: 'AST_HTTP_ERROR',
      type: 'authentication_error',
      httpStatus: 401,
      retryable: false,
      upstreamCode: 'invalid_api_key',
    })
    expect(requests).toHaveLength(1)
  })
  it('parses strict JSON, retries invalid output with feedback, and supports zod-like validators', async () => {
    const { fetchImpl, requests } = makeFetch((_request, index) =>
      index === 0 ? completionResponse('not json at all') : completionResponse('```json\n{"answer":"fixed"}\n```'),
    )
    const client = clientWith(fetchImpl)
    const result = await client.completeStructured<{ answer: string }>({
      messages: [{ role: 'user', content: 'Return the answer.' }],
      schema: answerSchema,
      schemaName: 'answer',
      validate: answerZodLike,
    })
    expect(result).toEqual({ answer: 'fixed' })
    expect(requests).toHaveLength(2)
    const retryMessages = requests[1]?.body['messages'] as Array<{ role: string; content: string }>
    expect(retryMessages.at(-2)).toEqual({ role: 'assistant', content: 'not json at all' })
    expect(retryMessages.at(-1)?.content).toContain('previous output was invalid')
  })
  it('accepts a real zod schema from @ast/contracts as validate', async () => {
    const candidate: RoutingDecision = {
      ...baseDecision,
      policy_hash: POLICY_HASH,
    }
    const { fetchImpl } = makeFetch(() => completionResponse(JSON.stringify(candidate)))
    const client = clientWith(fetchImpl)
    const result = await client.completeStructured<RoutingDecision>({
      messages: [{ role: 'user', content: 'route this' }],
      schema: answerSchema,
      schemaName: 'routing_decision',
      validate: RoutingDecisionSchema,
    })
    expect(result.primary).toBe('cto')
  })
  it('rejects schema-invalid output after the mode chain exhausts', async () => {
    const { fetchImpl, requests } = makeFetch(() => completionResponse('{"wrong":1}'))
    const client = clientWith(fetchImpl)
    await expect(
      client.completeStructured({
        messages: [{ role: 'user', content: 'Return the answer.' }],
        schema: answerSchema,
        schemaName: 'answer',
        maxParseRetries: 0,
      }),
    ).rejects.toMatchObject({ code: 'AST_STRUCTURED_INVALID', retryable: false })
    // One request per mode: json_schema, json_object, text_json.
    expect(requests).toHaveLength(3)
  })
  it('uses the built-in JSON Schema validator when no validator is provided', async () => {
    const { fetchImpl, requests } = makeFetch((_request, index) =>
      index === 0 ? completionResponse('{"answer":""}') : completionResponse('{"answer":"valid"}'),
    )
    const client = clientWith(fetchImpl)
    const result = await client.completeStructured<{ answer: string }>({
      messages: [{ role: 'user', content: 'Return the answer.' }],
      schema: answerSchema,
      schemaName: 'answer',
    })
    expect(result).toEqual({ answer: 'valid' })
    expect(requests).toHaveLength(2)
    const retryMessages = requests[1]?.body['messages'] as Array<{ role: string; content: string }>
    expect(retryMessages.at(-1)?.content).toContain('$.answer')
  })
})
// ---------------------------------------------------------------------------
// LLM client — config, key handling, retry, timeout, abort, endpoint probing
// ---------------------------------------------------------------------------
describe('ChatClient transport', () => {
  it('reads the api key only from env and redacts key and baseURL from errors', async () => {
    const fetchImpl: FetchLike = async () =>
      openAiError(401, {
        message: 'rejected key sk-test-secret-value at https://relay.example/api/v1/chat/completions',
        type: 'authentication_error',
      })
    const client = clientWith(fetchImpl)
    let caught: unknown
    try {
      await client.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LlmClientError)
    const error = caught as LlmClientError
    expect(error.httpStatus).toBe(401)
    expect(error.retryable).toBe(false)
    expect(error.message).not.toContain('sk-test-secret-value')
    expect(error.message).not.toContain('relay.example')
    expect(JSON.stringify(error.toJSON())).not.toContain('sk-test-secret-value')
    expect(JSON.stringify(error.toJSON())).not.toContain('relay.example')
  })
  it('fails before any request when the api key env var is missing', async () => {
    let called = 0
    const fetchImpl: FetchLike = async () => {
      called += 1
      return completionResponse('{"answer":"ok"}')
    }
    const client = createChatClient({
      baseURL: 'https://relay.example/api',
      apiKeyEnv: 'MISSING_RELAY_KEY',
      defaultModel: 'router-model',
      env: {},
      fetch: fetchImpl,
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    })
    await expect(
      client.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'AST_MISSING_CREDENTIAL', retryable: false })
    expect(called).toBe(0)
  })
  it('retries 429 using Retry-After, retries 5xx until exhausted, and does not retry 400', async () => {
    let count = 0
    const rateLimited = makeFetch(() => {
      count += 1
      return count === 1
        ? openAiError(429, { message: 'rate limited', type: 'rate_limit_error' }, { 'retry-after': '0' })
        : completionResponse('{"answer":"ok"}')
    })
    const retryClient = clientWith(rateLimited.fetchImpl, {
      retry: { maxRetries: 3, baseDelayMs: 10000, maxDelayMs: 10000 },
    })
    const started = Date.now()
    const result = await retryClient.completeStructured<{ answer: string }>({
      messages: [{ role: 'user', content: 'hi' }],
      schema: answerSchema,
      schemaName: 'answer',
    })
    expect(result).toEqual({ answer: 'ok' })
    expect(rateLimited.requests).toHaveLength(2)
    expect(Date.now() - started).toBeLessThan(2000)
    const serverErrors = makeFetch(() =>
      openAiError(503, { message: 'service unavailable', type: 'server_error' }),
    )
    const failingClient = clientWith(serverErrors.fetchImpl, {
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
    })
    await expect(
      failingClient.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'AST_HTTP_ERROR', httpStatus: 503, retryable: true, type: 'server_error' })
    expect(serverErrors.requests).toHaveLength(3)
    const badRequests = makeFetch(() =>
      openAiError(400, { message: 'bad request', type: 'invalid_request_error' }),
    )
    const badClient = clientWith(badRequests.fetchImpl, {
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
    })
    await expect(
      badClient.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'AST_HTTP_ERROR', httpStatus: 400, retryable: false })
    // 400 at text_json is terminal; json_schema/json_object 400s downgrade (one request each).
    expect(badRequests.requests).toHaveLength(3)
  })
  it('handles timeout and AbortSignal cancellation without retrying aborts', async () => {
    const hangingFetch: FetchLike = (_url: string, init: FetchRequestInitLike) =>
      new Promise<FetchResponseLike>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    const timeoutClient = clientWith(hangingFetch, {
      timeoutMs: 10,
      retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
    })
    await expect(
      timeoutClient.completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'AST_TIMEOUT', retryable: true, httpStatus: null })
    let fetchCalls = 0
    const abortableFetch: FetchLike = (_url: string, init: FetchRequestInitLike) => {
      fetchCalls += 1
      return new Promise<FetchResponseLike>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }
    const abortClient = clientWith(abortableFetch, {
      timeoutMs: 5000,
      retry: { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 },
    })
    const controller = new AbortController()
    const pending = abortClient.completeStructured({
      messages: [{ role: 'user', content: 'hi' }],
      schema: answerSchema,
      schemaName: 'answer',
      signal: controller.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'AST_ABORTED', retryable: false })
    expect(fetchCalls).toBe(1)
    const preAborted = new AbortController()
    preAborted.abort()
    const beforeStart = makeFetch(() => completionResponse('{"answer":"ok"}'))
    await expect(
      clientWith(beforeStart.fetchImpl).completeStructured({
        messages: [{ role: 'user', content: 'hi' }],
        schema: answerSchema,
        schemaName: 'answer',
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ code: 'AST_ABORTED', retryable: false })
    expect(beforeStart.requests).toHaveLength(0)
  })
  it('probes /v1 then root candidates on plain 404 and caches the resolved endpoint', async () => {
    const { fetchImpl, requests } = makeFetch((request) =>
      request.url.endsWith('/v1/chat/completions') ? plain404() : completionResponse('{"answer":"ok"}'),
    )
    const client = clientWith(fetchImpl, { baseURL: 'https://relay.example/api' })
    const params = {
      messages: [{ role: 'user' as const, content: 'hi' }],
      schema: answerSchema,
      schemaName: 'answer',
    }
    await client.completeStructured(params)
    await client.completeStructured(params)
    expect(requests.map((request) => request.url)).toEqual([
      'https://relay.example/api/v1/chat/completions',
      'https://relay.example/api/chat/completions',
      'https://relay.example/api/chat/completions',
    ])
    // baseURL already ending in /v1 never produces /v1/v1.
    const v1 = makeFetch(() => completionResponse('{"answer":"ok"}'))
    const v1Client = clientWith(v1.fetchImpl, { baseURL: 'https://relay.example/api/v1/' })
    await v1Client.completeStructured(params)
    expect(v1.requests[0]?.url).toBe('https://relay.example/api/v1/chat/completions')
  })
  it('resolves model ids explicit > roleModels[role] > defaultModel', async () => {
    const { fetchImpl, requests } = makeFetch(() => completionResponse('{"answer":"ok"}'))
    const client = clientWith(fetchImpl, {
      defaultModel: 'default-model',
      roleModels: { cto: 'cto-model' },
    })
    const params = {
      messages: [{ role: 'user' as const, content: 'hi' }],
      schema: answerSchema,
      schemaName: 'answer',
    }
    await client.completeStructured(params)
    await client.completeStructured({ ...params, role: 'cto' })
    await client.completeStructured({ ...params, role: 'cto', model: 'explicit-model' })
    expect(requests.map((request) => request.body['model'])).toEqual([
      'default-model',
      'cto-model',
      'explicit-model',
    ])
  })
  it('rejects a full /chat/completions baseURL as invalid config', () => {
    expect(() =>
      createChatClient({
        baseURL: 'https://relay.example/api/v1/chat/completions',
        apiKeyEnv: 'TEST_RELAY_KEY',
        defaultModel: 'router-model',
        env: TEST_ENV,
        fetch: async () => completionResponse('{}'),
      }),
    ).toThrowError(/baseURL must be the API root/)
  })
  it('extractStrictJson accepts only one bare or fully fenced JSON value', () => {
    expect(extractStrictJson('{"answer":"ok"}')).toEqual({ ok: true, value: { answer: 'ok' } })
    expect(extractStrictJson('```json\n{"answer":"ok"}\n```')).toEqual({ ok: true, value: { answer: 'ok' } })
    expect(extractStrictJson('Here is JSON: {"answer":"ok"}').ok).toBe(false)
    expect(extractStrictJson('{"a":1}{"b":2}').ok).toBe(false)
    expect(extractStrictJson('').ok).toBe(false)
  })
})
// ---------------------------------------------------------------------------
// No hardcoded vertical/keyword routing tables
// ---------------------------------------------------------------------------
describe('routing is model-driven, not keyword-driven', () => {
  it('router and prompt sources contain no vertical keyword table or keyword matching', () => {
    const routerSource = readFileSync(resolve(packageRoot, 'packages', 'conductor', 'src', 'router', 'router.ts'), 'utf8')
    const promptSource = readFileSync(resolve(packageRoot, 'packages', 'conductor', 'src', 'router', 'prompt.ts'), 'utf8')
    // Distinctive vertical/scenario keywords (never generic words such as "方案").
    const bannedTokens = ['量化', '回测', '选股', '小红书', '抖音', '公众号', 'SEO', '技术选型', '故障复盘', '信息架构', '平台成本', '单位经济', '赢单', '获客']
    for (const token of bannedTokens) {
      expect(routerSource, `router.ts must not hardcode "${token}"`).not.toContain(token)
      expect(promptSource, `prompt.ts must not hardcode "${token}"`).not.toContain(token)
    }
    expect(routerSource).not.toMatch(/\.keywords\b/)
    expect(routerSource).not.toMatch(/intent\.routes\b/)
    expect(promptSource).not.toMatch(/\.keywords\b/)
    expect(promptSource).not.toMatch(/intent\.routes\b/)
    expect(buildRouterPrompt({ goal: 'anything at all', manifest }).user).toContain('Task goal')
    expect(validateRoutingCandidate({ ...baseDecision }, manifest).ok).toBe(true)
    expect(validateRoutingCandidate({ ...baseDecision, primary: 'unknown-role' }, manifest).ok).toBe(false)
  })
})
