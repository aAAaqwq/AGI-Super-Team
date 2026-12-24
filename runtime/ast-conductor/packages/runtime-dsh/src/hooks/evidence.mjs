/**
 * Append-only in-memory audit/evidence collector for the dsh host plugin.
 *
 * Records decisions and tool outcomes without storing raw arguments, prompt
 * text, credentials, or result content: only identities, codes, and a sha256
 * digest plus byte length of tool output. Hosts may forward entries through an
 * `onEvent` callback or append them as JSONL with `file`.
 */

import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'

function digestContent(content) {
  if (content === undefined) return undefined
  let text
  try {
    text = typeof content === 'string' ? content : JSON.stringify(content)
  } catch {
    return { sha256: null, bytes: null }
  }
  if (typeof text !== 'string') return { sha256: null, bytes: null }
  return {
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(text, 'utf8'),
  }
}

function resultErrorCode(result) {
  if (typeof result?.error?.info?.code === 'string') return result.error.info.code
  if (typeof result?.error?.code === 'string') return result.error.code
  return undefined
}

export function createEvidenceCollector(options = {}) {
  const events = []
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : undefined
  const file = typeof options.file === 'string' && options.file.length > 0 ? options.file : undefined
  let sequence = 0

  function record(type, fields = {}) {
    const entry = {
      sequence: ++sequence,
      time: new Date(now()).toISOString(),
      type,
      ...fields,
    }
    events.push(entry)
    if (onEvent !== undefined) onEvent(entry)
    if (file !== undefined) appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    return entry
  }

  return {
    recordToolDecision({ agentId, role, toolName, callId, decision, code, reason, target }) {
      return record('tool-decision', {
        agentId: agentId ?? null,
        role: role ?? null,
        toolName: toolName ?? null,
        callId: callId ?? null,
        decision,
        ...(code === undefined ? {} : { code }),
        ...(reason === undefined ? {} : { reason }),
        ...(target === undefined ? {} : { target }),
      })
    },
    recordToolResult({ agentId, role, toolName, callId, result }) {
      const content = result?.content
      return record('tool-result', {
        agentId: agentId ?? null,
        role: role ?? null,
        toolName: toolName ?? null,
        callId: callId ?? null,
        isError: result?.isError === true,
        ...(resultErrorCode(result) === undefined ? {} : { errorCode: resultErrorCode(result) }),
        ...(digestContent(content) === undefined ? {} : { contentDigest: digestContent(content) }),
      })
    },
    recordTurnStopping({ agentId, role, turn }) {
      return record('turn-stopping', {
        agentId: agentId ?? null,
        role: role ?? null,
        turn: turn ?? null,
      })
    },
    recordHookError({ hook, agentId, role, code, message }) {
      return record('hook-error', {
        hook,
        agentId: agentId ?? null,
        role: role ?? null,
        ...(code === undefined ? {} : { code }),
        ...(message === undefined ? {} : { message }),
      })
    },
    recordPromptRegistered({ agentId, role, sectionName, contextName, skillCount }) {
      return record('prompt-registered', {
        agentId: agentId ?? null,
        role,
        sectionName,
        contextName,
        skillCount,
      })
    },
    snapshot() {
      return events.map((entry) => ({ ...entry }))
    },
    get size() {
      return events.length
    },
  }
}
