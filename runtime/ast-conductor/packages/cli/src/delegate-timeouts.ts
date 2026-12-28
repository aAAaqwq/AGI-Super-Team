import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { AST_ERROR_CODES } from '@ast/contracts'
import { DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS } from '@ast/runtime-dsh/delegate-mcp'
import { CliError } from './errors.js'

/**
 * Delegated-agent timeout settings (`ast_delegate` child runs + the outer MCP
 * call ceiling). There is no default child-run deadline: long C-suite chains
 * run until they finish or the user cancels (Esc / Ctrl-C). A timeout can be
 * set explicitly via:
 *   CLI flags > env > project config > home config
 *   --delegate-timeout-ms / AST_DELEGATE_TIMEOUT_MS / delegate.timeoutMs (ms; 0 = no timeout)
 *   --delegate-tool-timeout-ms / AST_DELEGATE_TOOL_TIMEOUT_MS / delegate.toolTimeoutMs
 */

/** Safety ceiling for one MCP ast_delegate call (single source: runtime-dsh). */
export const DEFAULT_DELEGATE_TOOL_TIMEOUT_MS = DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS
/** Extra headroom added to an explicit child-run timeout when tool timeout is unset. */
export const DELEGATE_TOOL_TIMEOUT_BUFFER_MS = 60_000

export const DELEGATE_TIMEOUT_ENV = {
  childRunTimeoutMs: 'AST_DELEGATE_TIMEOUT_MS',
  toolCallTimeoutMs: 'AST_DELEGATE_TOOL_TIMEOUT_MS',
} as const

export interface DelegateTimeouts {
  /** undefined = no child-run deadline. */
  readonly childRunTimeoutMs: number | undefined
  readonly toolCallTimeoutMs: number
}

export interface ResolveDelegateTimeoutsInput {
  readonly cwd: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly flagChildRunTimeoutMs?: number | undefined
  readonly flagToolCallTimeoutMs?: number | undefined
}

interface DelegateConfigValues {
  timeoutMs?: number
  toolTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidOption(name: string, message: string): never {
  throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `${name} ${message}`, { option: name })
}

function parseEnvMs(
  name: string,
  raw: string | undefined,
  options: { readonly allowZero: boolean },
): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    invalidOption(name, '必须是整数（毫秒）')
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || (!options.allowZero && value <= 0)) {
    invalidOption(name, options.allowZero ? '必须是 ≥0 的整数（毫秒；0 表示不限制）' : '必须是正整数（毫秒）')
  }
  return value
}

function readDelegateBlock(path: string): { values?: DelegateConfigValues; issue?: string } {
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { issue: '不是合法 JSON' }
  }
  if (!isRecord(parsed)) return { issue: '根节点必须是 JSON 对象' }
  const block = parsed['delegate']
  if (block === undefined) return {}
  if (!isRecord(block)) return { issue: 'delegate 必须是 JSON 对象' }
  const values: DelegateConfigValues = {}
  for (const [key, allowZero] of [
    ['timeoutMs', true],
    ['toolTimeoutMs', false],
  ] as const) {
    if (!(key in block)) continue
    const raw = block[key]
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || (allowZero ? raw < 0 : raw <= 0)) {
      return { issue: `delegate.${key} 必须是${allowZero ? ' ≥0' : '正'}整数（毫秒）` }
    }
    if (key === 'timeoutMs') values.timeoutMs = raw
    else values.toolTimeoutMs = raw
  }
  return { values }
}

function readDelegateConfig(
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): DelegateConfigValues {
  const explicit = env.AST_CONFIG?.trim()
  const paths: Array<{ path: string; label: string }> = []
  if (explicit !== undefined && explicit.length > 0) {
    paths.push({ path: resolve(cwd, explicit), label: 'AST_CONFIG' })
  } else {
    paths.push({ path: join(home, '.ast', 'config.json'), label: '~/.ast/config.json' })
    paths.push({ path: join(cwd, '.ast', 'config.json'), label: '.ast/config.json' })
  }
  const merged: DelegateConfigValues = {}
  for (const entry of paths) {
    const result = readDelegateBlock(entry.path)
    if (result.issue !== undefined) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `${entry.label} 配置错误：${result.issue}`, {
        path: entry.label,
      })
    }
    if (result.values?.timeoutMs !== undefined) merged.timeoutMs = result.values.timeoutMs
    if (result.values?.toolTimeoutMs !== undefined) merged.toolTimeoutMs = result.values.toolTimeoutMs
  }
  return merged
}

export function resolveDelegateTimeouts(input: ResolveDelegateTimeoutsInput): DelegateTimeouts {
  const cwd = input.cwd
  const home = input.home ?? homedir()
  const env = input.env ?? process.env
  const config = readDelegateConfig(cwd, home, env)

  const childRaw =
    input.flagChildRunTimeoutMs ??
    parseEnvMs(DELEGATE_TIMEOUT_ENV.childRunTimeoutMs, env[DELEGATE_TIMEOUT_ENV.childRunTimeoutMs], {
      allowZero: true,
    }) ??
    config.timeoutMs
  const toolRaw =
    input.flagToolCallTimeoutMs ??
    parseEnvMs(DELEGATE_TIMEOUT_ENV.toolCallTimeoutMs, env[DELEGATE_TIMEOUT_ENV.toolCallTimeoutMs], {
      allowZero: false,
    }) ??
    config.toolTimeoutMs

  if (childRaw !== undefined && (!Number.isSafeInteger(childRaw) || childRaw < 0)) {
    invalidOption('delegate-timeout-ms', '必须是 ≥0 的整数（毫秒；0 表示不限制）')
  }
  if (toolRaw !== undefined && (!Number.isSafeInteger(toolRaw) || toolRaw <= 0)) {
    invalidOption('delegate-tool-timeout-ms', '必须是正整数（毫秒）')
  }

  const childRunTimeoutMs = childRaw === undefined || childRaw === 0 ? undefined : childRaw
  const toolCallTimeoutMs =
    toolRaw ??
    (childRunTimeoutMs !== undefined
      ? Math.max(DEFAULT_DELEGATE_TOOL_TIMEOUT_MS, childRunTimeoutMs + DELEGATE_TOOL_TIMEOUT_BUFFER_MS)
      : DEFAULT_DELEGATE_TOOL_TIMEOUT_MS)

  if (childRunTimeoutMs !== undefined && toolCallTimeoutMs <= childRunTimeoutMs) {
    throw new CliError(
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
      `委派工具调用超时（${toolCallTimeoutMs}ms）必须大于子 run 超时（${childRunTimeoutMs}ms）`,
    )
  }
  return { childRunTimeoutMs, toolCallTimeoutMs }
}
