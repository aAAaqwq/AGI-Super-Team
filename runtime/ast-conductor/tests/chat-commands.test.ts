import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  AstError,
  validateRuntimeManifest,
  type MemoryEntry,
  type Receipt,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import type { Conductor } from '../packages/conductor/src/index.js'
import { CLI_ERROR_CODES } from '../packages/cli/src/codes.js'
import { executeSlashCommand, parseSlashCommand } from '../packages/cli/src/commands/chat-commands.js'
import {
  SessionStore,
  resolveSessionsRoot,
  summarizeChatSession,
  type ChatSession,
} from '../packages/cli/src/sessions/store.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'ast-chat-commands-'))
  tempDirs.push(dir)
  return dir
}

function decision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: '梳理内部技术文档',
    primary: 'ceo',
    supporting: ['cto'],
    team_size: 2,
    escalation_reason: '跨职能技术方案',
    confidence: 0.86,
    assumption: 'mock 假设',
    policy_hash: manifest.sources.policy_hash,
    ...overrides,
  }
}

function receipt(runId = 'run-1'): Receipt {
  return {
    schemaVersion: 1,
    receipt_id: `receipt-${runId}`,
    run_id: runId,
    task_id: null,
    status: 'pending',
    contract_hash: manifest.contract_hash,
    policy_hash: manifest.sources.policy_hash,
    skill_refs: [{ skill_id: 'competitive-analysis', sha256: 'a'.repeat(64) }],
    agents_invoked: ['ceo', 'cto'],
    skills_invoked: [{ skill_id: 'competitive-analysis', sha256: 'a'.repeat(64) }],
    artifacts: [{ name: '决策备忘录', path: 'out/ceo.md' }],
    evidence: [],
    approvals: [{ action: 'deploy', granted: true, approver: 'user', at: '2026-12-23T00:00:03.000Z' }],
    extension_manifest: [],
    created_at: '2026-12-23T00:00:00.000Z',
    completed_at: '2026-12-23T00:00:04.000Z',
  }
}

function sessionWithRun(): ChatSession {
  return {
    schemaVersion: 1,
    id: 'chat-test-session',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:05.000Z',
    mode: 'mock',
    messages: [
      { id: 'm1', role: 'user', text: '梳理内部技术文档', at: '2026-12-23T00:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: '完成', at: '2026-12-23T00:00:04.000Z', runId: 'run-1' },
    ],
    runs: [
      {
        runId: 'run-1',
        goal: '梳理内部技术文档',
        mode: 'mock',
        startedAt: '2026-12-23T00:00:00.000Z',
        finishedAt: '2026-12-23T00:00:04.000Z',
        status: 'succeeded',
        receiptId: 'receipt-run-1',
        receiptStatus: 'pending',
        agent: 'ceo',
        children: ['child-run-1', 'child-run-2'],
        delegations: [
          {
            childRunId: 'child-run-1',
            status: 'succeeded',
            receiptStatus: 'pending',
            primary: 'cto',
            supporting: ['cfo'],
            roles: ['cto', 'cfo', 'governor'],
            governor: { decision: 'reject', reviewer: 'governor', rationale: '证据不足' },
            error: null,
          },
          {
            childRunId: 'child-run-2',
            status: 'failed',
            receiptStatus: 'failed',
            primary: 'cmo',
            supporting: [],
            roles: ['cmo'],
            governor: null,
            error: { code: 'AST_EXECUTOR_FAILED', message: 'cmo model failed' },
          },
        ],
        routing: decision(),
        tasks: [
          {
            task_id: 'task-1-ceo',
            role: 'ceo',
            wave: 0,
            depth: 0,
            node: 'primary',
            skills: ['competitive-analysis'],
            artifacts: ['决策备忘录'],
          },
          {
            task_id: 'task-2-cto',
            role: 'cto',
            wave: 1,
            depth: 1,
            node: 'supporting',
            skills: ['api-design-patterns'],
            artifacts: ['架构决策记录'],
          },
        ],
      },
    ],
    approvals: [],
    events: [{ seq: 1, at: '2026-12-23T00:00:00.000Z', type: 'run.started', runId: 'run-1' }],
  }
}

function fakeConductor(options: {
  memory?: () => Promise<{ implemented: boolean; candidates: MemoryEntry[] }>
  receipt?: (runId: string) => Promise<Receipt | null>
}): Pick<Conductor, 'getReceipt' | 'memoryReview'> {
  return {
    memoryReview:
      options.memory ??
      (async () => ({ implemented: false, candidates: [] as MemoryEntry[] })),
    getReceipt: options.receipt ?? (async () => receipt()),
  }
}

describe('slash command parsing', () => {
  it('parses commands and ignores non-slash input', () => {
    expect(parseSlashCommand('hello')).toBeNull()
    expect(parseSlashCommand(' /ROUTE ')).toEqual({ name: 'route', args: [] })
    expect(parseSlashCommand('/team extra')).toEqual({ name: 'team', args: ['extra'] })
    expect(parseSlashCommand('/')).toEqual({ name: '', args: [] })
  })
})

describe('slash commands', () => {
  const context = (overrides: Partial<Parameters<typeof executeSlashCommand>[1]> = {}) => ({
    session: sessionWithRun(),
    conductor: fakeConductor({}),
    manifest,
    ...overrides,
  })

  it('/route shows the latest routing hypothesis without starting a run', async () => {
    const result = await executeSlashCommand('/route', context())
    expect(result).not.toBeNull()
    expect(result?.kind).toBe('info')
    expect(result?.text).toContain('primary: ceo')
    expect(result?.text).toContain('supporting: cto')
    expect(result?.text).toContain('team_size: 2')
    expect(result?.text).toContain('confidence: 0.86')
    expect(result?.text).toContain('assumption: mock 假设')
  })

  it('/team shows latest delegation details from chatTurn results and ignores legacy routing/tasks', async () => {
    const result = await executeSlashCommand('/team', context())
    expect(result?.kind).toBe('info')
    expect(result?.text).toContain('最近一轮委派（run-1）')
    expect(result?.text).toContain('子 run child-run-1')
    expect(result?.text).toContain('角色 cto、cfo、governor')
    expect(result?.text).toContain('状态 succeeded')
    expect(result?.text).toContain('回执 pending')
    expect(result?.text).toContain('Governor：reject（未通过）')
    expect(result?.text).toContain('证据不足')
    expect(result?.text).toContain('子 run child-run-2')
    expect(result?.text).toContain('Governor：未要求复核')
    expect(result?.text).toContain('失败：cmo model failed [AST_EXECUTOR_FAILED]')
    expect(result?.text).toContain('children：child-run-1, child-run-2')
    expect(result?.text).not.toContain('task-1-ceo')
    expect(result?.text).not.toContain('competitive-analysis')
  })

  it('/skills lists loaded skills; falls back to manifest info when no run exists', async () => {
    const loaded = await executeSlashCommand('/skills', context())
    expect(loaded?.text).toContain('competitive-analysis')
    expect(loaded?.text).toContain('api-design-patterns')

    const empty: ChatSession = { ...sessionWithRun(), runs: [] }
    const fallback = await executeSlashCommand('/skills', context({ session: empty }))
    expect(fallback?.text).toContain('manifest')
    expect(fallback?.text).toContain('ast skills list')
  })

  it('/memory reports the Phase E placeholder and lists implemented candidates', async () => {
    const placeholder = await executeSlashCommand('/memory', context())
    expect(placeholder?.kind).toBe('info')
    expect(placeholder?.text).toContain('Phase E')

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
    const implemented = await executeSlashCommand(
      '/memory',
      context({ conductor: fakeConductor({ memory: async () => ({ implemented: true, candidates: [entry] }) }) }),
    )
    expect(implemented?.text).toContain('mem-1')
    expect(implemented?.text).toContain('中文交付偏好')

    const failing = await executeSlashCommand(
      '/memory',
      context({
        conductor: fakeConductor({
          memory: async () => {
            throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, '记忆不可读')
          },
        }),
      }),
    )
    expect(failing?.kind).toBe('error')
    expect(failing?.text).toContain('AST_POLICY_DENIED')
  })

  it('/receipt reads the latest run receipt and handles missing runs', async () => {
    const shown = await executeSlashCommand('/receipt', context())
    expect(shown?.kind).toBe('info')
    expect(shown?.text).toContain('status: pending')
    expect(shown?.text).toContain('approvals: 1')
    expect(shown?.text).toContain('deploy=granted')

    const none = await executeSlashCommand(
      '/receipt',
      context({ conductor: fakeConductor({ receipt: async () => null }) }),
    )
    expect(none?.kind).toBe('info')
    expect(none?.text).toContain('未找到运行回执')

    const empty: ChatSession = { ...sessionWithRun(), runs: [] }
    const noRuns = await executeSlashCommand('/receipt', context({ session: empty }))
    expect(noRuns?.text).toContain('尚无运行回执')
  })

  it('/help lists commands, /quit requests quit, unknown commands return human text + code', async () => {
    const help = await executeSlashCommand('/help', context())
    expect(help?.text).toContain('/route')
    expect(help?.text).toContain('/receipt')
    expect(help?.text).toContain('/quit')

    const quit = await executeSlashCommand('/quit', context())
    expect(quit?.quit).toBe(true)

    const unknown = await executeSlashCommand('/frobnicate', context())
    expect(unknown?.kind).toBe('error')
    expect(unknown?.text).toContain('未知命令')
    expect(unknown?.text).toContain(CLI_ERROR_CODES.AST_UNKNOWN_COMMAND)
  })
})

describe('session store', () => {
  it('creates, saves, loads and lists sessions with summaries', () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root, { clock: () => new Date('2026-12-23T00:00:00.000Z') })
    const created = store.create({ mode: 'mock' })
    expect(created.id).toMatch(/^chat-[0-9a-f-]+$/)
    expect(created.schemaVersion).toBe(1)

    const saved = store.save(sessionWithRun())
    expect(saved.id).toBe('chat-test-session')
    const loaded = store.load('chat-test-session')
    expect(loaded.session).toEqual(sessionWithRun())
    expect(loaded.path.startsWith(root)).toBe(true)

    const summaries = store.list()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({
      id: 'chat-test-session',
      mode: 'mock',
      messageCount: 2,
      runCount: 1,
      lastRunId: 'run-1',
      lastReceiptStatus: 'pending',
    })
    expect(summarizeChatSession(sessionWithRun()).approvalCount).toBe(0)
  })

  it('writes atomically, leaves no temp files, and does not persist absolute paths or secrets', () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root)
    store.save(sessionWithRun())
    const files = readdirSync(root)
    expect(files).toEqual(['chat-test-session.json'])
    const raw = readFileSync(join(root, files[0] as string), 'utf8')
    expect(raw).not.toContain(root)
    expect(raw).not.toMatch(/api[_-]?key/i)
    expect(existsSync(join(root, `${process.pid}.tmp`))).toBe(false)
  })

  it('rejects traversal/absolute ids and missing/corrupt sessions with AST codes', () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root)
    for (const bad of ['../evil', '/etc/passwd', '..', 'a/b', '.hidden']) {
      expect(() => store.load(bad)).toThrowError(
        expect.objectContaining({ code: AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN }),
      )
    }
    expect(() => store.load('chat-missing')).toThrowError(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_SESSION_NOT_FOUND }),
    )

    store.save(sessionWithRun())
    writeFileSync(join(root, 'chat-corrupt.json'), '{not json', 'utf8')
    expect(() => store.load('chat-corrupt')).toThrowError(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_SESSION_CORRUPT }),
    )

    writeFileSync(
      join(root, 'chat-mismatch.json'),
      JSON.stringify({ ...sessionWithRun(), id: 'chat-other' }),
      'utf8',
    )
    expect(() => store.load('chat-mismatch')).toThrowError(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_SESSION_CORRUPT }),
    )
  })

  it('refuses unsafe roots and symlinked session files', () => {
    expect(() => new SessionStore('/')).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN }),
    )
    const base = tempDir()
    const target = join(base, 'real')
    const link = join(base, 'link')
    const store = new SessionStore(target)
    store.save(sessionWithRun())
    symlinkSync(target, link)
    expect(() => new SessionStore(link)).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN }),
    )

    const root2 = join(base, 'root2')
    const store2 = new SessionStore(root2)
    store2.save(sessionWithRun())
    symlinkSync(join(target, 'chat-test-session.json'), join(root2, 'chat-linked.json'))
    expect(() => store2.load('chat-linked')).toThrowError(
      expect.objectContaining({ code: AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN }),
    )
    expect(lstatSync(target).isDirectory()).toBe(true)
  })

  it('resolves the default session root inside the workspace .ast directory', () => {
    const workspace = tempDir()
    expect(resolveSessionsRoot(workspace)).toBe(join(workspace, '.ast', 'chat-sessions'))
    expect(resolveSessionsRoot(workspace, 'custom', workspace)).toBe(join(workspace, 'custom'))
  })

  it('resumes context: loaded session feeds slash commands correctly', async () => {
    const root = join(tempDir(), 'sessions')
    const store = new SessionStore(root)
    const saved = store.save(sessionWithRun())
    const loaded = store.load(saved.id).session

    const route = await executeSlashCommand('/route', {
      session: loaded,
      conductor: fakeConductor({}),
      manifest,
    })
    expect(route?.text).toContain('primary: ceo')
    const team = await executeSlashCommand('/team', {
      session: loaded,
      conductor: fakeConductor({}),
      manifest,
    })
    expect(team?.text).toContain('child-run-1')
    expect(team?.text).not.toContain('task-1-ceo')
    expect(loaded.messages).toHaveLength(2)
  })
})
