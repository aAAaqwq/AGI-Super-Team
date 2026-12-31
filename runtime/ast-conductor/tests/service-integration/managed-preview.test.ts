import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { startManagedPreview } from '../../scripts/managed-preview.js'

it('serves a paired managed workspace with a local-only model and cleans up on stop', async () => {
  const web = mkdtempSync(join(tmpdir(), 'ast-preview-web-'))
  mkdirSync(join(web, 'assets'))
  writeFileSync(join(web, 'index.html'), '<html><head></head><body><script type="module"></script></body></html>')
  const preview = await startManagedPreview(web)
  try {
    const { origin, access, desk } = preview
    expect(new URL(origin).hostname).toBe('127.0.0.1')
    const code = access.beginPairing()
    const page = await (await fetch(origin)).text()
    expect(page).toContain('ast-managed-simulation')
    expect(page).not.toContain(code)
    expect((await fetch(origin + '/api/v1/runs')).status).toBe(401)
    const headers = { origin, 'content-type': 'application/json', 'x-ast-client': '1' }
    const pair = () => fetch(origin + '/api/v1/pair', { method: 'POST', headers, body: JSON.stringify({ code }) })
    const reply = await pair()
    expect(reply.status).toBe(200)
    const { token } = await reply.json() as { token: string }
    expect((await pair()).status).toBe(403)
    const accepted = await fetch(origin + '/api/v1/turns', { method: 'POST', headers: { ...headers,
      authorization: `Bearer ${token}`, 'x-request-id': 'one', 'idempotency-key': 'plan' },
      body: JSON.stringify({ message: '小组周报', workspaceId: 'default', intent: 'assignment' }) })
    expect(accepted.status).toBe(202)
    await desk.wait()
    expect(desk.list()).toMatchObject([{ status: 'succeeded', text: expect.stringContaining('小组周报') }])
  } finally {
    await preview.stop()
    rmSync(web, { recursive: true, force: true })
  }
  expect(existsSync(preview.home)).toBe(false)
})
