import { describe, expect, it } from 'vitest'
import { RoutingDecisionSchema, type RoutingDecision } from '@ast/contracts'
import {
  LlmClientError,
  createChatClient,
  extractStrictJson,
  type ChatClientConfig,
  type FetchLike,
  type FetchRequestInitLike,
  type FetchResponseLike,
  type StructuredValidator,
} from '../../packages/conductor/src/llm/client.js'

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

function completionResponse(content: string, model = 'client-model'): FetchResponseLike {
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
    defaultModel: 'client-model',
    env: TEST_ENV,
    fetch: fetchImpl,
    retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    ...overrides,
  })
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
      model: 'client-model',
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
    const candidate: RoutingDecision = { ...baseDecision, policy_hash: POLICY_HASH }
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
      defaultModel: 'client-model',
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
        defaultModel: 'client-model',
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
