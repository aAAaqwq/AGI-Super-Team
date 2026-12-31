import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopSession } from './host/desktop-session.js'
import { ServiceFault } from './host/owner.js'
import { ModelDirectory } from './models/directory.js'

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

type Command = { id: string; kind: string; data?: unknown }
function vault(kind: 'seal' | 'open', data: string) {
  return new Promise<string>((resolve, reject) => {
    const id = randomUUID()
    const timer = setTimeout(() => finish(), 20_000)
    function finish(value?: unknown) {
      clearTimeout(timer)
      process.off('message', receive)
      if (typeof value === 'string' && value) resolve(value)
      else reject(new ServiceFault('AST_MODEL_STORE', 503))
    }
    function receive(response: Command) {
      if (response.kind === 'vault-result' && response.id === id) finish(response.data)
    }
    process.on('message', receive)
    process.send?.({ id, kind, data }, error => { if (error) finish() })
  })
}
const models = new ModelDirectory(process.cwd(), {
  seal: value => vault('seal', value), open: value => vault('open', value),
})
async function command({ kind, data }: Command) {
  switch (kind) {
    case 'start': return host.start(models)
    case 'connect': return host.connect()
    case 'pair': return host.pair()
    case 'revoke': return host.revoke()
    case 'settings': return models.settings()
    case 'manage': return models.manage(data)
    case 'discover': return models.discover(data)
    default: throw new Error('Invalid command')
  }
}
process.on('message', raw => {
  const message = raw as Command
  if (stopping || message.kind === 'vault-result') return
  if (message.kind === 'stop') { void shutdown(false).catch(fatal); return }
  const reply = (result: object) => {
    if (process.connected) process.send?.({ kind: 'reply', id: message.id, ...result }, () => {})
  }
  void command(message).then(data => reply({ data }), error => {
    reply({ error: error instanceof ServiceFault ? error.code : 'AST_MODEL_CONFIG_INVALID' })
  })
})
