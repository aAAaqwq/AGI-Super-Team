import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } from '@ast/runtime-dsh/provider-config'
import { apiKeyPresence, displayBaseUrl, validateModelField } from '../config.js'
import { CLI_ERROR_CODES } from '../codes.js'
import { CliError, emitCliError, messageOf, writeJsonLine, type CliIo } from '../errors.js'
import {
  assertTargetWritableLocation,
  replaceWizardModels,
  resolveConfigTarget,
} from './config-store.js'
import { loadEffectiveModelConfig } from './config-inspect.js'

export const DEFAULT_BASE_URL_EXAMPLE = 'https://newapi.hanxai.cn/v1'
export const DEFAULT_API_KEY_ENV_SAMPLE = 'HANXAI_CN_API_KEY'
export const DEFAULT_MODEL_SAMPLE = 'deepseek-v4-flash'

export const WIZARD_HELP = `Usage: ast config [options] | ast configure [options]

Guided model configuration wizard. Writes ~/.ast/config.json by default
(or <workspace>/.ast/config.json with --scope project --workspace <dir>).

Options:
  --scope user|project   Config file to write (default: user; AST_CONFIG wins unless --scope is given)
  --workspace <dir>      Workspace for --scope project (default: current directory)
  --json                 Machine-readable result (no ANSI)
  -h, --help             Show this help

Prompts:
  baseURL, apiKeyEnv, defaultModel, optional roleModels (role=model, comma separated),
  optional timeoutMs / streamIdleTimeoutMs. Press Enter to keep the shown default.
  Secrets are never asked for or written; apiKeyEnv is only an environment variable name.`

export type AskFn = (question: string) => Promise<string>

export interface PromptSession {
  ask: AskFn
  close(): void
}

export interface WizardDeps {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly isTTY?: boolean
  readonly ask?: AskFn
}

const defaultIo: CliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export function createReadlinePrompt(): PromptSession {
  // Prompts go to stderr so `--json` stdout stays machine-readable even in a TTY.
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  return {
    ask: (question) => rl.question(question),
    close: () => rl.close(),
  }
}

export type ParseRoleModelsResult =
  | { readonly ok: true; readonly entries: Array<{ readonly role: string; readonly model: string }> }
  | { readonly ok: false; readonly message: string }

/** Parses comma/newline separated `role=model` pairs for the interactive wizard. */
export function parseRoleModelSpecs(input: string): ParseRoleModelsResult {
  const tokens = input
    .split(/[,\n]/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return { ok: true, entries: [] }
  const entries: Array<{ role: string; model: string }> = []
  for (const token of tokens) {
    const separator = token.indexOf('=')
    if (separator <= 0) {
      return { ok: false, message: `无法解析 "${token}"；格式应为 role=model` }
    }
    const role = token.slice(0, separator).trim()
    const model = token.slice(separator + 1).trim()
    if (role.length === 0 || model.length === 0) {
      return { ok: false, message: `"${token}" 需要同时包含角色名和模型 id（role=model）` }
    }
    const validation = validateModelField('roleModels', { [role]: model })
    if (!validation.ok) return { ok: false, message: validation.message }
    entries.push({ role, model })
  }
  return { ok: true, entries }
}

interface WizardFlags {
  readonly scope: string | undefined
  readonly workspace: string | undefined
  readonly json: boolean
  readonly help: boolean
}

function parseWizardArgs(argv: string[]): WizardFlags {
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    })
    return {
      scope: parsed.values.scope,
      workspace: parsed.values.workspace,
      json: parsed.values.json === true,
      help: parsed.values.help === true,
    }
  } catch (error) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `参数错误：${messageOf(error)}`)
  }
}

async function askIntegerOption(
  ask: AskFn,
  io: CliIo,
  label: 'timeoutMs' | 'streamIdleTimeoutMs',
  range: string,
  existing: number | undefined,
): Promise<number | undefined> {
  for (;;) {
    const hint = existing !== undefined ? `留空保持 ${existing}` : '留空跳过'
    const raw = (await ask(`${label}（${range}，${hint}）: `)).trim()
    if (raw.length === 0) return existing
    if (!/^\d+$/.test(raw)) {
      io.writeStderr(`输入无效：${label} 必须是 ${range} 的整数\n`)
      continue
    }
    const validation = validateModelField(label, Number(raw))
    if (!validation.ok) {
      io.writeStderr(`输入无效：${validation.message}\n`)
      continue
    }
    return validation.value as number
  }
}

export async function runConfigWizard(
  argv: string[] = [],
  deps: WizardDeps = {},
  io: CliIo = defaultIo,
): Promise<number> {
  const json = argv.includes('--json')
  let session: PromptSession | null = null
  try {
    const flags = parseWizardArgs(argv)
    if (flags.help) {
      io.writeStdout(`${WIZARD_HELP}\n`)
      return 0
    }
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const env = deps.env ?? process.env
    const workspace = resolve(cwd, flags.workspace ?? '.')
    const target = resolveConfigTarget({
      scope: flags.scope,
      workspace: flags.workspace,
      cwd,
      home,
      env,
    })

    let ask = deps.ask
    if (ask === undefined) {
      const interactive = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)
      if (!interactive) {
        throw new CliError(
          CLI_ERROR_CODES.AST_CONFIG_INTERACTIVE_REQUIRED,
          '交互式配置需要 TTY；非交互环境请使用 ast config set / unset / patch 等子命令（例如 ast config patch \'{"models":{"baseURL":"...","apiKeyEnv":"...","defaultModel":"..."}}\'）',
        )
      }
      session = createReadlinePrompt()
      ask = session.ask
    }
    const askFn: AskFn = ask

    assertTargetWritableLocation(target)
    const effective = loadEffectiveModelConfig({ cwd: workspace, home, env })
    const existing = effective.models

    const baseDefault = existing?.baseURL ?? DEFAULT_BASE_URL_EXAMPLE
    let baseURL: string
    for (;;) {
      const raw = (await askFn(`baseURL [${baseDefault}]（示例：${DEFAULT_BASE_URL_EXAMPLE}）: `)).trim()
      const candidate = raw.length === 0 ? baseDefault : raw
      const validation = validateModelField('baseURL', candidate)
      if (validation.ok) {
        baseURL = validation.value as string
        break
      }
      io.writeStderr(`输入无效：${validation.message}\n`)
    }

    const apiKeyEnvDefault = existing?.apiKeyEnv ?? DEFAULT_API_KEY_ENV_SAMPLE
    let apiKeyEnv: string
    for (;;) {
      const defaultPresence = apiKeyPresence(apiKeyEnvDefault, env)
      const raw = (
        await askFn(`apiKeyEnv [${apiKeyEnvDefault}]（当前环境：${defaultPresence}）: `)
      ).trim()
      const candidate = raw.length === 0 ? apiKeyEnvDefault : raw
      const validation = validateModelField('apiKeyEnv', candidate)
      if (validation.ok) {
        apiKeyEnv = validation.value as string
        break
      }
      io.writeStderr(`输入无效：${validation.message}\n`)
    }

    const modelDefault = existing?.defaultModel ?? DEFAULT_MODEL_SAMPLE
    let defaultModel: string
    for (;;) {
      const raw = (await askFn(`defaultModel [${modelDefault}]: `)).trim()
      const candidate = raw.length === 0 ? modelDefault : raw
      const validation = validateModelField('defaultModel', candidate)
      if (validation.ok) {
        defaultModel = validation.value as string
        break
      }
      io.writeStderr(`输入无效：${validation.message}\n`)
    }

    let roleModels: Record<string, string> = { ...(existing?.roleModels ?? {}) }
    for (;;) {
      const count = Object.keys(roleModels).length
      const hint = count > 0 ? `留空保留现有 ${count} 项` : '留空跳过'
      const answer = (await askFn(`配置角色模型覆盖? (y/N，${hint}): `)).trim().toLowerCase()
      if (answer === '' || answer === 'n' || answer === 'no') break
      if (answer === 'y' || answer === 'yes') {
        for (;;) {
          const line = (
            await askFn('role=model（role 为 canonical 或 local:/project: 前缀；多个用逗号分隔；留空结束）: ')
          ).trim()
          if (line.length === 0) break
          const parsed = parseRoleModelSpecs(line)
          if (!parsed.ok) {
            io.writeStderr(`输入无效：${parsed.message}\n`)
            continue
          }
          for (const entry of parsed.entries) roleModels[entry.role] = entry.model
        }
        break
      }
      io.writeStderr('输入无效：请输入 y 或 n\n')
    }

    const timeoutMs = await askIntegerOption(
      askFn,
      io,
      'timeoutMs',
      '1000–600000',
      existing?.timeoutMs,
    )
    const streamIdleTimeoutMs = await askIntegerOption(
      askFn,
      io,
      'streamIdleTimeoutMs',
      '1000–3600000',
      existing?.streamIdleTimeoutMs,
    )

    const nextModels: Record<string, unknown> = { baseURL, apiKeyEnv, defaultModel }
    if (Object.keys(roleModels).length > 0) nextModels.roleModels = roleModels
    if (timeoutMs !== undefined) nextModels.timeoutMs = timeoutMs
    if (streamIdleTimeoutMs !== undefined) nextModels.streamIdleTimeoutMs = streamIdleTimeoutMs

    const selectedPresence = apiKeyPresence(apiKeyEnv, env)
    const roleSummary =
      Object.keys(roleModels).length > 0
        ? Object.entries(roleModels)
            .map(([role, model]) => `${role}=${model}`)
            .join(', ')
        : '(none)'
    const summaryLines = [
      `即将写入模型配置：${target.path}`,
      `  baseURL: ${displayBaseUrl(baseURL)}`,
      `  apiKeyEnv: ${apiKeyEnv}（${selectedPresence}）`,
      `  defaultModel: ${defaultModel}`,
      `  roleModels: ${roleSummary}`,
      `  timeoutMs: ${timeoutMs !== undefined ? timeoutMs : `default ${DEFAULT_TIMEOUT_MS}`}`,
      `  streamIdleTimeoutMs: ${streamIdleTimeoutMs !== undefined ? streamIdleTimeoutMs : `default ${DEFAULT_STREAM_IDLE_TIMEOUT_MS}`}`,
    ]
    if (target.note !== undefined) summaryLines.push(`  提示：${target.note}`)
    const summary = `${summaryLines.join('\n')}\n`
    if (flags.json) {
      io.writeStderr(summary)
    } else {
      io.writeStdout(summary)
    }

    for (;;) {
      const answer = (await askFn('写入配置? (y/N): ')).trim().toLowerCase()
      if (answer === '' || answer === 'n' || answer === 'no') {
        if (flags.json) {
          writeJsonLine(io, {
            ok: true,
            cancelled: true,
            changed: false,
            scope: target.scope,
            path: target.path,
            displayPath: target.displayPath,
          })
        } else {
          io.writeStdout('已取消，未写入。\n')
        }
        return 0
      }
      if (answer === 'y' || answer === 'yes') break
      io.writeStderr('输入无效：请输入 y 或 n\n')
    }

    const result = replaceWizardModels(nextModels, { target })
    const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS
    const effectiveStreamIdle = streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    if (flags.json) {
      writeJsonLine(io, {
        ok: true,
        cancelled: false,
        changed: result.changed,
        scope: result.scope,
        path: result.path,
        displayPath: result.displayPath,
        models: {
          baseURL: displayBaseUrl(baseURL),
          apiKeyEnv,
          apiKeyStatus: selectedPresence,
          defaultModel,
          roleModels,
          timeoutMs: effectiveTimeout,
          streamIdleTimeoutMs: effectiveStreamIdle,
        },
        ...(result.note !== undefined ? { note: result.note } : {}),
      })
    } else {
      io.writeStdout(
        `已写入 ${result.path}${result.changed ? '' : '（内容未变化）'}：baseURL=${displayBaseUrl(baseURL)}；apiKeyEnv=${apiKeyEnv}（${selectedPresence}）；defaultModel=${defaultModel}；roleModels=${Object.keys(roleModels).length} 个；timeoutMs=${effectiveTimeout}；streamIdleTimeoutMs=${effectiveStreamIdle}\n`,
      )
    }
    return 0
  } catch (error) {
    return emitCliError(error, json, io)
  } finally {
    session?.close()
  }
}
