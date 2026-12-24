import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  applyOverlay,
  hashFileContent,
  isAstError,
  loadEffectiveManifest,
  serializeRuntimeManifest,
  validateRuntimeManifest,
  type OverlayInput,
} from '@ast/contracts'
import { SYNTHETIC_COMMIT, buildSyntheticManifest } from './helpers.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function baseConfig(policy?: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    contract: { source: 'agi-super-team', ref: SYNTHETIC_COMMIT },
    execution: { executor: 'dsh', profile: 'ast-team', workspace: '.' },
    ...(policy !== undefined ? { policy } : {}),
    ...extra,
  }
}

function fullOverlay(): OverlayInput {
  return {
    namespace: 'project',
    config: baseConfig(
      { preset: 'strict', humanApprovalRequired: ['custom-action'], maxConcurrentChildren: 1 },
      {
        kit: 'solo',
        roles: { extra: ['.ast/roles/custom-role'] },
        skills: {
          extraRoots: ['.ast/skills'],
          bindings: { ceo: ['alpha', 'project:local-skill'], 'project:custom-role': ['beta', 'alpha'] },
        },
        memory: { l3Path: '.ast/memory/ast.sqlite', knowledgeRoots: ['../MyVault'] },
        ui: { panels: ['org', 'skills'] },
      },
    ),
    roles: [
      {
        id: 'custom-role',
        files: {
          'IDENTITY.md': '# Custom Role\n\nHandles project-specific tasks for the team.\n',
          'SOUL.md': '# SOUL (not parsed)\n\nBe careful.\n',
          'role.json': JSON.stringify({
            name: 'Custom Role',
            focus: 'Handles project-specific tasks.',
            trigger: 'Use for project-specific tasks.',
            outputs: ['Task result'],
            boundary: 'Project only.',
            doNotUseWhen: 'Canonical tasks.',
          }),
        },
      },
    ],
    skills: [
      {
        id: 'local-skill',
        content: '---\nname: Local Skill\ndescription: Local description\n---\n\n# Local\n',
      },
    ],
  }
}

function expectAstCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(isAstError(error), error instanceof Error ? error.message : String(error)).toBe(true)
    if (isAstError(error)) expect(error.code).toBe(code)
    return
  }
  throw new Error(`Expected ${code}, but no error was thrown`)
}

describe('.ast overlay merge', () => {
  it('adds namespaced roles/skills, binds them, and tightens policy without mutating base', () => {
    const base = buildSyntheticManifest()
    const baseSnapshot = serializeRuntimeManifest(base)
    const effective = applyOverlay(base, fullOverlay())
    validateRuntimeManifest(effective)

    expect(serializeRuntimeManifest(base)).toBe(baseSnapshot)
    expect(effective).not.toBe(base)
    expect(effective.contract_hash).not.toBe(base.contract_hash)

    expect(effective.roles).toHaveLength(5)
    const custom = effective.roles.find((role) => role.id === 'project:custom-role')
    expect(custom).toBeDefined()
    expect(custom?.origin).toBe('project')
    expect(custom?.path).toBe('.ast/roles/custom-role')
    expect(custom?.name).toBe('Custom Role')
    expect(custom?.source_files?.map((file) => file.path)).toEqual([
      '.ast/roles/custom-role/IDENTITY.md',
      '.ast/roles/custom-role/SOUL.md',
      '.ast/roles/custom-role/role.json',
    ])
    expect(custom?.skills.optional).toEqual(['beta', 'alpha'])

    expect(effective.skills).toHaveLength(3)
    const localSkill = effective.skills.find((skill) => skill.id === 'project:local-skill')
    expect(localSkill).toMatchObject({
      name: 'Local Skill',
      description: 'Local description',
      path: '.ast/skills/local-skill/SKILL.md',
      origin: 'project',
      sha256: hashFileContent(
        '.ast/skills/local-skill/SKILL.md',
        '---\nname: Local Skill\ndescription: Local description\n---\n\n# Local\n',
      ),
    })

    // Canonical role keeps required skills and only gains the namespaced local skill.
    const ceo = effective.roles.find((role) => role.id === 'ceo')!
    expect(ceo.skills.required).toEqual(['alpha'])
    expect(ceo.skills.optional).toEqual(['project:local-skill'])

    // Policy tightened: strict preset + extra approval, concurrency lowered.
    expect(effective.policy.preset).toBe('strict')
    expect(effective.policy.maxConcurrentChildren).toBe(1)
    expect(effective.policy.maxDepth).toBe(2)
    expect(effective.policy.allowUndeclaredTools).toBe(false)
    for (const action of ['publish', 'deploy', 'payment', 'live-trade', 'external-message', 'custom-action']) {
      expect(effective.policy.humanApprovalRequired).toContain(action)
    }

    expect(effective.overlay).toMatchObject({
      namespace: 'project',
      base_contract_hash: base.contract_hash,
      base_skill_count: 2,
      added_roles: ['project:custom-role'],
      added_skills: ['project:local-skill'],
      policy: { preset_before: 'standard', preset_after: 'strict' },
    })
    expect(effective.overlay?.policy.approvals_added).toEqual(
      expect.arrayContaining(['external-message', 'destructive-fs', 'credential-access', 'custom-action']),
    )
    expect(effective.roster.count).toBe(5)
    expect(effective.inventory.roles).toBe(5)
    expect(effective.inventory.skills).toBe(3)
    expect(effective.sources.policy_hash).not.toBe(base.sources.policy_hash)

    // Deterministic repeated application.
    expect(serializeRuntimeManifest(applyOverlay(base, fullOverlay()))).toBe(serializeRuntimeManifest(effective))
  })

  it('rejects policy widening (downgrade, tool allowance, depth/concurrency) and schema hacks', () => {
    const strictBase = buildSyntheticManifest({ policyPreset: 'strict' })
    expect(strictBase.policy.preset).toBe('strict')
    expectAstCode(
      () => applyOverlay(strictBase, { config: baseConfig({ preset: 'standard' }) }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )

    const base = buildSyntheticManifest()
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig({ allowUndeclaredTools: true }) }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig({ maxDepth: 3 }) }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig({ maxConcurrentChildren: 3 }) }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig({ removeApprovals: ['publish'] }) }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )

    // Approval lists are additive: listing a subset never drops the floor.
    const additive = applyOverlay(base, {
      config: baseConfig({ humanApprovalRequired: ['publish', 'extra-action'] }),
    })
    for (const action of ['publish', 'deploy', 'payment', 'live-trade', 'extra-action']) {
      expect(additive.policy.humanApprovalRequired).toContain(action)
    }
    expect(additive.overlay?.policy.approvals_added).toEqual(['extra-action'])
  })

  it('enforces namespaces and rejects duplicate ids and collisions', () => {
    const base = buildSyntheticManifest()
    expectAstCode(
      () =>
        applyOverlay(base, {
          namespace: 'project',
          roles: [{ id: 'local:wrong', files: { 'IDENTITY.md': '# Wrong\n' } }],
        }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          namespace: 'project',
          skills: [{ id: 'local:wrong', content: '---\nname: x\ndescription: y\n---\n' }],
        }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )

    const localNs = applyOverlay(base, {
      namespace: 'local',
      roles: [{ id: 'helper', files: { 'IDENTITY.md': '# Helper\n\nLocal helper role.\n' } }],
      skills: [{ id: 'helper-skill', content: '---\nname: Helper\ndescription: Helper skill\n---\n' }],
    })
    expect(localNs.roles.some((role) => role.id === 'local:helper' && role.origin === 'local')).toBe(true)
    expect(localNs.skills.some((skill) => skill.id === 'local:helper-skill' && skill.origin === 'local')).toBe(true)

    const overlay = fullOverlay()
    const first = applyOverlay(base, overlay)
    expectAstCode(() => applyOverlay(first, overlay), AST_ERROR_CODES.AST_DUPLICATE_ID)

    const oneDup = applyOverlay(base, {
      roles: [{ id: 'project:dup', files: { 'IDENTITY.md': '# A\n' } }],
    })
    expectAstCode(
      () => applyOverlay(oneDup, { roles: [{ id: 'dup', files: { 'IDENTITY.md': '# B\n' } }] }),
      AST_ERROR_CODES.AST_DUPLICATE_ID,
    )
  })

  it('restricts bindings and validates local role/skill shapes', () => {
    const base = buildSyntheticManifest()

    // Canonical role cannot be widened to another canonical skill.
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig(undefined, { skills: { extraRoots: [], bindings: { ceo: ['beta'] } } }) }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          config: baseConfig(undefined, { skills: { extraRoots: [], bindings: { ceo: ['missing-skill'] } } }),
        }),
      AST_ERROR_CODES.AST_SKILL_MISSING,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          config: baseConfig(undefined, { skills: { extraRoots: [], bindings: { ghost: ['alpha'] } } }),
        }),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )
    expectAstCode(
      () => applyOverlay(base, { config: baseConfig(undefined, { kit: 'missing-kit' }) }),
      AST_ERROR_CODES.AST_KIT_INVALID,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          config: baseConfig(undefined, { roles: { extra: ['.ast/roles/undeclared'] } }),
        }),
      AST_ERROR_CODES.AST_OVERLAY_INVALID,
    )

    expectAstCode(
      () =>
        applyOverlay(base, {
          roles: [{ id: 'bad-role', files: { 'role.json': JSON.stringify({ outputs: [] }) } }],
        }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    expectAstCode(() => applyOverlay(base, { roles: [{ id: 'empty-role', files: {} }] }), AST_ERROR_CODES.AST_OVERLAY_INVALID)
    expectAstCode(
      () =>
        applyOverlay(base, {
          skills: [{ id: 'bad-path', path: 'outside/SKILL.md', content: '---\nname: x\ndescription: y\n---\n' }],
        }),
      AST_ERROR_CODES.AST_OVERLAY_INVALID,
    )
  })

  it('reads a real .ast directory and merges it into the effective manifest', () => {
    const astDir = mkdtempSync(join(tmpdir(), 'ast-overlay-'))
    tempDirs.push(astDir)
    mkdirSync(join(astDir, 'roles', 'custom-role'), { recursive: true })
    mkdirSync(join(astDir, 'skills', 'local-skill'), { recursive: true })
    writeFileSync(
      join(astDir, 'config.json'),
      JSON.stringify(
        baseConfig(
          { preset: 'strict' },
          {
            roles: { extra: ['.ast/roles/custom-role'] },
            skills: { extraRoots: ['.ast/skills'], bindings: { ceo: ['project:local-skill'] } },
          },
        ),
        null,
        2,
      ),
      'utf8',
    )
    writeFileSync(join(astDir, 'roles', 'custom-role', 'IDENTITY.md'), '# Local Helper\n\nHelps with local tasks.\n', 'utf8')
    writeFileSync(
      join(astDir, 'skills', 'local-skill', 'SKILL.md'),
      '---\nname: Local Skill\ndescription: Local disk skill\n---\n\n# Local\n',
      'utf8',
    )

    const base = buildSyntheticManifest()
    const effective = loadEffectiveManifest(base, astDir)
    validateRuntimeManifest(effective)
    expect(effective.roles.some((role) => role.id === 'project:custom-role')).toBe(true)
    expect(effective.skills.find((skill) => skill.id === 'project:local-skill')?.description).toBe('Local disk skill')
    expect(effective.policy.preset).toBe('strict')
    expect(effective.roles.find((role) => role.id === 'ceo')?.skills.optional).toEqual(['project:local-skill'])
  })

  it('package root sanity: generated manifest path exists in this workspace', () => {
    expect(packageRoot.endsWith(join('runtime', 'ast-conductor'))).toBe(true)
  })
})
