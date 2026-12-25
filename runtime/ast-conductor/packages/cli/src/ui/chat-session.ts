import type { Conductor } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { countVisibleMessages } from '../sessions/handover.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import type { ChatSession } from '../sessions/store.js'

/**
 * Clear the viewport, erase scrollback and home the cursor. Ink keeps its own
 * full-frame state, so callers must also remount <EventList> to repaint history
 * at the current width; this sequence alone only wipes the terminal.
 */
export const CLEAR_SCREEN_ANSI = '\x1b[2J\x1b[3J\x1b[H'

export interface TerminalClearStream {
  readonly isTTY?: boolean | undefined
  write(chunk: string): unknown
}

/** Returns false (no write) in non-TTY/test streams so raw escape codes never leak. */
export function clearTerminalScreen(stream: TerminalClearStream | undefined): boolean {
  if (stream === undefined || stream.isTTY !== true || typeof stream.write !== 'function') return false
  stream.write(CLEAR_SCREEN_ANSI)
  return true
}

/**
 * Short session label for banners: the first 8 hex chars of a `chat-<uuid>`
 * id. Human-chosen fixture ids (`chat-initial`) stay as-is.
 */
export function shortSessionId(id: string): string {
  const prefixed = /^chat-([0-9a-f]{8})(?:-|$)/i.exec(id)
  if (prefixed !== null) return prefixed[1] as string
  const bare = /^([0-9a-f]{8})-[0-9a-f-]{8,}$/i.exec(id)
  if (bare !== null) return bare[1] as string
  return id
}

/** Wide terminals only: a full UUID in the first line reads as debug output. */
export const RESUME_HINT_MIN_COLUMNS = 120

/**
 * One-line startup banner: `会话 <short id> · <mode>`. The prompt row already
 * carries the `/help` hint, so the banner does not repeat it. `--resume <id>`
 * is only included on wide terminals when the whole flag+value token fits, so
 * it is never split across rows. The banner shows a short session label while
 * `--resume` keeps the full id.
 */
export function formatStartupBanner(session: Pick<ChatSession, 'id'>, mode: 'mock' | 'live', columns: number): string {
  const id = session.id
  const short = shortSessionId(id)
  const full = `会话 ${short} · ${mode} · --resume ${id}`
  const base = `会话 ${short} · ${mode}`
  const candidates = columns >= RESUME_HINT_MIN_COLUMNS ? [full, base, `会话 ${short}`] : [base, `会话 ${short}`]
  for (const candidate of candidates) {
    if (displayWidth(candidate) <= columns) return candidate
  }
  const prefix = '会话 '
  const budget = Math.max(1, columns - displayWidth(prefix) - 1)
  let idText = ''
  let width = 0
  for (const segment of segmentGraphemes(short)) {
    if (width + segment.width > budget) break
    idText += segment.text
    width += segment.width
  }
  return `${prefix}${idText}…`
}

/** Normalize a loaded session for chatTurn: role defaults to coordinator, agentSessions to {}. */
export function resolveSessionAgent(session: ChatSession, manifest: RuntimeManifest, override?: string): string {
  const coordinator = manifest.hierarchy.coordinator
  const candidates = [override, session.activeAgent]
  for (const candidate of candidates) {
    if (candidate !== undefined && manifest.roles.some((role) => role.id === candidate)) return candidate
  }
  return coordinator
}

export function normalizeSession(session: ChatSession, activeAgent: string): ChatSession {
  const agentSessions = session.agentSessions ?? {}
  let agentSeen = session.agentSeen
  if (agentSeen === undefined) {
    // Pre-M2 sessions have no progress cursors. Roles that already own a
    // persisted dsh session have their own history, so do not re-inject the
    // transcript into them on first resumed turn; other roles start at 0.
    const visible = countVisibleMessages(session.messages)
    const backfilled: Record<string, number> = {}
    for (const role of Object.keys(agentSessions)) backfilled[role] = visible
    agentSeen = backfilled
  }
  return { ...session, activeAgent, agentSessions, agentSeen }
}

export function currentAgentSessions(conductor: Conductor, chatId: string): Record<string, string> | undefined {
  if (typeof conductor.getAgentSessions !== 'function') return undefined
  try {
    return conductor.getAgentSessions(chatId)
  } catch {
    return undefined
  }
}

export function closeChatSafe(conductor: Conductor, chatId: string): void {
  if (typeof conductor.closeChat !== 'function') return
  void conductor.closeChat(chatId).catch(() => {
    // Switching chats must not be blocked by cleanup of the previous chat's live processes.
  })
}

export function shutdownConductorSafe(conductor: Conductor): Promise<void> {
  if (typeof conductor.shutdown !== 'function') return Promise.resolve()
  return conductor.shutdown().catch(() => undefined)
}
