import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeManifest, TaskPacket } from '@ast/contracts'
import {
  EXECUTOR_ERROR_CODES,
  ExecutorAdapterError,
  type ExecutorEvent,
  type ExecutorSession,
} from '../../packages/executors/src/adapter.js'
import { DshExecutor } from '../../packages/executors/src/dsh.js'
import {
  DSH_EXPECTED_VERSION,
  PROFILE_NAME,
  initProfile,
  probeDsh,
} from '../../packages/runtime-dsh/src/profile.js'
import {
  AST_MODEL_CONFIG_CODES,
  AstModelConfigError,
  assertModelCredential,
  buildPiAiProviderPatch,
  buildRoleModelPatch,
  loadAstModelConfig,
  modelCredentialStatus,
  normalizeDshBaseUrl,
  parseAstModelConfig,
  renderPiAiProviderPatch,
  resolveModelForRole,
  type AstModelConfig,
} from '../../packages/runtime-dsh/src/provider-config.js'
import {
  DSH_SESSION_ERROR_CODES,
  DshSession,
  DshSessionError,
  formatTaskPacket,
  spawnDshRoleProcess,
  type DshApprovalHandler,
  type DshChildLike,
  type DshPromptResult,
  type DshSessionEvent,
  type DshSessionLike,
  type DshSessionOptions,
  type DshSpawnImpl,
  type DshWritableLike,
} from '../../packages/runtime-dsh/src/session.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(
  readFileSync(join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
) as RuntimeManifest

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-executor-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const SECRET_KEY = 'super-secret-key-value-123456789'

const baseModelConfig: AstModelConfig = {
  baseURL: 'https://relay.example/api/',
  apiKeyEnv: 'RELAYROUTER_API_KEY',
  defaultModel: 'default-model',
  roleModels: { cfo: 'cfo-model', cto: 'cto-model' },
  timeoutMs: 45_000,
  streamIdleTimeoutMs: 90_000,
  models: { 'cfo-model': { name: 'CFO Model', contextWindow: 200_000, maxTokens: 16_384 } },
}

function makeTask(id = 'task-1', overrides: Partial<TaskPacket> = {}): TaskPacket {
  const base: TaskPacket = {
    schemaVersion: 1,
    task_id: id,
    run_id: 'run-1',
    parent_task_id: null,
    role: 'cfo',
    depth: 0,
    wave: 0,
    goal: `Goal for ${id}`,
    inputs: [{ kind: 'text', content: 'budget 100' }],
    allowed_sources: ['vault'],
    artifacts: [{ name: 'report.md', required: true, description: 'budget report' }],
    boundaries: ['stay within scope'],
    acceptance: ['report exists'],
    dependencies: [],
    return_format: 'markdown',
    skill_allowlist: ['financial-analyst'],
  }
  return { ...base, ...overrides }
}

function writeConfig(dir: string, relativePath: string, value: unknown): string {
  const path = join(dir, relativePath)
  const parent = dirname(path)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return path
}

// ---------------------------------------------------------------------------
// Fake dsh child process
// ---------------------------------------------------------------------------

type RpcMessage = Record<string, unknown> & {
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}

class FakeChild implements DshChildLike {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly writes: string[] = []
  readonly messages: RpcMessage[] = []
  readonly killed: Array<NodeJS.Signals | number | undefined> = []
  onMessage: ((message: RpcMessage, child: FakeChild) => void) | undefined
  autoExitOnKill = true
  private exited = false
  private readonly emitter = new EventEmitter()
  readonly stdin: DshWritableLike

  constructor(handler?: (message: RpcMessage, child: FakeChild) => void) {
    this.onMessage = handler
    this.stdin = {
      write: (chunk: string): boolean => {
        this.writes.push(chunk)
        for (const line of chunk.split('\n')) {
          if (line.trim().length === 0) continue
          const message = JSON.parse(line) as RpcMessage
          this.messages.push(message)
          this.onMessage?.(message, this)
        }
        return true
      },
    }
  }

  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  on(event: string, listener: (...args: any[]) => void): this {
    this.emitter.on(event, listener)
    return this
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed.push(signal)
    if (this.autoExitOnKill && !this.exited) {
      setTimeout(() => this.emitExit(null, typeof signal === 'string' ? signal : 'SIGTERM'), 0)
    }
    return true
  }

  sendJson(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`)
  }

  sendRaw(text: string): void {
    this.stdout.write(text)
  }

  sendResponse(id: string | number, result: unknown): void {
    this.sendJson({ jsonrpc: '2.0', id, result })
  }

  sendRpcError(id: string | number, code: number, message: string): void {
    this.sendJson({ jsonrpc: '2.0', id, error: { code, message } })
  }

  sendNotification(method: string, params: unknown): void {
    this.sendJson({ jsonrpc: '2.0', method, params })
  }

  sendServerRequest(id: string | number, method: string, params: unknown): void {
    this.sendJson({ jsonrpc: '2.0', id, method, params })
  }

  sendSessionEvent(sessionId: string, event: Record<string, unknown>): void {
    this.sendNotification('session.event', { sessionId, event })
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return
    this.exited = true
    this.emitter.emit('exit', code, signal)
  }

  emitError(error: Error): void {
    this.emitter.emit('error', error)
  }

  get isExited(): boolean {
    return this.exited
  }
}

interface SpawnRecord {
  readonly command: string
  readonly args: readonly string[]
  readonly options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly stdio: readonly ['pipe', 'pipe', 'pipe']
  }
}

function makeFakeSpawn(handler?: (message: RpcMessage, child: FakeChild) => void): {
  child: FakeChild
  records: SpawnRecord[]
  spawnImpl: DshSpawnImpl
} {
  const child = new FakeChild(handler)
  const records: SpawnRecord[] = []
  const spawnImpl: DshSpawnImpl = (command, args, options) => {
    records.push({ command, args, options })
    return child
  }
  return { child, records, spawnImpl }
}

function happyHandler(state: {
  promptParams?: Record<string, unknown> | undefined
  waitParams?: Record<string, unknown> | undefined
  shutdownCount: number
}): (message: RpcMessage, child: FakeChild) => void {
  return (message, child) => {
    if (message.method === 'initialize') {
      child.sendResponse(message.id as string | number, {
        serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
      })
      return
    }
    if (message.method === 'session/prompt') {
      state.promptParams = message.params
      const sessionId = String(message.params?.sessionId ?? '')
      child.sendResponse(message.id as string | number, { messageId: 'msg-1' })
      child.sendNotification('session.status', { sessionId, status: 'running' })
      child.sendSessionEvent(sessionId, {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hello world' }] },
          stream: [],
        },
      })
      child.sendSessionEvent(sessionId, {
        type: 'tool/call',
        seq: 2,
        time: 2,
        data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
      })
      child.sendSessionEvent(sessionId, {
        type: 'tool/result',
        seq: 3,
        time: 3,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'call-1',
            content: [{ type: 'text', text: 'file.txt' }],
          },
        },
      })
      child.sendSessionEvent(sessionId, {
        type: 'deliverables/presented',
        seq: 4,
        time: 4,
        data: { turn: 1, callId: 'call-1', files: [{ path: '/tmp/out/report.md', description: 'Budget report' }] },
      })
      child.sendSessionEvent(sessionId, {
        type: 'turn/end',
        seq: 5,
        time: 5,
        data: { turn: 1, reason: { kind: 'completed' } },
      })
      return
    }
    if (message.method === 'session/wait') {
      state.waitParams = message.params
      const sessionId = String(message.params?.sessionId ?? '')
      child.sendNotification('session.status', { sessionId, status: 'idle' })
      child.sendResponse(message.id as string | number, {})
      return
    }
    if (message.method === 'shutdown') {
      state.shutdownCount += 1
      child.sendResponse(message.id as string | number, {})
      setTimeout(() => child.emitExit(0, null), 0)
    }
  }
}

async function drainEvents(iterable: AsyncIterable<DshSessionEvent>): Promise<DshSessionEvent[]> {
  const events: DshSessionEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

async function drainExecutorEvents(iterable: AsyncIterable<ExecutorEvent>): Promise<ExecutorEvent[]> {
  const events: ExecutorEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

function baseSessionOptions(
  root: string,
  spawnImpl: DshSpawnImpl,
  overrides: Partial<DshSessionOptions> = {},
): DshSessionOptions {
  return {
    dshBin: '/fake/bin/dsh',
    profile: PROFILE_NAME,
    roleId: 'cfo',
    manifest,
    workspace: root,
    modelConfig: baseModelConfig,
    spawnImpl,
    env: { RELAYROUTER_API_KEY: SECRET_KEY },
    killTimeoutMs: 30,
    closeTimeoutMs: 300,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Real dsh discovery (optional smoke; no model requests)
// ---------------------------------------------------------------------------

function findRealDsh(): { bin: string; version: string } | null {
  const candidates: string[] = []
  const fromEnv = process.env.DSH_BIN?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) candidates.push(fromEnv)
  const spikeBin = '/tmp/dsh-spike/app/node_modules/.bin/dsh'
  if (existsSync(spikeBin)) candidates.push(spikeBin)
  candidates.push('dsh')
  for (const bin of candidates) {
    if (bin !== 'dsh' && !existsSync(bin)) continue
    const probed = probeDsh({ dshBin: bin })
    if (probed.ok && probed.version !== null) return { bin, version: probed.version }
  }
  return null
}

const realDsh = findRealDsh()

// ===========================================================================
// provider-config
// ===========================================================================

describe('provider-config (T3.6)', () => {
  it('merges home then project config with roleModels merge and trailing-slash normalization', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const project = join(root, 'project')
    writeConfig(home, '.ast/config.json', {
      models: {
        baseURL: 'https://home.example/',
        apiKeyEnv: 'HOME_KEY',
        defaultModel: 'home-default',
        roleModels: { ceo: 'ceo-home' },
      },
    })
    writeConfig(project, '.ast/config.json', {
      models: {
        baseURL: 'https://project.example///',
        defaultModel: 'project-default',
        roleModels: { cfo: 'cfo-project' },
      },
    })

    const loaded = loadAstModelConfig({ home, cwd: project, env: {} })
    expect(loaded.sources).toEqual(['home', 'project'])
    expect(loaded.displayPaths).toEqual(['~/.ast/config.json', '.ast/config.json'])
    expect(loaded.config.baseURL).toBe('https://project.example')
    expect(loaded.config.apiKeyEnv).toBe('HOME_KEY')
    expect(loaded.config.defaultModel).toBe('project-default')
    expect(loaded.config.roleModels).toEqual({ ceo: 'ceo-home', cfo: 'cfo-project' })
  })

  it('uses AST_CONFIG as the sole source when set', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const project = join(root, 'project')
    writeConfig(home, '.ast/config.json', {
      models: { baseURL: 'https://home.example', apiKeyEnv: 'HOME_KEY', defaultModel: 'home-model' },
    })
    const explicit = writeConfig(project, 'custom-config.json', {
      models: { baseURL: 'https://env.example', apiKeyEnv: 'ENV_KEY', defaultModel: 'env-model' },
    })
    const loaded = loadAstModelConfig({ home, cwd: project, env: { AST_CONFIG: explicit } })
    expect(loaded.sources).toEqual(['env'])
    expect(loaded.config.baseURL).toBe('https://env.example')
    expect(loaded.config.defaultModel).toBe('env-model')
  })

  it('fails with AST_CONFIG_MISSING when no config exists or AST_CONFIG points nowhere', () => {
    const root = tempRoot()
    expect(() => loadAstModelConfig({ home: join(root, 'home'), cwd: join(root, 'project'), env: {} })).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_MISSING }),
    )
    expect(() =>
      loadAstModelConfig({ home: join(root, 'home'), cwd: join(root, 'project'), env: { AST_CONFIG: 'missing.json' } }),
    ).toThrowError(expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_MISSING }))
  })

  it('rejects plaintext key fields and key-looking apiKeyEnv without echoing the secret', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const project = join(root, 'project')
    writeConfig(home, '.ast/config.json', {
      models: { baseURL: 'https://home.example', apiKeyEnv: 'HOME_KEY', defaultModel: 'home-model' },
    })

    const withSecret = createConfigFile(root, 'secret.json', {
      models: {
        baseURL: 'https://relay.example',
        apiKeyEnv: 'RELAY_KEY',
        defaultModel: 'm',
        apiKey: 'sk-leaked-plaintext-123456',
      },
    })
    let caught: unknown
    try {
      loadAstModelConfig({ home, cwd: project, env: { AST_CONFIG: withSecret } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AstModelConfigError)
    expect((caught as AstModelConfigError).code).toBe(AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET)
    expect((caught as AstModelConfigError).message).not.toContain('sk-leaked-plaintext-123456')

    const pastedKey = createConfigFile(root, 'pasted.json', {
      models: { baseURL: 'https://relay.example', apiKeyEnv: 'sk-pasted-secret-abcdef', defaultModel: 'm' },
    })
    let caught2: unknown
    try {
      loadAstModelConfig({ home, cwd: project, env: { AST_CONFIG: pastedKey } })
    } catch (error) {
      caught2 = error
    }
    expect(caught2).toBeInstanceOf(AstModelConfigError)
    expect((caught2 as AstModelConfigError).code).toBe(AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET)
    expect((caught2 as AstModelConfigError).message).not.toContain('sk-pasted-secret-abcdef')

    // Nested secret keys are rejected too.
    expect(() =>
      parseAstModelConfig({
        baseURL: 'https://relay.example',
        apiKeyEnv: 'RELAY_KEY',
        defaultModel: 'm',
        models: { m: { headers: { Authorization: 'Bearer abcdef' } } },
      }),
    ).toThrowError(expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET }))
  })

  it('validates baseURL, required fields, JSON, and optional fields', () => {
    const root = tempRoot()
    const badUrl = createConfigFile(root, 'bad-url.json', {
      models: { baseURL: 'https://relay.example/v1/chat/completions', apiKeyEnv: 'K', defaultModel: 'm' },
    })
    expect(() => loadAstModelConfig({ configPath: badUrl, env: {} })).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_INVALID }),
    )
    const missing = createConfigFile(root, 'missing.json', { models: { baseURL: 'https://relay.example' } })
    expect(() => loadAstModelConfig({ configPath: missing, env: {} })).toThrowError(/缺少必填字段/)
    const badJson = join(root, 'bad.json')
    writeFileSync(badJson, '{not json', 'utf8')
    expect(() => loadAstModelConfig({ configPath: badJson, env: {} })).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_INVALID }),
    )

    const parsed = parseAstModelConfig({
      baseURL: 'https://relay.example/',
      apiKeyEnv: 'RELAY_KEY',
      defaultModel: 'm',
      timeoutMs: 5000,
      streamIdleTimeoutMs: 10000,
      retry: { mode: 'always', maxRetries: 2, baseDelayMs: 100, maxDelayMs: 2000 },
      models: { m: { name: 'Model M', contextWindow: 1000, maxTokens: 500 } },
    })
    expect(parsed).toEqual({
      baseURL: 'https://relay.example',
      apiKeyEnv: 'RELAY_KEY',
      defaultModel: 'm',
      timeoutMs: 5000,
      streamIdleTimeoutMs: 10000,
      retry: { mode: 'always', maxRetries: 2, baseDelayMs: 100, maxDelayMs: 2000 },
      models: { m: { name: 'Model M', contextWindow: 1000, maxTokens: 500 } },
    })
  })

  it('resolves role models with no silent fallback and checks credentials redacted', () => {
    expect(resolveModelForRole(baseModelConfig, 'cfo')).toBe('cfo-model')
    expect(resolveModelForRole(baseModelConfig, 'ceo')).toBe('default-model')
    expect(resolveModelForRole({ baseURL: 'https://x.example', apiKeyEnv: 'K', defaultModel: 'only' }, 'unknown')).toBe(
      'only',
    )

    expect(() => assertModelCredential(baseModelConfig, {})).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_MISSING_CREDENTIAL }),
    )
    expect(() => assertModelCredential(baseModelConfig, { RELAYROUTER_API_KEY: SECRET_KEY })).not.toThrow()
    expect(modelCredentialStatus(baseModelConfig, {})).toBe('missing (redacted)')
    expect(modelCredentialStatus(baseModelConfig, { RELAYROUTER_API_KEY: SECRET_KEY })).toBe('present (redacted)')

    const root = tempRoot()
    const configPath = createConfigFile(root, 'cred.json', {
      models: { baseURL: 'https://relay.example', apiKeyEnv: 'RELAY_KEY', defaultModel: 'm' },
    })
    expect(() => loadAstModelConfig({ configPath, env: {}, requireCredentials: true })).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_MISSING_CREDENTIAL }),
    )
    expect(loadAstModelConfig({ configPath, env: { RELAY_KEY: 'secret-value' }, requireCredentials: true }).config).toMatchObject({
      apiKeyEnv: 'RELAY_KEY',
      defaultModel: 'm',
    })
  })

  it('builds the llm-pi-ai provider patch with all referenced models and no key value', () => {
    const patch = buildPiAiProviderPatch(baseModelConfig)
    expect(patch.id).toBe('llm-pi-ai')
    const provider = patch.config.providers['ast-relay']
    expect(provider).toBeDefined()
    expect(provider?.displayName).toBe('AST Relay')
    expect(provider?.apiKeyEnv).toBe('RELAYROUTER_API_KEY')
    expect(provider?.api).toBe('openai-completions')
    expect(provider?.baseURL).toBe('https://relay.example/api/v1')
    expect(provider?.timeoutMs).toBe(45_000)
    expect(provider?.streamIdleTimeoutMs).toBe(90_000)
    expect(provider?.compat.supportsDeveloperRole).toBe(false)
    expect(provider?.retryPolicy).toEqual({ mode: 'normal', maxRetries: 3 })
    expect(provider?.models.map((model) => model.id)).toEqual(['default-model', 'cfo-model', 'cto-model'])
    expect(provider?.models.find((model) => model.id === 'cfo-model')).toEqual({
      id: 'cfo-model',
      name: 'CFO Model',
      contextWindow: 200_000,
      maxTokens: 16_384,
      reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    })
    expect(provider?.models.find((model) => model.id === 'default-model')).toEqual({
      id: 'default-model',
      name: 'default-model',
      contextWindow: 128_000,
      maxTokens: 8_192,
      reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    })
    expect(JSON.stringify(patch)).not.toContain(SECRET_KEY)
    expect(JSON.stringify(patch)).not.toMatch(/"apiKey"\s*:/)

    // Already /v1 baseURL is not doubled; custom route and retry cap respected.
    const custom = buildPiAiProviderPatch(
      {
        ...baseModelConfig,
        baseURL: 'https://relay.example/v1',
        retry: { mode: 'always', maxRetries: 9 },
      },
      'custom-route',
    )
    const customProvider = custom.config.providers['custom-route']
    expect(customProvider?.baseURL).toBe('https://relay.example/v1')
    expect(customProvider?.retryPolicy).toEqual({ mode: 'always', maxRetries: 3 })
    expect(normalizeDshBaseUrl('https://relay.example/v1/')).toBe('https://relay.example/v1')

    expect(() => buildPiAiProviderPatch(baseModelConfig, 'Bad_Route')).toThrowError(
      expect.objectContaining({ code: AST_MODEL_CONFIG_CODES.AST_CONFIG_INVALID }),
    )
    // A plaintext key smuggled into the config object is rejected and not echoed.
    let secretError: unknown
    try {
      buildPiAiProviderPatch({ ...baseModelConfig, apiKey: 'sk-smuggled-secret-999999' } as AstModelConfig)
    } catch (error) {
      secretError = error
    }
    expect(secretError).toBeInstanceOf(AstModelConfigError)
    expect((secretError as AstModelConfigError).code).toBe(AST_MODEL_CONFIG_CODES.AST_CONFIG_PLAINTEXT_SECRET)
    expect((secretError as AstModelConfigError).message).not.toContain('sk-smuggled-secret-999999')
  })

  it('renders YAML patches for dsh --patch without key values', () => {
    const yaml = renderPiAiProviderPatch(baseModelConfig)
    expect(yaml).toContain('id: "llm-pi-ai"')
    expect(yaml).toContain('ast-relay:')
    expect(yaml).toContain('apiKeyEnv: "RELAYROUTER_API_KEY"')
    expect(yaml).toContain('api: "openai-completions"')
    expect(yaml).toContain('baseURL: "https://relay.example/api/v1"')
    expect(yaml).toContain('supportsDeveloperRole: false')
    expect(yaml).toContain('retryPolicy:')
    expect(yaml).toContain('pending real-relay verification')
    expect(yaml).not.toContain(SECRET_KEY)
    expect(yaml).not.toMatch(/^\s*apiKey\s*:/m)

    const rolePatch = buildRoleModelPatch('cfo', baseModelConfig)
    expect(rolePatch).toContain('id: "agent-preset-registry"')
    expect(rolePatch).toContain('default: "ast-cfo"')
    expect(rolePatch).toContain('id: "llm-pi-ai"')
    expect(rolePatch).toContain('ast-relay:')
    expect(rolePatch).not.toContain(SECRET_KEY)
    expect(rolePatch).not.toMatch(/^\s*apiKey\s*:/m)
  })
})

function createConfigFile(root: string, filename: string, value: unknown): string {
  const path = join(root, filename)
  writeFileSync(path, `${JSON.stringify(value)}\n`, 'utf8')
  return path
}

// ===========================================================================
// session
// ===========================================================================

describe('dsh session (T3.6)', () => {
  it('preserves an explicit AST_AGI_ROOT/AST_MANIFEST_PATH override for the child env', () => {
    const root = tempRoot()
    const fake = makeFakeSpawn(happyHandler({ shutdownCount: 0 }))
    const handle = spawnDshRoleProcess(
      baseSessionOptions(root, fake.spawnImpl, {
        env: {
          RELAYROUTER_API_KEY: SECRET_KEY,
          AST_AGI_ROOT: '/custom/agi-root',
          AST_MANIFEST_PATH: '/custom/runtime-manifest.json',
        },
      }),
    )
    try {
      expect(fake.records[0]?.options.env.AST_AGI_ROOT).toBe('/custom/agi-root')
      expect(fake.records[0]?.options.env.AST_MANIFEST_PATH).toBe('/custom/runtime-manifest.json')
    } finally {
      handle.cleanup()
    }
  })

  it('spawns an isolated role process, handshakes before prompting, streams events and cleans up', async () => {
    const root = tempRoot()
    const state: { promptParams?: Record<string, unknown> | undefined; waitParams?: Record<string, unknown> | undefined; shutdownCount: number } =
      { shutdownCount: 0 }
    const fake = makeFakeSpawn(happyHandler(state))
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    const events: DshSessionEvent[] = []
    const eventPump = (async () => {
      for await (const event of session.events()) events.push(event)
    })()

    await session.start()
    const patchPath = session.patchPath
    expect(patchPath).toBeDefined()
    expect(session.dshHome).toBeDefined()
    expect(session.dshHome?.startsWith(tmpdir())).toBe(true)
    expect(session.dshHome).not.toBe(join(process.env.HOME ?? '', '.dsh'))
    const patchText = readFileSync(patchPath as string, 'utf8')
    expect(patchText).toContain('default: "ast-cfo"')
    expect(patchText).toContain('ast-relay:')
    expect(patchText).toContain('apiKeyEnv: "RELAYROUTER_API_KEY"')
    expect(patchText).not.toContain(SECRET_KEY)

    expect(fake.records).toHaveLength(1)
    const record = fake.records[0]
    expect(record?.command).toBe('/fake/bin/dsh')
    expect(record?.args).toEqual(['--profile', 'ast-conductor', '--patch', patchPath])
    expect(record?.options.cwd).toBe(resolve(root))
    expect(record?.options.env.DSH_HOME).toBe(session.dshHome)
    expect(record?.options.env.DSH_AGENTS_HOME?.startsWith(tmpdir())).toBe(true)
    expect(record?.options.env.DSH_TELEMETRY_DISABLED).toBe('1')
    expect(record?.options.env.AST_AGI_ROOT).toBe(resolve(runtimeRoot, '..', '..'))
    expect(record?.options.env.AST_MANIFEST_PATH).toBe(
      join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'),
    )

    const initialize = fake.child.messages.find((message) => message.method === 'initialize')
    expect(initialize?.params).toEqual({
      cwd: resolve(root),
      provider: 'ast-relay',
      model: 'cfo-model',
      approvalRequests: false,
      capabilities: { userQuestions: false },
    })
    const task = makeTask('task-happy')
    const result = await session.prompt(task, { timeoutMs: 5000 })
    // Handshake happened before any prompt was sent.
    expect(fake.child.messages.findIndex((message) => message.method === 'initialize')).toBeGreaterThanOrEqual(0)
    expect(fake.child.messages.findIndex((message) => message.method === 'initialize')).toBeLessThan(
      fake.child.messages.findIndex((message) => message.method === 'session/prompt'),
    )
    expect(result).toEqual({
      status: 'completed',
      text: 'Hello world',
      messageId: 'msg-1',
      artifacts: [{ name: 'report.md', path: '/tmp/out/report.md', description: 'Budget report' }],
    })
    const promptParams = state.promptParams
    expect(typeof promptParams?.sessionId).toBe('string')
    const blocks = promptParams?.contentBlocks as Array<{ type: string; text: string }>
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.type).toBe('text')
    expect(blocks[0]?.text).toContain('# Task task-happy')
    expect(blocks[0]?.text).toContain('Goal for task-happy')
    expect(blocks[0]?.text).toContain('financial-analyst')
    expect(blocks[0]?.text).toContain('report exists')
    expect(state.waitParams?.sessionId).toBe(promptParams?.sessionId)

    await session.close()
    await session.close()
    await eventPump
    expect(state.shutdownCount).toBe(1)
    expect(session.currentState).toBe('closed')
    expect(existsSync(patchPath as string)).toBe(false)
    expect(existsSync(session.dshHome as string)).toBe(false)

    expect(events.some((event) => event.type === 'status' && event.state === 'queued')).toBe(true)
    expect(events.some((event) => event.type === 'status' && event.state === 'running')).toBe(true)
    expect(events.some((event) => event.type === 'status' && event.state === 'completed')).toBe(true)
    expect(events.filter((event) => event.type === 'text').map((event) => (event.type === 'text' ? event.text : ''))).toEqual([
      'Hello world',
    ])
    const tools = events.filter((event) => event.type === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ name: 'bash', phase: 'start', input: { command: 'ls' } })
    expect(tools[1]).toMatchObject({ name: 'bash', phase: 'end', output: 'file.txt' })
    expect(events.find((event) => event.type === 'artifact')).toEqual({
      type: 'artifact',
      name: 'report.md',
      path: '/tmp/out/report.md',
      description: 'Budget report',
    })

    // Everything written to child stdin is a single-line JSON-RPC message.
    for (const chunk of fake.child.writes) {
      expect(chunk.endsWith('\n')).toBe(true)
      for (const line of chunk.slice(0, -1).split('\n')) {
        const parsed = JSON.parse(line) as { jsonrpc?: string; id?: number; method?: string }
        expect(parsed.jsonrpc).toBe('2.0')
        expect(parsed.id).toBeTypeOf('number')
        expect(typeof parsed.method).toBe('string')
      }
    }
  })

  it('passes reasoningEffort on initialize and emits usage/context plus governor.review artifact events', async () => {
    const root = tempRoot()
    let initializeParams: Record<string, unknown> | undefined
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        initializeParams = message.params as Record<string, unknown>
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/prompt') {
        const sessionId = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: 'msg-1' })
        child.sendSessionEvent(sessionId, {
          type: 'request/context',
          seq: 1,
          time: 1,
          data: { provider: 'ast-relay', model: 'cfo-model', contextWindow: 200000 },
        })
        child.sendSessionEvent(sessionId, {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: '工作完成' }] },
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, totalTokens: 1150 },
            stream: [],
          },
        })
        child.sendSessionEvent(sessionId, {
          type: 'tool/call',
          seq: 3,
          time: 3,
          data: { turn: 1, step: 1, callId: 'call-g', name: 'governor_review', arguments: '{}' },
        })
        child.sendSessionEvent(sessionId, {
          type: 'tool/result',
          seq: 4,
          time: 4,
          data: {
            turn: 1,
            step: 1,
            message: {
              role: 'tool',
              toolCallId: 'call-g',
              content: [{ type: 'text', text: '{"decision":"approve"}' }],
            },
          },
        })
        child.sendSessionEvent(sessionId, {
          type: 'turn/end',
          seq: 5,
          time: 5,
          data: { turn: 1, reason: { kind: 'completed' } },
        })
        return
      }
      if (message.method === 'session/wait') {
        child.sendResponse(message.id as string | number, {})
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(
      baseSessionOptions(root, fake.spawnImpl, { reasoningEffort: 'high' }),
    )
    const events: DshSessionEvent[] = []
    const pump = (async () => {
      for await (const event of session.events()) events.push(event)
    })()
    await session.start()
    expect(initializeParams).toMatchObject({
      provider: 'ast-relay',
      model: 'cfo-model',
      reasoningEffort: 'high',
    })
    await session.prompt('复核', { timeoutMs: 5000 })
    await session.close()
    await pump
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'context', contextWindow: 200000, provider: 'ast-relay', model: 'cfo-model' },
        {
          type: 'usage',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 1150, cacheReadTokens: 1000 },
        },
        expect.objectContaining({ type: 'artifact', name: 'governor-review.json' }),
      ]),
    )
  })

  it('resumes a persisted session in initialize -> session/resume -> session/prompt order and keeps dshHome', async () => {
    const root = tempRoot()
    const persistentHome = join(root, 'persistent-dsh-home')
    mkdirSync(persistentHome, { recursive: true })
    writeFileSync(join(persistentHome, 'marker.txt'), 'keep', 'utf8')
    const sessionId = 'ast-cfo-persisted-1'
    const state: {
      resumeParams?: Record<string, unknown> | undefined
      promptParams?: Record<string, unknown> | undefined
      shutdownCount: number
    } = { shutdownCount: 0 }
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/resume') {
        state.resumeParams = message.params
        child.sendResponse(message.id as string | number, {})
        return
      }
      if (message.method === 'session/prompt') {
        state.promptParams = message.params
        const sid = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: 'msg-resume' })
        child.sendSessionEvent(sid, {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'resumed history' }] } },
        })
        child.sendSessionEvent(sid, {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        })
        return
      }
      if (message.method === 'session/wait') {
        child.sendResponse(message.id as string | number, {})
        return
      }
      if (message.method === 'shutdown') {
        state.shutdownCount += 1
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(
      baseSessionOptions(root, fake.spawnImpl, {
        dshHome: persistentHome,
        sessionId,
        resume: true,
      }),
    )
    await session.start()
    expect(fake.child.messages.map((message) => message.method)).toEqual(['initialize', 'session/resume'])
    expect(state.resumeParams).toEqual({ sessionId })
    expect(session.sessionId).toBe(sessionId)

    const result = await session.prompt('what did I say?', { timeoutMs: 5000 })
    expect(result).toEqual({ status: 'completed', text: 'resumed history', messageId: 'msg-resume' })
    const methods = fake.child.messages.map((message) => message.method)
    expect(methods.indexOf('initialize')).toBeGreaterThanOrEqual(0)
    expect(methods.indexOf('initialize')).toBeLessThan(methods.indexOf('session/resume'))
    expect(methods.indexOf('session/resume')).toBeLessThan(methods.indexOf('session/prompt'))
    expect(state.promptParams?.sessionId).toBe(sessionId)

    const record = fake.records[0]
    expect(record?.options.env.DSH_HOME).toBe(persistentHome)
    expect(record?.options.env.DSH_AGENTS_HOME).toBe(join(persistentHome, 'agents-home'))
    expect(existsSync(join(persistentHome, 'agents-home'))).toBe(true)
    const patchPath = record?.args[3]
    expect(patchPath).toBeDefined()

    await session.close()
    expect(state.shutdownCount).toBe(1)
    // Only the temp launch patch is removed; the persistent home is preserved.
    expect(existsSync(patchPath as string)).toBe(false)
    expect(readFileSync(join(persistentHome, 'marker.txt'), 'utf8')).toBe('keep')
  })

  it('fails loud on session/resume failure without silently creating a new session', async () => {
    const root = tempRoot()
    const persistentHome = join(root, 'dsh-home')
    mkdirSync(persistentHome, { recursive: true })
    const sessionId = 'ast-cfo-missing-1'
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/resume') {
        child.sendRpcError(message.id as string | number, -32603, `session "${sessionId}" not found`)
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(
      baseSessionOptions(root, fake.spawnImpl, { dshHome: persistentHome, sessionId, resume: true }),
    )
    let caught: unknown
    try {
      await session.start()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DshSessionError)
    const resumeError = caught as DshSessionError
    expect(resumeError.code).toBe(DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED)
    expect(resumeError.message).toContain('会话无法恢复')
    expect(resumeError.message).toContain(sessionId)
    expect(resumeError.message).toContain('not found')
    expect(resumeError.message).toContain('/new')
    expect(resumeError.details).toMatchObject({
      sessionId,
      resume: true,
      rpcCode: -32603,
      causeCode: DSH_SESSION_ERROR_CODES.AST_DSH_RPC_ERROR,
    })

    // Never falls back to session/prompt (which would create reusing the id) or a new id.
    expect(fake.child.messages.some((message) => message.method === 'session/prompt')).toBe(false)
    expect(fake.child.messages.filter((message) => message.method === 'session/resume')).toHaveLength(1)
    await expect(session.prompt('hello', { timeoutMs: 5000 })).rejects.toMatchObject({
      code: DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED,
    })

    await session.close()
    const events = await drainEvents(session.events())
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_RESUME_FAILED')).toBe(true)
    expect(events.some((event) => event.type === 'status' && event.state === 'failed')).toBe(true)
  })

  it('requires an explicit sessionId and persistent dshHome when resume is enabled', () => {
    const root = tempRoot()
    const fake = makeFakeSpawn()
    expect(() =>
      spawnDshRoleProcess(baseSessionOptions(root, fake.spawnImpl, { resume: true, sessionId: 'ast-cfo-x' })),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))
    expect(() =>
      spawnDshRoleProcess(baseSessionOptions(root, fake.spawnImpl, { resume: true, dshHome: root })),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))
  })

  it('appends per-session extra patches and a coordinator-only ast_delegate MCP launch patch', () => {
    const root = tempRoot()
    const fake = makeFakeSpawn()
    const extraFile = join(root, 'extra-file.patch.yml')
    writeFileSync(extraFile, '- id: extra-file\n  config: {}\n', 'utf8')
    const token = 'delegate-secret-token-value'
    const handle = spawnDshRoleProcess(
      baseSessionOptions(root, fake.spawnImpl, {
        roleId: 'ceo',
        sessionId: 'ast-ceo-mcp-1',
        extraPatches: ['- id: extra-inline\n  config: {}\n'],
        extraPatchFiles: [extraFile],
        delegateMcp: {
          url: 'http://127.0.0.1:9123/mcp',
          toolCallTimeoutMs: 420_000,
          childRunTimeoutMs: 300_000,
        },
        env: { RELAYROUTER_API_KEY: SECRET_KEY, AST_DELEGATE_TOKEN: token },
      }),
    )
    try {
      const record = fake.records.at(-1)
      const args = [...(record?.args ?? [])]
      expect(args.slice(0, 2)).toEqual(['--profile', 'ast-conductor'])
      const patchPaths = args.filter((_, index) => args[index - 1] === '--patch')
      expect(patchPaths).toHaveLength(4)
      expect(readFileSync(patchPaths[0] as string, 'utf8')).toContain('default: "ast-ceo"')

      const mcpPatch = readFileSync(patchPaths[1] as string, 'utf8')
      expect(mcpPatch).toContain('id: "preset-ast-ceo"')
      expect(mcpPatch).toContain('id: "compaction"')
      expect(mcpPatch).toContain('id: "ast-delegate-mcp"')
      expect(mcpPatch).toContain('name: "@deepseek-ai/dsh-mcp-client"')
      expect(mcpPatch).toContain('- "credentials"')
      expect(mcpPatch).toContain('serverName: "ast_delegate"')
      expect(mcpPatch).toContain('transport: "streamable-http"')
      expect(mcpPatch).toContain('url: "http://127.0.0.1:9123/mcp"')
      expect(mcpPatch).toContain('Authorization: "Bearer ${credential:AST_DELEGATE_TOKEN}"')
      expect(mcpPatch).toContain('expandTemplates: true')
      expect(mcpPatch).toContain('toolCallTimeoutMs: 420000')
      expect(mcpPatch).toContain('failOnStartupError: true')
      expect(mcpPatch).toContain('enabled: false')
      expect(mcpPatch).not.toContain('@deepseek-ai/dsh-tool-subagent')
      // The token is passed via child env only; never written into the patch.
      expect(mcpPatch).not.toContain(token)
      expect(record?.options.env.AST_DELEGATE_TOKEN).toBe(token)

      expect(readFileSync(patchPaths[2] as string, 'utf8')).toBe('- id: extra-file\n  config: {}\n')
      expect(readFileSync(patchPaths[3] as string, 'utf8')).toBe('- id: extra-inline\n  config: {}\n')
    } finally {
      handle.cleanup()
    }

    // Coordinator-only, token required, and timeout must exceed child run timeout.
    expect(() =>
      spawnDshRoleProcess(
        baseSessionOptions(root, fake.spawnImpl, {
          roleId: 'cfo',
          delegateMcp: { url: 'http://127.0.0.1:9123/mcp' },
          env: { RELAYROUTER_API_KEY: SECRET_KEY, AST_DELEGATE_TOKEN: token },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))
    expect(() =>
      spawnDshRoleProcess(
        baseSessionOptions(root, fake.spawnImpl, {
          roleId: 'ceo',
          delegateMcp: { url: 'http://127.0.0.1:9123/mcp' },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))
    expect(() =>
      spawnDshRoleProcess(
        baseSessionOptions(root, fake.spawnImpl, {
          roleId: 'ceo',
          delegateMcp: { url: 'http://127.0.0.1:9123/mcp', toolCallTimeoutMs: 300_000, childRunTimeoutMs: 300_000 },
          env: { RELAYROUTER_API_KEY: SECRET_KEY, AST_DELEGATE_TOKEN: token },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))

    // URL/token can come from env (AST_DELEGATE_URL + delegateMcp.env); default timeout is 10 minutes.
    const envUrlHandle = spawnDshRoleProcess(
      baseSessionOptions(root, fake.spawnImpl, {
        roleId: 'ceo',
        delegateMcp: {
          env: { AST_DELEGATE_TOKEN: token },
        },
        env: {
          RELAYROUTER_API_KEY: SECRET_KEY,
          AST_DELEGATE_URL: 'http://127.0.0.1:5555/mcp',
        },
      }),
    )
    try {
      const record = fake.records.at(-1)
      const args = [...(record?.args ?? [])]
      const patchPaths = args.filter((_, index) => args[index - 1] === '--patch')
      const mcpPatch = readFileSync(patchPaths[1] as string, 'utf8')
      expect(mcpPatch).toContain('url: "http://127.0.0.1:5555/mcp"')
      expect(mcpPatch).toContain('toolCallTimeoutMs: 86400000')
      expect(record?.options.env.AST_DELEGATE_TOKEN).toBe(token)
    } finally {
      envUrlHandle.cleanup()
    }

    expect(() =>
      spawnDshRoleProcess(baseSessionOptions(root, fake.spawnImpl, { extraPatchFiles: [join(root, 'missing.yml')] })),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID }))
  })

  it('keeps the reusable role prefix stable when run ids, task ids and inputs change', () => {
    const brief = '检查移动端首屏，仅本机验证。'.repeat(500)
    const task = makeTask('first', { goal: `作为主责，${brief}`, inputs: [
      { kind: 'text', description: '用户任务目标', content: brief },
      { kind: 'text', ref: 'prior', content: 'upstream evidence' },
    ] })
    const a = formatTaskPacket(task)
    const b = formatTaskPacket({ ...task, task_id: 'second', run_id: 'another', goal: 'new task', inputs: [] })
    const prefix = a.split('# Task first')[0]!
    expect(prefix).toContain('## Boundaries')
    expect(prefix).toContain('## Allowed skills')
    expect(b.startsWith(prefix)).toBe(true)
    expect(a.split(brief)).toHaveLength(2)
    expect(a).toContain('upstream evidence')
    expect(task.inputs[0]?.content).toBe(brief)
  })

  it('formats TaskPacket text deterministically', () => {
    const text = formatTaskPacket(makeTask('t-format'))
    expect(text).toContain('# Task t-format')
    expect(text).toContain('Role: cfo')
    expect(text).toContain('Run: run-1')
    expect(text).toContain('## Inputs')
    expect(text).toContain('budget 100')
    expect(text).toContain('## Allowed sources')
    expect(text).toContain('- vault')
    expect(text).toContain('## Required artifacts')
    expect(text).toContain('report.md (required) — budget report')
    expect(text).toContain('## Boundaries')
    expect(text).toContain('- stay within scope')
    expect(text).toContain('## Acceptance')
    expect(text).toContain('## Return format')
    expect(text).toContain('## Allowed skills')
    expect(text).toContain('- financial-analyst')
    expect(formatTaskPacket(makeTask('t-min', { skill_allowlist: undefined }))).not.toContain('## Allowed skills')
  })

  it('bridges approval/request outcomes (granted/rejected/cancelled) and status transitions', async () => {
    const root = tempRoot()
    const outcomes: string[] = []
    const approvalPromises: string[] = []
    let waitId: string | number | undefined
    let childRef: FakeChild | undefined

    const handler: DshApprovalHandler = async (request) => {
      approvalPromises.push(request.toolName)
      if (request.toolName === 'grant-tool') return 'granted'
      if (request.toolName === 'reject-tool') return 'rejected'
      return 'cancelled'
    }

    const chain = (message: RpcMessage, child: FakeChild): void => {
      childRef = child
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/prompt') {
        const sessionId = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: 'msg-approval' })
        child.sendServerRequest(101, 'approval/request', {
          sessionId,
          toolName: 'grant-tool',
          callId: 'c1',
          reason: 'write file',
        })
        return
      }
      if (message.method === 'session/wait') {
        waitId = message.id as string | number
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
        return
      }
      if (message.method === undefined && message.id !== undefined) {
        const result = message.result as { outcome?: string } | undefined
        outcomes.push(result?.outcome ?? 'missing')
        if (message.id === 101) {
          child.sendServerRequest(102, 'approval/request', {
            sessionId: 'ast-cfo-x',
            toolName: 'reject-tool',
          })
        } else if (message.id === 102) {
          child.sendServerRequest(103, 'approval/request', {
            sessionId: 'ast-cfo-x',
            toolName: 'cancel-tool',
          })
        } else if (message.id === 103) {
          const sessionId = String(
            (child.messages.find((m) => m.method === 'session/prompt')?.params?.sessionId as string | undefined) ?? '',
          )
          child.sendSessionEvent(sessionId, {
            type: 'turn/end',
            seq: 1,
            time: 1,
            data: { turn: 1, reason: { kind: 'completed' } },
          })
          if (waitId !== undefined) child.sendResponse(waitId, {})
        }
      }
    }

    const fake = makeFakeSpawn(chain)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl, { approvalHandler: handler }))
    await session.start()
    expect(fake.child.messages.find((m) => m.method === 'initialize')?.params?.approvalRequests).toBe(true)
    const result = await session.prompt('do work', { timeoutMs: 5000 })
    expect(result.status).toBe('completed')
    await session.close()
    const events = await drainEvents(session.events())

    expect(approvalPromises).toEqual(['grant-tool', 'reject-tool', 'cancel-tool'])
    expect(outcomes).toEqual(['allowed-once', 'rejected', 'cancelled'])
    expect(events.some((event) => event.type === 'status' && event.state === 'waiting_approval')).toBe(true)
    expect(childRef).toBe(fake.child)
  })

  it('fails closed without an approval handler (no approval channel, rejected if asked)', async () => {
    const root = tempRoot()
    let waitId: string | number | undefined
    let approvalOutcome: string | undefined
    const handler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/prompt') {
        child.sendResponse(message.id as string | number, { messageId: 'msg-failclosed' })
        child.sendServerRequest(500, 'approval/request', { sessionId: 's', toolName: 'bash' })
        return
      }
      if (message.method === 'session/wait') {
        waitId = message.id as string | number
        if (approvalOutcome !== undefined) child.sendResponse(waitId, {})
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
        return
      }
      if (message.method === undefined && message.id === 500) {
        approvalOutcome = (message.result as { outcome?: string } | undefined)?.outcome
        if (waitId !== undefined) child.sendResponse(waitId, {})
      }
    }
    const fake = makeFakeSpawn(handler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    await session.start()
    expect(fake.child.messages.find((m) => m.method === 'initialize')?.params?.approvalRequests).toBe(false)
    const result = await session.prompt('needs approval', { timeoutMs: 5000 })
    expect(result.status).toBe('completed')
    expect(approvalOutcome).toBe('rejected')
    await session.close()
  })

  it('fails loud on prompt timeout and emits an error event', async () => {
    const root = tempRoot()
    const handler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        child.sendResponse(message.id as string | number, { messageId: 'msg-timeout' })
      } else if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
      // session/wait intentionally never responds
    }
    const fake = makeFakeSpawn(handler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl, { killTimeoutMs: 20 }))
    let caught: unknown
    try {
      await session.prompt('hang forever', { timeoutMs: 60 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DshSessionError)
    expect((caught as DshSessionError).code).toBe(DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT)
    await session.close()
    const events = await drainEvents(session.events())
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_TIMEOUT')).toBe(true)
    expect(events.some((event) => event.type === 'status' && event.state === 'failed')).toBe(true)
    expect(fake.child.killed.length).toBeGreaterThan(0)
  })

  it('cancels an active prompt, terminates the process, and is idempotent', async () => {
    const root = tempRoot()
    let waitReceived: (() => void) | undefined
    const waitSignal = new Promise<void>((resolveWait) => {
      waitReceived = resolveWait
    })
    const handler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        child.sendResponse(message.id as string | number, { messageId: 'msg-cancel' })
      } else if (message.method === 'session/wait') {
        waitReceived?.()
      } else if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    }
    const fake = makeFakeSpawn(handler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    const promptPromise = session.prompt('long task', { timeoutMs: 5000 }).catch((error: unknown) => error)
    await waitSignal
    await session.cancel('user abort')
    const error = await promptPromise
    expect(error).toBeInstanceOf(DshSessionError)
    expect((error as DshSessionError).code).toBe(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED)
    expect(fake.child.killed.length).toBeGreaterThan(0)
    await session.cancel('again')
    await session.close()
    const events = await drainEvents(session.events())
    expect(events.some((event) => event.type === 'status' && event.state === 'cancelled')).toBe(true)
    expect(existsSync(session.dshHome as string)).toBe(false)
  })

  it('collects stderr diagnostics redacted and never leaks keys in exit errors', async () => {
    const root = tempRoot()
    let waitId: string | number | undefined
    const handler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        child.sendResponse(message.id as string | number, { messageId: 'msg-exit' })
        child.stderr.write(`fatal: relay rejected key ${SECRET_KEY} (Bearer ${SECRET_KEY})\n`)
      } else if (message.method === 'session/wait') {
        waitId = message.id as string | number
        child.emitExit(2, null)
      }
    }
    const fake = makeFakeSpawn(handler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    let caught: unknown
    try {
      await session.prompt('crash', { timeoutMs: 5000 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DshSessionError)
    expect((caught as DshSessionError).code).toBe(DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED)
    expect(JSON.stringify((caught as DshSessionError).details)).not.toContain(SECRET_KEY)
    expect(session.stderr).not.toContain(SECRET_KEY)
    expect(session.stderr).toContain('[redacted]')
    await session.close()
    const events = await drainEvents(session.events())
    expect(JSON.stringify(events)).not.toContain(SECRET_KEY)
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_PROCESS_EXITED')).toBe(true)
    expect(events.some((event) => event.type === 'status' && event.state === 'failed')).toBe(true)
    expect(waitId).toBeDefined()
  })

  it('fails loud on non-JSON stdout and on invalid initialize responses', async () => {
    const root = tempRoot()
    const nonJsonHandler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        child.sendRaw('this is not json-rpc\n')
      } else if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    }
    const fake = makeFakeSpawn(nonJsonHandler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    let caught: unknown
    try {
      await session.prompt('prompt', { timeoutMs: 2000 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DshSessionError)
    expect((caught as DshSessionError).code).toBe(DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR)
    await session.close()
    const events = await drainEvents(session.events())
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_PROTOCOL_ERROR')).toBe(true)

    const badInitFake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') child.sendResponse(message.id as string | number, { nope: true })
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const badInitSession = new DshSession(baseSessionOptions(root, badInitFake.spawnImpl))
    await expect(badInitSession.start()).rejects.toMatchObject({
      code: DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
    })
    await badInitSession.close()
  })

  it('validates manifest role, missing dsh binary, and version mismatch fail loud', async () => {
    const root = tempRoot()
    const fake = makeFakeSpawn()
    expect(() =>
      spawnDshRoleProcess(baseSessionOptions(root, fake.spawnImpl, { roleId: 'unknown-role' })),
    ).toThrowError(expect.objectContaining({ code: DSH_SESSION_ERROR_CODES.AST_DSH_UNKNOWN_ROLE }))

    // Real dsh is used here because no spawnImpl is injected: the version probe must fail loud.
    const missingRealSession = new DshSession({
      dshBin: join(root, 'no-such-dsh'),
      profile: PROFILE_NAME,
      roleId: 'cfo',
      manifest,
      workspace: root,
      modelConfig: baseModelConfig,
      env: { RELAYROUTER_API_KEY: SECRET_KEY },
    })
    await expect(missingRealSession.start()).rejects.toMatchObject({
      code: DSH_SESSION_ERROR_CODES.AST_DSH_MISSING,
    })
    const missingEvents = await drainEvents(missingRealSession.events())
    expect(missingEvents.some((event) => event.type === 'error' && event.code === 'AST_DSH_MISSING')).toBe(true)

    const badBin = join(root, 'bad-dsh')
    writeFileSync(badBin, '#!/bin/sh\necho 0.2.1-rc.3\n', 'utf8')
    chmodSync(badBin, 0o755)
    const mismatchSession = new DshSession({
      dshBin: badBin,
      profile: PROFILE_NAME,
      roleId: 'cfo',
      manifest,
      workspace: root,
      modelConfig: baseModelConfig,
    })
    await expect(mismatchSession.start()).rejects.toMatchObject({
      code: DSH_SESSION_ERROR_CODES.AST_DSH_VERSION_MISMATCH,
    })
  })

  it('maps in-process subagent notifications to delegation events', async () => {
    const root = tempRoot()
    let sessionId = ''
    const handler = (message: RpcMessage, child: FakeChild): void => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        sessionId = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: 'msg-delegate' })
        child.sendNotification('subagent.started', { parentSessionId: sessionId, childSessionId: 'child-1' })
        child.sendSessionEvent('child-1', { type: 'agent-preset/selected', seq: 1, time: 1, data: { agentPreset: 'ast-cto' } })
        child.sendNotification('subagent.finished', {
          provider: 'spawn',
          agentId: 'child-1',
          parentSessionId: sessionId,
          childSessionId: 'child-1',
          status: 'ok',
          stopReason: 'completed',
          lastAssistantMessage: [{ type: 'text', text: 'child finished' }],
        })
        child.sendSessionEvent(sessionId, {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'delegated' }] } },
        })
        child.sendSessionEvent(sessionId, {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 1, reason: { kind: 'completed' } },
        })
      } else if (message.method === 'session/wait') {
        child.sendResponse(message.id as string | number, {})
      } else if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    }
    const fake = makeFakeSpawn(handler)
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    const result = await session.prompt('delegate task', { timeoutMs: 5000 })
    expect(result.text).toBe('delegated')
    await session.close()
    const events = await drainEvents(session.events())
    const delegation = events.find((event) => event.type === 'delegation')
    expect(delegation).toEqual({
      type: 'delegation',
      toRole: 'cto',
      taskId: 'child-1',
      childSessionId: 'child-1',
      summary: 'child finished',
    })
  })

  it.skipIf(realDsh === null)(
    'real dsh smoke: version, --dump-config, and isolated session boot without model requests',
    async () => {
    if (realDsh === null) return
    expect(realDsh.version).toBe(DSH_EXPECTED_VERSION)
    const root = tempRoot('ast-dsh-smoke-')
    const dshHome = join(root, 'dsh-home')
    const init = initProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir: join(runtimeRoot, 'packages', 'runtime-dsh') })
    expect(init.ok).toBe(true)
    const patchPath = join(root, 'role-cfo.patch.yml')
    writeFileSync(patchPath, buildRoleModelPatch('cfo', baseModelConfig), 'utf8')
    const dump = spawnSync(
      realDsh.bin,
      ['--profile', PROFILE_NAME, '--patch', patchPath, '--dump-config'],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          DSH_AGENTS_HOME: join(root, 'agents-home'),
          DSH_TELEMETRY_DISABLED: '1',
        },
      },
    )
    expect(dump.status).toBe(0)
    expect(dump.stdout).toContain('ast-relay')
    expect(dump.stdout).toContain('apiKeyEnv: RELAYROUTER_API_KEY')
    expect(dump.stdout).toContain('baseURL: https://relay.example/api/v1')
    expect(dump.stdout).toContain('default: ast-cfo')
    expect(dump.stdout).toContain('preset-ast-cfo')
    expect(dump.stdout).not.toContain(SECRET_KEY)
    expect(dump.stdout).not.toMatch(/^\s*apiKey\s*:/m)

    // Boot the real SDK runtime with the generated patch and shut it down before
    // any prompt: no real model/relay request is made.
    const session = new DshSession({
      dshBin: realDsh.bin,
      profile: PROFILE_NAME,
      roleId: 'cfo',
      manifest,
      dshHome,
      workspace: root,
      modelConfig: baseModelConfig,
      env: { RELAYROUTER_API_KEY: 'dummy-key-not-used' },
      initializeTimeoutMs: 30_000,
      closeTimeoutMs: 5000,
      killTimeoutMs: 2000,
    })
    await session.start()
    expect(session.patchPath).toBeDefined()
    await session.close()
    const events = await drainEvents(session.events())
    expect(events.some((event) => event.type === 'status' && event.state === 'running')).toBe(true)
    expect(session.stderr).not.toContain('dummy-key-not-used')
  },
  )

  it('declares an explicit session model in the generated provider patch', () => {
    const root = tempRoot()
    const fake = makeFakeSpawn()
    const handle = spawnDshRoleProcess(
      baseSessionOptions(root, fake.spawnImpl, { model: 'relay-extra-model' }),
    )
    try {
      const patch = readFileSync(handle.patchPath, 'utf8')
      expect(patch).toContain('relay-extra-model')
    } finally {
      handle.cleanup()
    }
  })

  it('applies a non-default permissionMode with the native /permission query after initialize', async () => {
    const root = tempRoot()
    let queryParams: Record<string, unknown> | undefined
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/query') {
        queryParams = message.params
        child.sendResponse(message.id as string | number, { kind: 'command', execution: {} })
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(
      baseSessionOptions(root, fake.spawnImpl, { permissionMode: 'read-only' }),
    )
    await session.start()
    expect(queryParams).toEqual({
      sessionId: session.sessionId,
      contentBlocks: [{ type: 'text', text: '/permission read-only' }],
    })
    const methods = fake.child.messages.map((message) => message.method)
    expect(methods.indexOf('session/query')).toBeGreaterThan(methods.indexOf('initialize'))
    await session.close()
  })

  it('resume passes permissionMode and steer queues a follow-up session/prompt while active', async () => {
    const root = tempRoot()
    let resumeParams: Record<string, unknown> | undefined
    const resumes = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/resume') {
        resumeParams = message.params
        child.sendResponse(message.id as string | number, {})
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const resumed = new DshSession(
      baseSessionOptions(root, resumes.spawnImpl, {
        dshHome: root,
        sessionId: 'ast-cfo-resume',
        resume: true,
        permissionMode: 'danger-full-access',
      }),
    )
    await resumed.start()
    expect(resumeParams).toEqual({ sessionId: 'ast-cfo-resume', permissionMode: 'danger-full-access' })
    await resumed.close()

    const steerRoot = tempRoot()
    const promptParams: Record<string, unknown>[] = []
    let resolveWait: (() => void) | undefined
    const steered = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/prompt') {
        promptParams.push(message.params as Record<string, unknown>)
        const sessionId = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: `m-${promptParams.length}` })
        if (promptParams.length === 1) {
          child.sendSessionEvent(sessionId, {
            type: 'assistant/message',
            seq: 1,
            time: 1,
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一段' }] } },
          })
        }
        return
      }
      if (message.method === 'session/wait') {
        const sessionId = String(message.params?.sessionId ?? '')
        resolveWait = () => {
          child.sendNotification('session.status', { sessionId, status: 'idle' })
          child.sendResponse(message.id as string | number, {})
        }
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(baseSessionOptions(steerRoot, steered.spawnImpl))
    await session.start()
    const pending = session.prompt('第一轮', { timeoutMs: 5000 })
    for (let i = 0; i < 100 && resolveWait === undefined; i += 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 5))
    }
    expect(resolveWait).toBeDefined()
    const steerResult = await session.steer('追加：需要 CPO')
    expect(steerResult).toEqual({ messageId: 'm-2' })
    expect(promptParams[1]).toEqual({
      sessionId: session.sessionId,
      contentBlocks: [{ type: 'text', text: '追加：需要 CPO' }],
    })
    resolveWait!()
    await pending
    await session.close()
  })

  it('gets and sets the dsh session working directory through the SDK protocol', async () => {
    const root = tempRoot()
    let setParams: Record<string, unknown> | undefined
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
        return
      }
      if (message.method === 'session/working-directory/get') {
        child.sendResponse(message.id as string | number, { cwd: '/tmp/original-cwd' })
        return
      }
      if (message.method === 'session/working-directory/set') {
        setParams = message.params as Record<string, unknown>
        child.sendResponse(message.id as string | number, { cwd: (message.params as { path?: string })?.path ?? '' })
        return
      }
      if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const session = new DshSession(baseSessionOptions(root, fake.spawnImpl))
    await session.start()
    expect(await session.getWorkingDirectory()).toBe('/tmp/original-cwd')
    const target = join(root, 'next-workspace')
    expect(await session.setWorkingDirectory(target)).toBe(target)
    expect(setParams).toEqual({ sessionId: session.sessionId, path: target })
    await session.close()
  })
})

// ===========================================================================
// dsh executor
// ===========================================================================

interface MockSessionScript {
  events?: DshSessionEvent[]
  result?: DshPromptResult
  error?: Error
  waitForCancel?: boolean
}

class MockDshSession implements DshSessionLike {
  readonly sessionId: string
  readonly roleId: string
  patchPath: string | undefined = undefined
  startCalls = 0
  promptCalls: Array<{ input: TaskPacket | string; options: unknown }> = []
  cancels: Array<string | undefined> = []
  closeCalls = 0
  private readonly script: MockSessionScript
  private readonly queue = new ExecutorMockQueue()
  private cancelWaiter: ((reason: string | undefined) => void) | undefined
  private closed = false

  constructor(options: DshSessionOptions, script: MockSessionScript) {
    this.sessionId = options.sessionId ?? `mock-${options.roleId}-session`
    this.roleId = options.roleId
    this.script = script
  }

  async start(): Promise<void> {
    this.startCalls += 1
  }

  async prompt(input: TaskPacket | string, options?: unknown): Promise<DshPromptResult> {
    this.promptCalls.push({ input, options })
    for (const event of this.script.events ?? []) this.queue.push(event)
    if (this.script.waitForCancel === true) {
      return await new Promise<DshPromptResult>((_resolve, reject) => {
        this.cancelWaiter = (reason) => {
          reject(
            new DshSessionError(
              DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED,
              reason ?? 'cancelled',
            ),
          )
        }
      })
    }
    if (this.script.error !== undefined) throw this.script.error
    return this.script.result ?? { status: 'completed', text: 'ok' }
  }

  async cancel(reason?: string): Promise<void> {
    this.cancels.push(reason)
    this.queue.push({ type: 'status', state: 'cancelled', ...(reason !== undefined ? { message: reason } : {}) })
    this.cancelWaiter?.(reason)
    this.cancelWaiter = undefined
  }

  async close(): Promise<void> {
    this.closeCalls += 1
    if (!this.closed) {
      this.closed = true
      this.queue.close()
    }
  }

  events(): AsyncIterable<DshSessionEvent> {
    return this.queue
  }
}

class ExecutorMockQueue implements AsyncIterable<DshSessionEvent> {
  private readonly items: DshSessionEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<DshSessionEvent>) => void> = []
  private closed = false

  push(item: DshSessionEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<DshSessionEvent> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolveNext) => this.waiters.push(resolveNext))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

function executorOptions(
  root: string,
  overrides: Partial<ConstructorParameters<typeof DshExecutor>[0]> = {},
): ConstructorParameters<typeof DshExecutor>[0] {
  return {
    manifest,
    modelConfig: baseModelConfig,
    dshBin: '/fake/bin/dsh',
    env: { RELAYROUTER_API_KEY: SECRET_KEY },
    ...overrides,
  }
}

describe('dsh executor (T3.6)', () => {
  it('declares truthful capabilities and resolves per-role model + session options', async () => {
    const root = tempRoot()
    const factoryCalls: DshSessionOptions[] = []
    const executor = new DshExecutor(
      executorOptions(root, {
        sessionFactory: (options) => {
          factoryCalls.push(options)
          return new MockDshSession(options, {})
        },
      }),
    )
    expect(executor.id).toBe('dsh')
    expect(executor.capabilities).toEqual({
      streaming: true,
      cancel: true,
      resume: true,
      approval: false,
      tools: true,
      delegation: true,
      artifacts: true,
    })

    const withApproval = new DshExecutor(
      executorOptions(root, {
        approvalHandler: async () => 'granted' as const,
        sessionFactory: (options) => new MockDshSession(options, {}),
      }),
    )
    expect(withApproval.capabilities.approval).toBe(true)

    const task = makeTask('t-model', { role: 'cfo' })
    const session = await executor.createSession({ task, role: 'cfo', workspace: root })
    expect(session).toMatchObject({ taskId: 't-model', role: 'cfo' })
    expect(factoryCalls).toHaveLength(1)
    expect(factoryCalls[0]).toMatchObject({
      profile: PROFILE_NAME,
      roleId: 'cfo',
      workspace: root,
      modelConfig: baseModelConfig,
      model: 'cfo-model',
      manifest,
    })
    expect(factoryCalls[0]?.approvalHandler).toBeUndefined()

    const overridden = await executor.createSession({
      task: makeTask('t-override', { role: 'ceo' }),
      role: 'ceo',
      workspace: root,
      model: 'explicit-model',
    })
    expect(factoryCalls[1]?.model).toBe('explicit-model')
    expect(overridden.role).toBe('ceo')
    await executor.close(session)
    await executor.close(overridden)
  })

  it('forwards session events as ExecutorEvents in sequence order and returns artifacts', async () => {
    const root = tempRoot()
    const scriptEvents: DshSessionEvent[] = [
      { type: 'status', state: 'running' },
      { type: 'text', text: 'partial ' },
      { type: 'tool', name: 'bash', phase: 'start', input: { cmd: 'ls' } },
      { type: 'tool', name: 'bash', phase: 'end', output: 'file.txt' },
      { type: 'delegation', toRole: 'cto', taskId: 'child-1', summary: 'done' },
      { type: 'artifact', name: 'report.md', path: 'docs/report.md', description: 'report' },
      { type: 'status', state: 'completed' },
    ]
    const mockSessions: MockDshSession[] = []
    const executor = new DshExecutor(
      executorOptions(root, {
        sessionFactory: (options) => {
          const mock = new MockDshSession(options, {
            events: scriptEvents,
            result: {
              status: 'completed',
              text: 'final answer',
              messageId: 'm-1',
              artifacts: [{ name: 'report.md', path: 'docs/report.md', sha256: 'abc', description: 'report' }],
            },
          })
          mockSessions.push(mock)
          return mock
        },
      }),
    )
    const task = makeTask('t-events')
    const session = await executor.createSession({ task, role: 'cfo', workspace: root })
    const promptResult = await executor.prompt(session, 'rendered task prompt', { timeoutMs: 1000 })
    expect(promptResult).toEqual({
      status: 'completed',
      text: 'final answer',
      artifacts: [{ name: 'report.md', path: 'docs/report.md', sha256: 'abc', description: 'report' }],
    })
    expect(mockSessions[0]?.startCalls).toBe(1)
    expect(mockSessions[0]?.promptCalls[0]?.input).toBe('rendered task prompt')

    await executor.close(session)
    await executor.close(session)
    expect(mockSessions[0]?.closeCalls).toBe(1)
    const events = await drainExecutorEvents(executor.events(session))
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
    for (const event of events) {
      expect(event.sessionId).toBe(session.id)
      expect(event.taskId).toBe('t-events')
      expect(Number.isNaN(Date.parse(event.timestamp))).toBe(false)
    }
    expect(events.map((event) => event.type)).toEqual([
      'status',
      'text',
      'tool',
      'tool',
      'delegation',
      'artifact',
      'status',
    ])
    // The envelope's parent taskId wins over the delegation payload's child taskId (same field name).
    expect(events[4]).toMatchObject({ type: 'delegation', toRole: 'cto', taskId: 't-events', summary: 'done' })
    expect(events[5]).toMatchObject({ type: 'artifact', name: 'report.md', path: 'docs/report.md' })
  })

  it('maps dsh errors, enforces single prompt, and validates unknown sessions', async () => {
    const root = tempRoot()
    let activeMock: MockDshSession | undefined
    const executor = new DshExecutor(
      executorOptions(root, {
        sessionFactory: (options) => {
          activeMock = new MockDshSession(options, {
            error: new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT, 'dsh prompt timed out'),
          })
          return activeMock
        },
      }),
    )
    const session = await executor.createSession({ task: makeTask('t-err'), role: 'cfo', workspace: root })
    let caught: unknown
    try {
      await executor.prompt(session, 'task')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ExecutorAdapterError)
    expect((caught as ExecutorAdapterError).code).toBe(EXECUTOR_ERROR_CODES.TIMEOUT)
    expect((caught as ExecutorAdapterError).details?.dshCode).toBe('AST_DSH_TIMEOUT')
    await expect(executor.prompt(session, 'again')).rejects.toMatchObject({
      code: EXECUTOR_ERROR_CODES.INVALID_STATE,
    })
    await executor.close(session)

    const unknown = { id: 'missing', taskId: 'x', role: 'cfo', createdAt: new Date().toISOString() } as ExecutorSession
    await expect(executor.prompt(unknown, 'x')).rejects.toMatchObject({ code: EXECUTOR_ERROR_CODES.INVALID_SESSION })
    expect(() => executor.events(unknown)).toThrowError(expect.objectContaining({ code: EXECUTOR_ERROR_CODES.INVALID_SESSION }))
    await expect(executor.cancel(unknown)).rejects.toMatchObject({ code: EXECUTOR_ERROR_CODES.INVALID_SESSION })
    await expect(executor.close(unknown)).rejects.toMatchObject({ code: EXECUTOR_ERROR_CODES.INVALID_SESSION })
    expect(activeMock).toBeDefined()
  })

  it('cancels and closes idempotently through the executor', async () => {
    const root = tempRoot()
    let mock: MockDshSession | undefined
    const executor = new DshExecutor(
      executorOptions(root, {
        sessionFactory: (options) => {
          mock = new MockDshSession(options, { waitForCancel: true })
          return mock
        },
      }),
    )
    const session = await executor.createSession({ task: makeTask('t-cancel'), role: 'cfo', workspace: root })
    const promptPromise = executor.prompt(session, 'long task').catch((error: unknown) => error)
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
    await executor.cancel(session, 'stop')
    await executor.cancel(session, 'stop-again')
    const error = await promptPromise
    expect(error).toBeInstanceOf(ExecutorAdapterError)
    expect((error as ExecutorAdapterError).code).toBe(EXECUTOR_ERROR_CODES.CANCELLED)
    expect(mock?.cancels).toEqual(['stop', 'stop-again'])
    await executor.close(session)
    await executor.close(session)
    expect(mock?.closeCalls).toBe(1)
    const events = await drainExecutorEvents(executor.events(session))
    expect(events.some((event) => event.type === 'status' && event.state === 'cancelled')).toBe(true)
  })

  it('runs the full executor -> DshSession -> fake dsh process path and cleans up', async () => {
    const root = tempRoot()
    const state: { promptParams?: Record<string, unknown> | undefined; waitParams?: Record<string, unknown> | undefined; shutdownCount: number } =
      { shutdownCount: 0 }
    const fake = makeFakeSpawn(happyHandler(state))
    const executor = new DshExecutor(
      executorOptions(root, {
        spawnImpl: fake.spawnImpl,
        killTimeoutMs: 30,
        closeTimeoutMs: 300,
      }),
    )
    const task = makeTask('t-full', { role: 'cto' })
    const session = await executor.createSession({ task, role: 'cto', workspace: root })
    const eventPump = drainExecutorEvents(executor.events(session))
    const result = await executor.prompt(session, '', { timeoutMs: 5000 })
    expect(result.status).toBe('completed')
    expect(result.text).toBe('Hello world')
    expect(result.artifacts).toEqual([{ name: 'report.md', path: '/tmp/out/report.md', description: 'Budget report' }])
    const blocks = state.promptParams?.contentBlocks as Array<{ text: string }>
    expect(blocks[0]?.text).toContain('# Task t-full')
    expect(blocks[0]?.text).toContain('Goal for t-full')
    expect(fake.child.messages.find((m) => m.method === 'initialize')?.params).toMatchObject({
      provider: 'ast-relay',
      model: 'cto-model',
    })
    const patchPath = fake.records[0]?.args[3]
    expect(patchPath).toBeDefined()
    expect(readFileSync(patchPath as string, 'utf8')).toContain('default: "ast-cto"')
    expect(readFileSync(patchPath as string, 'utf8')).not.toContain(SECRET_KEY)
    await executor.close(session)
    const events = await eventPump
    expect(events.some((event) => event.type === 'tool' && event.phase === 'start')).toBe(true)
    expect(events.some((event) => event.type === 'artifact' && event.name === 'report.md')).toBe(true)
    expect(existsSync(patchPath as string)).toBe(false)
  })

  it('cancels a real DshSession through the executor and maps to AST_EXECUTOR_CANCELLED', async () => {
    const root = tempRoot()
    let waitReceived: (() => void) | undefined
    const waitSignal = new Promise<void>((resolveWait) => {
      waitReceived = resolveWait
    })
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        child.sendResponse(message.id as string | number, { messageId: 'msg-cancel' })
      } else if (message.method === 'session/wait') {
        waitReceived?.()
      }
    })
    const executor = new DshExecutor(
      executorOptions(root, { spawnImpl: fake.spawnImpl, killTimeoutMs: 20 }),
    )
    const session = await executor.createSession({ task: makeTask('t-real-cancel'), role: 'cfo', workspace: root })
    const eventPump = drainExecutorEvents(executor.events(session))
    const promptPromise = executor.prompt(session, 'work', { timeoutMs: 5000 }).catch((error: unknown) => error)
    await waitSignal
    await executor.cancel(session, 'abort task')
    const error = await promptPromise
    expect(error).toBeInstanceOf(ExecutorAdapterError)
    expect((error as ExecutorAdapterError).code).toBe(EXECUTOR_ERROR_CODES.CANCELLED)
    await executor.close(session)
    const events = await eventPump
    expect(events.some((event) => event.type === 'status' && event.state === 'cancelled')).toBe(true)
    expect(fake.child.killed.length).toBeGreaterThan(0)
  })

  it('reports failed task status when a dsh turn ends with an error', async () => {
    const root = tempRoot()
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/prompt') {
        const sessionId = String(message.params?.sessionId ?? '')
        child.sendResponse(message.id as string | number, { messageId: 'msg-turn-error' })
        child.sendSessionEvent(sessionId, {
          type: 'turn/end',
          seq: 1,
          time: 1,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'upstream 429' } } },
        })
      } else if (message.method === 'session/wait') {
        child.sendResponse(message.id as string | number, {})
      } else if (message.method === 'shutdown') {
        child.sendResponse(message.id as string | number, {})
        setTimeout(() => child.emitExit(0, null), 0)
      }
    })
    const executor = new DshExecutor(executorOptions(root, { spawnImpl: fake.spawnImpl, killTimeoutMs: 20 }))
    const session = await executor.createSession({ task: makeTask('t-turn-error'), role: 'cfo', workspace: root })
    const eventPump = drainExecutorEvents(executor.events(session))
    let caught: unknown
    try {
      await executor.prompt(session, 'work', { timeoutMs: 5000 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ExecutorAdapterError)
    expect((caught as ExecutorAdapterError).code).toBe(EXECUTOR_ERROR_CODES.FAILED)
    expect((caught as ExecutorAdapterError).details?.dshCode).toBe('AST_DSH_TURN_ERROR')
    await executor.close(session)
    const events = await eventPump
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_TURN_ERROR')).toBe(true)
  })

  it('forwards persistent dshHome, sessionId, resume and per-session extras to DshSession', async () => {
    const root = tempRoot()
    const factoryCalls: DshSessionOptions[] = []
    const executor = new DshExecutor(
      executorOptions(root, {
        resume: false,
        extraPatches: ['- id: base-extra\n  config: {}\n'],
        extraPatchFiles: ['/tmp/base.patch.yml'],
        sessionFactory: (options) => {
          factoryCalls.push(options)
          return new MockDshSession(options, {})
        },
      }),
    )
    const session = await executor.createSession({
      task: makeTask('t-resume-pass', { role: 'ceo' }),
      role: 'ceo',
      workspace: root,
      dshHome: join(root, 'persist-home'),
      sessionId: 'ast-ceo-persisted-9',
      resume: true,
      extraPatches: ['- id: session-extra\n  config: {}\n'],
      extraPatchFiles: ['/tmp/session.patch.yml'],
      agentsHome: join(root, 'agents-override'),
      delegateMcp: { url: 'http://127.0.0.1:7000/mcp', toolCallTimeoutMs: 900_000, childRunTimeoutMs: 300_000 },
    })
    expect(session.id).toBe('ast-ceo-persisted-9')
    expect(factoryCalls[0]).toMatchObject({
      dshHome: join(root, 'persist-home'),
      sessionId: 'ast-ceo-persisted-9',
      resume: true,
      extraPatches: ['- id: base-extra\n  config: {}\n', '- id: session-extra\n  config: {}\n'],
      extraPatchFiles: ['/tmp/base.patch.yml', '/tmp/session.patch.yml'],
      agentsHome: join(root, 'agents-override'),
      delegateMcp: { url: 'http://127.0.0.1:7000/mcp', toolCallTimeoutMs: 900_000, childRunTimeoutMs: 300_000 },
    })

    // Executor defaults apply when the session input omits them.
    await executor.createSession({
      task: makeTask('t-defaults', { role: 'cfo' }),
      role: 'cfo',
      workspace: root,
    })
    expect(factoryCalls[1]?.resume).toBe(false)
    expect(factoryCalls[1]?.extraPatches).toEqual(['- id: base-extra\n  config: {}\n'])
    expect(factoryCalls[1]?.sessionId).toBeUndefined()
    await executor.close(session)
  })

  it('maps session/resume failure through DshExecutor as AST_EXECUTOR_RESUME_FAILED', async () => {
    const root = tempRoot()
    const persistentHome = join(root, 'persist-home')
    mkdirSync(persistentHome, { recursive: true })
    const fake = makeFakeSpawn((message, child) => {
      if (message.method === 'initialize') {
        child.sendResponse(message.id as string | number, {
          serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        })
      } else if (message.method === 'session/resume') {
        child.sendRpcError(message.id as string | number, -32603, 'session "ast-cfo-gone" not found')
      }
    })
    const executor = new DshExecutor(executorOptions(root, { spawnImpl: fake.spawnImpl, killTimeoutMs: 20 }))
    const session = await executor.createSession({
      task: makeTask('t-resume-fail'),
      role: 'cfo',
      workspace: root,
      dshHome: persistentHome,
      sessionId: 'ast-cfo-gone',
      resume: true,
    })
    const eventPump = drainExecutorEvents(executor.events(session))
    let caught: unknown
    try {
      await executor.prompt(session, 'continue', { timeoutMs: 5000 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ExecutorAdapterError)
    expect((caught as ExecutorAdapterError).code).toBe(EXECUTOR_ERROR_CODES.RESUME_FAILED)
    expect((caught as ExecutorAdapterError).details?.dshCode).toBe('AST_DSH_RESUME_FAILED')
    expect(fake.child.messages.some((message) => message.method === 'session/prompt')).toBe(false)
    await executor.close(session)
    const events = await eventPump
    expect(events.some((event) => event.type === 'error' && event.code === 'AST_DSH_RESUME_FAILED')).toBe(true)
  })
})
