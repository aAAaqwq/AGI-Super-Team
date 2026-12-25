import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Conductor } from '@ast/conductor'
import { AST_ERROR_CODES, type RuntimeManifest } from '@ast/contracts'
import { CLI_ERROR_CODES } from '../codes.js'
import { redactPersonalPath } from '../config.js'
import { formatErrorLine, messageOf } from '../errors.js'
import {
  formatMemoryReviewLines,
  formatReceiptLines,
  formatRoutingLines,
  formatSessionMarkdown,
  formatSkillsUsageLines,
  formatTeamLines,
  truncate,
} from '../render/chat.js'
import type { ChatMode, ChatSession, SessionStore } from '../sessions/store.js'
import { formatRoleIndex, resolveRoleTarget } from './agent-index.js'
import { renderEffectiveReport } from './config.js'
import { loadEffectiveModelConfig, serializeEffectiveModels } from './config-inspect.js'
import { resolveConfigTarget, setModelConfigValue } from './config-store.js'
import { buildDoctorReport, renderDoctorReport, type PartialDoctorDeps } from './doctor.js'

/**
 * Slash commands are executed locally against the current session snapshot.
 * Read-only commands only read session/run-store/config state; session
 * switches are returned as effects so App owns transcript reset semantics.
 */

export const SLASH_COMMANDS = [
  '/agent',
  '/ceo',
  '/ask',
  '/route',
  '/team',
  '/skills',
  '/memory',
  '/receipt',
  '/clear',
  '/new',
  '/resume',
  '/history',
  '/export',
  '/model',
  '/config',
  '/doctor',
  '/cost',
  '/help',
  '/quit',
] as const
export type SlashCommandName = (typeof SLASH_COMMANDS)[number]

export type ChatCommandKind = 'info' | 'error'

export type ChatCommandEffect =
  | { readonly kind: 'clear' }
  | { readonly kind: 'switch-session'; readonly session: ChatSession; readonly resumed: boolean }
  | { readonly kind: 'set-agent'; readonly agent: string }
  | { readonly kind: 'start-turn'; readonly agent: string; readonly message: string }

export interface ChatCommandResult {
  readonly command: string
  readonly kind: ChatCommandKind
  readonly text: string
  readonly quit?: boolean
  readonly effect?: ChatCommandEffect | undefined
}

export interface ChatCommandContext {
  readonly session: ChatSession
  readonly conductor: Pick<Conductor, 'getReceipt' | 'memoryReview'>
  readonly manifest: RuntimeManifest
  readonly sessionStore?: Pick<SessionStore, 'create' | 'save' | 'load' | 'list'> | undefined
  readonly workspace?: string | undefined
  /** Project workspace holding `.ast/config.json` (defaults to `workspace`). */
  readonly configWorkspace?: string | undefined
  readonly home?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly mode?: ChatMode | undefined
  readonly model?: string | undefined
  readonly doctorDeps?: PartialDoctorDeps | undefined
}

export const SLASH_HELP_TEXT = `可用命令：
  /agent [id|序号] 查看角色索引或切换当前角色
  /ceo           切回 CEO（等同于 /agent ceo）
  /ask <id|序号> <消息> 单次向指定角色提问（不切换当前角色）
  /route         最近一次路由假设
  /team          最近一轮委派明细（子 run、角色、状态、Governor）
  /skills        最近一次技能加载
  /memory        待审候选记忆
  /receipt       最近一次运行回执
  /clear         清屏（会话记录保留）
  /new           新建会话
  /resume [id]   恢复会话；不带 id 列出可恢复会话
  /history [n]   查看当前会话最近 n 条消息（默认 10）
  /export [path] 导出当前会话为 Markdown
  /model [name]  查看模型；写入 defaultModel（下次启动生效）
  /config        查看生效配置
  /doctor        环境诊断
  /cost          用量与费用（当前未记录）
  /help          显示本帮助
  /quit          退出（有运行中的任务时先取消）
直接输入任务开始一次运行；Ctrl-C 取消当前运行并退出。`

interface ParsedSlash {
  readonly name: string
  readonly args: readonly string[]
}

export function parseSlashCommand(input: string): ParsedSlash | null {
  const trimmed = input.trim()
  if (!trimmed.startsWith('/')) return null
  const body = trimmed.slice(1)
  const [first = '', ...rest] = body.split(/\s+/)
  return { name: first.toLowerCase(), args: rest.filter((part) => part.length > 0) }
}

function lastRun(session: ChatSession) {
  return session.runs[session.runs.length - 1]
}

function unknownCommand(name: string): ChatCommandResult {
  const shown = name.length > 0 ? `/${name}` : '/'
  return {
    command: shown,
    kind: 'error',
    text: `未知命令 ${shown} [${CLI_ERROR_CODES.AST_UNKNOWN_COMMAND}]；输入 /help 查看可用命令`,
  }
}

function unsupported(command: string, reason: string): ChatCommandResult {
  return { command, kind: 'error', text: `${reason} [${CLI_ERROR_CODES.AST_NOT_IMPLEMENTED}]` }
}

function envOf(context: ChatCommandContext): Record<string, string | undefined> {
  return context.env !== undefined ? { ...context.env } : { ...process.env }
}

function homeOf(context: ChatCommandContext): string {
  return context.home ?? homedir()
}

function workspaceOf(context: ChatCommandContext): string {
  return context.workspace ?? process.cwd()
}

function configWorkspaceOf(context: ChatCommandContext): string {
  return context.configWorkspace ?? workspaceOf(context)
}

function formatTimestamp(at: string): string {
  return at.length >= 19 ? at.slice(0, 19).replace('T', ' ') : at
}

const ROLE_LABELS: Record<'user' | 'assistant' | 'system', string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
}

function historyResult(command: string, session: ChatSession, args: readonly string[]): ChatCommandResult {
  let limit = 10
  if (args.length > 0) {
    const raw = args[0] ?? ''
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
      return {
        command,
        kind: 'error',
        text: `用法：/history [条数] [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`,
      }
    }
    limit = Number(raw)
  }
  if (session.messages.length === 0) {
    return { command, kind: 'info', text: '当前会话没有消息。' }
  }
  const shown = session.messages.slice(Math.max(0, session.messages.length - limit))
  const lines = [`历史（${shown.length}/${session.messages.length} 条）：`]
  for (let offset = 0; offset < shown.length; offset += 1) {
    const message = shown[offset]!
    const index = session.messages.length - shown.length + offset + 1
    const oneLine = message.text.replace(/\s+/g, ' ').trim()
    lines.push(
      `${index}. ${ROLE_LABELS[message.role]} · ${formatTimestamp(message.at)} · ${truncate(oneLine, 160)}`,
    )
  }
  return { command, kind: 'info', text: lines.join('\n') }
}

function resumeResult(
  command: string,
  args: readonly string[],
  context: ChatCommandContext,
): ChatCommandResult {
  const store = context.sessionStore
  if (store === undefined) return unsupported(command, '当前上下文不支持恢复会话')
  if (args[0] === undefined) {
    try {
      const sessions = store.list()
      if (sessions.length === 0) return { command, kind: 'info', text: '没有可恢复的会话。' }
      const lines = [`可恢复会话（${sessions.length}）：`]
      for (const summary of sessions) {
        const goal = summary.lastGoal !== null ? ` · ${truncate(summary.lastGoal.replace(/\s+/g, ' '), 60)}` : ''
        lines.push(
          `- ${summary.id} · ${formatTimestamp(summary.updatedAt)} · ${summary.messageCount} 条消息 · ${summary.runCount} 次运行${goal}`,
        )
      }
      lines.push('用法：/resume <会话 id>')
      return { command, kind: 'info', text: lines.join('\n') }
    } catch (error) {
      return { command, kind: 'error', text: `读取会话列表失败：${formatErrorLine(error)}` }
    }
  }
  try {
    const loaded = store.load(args[0])
    return {
      command,
      kind: 'info',
      text: '',
      effect: { kind: 'switch-session', session: loaded.session, resumed: true },
    }
  } catch (error) {
    return { command, kind: 'error', text: `恢复失败：${formatErrorLine(error)}` }
  }
}

function newSessionResult(command: string, context: ChatCommandContext): ChatCommandResult {
  const store = context.sessionStore
  if (store === undefined) return unsupported(command, '当前上下文不支持新建会话')
  try {
    const created = store.create({
      mode: context.mode ?? context.session.mode,
      activeAgent: context.manifest.hierarchy.coordinator,
    })
    const saved = store.save(created)
    return {
      command,
      kind: 'info',
      text: '',
      effect: { kind: 'switch-session', session: saved, resumed: false },
    }
  } catch (error) {
    return { command, kind: 'error', text: `新建会话失败：${formatErrorLine(error)}` }
  }
}

function exportResult(command: string, args: readonly string[], context: ChatCommandContext): ChatCommandResult {
  const workspace = workspaceOf(context)
  const home = homeOf(context)
  const relative = args.join(' ')
  const target = relative.length > 0 ? resolve(workspace, relative) : join(workspace, '.ast', 'exports', `${context.session.id}.md`)
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, formatSessionMarkdown(context.session), 'utf8')
  } catch (error) {
    return {
      command,
      kind: 'error',
      text: `导出失败：${messageOf(error)} [${CLI_ERROR_CODES.AST_EXPORT_FAILED}]`,
    }
  }
  const display = redactPersonalPath(target, home)
  return {
    command,
    kind: 'info',
    text: `已导出 ${display}（${context.session.messages.length} 条消息）`,
  }
}

function modelResult(command: string, args: readonly string[], context: ChatCommandContext): ChatCommandResult {
  const env = envOf(context)
  const home = homeOf(context)
  const workspace = configWorkspaceOf(context)
  if (args.length > 0) {
    const model = args.join(' ')
    try {
      const target = resolveConfigTarget({ workspace, cwd: workspace, home, env })
      const result = setModelConfigValue('models.defaultModel', model, { target, env })
      return {
        command,
        kind: 'info',
        text: result.changed
          ? `已写入 ${result.displayPath}：defaultModel = ${model}；下次启动生效`
          : `defaultModel 已是 ${model}`,
      }
    } catch (error) {
      return { command, kind: 'error', text: `写入模型失败：${formatErrorLine(error)}` }
    }
  }
  const report = loadEffectiveModelConfig({ cwd: workspace, home, env })
  const serialized = serializeEffectiveModels(report)
  const lines: string[] = []
  if (context.model !== undefined) lines.push(`当前模型：${context.model}`)
  if (serialized !== null) {
    if (serialized.defaultModel !== context.model) lines.push(`defaultModel：${serialized.defaultModel}`)
    const roles = Object.entries(serialized.roleModels)
    lines.push(`roleModels：${roles.length > 0 ? roles.map(([role, model]) => `${role}=${model}`).join(', ') : '(none)'}`)
    lines.push(`配置来源：${report.displayPaths.length > 0 ? report.displayPaths.join(' + ') : '(none)'}`)
    lines.push(`apiKeyEnv：${serialized.apiKeyEnv}（${serialized.apiKeyStatus}）`)
  } else if (lines.length > 0) {
    lines.push('模型配置：未找到；运行 ast config 配置')
  } else {
    return { command, kind: 'error', text: '未找到模型配置；运行 ast config 配置。' }
  }
  return { command, kind: 'info', text: lines.join('\n') }
}

function configResult(command: string, context: ChatCommandContext): ChatCommandResult {
  const env = envOf(context)
  const home = homeOf(context)
  const workspace = configWorkspaceOf(context)
  const report = loadEffectiveModelConfig({ cwd: workspace, home, env })
  const serialized = serializeEffectiveModels(report)
  if (serialized === null) {
    const issues = report.issues
    const missingOnly =
      issues.length === 0 || issues.every((issue) => issue.code === CLI_ERROR_CODES.AST_CONFIG_MISSING)
    if (missingOnly) {
      return { command, kind: 'info', text: '未找到模型配置；运行 ast config 配置。' }
    }
    const firstCode = issues[0]?.code ?? CLI_ERROR_CODES.AST_CONFIG_INVALID
    const detail = issues.map((issue) => `${issue.source}：${issue.message}`).join('；')
    return { command, kind: 'error', text: `模型配置无效：${detail} [${firstCode}]` }
  }
  return {
    command,
    kind: 'info',
    text: `${renderEffectiveReport(report, serialized)}\n修改：ast config set <key> <value>`,
  }
}

function doctorResult(command: string, context: ChatCommandContext): ChatCommandResult {
  const env = envOf(context)
  const home = homeOf(context)
  const workspace = configWorkspaceOf(context)
  const deps: PartialDoctorDeps = {
    ...(context.doctorDeps ?? {}),
    cwd: context.doctorDeps?.cwd ?? workspace,
    workspace: context.doctorDeps?.workspace ?? workspace,
    home: context.doctorDeps?.home ?? home,
    env: context.doctorDeps?.env ?? env,
  }
  try {
    const report = buildDoctorReport(deps)
    return { command, kind: report.ok ? 'info' : 'error', text: renderDoctorReport(report) }
  } catch (error) {
    return { command, kind: 'error', text: `诊断失败：${formatErrorLine(error)}` }
  }
}

function currentAgentOf(context: ChatCommandContext): string {
  const candidate = context.session.activeAgent
  if (candidate !== undefined && context.manifest.roles.some((role) => role.id === candidate)) return candidate
  return context.manifest.hierarchy.coordinator
}

function roleUsageError(command: string, context: ChatCommandContext, usage: string): ChatCommandResult {
  return {
    command,
    kind: 'error',
    text: `用法：${usage} [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]\n${formatRoleIndex(context.manifest, currentAgentOf(context))}`,
  }
}

function unknownRoleResult(command: string, raw: string, context: ChatCommandContext): ChatCommandResult {
  return {
    command,
    kind: 'error',
    text: `未知角色：${raw} [${AST_ERROR_CODES.AST_UNKNOWN_ROLE}]\n${formatRoleIndex(context.manifest, currentAgentOf(context))}`,
  }
}

function agentSwitchResult(command: string, raw: string, context: ChatCommandContext): ChatCommandResult {
  const resolution = resolveRoleTarget(context.manifest, raw)
  if (!resolution.ok) return unknownRoleResult(command, raw, context)
  const target = resolution.entry
  if (context.sessionStore !== undefined) {
    try {
      context.sessionStore.save({ ...context.session, activeAgent: target.id })
    } catch (error) {
      return { command, kind: 'error', text: `保存会话失败：${formatErrorLine(error)}` }
    }
  }
  return {
    command,
    kind: 'info',
    text: `当前角色：${target.id}`,
    effect: { kind: 'set-agent', agent: target.id },
  }
}

interface ParsedAsk {
  readonly role: string
  readonly message: string
}

function parseAskArguments(input: string): ParsedAsk | null {
  const trimmed = input.trim()
  if (!/^\/ask(?:\s|$)/i.test(trimmed)) return null
  const body = trimmed.slice(4).trimStart()
  if (body.length === 0) return null
  const match = /^(\S+)\s+([\s\S]*)$/.exec(body)
  if (match === null) return null
  const role = match[1] ?? ''
  const message = (match[2] ?? '').trim()
  if (role.length === 0 || message.length === 0) return null
  return { role, message }
}

/**
 * Returns null when the input is not a slash command. Every error path returns
 * a human message + AST code and never throws for user input.
 */
export async function executeSlashCommand(
  input: string,
  context: ChatCommandContext,
): Promise<ChatCommandResult | null> {
  const parsed = parseSlashCommand(input)
  if (parsed === null) return null
  const command = `/${parsed.name}`
  switch (parsed.name) {
    case 'help':
      return { command: '/help', kind: 'info', text: SLASH_HELP_TEXT }
    case 'quit':
      return { command: '/quit', kind: 'info', text: '已退出。', quit: true }
    case 'route': {
      const run = lastRun(context.session)
      if (run?.routing === undefined) {
        return { command: '/route', kind: 'info', text: '尚无路由信息；先发送一条任务。' }
      }
      return {
        command: '/route',
        kind: 'info',
        text: [`路由假设（${run.runId}）：`, ...formatRoutingLines(run.routing)].join('\n'),
      }
    }
    case 'agent': {
      if (parsed.args.length === 0) {
        return { command: '/agent', kind: 'info', text: formatRoleIndex(context.manifest, currentAgentOf(context)) }
      }
      if (parsed.args.length > 1) return roleUsageError('/agent', context, '/agent [id|序号]')
      return agentSwitchResult('/agent', parsed.args[0] ?? '', context)
    }
    case 'ceo': {
      if (parsed.args.length > 0) return roleUsageError('/ceo', context, '/ceo')
      return agentSwitchResult('/ceo', context.manifest.hierarchy.coordinator, context)
    }
    case 'ask': {
      const ask = parseAskArguments(input)
      if (ask === null) {
        return {
          command: '/ask',
          kind: 'error',
          text: `用法：/ask <id|序号> <消息> [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`,
        }
      }
      const resolution = resolveRoleTarget(context.manifest, ask.role)
      if (!resolution.ok) return unknownRoleResult('/ask', ask.role, context)
      return {
        command: '/ask',
        kind: 'info',
        text: '',
        effect: { kind: 'start-turn', agent: resolution.entry.id, message: ask.message },
      }
    }
    case 'team': {
      const run = lastRun(context.session)
      if (run === undefined) {
        return { command: '/team', kind: 'info', text: '尚无运行；先发送一条任务。' }
      }
      return {
        command: '/team',
        kind: 'info',
        text: [`最近一轮委派（${run.runId}）：`, ...formatTeamLines(run)].join('\n'),
      }
    }
    case 'skills': {
      const run = lastRun(context.session)
      const tasks = run?.tasks ?? []
      if (tasks.length === 0) {
        return {
          command: '/skills',
          kind: 'info',
          text: `尚无技能加载记录；manifest 共 ${context.manifest.roles.length} 个角色 / ${context.manifest.skills.length} 个技能，可用 ast skills list 查看角色白名单。`,
        }
      }
      return {
        command: '/skills',
        kind: 'info',
        text: [`技能加载（${run?.runId ?? ''}）：`, ...formatSkillsUsageLines(tasks)].join('\n'),
      }
    }
    case 'memory': {
      try {
        const review = await context.conductor.memoryReview()
        return { command: '/memory', kind: 'info', text: formatMemoryReviewLines(review).join('\n') }
      } catch (error) {
        return { command: '/memory', kind: 'error', text: `读取记忆失败：${formatErrorLine(error)}` }
      }
    }
    case 'receipt': {
      const run = lastRun(context.session)
      if (run === undefined) {
        return { command: '/receipt', kind: 'info', text: '尚无运行回执；先发送一条任务。' }
      }
      try {
        const receipt = await context.conductor.getReceipt(run.runId)
        if (receipt === null) {
          return {
            command: '/receipt',
            kind: 'info',
            text: `未找到运行回执：${run.runId}`,
          }
        }
        return { command: '/receipt', kind: 'info', text: formatReceiptLines(receipt).join('\n') }
      } catch (error) {
        return { command: '/receipt', kind: 'error', text: `读取回执失败：${formatErrorLine(error)}` }
      }
    }
    case 'clear':
      return {
        command: '/clear',
        kind: 'info',
        text: '已清屏；会话记录保留，/new 开新会话。',
        effect: { kind: 'clear' },
      }
    case 'new':
      return newSessionResult('/new', context)
    case 'resume':
      return resumeResult('/resume', parsed.args, context)
    case 'history':
      return historyResult('/history', context.session, parsed.args)
    case 'export':
      return exportResult('/export', parsed.args, context)
    case 'model':
      return modelResult('/model', parsed.args, context)
    case 'config':
      return configResult('/config', context)
    case 'doctor':
      return doctorResult('/doctor', context)
    case 'cost':
      return {
        command: '/cost',
        kind: 'info',
        text: `当前版本不记录 token 用量与费用，无法提供 /cost。[${CLI_ERROR_CODES.AST_NOT_IMPLEMENTED}]`,
      }
    default:
      return unknownCommand(parsed.name)
  }
}
