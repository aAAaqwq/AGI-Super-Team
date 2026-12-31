import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { resolve, join } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const app = resolve(process.argv[2] ?? join(root, 'dist/desktop/mac-arm64/AST Workbench.app'))
const runtime = join(app, 'Contents/Resources/runtime')
const node = join(runtime, 'node')
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort()
execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', app])
execFileSync('/usr/bin/codesign', ['--verify', '--strict', node])
assert.equal(execFileSync('/usr/bin/lipo', ['-archs', node], { encoding: 'utf8' }).trim(), 'arm64')
assert.deepEqual(files(join(runtime, 'web')), files(join(root, 'apps/web/dist')), 'Unexpected stale web assets')
const checks = JSON.parse(readFileSync(join(runtime, 'checksums.json'), 'utf8'))
const bundledFiles = ['AST-LICENSE', 'ELECTRON-LICENSE', 'NODE-LICENSE', 'runtime-manifest.json', 'service.mjs',
  ...files(join(root, 'apps/web/dist')).map(name => `web/${name}`)]
assert.deepEqual(Object.keys(checks).sort(), bundledFiles.sort(), 'Unexpected bundled runtime file')
const signed = Object.fromEntries(files(runtime).filter(name => name !== 'checksums.json').map(name => {
  const path = join(runtime, name)
  assert.equal(lstatSync(path).isSymbolicLink(), false)
  return [name, sha(path)]
}))
for (const [name, hash] of Object.entries(checks)) assert.equal(signed[name], hash, `mismatch: ${name}`)
assert.deepEqual(Object.keys(signed).sort(), [...Object.keys(checks), 'node'].sort())
console.info(JSON.stringify({ runtime: signed, arch: 'arm64' }, null, 2))
