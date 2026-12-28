import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import {
  loadMcpServers,
  normalizeMcpServerEntry,
  readMcpConfigFile,
  writeMcpServersFile,
  type McpServerConfig,
} from '@ast/runtime-dsh/mcp-config'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'

export const MCP_HELP = `Usage: ast mcp <subcommand> [options]

Manage MCP servers for ast chat/run. Config is stored in
~/.ast/mcp.json (--scope user) or <workspace>/.ast/mcp.json (--scope project,
default). Secrets must use \${credential:ENV_NAME} templates and live in env.

Subcommands:
  list [--workspace <dir>] [--json]
  add <name> --transport stdio --command <cmd> [--arg <v>]... [--env K=V]... [--cwd <dir>]
             [--scope user|project] [--workspace <dir>] [--json]
  add <name> --transport streamable-http --url <url> [--header K=V]... [--scope ...] [--json]
  remove <name> [--scope user|project] [--workspace <dir>] [--json]

Examples:
  ast mcp add files --transport stdio --command npx --arg=-y --arg=@modelcontextprotocol/server-filesystem --arg=.
  ast mcp add docs --transport streamable-http --url https://mcp.example.com/mcp \\
    --header 'Authorization=Bearer \${credential:DOCS_TOKEN}'
  ast mcp list`

export interface McpIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: McpIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface CommonFlags {
  readonly workspace: string | undefined
  readonly scope: string | undefined
  readonly json: boolean
  readonly help: boolean
}

function parseKeyValuePairs(values: readonly string[] | undefined, label: string): Record<string, string> | undefined {
  if (values === undefined || values.length === 0) return undefined
  const out: Record<string, string> = {}
  for (const raw of values) {
    const index = raw.indexOf('=')
    if (index <= 0) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `${label} 需要 KEY=VALUE，收到 ${JSON.stringify(raw)}`)
    }
    out[raw.slice(0, index)] = raw.slice(index + 1)
  }
  return out
}

function targetFile(scope: string | undefined, workspace: string, home: string, env: Readonly<Record<string, string | undefined>>): { scope: 'user' | 'project'; path: string; label: string } {
  const explicit = env.AST_MCP_CONFIG?.trim()
  if (scope === undefined && explicit !== undefined && explicit.length > 0) {
    return { scope: 'project', path: resolve(workspace, explicit), label: explicit }
  }
  const resolvedScope = scope ?? 'project'
  if (resolvedScope !== 'user' && resolvedScope !== 'project') {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `--scope 只能是 user 或 project，收到 ${JSON.stringify(resolvedScope)}`)
  }
  if (resolvedScope === 'user') {
    return { scope: 'user', path: resolve(home, '.ast', 'mcp.json'), label: '~/.ast/mcp.json' }
  }
  return { scope: 'project', path: resolve(workspace, '.ast', 'mcp.json'), label: '.ast/mcp.json' }
}

export async function runMcp(
  argv: string[],
  deps: { readonly cwd?: string; readonly home?: string; readonly env?: Readonly<Record<string, string | undefined>> } = {},
  io: McpIo = defaultIo,
): Promise<number> {
  const sub = argv[0]
  if (sub === undefined || sub === '--help' || sub === '-h') {
    io.writeStdout(`${MCP_HELP}\n`)
    return 0
  }
  const json = argv.includes('--json')
  const cwd = deps.cwd ?? process.cwd()
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  try {
    let parsed: {
      values: Record<string, unknown>
      positionals: string[]
    }
    try {
      parsed = parseArgs({
        args: argv.slice(1),
        options: {
          workspace: { type: 'string' },
          scope: { type: 'string' },
          transport: { type: 'string' },
          command: { type: 'string' },
          arg: { type: 'string', multiple: true },
          env: { type: 'string', multiple: true },
          cwd: { type: 'string' },
          url: { type: 'string' },
          header: { type: 'string', multiple: true },
          json: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
        },
        strict: true,
        allowPositionals: true,
      })
    } catch (error) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
    }
    if (parsed.values.help === true) {
      io.writeStdout(`${MCP_HELP}\n`)
      return 0
    }
    const workspace = resolve(cwd, typeof parsed.values.workspace === 'string' ? parsed.values.workspace : '.')
    const scopeFlag = typeof parsed.values.scope === 'string' ? parsed.values.scope : undefined

    if (sub === 'list') {
      if (parsed.positionals.length > 0) {
        throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast mcp list [--workspace <dir>] [--json]')
      }
      const loaded = loadMcpServers({ workspace, home, env })
      const entries = Object.entries(loaded.servers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, config]) => ({ name, config, source: loaded.origins[name] ?? '' }))
      if (parsed.values.json === true) {
        writeJsonLine(io, { ok: true, count: entries.length, servers: entries, paths: loaded.paths })
        return 0
      }
      if (entries.length === 0) {
        io.writeStdout(`尚未配置 MCP 服务器；用 ast mcp add 添加。\n`)
        return 0
      }
      const lines = [`MCP 服务器（${entries.length}）：`]
      for (const entry of entries) {
        const detail =
          entry.config.transport === 'stdio'
            ? `stdio · ${entry.config.command}${entry.config.args?.length ? ` ${entry.config.args.join(' ')}` : ''}`
            : `streamable-http · ${entry.config.url}`
        lines.push(`- ${entry.name} · ${detail} · ${entry.source}`)
      }
      io.writeStdout(`${lines.join('\n')}\n`)
      return 0
    }

    if (sub === 'add') {
      const name = parsed.positionals[0]
      if (name === undefined || parsed.positionals.length !== 1) {
        throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast mcp add <name> --transport <stdio|streamable-http> ...')
      }
      const transport = parsed.values.transport
      const raw: Record<string, unknown> = { transport }
      if (transport === 'stdio') {
        raw.command = parsed.values.command
        if (Array.isArray(parsed.values.arg)) raw.args = parsed.values.arg
        if (Array.isArray(parsed.values.env)) raw.env = parseKeyValuePairs(parsed.values.env as string[], '--env')
        if (typeof parsed.values.cwd === 'string') raw.cwd = parsed.values.cwd
      } else if (transport === 'streamable-http') {
        raw.url = parsed.values.url
        if (Array.isArray(parsed.values.header)) raw.headers = parseKeyValuePairs(parsed.values.header as string[], '--header')
      } else {
        throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--transport 只能是 stdio 或 streamable-http')
      }
      const config = normalizeMcpServerEntry(name, raw)
      const target = targetFile(scopeFlag, workspace, home, env)
      const servers = readMcpConfigFile(target.path)
      servers[name] = config
      writeMcpServersFile(target.path, servers)
      if (parsed.values.json === true) {
        writeJsonLine(io, { ok: true, name, transport: config.transport, path: target.path, label: target.label })
        return 0
      }
      io.writeStdout(`已添加 MCP 服务器：${name}（${config.transport}）→ ${target.label}；下一轮对话生效\n`)
      return 0
    }

    if (sub === 'remove') {
      const name = parsed.positionals[0]
      if (name === undefined || parsed.positionals.length !== 1) {
        throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast mcp remove <name> [--scope user|project]')
      }
      const target = targetFile(scopeFlag, workspace, home, env)
      const servers = readMcpConfigFile(target.path)
      if (!(name in servers)) {
        throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `MCP 服务器不存在：${name}（${target.label}）`)
      }
      delete servers[name]
      writeMcpServersFile(target.path, servers)
      if (parsed.values.json === true) {
        writeJsonLine(io, { ok: true, removed: name, path: target.path, label: target.label })
        return 0
      }
      io.writeStdout(`已移除 MCP 服务器：${name}（${target.label}）；下一轮对话生效\n`)
      return 0
    }

    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `未知 mcp 子命令：${sub}；运行 ast mcp --help 查看用法`)
  } catch (error) {
    return emitCliError(error, json, io)
  }
}
