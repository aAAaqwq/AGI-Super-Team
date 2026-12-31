import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createHttp } from '../../packages/runtime-service/src/http/server.js'
import { ClientAccess } from '../../packages/runtime-service/src/access/clients.js'

const roots: string[] = []
const servers: Awaited<ReturnType<typeof createHttp>>[] = []
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ast-access-'))
  roots.push(root)
  const access = new ClientAccess(root)
  const ticket = { chatId: 'chat-1', runId: 'run-1' }
  const submit = vi.fn(() => ticket)
  const desk = { submit, catalog: () => ({ revision: '1', choices: [], defaultRef: null }), list: () => [], cancel: vi.fn(),
    snapshot: () => { throw new Error('PRIVATE ERROR /tmp/home') },
    receipt: async () => { throw new Error('PRIVATE RECEIPT') },
    async *stream() { yield { type: 'text' as const, runId: 'run-1', at: new Date().toISOString(),
      seq: 1, role: 'ceo', taskId: 't1', text: 'readable', status: 'running' as const } },
  }
  const webRoot = join(root, 'web')
  mkdirSync(join(webRoot, 'assets'), { recursive: true })
  writeFileSync(join(webRoot, 'index.html'), '<script type="module" src="/assets/app.js"></script>')
  writeFileSync(join(webRoot, 'assets/app.js'), 'void 0')
  const app = await createHttp({ access, desk, webRoot })
  servers.push(app)
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const { token, id } = access.issue()
  const headers = { host: new URL(origin).host, origin, authorization: `Bearer ${token}`,
    'x-ast-client': '1', 'x-request-id': 'r1', 'idempotency-key': 'a1', 'content-type': 'application/json' }
  const request = { url: '/api/v1/turns', method: 'POST' as const, headers,
    payload: { workspaceId: 'default', message: 'NO_LOG_DRAFT' } }
  return { root, app, access, origin, headers, request, token, id, submit }
}

afterEach(async () => {
  for (const app of servers.splice(0)) await app.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('serves one protected UI with fresh script nonces and no public data directories', async () => {
  const { origin } = await setup()
  const first = await fetch(origin)
  const firstPage = await first.text()
  const nonce = /nonce="([^" ]+)"/.exec(firstPage)?.[1]
  expect(nonce).toBeTruthy()
  expect(first.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`)
  expect(firstPage).not.toEqual(await (await fetch(origin)).text())
  expect((await fetch(`${origin}/assets/app.js`)).status).toBe(200)
  expect((await fetch(`${origin}/audit.jsonl`)).status).toBe(404)
  expect((await fetch(`${origin}/api/v1/runs`)).status).toBe(401)
})

it('requires exact host, origin, client headers, body type and client token before invoking the desk', async () => {
  const { app, headers, request, submit, access, id, token, root } = await setup()
  for (const change of [{ host: 'invalid.test' }, { origin: 'null' }, { origin: '' }, { origin: 'http://localhost:81' },
    { authorization: '' }, { 'x-ast-client': '' }, { 'content-type': 'text/plain' }, { 'idempotency-key': '' }]) {
    const denied = await app.inject({ ...request, headers: { ...headers, ...change } })
    expect(denied.statusCode).toBeGreaterThanOrEqual(400)
  }
  const spoof = await app.inject({ ...request, payload: { ...request.payload, clientId: 'root' } })
  expect(spoof.statusCode).toBe(400)
  expect(submit).not.toHaveBeenCalled()
  const ok = await app.inject(request)
  expect(ok.statusCode).toBe(202)
  expect(ok.json()).toEqual({ chatId: 'chat-1', runId: 'run-1' })
  expect(ok.headers['cache-control']).toContain('no-store')
  expect(ok.headers['content-security-policy']).toContain("frame-ancestors 'none'")
  access.revoke(id)
  expect((await app.inject(request)).statusCode).toBe(401)
  const audit = readFileSync(join(root, 'audit.jsonl'), 'utf8')
  expect(audit).toContain('client.revoked')
  expect(audit).not.toContain(token)
  expect(audit).not.toContain('NO_LOG_DRAFT')
})

it('rejects an oversized JSON body as 413 before dispatch without echoing the draft', async () => {
  const { app, request, submit } = await setup()
  const response = await app.inject({ ...request, payload: { ...request.payload, message: 'NO_LOG_DRAFT'.repeat(3000) } })
  expect(response.statusCode).toBe(413)
  expect(response.json()).toMatchObject({ error: 'AST_MESSAGE_TOO_LONG' })
  expect(response.body).not.toContain('NO_LOG_DRAFT')
  expect(submit).not.toHaveBeenCalled()
})

it('enforces one-use pairing, bounded attempts, expiry and no administrative endpoints', async () => {
  const { access, app, request, headers } = await setup()
  const pair = (code: string) => app.inject({ ...request, url: '/api/v1/pair', headers: { ...headers, authorization: '' }, payload: { code } })
  const code = access.beginPairing()
  expect((await pair(code)).json().token).toBeTruthy()
  expect((await pair(code)).statusCode).toBe(403)
  const next = access.beginPairing()
  for (let i = 0; i < 5; i++) expect((await pair('bad')).statusCode).toBe(403)
  expect((await pair(next)).statusCode).toBe(403)
  const late = access.beginPairing()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 301_000)
  try { expect((await pair(late)).statusCode).toBe(403) } finally { clock.mockRestore() }
  for (const name of ['stop', 'mcp', 'cua-driver', 'credentials', 'audit/clear']) {
    expect((await app.inject({ ...request, url: `/api/v1/${name}` })).statusCode).toBe(404)
  }
})

it('sends SSE over an authenticated socket and never returns private failures', async () => {
  const { origin, headers } = await setup()
  const stream = await fetch(`${origin}/api/v1/runs/run-1/events`, { headers: { ...headers, accept: 'text/event-stream' } })
  expect(stream.headers.get('content-type')).toContain('text/event-stream')
  expect(await stream.text()).toContain('readable')
  const failure = await fetch(`${origin}/api/v1/runs/run-1`, { headers })
  expect(failure.status).toBe(500)
  expect(await failure.text()).not.toContain('PRIVATE')
})
