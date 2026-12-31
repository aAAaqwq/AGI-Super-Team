import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { dshLlmSpecifier } from './helpers/dsh-install.js'

it.each(['nested', 'hoisted'])('resolves the %s mock adapter from the selected dsh installation', (layout) => {
  const root = mkdtempSync(join(tmpdir(), 'ast dsh-'))
  try {
    const modules = join(root, 'node_modules')
    const app = join(modules, '@deepseek-ai', 'dsh')
    const bin = join(app, 'lib', 'bin.js')
    const link = join(root, 'dsh')
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, '')
    symlinkSync(bin, link, 'file')
    const addAdapter = (base: string) => {
      const entry = join(base, '@deepseek-ai', 'dsh-llm', 'index.js')
      mkdirSync(dirname(entry), { recursive: true })
      writeFileSync(entry, '')
      return entry
    }
    const hoisted = addAdapter(modules)
    const expected = layout === 'nested' ? addAdapter(join(app, 'node_modules')) : hoisted
    expect(JSON.parse(dshLlmSpecifier(link))).toBe(pathToFileURL(realpathSync(expected)).href)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
