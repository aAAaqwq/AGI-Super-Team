import { build } from 'esbuild'
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const root = resolve(import.meta.dirname, '..')
const desktop = join(root, 'apps/desktop')
const out = join(desktop, 'dist')
const runtime = join(out, 'runtime')
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('The first target is macOS ARM64')
if (process.versions.node !== '26.15.1') throw new Error('Use the CI Node 26.15.1 for this build')
// Never carry a previous release's files into the signed sidecar.
rmSync(runtime, { recursive: true, force: true })
mkdirSync(runtime, { recursive: true })
const common = { bundle: true, platform: 'node', target: 'node24', logLevel: 'warning', legalComments: 'eof' }
await build({ ...common, entryPoints: { main: join(desktop, 'src/main/index.ts'), preload: join(desktop, 'src/preload/index.ts') },
  outdir: out, format: 'cjs', outExtension: { '.js': '.cjs' }, external: ['electron'] })
await build({ ...common, entryPoints: [join(root, 'packages/runtime-service/src/main.ts')],
  format: 'esm', outfile: join(runtime, 'service.mjs'),
  banner: { js: `import { createRequire as createNodeRequire } from 'node:module'; const require = createNodeRequire(import.meta.url);` } })
for (const file of ['index.html', 'setup.js', 'setup.css']) copyFileSync(join(desktop, 'src/setup', file), join(out, file))
copyFileSync(join(root, 'apps/web/src/styles/ridge.webp'), join(out, 'ridge.webp'))
copyFileSync(join(root, 'packages/contracts/generated/runtime-manifest.json'), join(runtime, 'runtime-manifest.json'))
copyFileSync(process.execPath, join(runtime, 'node'))
copyFileSync(resolve(process.execPath, '../../LICENSE'), join(runtime, 'NODE-LICENSE'))
copyFileSync(resolve(root, '../../LICENSE'), join(runtime, 'AST-LICENSE'))
copyFileSync(join(desktop, 'node_modules/electron/LICENSE'), join(runtime, 'ELECTRON-LICENSE'))
chmodSync(join(runtime, 'node'), 0o755)
cpSync(join(root, 'apps/web/dist'), join(runtime, 'web'), { recursive: true })
const files = readdirSync(runtime, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
// Signing changes the Mach-O executable; check-desktop verifies and fingerprints it after signing.
const entries = files.map(f => join(f.parentPath, f.name)).filter(file =>
  file !== join(runtime, 'checksums.json') && file !== join(runtime, 'node')).sort()
writeFileSync(join(runtime, 'checksums.json'), JSON.stringify(Object.fromEntries(entries.map(file => [file.slice(runtime.length + 1), sha(file)])), null, 2))
