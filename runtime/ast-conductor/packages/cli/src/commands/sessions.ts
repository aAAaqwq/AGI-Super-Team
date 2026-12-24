import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import { CLI_ERROR_CODES } from '../codes.js'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { SessionStore, resolveSessionsRoot } from '../sessions/store.js'
import { loadWorkspaceContext } from '../workspace.js'

export const SESSIONS_HELP = `Usage: ast sessions list [options]

List local chat sessions under <workspace>/.ast/chat-sessions/ (or --sessions-dir).

Options:
  --workspace <dir>     Project workspace (default: current directory)
  --sessions-dir <dir>  Session store root override
  --manifest <path>     runtime-manifest path (default: generated/runtime-manifest.json)
  --json                Machine-readable JSON output (no ANSI)
  -h, --help            Show this help`

export interface SessionsIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

export interface SessionsDeps {
  readonly cwd?: string
  readonly home?: string
}

const defaultIo: SessionsIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface SessionsListFlags {
  workspace: string | undefined
  sessionsDir: string | undefined
  manifest: string | undefined
  json: boolean
  help: boolean
}

function parseListFlags(argv: string[]): SessionsListFlags {
  let values: { workspace?: string; 'sessions-dir'?: string; manifest?: string; json?: boolean; help?: boolean }
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        'sessions-dir': { type: 'string' },
        manifest: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    })
    values = parsed.values as typeof values
  } catch (error) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
  return {
    workspace: values.workspace,
    sessionsDir: values['sessions-dir'],
    manifest: values.manifest,
    json: values.json === true,
    help: values.help === true,
  }
}

export async function runSessions(
  argv: string[],
  deps: SessionsDeps = {},
  io: SessionsIo = defaultIo,
): Promise<number> {
  const sub = argv[0]
  if (sub === undefined || sub === '--help' || sub === '-h') {
    io.writeStdout(`${SESSIONS_HELP}\n`)
    return 0
  }
  if (sub !== 'list') {
    return emitCliError(
      new CliError(CLI_ERROR_CODES.AST_UNKNOWN_COMMAND, `未知 sessions 子命令：${sub}；运行 ast sessions list --help 查看用法`),
      argv.includes('--json'),
      io,
    )
  }

  let json = argv.includes('--json')
  try {
    const flags = parseListFlags(argv.slice(1))
    json = flags.json
    if (flags.help) {
      io.writeStdout(`${SESSIONS_HELP}\n`)
      return 0
    }
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const context = loadWorkspaceContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    })
    const root = resolveSessionsRoot(context.effectiveWorkspace, flags.sessionsDir, cwd)
    const store = new SessionStore(root)
    const sessions = store.list()
    if (flags.json) {
      writeJsonLine(io, { ok: true, sessions })
      return 0
    }
    if (sessions.length === 0) {
      io.writeStdout('暂无会话。\n')
      return 0
    }
    const lines = [`会话（${sessions.length}）：`]
    for (const summary of sessions) {
      const last =
        summary.lastRunId !== null
          ? ` · lastRun=${summary.lastRunId}(${summary.lastRunStatus ?? 'unknown'}/${
              summary.lastReceiptStatus ?? '-'
            })`
          : ''
      lines.push(
        `- ${summary.id} · ${summary.updatedAt} · mode=${summary.mode} · messages=${summary.messageCount} · runs=${summary.runCount} · approvals=${summary.approvalCount}${last}`,
      )
    }
    io.writeStdout(`${lines.join('\n')}\n`)
    return 0
  } catch (error) {
    return emitCliError(error, json, io)
  }
}
