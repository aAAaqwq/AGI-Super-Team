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
import {
  SLASH_COMMANDS,
  executeSlashCommand,
  formatHelp,
  parseSlashCommand,
} from '../packages/cli/src/commands/chat-commands.js'
import { chatItemsFromSession, formatSessionMarkdown } from '../packages/cli/src/render/chat.js'
import { displayWidth } from '../packages/cli/src/render/width.js'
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

  it('/team shows latest delegation details as readable label/value blocks', async () => {
    const result = await executeSlashCommand('/team', context())
    expect(result?.kind).toBe('info')
    const text = result?.text ?? ''
    expect(text).toContain('最近一轮委派（run-1）：')
    const blocks = text.split('\n\n')
    expect(blocks).toHaveLength(3)
    const first = blocks[1] ?? ''
    expect(first).toMatch(/子任务\s+child-run-1/)
    expect(first).toMatch(/执行状态\s+已完成/)
    expect(first).toMatch(/角色\s+cto、cfo、governor/)
    expect(first).toMatch(/复核\s+未通过 — 证据不足/)
    expect(first).not.toContain('未通过复核')
    expect(first).not.toContain('回执 pending')
    expect(text).not.toContain('primary=')
    expect(text).not.toContain('supporting=')
    expect(text).not.toContain('(none)')
    expect(text).not.toContain('children：')
    const second = blocks[2] ?? ''
    expect(second).toMatch(/子任务\s+child-run-2/)
    expect(second).toMatch(/执行状态\s+失败 · 回执 failed/)
    expect(second).toMatch(/角色\s+cmo/)
    expect(second).toMatch(/复核\s+无需复核/)
    expect(second).toMatch(/失败\s+cmo model failed \[AST_EXECUTOR_FAILED\]/)
    expect(text).not.toContain('task-1-ceo')
    expect(text).not.toContain('competitive-analysis')
  })

  it('/team shows a verified receipt but hides an incomplete pending one', async () => {
    const base = sessionWithRun()
    const delegated = base.runs[0]!
    const session: ChatSession = {
      ...base,
      runs: [
        {
          ...delegated,
          delegations: [
            { ...delegated.delegations![0]!, childRunId: 'child-pending', receiptStatus: 'pending' },
            { ...delegated.delegations![1]!, childRunId: 'child-verified', receiptStatus: 'verified', status: 'succeeded', error: null },
          ],
        },
      ],
    }
    const result = await executeSlashCommand('/team', context({ session }))
    const blocks = (result?.text ?? '').split('\n\n')
    const pendingBlock = blocks.find((block) => block.includes('child-pending')) ?? ''
    expect(pendingBlock).toMatch(/子任务\s+child-pending/)
    expect(pendingBlock).toMatch(/执行状态\s+已完成/)
    expect(pendingBlock).not.toContain('回执')
    const verifiedBlock = blocks.find((block) => block.includes('child-verified')) ?? ''
    expect(verifiedBlock).toMatch(/子任务\s+child-verified/)
    expect(verifiedBlock).toMatch(/执行状态\s+已完成 · 回执 verified/)
    expect(verifiedBlock).toMatch(/角色\s+cmo/)
  })

  it('/team finds the last run that actually delegated after follow-ups and /ask turns', async () => {
    const base = sessionWithRun()
    const delegated = base.runs[0]!
    const { routing: _routing, ...delegatedWithoutRouting } = delegated
    const followUp = {
      ...delegatedWithoutRouting,
      runId: 'run-follow-up',
      goal: '追问',
      agent: 'cto',
      children: [],
      delegations: [],
    }
    const session: ChatSession = { ...base, runs: [delegated, followUp] }
    const result = await executeSlashCommand('/team', context({ session }))
    expect(result?.text).toContain('最近一轮委派（run-1）')
    expect(result?.text).toContain('child-run-1')
    expect(result?.text).not.toContain('最近一轮没有委派')

    const running: ChatSession = {
      ...base,
      runs: [
        delegated,
        {
          ...delegated,
          runId: 'run-running',
          status: 'running',
          children: ['child-running'],
          delegations: [
            {
              childRunId: 'child-running',
              status: 'succeeded',
              receiptStatus: 'pending',
              primary: 'cto',
              supporting: [],
              roles: ['cto'],
              governor: null,
              error: null,
            },
          ],
        },
      ],
    }
    const inProgress = await executeSlashCommand('/team', context({ session: running }))
    expect(inProgress?.text).toContain('进行中委派（run-running）')
    expect(inProgress?.text).toContain('child-running')

    const runningWithoutDelegation: ChatSession = {
      ...base,
      runs: [delegated, { ...followUp, runId: 'run-running', status: 'running' }],
    }
    const fallback = await executeSlashCommand('/team', context({ session: runningWithoutDelegation }))
    expect(fallback?.text).toContain('最近一轮委派（run-1）')

    const childrenOnly: ChatSession = {
      ...base,
      runs: [{ ...delegated, delegations: [], children: ['child-only'] }],
    }
    const childrenResult = await executeSlashCommand('/team', context({ session: childrenOnly }))
    expect(childrenResult?.text).toContain('子任务：child-only（无委派明细）')
  })

  it('/team translates statuses to Chinese and shortens UUID run ids', async () => {
    const base = sessionWithRun()
    const template = base.runs[0]!.delegations![0]!
    const runningDelegation = {
      ...template,
      childRunId: 'run-c52f880e-e514-4470-8177-18fe7fd9227c',
      status: 'running',
      receiptStatus: 'pending',
      governor: null,
      error: null,
    } as unknown as typeof template
    const cancelledDelegation = {
      ...template,
      childRunId: 'run-b1000001-e514-4470-8177-18fe7fd9227c',
      status: 'cancelled',
      receiptStatus: 'failed',
      roles: ['cto'],
      primary: 'cto',
      supporting: [],
      governor: null,
      error: null,
    } as const
    const session: ChatSession = {
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          runId: 'run-d17cb831-ea59-403f-b649-38a258a55460',
          children: [],
          delegations: [runningDelegation, cancelledDelegation],
        },
      ],
    }
    const text = (await executeSlashCommand('/team', context({ session })))?.text ?? ''
    expect(text).toContain('最近一轮委派（run-d17cb831）：\n\n  子任务    run-c52f880e')
    expect(text).toMatch(/执行状态\s+进行中/)
    expect(text).toMatch(/子任务\s+run-b1000001/)
    expect(text).toMatch(/执行状态\s+已取消 · 回执 failed/)
    expect(text).not.toContain('d17cb831-ea59')
    expect(text).not.toContain('c52f880e-e514')
  })

  it('/team says 尚未发生委派 when no run delegated, and translates pending governor reasons', async () => {
    const base = sessionWithRun()
    const noDelegations = await executeSlashCommand(
      '/team',
      context({ session: { ...base, runs: [{ ...base.runs[0]!, children: [], delegations: [] }] } }),
    )
    expect(noDelegations?.text).toBe('尚未发生委派。')
    expect(noDelegations?.text).not.toContain('最近一轮没有委派')

    const empty = await executeSlashCommand('/team', context({ session: { ...base, runs: [] } }))
    expect(empty?.text).toBe('尚未发生委派；先发送一条任务。')

    const pendingGovernor = sessionWithRun()
    const governorRun = {
      ...pendingGovernor.runs[0]!,
      delegations: [
        {
          childRunId: 'child-pending',
          status: 'succeeded' as const,
          receiptStatus: 'pending' as const,
          primary: 'cto',
          supporting: [],
          roles: ['cto', 'governor'],
          governor: {
            decision: 'pending',
            reviewer: 'governor',
            rationale: 'Missing structured governor.review tool event',
          },
          error: null,
        },
      ],
    }
    const pending = await executeSlashCommand(
      '/team',
      context({ session: { ...pendingGovernor, runs: [governorRun] } }),
    )
    expect(pending?.text).toMatch(/复核\s+待定 — 尚未收到复核结论/)
    expect(pending?.text).not.toContain('未通过复核')
    expect(pending?.text).not.toContain('结构化')
    expect(pending?.text).not.toContain('Missing structured governor.review tool event')
  })

  it('/skills lists loaded skills; falls back to the skills-list hint when no run exists', async () => {
    const loaded = await executeSlashCommand('/skills', context())
    expect(loaded?.text).toContain('competitive-analysis')
    expect(loaded?.text).toContain('api-design-patterns')

    const empty: ChatSession = { ...sessionWithRun(), runs: [] }
    const fallback = await executeSlashCommand('/skills', context({ session: empty }))
    expect(fallback?.text).toContain('尚无技能加载记录')
    expect(fallback?.text).toContain('ast skills list')
    expect(fallback?.text).not.toContain('manifest')
  })

  it('/memory reports the placeholder and lists implemented candidates', async () => {
    const placeholder = await executeSlashCommand('/memory', context())
    expect(placeholder?.kind).toBe('info')
    expect(placeholder?.text).toBe('暂无待审候选记忆。')
    expect(placeholder?.text).not.toContain('Phase E')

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

  it('/help fits in ~14 lines at 100 columns with aligned descriptions and a separated hint', async () => {
    const help = await executeSlashCommand('/help', context({ columns: 100 }))
    const lines = help?.text.split('\n') ?? []
    expect(lines[0]).toBe('可用命令：')
    expect(lines.length).toBeLessThanOrEqual(15)
    const hintIndex = lines.findIndex((line) => line.startsWith('提示：'))
    expect(hintIndex).toBeGreaterThan(0)
    expect(lines[hintIndex - 1]).toBe('')
    expect(lines[hintIndex]).toContain('Ctrl-C')
    expect(lines[hintIndex]).not.toContain('直接输入任务')
    expect(lines[hintIndex]).not.toContain('/shortcuts')
    const rows = lines.filter((line) => line.startsWith('  /'))
    expect(rows.length).toBeGreaterThan(10)
    const commandTexts = rows.map((line) => /^(  .*?) {2,}.+$/.exec(line)?.[1] ?? '')
    const widestCommand = Math.max(...commandTexts.map((text) => displayWidth(text)))
    const descriptionColumns = rows.map((line) => {
      const match = /^  (.*?) {2,}(.+)$/.exec(line)
      expect(match).not.toBeNull()
      const description = match?.[2] ?? ''
      return displayWidth(line.slice(0, line.length - description.length))
    })
    expect(new Set(descriptionColumns).size).toBe(1)
    // Keep a readable gap (not a bare two spaces) after the widest command.
    expect(descriptionColumns[0]).toBe(widestCommand + 4)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(100)
    expect(help?.text).not.toContain('defaultModel')
    expect(help?.text).not.toContain('/cost')
    expect(help?.text).not.toContain('用量与费用')
    expect(help?.text).not.toContain('当前未记录')
    for (const command of SLASH_COMMANDS) expect(help?.text).toContain(command)
  })

  it('/help packs commands inline on narrow terminals so 46 columns fit without continuations', async () => {
    const narrow = await executeSlashCommand('/help', context({ columns: 46 }))
    expect(narrow?.text).toBe(formatHelp(46))
    const lines = narrow?.text.split('\n') ?? []
    expect(lines[0]).toBe('可用命令：')
    expect(lines.length).toBeLessThanOrEqual(15)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    const hintIndex = lines.findIndex((line) => line.startsWith('提示：'))
    expect(hintIndex).toBeGreaterThan(0)
    expect(lines[hintIndex - 1]).toBe('')
    for (const command of SLASH_COMMANDS) expect(narrow?.text).toContain(command)
    // Merged rows keep the full table inside a 46×20 viewport.
    expect(lines.some((line) => line.includes('/clear') && line.includes('/new'))).toBe(true)
    expect(lines.some((line) => line.includes('/doctor'))).toBe(true)
    expect(narrow?.text).not.toContain('/cost')
    expect(lines.some((line) => line.startsWith('    '))).toBe(false)
    for (const line of lines.slice(1)) {
      if (line.length === 0 || line.startsWith('提示：')) continue
      expect(line.startsWith('  ')).toBe(true)
      expect(line.trim().length).toBeGreaterThan(0)
    }
  })

  it('/help keeps wrapped continuations attached to their command row on very narrow terminals', () => {
    const lines = formatHelp(32).split('\n')
    expect(lines[0]).toBe('可用命令：')
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(32)
    const hintIndex = lines.findIndex((line) => line.startsWith('提示：'))
    expect(hintIndex).toBeGreaterThan(0)
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('    ')) continue
      const previous = lines[index - 1] ?? ''
      expect(previous.length).toBeGreaterThan(0)
      if (index < hintIndex) expect(previous.startsWith('  ')).toBe(true)
    }
    const text = lines.join('\n')
    for (const command of SLASH_COMMANDS) expect(text).toContain(command)
  })

  it('/history and /export attribute assistant turns to the role that answered', async () => {
    const session: ChatSession = {
      ...sessionWithRun(),
      messages: [
        { id: 'u1', role: 'user', text: '预算多少', at: '2026-12-23T00:00:00.000Z' },
        {
          id: 'a1',
          role: 'assistant',
          text: '预算充足',
          at: '2026-12-23T00:00:01.000Z',
          runId: 'run-cfo',
          agent: 'cfo',
        },
      ],
      runs: [
        {
          runId: 'run-cfo',
          goal: '预算多少',
          mode: 'mock',
          startedAt: '2026-12-23T00:00:00.000Z',
          status: 'succeeded',
          agent: 'cfo',
        },
      ],
    }
    const history = await executeSlashCommand('/history', context({ session }))
    expect(history?.text).toContain('助手 · cfo')
    expect(history?.text).toContain('预算充足')
    expect(formatSessionMarkdown(session)).toContain('## 助手（cfo）')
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
    expect(() => store.load('chat-missing')).toThrowError(/\/new/)
    expect(() => store.load('chat-missing')).toThrowError(/ast sessions list/)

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

  it('restored transcript labels assistant items from message.agent or run.agent', () => {
    const session: ChatSession = {
      ...sessionWithRun(),
      messages: [
        { id: 'u1', role: 'user', text: '问题', at: '2026-12-23T00:00:00.000Z' },
        { id: 'a1', role: 'assistant', text: '运行记录里的角色', at: '2026-12-23T00:00:01.000Z', runId: 'run-1' },
        {
          id: 'a2',
          role: 'assistant',
          text: '消息自带的角色',
          at: '2026-12-23T00:00:02.000Z',
          runId: 'run-unknown',
          agent: 'cto',
        },
        { id: 'a3', role: 'assistant', text: '旧记录', at: '2026-12-23T00:00:03.000Z' },
      ],
    }
    const items = chatItemsFromSession(session, { resumed: true })
    const assistants = items.filter((item) => item.kind === 'assistant')
    expect(assistants.map((item) => item.role)).toEqual(['ceo', 'cto', 'assistant'])
  })
})
