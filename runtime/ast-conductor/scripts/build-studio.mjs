import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

// The offline walkthrough lives outside the production renderer and the DMG allowlist.
const root = resolve(import.meta.dirname, '..')
const outdir = join(root, 'dist/ast-ui')
const bundle = await build({ absWorkingDir: root, entryPoints: ['apps/web/src/studio/main.tsx'],
  outdir, write: false, bundle: true, format: 'iife', platform: 'browser', jsx: 'automatic',
  loader: { '.webp': 'dataurl' }, minify: true, legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' } })
function asset(type) {
  const file = bundle.outputFiles.find(f => f.path.endsWith(type))
  if (!file) throw new Error(`Missing studio ${type}`)
  return file.text.replace(/\r\n?/g, '\n')
}
const css = asset('.css')
const js = asset('.js')
const digest = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`
if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw new Error('Unsafe embedded asset')
const policy = `default-src 'none'; base-uri 'none'; connect-src 'none'; object-src 'none'; form-action 'none'; img-src data:; script-src ${digest(js)}; style-src ${digest(css)}`
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><title>AST · 签阅室 · 示例空间</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
mkdirSync(outdir, { recursive: true })
writeFileSync(join(outdir,'index.html'),html)
console.info('Offline preview:',join(outdir,'index.html'))
