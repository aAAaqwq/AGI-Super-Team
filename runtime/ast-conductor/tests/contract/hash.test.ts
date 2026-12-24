import { describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  HASH_SCHEME,
  canonicalJson,
  computeManifestContractHash,
  hashCanonicalJson,
  hashFileContent,
  hashTree,
  isAstError,
  isSafeRelativePath,
  normalizeRelativePath,
  sha256Hex,
} from '@ast/contracts'
import { buildSyntheticManifest } from './helpers.js'

function expectAstCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(isAstError(error)).toBe(true)
    if (isAstError(error)) expect(error.code).toBe(code)
    return
  }
  throw new Error(`Expected ${code}`)
}

describe('hash scheme', () => {
  it('documents the deterministic rules', () => {
    expect(HASH_SCHEME.file).toBe('sha256(path_utf8 + 0x00 + content_bytes)')
    expect(HASH_SCHEME.tree).toContain('sorted_by_path')
    expect(HASH_SCHEME.contract).toContain('canonical_json')
  })

  it('hashes bytes with sha256', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex(Buffer.from('abc', 'utf8'))).toBe(sha256Hex('abc'))
  })
})

describe('file hashing (path + NUL + content)', () => {
  it('is deterministic for string and Buffer inputs and UTF-8 content', () => {
    const a = hashFileContent('skills/demo/SKILL.md', '# 标题\ncontent')
    const b = hashFileContent('skills/demo/SKILL.md', Buffer.from('# 标题\ncontent', 'utf8'))
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('separates path and content unambiguously with NUL', () => {
    expect(hashFileContent('a', 'bc')).not.toBe(hashFileContent('ab', 'c'))
    expect(hashFileContent('a/b', 'x')).not.toBe(hashFileContent('a', '/bx'))
  })

  it('is sensitive to path and content changes', () => {
    expect(hashFileContent('skills/a/SKILL.md', 'x')).not.toBe(hashFileContent('skills/b/SKILL.md', 'x'))
    expect(hashFileContent('skills/a/SKILL.md', 'x')).not.toBe(hashFileContent('skills/a/SKILL.md', 'x '))
  })

  it('rejects absolute, home, traversal, and backslash paths', () => {
    for (const badPath of ['/Users/daniel/x', '~/x', 'C:/x', '../x', 'a/../b', 'a\\b', 'a//b', './a', '']) {
      expectCode(badPath)
    }
    function expectCode(path: string): void {
      try {
        hashFileContent(path, 'x')
        throw new Error('should have thrown')
      } catch (error) {
        expect(isAstError(error)).toBe(true)
        if (isAstError(error)) expect(error.code).toBe(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN)
      }
    }
  })

  it('accepts safe relative paths only', () => {
    expect(isSafeRelativePath('skills/5minbtc/SKILL.md')).toBe(true)
    expect(isSafeRelativePath('.ast/roles/custom/IDENTITY.md')).toBe(true)
    expect(isSafeRelativePath('skills/../secret')).toBe(false)
    expect(isSafeRelativePath('/etc/passwd')).toBe(false)
    expect(isSafeRelativePath('a\\b')).toBe(false)
    expect(normalizeRelativePath('a/b/c')).toBe('a/b/c')
  })
})

describe('tree hashing', () => {
  it('is order-independent and changes with content or path', () => {
    const entries = [
      { path: 'skills/b/SKILL.md', content: 'beta' },
      { path: 'skills/a/SKILL.md', content: 'alpha' },
    ]
    const reversed = [...entries].reverse()
    expect(hashTree(entries)).toBe(hashTree(reversed))
    expect(hashTree(entries)).not.toBe(hashTree([{ ...entries[0]! }, { ...entries[1]!, content: 'changed' }]))
  })

  it('rejects duplicate paths', () => {
    expectAstCode(
      () =>
        hashTree([
          { path: 'skills/a/SKILL.md', content: '1' },
          { path: 'skills/a/SKILL.md', content: '2' },
        ]),
      AST_ERROR_CODES.AST_DUPLICATE_ID,
    )
  })
})

describe('canonical JSON and contract hash', () => {
  it('sorts object keys recursively but preserves array order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }))
    expect(hashCanonicalJson({ a: 1, b: 2 })).toBe(hashCanonicalJson({ b: 2, a: 1 }))
  })

  it('ignores _generated, contract_hash, and overlay but reflects semantic changes', () => {
    const manifest = buildSyntheticManifest()
    const record = manifest as unknown as Record<string, unknown>
    const base = computeManifestContractHash(record)
    expect(base).toBe(manifest.contract_hash)

    expect(computeManifestContractHash({ ...record, contract_hash: 'f'.repeat(64) })).toBe(base)
    expect(computeManifestContractHash({ ...record, _generated: { modified: true } })).toBe(base)
    expect(computeManifestContractHash({ ...record, overlay: { any: 'thing' } })).toBe(base)
    expect(computeManifestContractHash({ ...record, inventory: { ...manifest.inventory, skills: 999 } })).not.toBe(
      base,
    )
  })
})
