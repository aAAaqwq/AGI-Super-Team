import { RunReceiptViewSchema, type PublicRunEvent, type TurnIntent } from '@ast/contracts/service'
import { PairResultSchema, PublicRunEventSchema, RunsSchema, RunTicketSchema } from '@ast/contracts/service'
import { EventSourceParserStream } from 'eventsource-parser/stream'

const API = '/api/v1'

export class ApiError extends Error {
  constructor(readonly status: number, readonly id: string, readonly code?: string) { super(String(status)) }
}

export async function pair(code: string) {
  const response = await fetch(`${API}/pair`, { method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-AST-Client': '1' }, body: JSON.stringify({ code }) })
  if (!response.ok) throw new ApiError(response.status, 'P01')
  return PairResultSchema.parse(await response.json()).token
}

export function createClient(token: string, expired: () => void) {
  async function send(path: string, opts: RequestInit = {}) {
    const response = await fetch(`${API}${path}`, { ...opts, credentials: 'omit', redirect: 'error',
      headers: { 'X-AST-Client': '1', Authorization: `Bearer ${token}`, ...opts.headers } })
    if (response.status === 401) expired()
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      const id = typeof error?.requestId === 'string' ? error.requestId : `W${response.status}`
      throw new ApiError(response.status, id, typeof error?.error === 'string' ? error.error : undefined)
    }
    return response
  }
  return {
    async list() { return RunsSchema.parse(await (await send('/runs')).json()) },
    async submit(message: string, key: string, choice: { selection: string | null; revision: string;
      intent: TurnIntent; contextRunId?: string | undefined }, chatId?: string) {
      const reply = await send('/turns', { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json',
        'X-Request-ID': crypto.randomUUID(), 'Idempotency-Key': key },
        body: JSON.stringify({ message, workspaceId: 'default', chatId, model: choice.selection, revision: choice.revision,
          intent: choice.intent, contextRunId: choice.contextRunId }) })
      return RunTicketSchema.parse(await reply.json())
    },
    async receipt(chatId: string, runId: string, signal: AbortSignal) {
      const response = await send(`/runs/${encodeURIComponent(runId)}/receipt`, { signal })
      const receipt = RunReceiptViewSchema.parse(await response.json())
      if (receipt.runId !== runId || receipt.chatId !== chatId) throw new ApiError(409, 'R01')
      return receipt
    },
    async cancel(runId: string) {
      await send(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: '{}' })
    },
    async observe(runId: string, signal: AbortSignal, receive?: (event: PublicRunEvent) => void, cursor = 0) {
      const response = await send(`/runs/${encodeURIComponent(runId)}/events`, {
        headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(cursor) }, signal,
      })
      if (!response.body) throw new ApiError(500, 'S01')
      const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader()
      try {
        while (!signal.aborted) {
          const chunk = await reader.read()
          if (chunk.done) throw new ApiError(500, 'S01')
          const event = PublicRunEventSchema.parse(JSON.parse(chunk.value.data))
          if (event.runId !== runId) throw new ApiError(500, 'S02')
          receive?.(event)
          if (event.type === 'receipt') return
        }
      } finally {
        if (signal.aborted) reader.releaseLock()
        else await reader.cancel()
      }
    },
  }
}
export type Client = ReturnType<typeof createClient>
