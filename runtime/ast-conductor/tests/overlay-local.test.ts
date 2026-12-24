import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  applyOverlay,
  hashFileContent,
  isAstError,
  loadEffectiveManifest,
  serializeRuntimeManifest,
  validateRuntimeManifest,
} from '@ast/contracts'
import { SYNTHETIC_COMMIT, buildSyntheticManifest } from './contract/helpers.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempAstDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'ast-overlay-local-'))
  tempDirs.push(root)
  return join(root, '.ast')
}

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function projectConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    contract: { source: 'agi-super-team', ref: SYNTHETIC_COMMIT },
    execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
    ...extra,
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

function writeLocalRoleAndSkill(astDir: string): void {
  const roleFiles: Record<string, string> = {
    'IDENTITY.md': '# Local Echo\n\nEcho local project tasks.\n',
    'SOUL.md': '# Soul\n\nBe explicit.\n',
    'MEMORY.md': '# Memory\n\nProject-local only.\n',
    'TOOLS.md': '# Tools\n\nUse allowlisted tools only.\n',
    'role.json': JSON.stringify({
      name: 'Local Echo',
      focus: 'Echo local project tasks with a short recap.',
      trigger: 'Use when local echo behavior is needed.',
      outputs: ['Local echo summary'],
      boundary: 'Project overlay work only; canonical policy still applies.',
      doNotUseWhen: 'Canonical AGI decisions.',
    }),
  }
  for (const [name, content] of Object.entries(roleFiles)) {
    writeFile(join(astDir, 'roles', 'local-echo', name), content)
  }
  const skillContent =
    '---\nname: local-echo-skill\ndescription: Use when a local echo skill is needed for overlay checks.\n---\n\n# Local Echo Skill\n\nLOCAL_ECHO_MARKER\n'
  writeFile(join(astDir, 'skills', 'local-echo-skill', 'SKILL.md'), skillContent)
}

describe('.ast overlay local roles and skills', () => {
  it('loads a local role (4 md docs + role.json) and a namespaced local skill without mutating canonical', () => {
    const astDir = tempAstDir()
    writeLocalRoleAndSkill(astDir)
    writeFile(
      join(astDir, 'config.json'),
      JSON.stringify(
        projectConfig({
          roles: { extra: ['.ast/roles/local-echo'] },
          skills: {
            extraRoots: ['.ast/skills'],
            bindings: {
              ceo: ['project:local-echo-skill'],
              'project:local-echo': ['project:local-echo-skill'],
            },
          },
        }),
        null,
        2,
      ),
    )

    const base = buildSyntheticManifest()
    const snapshot = serializeRuntimeManifest(base)
    const effective = loadEffectiveManifest(base, astDir)
    validateRuntimeManifest(effective)

    expect(serializeRuntimeManifest(base)).toBe(snapshot)

    const localRole = effective.roles.find((role) => role.id === 'project:local-echo')
    expect(localRole).toMatchObject({
      origin: 'project',
      path: '.ast/roles/local-echo',
      name: 'Local Echo',
      focus: 'Echo local project tasks with a short recap.',
      trigger: 'Use when local echo behavior is needed.',
      outputs: ['Local echo summary'],
      boundary: 'Project overlay work only; canonical policy still applies.',
      do_not_use_when: 'Canonical AGI decisions.',
    })
    expect(localRole?.source_files?.map((file) => file.path)).toEqual([
      '.ast/roles/local-echo/IDENTITY.md',
      '.ast/roles/local-echo/MEMORY.md',
      '.ast/roles/local-echo/SOUL.md',
      '.ast/roles/local-echo/TOOLS.md',
      '.ast/roles/local-echo/role.json',
    ])
    expect(localRole?.skills.optional).toEqual(['project:local-echo-skill'])

    const skillPath = '.ast/skills/local-echo-skill/SKILL.md'
    const localSkill = effective.skills.find((skill) => skill.id === 'project:local-echo-skill')
    expect(localSkill).toMatchObject({
      origin: 'project',
      name: 'local-echo-skill',
      path: skillPath,
    })
    expect(localSkill?.description.length).toBeLessThanOrEqual(180)
    expect(localSkill?.sha256).toBe(
      hashFileContent(
        skillPath,
        '---\nname: local-echo-skill\ndescription: Use when a local echo skill is needed for overlay checks.\n---\n\n# Local Echo Skill\n\nLOCAL_ECHO_MARKER\n',
      ),
    )

    // Canonical role keeps its required skills and only gains the namespaced local skill.
    const ceo = effective.roles.find((role) => role.id === 'ceo')
    expect(ceo?.origin).toBe('canonical')
    expect(ceo?.skills.required).toEqual(['alpha'])
    expect(ceo?.skills.optional).toEqual(['project:local-echo-skill'])

    expect(effective.overlay).toMatchObject({
      namespace: 'project',
      added_roles: ['project:local-echo'],
      added_skills: ['project:local-echo-skill'],
    })
    expect(effective.contract_hash).not.toBe(base.contract_hash)
  })

  it('rejects a local role metadata schema violation and unsafe skill path', () => {
    const base = buildSyntheticManifest()
    const astDir = tempAstDir()
    writeFile(
      join(astDir, 'roles', 'bad-role', 'role.json'),
      JSON.stringify({ outputs: [] }),
    )
    expectAstCode(() => loadEffectiveManifest(base, astDir), AST_ERROR_CODES.AST_SCHEMA_INVALID)

    expectAstCode(
      () =>
        applyOverlay(base, {
          roles: [{ id: 'bad-role', files: { 'role.json': JSON.stringify({ outputs: [] }) } }],
        }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          skills: [{ id: 'bad-skill', path: 'outside/SKILL.md', content: '---\nname: x\ndescription: y\n---\n' }],
        }),
      AST_ERROR_CODES.AST_OVERLAY_INVALID,
    )
    expectAstCode(
      () =>
        applyOverlay(base, {
          namespace: 'project',
          skills: [{ id: 'local:wrong-namespace', content: '---\nname: x\ndescription: y\n---\n' }],
        }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )
  })

  it('cannot shadow canonical ids; local entries stay namespaced and distinct', () => {
    const astDir = tempAstDir()
    writeFile(join(astDir, 'roles', 'ceo', 'IDENTITY.md'), '# Overlay CEO\n\nLocal shadow attempt.\n')
    writeFile(
      join(astDir, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Use when testing local shadow attempts.\n---\n\n# Local Alpha\n',
    )
    writeFile(
      join(astDir, 'config.json'),
      JSON.stringify(
        projectConfig({
          roles: { extra: ['.ast/roles/ceo'] },
          skills: { extraRoots: ['.ast/skills'], bindings: { ceo: ['project:alpha'] } },
        }),
        null,
        2,
      ),
    )

    const base = buildSyntheticManifest()
    const effective = loadEffectiveManifest(base, astDir)
    validateRuntimeManifest(effective)

    // Canonical ceo/alpha remain intact under their canonical ids.
    const canonicalCeo = effective.roles.find((role) => role.id === 'ceo')
    expect(canonicalCeo?.name).toBe('CEO')
    expect(canonicalCeo?.origin).toBe('canonical')
    const canonicalAlpha = effective.skills.find((skill) => skill.id === 'alpha')
    const baseAlpha = base.skills.find((skill) => skill.id === 'alpha')
    expect(canonicalAlpha).toEqual(baseAlpha)

    // The overlay entries are namespaced and never replace the canonical ones.
    expect(effective.roles.find((role) => role.id === 'project:ceo')?.name).toBe('Overlay CEO')
    expect(effective.skills.find((skill) => skill.id === 'project:alpha')?.path).toBe('.ast/skills/alpha/SKILL.md')
    expect(canonicalCeo?.skills.optional).toEqual(['project:alpha'])
  })

  it('allows tightening policy from .ast/config.json and rejects widening with AST_POLICY_DENIED', () => {
    const astDir = tempAstDir()
    const base = buildSyntheticManifest()

    writeFile(join(astDir, 'config.json'), JSON.stringify(projectConfig({ policy: { maxDepth: 3 } })))
    expectAstCode(() => loadEffectiveManifest(base, astDir), AST_ERROR_CODES.AST_POLICY_DENIED)

    writeFile(join(astDir, 'config.json'), JSON.stringify(projectConfig({ policy: { allowUndeclaredTools: true } })))
    expectAstCode(() => loadEffectiveManifest(base, astDir), AST_ERROR_CODES.AST_POLICY_DENIED)

    writeFile(
      join(astDir, 'config.json'),
      JSON.stringify(
        projectConfig({
          policy: {
            preset: 'strict',
            humanApprovalRequired: ['custom-action'],
            maxConcurrentChildren: 1,
          },
        }),
      ),
    )
    const effective = loadEffectiveManifest(base, astDir)
    expect(effective.policy.preset).toBe('strict')
    expect(effective.policy.maxDepth).toBe(2)
    expect(effective.policy.maxConcurrentChildren).toBe(1)
    expect(effective.policy.humanApprovalRequired).toEqual(
      expect.arrayContaining(['publish', 'deploy', 'payment', 'live-trade', 'custom-action']),
    )
    expect(effective.overlay?.policy).toMatchObject({
      preset_before: 'standard',
      preset_after: 'strict',
    })
  })
})
