import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopSession } from './host/desktop-session.js'
import type { Provider } from './local.js'

process.umask(0o077)
const host = createDesktopSession(process.cwd(), dirname(fileURLToPath(import.meta.url)))
let stopping = false
async function shutdown(drain: boolean) {
  if (stopping) return
  stopping = true
  await host.stop(drain)
  process.exit(0)
}
const fatal = () => { host.failure(); process.exit(1) }
process.once('disconnect', () => { void shutdown(true).catch(fatal) })
process.once('SIGTERM', () => { void shutdown(false).catch(fatal) })

async function command(message: { kind: string; provider?: Provider }) {
  if (stopping) return
  switch (message.kind) {
    case 'stop': return shutdown(false)
    case 'setup':
      if (!message.provider) throw new Error('Missing provider')
      process.send?.({ kind: 'ready', origin: await host.start(message.provider) })
      break
    case 'connect': process.send?.({ kind: 'connected', token: host.connect() }); break
    case 'pair': process.send?.({ kind: 'pairing', code: host.pair() }); break
    case 'revoke': host.revoke(); process.send?.({ kind: 'revoked' }); break
  }
}
process.on('message', message => { void command(message as { kind: string; provider?: Provider }).catch(fatal) })
