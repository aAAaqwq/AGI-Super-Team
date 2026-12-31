import type { ChatSession } from '@ast/conductor/sessions'
import { ServiceFault } from '../host/owner.js'

// Walk only explicitly linked successful turns, never the whole session or unrelated branches.
export function visibleHistory(session: ChatSession, anchor: string | undefined, scope: string) {
  const messages: { role: 'user' | 'assistant'; content: string }[] = []
  if (!anchor) return messages
  const index = new Map(session.runs.map((r, i) => [r.runId, { run: r, i }]))
  let remaining = 16_384
  let before = session.runs.length
  let id: string | undefined = anchor
  while (id && messages.length < 12) {
    const entry = index.get(id)
    if (!entry || entry.i >= before || entry.run.contextScope !== scope ||
        entry.run.status !== 'succeeded' || !entry.run.assistantText?.trim()) {
      throw new ServiceFault('AST_CONTEXT_UNAVAILABLE', 409)
    }
    const { run } = entry
    const answer = entry.run.assistantText
    remaining -= Buffer.byteLength(run.goal) + Buffer.byteLength(answer)
    if (remaining < 0) {
      if (!messages.length) throw new ServiceFault('AST_CONTEXT_UNAVAILABLE', 409)
      break
    }
    messages.unshift({ role: 'user', content: run.goal }, { role: 'assistant', content: answer })
    before = entry.i
    id = run.contextRunId
  }
  return messages
}
