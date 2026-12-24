import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import { RunStore } from '@ast/conductor/run/store'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { formatReceiptLines } from '../render/chat.js'
import { loadWorkspaceContext, resolveRunRoot } from '../workspace.js'

export const RECEIPTS_HELP = `Usage: ast receipts show <run-id> [options]

Show a persisted run receipt (and validate it against the receipt schema).

Options:
  --workspace <dir>  Project workspace (default: current directory)
  --runs-dir <dir>   Run store root override (default: <effective workspace>/.ast/runs)
  --manifest <path>  runtime-manifest path (default: generated/runtime-manifest.json)
  --json             Machine-readable JSON output (no ANSI)
  -h, --help         Show this help`

export interface ReceiptsIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

export interface ReceiptsDeps {
  readonly cwd?: string
  readonly home?: string
}

const defaultIo: ReceiptsIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface ShowFlags {
  runId: string
  workspace: string | undefined
  runsDir: string | undefined
  manifest: string | undefined
  json: boolean
  help: boolean
}

function parseShowFlags(argv: string[]): ShowFlags {
  let values: { workspace?: string; 'runs-dir'?: string; manifest?: string; json?: boolean; help?: boolean }
  let positionals: string[] = []
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        'runs-dir': { type: 'string' },
        manifest: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
  return {
    runId: (positionals[0] ?? '').trim(),
    workspace: values.workspace,
    runsDir: values['runs-dir'],
    manifest: values.manifest,
    json: values.json === true,
    help: values.help === true,
  }
}

export async function runReceipts(
  argv: string[],
  deps: ReceiptsDeps = {},
  io: ReceiptsIo = defaultIo,
): Promise<number> {
  const sub = argv[0]
  if (sub === undefined || sub === '--help' || sub === '-h') {
    io.writeStdout(`${RECEIPTS_HELP}\n`)
    return 0
  }
  if (sub !== 'show') {
    return emitCliError(
      new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `未知 receipts 子命令：${sub}；运行 ast receipts show --help 查看用法`),
      argv.includes('--json'),
      io,
    )
  }
  let json = argv.includes('--json')
  try {
    const flags = parseShowFlags(argv.slice(1))
    json = flags.json
    if (flags.help) {
      io.writeStdout(`${RECEIPTS_HELP}\n`)
      return 0
    }
    if (flags.runId.length === 0) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '缺少 run-id；用法：ast receipts show <run-id>')
    }
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const context = loadWorkspaceContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    })
    const store = new RunStore(resolveRunRoot(context, flags.runsDir))
    const loaded = store.load(flags.runId)
    if (loaded.receipt === null) {
      throw new CliError(AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE, `运行 ${flags.runId} 尚未生成回执`)
    }
    if (flags.json) {
      writeJsonLine(io, {
        ok: true,
        runId: flags.runId,
        eventsCount: loaded.events.length,
        receipt: loaded.receipt,
      })
      return 0
    }
    const lines = [`运行回执：${flags.runId}`, ...formatReceiptLines(loaded.receipt)]
    io.writeStdout(`${lines.join('\n')}\n`)
    return 0
  } catch (error) {
    return emitCliError(error, json, io)
  }
}
