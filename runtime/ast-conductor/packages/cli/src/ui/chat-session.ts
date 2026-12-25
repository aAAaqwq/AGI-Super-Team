import type { Conductor } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { countVisibleMessages } from '../sessions/handover.js'
import type { ChatSession } from '../sessions/store.js'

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
