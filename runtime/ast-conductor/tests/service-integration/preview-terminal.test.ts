import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { runInteractivePreview, startManagedPreview } from '../../scripts/managed-preview.js'

const launch = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile: launch,
}))

it.each([true, false])('stops on hangup or interrupt (browser failure: %s)', async failed => {
  launch.mockImplementationOnce((_path, _args, callback) => callback(failed ? new Error('No browser') : null))
  const web = mkdtempSync(join(tmpdir(), 'ast-preview-quit-'))
  mkdirSync(join(web, 'assets'))
  writeFileSync(join(web, 'index.html'), '<head></head>')
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  const listeners = process.listeners('SIGINT')
  const hangups = process.listeners('SIGHUP')
  const warning = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const task = runInteractivePreview(input, output, undefined, web)
    await vi.waitFor(() => expect(process.listeners('SIGINT').length).toBe(listeners.length + 1))
    const interrupt = process.listeners('SIGINT').find(fn => !listeners.includes(fn))!
    const hangup = process.listeners('SIGHUP').find(fn => !hangups.includes(fn))
    expect(hangup).toBeDefined()
    hangup?.('SIGHUP')
    interrupt('SIGINT')
    await task
    expect(process.listeners('SIGHUP')).toEqual(hangups)
    expect(process.listeners('SIGINT')).toEqual(listeners)
    if (process.platform === 'darwin' && failed) expect(warning).toHaveBeenCalledWith(expect.stringContaining('手动访问'))
    else expect(warning).not.toHaveBeenCalled()
  } finally { warning.mockRestore(); input.end(); rmSync(web, { recursive: true, force: true }) }
})

it('rejects redirected terminal output and never prints a pairing code there', async () => {
  const stream = new PassThrough()
  await expect(runInteractivePreview(stream, stream)).rejects.toThrow(/交互终端/)
  await expect(runInteractivePreview(Object.assign(new PassThrough(), { isTTY: true }), stream)).rejects.toThrow(/交互终端/)
  expect(stream.readableLength).toBe(0)
})

it('renews the local code, invalidates the old one and exits on EOF', async () => {
  const web = mkdtempSync(join(tmpdir(), 'ast-terminal-'))
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  const ready = Promise.withResolvers<string>()
  let printed = ''
  output.on('data', data => { printed += String(data) })
  mkdirSync(join(web, 'assets'))
  writeFileSync(join(web, 'index.html'), '<head></head>')
  const running = runInteractivePreview(input, output, ready.resolve, web)
  try {
    const origin = await Promise.race([ready.promise, running.then(() => { throw new Error('No preview') })])
    input.write('\n')
    const codes = [...printed.matchAll(/：([\w-]{43})/g)].map(m => m[1])
    expect(codes.length).toBe(2)
    const pair = (code: string | undefined) => fetch(origin + '/api/v1/pair', {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-ast-client': '1' },
      body: JSON.stringify({ code }),
    })
    expect((await pair(codes[0])).status).toBe(403)
    expect((await pair(codes[1])).status).toBe(200)
    input.end()
    await running
    await expect(fetch(origin + '/health')).rejects.toThrow()
  } finally { input.end(); await running; rmSync(web, { recursive: true, force: true }) }
})

it('stops twice safely and rejects a missing Web build', async () => {
  const web = mkdtempSync(join(tmpdir(), 'ast-missing-web-'))
  try {
    await expect(startManagedPreview(web)).rejects.toThrow()
    mkdirSync(join(web, 'assets'))
    writeFileSync(join(web, 'index.html'), '<head></head>')
    const preview = await startManagedPreview(web)
    await preview.stop()
    await preview.stop()
    expect(existsSync(preview.home)).toBe(false)
  } finally { rmSync(web, { recursive: true, force: true }) }
})
