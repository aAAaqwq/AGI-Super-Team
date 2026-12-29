import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { detectRoleMention } from '../src/ui/role-mention.js'

const root = resolve(import.meta.dirname, '..', '..', '..')
const manifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)
const roles = manifest.roster.ids

describe('detectRoleMention', () => {
  it('routes a role named after a directive cue or @mention', () => {
    expect(detectRoleMention('需要cpo规划产品呀官网和ui', roles)).toBe('cpo')
    expect(detectRoleMention('@cpo 规划官网', roles)).toBe('cpo')
    expect(detectRoleMention('cpo 帮我规划产品官网', roles)).toBe('cpo')
    expect(detectRoleMention('让CEO处理', roles)).toBe('ceo')
  })

  it('does not hijack plain conversational references or ambiguous multi-role messages', () => {
    expect(detectRoleMention('刚才 cto 说了什么', roles)).toBeUndefined()
    expect(detectRoleMention('hi，what can you do？', roles)).toBeUndefined()
    expect(detectRoleMention('让cpo和cto一起看', roles)).toBeUndefined()
    expect(detectRoleMention('请把 cpo 的资料发给 cto', roles)).toBeUndefined()
  })
})
