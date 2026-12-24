import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DSH_EXPECTED_VERSION, PROFILE_NAME, initProfile, probeDsh } from '../../packages/runtime-dsh/src/profile.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const runtimePackageDir = join(runtimeRoot, 'packages', 'runtime-dsh')
const manifest = JSON.parse(
  readFileSync(join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
) as {
  skills: Array<{ id: string; sha256: string }>
  roles: Array<{
    id: string
    skills: {
      required: string[]
      optional: string[]
      harness_specific: string[]
      recommended_external: string[]
    }
  }>
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-skill-dsh-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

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
  console.warn(
    `[skill-provider-dsh.test] 跳过真实 dsh 测试：未找到可用的 dsh (${DSH_EXPECTED_VERSION})，设置 DSH_BIN 或准备 /tmp/dsh-spike/app/node_modules/.bin/dsh`,
  )
  return null
}

const realDsh = findRealDsh()

// Observer plugin mounted outside the preset scope: registers a mock LLM
// adapter (no network) and records every request + selects ast-governor for
// governor sessions to prove preset-scope provider isolation.
const OBSERVER_SOURCE = `import { appendFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'ast-skill-test-observer'
export const inject = ['llm']

export function apply(ctx, config = {}) {
  const logFile = config.logFile
  const log = (event, data = {}) => appendFileSync(logFile, JSON.stringify(Object.assign({ event }, data)) + '\\n')

  ctx.on('agent/created', async ({ agent }) => {
    const id = String(agent.id)
    log('agent/created', { agent: id })
    if (id.indexOf('governor') === -1) return
    const presets = ctx.get('agentPresets')
    if (presets === undefined) return
    try {
      const selected = await presets.select(agent, 'ast-governor')
      log('agent-preset-select', { agent: id, selected })
    } catch (error) {
      log('agent-preset-select-error', { agent: id, message: String(error && error.message || error) })
    }
  })

  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const messages = (options.messages || []).map((m) => {
        const blocks = Array.isArray(m.content) ? m.content : []
        const text = blocks.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\\n')
        return { role: m.role, sourceKind: m.source && m.source.kind ? m.source.kind : null, content: text }
      })
      const sessionId = String(options.sessionId || '')
      const governor = sessionId.indexOf('governor') !== -1
      log('llm-request', { sessionId, messages })
      const hasTool = (options.messages || []).some((m) => m.role === 'tool')
      if (!hasTool) {
        const okName = governor ? 'independent-assurance-gate' : 'competitive-analysis'
        const deniedName = governor ? 'competitive-analysis' : 'independent-assurance-gate'
        const calls = [
          { id: 'call_ok', name: 'skill', args: { name: okName } },
          { id: 'call_denied', name: 'skill', args: { name: deniedName } },
          { id: 'call_decoy', name: 'skill', args: { name: 'host-decoy-skill' } },
        ]
        for (let i = 0; i < calls.length; i += 1) {
          const call = calls[i]
          const argsJson = JSON.stringify(call.args)
          yield { type: 'block-start', index: i, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: i, id: call.id, name: call.name, argumentsDelta: argsJson }
          yield { type: 'block-end', index: i, block: { type: 'tool-call', id: call.id, name: call.name, arguments: argsJson } }
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = 'done'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter(['ast-mock'], new MockAdapter())
}
`

function envFor(home: string, agentsHome: string) {
  return {
    ...process.env,
    DSH_HOME: home,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
  }
}

interface LoggedMessage {
  role: string
  sourceKind: string | null
  content: string
}

interface LoggedEvent {
  event: string
  sessionId?: string
  agent?: string
  selected?: string
  messages?: LoggedMessage[]
  [key: string]: unknown
}

function readEvents(file: string): LoggedEvent[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedEvent)
}

function runSdkScenario(options: {
  binPath: string
  profile: string
  home: string
  agentsHome: string
  cwd: string
  prompts: ReadonlyArray<{ sessionId: string; text: string }>
}) {
  return new Promise<{
    error?: string
    exit?: { code: number | null; signal: string | null }
    notifications: string[]
    stderr: string
  }>((resolvePromise) => {
    const child = spawn(process.execPath, [options.binPath, '--profile', options.profile], {
      cwd: options.cwd,
      env: envFor(options.home, options.agentsHome),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    const notifications: string[] = []
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
    let nextId = 1
    const exited = new Promise<{ code: number | null; signal: string | null }>((res) =>
      child.once('exit', (code, signal) => res({ code, signal })),
    )
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg: { id?: number; method?: string; result?: unknown; error?: unknown }
      try {
        msg = JSON.parse(line) as typeof msg
      } catch {
        return
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!
        pending.delete(msg.id)
        clearTimeout(waiter.timer)
        if (msg.error !== undefined) waiter.reject(new Error(JSON.stringify(msg.error)))
        else waiter.resolve(msg.result)
      } else if (msg.method !== undefined) {
        notifications.push(msg.method)
      }
    })
    const rpc = (method: string, params: unknown, timeoutMs = 25000) =>
      new Promise<unknown>((resolveRpc, rejectRpc) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectRpc(new Error(`timeout waiting for ${method}`))
        }, timeoutMs)
        pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    void (async () => {
      try {
        await rpc('initialize', { cwd: options.cwd, provider: 'ast-mock', model: 'mock-1' }, 20000)
        for (const prompt of options.prompts) {
          await rpc('session/prompt', {
            sessionId: prompt.sessionId,
            contentBlocks: [{ type: 'text', text: prompt.text }],
          }, 15000)
          await rpc('session/wait', { sessionId: prompt.sessionId }, 45000)
        }
        await rpc('shutdown', {}, 10000)
        const exit = await Promise.race([
          exited,
          new Promise<{ code: number | null; signal: string | null }>((res) =>
            setTimeout(() => res({ code: null, signal: 'timeout' }), 6000),
          ),
        ])
        if (exit.code === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // already gone
          }
        }
        resolvePromise({ exit, notifications, stderr })
      } catch (error) {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
        resolvePromise({ error: String(error instanceof Error ? error.stack ?? error.message : error), notifications, stderr })
      } finally {
        rl.close()
      }
    })()
  })
}

function catalogNames(request: LoggedEvent | undefined): string[] {
  const catalog = (request?.messages ?? [])
    .filter((message) => message.sourceKind === 'skill-catalog')
    .map((message) => message.content)
    .join('\n')
  const names: string[] = []
  for (const match of catalog.matchAll(/^- `([a-z0-9]+(?:-[a-z0-9]+)*)`:/gm)) {
    if (match[1] !== undefined) names.push(match[1])
  }
  return names.sort()
}

function toolText(request: LoggedEvent | undefined): string {
  return (request?.messages ?? [])
    .filter((message) => message.role === 'tool')
    .map((message) => message.content)
    .join('\n')
}

function writeSkill(dir: string, name: string, body = `# ${name}\n${name.toUpperCase()}_MARKER\n`) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(dir + '/SKILL.md', `---\nname: ${name}\ndescription: Probe skill ${name}\n---\n${body}`, 'utf8')
}

describe.skipIf(realDsh === null)('skill provider with real dsh preset scopes (T3.3)', () => {
  it('keeps role A catalog/body isolated from role B and host skill roots', async () => {
    if (realDsh === null) return
    const root = tempRoot()
    const dshHome = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents-home')
    const workspace = join(root, 'workspace')
    const eventsFile = join(root, 'events.jsonl')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(agentsHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    // Host/project skill roots that would leak if includeDefaultRoots stayed true.
    writeSkill(join(agentsHome, 'skills', 'host-decoy-skill'), 'host-decoy-skill')
    writeSkill(join(dshHome, 'skills', 'user-decoy-skill'), 'user-decoy-skill')
    writeSkill(join(workspace, '.agents', 'skills', 'project-decoy-skill'), 'project-decoy-skill')
    writeSkill(join(workspace, '.dsh', 'skills', 'project-dsh-decoy-skill'), 'project-dsh-decoy-skill')
    mkdirSync(join(workspace, '.git'), { recursive: true })

    const init = initProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir })
    expect(init.ok).toBe(true)
    expect(init.issues).toEqual([])

    // Build the observer plugin in a dir whose node_modules points at the dsh install.
    const pluginDir = join(root, 'observer-plugin')
    mkdirSync(pluginDir, { recursive: true })
    const dshBinReal = existsSync(realDsh.bin) ? realpathSync(realDsh.bin) : realDsh.bin
    const dshNodeModules = resolve(dirname(dshBinReal), '..', '..', '..')
    symlinkSync(dshNodeModules, join(pluginDir, 'node_modules'), 'dir')
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'ast-skill-test-observer', private: true, type: 'module', main: 'index.mjs' }, null, 2),
      'utf8',
    )
    const pluginIndex = join(pluginDir, 'index.mjs')
    writeFileSync(pluginIndex, OBSERVER_SOURCE, 'utf8')

    const patchPath = join(init.profileDir, 'cordis.patch.yml')
    // dsh-sdk-app contributes global bundled skill providers (office /
    // official-plugins / personalized-pages). Disable them here so the test
    // isolates the role-scoped provider's catalog; the product profile patch
    // must make the same exclusions for a strict whitelist catalog.
    writeFileSync(
      patchPath,
      [
        readFileSync(patchPath, 'utf8').trimEnd(),
        '- id: skill-office',
        '  disabled: true',
        '- id: plugin-recommendations',
        '  disabled: true',
        '- id: creation-recommendations',
        '  disabled: true',
        '- insert:',
        '    - id: ast-skill-test-observer',
        `      name: ${pluginIndex}`,
        '      config:',
        `        logFile: ${eventsFile}`,
        '',
      ].join('\n'),
      'utf8',
    )

    const dumped = spawnSync(process.execPath, [realDsh.bin, '--profile', PROFILE_NAME, '--dump-config'], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 60000,
      env: envFor(dshHome, agentsHome),
    })
    expect(dumped.status, dumped.stderr).toBe(0)
    expect(dumped.stdout).toContain('@ast/runtime-dsh/role-plugin')
    expect(dumped.stdout).toContain('ast-skill-test-observer')

    const run = await runSdkScenario({
      binPath: realDsh.bin,
      profile: PROFILE_NAME,
      home: dshHome,
      agentsHome,
      cwd: workspace,
      prompts: [
        { sessionId: 'role-ceo-1', text: 'ceo task' },
        { sessionId: 'role-governor-1', text: 'governor task' },
      ],
    })
    expect(run.error, run.stderr).toBeUndefined()
    expect(run.exit?.code, run.stderr).toBe(0)

    const events = readEvents(eventsFile)
    const requests = (sessionId: string) => events.filter((event) => event.event === 'llm-request' && event.sessionId === sessionId)
    const ceoRequests = requests('role-ceo-1')
    const governorRequests = requests('role-governor-1')
    expect(ceoRequests.length).toBeGreaterThanOrEqual(2)
    expect(governorRequests.length).toBeGreaterThanOrEqual(2)

    // Catalog isolation: role A sees only its own manifest allowlist.
    const ceoCatalog = catalogNames(ceoRequests[0])
    const governorCatalog = catalogNames(governorRequests[0])
    expect(ceoCatalog).toContain('competitive-analysis')
    expect(ceoCatalog).toContain('company-investment-research')
    expect(ceoCatalog).toContain('verification-before-completion')
    expect(ceoCatalog).not.toContain('independent-assurance-gate')
    expect(governorCatalog).toContain('independent-assurance-gate')
    expect(governorCatalog).not.toContain('competitive-analysis')

    // No host / project skill root leaks into either catalog.
    for (const decoy of ['host-decoy-skill', 'user-decoy-skill', 'project-decoy-skill', 'project-dsh-decoy-skill']) {
      expect(ceoCatalog).not.toContain(decoy)
      expect(governorCatalog).not.toContain(decoy)
    }

    // The role plugin registered in each preset's own scope: ceo's catalog is
    // exactly the manifest full-layer whitelist.
    const ceoRole = manifest.roles.find((role) => role.id === 'ceo')
    expect(ceoRole).toBeDefined()
    if (ceoRole === undefined) return
    const expectedCeo = new Set([
      ...ceoRole.skills.required,
      ...ceoRole.skills.optional,
      ...ceoRole.skills.harness_specific,
    ])
    expect(ceoCatalog).toEqual([...expectedCeo].sort())

    // Lazy body load through the real dsh `skill` tool + fail-loud denials.
    const ceoTools = toolText(ceoRequests.find((request) => toolText(request).length > 0))
    expect(ceoTools).toContain('<skill_content name="competitive-analysis">')
    expect(ceoTools).toContain('frameworks from 49 product leaders')
    expect(ceoTools).not.toContain('独立保证门')
    expect(ceoTools).toContain('independent-assurance-gate')
    expect(ceoTools).toContain('host-decoy-skill')
    expect(ceoTools).not.toContain('HOST-DECOY-SKILL_MARKER')

    const governorTools = toolText(governorRequests.find((request) => toolText(request).length > 0))
    expect(governorTools).toContain('<skill_content name="independent-assurance-gate">')
    expect(governorTools).toContain('独立保证门')
    expect(governorTools).not.toContain('frameworks from 49 product leaders')
    expect(governorTools).toContain('competitive-analysis')
    expect(governorTools).not.toContain('HOST-DECOY-SKILL_MARKER')

    // The per-session switch recorded the governor preset selection.
    expect(events.some((event) => event.event === 'agent-preset-select' && event.agent === 'role-governor-1' && event.selected === 'ast-governor')).toBe(true)
  }, 120000)
})
