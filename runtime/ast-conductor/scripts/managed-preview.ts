import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { validateRuntimeManifest } from '@ast/contracts'
import type { FetchLike } from '../packages/conductor/src/index.js'
import { ClientAccess } from '../packages/runtime-service/src/access/clients.js'
import { createHttp } from '../packages/runtime-service/src/http/server.js'
import { openLocal } from '../packages/runtime-service/src/local.js'

const root = resolve(import.meta.dirname, '..')
const simulated: FetchLike = async (_url, request) => {
  const text: string = JSON.parse(request.body).messages.at(-1).content
  const content = `模拟回复\n${text}`
  return { status: 200, ok: true, headers: { get: () => null },
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }) }
}

// Only the upstream is simulated. Pairing, ownership, sessions and receipts use the real service.
export async function startManagedPreview(webRoot = join(root, 'apps/web/dist'), transport = simulated) {
  const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(root,
    'packages/contracts/generated/runtime-manifest.json'), 'utf8')))
  const home = mkdtempSync(join(tmpdir(), 'ast-managed-'))
  const access = new ClientAccess(home)
  let desk: ReturnType<typeof openLocal> | undefined
  let app: Awaited<ReturnType<typeof createHttp>> | undefined
  let stopping: Promise<void> | undefined
  function stop() { return stopping ??= shutdown() }
  async function shutdown() {
    try {
      try { access.clear() } finally { await app?.close() }
    } finally {
      try { await desk?.close() } finally { rmSync(home, { recursive: true, force: true }) }
    }
  }
  try {
    desk = openLocal({ root: home, manifest, fetch: transport, provider: {
      baseURL: 'https://example.invalid/v1', apiKey: randomUUID(), model: 'offline-test',
    } })
    app = await createHttp({ access, desk, webRoot, simulatedModel: true })
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    return { home, origin, desk, access, stop }
  } catch (error) { await stop(); throw error }
}

function openBrowser(origin: string) {
  if (process.platform === 'darwin') execFile('/usr/bin/open', [origin], error => {
    if (error) console.error('浏览器未能打开，请手动访问上方地址。')
  })
}

export async function runInteractivePreview(input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream & { isTTY?: boolean }, open = openBrowser, webRoot?: string) {
  if (!input.isTTY || !output.isTTY) throw new Error('请在本机交互终端运行，配对码不会写入日志。')
  const preview = await startManagedPreview(webRoot)
  const terminal = createInterface({ input, terminal: false })
  const pair = () => output.write(`一次性配对码（3 分钟）：${preview.access.beginPairing()}\n`)
  const finish = () => terminal.close()
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
  for (const signal of signals) process.on(signal, finish)
  try {
    output.write(`受管验收 · 模拟模型 · 临时空间\n${preview.origin}\n回车换码；Ctrl+C 停止并清除本次数据。\n`)
    pair()
    terminal.on('line', pair)
    const closed = new Promise<void>(done => terminal.once('close', done))
    open(preview.origin)
    await closed
  } finally {
    terminal.close()
    try { await preview.stop() } finally {
      for (const signal of signals) process.off(signal, finish)
    }
  }
}

if (import.meta.main) {
  process.umask(0o077)
  await runInteractivePreview(process.stdin, process.stdout)
}
