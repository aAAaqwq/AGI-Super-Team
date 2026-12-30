import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES, validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { DSH_SESSION_ERROR_CODES, DshSessionError } from '../../packages/runtime-dsh/src/session.js'
import type { AstModelConfig } from '../../packages/runtime-dsh/src/provider-config.js'
import {
  ChatRuntimeError,
  SessionPool,
  type SessionPoolOptions,
} from '../../packages/conductor/src/chat/session-pool.js'
import { createFakeDshRuntime, type FakeDshRuntime } from '../helpers/fake-dsh.js'
import { readFileSync } from 'node:fs'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const modelConfig: AstModelConfig = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'FAKE_API_KEY',
  defaultModel: 'fake-model',
}

const tempDirs: string[] = []
const pools: SessionPool[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-session-pool-'))
  tempDirs.push(dir)
  return dir
}

function makePool(runtime: FakeDshRuntime, overrides: Partial<SessionPoolOptions> = {}): SessionPool {
  const pool = new SessionPool({
    manifest,
    defaultWorkspace: overrides.defaultWorkspace ?? makeTempRoot(),
    dsh: {
      modelConfig,
      sessionFactory: runtime.factory,
      initProfile: false,
      ...(overrides.dsh ?? {}),
    },
    ...(overrides.idleTtlMs !== undefined ? { idleTtlMs: overrides.idleTtlMs } : {}),
    ...(overrides.delegateTarget !== undefined ? { delegateTarget: overrides.delegateTarget } : {}),
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
  })
  pools.push(pool)
  return pool
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SessionPool persistent sessions', () => {
  it('keeps one persistent dsh process per (chatId, role) and reuses it across prompts', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })

    const ceo = await pool.acquire('chat-a', 'ceo')
    await ceo.prompt('第一轮')
    const ceoAgain = await pool.acquire('chat-a', 'ceo')
    await ceoAgain.prompt('第二轮')

    expect(ceoAgain).toBe(ceo)
    const ceoSessions = runtime.sessions.filter((session) => session.roleId === 'ceo')
    expect(ceoSessions).toHaveLength(1)
    expect(ceoSessions[0]?.startCount).toBe(1)
    expect(ceoSessions[0]?.prompts).toEqual(['第一轮', '第二轮'])
    const dshHome = join(resolve(workspace), '.ast', 'dsh-home', 'chat-a')
    expect(ceo.dshHome).toBe(dshHome)
    expect(ceo.sessionId).toMatch(/^ast-ceo-/)
    expect(runtime.optionsLog[0]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceo.sessionId,
      dshHome,
      workspace: resolve(workspace),
      resume: false,
      agentsHome: join(dshHome, 'agents-home', 'ceo'),
    })
    expect(pool.agentSessions('chat-a')).toEqual({ ceo: ceo.sessionId })

    const cto = await pool.acquire('chat-a', 'cto')
    await cto.prompt('审一下')
    expect(cto.sessionId).not.toBe(ceo.sessionId)
    expect(cto.sessionId).toMatch(/^ast-cto-/)
    expect(runtime.optionsLog[1]).toMatchObject({
      roleId: 'cto',
      dshHome,
      agentsHome: join(dshHome, 'agents-home', 'cto'),
      resume: false,
    })

    const otherChat = await pool.acquire('chat-b', 'ceo')
    expect(otherChat.dshHome).toBe(join(resolve(workspace), '.ast', 'dsh-home', 'chat-b'))
    expect(otherChat.sessionId).not.toBe(ceo.sessionId)
    expect(runtime.sessions).toHaveLength(3)
  })

  it('attaches delegateMcp only to the coordinator and passes the bearer token via env only', async () => {
    const runtime = createFakeDshRuntime()
    const pool = makePool(runtime, {
      delegateTarget: (chatId) =>
        chatId === 'chat-mcp' ? { url: 'http://127.0.0.1:4567/mcp', token: 'token-not-on-disk' } : undefined,
    })

    const ceo = await pool.acquire('chat-mcp', 'ceo')
    const cto = await pool.acquire('chat-mcp', 'cto')
    await ceo.prompt('hi')
    await cto.prompt('work')

    const ceoOptions = runtime.optionsLog.find((options) => options.roleId === 'ceo')
    const ctoOptions = runtime.optionsLog.find((options) => options.roleId === 'cto')
    expect(ceoOptions?.delegateMcp).toMatchObject({
      url: 'http://127.0.0.1:4567/mcp',
      toolCallTimeoutMs: 86_400_000,
      env: { AST_DELEGATE_TOKEN: 'token-not-on-disk' },
    })
    // No default child-run deadline: delegated agents run until done or user cancel.
    expect(ceoOptions?.delegateMcp?.childRunTimeoutMs).toBeUndefined()
    expect(ceoOptions?.env?.AST_DELEGATE_TOKEN).toBe('token-not-on-disk')
    expect(ctoOptions?.delegateMcp).toBeUndefined()
    expect(ctoOptions?.env?.AST_DELEGATE_TOKEN).toBeUndefined()
  })

  it('reclaims idle non-coordinator sessions after the TTL, then resumes on next acquire', async () => {
    const runtime = createFakeDshRuntime()
    const pool = makePool(runtime, { idleTtlMs: 30 })

    const cto = await pool.acquire('chat-idle', 'cto')
    await cto.prompt('先做这个')
    const sessionId = cto.sessionId
    const first = runtime.sessions[runtime.sessions.length - 1]!
    await sleep(120)
    expect(first.closeCount).toBe(1)

    const ctoResumed = await pool.acquire('chat-idle', 'cto')
    expect(ctoResumed.sessionId).toBe(sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'cto',
      sessionId,
      resume: true,
    })
    await ctoResumed.prompt('继续')
    expect(runtime.historyBySessionId.get(sessionId)).toEqual(['先做这个', '继续'])

    // Coordinator sessions are never idle-reclaimed while the chat lives.
    const ceo = await pool.acquire('chat-idle', 'ceo')
    await ceo.prompt('hello')
    const ceoFake = runtime.sessions[runtime.sessions.length - 1]!
    await sleep(120)
    expect(ceoFake.closeCount).toBe(0)
    expect(await pool.acquire('chat-idle', 'ceo')).toBe(ceo)
  })

  it('cancels by terminating the process and resumes the same session on the next acquire', async () => {
    const runtime = createFakeDshRuntime()
    const pool = makePool(runtime)

    const cto = await pool.acquire('chat-cancel', 'cto')
    await cto.prompt('第一轮')
    const sessionId = cto.sessionId
    const first = runtime.sessions[runtime.sessions.length - 1]!
    await cto.cancel('用户取消')
    expect(first.cancelCount).toBe(1)

    const resumed = await pool.acquire('chat-cancel', 'cto')
    expect(resumed.sessionId).toBe(sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]?.resume).toBe(true)
    await resumed.prompt('第二轮')
    expect(runtime.historyBySessionId.get(sessionId)).toEqual(['第一轮', '第二轮'])
  })

  it('resumes the persisted session after an unexpected process exit', async () => {
    const runtime = createFakeDshRuntime()
    const pool = makePool(runtime)

    const cto = await pool.acquire('chat-exit', 'cto')
    await cto.prompt('第一轮')
    const sessionId = cto.sessionId
    const first = runtime.sessions[runtime.sessions.length - 1]!
    first.simulateExit()
    await new Promise((resolve) => setImmediate(resolve))

    const resumed = await pool.acquire('chat-exit', 'cto')
    expect(resumed).not.toBe(cto)
    expect(resumed.sessionId).toBe(sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'cto',
      sessionId,
      resume: true,
    })
    await resumed.prompt('第二轮')
    expect(runtime.historyBySessionId.get(sessionId)).toEqual(['第一轮', '第二轮'])
  })

  it('fails loud with /new guidance when resume is impossible, never silently creating a new session', async () => {
    const runtime = createFakeDshRuntime()
    runtime.onStart = (options) => {
      if (options.resume === true) {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED,
          `会话无法恢复（session=${options.sessionId}）：session "${options.sessionId}" not found；请使用 /new 新建会话`,
          { details: { sessionId: options.sessionId, resume: true, rpcCode: -32603 } },
        )
      }
    }
    const pool = makePool(runtime)
    pool.restoreAgentSessions('chat-resume', { ceo: 'ast-ceo-persisted-1' })

    let caught: unknown
    try {
      await pool.acquire('chat-resume', 'ceo')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DshSessionError)
    const error = caught as DshSessionError
    expect(error.code).toBe('AST_DSH_RESUME_FAILED')
    expect(error.message).toContain('会话无法恢复')
    expect(error.message).toContain('ast-ceo-persisted-1')
    expect(error.message).toContain('/new')
    expect(runtime.sessions).toHaveLength(1)
    expect(runtime.optionsLog.every((options) => options.resume === true)).toBe(true)
    expect(runtime.optionsLog[0]?.sessionId).toBe('ast-ceo-persisted-1')
    expect(pool.agentSessions('chat-resume')).toEqual({ ceo: 'ast-ceo-persisted-1' })
  })

  it('validates chat ids, stable workspace, and delegate timeout ordering', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })
    await expect(pool.acquire('../escape', 'ceo')).rejects.toMatchObject({
      code: AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN,
    })

    await pool.acquire('chat-ws', 'ceo', { workspace })
    await expect(pool.acquire('chat-ws', 'cto', { workspace: makeTempRoot() })).rejects.toMatchObject({
      code: 'AST_DSH_CONFIG_INVALID',
    })

    expect(
      () =>
        new SessionPool({
          manifest,
          dsh: { modelConfig, sessionFactory: runtime.factory, initProfile: false },
          childRunTimeoutMs: 400_000,
          toolCallTimeoutMs: 400_000,
        }),
    ).toThrowError(ChatRuntimeError)
  })

  it('switches workspace mid-chat for live and future sessions while keeping dsh-home anchored', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const nextWorkspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })
    const ceo = await pool.acquire('chat-cwd', 'ceo')
    await ceo.prompt('hi')
    const originalHome = ceo.dshHome
    expect(originalHome).toBe(join(resolve(workspace), '.ast', 'dsh-home', 'chat-cwd'))

    await pool.setWorkspace('chat-cwd', nextWorkspace)
    expect((runtime.sessions[0] as unknown as { workingDirectory: string }).workingDirectory).toBe(
      resolve(nextWorkspace),
    )

    const cto = await pool.acquire('chat-cwd', 'cto', { workspace: nextWorkspace })
    await cto.prompt('work')
    expect(cto.dshHome).toBe(originalHome)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'cto',
      workspace: resolve(nextWorkspace),
      dshHome: originalHome,
    })

    await expect(pool.setWorkspace('chat-cwd', join(nextWorkspace, 'missing-dir'))).rejects.toMatchObject({
      code: DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
    })
  })

  it('reloads changed project-local skills on the next acquire without gratuitous restarts', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })

    const ceo = await pool.acquire('chat-skills', 'ceo')
    await ceo.prompt('first')
    expect(runtime.optionsLog[0]?.env?.AST_PROJECT_ROOT).toBe(resolve(workspace))

    // Unchanged catalog: reuse the same live session.
    expect(await pool.acquire('chat-skills', 'ceo')).toBe(ceo)
    expect(runtime.sessions).toHaveLength(1)

    const skillDir = join(workspace, '.ast', 'skills', 'team-notes')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(workspace, '.ast', 'skills.json'), JSON.stringify({ enabled: ['local:team-notes'] }))
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: team-notes\ndescription: Team notes\n---\n# Notes\nv1\n',
    )

    const refreshed = await pool.acquire('chat-skills', 'ceo')
    expect(refreshed).not.toBe(ceo)
    expect(refreshed.sessionId).toBe(ceo.sessionId)
    expect(runtime.sessions).toHaveLength(2)
    expect(runtime.sessions[0]?.closeCount).toBe(1)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceo.sessionId,
      resume: true,
    })
    await refreshed.prompt('second')
    expect(runtime.historyBySessionId.get(ceo.sessionId)).toEqual(['first', 'second'])

    // Same catalog contents again: no extra restart.
    const unchanged = await pool.acquire('chat-skills', 'ceo')
    expect(unchanged).toBe(refreshed)
    expect(runtime.sessions).toHaveLength(2)
    expect(runtime.sessions[1]?.startCount).toBe(1)

    // Revised SKILL.md body: the frozen catalog must be reloaded next usage.
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: team-notes\ndescription: Team notes\n---\n# Notes\nversion two with more detail\n',
    )
    const revised = await pool.acquire('chat-skills', 'ceo')
    expect(revised).not.toBe(refreshed)
    expect(revised.sessionId).toBe(ceo.sessionId)
    expect(runtime.sessions).toHaveLength(3)
    expect(runtime.sessions[1]?.closeCount).toBe(1)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceo.sessionId,
      resume: true,
    })
  })

  it('refreshes a held session handle on its next prompt when SKILL.md changed', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })
    const ceo = await pool.acquire('chat-held-skills', 'ceo')
    await ceo.prompt('first')

    const skillDir = join(workspace, '.ast', 'skills', 'team-notes')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(workspace, '.ast', 'skills.json'), JSON.stringify({ enabled: ['local:team-notes'] }))
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: team-notes\n---\nbody\n')

    await ceo.prompt('second')
    expect(runtime.sessions).toHaveLength(2)
    expect(runtime.sessions[0]?.closeCount).toBe(1)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceo.sessionId,
      resume: true,
    })
    expect(runtime.historyBySessionId.get(ceo.sessionId)).toEqual(['first', 'second'])
    expect(await pool.acquire('chat-held-skills', 'ceo')).toBe(ceo)
  })

  it('defers stale-session recycling until the active prompt finishes', async () => {
    let releasePrompt!: () => void
    const gate = new Promise<void>((resolveGate) => {
      releasePrompt = resolveGate
    })
    const runtime = createFakeDshRuntime({
      defaultBehavior: async ({ input }) => {
        if (input === 'hold') await gate
        return { text: input }
      },
    })
    const workspace = makeTempRoot()
    const pool = makePool(runtime, { defaultWorkspace: workspace })
    const ceo = await pool.acquire('chat-busy-skills', 'ceo')

    const active = ceo.prompt('hold')
    await runtime.waitUntil(() => runtime.sessions[0]?.prompts.length === 1)

    const skillDir = join(workspace, '.ast', 'skills', 'team-notes')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(workspace, '.ast', 'skills.json'), JSON.stringify({ enabled: ['local:team-notes'] }))
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: team-notes\n---\nbody\n')

    // An acquire during the active prompt must not kill the live process.
    expect(await pool.acquire('chat-busy-skills', 'ceo')).toBe(ceo)
    expect(runtime.sessions[0]?.closeCount).toBe(0)
    releasePrompt()
    await active

    const refreshed = await pool.acquire('chat-busy-skills', 'ceo')
    expect(refreshed).not.toBe(ceo)
    expect(refreshed.sessionId).toBe(ceo.sessionId)
    expect(runtime.sessions).toHaveLength(2)
    expect(runtime.sessions[0]?.closeCount).toBe(1)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      sessionId: ceo.sessionId,
      resume: true,
    })
  })

  it('keeps AST_PROJECT_ROOT aligned with the /cwd workspace on acquire and resume', async () => {
    const runtime = createFakeDshRuntime()
    const workspace = makeTempRoot()
    const nextWorkspace = makeTempRoot()
    const pool = makePool(runtime, {
      defaultWorkspace: workspace,
      dsh: { env: { AST_PROJECT_ROOT: resolve(workspace) } },
    })

    const ceo = await pool.acquire('chat-root', 'ceo')
    await ceo.prompt('hi')
    expect(runtime.optionsLog[0]?.env?.AST_PROJECT_ROOT).toBe(resolve(workspace))

    await pool.setWorkspace('chat-root', nextWorkspace)
    const resumed = await pool.acquire('chat-root', 'ceo')
    expect(resumed.sessionId).toBe(ceo.sessionId)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]).toMatchObject({
      roleId: 'ceo',
      workspace: resolve(nextWorkspace),
      sessionId: ceo.sessionId,
      resume: true,
    })
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]?.env?.AST_PROJECT_ROOT).toBe(resolve(nextWorkspace))

    const cto = await pool.acquire('chat-root', 'cto')
    expect(cto.sessionId).toMatch(/^ast-cto-/)
    expect(runtime.optionsLog[runtime.optionsLog.length - 1]?.env?.AST_PROJECT_ROOT).toBe(resolve(nextWorkspace))
  })

  it('exposes the stored permission mode for the chat, including before acquire and after reconfig', async () => {
    const runtime = createFakeDshRuntime()
    const pool = makePool(runtime)

    expect(pool.permissionMode('chat-perm')).toBeUndefined()
    await pool.setPermissionMode('chat-perm', 'read-only')
    expect(pool.permissionMode('chat-perm')).toBe('read-only')

    const ceo = await pool.acquire('chat-perm', 'ceo')
    await ceo.prompt('hi')
    expect(runtime.optionsLog[0]?.permissionMode).toBe('read-only')

    await pool.configureChat('chat-perm', { model: 'other-model' })
    expect(pool.permissionMode('chat-perm')).toBe('read-only')

    await pool.setPermissionMode('chat-perm', 'workspace-write')
    expect(pool.permissionMode('chat-perm')).toBe('workspace-write')
  })
})
