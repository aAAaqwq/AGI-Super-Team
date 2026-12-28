import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Conductor } from '@ast/conductor'
import { AST_ERROR_CODES, type RuntimeManifest } from '@ast/contracts'
import { CLI_ERROR_CODES } from '../codes.js'
import { redactPersonalPath } from '../config.js'
import { formatErrorLine } from '../errors.js'
import {
  formatMemoryReviewLines,
  formatReceiptLines,
  formatRoutingLines,
  formatSessionMarkdown,
  formatSkillsUsageLines,
  formatTeamLines,
  shortRunId,
  truncate,
  wrapDisplayLines,
} from '../render/chat.js'
import { displayWidth } from '../render/width.js'
import {
  resolveMessageAgent,
  type ChatMode,
  type ChatRunRecord,
  type ChatSession,
  type SessionStore,
} from '../sessions/store.js'
import {
  formatRoleIndex,
  resolveRoleTarget,
  ROLE_INDEX_MAX_WIDTH,
} from './agent-index.js'
import { renderEffectiveReport } from './config.js'
import { loadEffectiveModelConfig, serializeEffectiveModels } from './config-inspect.js'
import { resolveConfigTarget, setModelConfigValue } from './config-store.js'
import { buildDoctorReport, renderDoctorReport, type PartialDoctorDeps } from './doctor.js'
import { copyAssistantReply } from './chat-copy.js'
import { copyToClipboard, type ClipboardFn } from '../ui/clipboard.js'
import { shortcutsText } from '../ui/keymap.js'

/**
 * Slash commands are executed locally against the current session snapshot.
 * Read-only commands only read session/run-store/config state; session
 * switches are returned as effects so App owns transcript reset semantics.
 */

export const COMMAND_GROUPS = ['角色', '查看', '会话', '配置', '帮助'] as const
export type ChatCommandGroup = (typeof COMMAND_GROUPS)[number]

export interface CommandMetadata {
  /** Command token with the leading slash, e.g. `/copy`. */
  readonly name: string
  /** Argument shape appended to the name in usage rows, or '' for none. */
  readonly args: string
  readonly description: string
  /** Short description used by the 46-column /help layout. */
  readonly compact: string
  readonly group: ChatCommandGroup
}

/**
 * Single source of truth for slash commands: `/help`, Tab completion, the
 * slash menu and `/shortcuts` all derive names/descriptions/grouping here.
 */
export const COMMAND_METADATA = [
  { name: '/agent', args: '[id|序号]', description: '查看角色索引、切换角色', compact: '查看索引、切角色', group: '角色' },
  { name: '/ceo', args: '', description: '切回 CEO', compact: '', group: '角色' },
  { name: '/ask', args: '<id|序号> <消息>', description: '单次向指定角色提问（不切换当前角色）', compact: '单次问指定角色', group: '角色' },
  { name: '/route', args: '', description: '查看最近路由假设', compact: '路由假设', group: '查看' },
  { name: '/team', args: '', description: '查看委派明细', compact: '委派明细', group: '查看' },
  { name: '/skills', args: '', description: '查看技能加载', compact: '技能加载', group: '查看' },
  { name: '/memory', args: '', description: '查看待审候选记忆', compact: '待审记忆', group: '查看' },
  { name: '/receipt', args: '', description: '查看最近一次运行回执', compact: '最近回执', group: '查看' },
  { name: '/copy', args: '[N]', description: '复制倒数第 N 条回答（默认最近一条）', compact: '复制回答', group: '会话' },
  { name: '/clear', args: '', description: '清屏（保留记录）', compact: '清屏', group: '会话' },
  { name: '/new', args: '', description: '新建会话', compact: '新会话', group: '会话' },
  { name: '/resume', args: '[id]', description: '恢复会话', compact: '恢复', group: '会话' },
  { name: '/history', args: '[n]', description: '查看最近消息', compact: '最近消息', group: '会话' },
  { name: '/export', args: '[path]', description: '导出当前会话为 Markdown', compact: '导出 Markdown', group: '会话' },
  { name: '/model', args: '[name]', description: '查看或设置模型（下次启动生效）', compact: '设模型', group: '配置' },
  { name: '/config', args: '', description: '查看生效配置', compact: '查看配置', group: '配置' },
  { name: '/doctor', args: '', description: '环境诊断', compact: '诊断', group: '配置' },
  { name: '/shortcuts', args: '', description: '查看快捷键', compact: '快捷键', group: '帮助' },
  { name: '/help', args: '', description: '帮助', compact: '帮助', group: '帮助' },
  { name: '/quit', args: '', description: '退出（有运行任务时先取消）', compact: '退出（先取消任务）', group: '帮助' },
] as const satisfies readonly CommandMetadata[]

export type SlashCommandName = (typeof COMMAND_METADATA)[number]['name']

export const SLASH_COMMANDS: readonly SlashCommandName[] = COMMAND_METADATA.map((entry) => entry.name)

export function commandUsage(entry: Pick<CommandMetadata, 'name' | 'args'>): string {
  return entry.args.length > 0 ? `${entry.name} ${entry.args}` : entry.name
}

export function findCommandMetadata(name: string): CommandMetadata | undefined {
  const normalized = (name.startsWith('/') ? name : `/${name}`).toLowerCase()
  return COMMAND_METADATA.find((entry) => entry.name === normalized)
}

export function commandsInGroup(): ReadonlyArray<{
  readonly group: ChatCommandGroup
  readonly commands: readonly CommandMetadata[]
}> {
  return COMMAND_GROUPS.map((group) => ({
    group,
    commands: COMMAND_METADATA.filter((entry) => entry.group === group),
  }))
}

export type ChatCommandKind = 'info' | 'error'

export type ChatCommandEffect =
  | { readonly kind: 'clear' }
  | {
      readonly kind: 'switch-session'
      readonly session: ChatSession
      readonly resumed: boolean
      /** Session switches start from an empty viewport, like /clear. */
      readonly clear: true
    }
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
  /** Terminal columns for width-aware command output; App should pass its current width. */
  readonly columns?: number | undefined
  /** Clipboard writer override (tests inject a fake instead of spawning pbcopy/xclip). */
  readonly clipboard?: ClipboardFn | undefined
}

/**
 * Grouping for `/help` rows only; names, args and descriptions come from
 * COMMAND_METADATA. Any metadata command missing here falls back to its own
 * row so adding a command never drops it from help.
 */
const HELP_ROW_GROUPS: readonly (readonly SlashCommandName[])[] = [
  ['/agent', '/ceo'],
  ['/ask'],
  ['/route', '/team'],
  ['/skills', '/memory'],
  ['/receipt', '/copy'],
  ['/clear', '/new'],
  ['/resume', '/history'],
  ['/export'],
  ['/model', '/config'],
  ['/doctor'],
  ['/shortcuts'],
  ['/help', '/quit'],
]

function buildHelpRows(): readonly (readonly CommandMetadata[])[] {
  const rows: CommandMetadata[][] = []
  const used = new Set<string>()
  for (const group of HELP_ROW_GROUPS) {
    const entries: CommandMetadata[] = []
    for (const name of group) {
      const entry = COMMAND_METADATA.find((candidate) => candidate.name === name)
      if (entry === undefined) continue
      entries.push(entry)
      used.add(entry.name)
    }
    if (entries.length > 0) rows.push(entries)
  }
  for (const entry of COMMAND_METADATA) {
    if (!used.has(entry.name)) rows.push([entry])
  }
  return rows
}

const HELP_ROWS = buildHelpRows()

const HELP_DEFAULT_WIDTH = 100
const HELP_STACK_BELOW_WIDTH = 60
/** Breathing room between the command column and its description. */
const HELP_DESCRIPTION_GAP = 4
const HELP_HEADING = '可用命令：'
const HELP_HINT_PREFIX = '提示：'
// Placeholder and footer already teach input and `?`; only keep the one fact
// neither shows.
const HELP_HINT = 'Ctrl-C 取消当前回合。'

function padRightWidth(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? `${text}${' '.repeat(gap)}` : text
}

/**
 * Word-aware wrap for help rows: tokens stay intact so command names are never
 * split, and continuation lines use their own (narrower) budget for indents.
 */
function wrapHelpText(text: string, firstBudget: number, continuationBudget: number): string[] {
  const lines: string[] = []
  let current = ''
  let budget = Math.max(8, firstBudget)
  const nextBudget = Math.max(8, continuationBudget)
  const flush = () => {
    if (current.length === 0) return
    lines.push(current)
    current = ''
    budget = nextBudget
  }
  for (const token of text.split(/\s+/).filter((part) => part.length > 0)) {
    const candidate = current.length === 0 ? token : `${current} ${token}`
    if (displayWidth(candidate) <= budget) {
      current = candidate
      continue
    }
    flush()
    if (displayWidth(token) <= budget) {
      current = token
      continue
    }
    const chunks = wrapDisplayLines(token, budget)
    lines.push(chunks[0] ?? '')
    budget = nextBudget
    const rest = wrapDisplayLines(chunks.slice(1).join(''), budget)
    for (const chunk of rest.slice(0, -1)) lines.push(chunk)
    current = rest[rest.length - 1] ?? ''
  }
  flush()
  return lines.length > 0 ? lines : ['']
}

/**
 * Renders `/help` at a given terminal width. The output is a small fixed
 * structure for line-oriented coloring: heading, command rows indented by two
 * spaces (`  /...`, wrapped continuations indented by four), a blank line, then
 * a hint block starting with `提示：` at column zero.
 */
export function formatHelp(columns = HELP_DEFAULT_WIDTH): string {
  const width = Math.max(20, Math.floor(columns))
  const lines = [HELP_HEADING]
  if (width < HELP_STACK_BELOW_WIDTH) {
    for (const row of HELP_ROWS) {
      const commands = row.map((entry) => commandUsage(entry)).join(' · ')
      const descriptions = row
        .map((entry) => entry.compact)
        .filter((part) => part.length > 0)
      const content = descriptions.length > 0 ? `${commands} ${descriptions.join('、')}` : commands
      const rowLines = wrapHelpText(content, width - 2, width - 4)
      lines.push(`  ${rowLines[0] ?? ''}`)
      for (const continuation of rowLines.slice(1)) lines.push(`    ${continuation}`)
    }
  } else {
    const rendered = HELP_ROWS.map((row) => ({
      command: row.map((entry) => commandUsage(entry)).join(' · '),
      description: row.map((entry) => entry.description).join(' / '),
    }))
    const commandWidth = Math.max(...rendered.map((row) => displayWidth(row.command)))
    const descriptionColumn = 2 + commandWidth + HELP_DESCRIPTION_GAP
    const descriptionWidth = Math.max(10, width - descriptionColumn)
    for (const { command, description } of rendered) {
      const descriptionLines = wrapDisplayLines(description, descriptionWidth)
      lines.push(`  ${padRightWidth(command, commandWidth)}${' '.repeat(HELP_DESCRIPTION_GAP)}${descriptionLines[0] ?? ''}`)
      for (const continuation of descriptionLines.slice(1)) {
        lines.push(`${' '.repeat(descriptionColumn)}${continuation}`)
      }
    }
  }
  const hintLines = wrapHelpText(HELP_HINT, width - displayWidth(HELP_HINT_PREFIX), width - 4)
  lines.push('')
  lines.push(`${HELP_HINT_PREFIX}${hintLines[0] ?? ''}`)
  for (const continuation of hintLines.slice(1)) lines.push(`    ${continuation}`)
  return lines.join('\n')
}

export const SLASH_HELP_TEXT = formatHelp()

/** Explicit context width wins; otherwise detect the TTY; tests get a stable fallback. */
function terminalColumns(context: ChatCommandContext, fallback: number): number {
  const explicit = context.columns
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit)
  const detected = (process.stdout as { readonly columns?: unknown }).columns
  if (typeof detected === 'number' && Number.isFinite(detected) && detected > 0) return Math.floor(detected)
  return fallback
}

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

function hasDelegation(run: ChatRunRecord): boolean {
  return (run.delegations?.length ?? 0) > 0 || (run.children?.length ?? 0) > 0
}

/**
 * Prefer the in-progress run when it already recorded delegation work;
 * otherwise walk back to the latest run that has delegations or children.
 */
function teamRun(session: ChatSession): ChatRunRecord | undefined {
  const running = [...session.runs].reverse().find((run) => run.status === 'running' && hasDelegation(run))
  if (running !== undefined) return running
  for (let index = session.runs.length - 1; index >= 0; index -= 1) {
    const run = session.runs[index]
    if (run !== undefined && hasDelegation(run)) return run
  }
  return undefined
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
    const agent = message.role === 'assistant' ? resolveMessageAgent(session, message) : undefined
    const speaker = agent !== undefined ? `${ROLE_LABELS[message.role]} · ${agent}` : ROLE_LABELS[message.role]
    lines.push(`${index}. ${speaker} · ${formatTimestamp(message.at)} · ${truncate(oneLine, 160)}`)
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
      text: `已恢复会话 ${loaded.session.id}`,
      effect: { kind: 'switch-session', session: loaded.session, resumed: true, clear: true },
    }
  } catch (error) {
    const line = formatErrorLine(error)
    const action = line.includes('/new') ? '' : '；用 /new 新建会话'
    return { command, kind: 'error', text: `恢复失败：${line}${action}` }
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
      text: `已新建会话 ${saved.id}（旧会话已释放，可用 /resume 恢复）`,
      effect: { kind: 'switch-session', session: saved, resumed: false, clear: true },
    }
  } catch (error) {
    return { command, kind: 'error', text: `新建会话失败：${formatErrorLine(error)}` }
  }
}

function fileErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { readonly code: unknown }).code)
    : ''
}

function isDirectoryTarget(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

interface ExportFailureCopy {
  readonly reason: string
  readonly action: string
}

function mkdirFailureCopy(code: string, parent: string): ExportFailureCopy {
  switch (code) {
    case 'EEXIST':
    case 'ENOTDIR':
      return { reason: `上级路径不是目录：${parent}`, action: '请换一个导出路径，确保上级目录是文件夹' }
    case 'EACCES':
    case 'EPERM':
      return { reason: `没有写入权限：${parent}`, action: '请换一个有写入权限的导出路径' }
    case 'EROFS':
      return { reason: '目标文件系统只读', action: '请换一个可写的导出路径' }
    default:
      return { reason: '无法创建导出目录', action: '请换一个导出路径（如 /export out/session.md）' }
  }
}

function writeFailureCopy(code: string, target: string, display: string, parent: string): ExportFailureCopy {
  const directory = {
    reason: `目标是一个目录：${display}，需要填写文件名`,
    action: '请换一个导出路径（如 /export out/session.md）',
  }
  switch (code) {
    case 'EEXIST':
      if (isDirectoryTarget(target)) return directory
      return {
        reason: `目标文件已存在：${display}`,
        action: '换一个导出路径，或删除该文件后重试',
      }
    case 'EISDIR':
      return directory
    case 'EACCES':
    case 'EPERM':
      return { reason: `没有写入权限：${display}`, action: '请换一个有写入权限的导出路径' }
    case 'ENOTDIR':
      return { reason: `上级路径不是目录：${parent}`, action: '请换一个导出路径，确保上级目录是文件夹' }
    case 'EROFS':
      return { reason: '目标文件系统只读', action: '请换一个可写的导出路径' }
    case 'ENOENT':
      return { reason: '目标目录不存在', action: '请检查并重新输入导出路径' }
    default:
      return { reason: '无法写入目标文件', action: '请换一个导出路径（如 /export out/session.md）' }
  }
}

/**
 * Turns a filesystem failure into the reason + recovery action the user can
 * actually take. `mkdir` and `write` failures are separated because an EEXIST
 * from mkdir means the parent path is a file, while an EEXIST from the `wx`
 * write means the target already exists.
 */
function exportFailure(
  command: string,
  target: string,
  home: string,
  error: unknown,
  stage: 'mkdir' | 'write',
): ChatCommandResult {
  const code = fileErrorCode(error)
  const display = redactPersonalPath(target, home)
  const parent = redactPersonalPath(dirname(target), home)
  const copy =
    stage === 'mkdir'
      ? mkdirFailureCopy(code, parent)
      : writeFailureCopy(code, target, display, parent)
  return {
    command,
    kind: 'error',
    text: `导出失败：${copy.reason} [${CLI_ERROR_CODES.AST_EXPORT_FAILED}]；${copy.action}`,
  }
}

function exportResult(command: string, args: readonly string[], context: ChatCommandContext): ChatCommandResult {
  const workspace = workspaceOf(context)
  const home = homeOf(context)
  const relative = args.join(' ')
  const target = relative.length > 0 ? resolve(workspace, relative) : join(workspace, '.ast', 'exports', `${context.session.id}.md`)
  try {
    mkdirSync(dirname(target), { recursive: true })
  } catch (error) {
    return exportFailure(command, target, home, error, 'mkdir')
  }
  try {
    // `wx` refuses to clobber an existing file instead of silently replacing it.
    writeFileSync(target, formatSessionMarkdown(context.session), { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    return exportFailure(command, target, home, error, 'write')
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

function roleUsageError(command: string, usage: string): ChatCommandResult {
  const hint = command === '/agent' ? '（不带参数查看索引）' : ''
  return {
    command,
    kind: 'error',
    text: `用法：${usage}${hint} [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`,
  }
}

function unknownRoleResult(command: string, raw: string): ChatCommandResult {
  const usage = command === '/ask' ? '/ask <id|序号> <消息>' : `${command} <id|序号>（不带参数查看索引）`
  return {
    command,
    kind: 'error',
    text: `未知角色：${raw} [${AST_ERROR_CODES.AST_UNKNOWN_ROLE}]；用法：${usage}`,
  }
}

function agentSwitchResult(command: string, raw: string, context: ChatCommandContext): ChatCommandResult {
  const resolution = resolveRoleTarget(context.manifest, raw)
  if (!resolution.ok) return unknownRoleResult(command, raw)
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
    text: `已切换到 ${target.id}`,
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
      return { command: '/help', kind: 'info', text: formatHelp(terminalColumns(context, HELP_DEFAULT_WIDTH)) }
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
        return {
          command: '/agent',
          kind: 'info',
          text: formatRoleIndex(
            context.manifest,
            currentAgentOf(context),
            terminalColumns(context, ROLE_INDEX_MAX_WIDTH),
          ),
        }
      }
      if (parsed.args.length > 1) return roleUsageError('/agent', '/agent [id|序号]')
      return agentSwitchResult('/agent', parsed.args[0] ?? '', context)
    }
    case 'ceo': {
      if (parsed.args.length > 0) return roleUsageError('/ceo', '/ceo')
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
      if (!resolution.ok) return unknownRoleResult('/ask', ask.role)
      return {
        command: '/ask',
        kind: 'info',
        text: '',
        effect: { kind: 'start-turn', agent: resolution.entry.id, message: ask.message },
      }
    }
    case 'team': {
      const run = teamRun(context.session)
      if (run === undefined) {
        return {
          command: '/team',
          kind: 'info',
          text: context.session.runs.length === 0 ? '尚未发生委派；先发送一条任务。' : '尚未发生委派。',
        }
      }
      const heading = run.status === 'running' ? '进行中委派' : '最近一轮委派'
      return {
        command: '/team',
        kind: 'info',
        text: [`${heading}（${shortRunId(run.runId)}）：`, '', ...formatTeamLines(run)].join('\n'),
      }
    }
    case 'skills': {
      const run = lastRun(context.session)
      const tasks = run?.tasks ?? []
      if (tasks.length === 0) {
        return { command: '/skills', kind: 'info', text: formatSkillsUsageLines(tasks).join('\n') }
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
    case 'copy': {
      let index = 1
      if (parsed.args.length > 1) {
        return { command: '/copy', kind: 'error', text: `用法：/copy [N] [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]` }
      }
      if (parsed.args.length === 1) {
        const raw = parsed.args[0] ?? ''
        if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) {
          return { command: '/copy', kind: 'error', text: `用法：/copy [N] [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]` }
        }
        index = Number(raw)
      }
      const copied = copyAssistantReply(
        context.session,
        index,
        context.clipboard ?? copyToClipboard,
      )
      return {
        command: '/copy',
        kind: copied.ok ? 'info' : 'error',
        text: copied.message,
      }
    }
    case 'shortcuts':
      return {
        command: '/shortcuts',
        kind: 'info',
        text: shortcutsText(terminalColumns(context, HELP_DEFAULT_WIDTH)),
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
