import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createDesktopSession } from '../../packages/runtime-service/src/host/desktop-session.js'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ast-lifecycle-'))
  const resources = join(root, 'bundle')
  mkdirSync(join(resources, 'web/assets'), { recursive: true })
  writeFileSync(join(resources, 'web/index.html'), '<title>AST</title>')
  cpSync(join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'),
    join(resources, 'runtime-manifest.json'))
  return { root, resources, host: createDesktopSession(root, resources) }
}

const provider = { apiKey: 'fake-no-remote-requests', baseURL: 'https://example.invalid/v1', model: 'offline-model' }
it('rotates the desktop grant on reload, revokes Web access and stops listening', async () => {
  const { root, host } = fixture()
  try {
    expect(() => host.connect()).toThrow()
    const origin = await host.start(provider)
    await expect(host.start(provider)).rejects.toThrow()
    const runs = (token: string) => fetch(`${origin}/api/v1/runs`, { headers: { authorization: `Bearer ${token}` } })
    const issued = [host.connect()]
    for (let i = 0; i < 12; i++) {
      const fresh = host.connect()
      expect((await runs(fresh)).status).toBe(200)
      for (const previous of issued) expect((await runs(previous)).status).toBe(401)
      issued.push(fresh)
    }
    const initial = issued[0]!
    const code = host.pair()
    const response = await fetch(`${origin}/api/v1/pair`, { method: 'POST', body: JSON.stringify({ code }),
      headers: { origin, 'x-ast-client': '1', 'content-type': 'application/json' } })
    const { token } = await response.json() as { token: string }
    expect((await runs(token)).status).toBe(200)
    host.revoke()
    expect((await runs(token)).status).toBe(401)
    await host.stop(true)
    await expect(runs(initial)).rejects.toThrow()
    const audit = readFileSync(join(root, 'audit.jsonl'), 'utf8')
    expect(audit).toContain('service.stopped')
    expect(audit).not.toContain(provider.apiKey)
    expect(audit).not.toContain(token)
  } finally { await host.stop(false); rmSync(root, { recursive: true, force: true }) }
})

it('reports unreadable history without leaking the damaged file or blocking shutdown', async () => {
  const { root, host } = fixture()
  try {
    const origin = await host.start(provider)
    const headers = { authorization: `Bearer ${host.connect()}` }
    mkdirSync(join(root, 'chats'), { recursive: true })
    const file = join(root, 'chats', 'chat-private-name.json')
    writeFileSync(file, '{private-draft')
    const response = await fetch(`${origin}/api/v1/runs`, { headers })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({ runs: [], historyIncomplete: true, auditDegraded: false })
    expect(JSON.stringify(result)).not.toContain('private')
    await host.stop(true)
    expect(readFileSync(join(root, 'audit.jsonl'), 'utf8')).toContain('service.stopped')
  } finally { await host.stop(false); rmSync(root, { recursive: true, force: true }) }
})

it('rejects unsafe endpoint settings and releases ownership on a broken web bundle', async () => {
  const { host, root, resources } = fixture()
  try {
    for (const baseURL of ['http://example.invalid', 'https://example.invalid/?secret=foo', 'https://user@example.invalid']) {
      await expect(host.start({ ...provider, baseURL })).rejects.toThrow()
    }
    const page = join(resources, 'web/index.html')
    rmSync(page)
    await expect(host.start(provider)).rejects.toThrow(/ENOENT/)
    writeFileSync(page, '<title>AST</title>')
    expect(await host.start(provider)).toMatch(/^http:\/\/127\.0\.0\.1:/)
  } finally { await host.stop(false); rmSync(root, { recursive: true, force: true }) }
})
