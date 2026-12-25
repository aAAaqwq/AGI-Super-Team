/**
 * Reproducible offline demo for `ast run` (T4.2 / CP4).
 *
 * Copies examples/project-overlay into a fresh temp workspace, runs a mock
 * end-to-end run (one-shot CEO chatTurn with a scripted mock session), prints
 * the turn / delegations / events / receipt, then removes the temp workspace.
 * No network, no dsh, no paid model calls.
 *
 * Usage: pnpm demo:ast-run [--keep]
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateReceipt } from '../packages/conductor/src/run/receipt.js'
import { runRun } from '../packages/cli/src/commands/run.js'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, '..')
const exampleAstDir = join(packageRoot, 'examples', 'project-overlay', '.ast')
const DEMO_GOAL = '梳理内部技术文档结构并给出技术方案'
const keep = process.argv.includes('--keep')

async function main(): Promise<number> {
  if (!existsSync(join(exampleAstDir, 'config.json'))) {
    process.stderr.write('未找到示例项目配置：examples/project-overlay/.ast/config.json\n')
    return 1
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'ast-demo-run-'))
  try {
    const workspace = join(tempRoot, 'project')
    const home = join(tempRoot, 'home')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(home, { recursive: true })
    cpSync(exampleAstDir, join(workspace, '.ast'), { recursive: true })
    const runsDir = join(workspace, '.ast', 'runs')

    process.stdout.write('== ast run demo (mock, offline) ==\n')
    process.stdout.write('template: examples/project-overlay/.ast/config.json\n')
    process.stdout.write(`temp workspace: ${workspace}\n\n`)

    const code = await runRun(
      [DEMO_GOAL, '--workspace', workspace, '--runs-dir', runsDir, '--mock'],
      { cwd: workspace, home, env: {} },
    )
    if (code !== 0) return code

    const runIds = readdirSync(runsDir).filter((name) => name.startsWith('run-'))
    if (runIds.length !== 1) {
      process.stderr.write(`demo 期望恰好 1 个 run，实际 ${runIds.length} 个\n`)
      return 1
    }
    const runId = runIds[0] as string
    const receipt = validateReceipt(
      JSON.parse(readFileSync(join(runsDir, runId, 'receipt.json'), 'utf8')) as unknown,
    )
    process.stdout.write(
      `\n[demo] receipt validated: ${receipt.receipt_id} status=${receipt.status} agents=${receipt.agents_invoked.join(',')} skills=${receipt.skills_invoked.length}\n`,
    )
    process.stdout.write('[demo] mock 模式未调用真实网络/dsh；真实中转 live 需用户批准模型与成本上限。\n')
    if (keep) process.stdout.write(`[demo] --keep: preserved ${tempRoot}\n`)
    return 0
  } finally {
    if (!keep) rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`demo 失败：${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
