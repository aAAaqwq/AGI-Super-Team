import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openHost } from '../../packages/runtime-service/src/host/owner.js'

const base = () => realpathSync(mkdtempSync(join(tmpdir(), 'ast-owner-')))
const roots: string[] = []
function home() {
  const root = base()
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('admits just one owner across processes, even through an alias of the data root', () => {
  const dir = home()
  const alias = join(home(), 'alias')
  symlinkSync(dir, alias, 'dir')
  const owner = openHost(dir)
  try {
    expect(() => openHost(alias)).toThrow()
    const path = resolve(import.meta.dirname, '../../packages/runtime-service/src/host/owner.ts')
    const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const { openHost } = await import(process.argv[1]);
      try { openHost(process.argv[2]).close(); process.exitCode = 2 }
      catch (error) { if (error.code !== 'AST_SERVICE_BUSY') throw error }
    `, path, dir], { timeout: 10000, encoding: 'utf8' })
    expect(probe.status, probe.stderr).toBe(0)
  } finally { owner.close() }
  openHost(dir).close()
})

it('never converts a crash window into a fresh dispatch or a different payload', () => {
  const root = home()
  const request = { principal: 'local', workspaceId: 'default', key: 'submission-1', digest: 'hash-a' }
  const first = openHost(root)
  const pending = first.claim(request)
  expect(pending.kind).toBe('new')
  expect(first.claim(request).kind).toBe('unresolved')
  expect(() => first.claim({ ...request, digest: 'different' })).toThrowError(
    expect.objectContaining({ code: 'AST_SERVICE_IDEMPOTENCY_CONFLICT' }),
  )
  const second = first.claim({ ...request, key: 'submission-2' })
  first.attach(second.id, 'chat-one', 'run-one')
  expect(() => first.attach(second.id, 'another', 'run-two')).toThrow()
  first.close()
  const next = openHost(root)
  try {
    expect(next.claim(request)).toEqual({ kind: 'unresolved', id: pending.id })
    expect(next.claim({ ...request, key: 'submission-2' })).toMatchObject({ kind: 'existing', chatId: 'chat-one', runId: 'run-one' })
    expect(next.claim({ ...request, principal: 'other' }).kind).toBe('new')
    expect(next.claim({ ...request, workspaceId: 'other' }).kind).toBe('new')
  } finally { next.close() }
})
