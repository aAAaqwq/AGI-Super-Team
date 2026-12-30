import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES } from '@ast/contracts'
import { buildChatRuntime, parseChatArgs } from '../src/commands/chat.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'

const tempDirs: string[] = []
const shuts: Array<() => Promise<void>> = []

function tempDir(prefix = 'ast-chat-ceo-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const shutdown of shuts.splice(0)) await shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function chatFlags(argv: string[]) {
  return parseChatArgs(argv)
}

function buildMockRuntime(workspace: string, extra: string[] = []) {
  const root = tempDir('ast-chat-root-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const runtime = buildChatRuntime(
    chatFlags(['--workspace', workspace, '--mock', '--runs-dir', join(root, 'runs'), ...extra]),
    { cwd: root, home, env: {} },
  )
  shuts.push(() => runtime.conductor.shutdown())
  return { runtime, root, home }
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = []
  for await (const event of source) events.push(event)
  return events
}

describe('ast chat CLI flags and session persistence (M1c)', () => {
  it('parses --agent and resolves the starting role for new chats', () => {
    const workspace = tempDir('ast-chat-ws-')
    expect(parseChatArgs(['--mock']).agent).toBeUndefined()
    expect(parseChatArgs(['--mock', '--agent', 'cto']).agent).toBe('cto')
    expect(parseChatArgs(['--mock', '--resume'])).toMatchObject({ resume: undefined, resumePicker: true })
    expect(parseChatArgs(['--mock', '--resume', '-h'])).toMatchObject({ resume: undefined, resumePicker: true, help: true })
    expect(parseChatArgs(['--mock', '--resume', 'chat-a'])).toMatchObject({ resume: 'chat-a', resumePicker: false })
    const pickerWorkspace = tempDir('ast-chat-ws-')
    const picker = buildMockRuntime(pickerWorkspace, ['--resume'])
    expect(picker.runtime.sessionStore.exists(picker.runtime.session.id)).toBe(false)

    const defaults = buildMockRuntime(workspace)
    expect(defaults.runtime.activeAgent).toBe('ceo')
    expect(defaults.runtime.session.activeAgent).toBe('ceo')
    expect(defaults.runtime.session.agentSessions).toEqual({})
    expect(defaults.runtime.sessionStore.exists(defaults.runtime.session.id)).toBe(true)

    const cto = buildMockRuntime(workspace, ['--agent', 'cto'])
    expect(cto.runtime.activeAgent).toBe('cto')
    expect(cto.runtime.session.activeAgent).toBe('cto')
    expect(cto.runtime.session.id).not.toBe(defaults.runtime.session.id)

    expect(() => buildMockRuntime(workspace, ['--agent', 'nobody'])).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_UNKNOWN_ROLE }),
    )
    expect(() => buildMockRuntime(workspace, ['--agent', ' '])).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_SCHEMA_INVALID }),
    )
  })

  it('restores activeAgent and agentSessions on --resume, and starts old sessions fresh', () => {
    const workspace = tempDir('ast-chat-ws-')
    const sessionsDir = join(workspace, '.ast', 'chat-sessions')
    const store = new SessionStore(sessionsDir)
    const created = store.create({ mode: 'mock', activeAgent: 'cto' })
    const saved = store.save({
      ...created,
      id: 'chat-resume-m1c',
      agentSessions: { ceo: 'ast-ceo-persisted', cto: 'ast-cto-persisted' },
    })

    const resumed = buildMockRuntime(workspace, ['--resume', saved.id, '--sessions-dir', sessionsDir])
    expect(resumed.runtime.session.id).toBe('chat-resume-m1c')
    expect(resumed.runtime.activeAgent).toBe('cto')
    expect(resumed.runtime.session.activeAgent).toBe('cto')
    expect(resumed.runtime.session.agentSessions).toEqual({
      ceo: 'ast-ceo-persisted',
      cto: 'ast-cto-persisted',
    })

    const overridden = buildMockRuntime(workspace, [
      '--resume',
      saved.id,
      '--sessions-dir',
      sessionsDir,
      '--agent',
      'ceo',
    ])
    expect(overridden.runtime.activeAgent).toBe('ceo')
    expect(overridden.runtime.session.agentSessions).toEqual({
      ceo: 'ast-ceo-persisted',
      cto: 'ast-cto-persisted',
    })

    // Pre-M1c session file: no activeAgent/agentSessions -> defaults to ceo + {}.
    const legacy = store.create({ mode: 'mock' })
    const legacyRaw = {
      schemaVersion: 1,
      id: 'chat-legacy-m1c',
      createdAt: legacy.createdAt,
      updatedAt: legacy.updatedAt,
      mode: 'mock',
      messages: [],
      runs: [],
      approvals: [],
      events: [],
    }
    writeFileSync(join(sessionsDir, 'chat-legacy-m1c.json'), JSON.stringify(legacyRaw), 'utf8')
    const legacyLoaded = store.load('chat-legacy-m1c').session
    expect(legacyLoaded.activeAgent).toBeUndefined()
    expect(legacyLoaded.agentSessions).toBeUndefined()
    const legacyRuntime = buildMockRuntime(workspace, [
      '--resume',
      'chat-legacy-m1c',
      '--sessions-dir',
      sessionsDir,
    ])
    expect(legacyRuntime.runtime.activeAgent).toBe('ceo')
    expect(legacyRuntime.runtime.session.agentSessions).toEqual({})
  })

  it('runs chatTurn in mock mode with persistent dshHome under <workspace>/.ast/dsh-home/<chatId>/', async () => {
    const workspace = tempDir('ast-chat-ws-')
    const { runtime } = buildMockRuntime(workspace)
    const chatId = runtime.session.id
    const handle = runtime.conductor.chatTurn({
      chatId,
      agent: runtime.activeAgent,
      message: '你好',
      workspace: runtime.effectiveWorkspace,
      agentSessions: runtime.session.agentSessions ?? {},
    })
    const eventsPromise = collect(handle.events)
    const result = await handle.result
    const events = await eventsPromise

    expect(result.status).toBe('succeeded')
    expect(result.text).toContain('[mock] ceo 收到：你好')
    expect(result.agentSessions.ceo).toMatch(/^ast-ceo-/)
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['chat.turn.started', 'text', 'receipt']),
    )
    const dshHome = join(resolve(workspace), '.ast', 'dsh-home', chatId)
    expect(existsSync(dshHome)).toBe(true)
    expect(runtime.conductor.getAgentSessions(chatId)).toEqual({ ceo: result.agentSessions.ceo })
  })

  it('validates activeAgent and agentSessions when loading session files', () => {
    const workspace = tempDir('ast-chat-ws-')
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const created = store.create({ mode: 'mock' })
    expect(created.activeAgent).toBe('ceo')
    expect(created.agentSessions).toEqual({})
    store.save(created)

    const base: ChatSession = {
      ...created,
      id: 'chat-valid-m1c',
      activeAgent: 'ceo',
      agentSessions: { ceo: 'ast-ceo-1' },
    }
    const saved = store.save(base)
    expect(store.load(saved.id).session).toMatchObject({
      activeAgent: 'ceo',
      agentSessions: { ceo: 'ast-ceo-1' },
    })

    const raw = JSON.parse(readFileSync(store.pathFor(saved.id), 'utf8')) as Record<string, unknown>
    const corruptCases: Array<Record<string, unknown>> = [
      { ...raw, activeAgent: '' },
      { ...raw, agentSessions: 'ceo' },
      { ...raw, agentSessions: { ceo: '' } },
      { ...raw, agentSessions: ['ceo'] },
    ]
    for (let index = 0; index < corruptCases.length; index += 1) {
      const id = `chat-corrupt-m1c-${index}`
      writeFileSync(
        join(store.root, `${id}.json`),
        JSON.stringify({ ...corruptCases[index], id }),
        'utf8',
      )
      expect(() => store.load(id)).toThrowError(
        expect.objectContaining({ code: 'AST_SESSION_CORRUPT' }),
      )
    }
  })
})
