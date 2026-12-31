import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { MemberDirectorySchema } from '@ast/contracts/service'
import { buildRoleIndex } from '../../packages/cli/src/commands/agent-index.js'
import { ClientAccess } from '../../packages/runtime-service/src/access/clients.js'
import { createHttp } from '../../packages/runtime-service/src/http/server.js'
import { openLocal } from '../../packages/runtime-service/src/local.js'
import { memberDirectory } from '../../packages/runtime-service/src/members.js'
import { ModelDirectory } from '../../packages/runtime-service/src/models/directory.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(import.meta.dirname,
  '../../packages/contracts/generated/runtime-manifest.json'), 'utf8')))

it('does not substitute the first role when the coordinator is missing', () => {
  const roles = manifest.roles.filter(role => role.id !== manifest.hierarchy.coordinator)
  const directory = memberDirectory({ ...manifest, roles, specialists: {} }, true)
  expect(directory.map(member => member.id)).toEqual(roles.map(role => role.id))
  expect(directory.some(member => member.availability === 'text')).toBe(false)
})

it('projects the manifest in CLI order without elevating any role or starting inference', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-members-'))
  const access = new ClientAccess(root)
  const transport = vi.fn(async () => { throw new Error('unexpected dispatch') })
  const desk = openLocal({ root, manifest, provider: { apiKey: randomUUID(), baseURL: 'https://example.invalid', model: 'test' }, fetch: transport })
  const app = await createHttp({ access, desk })
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const url = origin + '/api/v1/members'
    expect((await fetch(url)).status).toBe(401)
    const { id, token } = access.issue()
    const headers = { authorization: `Bearer ${token}` }
    const response = await fetch(url, { headers })
    expect(response.status).toBe(200)
    const items = MemberDirectorySchema.parse(await response.json())
    expect(items.filter(m => !m.parent).map(m => m.id)).toEqual(buildRoleIndex(manifest).map(r => r.id))
    expect(items.filter(m => m.parent)).toHaveLength(Object.values(manifest.specialists).reduce((n, g) => n + g.specialists.length, 0))
    expect(items.filter(m => m.availability === 'text').map(m => m.id)).toEqual([manifest.hierarchy.coordinator])
    expect(JSON.stringify(items)).not.toMatch(/source_path|SKILL\.md|\.invalid|source_files|\.json/)
    expect(MemberDirectorySchema.safeParse([{ ...items[0], path: 'private' }]).success).toBe(false)
    for (const member of items.filter(m => m.availability !== 'text')) {
      expect(() => desk.submit({ workspaceId: 'default', role: member.id, message: 'go' },
        { requestId: randomUUID(), idempotencyKey: randomUUID() })).toThrow(/DENIED/)
    }
    expect(transport).not.toHaveBeenCalled()
    expect(desk.list()).toEqual([])
    access.revoke(id)
    expect((await fetch(url, { headers })).status).toBe(401)
  } finally { await app.close(); await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('never calls a missing model or specialist available just because it is in the index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-members-empty-'))
  const models = new ModelDirectory(root, { open: vi.fn(), seal: vi.fn() })
  const desk = openLocal({ root, manifest, models })
  try {
    const items = desk.members()
    expect(items[0]).toMatchObject({ id: manifest.hierarchy.coordinator, availability: 'needs-model' })
    expect(items.every(m => m.availability !== 'text')).toBe(true)
    expect(items.some(m => m.parent && m.availability === 'specialist')).toBe(true)
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})
