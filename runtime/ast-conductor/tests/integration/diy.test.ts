import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  parseSkillFrontmatter,
  serializeRuntimeManifest,
  validateDiyPlugin,
  validateProjectConfig,
  validateRuntimeManifest,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  createRoleSkillProvider,
  toDshSkillName,
} from '../../packages/runtime-dsh/src/skill-provider.js'
import {
  DIY_PLUGIN_MANIFEST,
  createDiyPolicyHook,
  createDiySkillProvider,
} from '../../examples/diy-plugin/src/index.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const repoRoot = resolve(packageRoot, '..', '..')
const exampleWorkspace = join(packageRoot, 'examples', 'project-overlay')
const exampleOverlayDir = join(exampleWorkspace, '.ast')
const diyPluginDir = join(packageRoot, 'examples', 'diy-plugin')
const manifestPath = join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')

const baseManifest = validateRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown)

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempAstDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'ast-diy-overlay-'))
  tempDirs.push(root)
  const astDir = join(root, '.ast')
  mkdirSync(astDir, { recursive: true })
  return astDir
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function projectConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    contract: { source: 'agi-super-team', ref: baseManifest.source.commit },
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

async function expectAstCodeAsync(action: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await action()
  } catch (error) {
    expect(isAstError(error), error instanceof Error ? error.message : String(error)).toBe(true)
    if (isAstError(error)) expect(error.code).toBe(code)
    return
  }
  throw new Error(`Expected ${code}, but no error was thrown`)
}

describe('examples/project-overlay DIY local role + skill', () => {
  it('loads the overlay without modifying canonical source', () => {
    const config = validateProjectConfig(
      JSON.parse(readFileSync(join(exampleOverlayDir, 'config.json'), 'utf8')) as unknown,
    )
    expect(config.contract.ref).toBe(baseManifest.source.commit)

    const snapshot = serializeRuntimeManifest(baseManifest)
    const effective = loadEffectiveManifest(baseManifest, exampleOverlayDir)
    validateRuntimeManifest(effective)

    // The canonical manifest object is never mutated.
    expect(serializeRuntimeManifest(baseManifest)).toBe(snapshot)
    expect(effective).not.toBe(baseManifest)
    expect(effective.contract_hash).not.toBe(baseManifest.contract_hash)

    const localRole = effective.roles.find((role) => role.id === 'project:local-echo')
    expect(localRole).toMatchObject({
      origin: 'project',
      path: '.ast/roles/local-echo',
      name: 'Local Echo',
    })
    expect(localRole?.source_files?.map((file) => file.path)).toEqual([
      '.ast/roles/local-echo/IDENTITY.md',
      '.ast/roles/local-echo/MEMORY.md',
      '.ast/roles/local-echo/SOUL.md',
      '.ast/roles/local-echo/TOOLS.md',
      '.ast/roles/local-echo/role.json',
    ])

    const skillPath = '.ast/skills/local-echo-skill/SKILL.md'
    const skillSource = readFileSync(join(exampleOverlayDir, 'skills', 'local-echo-skill', 'SKILL.md'), 'utf8')
    const localSkill = effective.skills.find((skill) => skill.id === 'project:local-echo-skill')
    expect(localSkill).toMatchObject({
      origin: 'project',
      path: skillPath,
      name: 'local-echo-skill',
      sha256: hashFileContent(skillPath, skillSource),
    })
    expect(localSkill?.description.length).toBeLessThanOrEqual(180)
    expect(localSkill?.description).toMatch(/\b(use|when|for)\b|适用|用于|触发/i)
    const frontmatter = parseSkillFrontmatter(skillSource)
    expect(frontmatter.name).toBe('local-echo-skill')
    expect(skillSource).not.toMatch(/\/Users\/|\/home\//)

    expect(effective.roles).toHaveLength(baseManifest.roles.length + 1)
    expect(effective.skills).toHaveLength(baseManifest.skills.length + 1)
    expect(effective.roles.some((role) => role.id === 'local-echo')).toBe(false)
    expect(effective.overlay).toMatchObject({
      namespace: 'project',
      base_contract_hash: baseManifest.contract_hash,
      added_roles: ['project:local-echo'],
      added_skills: ['project:local-echo-skill'],
    })

    // Canonical skills and canonical required bindings stay canonical.
    const canonicalSkill = effective.skills.find((skill) => skill.id === 'copy-editing')
    expect(canonicalSkill).toEqual(baseManifest.skills.find((skill) => skill.id === 'copy-editing'))
    const ceo = effective.roles.find((role) => role.id === 'ceo')
    expect(ceo?.origin).toBe('canonical')
    expect(ceo?.name).toBe('CEO (Elon Musk)')
    expect(ceo?.skills.required).toEqual(
      baseManifest.roles.find((role) => role.id === 'ceo')?.skills.required,
    )
    expect(ceo?.skills.optional).toContain('project:local-echo-skill')
  })

  it('makes the local skill visible only to allowlisted roles via the dsh skill provider', async () => {
    const effective = loadEffectiveManifest(baseManifest, exampleOverlayDir)
    const dshName = toDshSkillName('project:local-echo-skill')
    expect(dshName).toBe('project-local-echo-skill')

    const localRoleProvider = createRoleSkillProvider({
      manifest: effective,
      role: 'project:local-echo',
      projectRoot: exampleWorkspace,
      agiRoot: repoRoot,
    })
    const localCatalog = await localRoleProvider.list()
    expect(localCatalog.map((candidate) => candidate.name)).toContain(dshName)
    expect(localCatalog.find((candidate) => candidate.name === dshName)?.locator).toMatchObject({
      skill_id: 'project:local-echo-skill',
      path: '.ast/skills/local-echo-skill/SKILL.md',
      origin: 'project',
    })
    const loadedSkill = await localRoleProvider.get(dshName)
    expect(loadedSkill?.content).toContain('Request summary')
    expect(loadedSkill?.metadata).toMatchObject({
      skill_id: 'project:local-echo-skill',
      origin: 'project',
    })
    await expectAstCodeAsync(
      () => localRoleProvider.get('copy-editing'),
      AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED,
    )

    // ceo is allowlisted for the local skill; cto is not.
    const ceoProvider = createRoleSkillProvider({
      manifest: effective,
      role: 'ceo',
      projectRoot: exampleWorkspace,
      agiRoot: repoRoot,
    })
    expect((await ceoProvider.list()).map((candidate) => candidate.name)).toContain(dshName)

    const ctoProvider = createRoleSkillProvider({
      manifest: effective,
      role: 'cto',
      projectRoot: exampleWorkspace,
      agiRoot: repoRoot,
    })
    const ctoNames = (await ctoProvider.list()).map((candidate) => candidate.name)
    expect(ctoNames).not.toContain(dshName)
    await expectAstCodeAsync(() => ctoProvider.get(dshName), AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)

    // Unknown roles fail loud instead of exposing a local skill.
    expectAstCode(
      () =>
        createRoleSkillProvider({
          manifest: effective,
          role: 'project:unknown-role',
          projectRoot: exampleWorkspace,
          agiRoot: repoRoot,
        }),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )
    expect(effective.roles.find((role) => role.id === 'project:unknown-role')).toBeUndefined()
  })

  it('rejects policy widening from an overlay while keeping canonical policy intact', () => {
    const astDir = tempAstDir()
    writeJson(join(astDir, 'config.json'), projectConfig({ policy: { maxDepth: 3 } }))
    expectAstCode(() => loadEffectiveManifest(baseManifest, astDir), AST_ERROR_CODES.AST_POLICY_DENIED)

    writeJson(join(astDir, 'config.json'), projectConfig({ policy: { allowUndeclaredTools: true } }))
    expectAstCode(() => loadEffectiveManifest(baseManifest, astDir), AST_ERROR_CODES.AST_POLICY_DENIED)

    // Local files cannot shadow canonical ids: a same-named folder becomes namespaced.
    writeJson(join(astDir, 'config.json'), projectConfig())
    mkdirSync(join(astDir, 'skills', 'copy-editing'), { recursive: true })
    writeFileSync(
      join(astDir, 'skills', 'copy-editing', 'SKILL.md'),
      '---\nname: copy-editing\ndescription: Use when a local shadow attempt is tested.\n---\n\n# Local Copy Editing\n',
      'utf8',
    )
    const effective = loadEffectiveManifest(baseManifest, astDir)
    expect(effective.skills.find((skill) => skill.id === 'copy-editing')).toEqual(
      baseManifest.skills.find((skill) => skill.id === 'copy-editing'),
    )
    expect(effective.skills.find((skill) => skill.id === 'project:copy-editing')?.path).toBe(
      '.ast/skills/copy-editing/SKILL.md',
    )
  })
})

describe('examples/diy-plugin template', () => {
  it('exports a valid namespaced manifest and tightens policy decisions only', () => {
    const manifest = validateDiyPlugin(DIY_PLUGIN_MANIFEST)
    expect(manifest).toMatchObject({
      id: 'project:diy-policy-example',
      kind: 'policy',
      version: '0.1.0',
      entry: 'src/index.ts',
    })
    expect(existsSync(join(diyPluginDir, manifest.entry))).toBe(true)
    expect(manifest.permissions).toMatchObject({ network: false, filesystem: 'none' })

    expectAstCode(
      () => validateDiyPlugin({ ...DIY_PLUGIN_MANIFEST, id: 'diy-no-namespace' }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )

    const hook = createDiyPolicyHook({
      rules: [
        {
          id: 'project:deny-deploy',
          action: 'tool',
          target: 'deploy',
          decision: 'deny',
          reason: 'Deploy requires explicit human approval.',
        },
        {
          id: 'project:ask-payment',
          action: 'tool',
          target: 'payment',
          decision: 'ask',
          reason: 'Payment needs approval.',
        },
        {
          id: 'project:ask-tools',
          action: 'tool',
          target: '*',
          decision: 'ask',
          reason: 'Unknown tool use asks first.',
        },
      ],
    })
    expect(hook.manifest.id).toBe('project:diy-policy-example')
    expect(hook.listRules()).toHaveLength(3)
    expect(hook.evaluate({ role: 'ceo', action: 'tool', target: 'deploy' })).toMatchObject({
      decision: 'deny',
      ruleId: 'project:deny-deploy',
    })
    expect(hook.evaluate({ role: 'ceo', action: 'tool', target: 'payment' })).toMatchObject({
      decision: 'ask',
      ruleId: 'project:ask-payment',
    })
    expect(hook.evaluate({ role: 'ceo', action: 'skill', target: 'any' })).toMatchObject({
      decision: 'allow',
      ruleId: null,
    })

    expectAstCode(
      () =>
        createDiyPolicyHook({
          rules: [
            {
              id: 'not-namespaced',
              action: 'tool',
              target: 'deploy',
              decision: 'deny',
              reason: 'Invalid id.',
            },
          ],
        }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )
    expectAstCode(
      () =>
        createDiyPolicyHook({
          rules: [
            {
              id: 'project:allow-everything',
              action: 'tool',
              target: '*',
              decision: 'allow',
              reason: 'Widening is forbidden.',
            } as unknown as never,
          ],
        }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
  })

  it('ships a namespaced skill provider skeleton with validation guardrails', async () => {
    const provider = createDiySkillProvider([
      {
        id: 'project:diy-skill',
        name: 'DIY Skill',
        description: 'Use when testing a namespaced DIY skill provider.',
        content: '# DIY Skill\n\nBody.',
      },
    ])
    expect(provider.manifest.kind).toBe('skill_provider')
    expect((await provider.list()).map((skill) => skill.id)).toEqual(['project:diy-skill'])
    expect(await provider.load('project:diy-skill')).toMatchObject({ name: 'DIY Skill' })
    await expectAstCodeAsync(() => provider.load('project:missing'), AST_ERROR_CODES.AST_SKILL_MISSING)

    expectAstCode(
      () =>
        createDiySkillProvider([
          { id: 'copy-editing', name: 'Canonical Shadow', description: 'Use when shadowing.', content: '# X' },
        ]),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )
    expectAstCode(
      () =>
        createDiySkillProvider([
          { id: 'project:dup', name: 'A', description: 'Use when a.', content: '# A' },
          { id: 'project:dup', name: 'B', description: 'Use when b.', content: '# B' },
        ]),
      AST_ERROR_CODES.AST_DUPLICATE_ID,
    )
  })

  it('documents DIY steps and guardrails in README', () => {
    const readme = readFileSync(join(diyPluginDir, 'README.md'), 'utf8')
    expect(readme).toContain('validateDiyPlugin')
    expect(readme).toContain('project:<name>')
    expect(readme).toContain('ExecutorAdapter')
    expect(readme.toLowerCase()).toContain('capabilities')
  })
})
