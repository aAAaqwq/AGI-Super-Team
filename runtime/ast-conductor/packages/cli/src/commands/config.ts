import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import { redactPersonalPath, type ConfigIssue } from '../config.js'
import { CLI_ERROR_CODES } from '../codes.js'
import { CliError, emitCliError, messageOf, writeJsonLine, type CliIo } from '../errors.js'
import {
  CONFIG_SETTABLE_KEYS,
  normalizePatchInput,
  parseConfigKey,
  patchModelConfig,
  resolveConfigTarget,
  setLearningConfigValue,
  setModelConfigValue,
  unsetLearningConfigValue,
  unsetModelConfigValue,
} from './config-store.js'
import {
  MODEL_CONFIG_JSON_SCHEMA,
  MODEL_CONFIG_REQUIRED_FIELDS,
  getConfigValue,
  loadEffectiveModelConfig,
  serializeEffectiveModels,
  validateModelConfig,
  type ConfigValidationReport,
  type EffectiveModelReport,
  type SerializedModels,
} from './config-inspect.js'
import { defaultProbeDsh, type DshProbeResult } from './doctor.js'
import { runConfigWizard, WIZARD_HELP, type AskFn } from './config-wizard.js'
import {
  SkillSettingsError,
  loadSkillSettingsReport,
  type SkillSettings,
  type SkillSettingsReport,
  type SkillSettingsSource,
  type SkillSettingsScope,
} from '@ast/conductor'

export const CONFIG_HELP = `Usage: ast config [<subcommand>] [options]
       ast configure [options]        Guided setup (same as ast config with no subcommand)

Manage AST model/learning config (~/.ast/config.json, <workspace>/.ast/config.json,
<workspace>/.ast/config.local.json, or AST_CONFIG).
Secrets are never stored: only apiKeyEnv (the environment variable NAME) is written.

Subcommands:
  (none) / setup   Guided setup wizard (also available as ast configure)
  list | show      Show effective merged model config and per-field sources
  get [key]        Read one key, or the whole models object when key is omitted
  set <key> <val>  Set one key (models or learning; atomic write; preserves other fields)
  unset <key>      Remove one key (idempotent when already absent)
  patch <json|@file> Merge a partial models object (roleModels merge by key)
  file             Print the target config file path (never writes)
  schema           Print the model config JSON Schema and allowed keys
  validate         Validate effective config, credential presence, and dsh version

Keys:
  models.baseURL, models.apiKeyEnv, models.defaultModel,
  models.roleModels, models.roleModels.<role>,
  models.timeoutMs, models.streamIdleTimeoutMs,
  learning, learning.reviewInterval, learning.autoEdit, learning.userAutoEdit,
  learning.curatorEnabled, learning.intervalDays, learning.staleDays,
  learning.archiveDays, learning.idleMinutes

Common options:
  --json                 Machine-readable JSON output (no ANSI)
  --scope user|project|local  Config file scope (default: user; AST_CONFIG wins unless --scope is given)
  --workspace <dir>      Workspace for --scope project/local / effective merge (default: current directory)
  -h, --help             Show help (also works after a subcommand)

Examples:
  ast config
  ast config set models.baseURL https://newapi.hanxai.cn/v1
  ast config set models.apiKeyEnv HANXAI_CN_API_KEY
  ast config set models.roleModels.ceo deepseek-v4-flash
  ast config set learning.reviewInterval 30 --scope project
  ast config set learning.userAutoEdit true --scope user
  ast config patch '{"models":{"defaultModel":"deepseek-v4-flash","roleModels":{"cto":"..."}}}'
  ast config list --json
  ast config validate --json`

const SUBHELP: Record<string, string> = {
  list: `Usage: ast config list [--workspace <dir>] [--json]

Show effective model + learning config merged from ~/.ast/config.json then
<workspace>/.ast/config.json then <workspace>/.ast/config.local.json (or AST_CONFIG alone), with per-field sources
(home/project/env/default). apiKeyEnv shows only present/missing (redacted).

Options:
  --workspace <dir>  Workspace for project .ast/config.json (default: current directory)
  --json             Machine-readable JSON output (no ANSI)
  -h, --help         Show this help`,
  show: `Usage: ast config show [--workspace <dir>] [--json]

Alias of ast config list.`,
  get: `Usage: ast config get [key] [--workspace <dir>] [--scope user|project|local] [--json]

Read one key or (without key) the whole redacted models object.
Keys: models.baseURL, models.apiKeyEnv, models.defaultModel, models.roleModels,
models.roleModels.<role>, models.timeoutMs, models.streamIdleTimeoutMs,
learning, learning.<field>.

Options:
  --workspace <dir>  Workspace for effective config merge (default: current directory)
  --scope user|project|local  Read learning settings from one config scope only
  --json             Machine-readable JSON output (no ANSI)
  -h, --help         Show this help`,
  set: `Usage: ast config set <key> <value> [--scope user|project|local] [--workspace <dir>] [--json]

Set one model config key. Rejects unknown keys and plaintext secret fields
(apiKey/token/secret/...); use apiKeyEnv for the environment variable NAME.

Options:
  --scope user|project|local  Write ~/.ast/config.json (default), <workspace>/.ast/config.json,
                             or private <workspace>/.ast/config.local.json
  --workspace <dir>     Workspace for --scope project (default: current directory)
  --json                Machine-readable JSON output (no ANSI)
  -h, --help            Show this help`,
  unset: `Usage: ast config unset <key> [--scope user|project|local] [--workspace <dir>] [--json]

Remove one model config key (or one roleModels.<role> entry). Removing a key
that is not present in the target file succeeds with changed=false.

Options:
  --scope user|project|local  Target file scope (default: user; AST_CONFIG wins unless --scope is given)
  --workspace <dir>     Workspace for --scope project (default: current directory)
  --json                Machine-readable JSON output (no ANSI)
  -h, --help            Show this help`,
  patch: `Usage: ast config patch <json|@file> [--scope user|project|local] [--workspace <dir>] [--json]

Merge a partial models object (or {"models":{...}}) into the target file.
roleModels merges by key; all other keys replace. Rejects unknown and secret fields.

Options:
  --scope user|project|local  Target file scope (default: user; AST_CONFIG wins unless --scope is given)
  --workspace <dir>     Workspace for --scope project (default: current directory)
  --json                Machine-readable JSON output (no ANSI)
  -h, --help            Show this help`,
  file: `Usage: ast config file [--scope user|project|local] [--workspace <dir>] [--json]

Print the target config file path without writing anything.

Options:
  --scope user|project|local  Target file scope (default: user; AST_CONFIG wins unless --scope is given)
  --workspace <dir>     Workspace for --scope project (default: current directory)
  --json                Machine-readable JSON output (no ANSI)
  -h, --help            Show this help`,
  schema: `Usage: ast config schema [--json]

Print the JSON Schema for the models block and the allowed config keys.

Options:
  --json      Machine-readable JSON object (no ANSI)
  -h, --help  Show this help`,
  validate: `Usage: ast config validate [--workspace <dir>] [--json]

Validate the effective model config (missing/invalid/plaintext secret),
credential env presence (present/missing redacted), and dsh version.

Options:
  --workspace <dir>  Workspace for project .ast/config.json (default: current directory)
  --json             Machine-readable JSON output (no ANSI)
  -h, --help         Show this help`,
}

/** Testable dependencies for config commands; production defaults read process env/TTY. */
export interface ConfigCommandDeps {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly probeDsh?: (env: Record<string, string | undefined>) => DshProbeResult
  readonly isTTY?: boolean
  readonly ask?: AskFn
}

const defaultIo: CliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface CommandContext {
  readonly cwd: string
  readonly home: string
  readonly env: Record<string, string | undefined>
}

function contextOf(deps: ConfigCommandDeps): CommandContext {
  return {
    cwd: deps.cwd ?? process.cwd(),
    home: deps.home ?? homedir(),
    env: deps.env ?? process.env,
  }
}

function wrapParse<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
}

function printSubHelp(io: CliIo, key: string): number {
  io.writeStdout(`${SUBHELP[key] ?? CONFIG_HELP}\n`)
  return 0
}

function parseLearningScope(raw: string): SkillSettingsScope {
  if (raw === 'user' || raw === 'project' || raw === 'local') return raw
  throw new CliError(
    CLI_ERROR_CODES.AST_CONFIG_INVALID,
    `--scope 只能是 user、project 或 local，收到 ${JSON.stringify(raw)}`,
  )
}

function loadLearningReport(
  workspace: string,
  ctx: CommandContext,
  scope?: SkillSettingsScope,
): SkillSettingsReport {
  try {
    return loadSkillSettingsReport({
      workspace,
      home: ctx.home,
      env: ctx.env,
      ...(scope !== undefined ? { scope } : {}),
    })
  } catch (error) {
    if (error instanceof SkillSettingsError) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, error.message)
    }
    throw error
  }
}

function renderLearningLines(report: SkillSettingsReport): string[] {
  return (Object.keys(report.settings) as Array<keyof SkillSettings>).map(
    (field) => `learning.${field}: ${String(report.settings[field])} (source: ${report.fieldSources[field]})`,
  )
}

function learningPayload(report: SkillSettingsReport): {
  learning: SkillSettings
  learningSources: Record<keyof SkillSettings, SkillSettingsSource>
} {
  return { learning: report.settings, learningSources: report.fieldSources }
}

function issueCode(issue: ConfigIssue): string {
  return issue.kind === 'plaintext_secret'
    ? CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET
    : issue.code
}

function serializeIssues(issues: ConfigIssue[]): Array<{ code: string; source: string; message: string }> {
  return issues.map((issue) => ({ code: issueCode(issue), source: issue.source, message: issue.message }))
}

function raiseIssues(issues: ConfigIssue[]): never {
  const first = issues[0]
  if (first === undefined) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, '模型配置无效')
  }
  throw new CliError(issueCode(first), issues.map((issue) => `${issue.source}：${issue.message}`).join('；'), {
    issues: serializeIssues(issues),
  })
}

function renderRoleModelLines(report: EffectiveModelReport, serialized: SerializedModels): string[] {
  const roles = Object.entries(serialized.roleModels)
  if (roles.length === 0) {
    return [`roleModels: (none) (source: ${report.fieldSources.roleModels ?? 'default'})`]
  }
  const lines = [`roleModels: ${roles.length} 个 (source: ${report.fieldSources.roleModels ?? 'default'})`]
  for (const [role, model] of roles) {
    lines.push(`  ${role}: ${model} (source: ${report.roleModelSources[role] ?? 'default'})`)
  }
  return lines
}

export function renderEffectiveReport(report: EffectiveModelReport, serialized: SerializedModels): string {
  const lines = [
    'AST config（effective models）',
    `sources: ${report.displayPaths.length > 0 ? report.displayPaths.join(' + ') : '(none)'}`,
    `baseURL: ${serialized.baseURL} (source: ${report.fieldSources.baseURL ?? 'default'})`,
    `apiKeyEnv: ${serialized.apiKeyEnv} (source: ${report.fieldSources.apiKeyEnv ?? 'default'}；${serialized.apiKeyStatus})`,
    `defaultModel: ${serialized.defaultModel} (source: ${report.fieldSources.defaultModel ?? 'default'})`,
    ...renderRoleModelLines(report, serialized),
    `timeoutMs: ${serialized.timeoutMs} (source: ${report.fieldSources.timeoutMs ?? 'default'})`,
    `streamIdleTimeoutMs: ${serialized.streamIdleTimeoutMs} (source: ${report.fieldSources.streamIdleTimeoutMs ?? 'default'})`,
  ]
  return lines.join('\n')
}

function runList(rest: string[], deps: ConfigCommandDeps, io: CliIo, helpKey: string): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, helpKey)
  const json = parsed.values.json === true
  const ctx = contextOf(deps)
  const workspace = resolve(ctx.cwd, parsed.values.workspace ?? '.')
  const learningReport = loadLearningReport(workspace, ctx)
  const report = loadEffectiveModelConfig({ cwd: workspace, home: ctx.home, env: ctx.env })
  if (report.models === null) {
    const missingOnly =
      !report.found &&
      report.issues.length > 0 &&
      report.issues.every((issue) => issue.code === CLI_ERROR_CODES.AST_CONFIG_MISSING)
    if (missingOnly || report.issues.length === 0) {
      if (json) {
        writeJsonLine(io, {
          ok: true,
          found: false,
          sources: report.sources,
          displayPaths: report.displayPaths,
          models: null,
          fieldSources: {},
          roleModelSources: {},
          ...learningPayload(learningReport),
          issues: serializeIssues(report.issues),
        })
      } else {
        io.writeStdout(
          `ast config list：未找到模型配置\n${report.issues.map((issue) => `- ${issue.source}：${issue.message}`).join('\n')}\n运行 ast config 进行引导式配置，或 ast config set models.baseURL ...\n${renderLearningLines(learningReport).join('\n')}\n`,
        )
      }
      return 0
    }
    raiseIssues(report.issues)
  }
  const serialized = serializeEffectiveModels(report)
  if (serialized === null) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, '模型配置无效')
  }
  if (json) {
    writeJsonLine(io, {
      ok: true,
      found: true,
      sources: report.sources,
      displayPaths: report.displayPaths,
      models: serialized,
      fieldSources: report.fieldSources,
      roleModelSources: report.roleModelSources,
      ...learningPayload(learningReport),
      issues: [],
    })
  } else {
    io.writeStdout(`${renderEffectiveReport(report, serialized)}\n${renderLearningLines(learningReport).join('\n')}\n`)
  }
  return 0
}

function runGet(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'get')
  if (parsed.positionals.length > 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'get 只接受一个 key')
  }
  const json = parsed.values.json === true
  const ctx = contextOf(deps)
  const workspace = resolve(ctx.cwd, parsed.values.workspace ?? '.')
  const keyRaw = parsed.positionals[0]
  const parsedKey = keyRaw !== undefined ? parseConfigKey(keyRaw) : undefined
  const scope = parsed.values.scope !== undefined ? parseLearningScope(parsed.values.scope) : undefined
  const learningReport = loadLearningReport(workspace, ctx, scope)
  if (parsedKey !== undefined && (parsedKey.kind === 'learning' || parsedKey.kind === 'learningBlock')) {
    if (parsedKey.kind === 'learningBlock') {
      if (json) {
        writeJsonLine(io, {
          ok: true,
          key: 'learning',
          value: learningReport.settings,
          fieldSources: learningReport.fieldSources,
          sources: learningReport.sources,
          displayPaths: learningReport.displayPaths,
        })
      } else {
        io.writeStdout(`${renderLearningLines(learningReport).join('\n')}\n`)
      }
      return 0
    }
    const value = learningReport.settings[parsedKey.field]
    const source = learningReport.fieldSources[parsedKey.field]
    if (json) {
      writeJsonLine(io, { ok: true, key: keyRaw, value, source })
    } else {
      io.writeStdout(`${keyRaw} = ${String(value)} (source: ${source})\n`)
    }
    return 0
  }
  const report = loadEffectiveModelConfig({ cwd: workspace, home: ctx.home, env: ctx.env })
  if (report.models === null) {
    raiseIssues(report.issues)
  }
  if (keyRaw === undefined) {
    const serialized = serializeEffectiveModels(report)
    if (serialized === null) throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, '模型配置无效')
    if (json) {
      writeJsonLine(io, {
        ok: true,
        key: null,
        models: serialized,
        fieldSources: report.fieldSources,
        roleModelSources: report.roleModelSources,
        sources: report.sources,
        displayPaths: report.displayPaths,
        ...learningPayload(learningReport),
      })
    } else {
      io.writeStdout(`${renderEffectiveReport(report, serialized)}\n${renderLearningLines(learningReport).join('\n')}\n`)
    }
    return 0
  }
  if (parsedKey === undefined) {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY, `未知配置键：${keyRaw}`)
  }
  const result = getConfigValue(report, parsedKey)
  if (json) {
    writeJsonLine(io, { ok: true, ...result })
    return 0
  }
  const display =
    result.value === null
      ? '(unset)'
      : typeof result.value === 'object'
        ? JSON.stringify(result.value)
        : String(result.value)
  const source = result.source ?? 'unset'
  const status = result.apiKeyStatus !== undefined ? `；${result.apiKeyStatus}` : ''
  io.writeStdout(`${result.key} = ${display} (source: ${source}${status})\n`)
  return 0
}

function runSet(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'set')
  if (parsed.positionals.length !== 2) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast config set <key> <value>')
  }
  const [key, value] = parsed.positionals as [string, string]
  const json = parsed.values.json === true
  const ctx = contextOf(deps)
  const parsedKey = parseConfigKey(key)
  const target = resolveConfigTarget({
    scope: parsed.values.scope,
    workspace: parsed.values.workspace,
    cwd: ctx.cwd,
    home: ctx.home,
    env: ctx.env,
  })
  const result =
    parsedKey.kind === 'learning' || parsedKey.kind === 'learningBlock'
      ? setLearningConfigValue(key, value, { target })
      : setModelConfigValue(key, value, { target, env: ctx.env })
  const apiKeyStatus = 'apiKeyStatus' in result ? result.apiKeyStatus : undefined
  if (json) {
    writeJsonLine(io, {
      ok: true,
      key: result.key,
      value: result.value,
      scope: result.scope,
      path: result.path,
      displayPath: result.displayPath,
      changed: result.changed,
      ...(result.note !== undefined ? { note: result.note } : {}),
      ...(apiKeyStatus !== undefined ? { apiKeyStatus } : {}),
    })
    return 0
  }
  const display = typeof result.value === 'object' ? JSON.stringify(result.value) : String(result.value)
  const status = apiKeyStatus !== undefined ? `（${apiKeyStatus}）` : ''
  if (result.changed) {
    io.writeStdout(
      `已写入 ${result.path}：${result.key} = ${display}${status}（scope: ${result.scope}）${result.note !== undefined ? `；${result.note}` : ''}\n`,
    )
  } else {
    io.writeStdout(`无变更：${result.path} 中 ${result.key} 已是该值${status}\n`)
  }
  return 0
}

function runUnset(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'unset')
  if (parsed.positionals.length !== 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast config unset <key>')
  }
  const key = parsed.positionals[0] as string
  const json = parsed.values.json === true
  const ctx = contextOf(deps)
  const parsedKey = parseConfigKey(key)
  const target = resolveConfigTarget({
    scope: parsed.values.scope,
    workspace: parsed.values.workspace,
    cwd: ctx.cwd,
    home: ctx.home,
    env: ctx.env,
  })
  const result =
    parsedKey.kind === 'learning' || parsedKey.kind === 'learningBlock'
      ? unsetLearningConfigValue(key, { target })
      : unsetModelConfigValue(key, { target })
  if (json) {
    writeJsonLine(io, {
      ok: true,
      key: result.key,
      changed: result.changed,
      scope: result.scope,
      path: result.path,
      displayPath: result.displayPath,
      ...(result.note !== undefined ? { note: result.note } : {}),
    })
    return 0
  }
  if (result.changed) {
    io.writeStdout(`已写入 ${result.path}：删除 ${result.key}（scope: ${result.scope}）\n`)
  } else {
    io.writeStdout(`无变更：${result.note ?? `${result.path} 中未设置 ${result.key}`}\n`)
  }
  return 0
}

function readPatchArgument(raw: string, ctx: CommandContext): unknown {
  let content: string
  if (raw.startsWith('@')) {
    const filePath = resolve(ctx.cwd, raw.slice(1))
    const display = redactPersonalPath(filePath, ctx.home)
    if (!existsSync(filePath)) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `无法读取 patch 文件：${display}`)
    }
    try {
      content = readFileSync(filePath, 'utf8')
    } catch (error) {
      throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, `无法读取 patch 文件：${display}（${messageOf(error)}）`)
    }
  } else {
    content = raw
  }
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw new CliError(CLI_ERROR_CODES.AST_CONFIG_INVALID, 'patch 不是合法 JSON')
  }
}

function runPatch(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'patch')
  if (parsed.positionals.length !== 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast config patch <json|@file>')
  }
  const rawArg = parsed.positionals[0] as string
  const json = parsed.values.json === true
  const ctx = contextOf(deps)
  const rawJson = readPatchArgument(rawArg, ctx)
  const partial = normalizePatchInput(rawJson)
  const target = resolveConfigTarget({
    scope: parsed.values.scope,
    workspace: parsed.values.workspace,
    cwd: ctx.cwd,
    home: ctx.home,
    env: ctx.env,
  })
  const result = patchModelConfig(partial, { target, env: ctx.env })
  if (json) {
    writeJsonLine(io, {
      ok: true,
      changed: result.changed,
      applied: result.applied,
      scope: result.scope,
      path: result.path,
      displayPath: result.displayPath,
      ...(result.note !== undefined ? { note: result.note } : {}),
    })
    return 0
  }
  if (result.changed) {
    io.writeStdout(
      `已写入 ${result.path}：已应用 ${result.applied.length > 0 ? result.applied.join(', ') : '(no changes)'}${result.note !== undefined ? `；${result.note}` : ''}\n`,
    )
  } else {
    io.writeStdout(`无变更：${result.path}${result.note !== undefined ? `（${result.note}）` : ''}\n`)
  }
  return 0
}

function runFile(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'file')
  const ctx = contextOf(deps)
  const target = resolveConfigTarget({
    scope: parsed.values.scope,
    workspace: parsed.values.workspace,
    cwd: ctx.cwd,
    home: ctx.home,
    env: ctx.env,
  })
  const exists = existsSync(target.path)
  if (parsed.values.json === true) {
    writeJsonLine(io, {
      ok: true,
      scope: target.scope,
      requestedScope: target.requestedScope ?? null,
      path: target.path,
      displayPath: target.displayPath,
      exists,
      ...(target.note !== undefined ? { note: target.note } : {}),
    })
    return 0
  }
  io.writeStdout(`${target.path}\n`)
  if (target.note !== undefined) io.writeStderr(`提示：${target.note}\n`)
  return 0
}

function runSchema(rest: string[], io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'schema')
  const payload = {
    ok: true,
    schema: MODEL_CONFIG_JSON_SCHEMA,
    allowedKeys: [...CONFIG_SETTABLE_KEYS],
    requiredFields: [...MODEL_CONFIG_REQUIRED_FIELDS],
  }
  if (parsed.values.json === true) {
    writeJsonLine(io, payload)
    return 0
  }
  io.writeStdout(`${JSON.stringify(MODEL_CONFIG_JSON_SCHEMA, null, 2)}\n\n允许的配置键：\n${CONFIG_SETTABLE_KEYS.map((key) => `- ${key}`).join('\n')}\n`)
  return 0
}

function renderValidationReport(report: ConfigValidationReport): string {
  const lines: string[] = ['AST config validate']
  if (report.config !== null) {
    lines.push(
      `[ok] 模型配置 — 来源：${report.displayPaths.length > 0 ? report.displayPaths.join(' + ') : '(none)'}；baseURL=${report.config.baseURL}；apiKeyEnv=${report.config.apiKeyEnv}（${report.config.apiKeyStatus}）；defaultModel=${report.config.defaultModel}；roleModels=${Object.keys(report.config.roleModels).length} 个；timeoutMs=${report.config.timeoutMs}；streamIdleTimeoutMs=${report.config.streamIdleTimeoutMs}`,
    )
  } else {
    const errors = report.issues.filter(
      (issue) => issue.severity === 'error' && issue.code !== CLI_ERROR_CODES.AST_MISSING_CREDENTIAL,
    )
    lines.push(
      `[error] 模型配置 — ${errors.length > 0 ? errors.map((issue) => `${issue.message} [${issue.code}]`).join('；') : '未加载'}`,
    )
  }
  if (report.learning !== null) {
    lines.push(
      `[ok] 学习配置 — reviewInterval=${report.learning.reviewInterval}；autoEdit=${report.learning.autoEdit}；userAutoEdit=${report.learning.userAutoEdit}；curatorEnabled=${report.learning.curatorEnabled}；intervalDays=${report.learning.intervalDays}；staleDays=${report.learning.staleDays}；archiveDays=${report.learning.archiveDays}；idleMinutes=${report.learning.idleMinutes}`,
    )
  } else {
    const errors = report.issues.filter(
      (issue) => issue.severity === 'error' && issue.message.includes('learning'),
    )
    lines.push(
      `[error] 学习配置 — ${errors.length > 0 ? errors.map((issue) => `${issue.message} [${issue.code}]`).join('；') : '未加载'}`,
    )
  }
  if (report.credentials.status !== null) {
    const ok = report.credentials.ok === true
    lines.push(
      `[${ok ? 'ok' : 'error'}] 凭据 — 环境变量 ${report.credentials.apiKeyEnv}：${report.credentials.status}${ok ? '' : ` [${CLI_ERROR_CODES.AST_MISSING_CREDENTIAL}]`}`,
    )
  }
  lines.push(
    `[${report.dsh.status}] dsh — ${report.dsh.detail}${report.dsh.code !== null ? ` [${report.dsh.code}]` : ''}`,
  )
  const errors = report.issues.filter((issue) => issue.severity === 'error').length
  const warnings = report.issues.filter((issue) => issue.severity === 'warn').length
  lines.push(`结果：${errors} 个错误，${warnings} 个警告（exit ${report.exitCode}）`)
  return lines.join('\n')
}

function runValidate(rest: string[], deps: ConfigCommandDeps, io: CliIo): number {
  const parsed = wrapParse(() =>
    parseArgs({
      args: rest,
      options: {
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }),
  )
  if (parsed.values.help === true) return printSubHelp(io, 'validate')
  const ctx = contextOf(deps)
  const workspace = resolve(ctx.cwd, parsed.values.workspace ?? '.')
  const probeDsh = deps.probeDsh ?? defaultProbeDsh
  const report = validateModelConfig({
    workspace,
    home: ctx.home,
    env: ctx.env,
    probeDsh,
  })
  if (parsed.values.json === true) {
    writeJsonLine(io, report)
  } else {
    io.writeStdout(`${renderValidationReport(report)}\n`)
  }
  return report.exitCode
}

export async function runConfig(
  argv: string[] = [],
  deps: ConfigCommandDeps = {},
  io: CliIo = defaultIo,
): Promise<number> {
  const json = argv.includes('--json')
  try {
    const sub = argv[0]
    if (sub === undefined) return await runConfigWizard([], deps, io)
    if (sub === '--help' || sub === '-h') {
      io.writeStdout(`${CONFIG_HELP}\n`)
      return 0
    }
    if (sub.startsWith('-')) return await runConfigWizard(argv, deps, io)
    const rest = argv.slice(1)
    switch (sub) {
      case 'list':
      case 'show':
        return runList(rest, deps, io, sub)
      case 'get':
        return runGet(rest, deps, io)
      case 'set':
        return runSet(rest, deps, io)
      case 'unset':
        return runUnset(rest, deps, io)
      case 'patch':
        return runPatch(rest, deps, io)
      case 'file':
        return runFile(rest, deps, io)
      case 'schema':
        return runSchema(rest, io)
      case 'validate':
        return runValidate(rest, deps, io)
      case 'setup':
      case 'wizard':
      case 'configure':
        return await runConfigWizard(rest, deps, io)
      default:
        throw new CliError(
          CLI_ERROR_CODES.AST_UNKNOWN_COMMAND,
          `未知 config 子命令：${sub}；运行 ast config --help 查看用法`,
        )
    }
  } catch (error) {
    return emitCliError(error, json, io)
  }
}

export async function runConfigure(
  argv: string[] = [],
  deps: ConfigCommandDeps = {},
  io: CliIo = defaultIo,
): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    io.writeStdout(`${WIZARD_HELP}\n`)
    return 0
  }
  return runConfigWizard(argv, deps, io)
}
