import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  isAstError,
  validateRuntimeManifest,
  type AstError,
  type RuntimeManifest,
} from '@ast/contracts'
import { assertSkillAllowed, bindSkills } from '../packages/conductor/src/skills/binder.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function loadRealManifest(): RuntimeManifest {
  const path = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return validateRuntimeManifest(raw)
}

function cloneManifest(): RuntimeManifest {
  return structuredClone(realManifest)
}

function captureAstError(fn: () => unknown): AstError {
  try {
    fn()
  } catch (error) {
    if (isAstError(error)) return error
    throw error
  }
  throw new Error('Expected an AstError')
}

const realManifest = loadRealManifest()

describe('SkillBinder', () => {
  it('binds required + optional for the standard layer and keeps sha256 metadata intact', () => {
    const role = realManifest.roles.find((candidate) => candidate.id === 'cco')
    expect(role).toBeDefined()
    if (role === undefined) return
    const skillIndex = new Map(realManifest.skills.map((skill) => [skill.id, skill]))

    const binding = bindSkills({ manifest: realManifest, roleId: 'cco' })
    expect(binding.roleId).toBe('cco')
    expect(binding.layer).toBe('standard')

    const expectedAllowlist = [...new Set([...role.skills.required, ...role.skills.optional])]
    expect(binding.allowlist).toEqual(expectedAllowlist)
    expect(binding.declared.required).toEqual([...new Set(role.skills.required)])
    expect(binding.declared.optional).toEqual([...new Set(role.skills.optional)])

    expect(binding.skills).toHaveLength(expectedAllowlist.length)
    expect(binding.skills.some((skill) => skill.tier === 'required')).toBe(true)
    expect(binding.skills.some((skill) => skill.tier === 'optional')).toBe(true)
    expect(binding.skills.every((skill) => skill.tier !== 'harness_specific')).toBe(true)

    for (const skill of binding.skills) {
      expect(skill.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(skill.sha256).toBe(skillIndex.get(skill.id)?.sha256)
      expect(skill.name.length).toBeGreaterThan(0)
      expect(skill.path).toBe(`skills/${skill.id}/SKILL.md`)
      expect(skill.bytes).toBeGreaterThan(0)
      expect(binding.allowlist).toContain(skill.id)
    }

    expect(binding.skillRefs).toEqual(binding.skills.map((skill) => ({ skill_id: skill.id, sha256: skill.sha256 })))

    // No leakage from another role's allowlist.
    const governorRequired = realManifest.roles.find((candidate) => candidate.id === 'governor')?.skills.required ?? []
    expect(governorRequired).toContain('independent-assurance-gate')
    expect(binding.allowlist).not.toContain('independent-assurance-gate')
  })

  it('selects core, standard and full layers from required / optional / harness_specific', () => {
    const role = realManifest.roles.find((candidate) => candidate.id === 'cco')
    expect(role).toBeDefined()
    if (role === undefined) return

    const core = bindSkills({ manifest: realManifest, roleId: 'cco', layer: 'core' })
    expect(core.allowlist).toEqual([...new Set(role.skills.required)])
    expect(core.skills.every((skill) => skill.tier === 'required')).toBe(true)

    const standard = bindSkills({ manifest: realManifest, roleId: 'cco', layer: 'standard' })
    expect(standard.allowlist).toEqual([...new Set([...role.skills.required, ...role.skills.optional])])

    const full = bindSkills({ manifest: realManifest, roleId: 'cco', layer: 'full' })
    expect(full.allowlist).toEqual([...new Set([...role.skills.required, ...role.skills.optional, ...role.skills.harness_specific])])
    expect(full.skills.filter((skill) => skill.tier === 'harness_specific')).toHaveLength(new Set(role.skills.harness_specific).size)
    expect(full.allowlist.length).toBeGreaterThan(standard.allowlist.length)
    expect(full.allowlist.length).toBeGreaterThan(core.allowlist.length)
  })

  it('annotates recommended_external skills without failing when they are absent', () => {
    const ceo = realManifest.roles.find((candidate) => candidate.id === 'ceo')
    expect(ceo).toBeDefined()
    if (ceo === undefined) return
    expect(ceo.skills.recommended_external).toContain('planning-with-files')
    expect(realManifest.skills.some((skill) => skill.id === 'planning-with-files')).toBe(false)

    const binding = bindSkills({ manifest: realManifest, roleId: 'ceo', layer: 'full' })
    const external = binding.recommendedExternal.find((skill) => skill.id === 'planning-with-files')
    expect(external).toEqual({ id: 'planning-with-files', available: false, sha256: null })
    expect(binding.allowlist).not.toContain('planning-with-files')
    expect(binding.declared.recommended_external).toContain('planning-with-files')
  })

  it('throws AST_SKILL_MISSING when a required skill reference is absent from the manifest', () => {
    const broken = cloneManifest()
    const cco = broken.roles.find((candidate) => candidate.id === 'cco')
    expect(cco).toBeDefined()
    if (cco === undefined) return
    cco.skills.required.push('ghost-skill')

    const error = captureAstError(() => bindSkills({ manifest: broken, roleId: 'cco' }))
    expect(error.code).toBe(AST_ERROR_CODES.AST_SKILL_MISSING)
    expect(error.details).toMatchObject({ role: 'cco', skill: 'ghost-skill', tier: 'required' })
  })

  it('throws AST_UNKNOWN_ROLE for an unknown role', () => {
    const error = captureAstError(() => bindSkills({ manifest: realManifest, roleId: 'wizard' }))
    expect(error.code).toBe(AST_ERROR_CODES.AST_UNKNOWN_ROLE)
    expect(error.details).toMatchObject({ role: 'wizard' })
  })

  it('rejects cross-role skill access via assertSkillAllowed', () => {
    const allowed = assertSkillAllowed(realManifest, 'cco', 'copy-editing')
    expect(allowed.sha256).toBe(realManifest.skills.find((skill) => skill.id === 'copy-editing')?.sha256)

    const denied = captureAstError(() => assertSkillAllowed(realManifest, 'cco', 'independent-assurance-gate'))
    expect(denied.code).toBe(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
    expect(denied.details).toMatchObject({ role: 'cco', skill: 'independent-assurance-gate' })

    const unknownRole = captureAstError(() => assertSkillAllowed(realManifest, 'wizard', 'copy-editing'))
    expect(unknownRole.code).toBe(AST_ERROR_CODES.AST_UNKNOWN_ROLE)
  })

  it('treats an uninstalled recommended_external skill as missing when explicitly asserted', () => {
    const error = captureAstError(() => assertSkillAllowed(realManifest, 'ceo', 'planning-with-files'))
    expect(error.code).toBe(AST_ERROR_CODES.AST_SKILL_MISSING)
    expect(error.details).toMatchObject({ role: 'ceo', skill: 'planning-with-files' })
  })
})
