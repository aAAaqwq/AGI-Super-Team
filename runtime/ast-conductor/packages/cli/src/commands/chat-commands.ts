import type { Conductor } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { CLI_ERROR_CODES } from '../codes.js'
import { formatErrorLine } from '../errors.js'
import {
  formatMemoryReviewLines,
  formatReceiptLines,
  formatRoutingLines,
  formatSkillsUsageLines,
  formatTeamLines,
} from '../render/chat.js'
import type { ChatSession } from '../sessions/store.js'

/**
 * Slash commands are executed locally against the current session snapshot.
 * They never interrupt an in-flight conductor run: read-only commands only read
 * session/run-store state, and `/quit` lets the caller cancel before exiting.
 */

export const SLASH_COMMANDS = ['/route', '/team', '/skills', '/memory', '/receipt', '/help', '/quit'] as const
export type SlashCommandName = (typeof SLASH_COMMANDS)[number]

export type ChatCommandKind = 'info' | 'error'

export interface ChatCommandResult {
  readonly command: string
  readonly kind: ChatCommandKind
  readonly text: string
  readonly quit?: boolean
}

export interface ChatCommandContext {
  readonly session: ChatSession
  readonly conductor: Pick<Conductor, 'getReceipt' | 'memoryReview'>
  readonly manifest: RuntimeManifest
}

export const SLASH_HELP_TEXT = `可用命令：
  /route    查看最近一次路由假设（primary / supporting / team_size / confidence / assumption）
  /team     查看最近一次团队计划（角色 / 任务 / 技能）
  /skills   查看最近一次技能加载记录
  /memory   查看待审候选记忆
  /receipt  查看最近一次运行回执
  /help     显示本帮助
  /quit     退出（有运行中的任务时先取消）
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
    case 'team': {
      const run = lastRun(context.session)
      if (run === undefined) {
        return { command: '/team', kind: 'info', text: '尚无运行；先发送一条任务。' }
      }
      return {
        command: '/team',
        kind: 'info',
        text: [`团队计划（${run.runId}）：`, ...formatTeamLines(run)].join('\n'),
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
    default:
      return unknownCommand(parsed.name)
  }
}
