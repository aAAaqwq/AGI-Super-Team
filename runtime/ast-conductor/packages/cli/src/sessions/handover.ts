import type { ChatMessage, ChatSession } from './store.js'

/**
 * Role-switch handover: when a role receives its first turn (or `/ask`) after
 * other roles spoke, it gets every visible transcript entry it has not seen
 * yet — user messages and each role's final answer, verbatim, never summarized
 * or truncated. `ChatSession.agentSeen[role]` records the visible-entry cursor
 * after that role's last successful turn so nothing is injected twice.
 */

export interface VisibleConversationEntry {
  readonly role: 'user' | 'assistant'
  readonly speaker: string
  readonly text: string
}

export interface HandoverBlock {
  /** Empty when the role has nothing unseen; conductor prepends non-empty text. */
  readonly text: string
  readonly entries: readonly VisibleConversationEntry[]
  readonly fromIndex: number
}

export function visibleConversation(session: ChatSession): VisibleConversationEntry[] {
  const runsByRunId = new Map(session.runs.map((run) => [run.runId, run]))
  const entries: VisibleConversationEntry[] = []
  for (const message of session.messages) {
    if (message.role === 'user') {
      entries.push({ role: 'user', speaker: '用户', text: message.text })
      continue
    }
    if (message.role !== 'assistant') continue
    const run = message.runId !== undefined ? runsByRunId.get(message.runId) : undefined
    entries.push({
      role: 'assistant',
      speaker: message.agent ?? run?.agent ?? '助手',
      text: message.text,
    })
  }
  return entries
}

export function countVisibleMessages(messages: readonly ChatMessage[]): number {
  let count = 0
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'assistant') count += 1
  }
  return count
}

function seenCursor(session: ChatSession, role: string, total: number): number {
  const stored = session.agentSeen?.[role]
  if (typeof stored !== 'number' || !Number.isInteger(stored) || stored < 0) return 0
  return Math.min(stored, total)
}

export function buildHandoverBlock(session: ChatSession, targetAgent: string): HandoverBlock {
  const entries = visibleConversation(session)
  const fromIndex = seenCursor(session, targetAgent, entries.length)
  const unseen = entries.slice(fromIndex)
  if (unseen.length === 0) return { text: '', entries: [], fromIndex }
  const lines = [
    `[交接：以下是角色 ${targetAgent} 尚未看过的可见对话，原样提供，未做摘要或截断]`,
  ]
  for (const entry of unseen) {
    lines.push('')
    lines.push(`${entry.speaker}：`)
    lines.push(entry.text)
  }
  lines.push('')
  lines.push('[交接结束；下面是本轮用户消息]')
  return { text: lines.join('\n'), entries: unseen, fromIndex }
}

export function advanceAgentSeen(
  session: ChatSession,
  role: string,
  visibleCount: number,
): Readonly<Record<string, number>> {
  return { ...(session.agentSeen ?? {}), [role]: visibleCount }
}
