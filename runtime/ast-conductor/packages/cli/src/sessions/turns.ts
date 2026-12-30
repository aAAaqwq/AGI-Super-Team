import type { ChatSession } from './store.js'

export interface UserTurn {
  /** Index of the user message in the original session transcript. */
  readonly index: number
  readonly text: string
  readonly at: string
}

export function userTurnMessages(session: ChatSession): readonly UserTurn[] {
  const turns: UserTurn[] = []
  for (let index = 0; index < session.messages.length; index += 1) {
    const message = session.messages[index]
    if (message !== undefined && message.role === 'user') {
      turns.push({ index, text: message.text, at: message.at })
    }
  }
  return turns
}
