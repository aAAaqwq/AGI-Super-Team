import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { RunReceiptViewSchema } from '@ast/contracts/service'
import { ClientAccess } from '../../packages/runtime-service/src/access/clients.js'
import { createHttp } from '../../packages/runtime-service/src/http/server.js'
import { openLocal } from '../../packages/runtime-service/src/local.js'
import { projectReceipt } from '../../packages/runtime-service/src/turns/receipt.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(import.meta.dirname,
  '../../packages/contracts/generated/runtime-manifest.json'), 'utf8')))

it('binds each receipt to an admitted run without returning raw evidence or message content', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-receipts-'))
  const access = new ClientAccess(root)
  const key = randomUUID()
  const release = Promise.withResolvers<void>()
  const transport = vi.fn(async () => {
    await release.promise
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({
      choices: [{ message: { content: 'PRIVATE_ANSWER' } }],
    }) }
  })
  const desk = openLocal({ root, manifest, provider: { apiKey: key, baseURL: 'https://relay.invalid', model: 'model-a' }, fetch: transport })
  const app = await createHttp({ access, desk })
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const { id, token } = access.issue()
    const get = (run: string, authorized = true) => fetch(`${origin}/api/v1/runs/${run}/receipt`, {
      headers: authorized ? { authorization: `Bearer ${token}` } : {},
    })
    const turn = desk.submit({ workspaceId: 'default', message: 'PRIVATE_INPUT', intent: 'assignment' },
      { requestId: randomUUID(), idempotencyKey: randomUUID() })
    expect((await get(turn.runId, false)).status).toBe(401)
    expect((await get(randomUUID())).status).toBe(404)
    expect((await get(turn.runId)).status).toBe(409)
    release.resolve()
    await desk.wait(turn.runId)
    const response = await get(turn.runId)
    expect(response.status).toBe(200)
    const body = RunReceiptViewSchema.parse(await response.json())
    expect(body).toMatchObject({ ...turn, agent: manifest.hierarchy.coordinator, modelLabel: 'model-a', status: 'succeeded', receiptStatus: 'pending', hasBody: true })
    expect(JSON.stringify(body)).not.toContain(key)
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE|\.invalid|\.json|approvals|policy_hash|rationale|evidence/)
    expect(RunReceiptViewSchema.safeParse({ ...body, path: 'private' }).success).toBe(false)
    const receipt = JSON.parse(readFileSync(join(root, 'runs', turn.runId, 'receipt.json'), 'utf8'))
    const run = desk.snapshot(turn.runId)
    const raw = { ...receipt, artifacts: [{ name: 'PRIVATE_NAME', path: 'private/file', description: 'PRIVATE' }],
      evidence: [{ kind: 'url', ref: 'PRIVATE', description: 'PRIVATE' }] }
    const safe = projectReceipt(run, receipt.receipt_id, raw)
    expect(safe.artifactCount).toBe(1)
    expect(JSON.stringify(safe)).not.toMatch(/PRIVATE|private/)
    expect(() => projectReceipt(run, receipt.receipt_id, { ...raw, run_id: randomUUID() })).toThrow()
    expect(() => projectReceipt(run, 'other', raw)).toThrow()
    expect(() => projectReceipt(run, receipt.receipt_id, { ...raw, status: 'verified' })).toThrow()
    expect(() => projectReceipt(run, receipt.receipt_id, null)).toThrow()
    expect(transport).toHaveBeenCalledTimes(1)
    access.revoke(id)
    expect((await get(turn.runId)).status).toBe(401)
  } finally { release.resolve(); await app.close(); await desk.close(); rmSync(root, { recursive: true, force: true }) }
})
