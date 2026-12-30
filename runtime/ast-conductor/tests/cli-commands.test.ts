import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AST_ERROR_CODES, type MemoryEntry } from '@ast/contracts'
import { CLI_ERROR_CODES } from '../packages/cli/src/codes.js'
import { runChat } from '../packages/cli/src/commands/chat.js'
import { runMemory } from '../packages/cli/src/commands/memory.js'
import { runReceipts } from '../packages/cli/src/commands/receipts.js'
import { runRun } from '../packages/cli/src/commands/run.js'
import { runSessions } from '../packages/cli/src/commands/sessions.js'
import { runSkills } from '../packages/cli/src/commands/skills.js'
import { runVersion } from '../packages/cli/src/commands/version.js'
import { main } from '../packages/cli/src/index.js'
import { SessionStore, type ChatSession } from '../packages/cli/src/sessions/store.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exampleWorkspace = join(packageRoot, 'examples', 'project-overlay')

const tempDirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempRoot(prefix = 'ast-cli-commands-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function captureIo(): {
  io: { writeStdout(text: string): void; writeStderr(text: string): void }
  stdout(): string
  stderr(): string
} {
  let out = ''
  let err = ''
  return {
    io: {
      writeStdout: (text) => {
        out += text
      },
      writeStderr: (text) => {
        err += text
      },
    },
    stdout: () => out,
    stderr: () => err,
  }
}

const ANSI_RE = /\u001b\[/

function forbidNetwork(): void {
  vi.stubGlobal('fetch', () => {
    throw new Error('network access is forbidden in CLI tests')
  })
}

async function createMockRun(): Promise<{ root: string; home: string; runsDir: string; runId: string }> {
  const root = tempRoot()
  const home = join(root, 'home')
  const runsDir = join(root, 'runs')
  mkdirSync(home, { recursive: true })
  const capture = captureIo()
  const code = await runRun(
    ['梳理内部技术文档结构并给出技术方案', '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--mock'],
    { cwd: root, home, env: {} },
    capture.io,
  )
  expect(code).toBe(0)
  const runIds = readdirSync(runsDir).filter((name) => name.startsWith('run-'))
  expect(runIds).toHaveLength(1)
  return { root, home, runsDir, runId: runIds[0] as string }
}

function sampleSession(): ChatSession {
  return {
    schemaVersion: 1,
    id: 'chat-list-test',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:05.000Z',
    mode: 'mock',
    messages: [{ id: 'm1', role: 'user', text: '你好', at: '2026-12-23T00:00:00.000Z' }],
    runs: [],
    approvals: [],
    events: [],
  }
}

describe('ast receipts show', () => {
  it('prints a receipt from a persisted mock run without ANSI, and supports --json', async () => {
    const { root, home, runsDir, runId } = await createMockRun()

    const plain = captureIo()
    const plainCode = await runReceipts(
      ['show', runId, '--workspace', exampleWorkspace, '--runs-dir', runsDir],
      { cwd: root, home },
      plain.io,
    )
    expect(plainCode).toBe(0)
    expect(plain.stderr()).toBe('')
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain(`运行回执：${runId}`)
    expect(plain.stdout()).toContain('status: pending')
    expect(plain.stdout()).toContain('agents_invoked: ceo')
    expect(plain.stdout()).toContain('approvals: (none)')

    const jsonCapture = captureIo()
    const jsonCode = await runReceipts(
      ['show', runId, '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--json'],
      { cwd: root, home },
      jsonCapture.io,
    )
    expect(jsonCode).toBe(0)
    expect(jsonCapture.stderr()).toBe('')
    expect(jsonCapture.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      ok: boolean
      runId: string
      eventsCount: number
      receipt: { status: string; run_id: string; agents_invoked: string[] }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.runId).toBe(runId)
    expect(parsed.eventsCount).toBeGreaterThan(0)
    expect(parsed.receipt.status).toBe('pending')
    expect(parsed.receipt.run_id).toBe(runId)
    expect(parsed.receipt.agents_invoked).toEqual(['ceo'])
  })

  it('returns human text + AST code for missing runs and machine JSON on --json', async () => {
    const { root, home, runsDir } = await createMockRun()
    const plain = captureIo()
    const plainCode = await runReceipts(
      ['show', 'run-does-not-exist', '--workspace', exampleWorkspace, '--runs-dir', runsDir],
      { cwd: root, home },
      plain.io,
    )
    expect(plainCode).toBe(1)
    expect(plain.stderr()).toContain(CLI_ERROR_CODES.AST_RUN_NOT_FOUND)
    expect(plain.stdout()).toBe('')

    const jsonCapture = captureIo()
    const jsonCode = await runReceipts(
      ['show', 'run-does-not-exist', '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--json'],
      { cwd: root, home },
      jsonCapture.io,
    )
    expect(jsonCode).toBe(1)
    expect(jsonCapture.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(jsonCapture.stdout()) as { ok: boolean; error: { code: string; message: string } }
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe(CLI_ERROR_CODES.AST_RUN_NOT_FOUND)

    const help = captureIo()
    expect(await runReceipts(['--help'], { cwd: root, home }, help.io)).toBe(0)
    expect(help.stdout()).toContain('Usage: ast receipts show <run-id>')

    const missingId = captureIo()
    expect(await runReceipts(['show', '--workspace', exampleWorkspace], { cwd: root, home }, missingId.io)).toBe(1)
    expect(missingId.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)
  })
})

describe('ast memory review', () => {
  it('reports the Phase E placeholder in plain and JSON output', async () => {
    const root = tempRoot()
    const capture = captureIo()
    expect(
      await runMemory(['review', '--workspace', exampleWorkspace], { cwd: root, home: root }, capture.io),
    ).toBe(0)
    expect(capture.stdout()).not.toMatch(ANSI_RE)
    expect(capture.stdout()).toContain('记忆库尚未创建')
    expect(capture.stdout()).toContain('.ast/memory/ast.sqlite')

    const jsonCapture = captureIo()
    expect(
      await runMemory(['review', '--workspace', exampleWorkspace, '--json'], { cwd: root, home: root }, jsonCapture.io),
    ).toBe(0)
    expect(jsonCapture.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      ok: boolean
      implemented: boolean
      candidates: unknown[]
    }
    expect(parsed).toEqual({ ok: true, implemented: false, candidates: [] })
  })

  it('uses the conductor memoryReview seam when a memory adapter is provided (Phase E ready)', async () => {
    const root = tempRoot()
    const entry: MemoryEntry = {
      schemaVersion: 1,
      memory_id: 'mem-1',
      layer: 'L3',
      status: 'candidate',
      scope: 'project',
      content: '项目偏好：中文交付',
      summary: '中文交付偏好',
      source_event_ids: ['evt-1'],
      risk: 'low',
      created_at: '2026-12-23T00:00:00.000Z',
    }
    const capture = captureIo()
    const code = await runMemory(
      ['review', '--workspace', exampleWorkspace, '--json'],
      { cwd: root, home: root, memory: { listReviewCandidates: () => [entry] } },
      capture.io,
    )
    expect(code).toBe(0)
    const parsed = JSON.parse(capture.stdout()) as {
      ok: boolean
      implemented: boolean
      candidates: MemoryEntry[]
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.implemented).toBe(true)
    expect(parsed.candidates).toEqual([entry])

    const plain = captureIo()
    await runMemory(
      ['review', '--workspace', exampleWorkspace],
      { cwd: root, home: root, memory: { listReviewCandidates: () => [entry] } },
      plain.io,
    )
    expect(plain.stdout()).toContain('待审候选记忆：1')
    expect(plain.stdout()).toContain('mem-1')
    expect(plain.stdout()).toContain('中文交付偏好')
  })

  it('shows help for unknown subcommands with a code', async () => {
    const capture = captureIo()
    expect(await runMemory(['--help'], {}, capture.io)).toBe(0)
    expect(capture.stdout()).toContain('Usage: ast memory review')
    const unknown = captureIo()
    expect(await runMemory(['bogus'], {}, unknown.io)).toBe(1)
    expect(unknown.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)
  })
})

describe('ast skills list', () => {
  it('lists role whitelists from the manifest in plain and JSON output', async () => {
    const root = tempRoot()
    const plain = captureIo()
    expect(await runSkills(['list', '--workspace', exampleWorkspace], { cwd: root, home: root }, plain.io)).toBe(0)
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('roles 15')
    expect(plain.stdout()).toContain('skills 884')
    expect(plain.stdout()).toContain('- ceo (CEO (Elon Musk))')

    const jsonCapture = captureIo()
    expect(
      await runSkills(['list', '--workspace', exampleWorkspace, '--json'], { cwd: root, home: root }, jsonCapture.io),
    ).toBe(0)
    expect(jsonCapture.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      ok: boolean
      contractHash: string
      roleCount: number
      skillCount: number
      filter: { role: string | null }
      roles: Array<{
        id: string
        name: string
        skills: { required: string[]; optional: string[]; harness_specific: string[]; recommended_external: string[] }
      }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.contractHash).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.roleCount).toBe(15)
    expect(parsed.skillCount).toBe(884)
    expect(parsed.filter).toEqual({ role: null })
    expect(parsed.roles).toHaveLength(15)
    const ceo = parsed.roles.find((role) => role.id === 'ceo')
    expect(ceo?.skills.required).toContain('executive-decision-system')
    expect(ceo?.skills.optional.length).toBeGreaterThan(0)
  })

  it('filters by --role and rejects unknown roles with AST_UNKNOWN_ROLE', async () => {
    const root = tempRoot()
    const capture = captureIo()
    expect(
      await runSkills(
        ['list', '--workspace', exampleWorkspace, '--role', 'ceo'],
        { cwd: root, home: root },
        capture.io,
      ),
    ).toBe(0)
    expect(capture.stdout()).toContain('ceo (CEO (Elon Musk))')
    expect(capture.stdout()).toContain('required:')

    const jsonCapture = captureIo()
    await runSkills(
      ['list', '--workspace', exampleWorkspace, '--role', 'ceo', '--json'],
      { cwd: root, home: root },
      jsonCapture.io,
    )
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      filter: { role: string | null }
      roles: Array<{ id: string }>
    }
    expect(parsed.filter.role).toBe('ceo')
    expect(parsed.roles.map((role) => role.id)).toEqual(['ceo'])

    const badPlain = captureIo()
    expect(
      await runSkills(['list', '--workspace', exampleWorkspace, '--role', 'nope'], { cwd: root, home: root }, badPlain.io),
    ).toBe(1)
    expect(badPlain.stderr()).toContain(AST_ERROR_CODES.AST_UNKNOWN_ROLE)

    const badJson = captureIo()
    expect(
      await runSkills(
        ['list', '--workspace', exampleWorkspace, '--role', 'nope', '--json'],
        { cwd: root, home: root },
        badJson.io,
      ),
    ).toBe(1)
    expect(badJson.stdout()).not.toMatch(ANSI_RE)
    expect((JSON.parse(badJson.stdout()) as { error: { code: string } }).error.code).toBe(
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )
  })
})

describe('ast version and top-level help', () => {
  it('prints version metadata in plain and JSON without ANSI', async () => {
    const plain = captureIo()
    expect(await runVersion([], plain.io)).toBe(0)
    expect(plain.stdout()).toContain('ast 0.0.0')
    expect(plain.stdout()).toMatch(/node v/)
    expect(plain.stdout()).toContain('dsh expected 0.3.0-rc.4')
    expect(plain.stdout()).not.toMatch(ANSI_RE)

    const jsonCapture = captureIo()
    expect(await runVersion(['--json'], jsonCapture.io)).toBe(0)
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      ok: boolean
      name: string
      version: string
      node: string
      dshExpectedVersion: string
    }
    expect(parsed).toMatchObject({
      ok: true,
      name: 'ast',
      version: '0.0.0',
      dshExpectedVersion: '0.3.0-rc.4',
    })
    expect(typeof parsed.node).toBe('string')
    expect(jsonCapture.stdout()).not.toMatch(ANSI_RE)
  })

  it('ast --help documents chat, sessions, receipts, memory, skills and version', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })
    expect(await main(['--help'])).toBe(0)
    expect(out).not.toMatch(ANSI_RE)
    for (const token of [
      'ast chat',
      'ast sessions list',
      'ast receipts show <run-id>',
      'ast memory review',
      'ast skills list',
      'ast version',
    ]) {
      expect(out).toContain(token)
    }
  })

  it('ast --version delegates to version output', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })
    expect(await main(['--version'])).toBe(0)
    expect(out).toContain('ast 0.0.0')
  })
})

describe('ast sessions list', () => {
  it('lists saved sessions in plain and JSON and handles empty state', async () => {
    const root = tempRoot()
    const sessionsDir = join(root, 'sessions')
    const store = new SessionStore(sessionsDir)
    store.save(sampleSession())

    const plain = captureIo()
    expect(
      await runSessions(['list', '--workspace', exampleWorkspace, '--sessions-dir', sessionsDir], { cwd: root, home: root }, plain.io),
    ).toBe(0)
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('chat-list-test')
    expect(plain.stdout()).toContain('messages=1')

    const jsonCapture = captureIo()
    expect(
      await runSessions(
        ['list', '--workspace', exampleWorkspace, '--sessions-dir', sessionsDir, '--json'],
        { cwd: root, home: root },
        jsonCapture.io,
      ),
    ).toBe(0)
    const parsed = JSON.parse(jsonCapture.stdout()) as {
      ok: boolean
      sessions: Array<{ id: string; messageCount: number; mode: string }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.sessions).toHaveLength(1)
    expect(parsed.sessions[0]).toMatchObject({ id: 'chat-list-test', messageCount: 1, mode: 'mock' })

    const emptyDir = join(root, 'empty')
    mkdirSync(emptyDir, { recursive: true })
    const emptyPlain = captureIo()
    expect(
      await runSessions(['list', '--workspace', exampleWorkspace, '--sessions-dir', emptyDir], { cwd: root, home: root }, emptyPlain.io),
    ).toBe(0)
    expect(emptyPlain.stdout()).toContain('暂无会话')

    const emptyJson = captureIo()
    expect(
      await runSessions(
        ['list', '--workspace', exampleWorkspace, '--sessions-dir', emptyDir, '--json'],
        { cwd: root, home: root },
        emptyJson.io,
      ),
    ).toBe(0)
    expect(JSON.parse(emptyJson.stdout())).toEqual({ ok: true, sessions: [] })

    const unknown = captureIo()
    expect(await runSessions(['bogus'], { cwd: root, home: root }, unknown.io)).toBe(1)
    expect(unknown.stderr()).toContain(CLI_ERROR_CODES.AST_UNKNOWN_COMMAND)
    const help = captureIo()
    expect(await runSessions(['--help'], { cwd: root, home: root }, help.io)).toBe(0)
    expect(help.stdout()).toContain('ast sessions list [options]')
    expect(help.stdout()).toContain('ast sessions show <session-id>')
  })

  it('previews a saved session in plain text and JSON', async () => {
    const root = tempRoot()
    const sessionsDir = join(root, 'sessions')
    const store = new SessionStore(sessionsDir)
    store.save(sampleSession())

    const plain = captureIo()
    expect(
      await runSessions(
        ['show', 'chat-list-test', '--workspace', exampleWorkspace, '--sessions-dir', sessionsDir],
        { cwd: root, home: root },
        plain.io,
      ),
    ).toBe(0)
    expect(plain.stdout()).toContain('chat-list-test')
    expect(plain.stdout()).toContain('你好')
    expect(plain.stdout()).not.toMatch(ANSI_RE)

    const jsonCapture = captureIo()
    expect(
      await runSessions(
        ['show', 'chat-list-test', '--workspace', exampleWorkspace, '--sessions-dir', sessionsDir, '--json'],
        { cwd: root, home: root },
        jsonCapture.io,
      ),
    ).toBe(0)
    expect(JSON.parse(jsonCapture.stdout())).toMatchObject({
      ok: true,
      session: { id: 'chat-list-test', messages: [{ text: '你好' }] },
    })

    const missingId = captureIo()
    expect(await runSessions(['show'], { cwd: root, home: root }, missingId.io)).toBe(1)
    expect(missingId.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const unknown = captureIo()
    expect(
      await runSessions(
        ['show', 'chat-missing', '--workspace', exampleWorkspace, '--sessions-dir', sessionsDir, '--json'],
        { cwd: root, home: root },
        unknown.io,
      ),
    ).toBe(1)
    expect(JSON.parse(unknown.stdout())).toMatchObject({ ok: false, error: { code: CLI_ERROR_CODES.AST_SESSION_NOT_FOUND } })

    const help = captureIo()
    expect(await runSessions(['show', '--help'], { cwd: root, home: root }, help.io)).toBe(0)
    expect(help.stdout()).toContain('ast sessions show <session-id>')
  })
})

describe('ast chat help and preconditions', () => {
  it('prints clear help with options and slash commands', async () => {
    const capture = captureIo()
    expect(await runChat(['--help'], {}, capture.io)).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(capture.stdout()).not.toMatch(ANSI_RE)
    expect(capture.stdout()).toContain('Usage: ast chat [options]')
    expect(capture.stdout()).toContain('--mock')
    expect(capture.stdout()).toContain('--resume [session-id]')
    expect(capture.stdout()).toContain('--mock-approval <action>')
    expect(capture.stdout()).toContain('/route /team /monitor /context /cost /skills /memory /receipt')
    expect(capture.stdout()).toContain('/rewind [N]')
    expect(capture.stdout()).toContain('/model [name] /effort [level]')
  })

  it('live mode without model config fails clearly without touching the network', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    mkdirSync(home, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const capture = captureIo()
    const code = await runChat(
      ['--workspace', workspace],
      { cwd: root, home, env: {} },
      capture.io,
    )
    expect(code).toBe(1)
    expect(capture.stdout()).toBe('')
    expect(capture.stderr()).toMatch(/AST_CONFIG_(MISSING|INVALID)/)
    expect(capture.stderr()).toContain('--mock')
    expect(existsSync(join(workspace, '.ast', 'chat-sessions'))).toBe(false)
    expect(existsSync(join(workspace, '.ast', 'runs'))).toBe(false)
  })

  it('rejects --mock-approval outside --mock and invalid numeric options with AST codes', async () => {
    const root = tempRoot()
    const capture = captureIo()
    const code = await runChat(
      ['--workspace', exampleWorkspace, '--mock-approval', 'deploy'],
      { cwd: root, home: root, env: {} },
      capture.io,
    )
    expect(code).toBe(1)
    expect(capture.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const badTimeout = captureIo()
    const timeoutCode = await runChat(
      ['--workspace', exampleWorkspace, '--mock', '--timeout-ms', 'abc'],
      { cwd: root, home: root, env: {} },
      badTimeout.io,
    )
    expect(timeoutCode).toBe(1)
    expect(badTimeout.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)
  })

  it('reports unknown options in Chinese with usage and guides --resume recovery', async () => {
    const bogus = captureIo()
    expect(await runChat(['--bogus'], {}, bogus.io)).toBe(1)
    expect(bogus.stderr()).toContain('未知选项：--bogus')
    expect(bogus.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)
    expect(bogus.stderr()).toContain('运行 ast chat --help 查看用法')
    expect(bogus.stderr()).not.toContain('Unknown option')

    const root = tempRoot()
    const missing = captureIo()
    const code = await runChat(
      [
        '--workspace',
        exampleWorkspace,
        '--mock',
        '--resume',
        'chat-nope',
        '--sessions-dir',
        join(root, 'sessions'),
      ],
      { cwd: root, home: join(root, 'home'), env: {} },
      missing.io,
    )
    expect(code).toBe(1)
    expect(missing.stderr()).toContain(CLI_ERROR_CODES.AST_SESSION_NOT_FOUND)
    expect(missing.stderr()).toContain('未找到会话：chat-nope')
    expect(missing.stderr()).toContain('去掉 --resume 重新启动')
    expect(missing.stderr()).toContain('/new')
    expect(missing.stderr()).not.toContain('live 模式需要模型配置')
  })

  it('main dispatches chat --help (dynamic TSX import) without network', async () => {
    forbidNetwork()
    let out = ''
    let err = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      err += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })
    expect(await main(['chat', '--help'])).toBe(0)
    expect(err).toBe('')
    expect(out).toContain('Usage: ast chat [options]')
  })
})
