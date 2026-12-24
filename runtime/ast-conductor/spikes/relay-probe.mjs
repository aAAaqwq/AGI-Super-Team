#!/usr/bin/env node
/**
 * T0.2 OpenAI-compatible relay spike probe.
 *
 * Default mode starts a local mock server on 127.0.0.1 and never touches the
 * external network. `--live` only inspects env-var presence; it intentionally
 * does NOT send a request (live key spend / model choice needs user approval).
 *
 * Zero dependencies (Node >= 24 ESM). Reusable helpers are exported so the
 * conductor router can adopt the same conventions.
 */

import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Config conventions: baseURL normalization, endpoint candidates, key loading
// ---------------------------------------------------------------------------

export function normalizeBaseURL(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('baseURL must be a non-empty string');
  }
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Probe strategy:
 * - `baseURL` already ends with `/v1` -> only `{base}/chat/completions`.
 * - otherwise try `{base}/v1/chat/completions` first, then `{base}/chat/completions`.
 * A 404 without an OpenAI-shaped error body means the path is wrong, so the
 * client switches candidate; a 404 WITH an error body (e.g. model_not_found)
 * is a real API error and is not treated as a path probe.
 */
export function buildChatCandidates(rawBase) {
  const base = normalizeBaseURL(rawBase);
  if (/\/chat\/completions$/i.test(base)) {
    throw new Error('baseURL must be the API root, not a full /chat/completions endpoint');
  }
  if (/\/v1$/i.test(base)) return [`${base}/chat/completions`];
  return [`${base}/v1/chat/completions`, `${base}/chat/completions`];
}

/** Read a credential by environment-variable NAME. The value is never logged. */
export function readApiKey(apiKeyEnv, env = process.env) {
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv === '') {
    return { present: false, value: undefined };
  }
  const value = env[apiKeyEnv];
  return { present: typeof value === 'string' && value.length > 0, value };
}

export function redactedPresence(present) {
  return present ? 'present (redacted)' : 'absent';
}

// ---------------------------------------------------------------------------
// OpenAI error shape, retry policy, SSE parsing
// ---------------------------------------------------------------------------

export function parseOpenAIError(status, rawText) {
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }
  const nested = parsed && typeof parsed === 'object' ? parsed.error : null;
  if (nested && typeof nested === 'object') {
    return {
      httpStatus: status,
      message: typeof nested.message === 'string' ? nested.message : '',
      type: typeof nested.type === 'string' ? nested.type : 'api_error',
      param: nested.param ?? null,
      code: nested.code ?? null,
      bodyHadErrorObject: true,
    };
  }
  return {
    httpStatus: status,
    message: (rawText || '').trim().slice(0, 200) || `HTTP ${status}`,
    type: 'http_error',
    param: null,
    code: null,
    bodyHadErrorObject: false,
  };
}

export function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

export function buildResponseFormat(mode, { schema, schemaName = 'response' } = {}) {
  if (mode === 'json_schema') {
    return { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } };
  }
  if (mode === 'json_object') return { type: 'json_object' };
  if (mode === 'text_json') return undefined;
  throw new Error(`Unknown response format mode: ${mode}`);
}

export function createSSEParser(onData) {
  let buffer = '';
  let dataLines = [];
  const dispatch = () => {
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n');
      dataLines = [];
      onData(payload);
    } else {
      dataLines = [];
    }
  };
  const consumeLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  };
  return {
    push(chunk) {
      buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        consumeLine(line);
      }
    },
    flush() {
      if (buffer.length > 0) {
        consumeLine(buffer);
        buffer = '';
      }
      dispatch();
    },
  };
}

export async function parseSSEStream(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let done = false;
  let chunks = 0;
  let role;
  let finishReason = null;
  let usage = null;
  const parseErrors = [];
  const parser = createSSEParser((payload) => {
    if (payload.trim() === '[DONE]') {
      done = true;
      return;
    }
    let event;
    try {
      event = JSON.parse(payload);
    } catch (error) {
      parseErrors.push(`invalid SSE JSON: ${error.message}`);
      return;
    }
    chunks += 1;
    if (event.usage && typeof event.usage === 'object') usage = event.usage;
    const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
    if (choice) {
      finishReason = choice.finish_reason ?? finishReason;
      const delta = choice.delta ?? {};
      if (typeof delta.role === 'string') role = delta.role;
      if (typeof delta.content === 'string') text += delta.content;
    }
  });
  try {
    while (true) {
      const { value, done: readerDone } = await reader.read();
      if (readerDone) break;
      if (value) parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.flush();
  } finally {
    reader.releaseLock();
  }
  return { text, role, done, chunks, finishReason, usage, parseErrors };
}

// ---------------------------------------------------------------------------
// Strict JSON extraction + schema subset validation (for structured routing)
// ---------------------------------------------------------------------------

export function extractStrictJSON(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: 'empty model output' };
  }
  let candidate = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate);
  if (fenced) candidate = fenced[1].trim();
  if (!/^[[{]/.test(candidate)) {
    return { ok: false, error: 'output is not a bare JSON object/array' };
  }
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error.message}` };
  }
}

function jsonTypeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Small JSON Schema subset validator sufficient for routing/schema fixtures. */
export function validateAgainstSchema(value, schema, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.type) {
    const actual = jsonTypeOf(value);
    const matches =
      schema.type === actual ||
      (schema.type === 'number' && actual === 'integer');
    if (!matches) {
      errors.push(`${path}: expected ${schema.type}, got ${actual}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.some((item) => isDeepStrictEqual(item, value))) {
    errors.push(`${path}: value not in enum`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${path}[${index}]`));
      });
    }
  } else if (value && typeof value === 'object') {
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) errors.push(`${path}: missing required property "${key}"`);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      if (key in properties) {
        errors.push(...validateAgainstSchema(item, properties[key], `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property "${key}"`);
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Minimal relay client (fetch + retry + timeout + cancellation + streaming)
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mergeHeaders(...sources) {
  const merged = {};
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && value !== null) merged[key.toLowerCase()] = String(value);
    }
  }
  return merged;
}

function normalizeError(raw, retryable) {
  return {
    type: raw.type ?? 'api_error',
    code: raw.code ?? null,
    message: raw.message ?? '',
    param: raw.param ?? null,
    httpStatus: raw.httpStatus ?? null,
    retryable: Boolean(retryable),
  };
}

function retryDelayMs(headers, retryNumber, policy) {
  const retryAfter = headers?.get?.('retry-after');
  if (retryAfter !== null && retryAfter !== undefined && retryAfter !== '') {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      const cap = policy.maxRetryAfterMs ?? 30000;
      return Math.min(seconds * 1000, cap);
    }
  }
  const base = policy.baseDelayMs ?? 250;
  const max = policy.maxDelayMs ?? 4000;
  return Math.min(base * 2 ** Math.max(0, retryNumber - 1), max);
}

async function attemptOnce(ctx, url, request) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = request.timeoutMs ?? ctx.timeoutMs;
  const timer =
    typeof timeoutMs === 'number' && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const externalSignal = request.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers = mergeHeaders(
    { 'content-type': 'application/json' },
    ctx.apiKey ? { authorization: `Bearer ${ctx.apiKey}` } : {},
    ctx.headers,
    request.headers,
  );
  const body = { model: request.model, messages: request.messages };
  if (request.stream) body.stream = true;
  if (request.responseFormat) body.response_format = request.responseFormat;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
  if (request.extraBody && typeof request.extraBody === 'object') Object.assign(body, request.extraBody);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const rawText = await response.text();
      return {
        kind: 'http_error',
        status: response.status,
        headers: response.headers,
        rawText,
        error: parseOpenAIError(response.status, rawText),
      };
    }
    if (request.stream) {
      const stream = await parseSSEStream(response.body);
      return { kind: 'ok', status: response.status, headers: response.headers, endpoint: url, stream };
    }
    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (error) {
      return {
        kind: 'invalid_response',
        status: response.status,
        headers: response.headers,
        message: `2xx response is not JSON: ${error.message}`,
      };
    }
    return { kind: 'ok', status: response.status, headers: response.headers, endpoint: url, data };
  } catch (error) {
    if (timedOut) return { kind: 'timeout' };
    if (externalSignal?.aborted) return { kind: 'aborted' };
    return { kind: 'network_error', message: error?.message ?? String(error) };
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function requestChat(ctx, request) {
  const model = request.model ?? ctx.defaultModel;
  if (!model) {
    return {
      ok: false,
      status: null,
      error: normalizeError({ type: 'config_error', code: 'AST_INVALID_CONFIG', message: 'model is required (pass model or set defaultModel)' }, false),
      attempts: 0,
      retries: 0,
      candidateSwitches: 0,
      endpoint: null,
    };
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    return {
      ok: false,
      status: null,
      error: normalizeError({ type: 'config_error', code: 'AST_INVALID_CONFIG', message: 'messages must be a non-empty array' }, false),
      attempts: 0,
      retries: 0,
      candidateSwitches: 0,
      endpoint: null,
    };
  }
  if (!ctx.apiKey) {
    return {
      ok: false,
      status: null,
      error: normalizeError(
        { type: 'config_error', code: 'AST_MISSING_CREDENTIAL', message: `Environment variable ${ctx.apiKeyEnv ?? '(unset)'} is not set` },
        false,
      ),
      attempts: 0,
      retries: 0,
      candidateSwitches: 0,
      endpoint: null,
    };
  }
  if (request.signal?.aborted) {
    return {
      ok: false,
      status: null,
      error: normalizeError({ type: 'aborted', code: 'AST_ABORTED', message: 'Request aborted before start' }, false),
      attempts: 0,
      retries: 0,
      candidateSwitches: 0,
      endpoint: null,
    };
  }

  const candidates = ctx.endpointCandidates;
  const order = ctx.resolvedEndpoint
    ? [ctx.resolvedEndpoint, ...candidates.filter((candidate) => candidate !== ctx.resolvedEndpoint)]
    : candidates.slice();
  const policy = ctx.retryPolicy;
  const maxRetries = Number.isInteger(policy.maxRetries) ? policy.maxRetries : 2;

  let attempts = 0;
  let retries = 0;
  let candidateSwitches = 0;
  let candidatePosition = 0;
  let retryCount = 0;

  while (true) {
    const url = order[candidatePosition];
    attempts += 1;
    const outcome = await attemptOnce(ctx, url, { ...request, model });

    if (outcome.kind === 'aborted') {
      return {
        ok: false,
        status: null,
        endpoint: url,
        error: normalizeError({ type: 'aborted', code: 'AST_ABORTED', message: 'Request aborted by caller' }, false),
        attempts,
        retries,
        candidateSwitches,
      };
    }
    if (outcome.kind === 'timeout') {
      const timeoutMs = request.timeoutMs ?? ctx.timeoutMs;
      if (retryCount < maxRetries) {
        retryCount += 1;
        retries += 1;
        const delay = retryDelayMs(null, retryCount, policy);
        if (delay > 0) await sleep(delay);
        continue;
      }
      return {
        ok: false,
        status: null,
        endpoint: url,
        error: normalizeError(
          { type: 'timeout', code: 'AST_TIMEOUT', message: `Request timed out after ${timeoutMs} ms` },
          true,
        ),
        attempts,
        retries,
        candidateSwitches,
      };
    }
    if (outcome.kind === 'network_error' || outcome.kind === 'invalid_response') {
      if (retryCount < maxRetries) {
        retryCount += 1;
        retries += 1;
        const delay = retryDelayMs(null, retryCount, policy);
        if (delay > 0) await sleep(delay);
        continue;
      }
      const isNetwork = outcome.kind === 'network_error';
      return {
        ok: false,
        status: outcome.status ?? null,
        endpoint: url,
        error: normalizeError(
          {
            type: isNetwork ? 'network_error' : 'invalid_response',
            code: isNetwork ? 'AST_NETWORK' : 'AST_INVALID_RESPONSE',
            message: isNetwork ? outcome.message : outcome.message,
          },
          true,
        ),
        attempts,
        retries,
        candidateSwitches,
      };
    }
    if (outcome.kind === 'http_error') {
      const status = outcome.status;
      if (status === 404 && !outcome.error.bodyHadErrorObject && candidatePosition < order.length - 1) {
        candidatePosition += 1;
        candidateSwitches += 1;
        continue;
      }
      if (isRetryableStatus(status) && retryCount < maxRetries) {
        retryCount += 1;
        retries += 1;
        const delay = retryDelayMs(outcome.headers, retryCount, policy);
        if (delay > 0) await sleep(delay);
        continue;
      }
      return {
        ok: false,
        status,
        endpoint: url,
        error: normalizeError(outcome.error, isRetryableStatus(status)),
        attempts,
        retries,
        candidateSwitches,
      };
    }
    // ok
    ctx.resolvedEndpoint = url;
    if (outcome.stream) {
      return {
        ok: true,
        status: outcome.status,
        endpoint: url,
        stream: outcome.stream,
        attempts,
        retries,
        candidateSwitches,
      };
    }
    const content = outcome.data?.choices?.[0]?.message?.content;
    return {
      ok: true,
      status: outcome.status,
      endpoint: url,
      data: outcome.data,
      content: typeof content === 'string' ? content : '',
      attempts,
      retries,
      candidateSwitches,
    };
  }
}

async function requestStructured(ctx, params) {
  const {
    messages,
    schema,
    schemaName = 'response',
    modeOrder = ['json_schema', 'json_object', 'text_json'],
    maxParseRetries = 1,
    headers,
    model,
    signal,
    temperature,
    timeoutMs,
  } = params;

  const modesTried = [];
  const requestLog = [];
  let requests = 0;
  let lastError = null;

  for (const mode of modeOrder) {
    modesTried.push(mode);
    let modeMessages =
      mode === 'text_json'
        ? [
            ...messages,
            {
              role: 'user',
              content:
                'Return only a single JSON object matching this JSON Schema. No markdown fences, no commentary.\n' +
                JSON.stringify(schema),
            },
          ]
        : messages;
    const responseFormat = buildResponseFormat(mode, { schema, schemaName });
    let parseRetries = 0;

    for (let parseAttempt = 0; parseAttempt <= maxParseRetries; parseAttempt += 1) {
      const response = await requestChat(ctx, {
        model,
        messages: modeMessages,
        responseFormat,
        headers,
        signal,
        temperature,
        timeoutMs,
      });
      requests += 1;
      requestLog.push({
        mode,
        request: requests,
        ok: response.ok,
        status: response.status ?? null,
        errorCode: response.error?.code ?? null,
      });

      if (!response.ok) {
        lastError = response.error;
        const modeRejected = response.status === 400 || response.status === 422;
        // Only a format rejection (400/422) justifies downgrading the output mode.
        // Auth, quota/rate-limit, timeout and 5xx failures stop the chain.
        if (modeRejected && mode !== 'text_json') break;
        return { ok: false, error: response.error, modesTried, requests, requestLog };
      }

      const content = response.content ?? '';
      const parsed = extractStrictJSON(content);
      let failure = null;
      if (!parsed.ok) {
        failure = {
          type: 'parse_error',
          code: 'AST_STRUCTURED_PARSE_FAILED',
          message: parsed.error,
          retryable: false,
          httpStatus: response.status,
        };
      } else {
        const validationErrors = validateAgainstSchema(parsed.value, schema);
        if (validationErrors.length === 0) {
          return {
            ok: true,
            value: parsed.value,
            modeUsed: mode,
            modesTried,
            requests,
            parseRetries,
            requestLog,
            rawContent: content,
          };
        }
        failure = {
          type: 'validation_error',
          code: 'AST_STRUCTURED_INVALID',
          message: validationErrors.join('; '),
          retryable: false,
          httpStatus: response.status,
        };
      }

      lastError = normalizeError(failure, false);
      if (parseAttempt < maxParseRetries) {
        parseRetries += 1;
        modeMessages = [
          ...modeMessages,
          { role: 'assistant', content },
          {
            role: 'user',
            content:
              `Your previous output was invalid (${failure.message}). ` +
              'Reply with only the corrected single JSON object matching the schema. No markdown, no prose.',
          },
        ];
      }
    }
  }

  return {
    ok: false,
    error:
      lastError ??
      normalizeError({ type: 'structured_error', code: 'AST_STRUCTURED_FAILED', message: 'All structured output modes failed' }, false),
    modesTried,
    requests,
    requestLog,
  };
}

export function createRelayClient(options = {}) {
  const baseURL = normalizeBaseURL(options.baseURL);
  const apiKeyEnv = options.apiKeyEnv;
  const env = options.env ?? process.env;
  const keyInfo = readApiKey(apiKeyEnv, env);
  const retryPolicy = { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000, ...(options.retryPolicy ?? {}) };
  const ctx = {
    baseURL,
    apiKeyEnv,
    apiKey: keyInfo.value,
    defaultModel: options.defaultModel,
    headers: options.headers ?? {},
    timeoutMs: options.timeoutMs ?? 30000,
    retryPolicy,
    endpointCandidates: buildChatCandidates(baseURL),
    resolvedEndpoint: null,
  };
  return {
    baseURL,
    apiKeyEnv,
    defaultModel: options.defaultModel,
    apiKeyPresence: redactedPresence(keyInfo.present),
    endpointCandidates: ctx.endpointCandidates.slice(),
    timeoutMs: ctx.timeoutMs,
    retryPolicy: { ...retryPolicy },
    chat: (params) => requestChat(ctx, params),
    chatStructured: (params) => requestStructured(ctx, params),
  };
}

// ---------------------------------------------------------------------------
// --live env inspection (NO network requests)
// ---------------------------------------------------------------------------

export function inspectLiveEnv(env = process.env) {
  const base = env.RELAYROUTER_BASE_URL;
  const key = env.RELAYROUTER_API_KEY;
  let candidateShape = null;
  let looksLikeHttpUrl = false;
  if (typeof base === 'string' && base.trim() !== '') {
    try {
      const normalized = normalizeBaseURL(base);
      candidateShape = buildChatCandidates(normalized).length;
      const parsed = new URL(normalized);
      looksLikeHttpUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      looksLikeHttpUrl = false;
    }
  }
  return {
    entries: [
      { name: 'RELAYROUTER_BASE_URL', present: typeof base === 'string' && base.length > 0, redacted: redactedPresence(Boolean(base)) },
      { name: 'RELAYROUTER_API_KEY', present: typeof key === 'string' && key.length > 0, redacted: redactedPresence(Boolean(key)) },
    ],
    baseURL: { looksLikeHttpUrl, chatCandidateCount: candidateShape },
  };
}

export function formatLiveReport(env = process.env, { modelSpecified = false } = {}) {
  const info = inspectLiveEnv(env);
  const lines = [];
  lines.push('relay-probe: mode=live-check (network requests: NONE)');
  for (const entry of info.entries) {
    lines.push(`[INFO] ${entry.name}: ${entry.redacted}`);
  }
  lines.push(
    `[INFO] RELAYROUTER_BASE_URL shape: looksLikeHttpUrl=${info.baseURL.looksLikeHttpUrl}, chatEndpointCandidates=${info.baseURL.chatCandidateCount ?? 'n/a'}`,
  );
  const ready = info.entries.every((entry) => entry.present);
  lines.push(`[INFO] env complete: ${ready ? 'yes' : 'no'} (required: RELAYROUTER_BASE_URL, RELAYROUTER_API_KEY)`);
  lines.push(`[INFO] model specified: ${modelSpecified ? 'yes' : 'no'}`);
  lines.push(
    '[NOTE] Real smoke test was NOT run. This spike does not send any real/paid API request. ' +
      'A live smoke requires the user to approve: an explicit model name, a cost cap, and use of the real key.',
  );
  return lines;
}

// ---------------------------------------------------------------------------
// Local mock OpenAI-compatible server
// ---------------------------------------------------------------------------

const ROUTE_SAMPLE = {
  primary_role: 'ast-cto',
  collaborators: ['ast-pe'],
  confidence: 0.82,
  reason: 'Runtime integration task belongs to CTO with PE collaboration.',
};

export const ROUTE_DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['primary_role', 'collaborators', 'confidence', 'reason'],
  properties: {
    primary_role: { type: 'string', enum: ['ast-cto', 'ast-cmo', 'ast-ceo', 'ast-governor'] },
    collaborators: { type: 'array', items: { type: 'string' } },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
  },
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendCompletion(res, model, content) {
  sendJson(res, 200, {
    id: `chatcmpl-mock-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  });
}

function sendApiError(res, status, { message, type, param = null, code = null }, extraHeaders = {}) {
  sendJson(res, status, { error: { message, type, param, code } }, extraHeaders);
}

function sendPlain404(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

async function sendSSE(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const model = 'mock-model';
  const event = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
  const basePayload = { id: 'chatcmpl-mock-stream', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
  const events = [
    ': keep-alive\n\n',
    event({ ...basePayload, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
    event({ ...basePayload, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }),
    event({ ...basePayload, choices: [{ index: 0, delta: { content: ' world' }, finish_reason: 'stop' }] }),
    event({ ...basePayload, choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
    'data: [DONE]\n\n',
  ];
  // Split a `data:` line across two writes to exercise client-side buffering.
  const pieces = [
    events[0],
    events[1].slice(0, 29),
    events[1].slice(29) + events[2],
    events[3],
    events[4] + events[5],
  ];
  for (const piece of pieces) {
    if (res.destroyed || res.writableEnded) return;
    res.write(piece);
    await sleep(3);
  }
  if (!res.destroyed && !res.writableEnded) res.end();
}

/**
 * Mock server route semantics:
 * - `/no-v1/v1/chat/completions` is a plain 404 (forces candidate fallback).
 * - `/no-v1/chat/completions`, `/v1/chat/completions`, `/chat/completions` work.
 * - Scenario selected by `x-probe-scenario` header or inferred from the body.
 */
export async function startMockServer({ expectedKey } = {}) {
  const state = {
    requests: [],
    counters: Object.create(null),
  };

  const handler = async (req, res) => {
    let rawBody = '';
    try {
      for await (const chunk of req) rawBody += chunk;
    } catch {
      return;
    }
    let body = null;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = null;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    let closed = false;
    res.on('close', () => {
      closed = true;
    });

    const authOk = typeof expectedKey === 'string' && req.headers.authorization === `Bearer ${expectedKey}`;
    state.requests.push({
      method: req.method,
      pathname: url.pathname,
      headers: { ...req.headers },
      body,
      authOk,
    });

    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      return sendPlain404(res);
    }
    if (url.pathname.startsWith('/no-v1/v1/')) {
      return sendPlain404(res);
    }
    if (!authOk) {
      return sendApiError(res, 401, {
        message: 'Incorrect API key provided',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      });
    }
    if (!body || typeof body !== 'object') {
      return sendApiError(res, 400, {
        message: 'Request body must be JSON',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const headerScenario = typeof req.headers['x-probe-scenario'] === 'string' ? req.headers['x-probe-scenario'] : null;
    const inferred = body.response_format?.type === 'json_schema'
      ? 'json-schema'
      : body.response_format?.type === 'json_object'
        ? 'json-object'
        : body.stream
          ? 'stream'
          : 'text';
    const scenario = headerScenario ?? inferred;
    state.counters[scenario] = (state.counters[scenario] ?? 0) + 1;
    const count = state.counters[scenario];
    const model = typeof body.model === 'string' ? body.model : 'mock-model';

    if (scenario === 'json-schema') {
      const rf = body.response_format;
      const validShape =
        rf?.type === 'json_schema' &&
        rf.json_schema &&
        typeof rf.json_schema.name === 'string' &&
        rf.json_schema.strict === true &&
        rf.json_schema.schema?.type === 'object';
      if (!validShape) {
        return sendApiError(res, 400, {
          message: 'response_format json_schema shape is invalid',
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'invalid_response_format',
        });
      }
      return sendCompletion(res, model, JSON.stringify(ROUTE_SAMPLE));
    }
    if (scenario === 'json-object') {
      if (body.response_format?.type !== 'json_object') {
        return sendApiError(res, 400, {
          message: 'response_format must be json_object',
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'invalid_response_format',
        });
      }
      return sendCompletion(res, model, JSON.stringify(ROUTE_SAMPLE));
    }
    if (scenario === 'reject-json-schema') {
      if (body.response_format?.type === 'json_schema') {
        return sendApiError(res, 400, {
          message: 'response_format type json_schema is not supported by this relay',
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'unsupported_response_format',
        });
      }
      if (body.response_format?.type === 'json_object') {
        return sendCompletion(res, model, JSON.stringify(ROUTE_SAMPLE));
      }
      return sendApiError(res, 400, {
        message: 'response_format is required for this probe scenario',
        type: 'invalid_request_error',
        param: 'response_format',
        code: 'missing_response_format',
      });
    }
    if (scenario === 'stream') {
      return sendSSE(req, res);
    }
    if (scenario === 'text-fenced') {
      return sendCompletion(res, model, '```json\n' + JSON.stringify(ROUTE_SAMPLE) + '\n```');
    }
    if (scenario === 'invalid-then-valid') {
      if (count === 1) {
        return sendCompletion(res, model, 'Sure, I think this is a CTO task.');
      }
      return sendCompletion(res, model, JSON.stringify(ROUTE_SAMPLE));
    }
    if (scenario === '400') {
      return sendApiError(res, 400, {
        message: 'Invalid request: model is required',
        type: 'invalid_request_error',
        param: 'model',
        code: 'invalid_request',
      });
    }
    if (scenario === '429') {
      if (count <= 2) {
        return sendApiError(
          res,
          429,
          {
            message: 'Rate limit exceeded, please retry',
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
          },
          { 'retry-after': '0' },
        );
      }
      return sendCompletion(res, model, 'ok after retry');
    }
    if (scenario === '500') {
      if (count === 1) {
        return sendApiError(res, 500, {
          message: 'upstream error',
          type: 'server_error',
          code: 'internal_error',
        });
      }
      return sendCompletion(res, model, 'ok after retry');
    }
    if (scenario === '503-always') {
      return sendApiError(res, 503, {
        message: 'service unavailable',
        type: 'server_error',
        code: 'service_unavailable',
      });
    }
    if (scenario === 'hang') {
      await sleep(400);
      if (!closed && !res.destroyed && !res.writableEnded) sendCompletion(res, model, 'late');
      return;
    }
    if (scenario === 'text') {
      return sendCompletion(res, model, 'pong');
    }
    return sendApiError(res, 400, {
      message: `Unknown probe scenario: ${scenario}`,
      type: 'invalid_request_error',
      code: 'unknown_scenario',
    });
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      if (!res.headersSent) {
        sendApiError(res, 500, { message: `mock handler error: ${error.message}`, type: 'server_error', code: 'mock_error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseURL = `http://127.0.0.1:${address.port}`;
  return {
    server,
    state,
    baseURL,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Default mode: mock probe suite
// ---------------------------------------------------------------------------

export async function runMockProbe() {
  const mockKeyEnv = 'AST_RELAY_PROBE_MOCK_KEY';
  if (!process.env[mockKeyEnv]) {
    process.env[mockKeyEnv] = 'mock-probe-key-not-a-secret';
  }
  const mockKey = process.env[mockKeyEnv];
  const keyInfo = readApiKey(mockKeyEnv, process.env);

  console.log('relay-probe: mode=mock (local 127.0.0.1 only; no external network, no paid API calls)');
  console.log(`[INFO] apiKeyEnv=${mockKeyEnv} -> ${redactedPresence(keyInfo.present)}`);

  const mock = await startMockServer({ expectedKey: mockKey });
  const base = mock.baseURL;
  const results = [];

  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const expectEqual = (actual, expected, label) => {
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const test = async (name, fn) => {
    const index = results.length + 1;
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`[PASS] ${String(index).padStart(2, '0')} ${name}`);
    } catch (error) {
      results.push({ name, ok: false, error });
      console.log(`[FAIL] ${String(index).padStart(2, '0')} ${name}`);
      console.log(`       ${error.message}`);
    }
  };

  const makeClient = (overrides = {}) =>
    createRelayClient({
      baseURL: base + '/',
      apiKeyEnv: mockKeyEnv,
      defaultModel: 'mock-model',
      timeoutMs: 2000,
      retryPolicy: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
      ...overrides,
    });

  const client = makeClient();

  try {
    await test('baseURL 规范化：尾部斜杠去除，已带 /v1 不重复，未带 /v1 生成两级候选', async () => {
      expectEqual(normalizeBaseURL('https://relay.example/v1/'), 'https://relay.example/v1', 'strip trailing slash');
      expectEqual(normalizeBaseURL('https://relay.example///'), 'https://relay.example', 'strip multiple trailing slashes');
      expectEqual(
        buildChatCandidates('https://relay.example/v1/'),
        ['https://relay.example/v1/chat/completions'],
        'base ending /v1',
      );
      expectEqual(
        buildChatCandidates('https://relay.example/'),
        ['https://relay.example/v1/chat/completions', 'https://relay.example/chat/completions'],
        'base without /v1',
      );
      expectEqual(
        buildChatCandidates('https://relay.example/openai/'),
        ['https://relay.example/openai/v1/chat/completions', 'https://relay.example/openai/chat/completions'],
        'prefixed base without /v1',
      );
      let threw = false;
      try {
        normalizeBaseURL('   ');
      } catch {
        threw = true;
      }
      expect(threw, 'empty baseURL should throw');
      let endpointThrew = false;
      try {
        buildChatCandidates('https://relay.example/v1/chat/completions');
      } catch {
        endpointThrew = true;
      }
      expect(endpointThrew, 'full endpoint as baseURL should throw');
    });

    await test('apiKey 按环境变量名（apiKeyEnv）读取，输出与客户端对象不含密钥值', async () => {
      const secret = 'unit-test-secret-value-xyz';
      const loaded = readApiKey('DEMO_API_KEY_ENV', { DEMO_API_KEY_ENV: secret });
      expectEqual(loaded.present, true, 'present');
      expectEqual(loaded.value, secret, 'value loaded internally');
      expectEqual(readApiKey('MISSING_ENV', {}).present, false, 'missing env');
      expectEqual(redactedPresence(true), 'present (redacted)', 'redacted presence');
      expect(!redactedPresence(true).includes(secret), 'redacted output must not contain value');
      const c = createRelayClient({
        baseURL: base + '/v1/',
        apiKeyEnv: 'DEMO_API_KEY_ENV',
        defaultModel: 'mock-model',
        env: { DEMO_API_KEY_ENV: secret },
      });
      expectEqual(c.apiKeyPresence, 'present (redacted)', 'client presence string');
      expect(!JSON.stringify(c).includes(secret), 'serialized client must not contain key value');
      expect(!JSON.stringify(c).includes('demo_api_key_env'.toUpperCase() + '=' + secret), 'no env assignment leak');
    });

    await test('非流式 POST {base}/v1/chat/completions：请求形状、鉴权 header、文本响应', async () => {
      const messages = [{ role: 'user', content: 'ping' }];
      const response = await client.chat({ messages });
      expect(response.ok, `request failed: ${response.error?.message}`);
      expectEqual(response.status, 200, 'status');
      expectEqual(response.content, 'pong', 'content');
      expectEqual(response.endpoint, `${base}/v1/chat/completions`, 'resolved endpoint');
      expectEqual(response.attempts, 1, 'attempts');
      const request = mock.state.requests.at(-1);
      expectEqual(request.pathname, '/v1/chat/completions', 'server path');
      expect(request.authOk, 'Authorization: Bearer <env key> must match');
      expectEqual(request.body.model, 'mock-model', 'model');
      expectEqual(request.body.messages, messages, 'messages');
      expect(!('stream' in request.body), 'non-stream request should omit stream');
      expect(!('response_format' in request.body), 'plain request should omit response_format');
      expect(typeof response.data?.id === 'string' && response.data.object === 'chat.completion', 'OpenAI envelope');
    });

    await test('已带 /v1 的 baseURL：直接请求 /v1/chat/completions，不产生 /v1/v1', async () => {
      const v1Client = makeClient({ baseURL: `${base}/v1/` });
      expectEqual(v1Client.baseURL, `${base}/v1`, 'normalized baseURL');
      expectEqual(v1Client.endpointCandidates, [`${base}/v1/chat/completions`], 'single candidate');
      const response = await v1Client.chat({ messages: [{ role: 'user', content: 'ping' }] });
      expect(response.ok, `request failed: ${response.error?.message}`);
      expectEqual(response.endpoint, `${base}/v1/chat/completions`, 'endpoint');
      expectEqual(mock.state.requests.at(-1).pathname, '/v1/chat/completions', 'server path');
      expectEqual(response.candidateSwitches, 0, 'no candidate switch');
    });

    await test('未带 /v1 且 /v1 路径为普通 404：回退到 {base}/chat/completions', async () => {
      const noV1Client = makeClient({ baseURL: `${base}/no-v1/` });
      expectEqual(
        noV1Client.endpointCandidates,
        [`${base}/no-v1/v1/chat/completions`, `${base}/no-v1/chat/completions`],
        'candidate order',
      );
      const response = await noV1Client.chat({ messages: [{ role: 'user', content: 'ping' }] });
      expect(response.ok, `request failed: ${response.error?.message}`);
      expectEqual(response.endpoint, `${base}/no-v1/chat/completions`, 'fallback endpoint');
      expectEqual(response.candidateSwitches, 1, 'candidate switches');
      expectEqual(response.attempts, 2, 'attempts include probe miss');
      expectEqual(response.retries, 0, 'candidate switch is not a retry');
      expectEqual(mock.state.requests.at(-1).pathname, '/no-v1/chat/completions', 'server path');
      expect(mock.state.requests.at(-1).authOk, 'auth on fallback request');
    });

    await test('SSE 流式：data: 行、跨 chunk 拼接、注释行、usage 与 [DONE]', async () => {
      const response = await client.chat({
        messages: [{ role: 'user', content: 'stream please' }],
        stream: true,
        headers: { 'x-probe-scenario': 'stream' },
      });
      expect(response.ok, `stream failed: ${response.error?.message}`);
      expectEqual(response.stream.text, 'Hello world', 'assembled delta text');
      expectEqual(response.stream.done, true, '[DONE] seen');
      expectEqual(response.stream.finishReason, 'stop', 'finish_reason');
      expectEqual(response.stream.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, 'usage');
      expect(response.stream.chunks >= 4, `expected >=4 parsed chunks, got ${response.stream.chunks}`);
      expectEqual(response.stream.parseErrors, [], 'no SSE parse errors');
      expectEqual(mock.state.requests.at(-1).body.stream, true, 'request stream flag');
      expect(!('response_format' in mock.state.requests.at(-1).body), 'stream request omits response_format');
    });

    await test('response_format=json_object：请求形状与结构化响应解析', async () => {
      const response = await client.chat({
        messages: [{ role: 'user', content: 'route this task' }],
        responseFormat: { type: 'json_object' },
      });
      expect(response.ok, `request failed: ${response.error?.message}`);
      expectEqual(mock.state.requests.at(-1).body.response_format, { type: 'json_object' }, 'request response_format');
      const parsed = extractStrictJSON(response.content);
      expect(parsed.ok, `response is not JSON: ${parsed.error}`);
      expectEqual(validateAgainstSchema(parsed.value, ROUTE_DECISION_SCHEMA), [], 'schema errors');
      expectEqual(parsed.value.primary_role, 'ast-cto', 'sample primary_role');
    });

    await test('response_format=json_schema：strict schema 请求形状与严格校验通过', async () => {
      const rf = buildResponseFormat('json_schema', { schema: ROUTE_DECISION_SCHEMA, schemaName: 'route_decision' });
      expectEqual(
        rf,
        { type: 'json_schema', json_schema: { name: 'route_decision', strict: true, schema: ROUTE_DECISION_SCHEMA } },
        'built json_schema shape',
      );
      const response = await client.chat({
        messages: [{ role: 'user', content: 'route this task' }],
        responseFormat: rf,
      });
      expect(response.ok, `request failed: ${response.error?.message}`);
      expectEqual(mock.state.requests.at(-1).body.response_format, rf, 'wire response_format');
      const parsed = extractStrictJSON(response.content);
      expect(parsed.ok, `response is not JSON: ${parsed.error}`);
      expectEqual(validateAgainstSchema(parsed.value, ROUTE_DECISION_SCHEMA), [], 'schema errors');
      expectEqual(parsed.value.collaborators, ['ast-pe'], 'sample collaborators');
    });

    await test('严格校验器：拒绝额外字段、缺字段、类型错误、越界与非法枚举', async () => {
      expectEqual(validateAgainstSchema({ ...ROUTE_SAMPLE }, ROUTE_DECISION_SCHEMA), [], 'valid sample');
      const cases = [
        ['extra field', { ...ROUTE_SAMPLE, extra: true }],
        ['missing required', { primary_role: 'ast-cto', collaborators: [], confidence: 0.5 }],
        ['wrong type', { ...ROUTE_SAMPLE, collaborators: 'ast-pe' }],
        ['out of range', { ...ROUTE_SAMPLE, confidence: 1.5 }],
        ['invalid enum', { ...ROUTE_SAMPLE, primary_role: 'ast-intern' }],
      ];
      for (const [label, sample] of cases) {
        const errors = validateAgainstSchema(sample, ROUTE_DECISION_SCHEMA);
        expect(errors.length > 0, `validator should reject ${label}`);
      }
    });

    await test('结构化降级：json_schema 被 400 拒绝 -> 自动降级 json_object 成功', async () => {
      const before = mock.state.requests.length;
      const result = await client.chatStructured({
        messages: [{ role: 'user', content: 'route this task' }],
        schema: ROUTE_DECISION_SCHEMA,
        schemaName: 'route_decision',
        headers: { 'x-probe-scenario': 'reject-json-schema' },
      });
      expect(result.ok, `structured fallback failed: ${result.error?.message}`);
      expectEqual(result.modeUsed, 'json_object', 'mode used');
      expectEqual(result.modesTried, ['json_schema', 'json_object'], 'modes tried');
      expectEqual(result.requests, 2, 'requests');
      expectEqual(result.requestLog[0].status, 400, 'first attempt status');
      expectEqual(result.requestLog[0].errorCode, 'unsupported_response_format', 'first attempt code');
      expectEqual(result.requestLog[1].status, 200, 'second attempt status');
      const newRequests = mock.state.requests.slice(before);
      expectEqual(newRequests[0].body.response_format?.type, 'json_schema', 'first wire mode');
      expectEqual(newRequests[1].body.response_format, { type: 'json_object' }, 'second wire mode');
      expectEqual(validateAgainstSchema(result.value, ROUTE_DECISION_SCHEMA), [], 'validated value');
    });

    await test('文本 JSON 兜底：剥离代码围栏 + 严格解析 + schema 校验', async () => {
      const result = await client.chatStructured({
        messages: [{ role: 'user', content: 'route this task' }],
        schema: ROUTE_DECISION_SCHEMA,
        schemaName: 'route_decision',
        modeOrder: ['text_json'],
        headers: { 'x-probe-scenario': 'text-fenced' },
      });
      expect(result.ok, `text JSON failed: ${result.error?.message}`);
      expectEqual(result.modeUsed, 'text_json', 'mode used');
      expectEqual(result.requests, 1, 'requests');
      expectEqual(result.parseRetries, 0, 'parse retries');
      expectEqual(validateAgainstSchema(result.value, ROUTE_DECISION_SCHEMA), [], 'validated value');
      expect(!('response_format' in mock.state.requests.at(-1).body), 'text mode omits response_format');
    });

    await test('文本 JSON 严格解析重试：非法输出 -> 带反馈重试 -> 合法', async () => {
      const before = mock.state.requests.length;
      const result = await client.chatStructured({
        messages: [{ role: 'user', content: 'route this task' }],
        schema: ROUTE_DECISION_SCHEMA,
        schemaName: 'route_decision',
        modeOrder: ['text_json'],
        maxParseRetries: 1,
        headers: { 'x-probe-scenario': 'invalid-then-valid' },
      });
      expect(result.ok, `parse retry failed: ${result.error?.message}`);
      expectEqual(result.requests, 2, 'requests');
      expectEqual(result.parseRetries, 1, 'parse retries');
      expectEqual(validateAgainstSchema(result.value, ROUTE_DECISION_SCHEMA), [], 'validated value');
      const newRequests = mock.state.requests.slice(before);
      expectEqual(newRequests.length, 2, 'server saw two attempts');
      expect(
        newRequests[1].body.messages.some(
          (message) => message.role === 'assistant' && message.content.includes('CTO task'),
        ),
        'retry includes prior assistant output',
      );
      expect(
        newRequests[1].body.messages.some(
          (message) => message.role === 'user' && message.content.includes('previous output was invalid'),
        ),
        'retry includes correction feedback',
      );
    });

    await test('400 错误形状：解析 type/param/code/message，且不重试', async () => {
      const beforeCount = mock.state.counters['400'] ?? 0;
      const response = await client.chat({
        messages: [{ role: 'user', content: 'bad' }],
        headers: { 'x-probe-scenario': '400' },
      });
      expectEqual(response.ok, false, 'must fail');
      expectEqual(response.status, 400, 'status');
      expectEqual(response.attempts, 1, 'attempts');
      expectEqual(response.retries, 0, 'retries');
      expectEqual(response.error.type, 'invalid_request_error', 'error.type');
      expectEqual(response.error.param, 'model', 'error.param');
      expectEqual(response.error.code, 'invalid_request', 'error.code');
      expect(response.error.message.includes('Invalid request'), 'error.message');
      expectEqual(response.error.retryable, false, 'retryable');
      expectEqual((mock.state.counters['400'] ?? 0) - beforeCount, 1, 'server request count');
    });

    await test('429 限流：按 Retry-After 重试至成功', async () => {
      const retryClient = makeClient({ retryPolicy: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 } });
      const response = await retryClient.chat({
        messages: [{ role: 'user', content: 'limited' }],
        headers: { 'x-probe-scenario': '429' },
      });
      expect(response.ok, `should recover: ${response.error?.message}`);
      expectEqual(response.status, 200, 'status');
      expectEqual(response.content, 'ok after retry', 'content');
      expectEqual(response.attempts, 3, 'attempts');
      expectEqual(response.retries, 2, 'retries');
      expectEqual(mock.state.counters['429'], 3, 'server request count');
    });

    await test('500 服务端错误：重试一次后成功', async () => {
      const response = await client.chat({
        messages: [{ role: 'user', content: 'boom' }],
        headers: { 'x-probe-scenario': '500' },
      });
      expect(response.ok, `should recover: ${response.error?.message}`);
      expectEqual(response.content, 'ok after retry', 'content');
      expectEqual(response.attempts, 2, 'attempts');
      expectEqual(response.retries, 1, 'retries');
      expectEqual(mock.state.counters['500'], 2, 'server request count');
    });

    await test('503 持续失败：用尽重试后返回结构化错误', async () => {
      const retryOne = makeClient({ retryPolicy: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 10 } });
      const response = await retryOne.chat({
        messages: [{ role: 'user', content: 'down' }],
        headers: { 'x-probe-scenario': '503-always' },
      });
      expectEqual(response.ok, false, 'must fail');
      expectEqual(response.status, 503, 'status');
      expectEqual(response.attempts, 2, 'attempts');
      expectEqual(response.retries, 1, 'retries');
      expectEqual(response.error.type, 'server_error', 'error.type');
      expectEqual(response.error.code, 'service_unavailable', 'error.code');
      expectEqual(response.error.retryable, true, 'retryable');
      expect(response.error.message.includes('service unavailable'), 'error.message');
    });

    await test('超时与取消：timeoutMs 中止在途请求；外部 AbortSignal 取消且不重试', async () => {
      const timeoutClient = makeClient({ timeoutMs: 50, retryPolicy: { maxRetries: 0 } });
      const timedOut = await timeoutClient.chat({
        messages: [{ role: 'user', content: 'slow' }],
        headers: { 'x-probe-scenario': 'hang' },
      });
      expectEqual(timedOut.ok, false, 'timeout must fail');
      expectEqual(timedOut.status, null, 'no HTTP status');
      expectEqual(timedOut.attempts, 1, 'attempts');
      expectEqual(timedOut.error.type, 'timeout', 'error.type');
      expectEqual(timedOut.error.code, 'AST_TIMEOUT', 'error.code');
      expectEqual(timedOut.error.retryable, true, 'timeout retryable metadata');

      const abortClient = makeClient({ timeoutMs: 1000, retryPolicy: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 } });
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 30);
      const started = Date.now();
      let cancelled;
      try {
        cancelled = await abortClient.chat({
          messages: [{ role: 'user', content: 'cancel me' }],
          headers: { 'x-probe-scenario': 'hang' },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(abortTimer);
      }
      const elapsed = Date.now() - started;
      expectEqual(cancelled.ok, false, 'abort must fail');
      expectEqual(cancelled.error.type, 'aborted', 'error.type');
      expectEqual(cancelled.error.code, 'AST_ABORTED', 'error.code');
      expectEqual(cancelled.error.retryable, false, 'aborted not retryable');
      expectEqual(cancelled.attempts, 1, 'attempts');
      expectEqual(cancelled.retries, 0, 'no retry after abort');
      expect(elapsed < 500, `abort should return promptly, took ${elapsed} ms`);
    });

    await test('--live 检查函数：仅输出脱敏存在性，不包含密钥或 URL 值', async () => {
      const fakeEnv = {
        RELAYROUTER_BASE_URL: 'https://secret-relay.example.internal/v1',
        RELAYROUTER_API_KEY: 'sk-secret-value-123456',
      };
      const report = formatLiveReport(fakeEnv, { modelSpecified: false }).join('\n');
      expect(report.includes('present (redacted)'), 'presence shown');
      expect(!report.includes('secret-relay.example.internal'), 'baseURL value must not appear');
      expect(!report.includes('sk-secret-value-123456'), 'api key value must not appear');
      expect(report.includes('model specified: no'), 'model gate stated');
      expect(report.includes('NOT run'), 'states live request not run');
      const info = inspectLiveEnv(fakeEnv);
      expectEqual(info.baseURL.chatCandidateCount, 1, 'detects /v1 shape without printing URL');
      const missing = inspectLiveEnv({});
      expect(missing.entries.every((entry) => entry.present === false), 'missing env reported absent');
    });
  } finally {
    await mock.close();
  }

  const failed = results.filter((result) => !result.ok);
  console.log('');
  if (failed.length === 0) {
    console.log(`RESULT: PASS (${results.length}/${results.length} checks passed)`);
    return true;
  }
  console.log(`RESULT: FAIL (${results.length - failed.length}/${results.length} checks passed)`);
  return false;
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const parsed = { help: false, live: false, modelSpecified: false, unknown: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--live') parsed.live = true;
    else if (arg === '--model') {
      const value = argv[index + 1];
      if (value && !value.startsWith('-')) {
        parsed.modelSpecified = true;
        index += 1;
      } else {
        parsed.unknown.push('--model (missing value)');
      }
    } else if (arg.startsWith('--model=')) {
      parsed.modelSpecified = arg.slice('--model='.length).length > 0;
    } else parsed.unknown.push(arg);
  }
  return parsed;
}

function printHelp() {
  console.log(`Usage: node relay-probe.mjs [--live] [--model <name>]

Default (no flags):
  Start a local mock OpenAI-compatible server and verify non-stream chat,
  SSE streaming, response_format json_object/json_schema shapes, strict JSON
  validation/fallback, error shapes (400/429/5xx), retries, timeout and cancel.
  Makes no external network requests.

--live:
  Inspect RELAYROUTER_BASE_URL / RELAYROUTER_API_KEY presence only (values are
  always redacted). Does NOT send any real/paid API request. A live smoke needs
  an explicit user-approved model name and cost cap.`);
}

function printLiveMode(parsed) {
  for (const line of formatLiveReport(process.env, { modelSpecified: parsed.modelSpecified })) {
    console.log(line);
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }
  if (parsed.unknown.length > 0) {
    console.error(`Unknown argument(s): ${parsed.unknown.join(', ')}`);
    printHelp();
    process.exitCode = 2;
    return;
  }
  if (parsed.live) {
    printLiveMode(parsed);
    return;
  }
  const ok = await runMockProbe();
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`relay-probe crashed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
