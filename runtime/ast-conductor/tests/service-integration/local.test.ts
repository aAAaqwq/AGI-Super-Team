import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import type { FetchLike } from '../../packages/conductor/src/index.js'
import { openLocal } from '../../packages/runtime-service/src/local.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'), 'utf8',
)))
const apiKey = 'private-fixture-not-a-credential'
const provider = { baseURL: 'https://example.invalid/v1', model: 'test', apiKey }
const meta = { requestId: 'r', idempotencyKey: 'k' }
const body = { workspaceId: 'default', message: '请起草一份提案' }
function response(status: number, text: string) {
  return { status, ok: status === 200, headers: { get: () => null }, text: async () => text }
}

it('executes an actual Conductor turn with only an injected text transport and no delegated tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-local-'))
  const fake = vi.fn<FetchLike>(async () => response(200, JSON.stringify({
    choices: [{ message: { content: `draft ${apiKey}` } }], usage: { prompt_tokens: 10, completion_tokens: 3 },
  })))
  const desk = openLocal({ root, manifest, provider, fetch: fake })
  try {
    const ticket = desk.submit(body, meta)
    await desk.wait(ticket.runId)
    const snapshot = desk.snapshot(ticket.runId)
    expect(snapshot.status).toBe('succeeded')
    expect(snapshot.text).toContain('draft')
    expect(JSON.stringify(snapshot)).not.toContain(apiKey)
    expect(fake).toHaveBeenCalledTimes(1)
    const [url, init] = fake.mock.calls[0]!
    expect(url).toBe('https://example.invalid/v1/chat/completions')
    expect(JSON.parse(init.body)).toMatchObject({ model: 'test', max_tokens: 2048 })
    expect(JSON.parse(init.body)).not.toHaveProperty('tools')
    expect(readFileSync(join(root, 'runs', ticket.runId, 'events.jsonl'), 'utf8')).not.toContain(apiKey)
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('never retries an invalid credential or stores the upstream response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-auth-'))
  const fake = vi.fn<FetchLike>(async () => response(401, JSON.stringify({ error: { message: `invalid ${apiKey}` } })))
  const desk = openLocal({ root, manifest, provider, fetch: fake })
  try {
    const { runId } = desk.submit(body, meta)
    await desk.wait(runId)
    expect(desk.snapshot(runId)).toMatchObject({ status: 'failed', error: 'AST_MODEL_CREDENTIAL' })
    expect(fake).toHaveBeenCalledTimes(1)
    for (const file of ['events.jsonl', 'receipt.json']) {
      expect(readFileSync(join(root, 'runs', runId, file), 'utf8')).not.toContain(apiKey)
    }
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})
