import type { ChatSession } from '../sessions/store.js'
import { copyToClipboard, type ClipboardFn } from '../ui/clipboard.js'

/**
 * Shared by `/copy [N]` and Ctrl+Y: picks the Nth-latest non-empty assistant
 * reply from the session's canonical messages and copies its raw Markdown.
 */

export interface CopyReplySuccess {
  readonly ok: true
  readonly index: number
  readonly chars: number
  readonly message: string
}

export interface CopyReplyFailure {
  readonly ok: false
  readonly code:
    | 'AST_COPY_EMPTY'
    | 'AST_COPY_OUT_OF_RANGE'
    | 'AST_CLIPBOARD_UNAVAILABLE'
    | 'AST_CLIPBOARD_FAILED'
  readonly message: string
}

export type CopyReplyResult = CopyReplySuccess | CopyReplyFailure

/** Non-empty assistant replies, newest first. */
export function assistantRepliesNewestFirst(session: ChatSession): string[] {
  return session.messages
    .filter((message) => message.role === 'assistant' && message.text.trim().length > 0)
    .map((message) => message.text)
    .reverse()
}

export function copyAssistantReply(
  session: ChatSession,
  index: number,
  clipboard: ClipboardFn = copyToClipboard,
): CopyReplyResult {
  const replies = assistantRepliesNewestFirst(session)
  if (replies.length === 0) {
    return { ok: false, code: 'AST_COPY_EMPTY', message: '还没有可复制的回答；先完成一轮问答。' }
  }
  if (!Number.isInteger(index) || index < 1 || index > replies.length) {
    return {
      ok: false,
      code: 'AST_COPY_OUT_OF_RANGE',
      message: `没有第 ${index} 条回答（当前共 ${replies.length} 条）。`,
    }
  }
  const text = replies[index - 1] as string
  const copied = clipboard(text)
  if (!copied.ok) {
    return { ok: false, code: copied.code, message: copied.message }
  }
  return {
    ok: true,
    index,
    chars: text.length,
    message: `已复制到剪贴板（第 ${index} 条，${text.length} 字）`,
  }
}
