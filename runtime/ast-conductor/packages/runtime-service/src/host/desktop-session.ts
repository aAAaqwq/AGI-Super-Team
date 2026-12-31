import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateRuntimeManifest } from '@ast/contracts'
import { ClientAccess } from '../access/clients.js'
import { createHttp } from '../http/server.js'
import { openLocal, type Provider } from '../local.js'
import { ServiceFault } from './owner.js'
import { ModelDirectory } from '../models/directory.js'

export function createDesktopSession(root: string, resources: string) {
  const access = new ClientAccess(root)
  const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(resources, 'runtime-manifest.json'), 'utf8')))
  let active: { desk: ReturnType<typeof openLocal>; app: Awaited<ReturnType<typeof createHttp>> } | undefined
  let desktopId: string | undefined
  let closing = false

  function ready() {
    if (closing || !active) throw new ServiceFault('AST_SERVICE_UNAVAILABLE', 503)
  }

  async function start(provider: Provider | ModelDirectory) {
    if (closing || active) throw new ServiceFault('AST_SERVICE_BUSY', 409)
    const desk = openLocal({ root, manifest, ...(provider instanceof ModelDirectory ? { models: provider } : { provider }) })
    try {
      const app = await createHttp({ access, desk, webRoot: join(resources, 'web') })
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      active = { desk, app }
      access.record('service.started')
      return origin
    } catch (error) {
      await desk.close()
      throw error
    }
  }

  async function stop(drain: boolean) {
    if (closing) return
    closing = true
    access.clear()
    if (active) {
      const { desk, app } = active
      try {
        if (drain) await desk.wait()
      } finally {
        try { await app.close() } finally { await desk.close() }
      }
    }
    access.record('service.stopped')
  }

  return {
    start, stop,
    connect() {
      ready()
      if (desktopId) access.revoke(desktopId)
      const { token, id } = access.issue()
      desktopId = id
      return token
    },
    pair() { ready(); return access.beginPairing() },
    revoke() { access.clear() },
    failure() { access.record('service.failure') },
  }
}
