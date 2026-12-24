import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  buildRuntimeManifest,
  checkManifestFile,
  compileRuntimeManifest,
  formatAstError,
  hashFileContent,
  isAstError,
  isSafeRelativePath,
  serializeRuntimeManifest,
  validateRuntimeManifest,
} from '@ast/contracts'
import { buildInputFromFiles, buildSyntheticManifest, syntheticAgiFiles } from './helpers.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const realAgiRoot = resolve(packageRoot, '..', '..')
const generatedPath = join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

function createRepo(files: Record<string, string>): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ast-agi-'))
  tempDirs.push(dir)
  writeFiles(dir, files)
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'ast-tests@example.com'])
  git(dir, ['config', 'user.name', 'AST Tests'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'initial snapshot'])
  return { dir, commit: git(dir, ['rev-parse', 'HEAD']) }
}

function expectAstCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(isAstError(error), error instanceof Error ? error.message : String(error)).toBe(true)
    if (isAstError(error)) {
      expect(error.code).toBe(code)
      expect(formatAstError(error)).toContain(`[${code}]`)
    }
    return
  }
  throw new Error(`Expected ${code}, but no error was thrown`)
}

describe('manifest compiler (synthetic git snapshot)', () => {
  it('compiles deterministic roles, hierarchy, specialists, skills, kits, and hashes', () => {
    const files = syntheticAgiFiles()
    const { dir } = createRepo(files)
    const first = compileRuntimeManifest({ agiRoot: dir })
    const second = compileRuntimeManifest({ agiRoot: dir })
    expect(serializeRuntimeManifest(second)).toBe(serializeRuntimeManifest(first))
    expect(second.contract_hash).toBe(first.contract_hash)
    expect(first.source.repo).toBe('AGI-Super-Team')
    expect(first.source.commit).toMatch(/^[0-9a-f]{40}$/)

    expect(first.roles.map((role) => role.id)).toEqual(['ceo', 'cto', 'governor', 'pe'])
    expect(first.roster).toEqual({ count: 4, coordinator: 'ceo', ids: ['ceo', 'cto', 'governor', 'pe'] })
    expect(first.inventory).toEqual({ roles: 4, skills: 2, managers: 1, specialists: 1, kits: 1 })
    expect(first.skills.map((skill) => skill.id)).toEqual(['alpha', 'beta'])

    const alpha = first.skills[0]!
    expect(alpha.path).toBe('skills/alpha/SKILL.md')
    expect(alpha.sha256).toBe(hashFileContent('skills/alpha/SKILL.md', files['skills/alpha/SKILL.md']!))
    expect(alpha.name).toBe('Alpha Skill')
    expect(alpha.description).toBe('Alpha skill description')
    expect(alpha.provenance).toEqual({ origin_kind: 'project-original', review_state: 'reviewed', spdx: 'MIT' })
    expect(alpha.risk_labels).toEqual(['credentials'])
    expect(alpha.category_override).toBe('general')

    const ceo = first.roles.find((role) => role.id === 'ceo')!
    expect(ceo.source_files).toEqual([
      {
        path: 'agents/ceo/IDENTITY.md',
        sha256: hashFileContent('agents/ceo/IDENTITY.md', files['agents/ceo/IDENTITY.md']!),
        bytes: Buffer.byteLength(files['agents/ceo/IDENTITY.md']!, 'utf8'),
      },
    ])
    expect(first.specialists.cto?.specialists[0]?.source_path).toBe('engineering/leaf-a.md')
    expect(first.kits[0]?.source_files?.[0]?.path).toBe('starter-kits/solo/RUNBOOK.md')
    expect(first.sources.config_files.map((file) => file.path)).toContain('config/cto-specialists.json')

    const text = serializeRuntimeManifest(first)
    expect(text.startsWith('{\n  "_generated": {\n    "header": "GENERATED')).toBe(true)
    expect(text).not.toContain(dir)
    expect(text).not.toContain('/tmp/')
  })

  it('reads the pinned commit, not the working tree, and detects skill content changes', () => {
    const files = syntheticAgiFiles()
    const { dir, commit: commit1 } = createRepo(files)
    const manifest1 = compileRuntimeManifest({ agiRoot: dir, ref: commit1 })

    // Dirty working tree: compiled manifest at commit1 must not change.
    writeFileSync(join(dir, 'skills/alpha/SKILL.md'), files['skills/alpha/SKILL.md']!.replace('Body alpha.', 'Edited.'))
    const still1 = compileRuntimeManifest({ agiRoot: dir, ref: commit1 })
    expect(still1.contract_hash).toBe(manifest1.contract_hash)
    expect(compileRuntimeManifest({ agiRoot: dir, ref: 'HEAD' }).contract_hash).toBe(manifest1.contract_hash)

    // Commit the skill edit -> skill sha256 and contract hash must both change.
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', 'edit alpha skill'])
    const commit2 = git(dir, ['rev-parse', 'HEAD'])
    const manifest2 = compileRuntimeManifest({ agiRoot: dir, ref: commit2 })
    const alpha2 = manifest2.skills.find((skill) => skill.id === 'alpha')!
    const alpha1 = manifest1.skills.find((skill) => skill.id === 'alpha')!
    expect(manifest2.source.commit).toBe(commit2)
    expect(alpha2.sha256).not.toBe(alpha1.sha256)
    expect(manifest2.contract_hash).not.toBe(manifest1.contract_hash)
    expect(compileRuntimeManifest({ agiRoot: dir, ref: commit1 }).contract_hash).toBe(manifest1.contract_hash)
  })

  it('detects stale generated files and invalid hashes', () => {
    const files = syntheticAgiFiles()
    const { dir, commit: commit1 } = createRepo(files)
    const outDir = mkdtempSync(join(tmpdir(), 'ast-out-'))
    tempDirs.push(outDir)
    const outPath = join(outDir, 'runtime-manifest.json')
    const manifest1 = compileRuntimeManifest({ agiRoot: dir, ref: commit1 })

    expect(checkManifestFile(dir, commit1, outPath).fresh).toBe(false)
    writeFileSync(outPath, serializeRuntimeManifest(manifest1), 'utf8')
    expect(checkManifestFile(dir, commit1, outPath).fresh).toBe(true)

    git(dir, ['add', '-A'])
    writeFileSync(join(dir, 'skills/beta/SKILL.md'), files['skills/beta/SKILL.md']!.replace('Body beta.', 'Changed.'))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', 'edit beta skill'])
    const commit2 = git(dir, ['rev-parse', 'HEAD'])
    const stale = checkManifestFile(dir, commit2, outPath)
    expect(stale.fresh).toBe(false)
    expect(stale.reason).toContain('contract_hash')

    // Hand-edited generated file with same commit must also be detected.
    const tampered = serializeRuntimeManifest(manifest1).replace('Alpha skill description', 'Hand edited')
    writeFileSync(outPath, tampered, 'utf8')
    const tamperedCheck = checkManifestFile(dir, commit1, outPath)
    expect(tamperedCheck.fresh).toBe(false)
    expect(tamperedCheck.reason).toContain('compiler output')
  })

  it('validates hashes and exposes stale/hash mismatch codes', () => {
    const manifest = buildSyntheticManifest()
    expect(validateRuntimeManifest(manifest).contract_hash).toBe(manifest.contract_hash)

    expectAstCode(
      () => validateRuntimeManifest({ ...manifest, contract_hash: '0'.repeat(64) }),
      AST_ERROR_CODES.AST_HASH_MISMATCH,
    )
    expectAstCode(
      () => validateRuntimeManifest(manifest, { expectedContractHash: '1'.repeat(64) }),
      AST_ERROR_CODES.AST_CONTRACT_STALE,
    )
    const tamperedFocus = {
      ...manifest,
      roles: manifest.roles.map((role, index) =>
        index === 0 ? { ...role, focus: `${role.focus} (hand edited)` } : role,
      ),
    }
    expectAstCode(() => validateRuntimeManifest(tamperedFocus), AST_ERROR_CODES.AST_HASH_MISMATCH)
  })

  it('fails loud on missing config, count drift, duplicate ids, and unsafe paths', () => {
    const files = syntheticAgiFiles()
    const missing = { ...files }
    delete missing['config/cto-specialists.json']
    expectAstCode(() => buildRuntimeManifest(buildInputFromFiles(missing)), AST_ERROR_CODES.AST_MANIFEST_INVALID)

    const drifted = JSON.parse(files['config/team-manifest.json']!) as { inventory: { physicalSkillCount: number } }
    drifted.inventory.physicalSkillCount = 3
    const driftedFiles = { ...files, 'config/team-manifest.json': JSON.stringify(drifted) }
    expectAstCode(() => buildRuntimeManifest(buildInputFromFiles(driftedFiles)), AST_ERROR_CODES.AST_MANIFEST_INVALID)

    const input = buildInputFromFiles(files)
    const duplicateSkills = {
      ...input,
      skillFiles: [...input.skillFiles, { id: 'alpha', path: 'skills/alpha/SKILL.md', content: 'x' }],
    }
    expectAstCode(() => buildRuntimeManifest(duplicateSkills), AST_ERROR_CODES.AST_DUPLICATE_ID)

    const unsafe = JSON.parse(files['config/team-manifest.json']!) as { agents: Array<{ path: string }> }
    unsafe.agents[0]!.path = '/Users/someone/agents/ceo'
    const unsafeFiles = { ...files, 'config/team-manifest.json': JSON.stringify(unsafe) }
    expectAstCode(() => buildRuntimeManifest(buildInputFromFiles(unsafeFiles)), AST_ERROR_CODES.AST_SCHEMA_INVALID)
  })
})

describe('AGI snapshot generated manifest', () => {
  it('contains 14 roles, 880 skills, 11 managers, 92 specialists, 8 kits and no personal absolute paths', () => {
    const raw = readFileSync(generatedPath, 'utf8')
    expect(raw.startsWith('{\n  "_generated": {\n    "header": "GENERATED')).toBe(true)
    const manifest = validateRuntimeManifest(JSON.parse(raw) as unknown)
    expect(manifest.source.repo).toBe('AGI-Super-Team')
    expect(manifest.source.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(manifest.inventory).toEqual({ roles: 14, skills: 880, managers: 11, specialists: 92, kits: 8 })
    expect(manifest.roles).toHaveLength(14)
    expect(manifest.roster.count).toBe(14)
    expect(manifest.roster.ids).toEqual(manifest.roles.map((role) => role.id))
    expect(manifest.skills).toHaveLength(880)
    expect(Object.keys(manifest.hierarchy.managers)).toHaveLength(11)
    const specialistTotal = Object.values(manifest.specialists).reduce((sum, group) => sum + group.specialists.length, 0)
    expect(specialistTotal).toBe(92)
    expect(manifest.kits).toHaveLength(8)

    const byId = new Map(manifest.skills.map((skill) => [skill.id, skill]))
    expect(byId.get('5minbtc')?.path).toBe('skills/5minbtc/SKILL.md')
    expect(byId.get('5minbtc')?.name).toBe('5minbtc')
    expect(byId.get('meeting-notes')?.description).not.toBe('>')

    for (const skill of manifest.skills) {
      expect(skill.path).toBe(`skills/${skill.id}/SKILL.md`)
      expect(isSafeRelativePath(skill.path)).toBe(true)
      expect(skill.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(skill.bytes).toBeGreaterThan(0)
      expect(skill.origin).toBe('canonical')
    }
    for (const role of manifest.roles) {
      expect(role.origin).toBe('canonical')
      expect(isSafeRelativePath(role.path)).toBe(true)
      for (const file of role.source_files ?? []) expect(isSafeRelativePath(file.path)).toBe(true)
    }
    for (const file of manifest.sources.config_files) expect(isSafeRelativePath(file.path)).toBe(true)
    expect(manifest.sources.config_files.some((file) => file.path === 'config/team-manifest.json')).toBe(true)
    expect(manifest.sources.config_files.some((file) => file.path === 'config/skill-provenance.json')).toBe(true)
    expect(manifest.sources.config_files.some((file) => file.path === 'config/skill-taxonomy.json')).toBe(true)
    expect(manifest.sources.config_files.some((file) => file.path === 'config/cto-specialists.json')).toBe(true)

    expect(raw).not.toContain('/Users/')
    expect(raw).not.toContain('/home/')
    expect(raw).not.toContain('file://')
    expect(raw).not.toContain(realAgiRoot)
    expect(raw).not.toMatch(/\bsk-[A-Za-z0-9]{20,}\b/)
    expect(raw).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{20,}/)
  })

  it('matches a fresh compile at its pinned AGI commit (hash + byte determinism)', () => {
    const generatedText = readFileSync(generatedPath, 'utf8')
    const generated = JSON.parse(generatedText) as { source: { commit: string }; contract_hash: string }
    const fresh = compileRuntimeManifest({ agiRoot: realAgiRoot, ref: generated.source.commit })
    expect(fresh.contract_hash).toBe(generated.contract_hash)
    expect(serializeRuntimeManifest(fresh)).toBe(generatedText)
    expect(compileRuntimeManifest({ agiRoot: realAgiRoot, ref: generated.source.commit }).contract_hash).toBe(
      generated.contract_hash,
    )
    expect(checkManifestFile(realAgiRoot, generated.source.commit, generatedPath).fresh).toBe(true)
  })
})
