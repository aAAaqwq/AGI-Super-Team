/**
 * Shared helpers for the M0 spike probes (dsh 0.3.0-rc.4 capabilities).
 *
 * Everything runs against an isolated temp root: a snapshot of
 * packages/runtime-dsh + generated manifest, a temp DSH_HOME/DSH_AGENTS_HOME,
 * and temp --patch overlays. The repository files are only read.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { initProfile } from '../../packages/runtime-dsh/src/profile.js'
import { buildRoleModelPatch, loadAstModelConfig, type AstModelConfig } from '../../packages/runtime-dsh/src/provider-config.js'
import type { RuntimeManifest } from '@ast/contracts'

const LIB_DIR = dirname(fileURLToPath(import.meta.url))
export const CONDUCTOR_ROOT = resolve(LIB_DIR, '..', '..')
export const REPO_ROOT = resolve(CONDUCTOR_ROOT, '..', '..')
export const MANIFEST_PATH = join(CONDUCTOR_ROOT, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
export const RUNTIME_DHS_DIR = join(CONDUCTOR_ROOT, 'packages', 'runtime-dsh')
export const MOCK_PLUGIN_PATH = join(LIB_DIR, 'mock-llm-plugin.mjs')
export const EXPECTED_DSH_VERSION = '0.3.0-rc.4'
export const PROFILE_NAME = 'ast-conductor'
export const LIVE_MODEL = process.env.AST_M0_MODEL ?? 'deepseek-v4-flash'

const secrets = new Set<string>()
export function registerSecret(value: string | undefined): void {
  if (typeof value === 'string' && value.length >= 6) secrets.add(value)
}
export function redact(text: string): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join('[redacted]')
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
  out = out.replace(/\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  return out
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function readJson<T = any>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

export function readJsonl(path: string): any[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { raw: line }
      }
    })
}

export interface DshInstall {
  binPath: string
  root: string
  version: string
  nodeModules: string
  llmUrl: string
}

export function findDsh(): DshInstall {
  const candidates: string[] = []
  const envBin = process.env.DSH_BIN?.trim()
  if (envBin !== undefined && envBin.length > 0) candidates.push(envBin)
  const which = spawnSync('which', ['dsh'], { encoding: 'utf8' })
  if (which.status === 0 && which.stdout.trim().length > 0) candidates.push(which.stdout.trim())
  candidates.push('/Users/danielli/.local/bin/dsh')
  let binPath: string | undefined
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      binPath = realpathSync(candidate)
      break
    }
  }
  if (binPath === undefined) throw new Error('dsh binary not found (set DSH_BIN)')
  const root = resolve(dirname(binPath), '..')
  const pkg = readJson<{ version?: string }>(join(root, 'package.json'))
  const version = pkg.version ?? 'unknown'
  const llmUrl = pathToFileURL(join(root, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')).href
  return { binPath, root, version, nodeModules: join(root, 'node_modules'), llmUrl }
}

export interface ProbeEnv {
  readonly dsh: DshInstall
  readonly yaml: any
  readonly runRoot: string
  readonly runtimeSnapshotDir: string
  readonly live: boolean
  readonly manifest: RuntimeManifest
  readonly modelConfig: AstModelConfig
  /** Shared per-run cache for scenarios reused by two checks (e.g. live CEO + MCP). */
  readonly shared: Record<string, any>
}

export interface CheckOutcome {
  readonly id: string
  readonly name: string
  readonly status: 'pass' | 'fail' | 'partial'
  readonly evidence: readonly string[]
  readonly notes: readonly string[]
}

export function newWorkspace(env: ProbeEnv, name: string): TempWorkspace {
  const ws = createTempWorkspace(env.runRoot, name, env.manifest, env.runtimeSnapshotDir)
  initIsolatedProfile(env.dsh, ws)
  return ws
}

export async function loadJsYaml(dsh: DshInstall): Promise<any> {
  const candidates = [
    join(dsh.nodeModules, 'js-yaml', 'index.js'),
    join(dsh.root, 'node_modules', 'js-yaml', 'index.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href)
      return mod.dump !== undefined ? mod : mod.default
    }
  }
  throw new Error('js-yaml not found under dsh node_modules')
}

export function runDshSync(
  dsh: DshInstall,
  args: string[],
  env: Record<string, string | undefined>,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [dsh.binPath, ...args], {
    cwd,
    env: { ...process.env, AST_AGI_ROOT: REPO_ROOT, ...env },
    encoding: 'utf8',
    timeout: 120_000,
  })
  return {
    status: result.status,
    stdout: redact(result.stdout ?? ''),
    stderr: redact(result.stderr ?? ''),
  }
}

export interface TempWorkspace {
  readonly root: string
  readonly dshHome: string
  readonly agentsHome: string
  readonly workspace: string
  readonly runtimePackageDir: string
  readonly manifestPath: string
}

export function createTempWorkspace(
  runRoot: string,
  name: string,
  manifest: RuntimeManifest,
  runtimeSourceDir: string = RUNTIME_DHS_DIR,
): TempWorkspace {
  const root = join(runRoot, name)
  const dshHome = join(root, 'dsh-home')
  const agentsHome = join(root, 'agents-home')
  const workspace = join(root, 'workspace')
  // Keep the snapshot at <root>/runtime/packages/runtime-dsh so plugin.mjs and
  // skill-provider.mjs resolve <runtime>/packages/contracts/generated/runtime-manifest.json.
  const runtimeRoot = join(root, 'runtime')
  const runtimePackageDir = join(runtimeRoot, 'packages', 'runtime-dsh')
  const manifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agentsHome, { recursive: true })
  mkdirSync(dirname(runtimePackageDir), { recursive: true })
  mkdirSync(dirname(manifestPath), { recursive: true })
  cpSync(runtimeSourceDir, runtimePackageDir, {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules',
  })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { root, dshHome, agentsHome, workspace, runtimePackageDir, manifestPath }
}

export function initIsolatedProfile(dsh: DshInstall, ws: TempWorkspace): void {
  const result = initProfile({
    dshHome: ws.dshHome,
    dshBin: dsh.binPath,
    runtimePackageDir: ws.runtimePackageDir,
  })
  if (!result.ok) {
    throw new Error(`initProfile failed: ${result.issues.map((issue) => `${issue.code}:${issue.message}`).join('; ')}`)
  }
}

export function loadLlmConfig(options: { contextWindow?: number; maxTokens?: number; model?: string } = {}): AstModelConfig {
  const loaded = loadAstModelConfig({ requireCredentials: true })
  const model = options.model ?? LIVE_MODEL
  const base = loaded.config
  return {
    ...base,
    defaultModel: model,
    models: {
      ...(base.models ?? {}),
      [model]: {
        ...(base.models?.[model] ?? {}),
        contextWindow: options.contextWindow ?? 32768,
        maxTokens: options.maxTokens ?? 1024,
      },
    },
  }
}

export function writeLiveModelPatch(dsh: DshInstall, ws: TempWorkspace, config: AstModelConfig, roleId = 'ceo'): string {
  const path = join(ws.root, `live-${roleId}-model.patch.yml`)
  writeFileSync(path, buildRoleModelPatch(roleId, config), 'utf8')
  return path
}

export function yamlDump(yaml: any, value: unknown): string {
  return yaml.dump(value, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false })
}

/** Load a generated role preset from the temp runtime snapshot and return its declaration config. */
export function loadPresetConfig(yaml: any, ws: TempWorkspace, roleId: string): any {
  const presetPath = join(ws.runtimePackageDir, 'presets', `ast-${roleId}.patch.yml`)
  const parsed = yaml.load(readFileSync(presetPath, 'utf8'))
  const insert = parsed?.[0]?.insert
  if (!Array.isArray(insert) || insert.length === 0) {
    throw new Error(`unexpected preset YAML shape: ${presetPath}`)
  }
  return insert[0].config
}

/** Write a patch that restates one preset declaration after mutating its plugin list. */
export function writePresetOverridePatch(
  yaml: any,
  ws: TempWorkspace,
  roleId: string,
  mutate: (config: any) => void,
  name = `preset-${roleId}-override`,
): string {
  const config = structuredClone(loadPresetConfig(yaml, ws, roleId))
  mutate(config)
  const path = join(ws.root, `${name}.patch.yml`)
  writeFileSync(path, yamlDump(yaml, [{ id: `preset-ast-${roleId}`, config }]), 'utf8')
  return path
}

export function writeHostPatch(yaml: any, ws: TempWorkspace, value: unknown, name: string): string {
  const path = join(ws.root, `${name}.patch.yml`)
  writeFileSync(path, yamlDump(yaml, value), 'utf8')
  return path
}

export interface MockPluginOptions {
  readonly mode: 'echo' | 'tool-call'
  readonly providerName?: string
  readonly toolCall?: Record<string, unknown>
  readonly defaultText?: string
  readonly afterToolResultText?: string
  readonly compactionSummary?: string
  readonly usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number }
  readonly responseDelayMs?: number
  readonly contextWindow?: number
  readonly defaultMaxTokens?: number
  readonly tag?: string
}

export function writeMockPluginPatch(
  yaml: any,
  ws: TempWorkspace,
  options: MockPluginOptions,
  name = 'mock-llm',
): { patchPath: string; logFile: string } {
  const logFile = join(ws.root, `${name}-requests.jsonl`)
  const patchPath = join(ws.root, `${name}.patch.yml`)
  const config: Record<string, unknown> = {
    logFile,
    mode: options.mode,
    providerName: options.providerName ?? 'ast-mock',
    defaultText: options.defaultText ?? 'mock-ok',
    afterToolResultText: options.afterToolResultText ?? 'mock-after-tool',
    compactionSummary: options.compactionSummary ?? 'MOCK_COMPACTION_SUMMARY',
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
    ...(options.responseDelayMs !== undefined ? { responseDelayMs: options.responseDelayMs } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.defaultMaxTokens !== undefined ? { defaultMaxTokens: options.defaultMaxTokens } : {}),
    ...(options.toolCall !== undefined ? { toolCall: options.toolCall } : {}),
  }
  writeFileSync(
    patchPath,
    yamlDump(yaml, [{ insert: [{ id: 'ast-m0-mock-llm', name: pathToFileURL(MOCK_PLUGIN_PATH).href, config }] }]),
    'utf8',
  )
  return { patchPath, logFile }
}

/**
 * Append an extra plugin row inside a preset's `plugins` list (used by the
 * compaction check; other overrides replace rows directly).
 */
export function appendPresetPlugin(yaml: any, ws: TempWorkspace, roleId: string, plugin: Record<string, unknown>): string {
  return writePresetOverridePatch(yaml, ws, roleId, (config) => {
    if (!Array.isArray(config.plugins)) throw new Error('preset config.plugins must be an array')
    config.plugins.push(plugin)
  }, `preset-${roleId}-plus-${String(plugin.id ?? 'plugin')}`)
}

/** Write the host `ast-host` override patch (declaredTools etc.). */
export function writeAstHostPatch(
  yaml: any,
  ws: TempWorkspace,
  config: Record<string, unknown>,
  name = 'ast-host-override',
): string {
  return writeHostPatch(yaml, ws, [{ id: 'ast-host', config }], name)
}

/** Parse a dump-config text and return the block text for a row id, or null. */
export function dumpRowBlock(dump: string, id: string): string | null {
  const lines = dump.split('\n')
  const marker = `- id: ${id}`
  const index = lines.findIndex((line) => line.trim() === marker)
  if (index === -1) return null
  const block: string[] = [lines[index] ?? '']
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ''
    if (line.startsWith('- id: ') || (line.length > 0 && !line.startsWith(' ') && !line.startsWith('#'))) break
    block.push(line)
  }
  return block.join('\n')
}

export function dumpRowIsDisabled(dump: string, id: string): boolean | null {
  const block = dumpRowBlock(dump, id)
  if (block === null) return null
  return /\n\s*disabled:\s*true\s*$/m.test(block)
}

export function findPresetConfigBlock(dump: string, presetId: string): string | null {
  const rowId = `preset-${presetId}`
  const lines = dump.split('\n')
  const index = lines.findIndex((line) => line.trim() === `- id: ${rowId}`)
  if (index === -1) return null
  const block: string[] = [lines[index] ?? '']
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ''
    if (line.startsWith('- id: ') || (line.length > 0 && !line.startsWith(' ') && !line.startsWith('#'))) break
    block.push(line)
  }
  return block.join('\n')
}

export interface DshProcessOptions {
  readonly dsh: DshInstall
  readonly ws: TempWorkspace
  readonly profile?: string
  readonly patches?: readonly string[]
  readonly env?: Record<string, string | undefined>
  readonly liveModel?: string
}

export interface DshProcess {
  readonly child: ReturnType<typeof spawn>
  readonly notifications: any[]
  readonly responses: any[]
  rpc(method: string, params?: unknown, timeoutMs?: number): Promise<any>
  initialize(params?: { provider?: string; model?: string; cwd?: string; approvalRequests?: boolean }): Promise<any>
  prompt(sessionId: string, text: string, timeoutMs?: number): Promise<{ assistantTexts: string[]; events: any[] }>
  resume(sessionId: string): Promise<any>
  shutdown(): Promise<void>
  kill(signal?: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  waitExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stderr(): string
  close(): Promise<void>
}

export function spawnDshProcess(options: DshProcessOptions): DshProcess {
  const { dsh, ws } = options
  const args = [dsh.binPath, '--profile', options.profile ?? PROFILE_NAME]
  for (const patch of options.patches ?? []) args.push('--patch', patch)
  const env: Record<string, string | undefined> = {
    ...process.env,
    DSH_HOME: ws.dshHome,
    DSH_AGENTS_HOME: ws.agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    AST_MANIFEST_PATH: ws.manifestPath,
    AST_AGI_ROOT: REPO_ROOT,
    AST_M0_DSH_LLM_URL: dsh.llmUrl,
    ...(options.env ?? {}),
  }
  const child = spawn(process.execPath, args, { cwd: ws.workspace, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderrText = ''
  let stdoutBuffer = ''
  const notifications: any[] = []
  const responses: any[] = []
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  let nextId = 1
  let exited = false
  let exitResult: { code: number | null; signal: NodeJS.Signals | null } | undefined
  const exitWaiters: Array<(value: { code: number | null; signal: NodeJS.Signals | null }) => void> = []

  const methodById = new Map<number, string>()
  const methodOf = (id: number): string => methodById.get(id) ?? 'unknown'
  const settleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exited) return
    exited = true
    exitResult = { code, signal }
    const error = new Error(`dsh process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(error)
      pending.delete(id)
    }
    for (const waiter of exitWaiters.splice(0)) waiter(exitResult)
  }

  child.on('exit', settleExit)
  child.on('error', (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
    settleExit(null, null)
  })
  child.stderr?.on('data', (chunk) => {
    stderrText += String(chunk)
    if (stderrText.length > 64 * 1024) stderrText = stderrText.slice(-64 * 1024)
  })
  const handleLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0) return
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.id !== undefined && pending.has(Number(message.id))) {
      const entry = pending.get(Number(message.id))!
      pending.delete(Number(message.id))
      clearTimeout(entry.timer)
      responses.push(message)
      if (message.error !== undefined) {
        const error = new Error(
          `JSON-RPC error for ${methodOf(message.id)}: ${JSON.stringify(message.error)}`,
        ) as Error & { rpc?: any }
        error.rpc = message.error
        entry.reject(error)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    notifications.push(message)
  }
  child.stdout?.on('data', (chunk) => {
    stdoutBuffer += String(chunk)
    let index = stdoutBuffer.indexOf('\n')
    while (index !== -1) {
      const line = stdoutBuffer.slice(0, index)
      stdoutBuffer = stdoutBuffer.slice(index + 1)
      handleLine(line)
      index = stdoutBuffer.indexOf('\n')
    }
  })

  const rpc = (method: string, params: unknown = {}, timeoutMs = 60_000): Promise<any> => {
    if (exited) return Promise.reject(new Error(`dsh process already exited before ${method}`))
    const id = nextId
    nextId += 1
    methodById.set(id, method)
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectRpc(new Error(`timeout waiting for ${method} (${timeoutMs}ms)`))
      }, timeoutMs)
      pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  const waitExit = (timeoutMs = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exitResult !== undefined) return Promise.resolve(exitResult)
    return new Promise((resolveWait) => {
      const timer = setTimeout(() => resolveWait({ code: null, signal: 'SIGKILL' }), timeoutMs)
      exitWaiters.push((value) => {
        clearTimeout(timer)
        resolveWait(value)
      })
    })
  }

  const close = async (): Promise<void> => {
    if (exited) return
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
    await waitExit(3000)
  }

  return {
    child,
    notifications,
    responses,
    rpc,
    async initialize(params = {}) {
      const result = await rpc(
        'initialize',
        {
          cwd: resolve(ws.workspace),
          provider: params.provider ?? 'ast-mock',
          model: params.model ?? 'mock-1',
          ...(params.approvalRequests !== undefined ? { approvalRequests: params.approvalRequests } : {}),
        },
        35_000,
      )
      return result
    },
    async prompt(sessionId, text, timeoutMs = 120_000) {
      const before = notifications.length
      await rpc('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] }, 30_000)
      await rpc('session/wait', { sessionId }, timeoutMs)
      const events = notifications
        .slice(before)
        .filter((entry) => entry.method === 'session.event' && entry.params?.sessionId === sessionId)
        .map((entry) => entry.params.event)
      const assistantTexts = events
        .filter((event) => event.type === 'assistant/message')
        .map((event) =>
          Array.isArray(event.data?.message?.content)
            ? event.data.message.content.map((block: any) => (block?.type === 'text' ? block.text : '')).join('')
            : '',
        )
      return { assistantTexts, events }
    },
    async resume(sessionId) {
      return await rpc('session/resume', { sessionId }, 30_000)
    },
    async shutdown() {
      try {
        await rpc('shutdown', {}, 15_000)
      } catch {
        // Process may exit before replying.
      }
      await waitExit(8000)
    },
    kill(signal = 'SIGTERM') {
      child.kill(signal)
      return waitExit(8000)
    },
    waitExit,
    stderr: () => redact(stderrText),
    close,
  }
}

export function sessionEventsFor(proc: DshProcess, sessionId: string): any[] {
  return proc.notifications
    .filter((entry) => entry.method === 'session.event' && entry.params?.sessionId === sessionId)
    .map((entry) => entry.params.event)
}

export function compactionEvents(events: any[]): any[] {
  return events.filter((event) => String(event?.type ?? '').startsWith('compaction/'))
}

export function makeSessionId(role: string, tag: string): string {
  return `ast-${role}-m0-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
}

export function listSessionFiles(dshHome: string): string[] {
  const root = join(dshHome, 'sessions')
  if (!existsSync(root)) return []
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  walk(root)
  return files.sort()
}

export function createRunRoot(keep: boolean): { runRoot: string; cleanup: () => void } {
  const runRoot = mkdtempSync(join(tmpdir(), 'ast-m0-'))
  return {
    runRoot,
    cleanup: () => {
      if (!keep) {
        try {
          rmSync(runRoot, { recursive: true, force: true })
        } catch {
          // best effort
        }
      }
    },
  }
}

export function ensureSymlink(target: string, linkPath: string): void {
  if (existsSync(linkPath)) return
  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync(target, linkPath, 'dir')
}

export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}
