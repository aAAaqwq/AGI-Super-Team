import { z } from 'zod'
import type { FetchLike } from '@ast/conductor'

const result = z.object({
  content: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('thinking') }),
    z.object({ type: z.literal('redacted_thinking') }),
  ])),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }).optional(),
})

// The conductor still owns timeouts, cancellation, error mapping and credential redaction.
export function messagesTransport(send: FetchLike): FetchLike {
  return async (url, init) => {
    const suffix = '/v1/chat/completions'
    if (!url.endsWith(suffix)) throw new Error('Unexpected chat endpoint')
    const { model, max_tokens, messages: [system, ...messages] } = JSON.parse(init.body)
    if (system?.role !== 'system') throw new Error('Expected a system prompt')
    const response = await send(`${url.slice(0, -suffix.length)}/v1/messages`, {
      ...init, headers: { ...init.headers, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens, system: system.content, messages }),
    })
    if (!response.ok) return response
    const data = result.parse(JSON.parse(await response.text()))
    const content = data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const usage = data.usage && { prompt_tokens: data.usage.input_tokens, completion_tokens: data.usage.output_tokens }
    return { ok: true, status: response.status, headers: response.headers,
      text: async () => JSON.stringify({ choices: [{ message: { content } }], usage }) }
  }
}
