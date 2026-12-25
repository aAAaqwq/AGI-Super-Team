/**
 * Scriptable mock LLM adapter plugin for M0 spike checks.
 *
 * Loaded by dsh through a temporary profile patch (never a repo file). It logs
 * every model request (session id, tool names, system text, tool results) so
 * probes can assert dsh-core behavior without paid relay calls, and can emit
 * one scripted tool call on matching requests.
 *
 * `LlmAdapter` comes from the dsh installation; pass `dshLlmUrl` in config or
 * set AST_M0_DSH_LLM_URL to its file URL.
 */

import { appendFileSync } from 'node:fs'

export const name = 'ast-m0-mock-llm'

const llmUrl = process.env.AST_M0_DSH_LLM_URL
if (typeof llmUrl !== 'string' || llmUrl.length === 0) {
  throw new Error('ast-m0-mock-llm requires AST_M0_DSH_LLM_URL (file URL to dsh-llm lib/index.js)')
}

const { LlmAdapter } = await import(llmUrl)

export const inject = ['llm']

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text') return block.text
      if (block.type === 'reasoning') return '[reasoning]'
      if (block.type === 'tool-call') {
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments)
        return `[tool-call ${block.name} ${args}]`
      }
      return `[${block.type}]`
    })
    .join('\n')
}

function summarizeRequest(options, config) {
  const systemText = options.messages
    .filter((message) => message.role === 'system')
    .map((message) => textOf(message.content))
    .join('\n')
  const userTexts = options.messages
    .filter((message) => message.role === 'user')
    .map((message) => textOf(message.content))
  const toolTexts = options.messages
    .filter((message) => message.role === 'tool')
    .map((message) => textOf(message.content))
  return {
    event: 'request',
    time: new Date().toISOString(),
    sessionId: options.sessionId === undefined ? null : String(options.sessionId),
    provider: options.provider ?? null,
    model: options.model ?? null,
    purpose: options.purpose ?? null,
    toolNames: (options.tools ?? []).map((tool) => tool.name),
    hasToolResult: toolTexts.length > 0,
    systemText,
    userTexts,
    toolTexts,
    mode: config.mode ?? 'echo',
  }
}

export function apply(ctx, config = {}) {
  const logFile = config.logFile
  if (typeof logFile !== 'string' || logFile.length === 0) {
    throw new Error('ast-m0-mock-llm config.logFile is required')
  }
  const log = (entry) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`)

  class MockAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        ...(typeof config.contextWindow === 'number'
          ? { context: { contextWindow: config.contextWindow } }
          : {}),
        ...(typeof config.defaultMaxTokens === 'number' ? { defaultMaxTokens: config.defaultMaxTokens } : {}),
      }
    }

    async *stream(options) {
      const summary = summarizeRequest(options, config)
      log(summary)
      if (typeof config.responseDelayMs === 'number' && config.responseDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, config.responseDelayMs))
      }
      const lastUser = summary.userTexts.at(-1) ?? ''
      const isCompactionRequest =
        summary.purpose === 'compaction' || lastUser.includes('CONTEXT CHECKPOINT COMPACTION')
      const fixedUsage = config.usage ?? { inputTokens: 20, outputTokens: 6 }
      const emitText = (text, finishKind = 'stop') => {
        const chunks = []
        chunks.push({ type: 'block-start', index: 0, blockType: 'text' })
        chunks.push({ type: 'text-delta', index: 0, text })
        chunks.push({ type: 'block-end', index: 0, block: { type: 'text', text } })
        chunks.push({ type: 'usage', usage: fixedUsage })
        chunks.push({ type: 'finish', reason: { kind: finishKind } })
        return chunks
      }

      if (isCompactionRequest) {
        const text = config.compactionSummary ?? 'MOCK_COMPACTION_SUMMARY'
        for (const chunk of emitText(text)) yield chunk
        return
      }

      const toolCall = config.toolCall
      const triggerOk =
        toolCall !== undefined &&
        (typeof toolCall.whenSystemIncludes !== 'string' ||
          summary.systemText.includes(toolCall.whenSystemIncludes))
      if (triggerOk && !summary.hasToolResult) {
        const calls = Array.isArray(toolCall.calls) ? toolCall.calls : [toolCall]
        let index = 0
        for (const call of calls) {
          const args = JSON.stringify(call.arguments ?? {})
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: call.id ?? `call_${index}`, name: call.name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id ?? `call_${index}`, name: call.name, arguments: args } }
          index += 1
        }
        yield { type: 'usage', usage: fixedUsage }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const text = summary.hasToolResult
        ? config.afterToolResultText ?? 'mock-after-tool'
        : config.defaultText ?? 'mock-ok'
      for (const chunk of emitText(text)) yield chunk
    }
  }

  const handle = ctx.llm.registerAdapter([config.providerName ?? 'ast-mock'], new MockAdapter())
  ctx.effect(() => () => {
    try {
      handle?.dispose?.()
    } catch {
      // Best effort; process teardown follows.
    }
  }, 'ast-m0 mock adapter')
}
