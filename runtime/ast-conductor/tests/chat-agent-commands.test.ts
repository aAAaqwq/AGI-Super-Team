import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type MemoryEntry, type Receipt, type RuntimeManifest } from '@ast/contracts'
import type { Conductor } from '../packages/conductor/src/index.js'
import { buildRoleIndex, formatRoleIndex, resolveRoleTarget } from '../packages/cli/src/commands/agent-index.js'
import { displayWidth } from '../packages/cli/src/render/width.js'
import { executeSlashCommand, SLASH_COMMANDS } from '../packages/cli/src/commands/chat-commands.js'
import {
  advanceAgentSeen,
  buildHandoverBlock,
  countVisibleMessages,
  visibleConversation,
} from '../packages/cli/src/sessions/handover.js'
import { SessionStore, type ChatSession } from '../packages/cli/src/sessions/store.js'
import { normalizeSession } from '../packages/cli/src/ui/chat-session.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-m2-agent-'))
  tempDirs.push(dir)
  return dir
}

function fakeConductor(): Pick<Conductor, 'getReceipt' | 'memoryReview'> {
  return {
    memoryReview: async () => ({ implemented: false, candidates: [] as MemoryEntry[] }),
    getReceipt: async (): Promise<Receipt | null> => null,
  }
}

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    schemaVersion: 1,
    id: 'chat-m2-agent',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:05.000Z',
    mode: 'mock',
    messages: [],
    runs: [],
    approvals: [],
    events: [],
    activeAgent: 'ceo',
    agentSessions: {},
    agentSeen: {},
    ...overrides,
  }
}

function context(overrides: Partial<Parameters<typeof executeSlashCommand>[1]> = {}) {
  return {
    session: makeSession(),
    conductor: fakeConductor(),
    manifest,
    ...overrides,
  }
}

describe('manifest role index (M2 / §4.1)', () => {
  it('puts the coordinator first, then manifest.roles order, with id/name/focus from the manifest', () => {
    const index = buildRoleIndex(manifest)
    expect(index).toHaveLength(manifest.roles.length)
    expect(index[0]).toMatchObject({ index: 1, id: 'ceo' })
    expect(index.slice(1).map((entry) => entry.id)).toEqual(
      manifest.roles.filter((role) => role.id !== 'ceo').map((role) => role.id),
    )
    for (const entry of index) {
      const role = manifest.roles.find((candidate) => candidate.id === entry.id)!
      expect(entry).toMatchObject({ name: role.name, focus: role.focus })
    }
    expect(index.find((entry) => entry.id === 'cto')?.index).toBe(12)
    expect(index.find((entry) => entry.id === 'governor')?.index).toBe(13)
    expect(index.find((entry) => entry.id === 'pe')?.index).toBe(14)
  })

  it('resolves role ids and 1-based indices and marks the current role only in the header', () => {
    expect(resolveRoleTarget(manifest, 'cto')).toMatchObject({ ok: true, entry: { index: 12, id: 'cto' } })
    expect(resolveRoleTarget(manifest, '12')).toMatchObject({ ok: true, entry: { id: 'cto' } })
    expect(resolveRoleTarget(manifest, 'CTO')).toMatchObject({ ok: true, entry: { id: 'cto' } })
    expect(resolveRoleTarget(manifest, 'xyz')).toEqual({ ok: false, reason: 'unknown' })
    expect(resolveRoleTarget(manifest, '99')).toEqual({ ok: false, reason: 'unknown' })
    expect(resolveRoleTarget(manifest, '')).toEqual({ ok: false, reason: 'empty' })

    const rendered = formatRoleIndex(manifest, 'cto', 100)
    expect(rendered).toContain('当前角色：cto')
    expect(rendered).not.toContain('*')
    expect(rendered).toContain('CEO (Elon Musk)')
    expect(rendered.replace(/\s+/g, '')).toContain(
      manifest.roles.find((role) => role.id === 'cto')!.focus.replace(/\s+/g, ''),
    )
  })

  it('wraps focus with hanging indent and never truncates it at 100/90 columns', () => {
    const entries = buildRoleIndex(manifest)
    const indexWidth = String(entries.length).length
    const idWidth = Math.max(...entries.map((entry) => displayWidth(entry.id)))
    const nameWidth = Math.max(...entries.map((entry) => displayWidth(entry.name)))
    const prefixWidth = indexWidth + 1 + idWidth + 2 + nameWidth + 2

    for (const width of [100, 90]) {
      const rendered = formatRoleIndex(manifest, 'governor', width)
      const lines = rendered.split('\n')
      expect(lines[0]).toBe('当前角色：governor')
      expect(lines[1]).toBe('')
      expect(rendered).not.toContain('…')
      expect(rendered).not.toContain('*')
      for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(width)

      const continuationIndent = ' '.repeat(prefixWidth)
      const rows: string[] = []
      let current = ''
      for (const line of lines.slice(2)) {
        if (line.startsWith(continuationIndent)) {
          current += line.slice(prefixWidth)
        } else {
          if (current.length > 0) rows.push(current)
          current = line
        }
      }
      if (current.length > 0) rows.push(current)

      expect(rows).toHaveLength(entries.length)
      for (const [position, row] of rows.entries()) {
        const entry = entries[position]!
        const id = entry.id.padEnd(idWidth)
        const name = entry.name.padEnd(nameWidth)
        const prefix = `${String(entry.index).padStart(indexWidth)} ${id}  ${name}  `
        expect(row.startsWith(prefix)).toBe(true)
        expect(row.slice(prefix.length)).toBe(entry.focus)
      }
    }

    // At 100 columns every focus fits on a single row; at 90 the widest wrap.
    expect(formatRoleIndex(manifest, 'governor', 100).split('\n').slice(2)).toHaveLength(entries.length)
    expect(formatRoleIndex(manifest, 'governor', 90).split('\n').slice(2).length).toBeGreaterThan(entries.length)
  })

  it('stacks id/name above an indented focus column on narrow terminals', () => {
    const rendered = formatRoleIndex(manifest, 'cto', 46)
    const lines = rendered.split('\n')
    expect(lines[0]).toBe('当前角色：cto')
    expect(rendered).not.toContain('…')
    expect(rendered).not.toContain('*')
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(lines).toContain('  12  cto  CTO (Jensen Huang)')
    const ctoIndex = lines.indexOf('  12  cto  CTO (Jensen Huang)')
    expect(lines[ctoIndex + 1]?.startsWith('      ')).toBe(true)
    const flat = rendered.replace(/\s+/g, '')
    for (const entry of buildRoleIndex(manifest)) {
      expect(flat).toContain(entry.focus.replace(/\s+/g, ''))
    }
  })
})

describe('/agent, /ceo, /ask commands (M2 / AC14–AC16)', () => {
  it('lists slash commands including /agent, /ceo and /ask for Tab completion', () => {
    for (const command of ['/agent', '/ceo', '/ask']) {
      expect(SLASH_COMMANDS as readonly string[]).toContain(command)
    }
  })

  it('/agent shows the index and current role; /agent <id|index> switches and persists activeAgent', async () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root)
    const saved = store.save(makeSession({ id: 'chat-switch' }))

    const listed = await executeSlashCommand('/agent', context({ session: saved, columns: 100 }))
    expect(listed?.kind).toBe('info')
    expect(listed?.text).toContain('当前角色：ceo')
    expect(listed?.text).not.toContain('*')
    expect(listed?.text).toMatch(/(^|\n) 1 ceo\s/)
    expect(listed?.text).toMatch(/(^|\n)12 cto\s/)
    expect(listed?.effect).toBeUndefined()

    const byId = await executeSlashCommand('/agent cto', context({ session: saved, sessionStore: store }))
    expect(byId?.kind).toBe('info')
    expect(byId?.effect).toEqual({ kind: 'set-agent', agent: 'cto' })
    expect(byId?.text).toBe('已切换到 cto')
    expect(store.load('chat-switch').session.activeAgent).toBe('cto')

    store.save({ ...saved, activeAgent: 'ceo' })
    const byIndex = await executeSlashCommand('/agent 12', context({ session: saved, sessionStore: store }))
    expect(byIndex?.effect).toEqual({ kind: 'set-agent', agent: 'cto' })
    expect(byIndex?.text).toBe('已切换到 cto')
    expect(store.load('chat-switch').session.activeAgent).toBe('cto')

    const current = await executeSlashCommand('/agent', context({ session: { ...saved, activeAgent: 'cto' } }))
    expect(current?.text).toContain('当前角色：cto')
    expect(current?.text).not.toContain('*')
  })

  it('rejects unknown ids/indices with a short error + usage without printing the index, leaving activeAgent unchanged (AC15)', async () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root)
    const saved = store.save(makeSession({ id: 'chat-bad-agent', activeAgent: 'ceo' }))

    for (const bad of ['/agent xyz', '/agent 99', '/agent 0']) {
      const result = await executeSlashCommand(bad, context({ session: saved, sessionStore: store }))
      expect(result?.kind).toBe('error')
      expect(result?.text).toContain('未知角色')
      expect(result?.text).toContain('用法：/agent <id|序号>（不带参数查看索引）')
      expect(result?.text).not.toContain('CEO (Elon Musk)')
      expect(result?.text).not.toContain('12  cto')
      expect(result?.effect).toBeUndefined()
      expect(store.load('chat-bad-agent').session.activeAgent).toBe('ceo')
    }

    const extra = await executeSlashCommand('/agent cto extra', context({ session: saved, sessionStore: store }))
    expect(extra?.kind).toBe('error')
    expect(extra?.text).toContain('用法：/agent')
    expect(extra?.text).not.toContain('CEO (Elon Musk)')
    expect(store.load('chat-bad-agent').session.activeAgent).toBe('ceo')
  })

  it('/ceo equals /agent ceo and switches back from another role', async () => {
    const ctoSession = makeSession({ activeAgent: 'cto' })
    const result = await executeSlashCommand('/ceo', context({ session: ctoSession }))
    expect(result?.kind).toBe('info')
    expect(result?.effect).toEqual({ kind: 'set-agent', agent: 'ceo' })
    expect(result?.text).toBe('已切换到 ceo')
  })

  it('/ask resolves id/index into a single-turn effect without changing activeAgent (AC16)', async () => {
    const session = makeSession({ activeAgent: 'ceo' })
    const byId = await executeSlashCommand('/ask cfo 预算多少', context({ session }))
    expect(byId?.kind).toBe('info')
    expect(byId?.effect).toEqual({ kind: 'start-turn', agent: 'cfo', message: '预算多少' })
    expect(session.activeAgent).toBe('ceo')

    const index = buildRoleIndex(manifest).find((entry) => entry.id === 'cfo')!.index
    const byIndex = await executeSlashCommand(`/ask ${index} 预算多少`, context({ session }))
    expect(byIndex?.effect).toEqual({ kind: 'start-turn', agent: 'cfo', message: '预算多少' })

    const multiline = await executeSlashCommand('/ask 4 第一行\n第二行 保留空格', context({ session }))
    expect(multiline?.effect).toEqual({ kind: 'start-turn', agent: 'cfo', message: '第一行\n第二行 保留空格' })

    const missingMessage = await executeSlashCommand('/ask cfo', context({ session }))
    expect(missingMessage?.kind).toBe('error')
    expect(missingMessage?.text).toContain('用法：/ask')

    const unknown = await executeSlashCommand('/ask wizard 你好', context({ session }))
    expect(unknown?.kind).toBe('error')
    expect(unknown?.text).toContain('未知角色：wizard')
    expect(unknown?.text).toContain('用法：/ask <id|序号> <消息>')
    expect(unknown?.text).not.toContain('12  cto')
    expect(unknown?.effect).toBeUndefined()
  })
})

describe('handover injection and dedupe (M2 / §3.2, AC14)', () => {
  function transcript(): ChatSession {
    return makeSession({
      messages: [
        { id: 'u1', role: 'user', text: 'hi，what can you do？', at: '2026-12-24T00:00:00.000Z' },
        {
          id: 'a1',
          role: 'assistant',
          text: '我是 CEO，负责跨职能协调。',
          at: '2026-12-24T00:00:01.000Z',
          runId: 'run-1',
          agent: 'ceo',
        },
        { id: 'u2', role: 'user', text: '帮我选数据库', at: '2026-12-24T00:00:02.000Z' },
        {
          id: 'a2',
          role: 'assistant',
          text: '选 PostgreSQL：事务与生态都合适。',
          at: '2026-12-24T00:00:03.000Z',
          runId: 'run-2',
          agent: 'cto',
        },
      ],
      runs: [
        { runId: 'run-1', goal: 'hi', mode: 'mock', startedAt: '2026-12-24T00:00:00.000Z', status: 'succeeded', agent: 'ceo' },
        { runId: 'run-2', goal: '选数据库', mode: 'mock', startedAt: '2026-12-24T00:00:02.000Z', status: 'succeeded', agent: 'cto' },
      ],
      agentSeen: { ceo: 2, cto: 4 },
    })
  }

  it('labels each role from message.agent / run.agent and counts visible entries only', () => {
    const session = transcript()
    const entries = visibleConversation(session)
    expect(entries).toEqual([
      { role: 'user', speaker: '用户', text: 'hi，what can you do？' },
      { role: 'assistant', speaker: 'ceo', text: '我是 CEO，负责跨职能协调。' },
      { role: 'user', speaker: '用户', text: '帮我选数据库' },
      { role: 'assistant', speaker: 'cto', text: '选 PostgreSQL：事务与生态都合适。' },
    ])
    expect(countVisibleMessages(session.messages)).toBe(4)
    const withSystem: ChatSession = {
      ...session,
      messages: [{ id: 's', role: 'system', text: 'note', at: '2026-12-24T00:00:00.000Z' }, ...session.messages],
    }
    expect(countVisibleMessages(withSystem.messages)).toBe(4)
    expect(visibleConversation(withSystem)).toEqual(entries)
  })

  it('injects only unseen entries verbatim, in full, without re-injecting what the role already saw', () => {
    const session = transcript()
    // CEO last saw up to entry 2; CTO's turn (user question + CTO answer) is new.
    const toCeo = buildHandoverBlock(session, 'ceo')
    expect(toCeo.fromIndex).toBe(2)
    expect(toCeo.entries.map((entry) => entry.text)).toEqual([
      '帮我选数据库',
      '选 PostgreSQL：事务与生态都合适。',
    ])
    expect(toCeo.text).toContain('用户：\n帮我选数据库')
    expect(toCeo.text).toContain('cto：\n选 PostgreSQL：事务与生态都合适。')
    expect(toCeo.text).not.toContain('hi，what can you do？')
    expect(toCeo.text).not.toContain('我是 CEO，负责跨职能协调。')

    // CTO already saw the whole transcript after its own turn.
    expect(buildHandoverBlock(session, 'cto').text).toBe('')
    // A fresh CFO sees everything from index 0.
    const toCfo = buildHandoverBlock(session, 'cfo')
    expect(toCfo.fromIndex).toBe(0)
    expect(toCfo.entries).toHaveLength(4)
  })

  it('keeps the original long messages intact but sends only a bounded, traceable handover', () => {
    const long = `长消息-${'甲乙丙丁😀'.repeat(2000)}-结尾`
    const session = makeSession({
      messages: [
        { id: 'u1', role: 'user', text: long, at: '2026-12-24T00:00:00.000Z' },
        { id: 'a1', role: 'assistant', text: long, at: '2026-12-24T00:00:01.000Z', runId: 'r1', agent: 'ceo' },
      ],
      runs: [{ runId: 'r1', goal: 'x', mode: 'mock', startedAt: '2026-12-24T00:00:00.000Z', status: 'succeeded', agent: 'ceo' }],
      agentSeen: {},
    })
    const block = buildHandoverBlock(session, 'cto')
    expect(block.entries).toHaveLength(2)
    expect(block.entries.map((entry) => entry.text)).toEqual([long, long])
    expect(block.text).toContain('交接摘要')
    expect(block.text).toContain(session.id)
    expect(block.text).toContain('结尾')
    expect(block.text.isWellFormed()).toBe(true)
    expect(block.text.length).toBeLessThan(long.length)
  })

  it('advances each role cursor independently so the next turn does not repeat injected content', () => {
    const session = transcript()
    const before = buildHandoverBlock(session, 'cfo')
    expect(before.entries).toHaveLength(4)
    const seen = advanceAgentSeen(session, 'cfo', 4)
    const after = buildHandoverBlock({ ...session, agentSeen: seen }, 'cfo')
    expect(after.text).toBe('')
    // Advancing cfo does not affect ceo's cursor.
    expect(buildHandoverBlock({ ...session, agentSeen: seen }, 'ceo').entries).toHaveLength(2)
  })

  it('normalizes legacy resumed sessions: roles with persisted dsh sessions start caught up', () => {
    const { agentSeen: _ignored, ...legacyBase } = makeSession({ id: 'chat-legacy', agentSessions: { cto: 'ast-cto-1' } })
    const legacy: ChatSession = legacyBase
    const normalized = normalizeSession(legacy, 'cto')
    expect(normalized.agentSeen).toEqual({ cto: 0 })
    const { agentSeen: _ignoredAgain, ...legacyWithMessagesBase } = makeSession({
      id: 'chat-legacy-2',
      agentSessions: { cto: 'ast-cto-1' },
      messages: [
        { id: 'u1', role: 'user', text: '之前的问题', at: '2026-12-24T00:00:00.000Z' },
        { id: 'a1', role: 'assistant', text: '之前的回答', at: '2026-12-24T00:00:01.000Z', runId: 'r1' },
      ],
    })
    const legacyWithMessages: ChatSession = legacyWithMessagesBase
    const resumed = normalizeSession(legacyWithMessages, 'cto')
    expect(resumed.agentSeen).toEqual({ cto: 2 })
    expect(buildHandoverBlock(resumed, 'cto').text).toBe('')
    // A role without a persisted session still receives the full handover.
    expect(buildHandoverBlock(resumed, 'ceo').entries).toHaveLength(2)
  })
})
