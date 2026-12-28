/**
 * AST MCP server configuration (`~/.ast/mcp.json` + `<workspace>/.ast/mcp.json`).
 *
 * Each configured server is rendered into a dsh launch patch for the existing
 * host `mcp-manager` row (dsh-mcp-manager). Templates `${credential:NAME}` are
 * expanded by dsh-mcp-manager from the child environment; raw secrets are
 * rejected so tokens stay in environment variables.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { toYaml } from './presets.js'

export const MCP_CONFIG_CODES = {
  AST_MCP_CONFIG_INVALID: 'AST_MCP_CONFIG_INVALID',
  AST_MCP_CONFIG_WRITE_FAILED: 'AST_MCP_CONFIG_WRITE_FAILED',
  AST_MCP_NOT_FOUND: 'AST_MCP_NOT_FOUND',
} as const

export class McpConfigError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'McpConfigError'
    this.code = code
  }
}

export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
export const CREDENTIAL_TEMPLATE_RE = /\$\{credential:[A-Z][A-Z0-9_]*\}/
const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)/i

export interface McpStdioServerConfig {
  readonly transport: 'stdio'
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
}

export interface McpHttpServerConfig {
  readonly transport: 'streamable-http'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig

export interface LoadedMcpConfig {
  readonly servers: Readonly<Record<string, McpServerConfig>>
  readonly origins: Readonly<Record<string, string>>
  readonly paths: readonly { readonly label: string; readonly path: string }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): never {
  throw new McpConfigError(MCP_CONFIG_CODES.AST_MCP_CONFIG_INVALID, message)
}

function stringRecord(value: unknown, label: string): Record<string, string> {
  if (!isRecord(value)) invalid(`${label} 必须是字符串对象`)
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') invalid(`${label}.${key} 必须是字符串`)
    out[key] = raw
  }
  return out
}

/** Reject raw secrets in env/header values; `${credential:NAME}` templates are allowed. */
function assertNoPlaintextSecret(record: Readonly<Record<string, string>>, label: string): void {
  for (const [key, value] of Object.entries(record)) {
    if (SECRET_KEY_RE.test(key) && !CREDENTIAL_TEMPLATE_RE.test(value)) {
      invalid(
        `${label}.${key} 含疑似明文密钥：请改用 \${credential:${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}} 并在环境变量中提供值`,
      )
    }
  }
}

export function normalizeMcpServerEntry(name: string, raw: unknown): McpServerConfig {
  if (!MCP_SERVER_NAME_RE.test(name)) {
    invalid(`MCP 服务器名必须是 1–32 位字母/数字/下划线/连字符：${JSON.stringify(name)}`)
  }
  const label = `servers.${name}`
  if (!isRecord(raw)) invalid(`${label} 必须是对象`)
  const transport = raw['transport']
  if (transport === 'stdio') {
    const command = raw['command']
    if (typeof command !== 'string' || command.trim().length === 0) {
      invalid(`${label}.command 必须是非空字符串`)
    }
    const argsRaw = raw['args']
    if (argsRaw !== undefined && (!Array.isArray(argsRaw) || argsRaw.some((arg) => typeof arg !== 'string'))) {
      invalid(`${label}.args 必须是字符串数组`)
    }
    const env = raw['env'] === undefined ? undefined : stringRecord(raw['env'], `${label}.env`)
    if (env !== undefined) assertNoPlaintextSecret(env, `${label}.env`)
    const cwd = raw['cwd']
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd.trim().length === 0)) {
      invalid(`${label}.cwd 必须是非空字符串`)
    }
    return {
      transport: 'stdio',
      command: command.trim(),
      ...(argsRaw !== undefined ? { args: [...(argsRaw as string[])] } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(cwd !== undefined ? { cwd: cwd.trim() } : {}),
    }
  }
  if (transport === 'streamable-http') {
    const url = raw['url']
    if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url.trim())) {
      invalid(`${label}.url 必须是 http(s) URL`)
    }
    const headers = raw['headers'] === undefined ? undefined : stringRecord(raw['headers'], `${label}.headers`)
    if (headers !== undefined) assertNoPlaintextSecret(headers, `${label}.headers`)
    return {
      transport: 'streamable-http',
      url: url.trim(),
      ...(headers !== undefined ? { headers } : {}),
    }
  }
  invalid(`${label}.transport 只能是 stdio 或 streamable-http`)
}

export function validateMcpServers(raw: unknown, source = 'mcp.json'): Record<string, McpServerConfig> {
  const root = isRecord(raw) && isRecord(raw['servers']) ? raw['servers'] : raw
  if (!isRecord(root)) invalid(`${source} 必须是 { "servers": { ... } } 或 servers 映射`)
  const out: Record<string, McpServerConfig> = {}
  for (const [name, entry] of Object.entries(root)) {
    out[name] = normalizeMcpServerEntry(name, entry)
  }
  return out
}

export function readMcpConfigFile(path: string): Record<string, McpServerConfig> {
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    invalid(`${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  return validateMcpServers(parsed, path)
}

export interface LoadMcpOptions {
  readonly workspace: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export function mcpConfigPaths(options: LoadMcpOptions): { readonly label: string; readonly path: string }[] {
  const env = options.env ?? process.env
  const explicit = env.AST_MCP_CONFIG?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    return [{ label: explicit, path: resolve(options.workspace, explicit) }]
  }
  const home = options.home ?? homedir()
  return [
    { label: '~/.ast/mcp.json', path: join(home, '.ast', 'mcp.json') },
    { label: '.ast/mcp.json', path: join(resolve(options.workspace), '.ast', 'mcp.json') },
  ]
}

export function loadMcpServers(options: LoadMcpOptions): LoadedMcpConfig {
  const paths = mcpConfigPaths(options)
  const servers: Record<string, McpServerConfig> = {}
  const origins: Record<string, string> = {}
  for (const entry of paths) {
    const fileServers = readMcpConfigFile(entry.path)
    for (const [name, config] of Object.entries(fileServers)) {
      servers[name] = config
      origins[name] = entry.label
    }
  }
  return { servers, origins, paths }
}

export function writeMcpServersFile(path: string, servers: Readonly<Record<string, McpServerConfig>>): void {
  const body = `${JSON.stringify({ servers }, null, 2)}\n`
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx')
      writeFileSync(fd, body, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temp, path)
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Best effort.
        }
      }
      try {
        if (existsSync(temp)) unlinkSync(temp)
      } catch {
        // Best effort.
      }
      throw error
    }
  } catch (error) {
    throw new McpConfigError(
      MCP_CONFIG_CODES.AST_MCP_CONFIG_WRITE_FAILED,
      `写入 MCP 配置失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Render a dsh launch patch row for the host `mcp-manager` from configured servers. */
export function renderMcpServersPatch(servers: Readonly<Record<string, McpServerConfig>>): string {
  const entries = Object.entries(servers)
  if (entries.length === 0) return ''
  const rendered: Record<string, unknown> = {}
  for (const [name, server] of entries) {
    rendered[name] = server
  }
  const patch = [
    {
      id: 'mcp-manager',
      config: { servers: rendered },
    },
  ]
  return `${toYaml(patch as unknown as Parameters<typeof toYaml>[0]).trimEnd()}\n`
}
