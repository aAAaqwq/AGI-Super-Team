import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionStore as CliStore } from '../../packages/cli/src/sessions/store.js'
import { errorInfo } from '../../packages/cli/src/errors.js'
import { SessionStore } from '../../packages/conductor/src/sessions/store.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'ast-session-compat-'))
  roots.push(root)
  return root
}

it('keeps one session format and writer for the CLI and the service', () => {
  const root = directory()
  const cli = new CliStore(root)
  const base = cli.create({ mode: 'mock', activeAgent: 'cto' })
  const saved = cli.save({ ...base, agentSessions: { cto: 'old-session' },
    messages: [{ id: 'm1', at: base.createdAt, role: 'user', text: 'draft' }] })
  const host = new SessionStore(root)
  expect(host.load(saved.id).session).toEqual(saved)
  const updated = host.save({ ...saved, activeAgent: 'ceo' })
  expect(cli.load(saved.id).session).toEqual(updated)
  expect(cli.list()).toHaveLength(1)
  expect(CliStore).toBe(SessionStore)
})

it('preserves CLI diagnostics for unknown, corrupt and out-of-scope sessions', () => {
  const store = new SessionStore(directory())
  writeFileSync(store.pathFor('bad'), '{')
  for (const [id, code] of [['missing', 'AST_SESSION_NOT_FOUND'], ['bad', 'AST_SESSION_CORRUPT'],
    ['../other', 'AST_ABSOLUTE_PATH_FORBIDDEN']] as const) {
    expect(() => {
      try { store.load(id) } catch (error) { throw errorInfo(error) }
    }).toThrow(expect.objectContaining({ code }))
  }
})
