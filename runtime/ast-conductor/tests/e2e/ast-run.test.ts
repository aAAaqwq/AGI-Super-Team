import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AST_ERROR_CODES, validateProjectConfig, validateReceipt } from '@ast/contracts'
import { runRun, type RunIo } from '../../packages/cli/src/commands/run.js'
import { main } from '../../packages/cli/src/index.js'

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
  it('renders routing hypothesis, plan, skills/events and a persisted pending receipt', async () => {
    forbidNetwork()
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

    const out = capture.stdout()
    expect(code).toBe(0)
    expect(capture.stderr()).toBe('')
    expect(out).not.toMatch(/\u001b\[/)

    // Routing hypothesis is at the top and carries every required field.
    expect(out).toContain('== 路由假设 ==')
    expect(out).toMatch(/primary: ceo/)
    expect(out).toMatch(/supporting: cto/)
    expect(out).toMatch(/team_size: 2/)
    expect(out).toMatch(/confidence: 0\.86/)
    expect(out).toContain('assumption:')
    expect(out).toContain('escalation_reason:')

    // Plan + process show roles, bound/loaded skills, delegation and artifacts.
    expect(out).toContain('role=ceo')
    expect(out).toContain('role=cto')
    expect(out).toContain('tool ceo skill start')
    expect(out).toContain('competitive-analysis')
    expect(out).toContain('delegation ceo → cto')
    expect(out).toContain('artifact ceo')

    // Receipt summary footer.
    expect(out).toContain('== 回执 ==')
    expect(out).toContain('status: pending')
    expect(out).toContain('== 过程事件 ==')
    const runIdMatch = /runId: (run-[0-9a-f-]+)/.exec(out)
    expect(runIdMatch?.[1]).toBeTruthy()
    const runId = runIdMatch?.[1] as string
    const receiptPath = join(runsDir, runId, 'receipt.json')
    expect(out).toContain(receiptPath)
    expect(out).toContain('contract_hash: ')
    expect(existsSync(receiptPath)).toBe(true)
    expect(existsSync(join(runsDir, runId, 'events.jsonl'))).toBe(true)

    const receipt = validateReceipt(JSON.parse(readFileSync(receiptPath, 'utf8')) as unknown)
    expect(receipt.run_id).toBe(runId)
    expect(receipt.status).toBe('pending')
    expect(receipt.agents_invoked).toEqual(expect.arrayContaining(['ceo', 'cto']))
    expect(receipt.skills_invoked.length).toBeGreaterThan(0)
    expect(receipt.artifacts.length).toBeGreaterThan(0)
    expect(receipt.contract_hash).toMatch(/^[0-9a-f]{64}$/)

    const eventsLines = readFileSync(join(runsDir, runId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
    expect(eventsLines.length).toBeGreaterThan(3)
    for (const line of eventsLines) expect(() => JSON.parse(line)).not.toThrow()
  })

  it('emits parseable JSON without ANSI via --json', async () => {
    forbidNetwork()
    const root = tempRoot()
    const home = join(root, 'home')
    const runsDir = join(root, 'runs')
    mkdirSync(home, { recursive: true })
    const capture = captureIo()

    const code = await runRun(
      ['梳理内部技术文档结构并给出技术方案', '--workspace', exampleWorkspace, '--runs-dir', runsDir, '--mock', '--json'],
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
      routing: { primary: string; supporting: string[]; assumption: string; escalation_reason: string | null }
      plan: { tasks: Array<{ task_id: string; role: string; skills: Array<{ skill_id: string }> }> }
      events: Array<{ type: string }>
      receipt: unknown
      receiptPath: string
      status: string
      contractHash: string
    }

    expect(report.ok).toBe(true)
    expect(report.mode).toBe('mock')
    expect(report.routing.primary).toBe('ceo')
    expect(report.routing.supporting).toEqual(['cto'])
    expect(report.routing.assumption.length).toBeGreaterThan(0)
    expect(report.routing.escalation_reason).toBeTruthy()
    expect(report.plan.tasks.map((task) => task.role)).toEqual(['ceo', 'cto'])
    expect(report.plan.tasks.every((task) => task.skills.length > 0)).toBe(true)
    const types = new Set(report.events.map((event) => event.type))
    for (const expected of ['routing', 'plan', 'task.status', 'tool', 'delegation', 'artifact', 'receipt']) {
      expect(types.has(expected)).toBe(true)
    }
    expect(report.status).toBe('pending')
    expect(existsSync(report.receiptPath)).toBe(true)
    const receipt = validateReceipt(report.receipt)
    expect(receipt.status).toBe('pending')
    expect(report.contractHash).toBe(receipt.contract_hash)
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

describe('CLI registration', () => {
  it('routes `ast run --help` to the run command help', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const code = await main(['run', '--help'])
      const text = spy.mock.calls.map((call) => String(call[0])).join('')
      expect(code).toBe(0)
      expect(text).toContain('Usage: ast run')
      expect(text).toContain('--mock')
      expect(text).toContain('--json')
    } finally {
      spy.mockRestore()
    }
  })
})
