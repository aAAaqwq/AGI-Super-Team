import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AST_ERROR_CODES, validateProjectConfig, type Receipt } from '@ast/contracts'
import { validateReceipt } from '../../packages/conductor/src/run/receipt.js'
import {
  DSH_SESSION_ERROR_CODES,
  DshSessionError,
  type DshSessionLike,
  type DshSessionOptions,
} from '../../packages/runtime-dsh/src/session.js'
import { runRun, type RunIo } from '../../packages/cli/src/commands/run.js'
import { main } from '../../packages/cli/src/index.js'
import { callAstDelegate, createFakeDshRuntime } from '../helpers/fake-dsh.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const exampleWorkspace = join(packageRoot, 'examples', 'project-overlay')
const exampleConfigPath = join(exampleWorkspace, '.ast', 'config.json')

const tempDirs: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-e2e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function captureIo(): { io: RunIo; stdout: () => string; stderr: () => string } {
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

function forbidNetwork(): void {
  vi.stubGlobal('fetch', () => {
    throw new Error('network access is forbidden in ast-run e2e tests')
  })
}

function writeOverlayConfig(workspace: string, ref: string): void {
  mkdirSync(join(workspace, '.ast'), { recursive: true })
  writeFileSync(
    join(workspace, '.ast', 'config.json'),
    `${JSON.stringify(
      {
        version: 1,
        contract: { source: 'agi-super-team', ref },
        execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

function writeModelConfig(root: string): Record<string, string> {
  const configPath = join(root, 'models.json')
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        baseURL: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'AST_TEST_API_KEY',
        defaultModel: 'test-model',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { AST_CONFIG: configPath, AST_TEST_API_KEY: 'test-key-not-real' }
}

describe('examples/project-overlay/.ast/config.json', () => {
  it('is a valid ProjectConfig pinned to the manifest AGI commit', () => {
    const manifest = JSON.parse(
      readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
    ) as { source: { commit: string } }
    const config = validateProjectConfig(JSON.parse(readFileSync(exampleConfigPath, 'utf8')) as unknown)
    expect(config.version).toBe(1)
    expect(config.contract.ref).toBe(manifest.source.commit)
    expect(config.execution).toEqual({ executor: 'dsh', profile: 'ast-conductor', workspace: '.' })
  })
})

describe('ast run --mock end-to-end', () => {
  it('runs a one-shot CEO turn, prints turn/delegations/events and persists a pending receipt', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    const capture = captureIo()
    const goal = '梳理内部技术文档结构并给出技术方案'

    const code = await runRun(
      [goal, '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--mock'],
      { cwd: root, home, env: {} },
      capture.io,
    )

    const out = capture.stdout()
    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(out).not.toMatch(/\u001b\[/)

    expect(out).toContain('AST run (mock)')
    expect(out).toContain(`goal: ${goal}`)
    expect(out).toContain('agent: ceo')

    // CEO turn section: direct answer without delegating.
    expect(out).toContain('== 会话回合 ==')
    expect(out).toContain('status: succeeded')
    expect(out).toContain('agents_invoked: ceo')
    expect(out).toContain('children: (none)')
    expect(out).toContain('answer:')
    expect(out).toContain(`[mock] ceo 收到：${goal}`)
    expect(out).toContain('== 委派 ==')
    expect(out).toContain('(none)')

    // Process events carry the chat control event and terminal receipt.
    expect(out).toContain('== 过程事件 ==')
    expect(out).toContain('chat.turn.started')
    expect(out).toContain('receipt')

    // Receipt footer + persisted artifacts.
    expect(out).toContain('== 回执 ==')
    expect(out).toContain('status: pending')
    expect(out).toContain('contract_hash: ')
    expect(out).toContain('policy_hash: ')
    const chatId = /chatId: (run-[0-9a-f-]+)/.exec(out)?.[1]
    expect(chatId).toBeTruthy()
    const runIdMatch = /runId: (run-[0-9a-f-]+)/.exec(out)
    expect(runIdMatch?.[1]).toBeTruthy()
    const runId = runIdMatch?.[1] as string
    const receiptPath = join(runsDir, runId, 'receipt.json')
    expect(out).toContain(receiptPath)
    expect(existsSync(receiptPath)).toBe(true)
    expect(existsSync(join(runsDir, runId, 'events.jsonl'))).toBe(true)

    const receipt = validateReceipt(JSON.parse(readFileSync(receiptPath, 'utf8')) as unknown)
    expect(receipt.run_id).toBe(runId)
    expect(receipt.status).toBe('pending')
    expect(receipt.agents_invoked).toEqual(['ceo'])
    expect(receipt.contract_hash).toMatch(/^[0-9a-f]{64}$/)

    const eventsLines = readFileSync(join(runsDir, runId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
    expect(eventsLines.length).toBeGreaterThanOrEqual(3)
    for (const line of eventsLines) expect(() => JSON.parse(line)).not.toThrow()

    // One-shot chat home is cleaned up; no persistent chat session is stored.
    expect(existsSync(join(exampleWorkspace, '.ast', 'dsh-home', chatId as string))).toBe(false)
    expect(existsSync(join(exampleWorkspace, '.ast', 'chat-sessions'))).toBe(false)
  })

  it('emits parseable JSON without ANSI via --json', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    const capture = captureIo()
    const goal = '梳理内部技术文档结构并给出技术方案'

    const code = await runRun(
      [goal, '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--mock', '--json'],
      { cwd: root, home, env: {} },
      capture.io,
    )

    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(capture.stdout()).not.toMatch(/\u001b\[/)
    const report = JSON.parse(capture.stdout()) as {
      ok: boolean
      mode: string
      runId: string
      chatId: string
      goal: string
      workspace: string
      kitId: string | null
      agent: string
      status: string
      text: string
      agents: string[]
      children: string[]
      delegations: unknown[]
      events: Array<{ type: string }>
      receipt: unknown
      receiptPath: string
      eventsPath: string
      contractHash: string
      policyHash: string
    }

    expect(report.ok).toBe(true)
    expect(report.mode).toBe('mock')
    expect(report.runId).toMatch(/^run-/)
    expect(report.chatId).toMatch(/^run-/)
    expect(report.goal).toBe(goal)
    expect(report.workspace).toBe(exampleWorkspace)
    expect(report.kitId).toBeNull()
    expect(report.agent).toBe('ceo')
    expect(report.status).toBe('pending')
    expect(report.text).toBe(`[mock] ceo 收到：${goal}`)
    expect(report.agents).toEqual(['ceo'])
    expect(report.children).toEqual([])
    expect(report.delegations).toEqual([])
    const types = new Set(report.events.map((event) => event.type))
    for (const expected of ['chat.turn.started', 'text', 'receipt']) {
      expect(types.has(expected)).toBe(true)
    }
    expect(existsSync(report.receiptPath)).toBe(true)
    expect(existsSync(report.eventsPath)).toBe(true)
    const receipt = validateReceipt(report.receipt)
    expect(receipt.status).toBe('pending')
    expect(receipt.run_id).toBe(report.runId)
    expect(report.contractHash).toBe(receipt.contract_hash)
    expect(report.policyHash).toBe(receipt.policy_hash)
    expect(existsSync(join(exampleWorkspace, '.ast', 'dsh-home', report.chatId))).toBe(false)
  })

  it('fails loud on an invalid manifest with human text + AST code and non-zero exit', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const manifestPath = join(root, 'bad-manifest.json')
    writeFileSync(manifestPath, '{"schemaVersion":1}\n', 'utf8')
    const capture = captureIo()

    const code = await runRun(
      ['梳理内部技术文档结构', '--workspace', root, '--runs-dir', join(root, 'runs'), '--mock', '--manifest', manifestPath],
      { cwd: root, home, env: {} },
      capture.io,
    )

    expect(code).toBe(1)
    expect(capture.stdout()).toBe('')
    expect(capture.stderr()).toContain('runtime-manifest')
    expect(capture.stderr()).toMatch(/\[AST_[A-Z_]+\]/)

    // Missing manifest file -> AST_MANIFEST_INVALID in JSON mode.
    const captureJson = captureIo()
    const codeJson = await runRun(
      [
        '梳理内部技术文档结构',
        '--workspace',
        root,
        '--runs-dir',
        join(root, 'runs'),
        '--mock',
        '--json',
        '--manifest',
        join(root, 'missing.json'),
      ],
      { cwd: root, home, env: {} },
      captureJson.io,
    )
    expect(codeJson).toBe(1)
    expect(captureJson.stderr()).toBe('')
    const parsed = JSON.parse(captureJson.stdout()) as { ok: boolean; error: { code: string; message: string } }
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe(AST_ERROR_CODES.AST_MANIFEST_INVALID)
    expect(parsed.error.message).toContain('runtime-manifest')
  })

  it('fails loud when live mode has no model config (no network call)', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    mkdirSync(home, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const capture = captureIo()

    const code = await runRun(
      ['梳理内部技术文档结构', '--workspace', workspace, '--runs-dir', join(root, 'runs')],
      { cwd: root, home, env: {} },
      capture.io,
    )

    expect(code).toBe(1)
    expect(capture.stdout()).toBe('')
    expect(capture.stderr()).toContain('模型配置')
    expect(capture.stderr()).toContain('AST_CONFIG_MISSING')
  })

  it('rejects a project config pinned to a different AGI commit (AST_CONTRACT_STALE)', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'project')
    mkdirSync(home, { recursive: true })
    writeOverlayConfig(workspace, '0'.repeat(40))
    const capture = captureIo()

    const code = await runRun(
      ['梳理内部技术文档结构', '--workspace', workspace, '--runs-dir', join(root, 'runs'), '--mock'],
      { cwd: root, home, env: {} },
      capture.io,
    )

    expect(code).toBe(1)
    expect(capture.stderr()).toContain('AST_CONTRACT_STALE')
    expect(capture.stderr()).toContain('runtime-manifest')
  })
})

describe('ast run live path (scripted dsh session, no network)', () => {
  it('routes through conductor.chatTurn as the coordinator and cleans its one-shot dsh home', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const env = writeModelConfig(root)
    const runtime = createFakeDshRuntime()
    const seen: DshSessionOptions[] = []
    const factory = (options: DshSessionOptions): DshSessionLike => {
      seen.push(options)
      return runtime.factory(options)
    }
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({ type: 'text', text: `CEO 回答：${input}` })
      return { text: `CEO 回答：${input}` }
    })
    const goal = '梳理内部技术文档结构并给出技术方案'
    const capture = captureIo()

    const code = await runRun(
      [goal, '--workspace', workspace, '--runs-dir', runsDir, '--json'],
      { cwd: root, home, env, sessionFactory: factory },
      capture.io,
    )

    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(capture.stdout()).not.toMatch(/\u001b\[/)
    const report = JSON.parse(capture.stdout()) as {
      ok: boolean
      mode: string
      runId: string
      chatId: string
      agent: string
      status: string
      text: string
      agents: string[]
      children: string[]
      delegations: unknown[]
      events: Array<{ type: string }>
      receipt: unknown
      receiptPath: string
    }
    expect(report.ok).toBe(true)
    expect(report.mode).toBe('live')
    expect(report.agent).toBe('ceo')
    expect(report.status).toBe('pending')
    expect(report.text).toBe(`CEO 回答：${goal}`)
    expect(report.agents).toEqual(['ceo'])
    expect(report.children).toEqual([])
    expect(report.delegations).toEqual([])
    expect(report.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['chat.turn.started', 'text', 'receipt']),
    )
    const receipt = validateReceipt(report.receipt)
    expect(receipt.status).toBe('pending')
    expect(receipt.agents_invoked).toEqual(['ceo'])
    expect(existsSync(report.receiptPath)).toBe(true)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      roleId: 'ceo',
      resume: false,
      workspace: resolve(workspace),
      dshHome: join(resolve(workspace), '.ast', 'dsh-home', report.chatId),
    })
    expect(seen[0]?.delegateMcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    // Cleanup policy: run-specific dsh home is removed and nothing lands in chat-sessions.
    expect(existsSync(join(resolve(workspace), '.ast', 'dsh-home', report.chatId))).toBe(false)
    expect(existsSync(join(resolve(workspace), '.ast', 'chat-sessions'))).toBe(false)
  })

  it('reports CEO delegations, child runs and agent lineage from a single ast_delegate call', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const env = writeModelConfig(root)
    const runtime = createFakeDshRuntime()
    const outcomes: Awaited<ReturnType<typeof callAstDelegate>>[] = []
    runtime.setBehavior('cto', ({ emit }) => {
      emit({ type: 'artifact', name: 'design.md', path: 'out/design.md', description: '技术方案' })
      return { text: 'CTO 交付：技术方案', artifacts: [{ name: 'design.md', path: 'out/design.md' }] }
    })
    runtime.setBehavior('ceo', async ({ options, emit }) => {
      const args = { brief: '梳理内部技术文档结构并给出技术方案', primary: 'cto' }
      emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'start', input: args })
      const outcome = await callAstDelegate(options, args)
      outcomes.push(outcome)
      emit({ type: 'text', text: 'CEO 综合回答：已汇总 CTO 方案' })
      return { text: 'CEO 综合回答：已汇总 CTO 方案' }
    })
    const capture = captureIo()

    const code = await runRun(
      ['梳理内部技术文档结构并给出技术方案', '--workspace', workspace, '--runs-dir', runsDir, '--json'],
      { cwd: root, home, env, sessionFactory: runtime.factory },
      capture.io,
    )

    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.isError).toBe(false)
    const report = JSON.parse(capture.stdout()) as {
      ok: boolean
      mode: string
      runId: string
      chatId: string
      text: string
      agents: string[]
      children: string[]
      delegations: Array<{
        childRunId: string
        status: string
        receiptStatus: string
        primary: string
        supporting: string[]
        roles: string[]
      }>
      events: Array<{ type: string; role?: string; primary?: string; childRunId?: string }>
      receipt: { children?: string[]; agents_invoked: string[] }
      receiptPath: string
    }
    expect(report.ok).toBe(true)
    expect(report.mode).toBe('live')
    expect(report.text).toBe('CEO 综合回答：已汇总 CTO 方案')
    expect(report.agents).toEqual(expect.arrayContaining(['ceo', 'cto']))
    expect(report.children).toHaveLength(1)
    const delegation = report.delegations[0]!
    expect(delegation).toMatchObject({
      childRunId: report.children[0],
      status: 'succeeded',
      receiptStatus: 'pending',
      primary: 'cto',
      supporting: [],
    })
    expect(delegation.roles).toEqual(expect.arrayContaining(['cto']))
    expect(report.receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto']))
    expect(report.receipt.children).toEqual(report.children)

    const types = new Set(report.events.map((event) => event.type))
    for (const expected of ['chat.turn.started', 'delegation.started', 'delegation.finished', 'task.status', 'receipt']) {
      expect(types.has(expected)).toBe(true)
    }

    const childReceiptPath = join(runsDir, report.children[0] as string, 'receipt.json')
    expect(existsSync(childReceiptPath)).toBe(true)
    const childReceipt = validateReceipt(JSON.parse(readFileSync(childReceiptPath, 'utf8')) as unknown)
    expect(childReceipt).toMatchObject({
      run_id: report.children[0],
      parent_run_id: report.runId,
      status: 'pending',
      agents_invoked: expect.arrayContaining(['cto']),
    })
    expect(existsSync(join(resolve(workspace), '.ast', 'dsh-home', report.chatId))).toBe(false)
  })

  it('fails with human text + AST code, a failed receipt and non-zero exit on a model error', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const env = writeModelConfig(root)
    const runtime = createFakeDshRuntime()
    runtime.setBehavior('ceo', () => {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_TURN_ERROR,
        '模型调用失败：上游返回 500',
      )
    })
    const goal = '梳理内部技术文档结构并给出技术方案'

    const plain = captureIo()
    const plainCode = await runRun(
      [goal, '--workspace', workspace, '--runs-dir', runsDir],
      { cwd: root, home, env, sessionFactory: runtime.factory },
      plain.io,
    )
    expect(plainCode).toBe(1)
    expect(plain.stdout()).toBe('')
    expect(plain.stderr()).toContain('运行失败：模型调用失败：上游返回 500 [AST_DSH_TURN_ERROR]')
    const runIdMatch = /runId：(run-[0-9a-f-]+)/.exec(plain.stderr())
    expect(runIdMatch?.[1]).toBeTruthy()
    const runId = runIdMatch?.[1] as string
    const receiptPath = join(runsDir, runId, 'receipt.json')
    expect(plain.stderr()).toContain(`receipt：${receiptPath}`)
    expect(existsSync(receiptPath)).toBe(true)
    const receipt = validateReceipt(JSON.parse(readFileSync(receiptPath, 'utf8')) as unknown)
    expect(receipt.status).toBe('failed')
    expect(receipt.error).toEqual({
      code: 'AST_DSH_TURN_ERROR',
      message: '模型调用失败：上游返回 500',
    })

    const json = captureIo()
    const jsonCode = await runRun(
      [goal, '--workspace', workspace, '--runs-dir', runsDir, '--json'],
      { cwd: root, home, env, sessionFactory: runtime.factory },
      json.io,
    )
    expect(jsonCode).toBe(1)
    expect(json.stderr()).toBe('')
    expect(json.stdout()).not.toMatch(/\u001b\[/)
    const parsed = JSON.parse(json.stdout()) as {
      ok: boolean
      error: { code: string; message: string; runId: string }
      receipt: Receipt
      receiptPath: string
    }
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe('AST_DSH_TURN_ERROR')
    expect(parsed.error.message).toContain('模型调用失败')
    expect(parsed.error.runId).toMatch(/^run-/)
    expect(parsed.receipt.status).toBe('failed')
    expect(parsed.receiptPath).toBeTruthy()
    expect(existsSync(parsed.receiptPath)).toBe(true)

    // Failed runs still clean up their one-shot chat home.
    const dshHomeRoot = join(resolve(workspace), '.ast', 'dsh-home')
    expect(existsSync(dshHomeRoot) ? readdirSync(dshHomeRoot).length : 0).toBe(0)
  })
})

describe('CLI registration', () => {
  it('routes `ast run --help` to the run command help', async () => {
    const messages: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      messages.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    })
    try {
      const code = await main(['run', '--help'])
      const text = messages.join('')
      expect(code).toBe(0)
      expect(text).toContain('Usage: ast run')
      expect(text).toContain('--mock')
      expect(text).toContain('--json')
    } finally {
      spy.mockRestore()
    }
  })
})
