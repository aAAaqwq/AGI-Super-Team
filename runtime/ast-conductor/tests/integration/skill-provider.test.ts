import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  isAstError,
  validateRuntimeManifest,
  type AstError,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  SKILL_PROVIDER_ISOLATION,
  SKILL_PROVIDER_NAME,
  buildAllowedSkills,
  createRoleSkillProvider,
  defaultAgiRoot,
  hashSkillContent,
  isSafeRelativePath,
  loadRuntimeManifest,
  resolveAgiRoot,
  toDshSkillName,
  type ManifestSkillEntry,
  type RoleSkillManifest,
  type SkillLoadEvent,
} from '../../packages/runtime-dsh/src/skill-provider.js'
// @ts-expect-error -- dsh loads the plain-ESM Cordis plugin without TS declarations
import * as rolePlugin from '../../packages/runtime-dsh/src/role-plugin.mjs'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const repoRoot = resolve(runtimeRoot, '..', '..')
const packageRoot = join(runtimeRoot, 'packages', 'runtime-dsh')
const realManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')) as unknown,
)

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-skill-provider-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

async function captureAstErrorAsync(fn: () => Promise<unknown>): Promise<AstError> {
  try {
    await fn()
  } catch (error) {
    if (isAstError(error)) return error
    throw error
  }
  throw new Error('Expected an AstError')
}

function roleConfig(manifest: RuntimeManifest, roleId: string) {
  const role = manifest.roles.find((candidate) => candidate.id === roleId)
  if (role === undefined) throw new Error(`missing role ${roleId}`)
  return {
    role: role.id,
    preset: `ast-${role.id}`,
    skills: {
      required: [...role.skills.required],
      optional: [...role.skills.optional],
      harnessSpecific: [...role.skills.harness_specific],
      recommendedExternal: [...role.skills.recommended_external],
    },
  }
}

function canonicalRoleIds(manifest: RuntimeManifest): string[] {
  return manifest.roles
    .filter((role) => role.origin === 'canonical')
    .map((role) => role.id)
    .sort()
}

/** Temp checkout mirroring `<agi>/runtime/ast-conductor/packages/contracts/generated/runtime-manifest.json`. */
function writeTempCheckout(skillId: string, content: string) {
  const agiRoot = tempRoot('ast-agi-')
  const skillPath = `skills/${skillId}/SKILL.md`
  mkdirSync(join(agiRoot, 'skills', skillId), { recursive: true })
  writeFileSync(join(agiRoot, skillPath), content, 'utf8')
  const manifestPath = join(
    agiRoot,
    'runtime',
    'ast-conductor',
    'packages',
    'contracts',
    'generated',
    'runtime-manifest.json',
  )
  mkdirSync(dirname(manifestPath), { recursive: true })
  const manifest: RoleSkillManifest = {
    skills: [
      {
        id: skillId,
        name: skillId,
        description: `Test skill ${skillId}`,
        path: skillPath,
        sha256: hashSkillContent(skillPath, content),
        bytes: Buffer.byteLength(content),
        origin: 'canonical',
      },
    ],
    roles: [
      {
        id: 'alpha',
        skills: {
          required: [skillId],
          optional: [],
          harness_specific: [],
          recommended_external: [],
        },
      },
    ],
  }
  writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
  return { agiRoot, manifestPath, manifest, skillPath }
}

function fakeSkillContext() {
  const providers: Array<{ name: string; list: Function; get: Function }> = []
  const ctx = {
    skills: {
      registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => unknown) {
        const control = { signal: new AbortController().signal, invalidate: () => {} }
        providers.push(create(control) as { name: string; list: Function; get: Function })
        return () => {}
      },
    },
  }
  return { ctx, providers }
}

describe('role-filtered skill provider core (T3.3)', () => {
  it('builds the canonical role whitelist from the manifest with no cross-role leakage', async () => {
    const roles = canonicalRoleIds(realManifest)
    expect(roles).toHaveLength(14)

    for (const roleId of roles) {
      const role = realManifest.roles.find((candidate) => candidate.id === roleId)
      expect(role).toBeDefined()
      if (role === undefined) continue
      const expectedIds = [
        ...new Set([
          ...role.skills.required,
          ...role.skills.optional,
          ...role.skills.harness_specific,
        ]),
      ].sort()
      const provider = createRoleSkillProvider({ manifest: realManifest, role: roleId })
      const catalog = await provider.list()
      const catalogIds = catalog.map((candidate) => candidate.locator.skill_id).sort()
      expect(catalogIds).toEqual(expectedIds)
      expect(provider.allowedSkills.map((skill) => skill.skill_id).sort()).toEqual(expectedIds)
      // recommended_external is never bound/exposed.
      for (const external of role.skills.recommended_external) {
        expect(catalogIds).not.toContain(external)
      }
    }

    const ceo = await createRoleSkillProvider({ manifest: realManifest, role: 'ceo' }).list()
    const governor = await createRoleSkillProvider({ manifest: realManifest, role: 'governor' }).list()
    const ceoNames = ceo.map((candidate) => candidate.name)
    const governorNames = governor.map((candidate) => candidate.name)

    expect(ceoNames).toContain('competitive-analysis')
    expect(ceoNames).not.toContain('independent-assurance-gate')
    expect(governorNames).toContain('independent-assurance-gate')
    expect(governorNames).not.toContain('competitive-analysis')
    expect(ceoNames).toContain('verification-before-completion')
    expect(governorNames).toContain('verification-before-completion')

    const ceoSkill = ceo.find((candidate) => candidate.name === 'competitive-analysis')
    expect(ceoSkill?.description).toBe(
      realManifest.skills.find((skill) => skill.id === 'competitive-analysis')?.description,
    )
    expect(ceoSkill?.locator).toMatchObject({
      skill_id: 'competitive-analysis',
      path: 'skills/competitive-analysis/SKILL.md',
    })
    expect(ceoSkill).not.toHaveProperty('content')
  })

  it('rejects unauthorized and unknown skills fail-loud, and blocks config widening', async () => {
    const provider = createRoleSkillProvider({ manifest: realManifest, role: 'ceo' })

    const denied = await captureAstErrorAsync(() => provider.get('independent-assurance-gate'))
    expect(denied.code).toBe(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
    expect(denied.details).toMatchObject({ role: 'ceo', skill: 'independent-assurance-gate' })

    const unknown = await captureAstErrorAsync(() => provider.get('ghost-skill'))
    expect(unknown.code).toBe(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)

    const unknownRole = captureAstError(() => createRoleSkillProvider({ manifest: realManifest, role: 'wizard' }))
    expect(unknownRole.code).toBe(AST_ERROR_CODES.AST_UNKNOWN_ROLE)

    const missing = captureAstError(() =>
      buildAllowedSkills({
        manifest: realManifest,
        role: 'ceo',
        skills: { required: ['ghost-skill'], optional: [], harnessSpecific: [], recommendedExternal: [] },
      }),
    )
    expect(missing.code).toBe(AST_ERROR_CODES.AST_SKILL_MISSING)

    const widened = captureAstError(() =>
      buildAllowedSkills({
        manifest: realManifest,
        role: 'ceo',
        skills: {
          required: ['competitive-analysis', 'independent-assurance-gate'],
          optional: [],
          harnessSpecific: [],
          recommendedExternal: [],
        },
      }),
    )
    expect(widened.code).toBe(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)

    // A forged candidate locator cannot redirect the body read to another skill.
    const forged = await captureAstErrorAsync(() =>
      provider.get({ name: 'competitive-analysis', locator: { skill_id: 'independent-assurance-gate' } } as never),
    )
    expect(forged.code).toBe(AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
  })

  it('lists metadata lazily, reads SKILL.md on demand, verifies sha256, and rejects tampering', async () => {
    const content = '---\nname: demo-skill\ndescription: Demo skill\n---\n\n# Demo Skill\n\nDEMO_BODY_MARKER\n'
    const { agiRoot, manifest, manifestPath, skillPath } = writeTempCheckout('demo-skill', content)

    // AGI root is inferred from the manifest location when not supplied.
    expect(resolveAgiRoot({ manifestPath, env: {} })).toBe(agiRoot)

    let reads = 0
    const events: SkillLoadEvent[] = []
    const provider = createRoleSkillProvider({
      manifestPath,
      role: 'alpha',
      events,
      readFileImpl: async (path) => {
        reads += 1
        return readFileSync(path)
      },
    })

    const catalog = await provider.list()
    expect(reads).toBe(0)
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.name).toBe('demo-skill')
    expect(catalog[0]?.description).toBe('Test skill demo-skill')
    expect(catalog[0]).not.toHaveProperty('content')

    const definition = await provider.get(catalog[0]!)
    expect(reads).toBe(1)
    expect(definition?.name).toBe('demo-skill')
    expect(definition?.content).toContain('DEMO_BODY_MARKER')
    expect(definition?.content).not.toContain('name: demo-skill')
    expect(definition?.metadata).toMatchObject({ skill_id: 'demo-skill', sha256: manifest.skills[0]?.sha256 })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'skill.loaded',
      skill_id: 'demo-skill',
      sha256: manifest.skills[0]?.sha256,
      role: 'alpha',
    })
    expect(provider.events).toBe(events)

    // Tampering after creation must fail with AST_HASH_MISMATCH.
    writeFileSync(join(agiRoot, skillPath), `${content}\nTAMPER\n`, 'utf8')
    const tampered = await captureAstErrorAsync(() => provider.get('demo-skill'))
    expect(tampered.code).toBe(AST_ERROR_CODES.AST_HASH_MISMATCH)
    expect(tampered.details).toMatchObject({
      skill: 'demo-skill',
      expected: manifest.skills[0]?.sha256,
    })
    expect(events).toHaveLength(1)

    rmSync(join(agiRoot, skillPath))
    const missing = await captureAstErrorAsync(() => provider.get('demo-skill'))
    expect(missing.code).toBe(AST_ERROR_CODES.AST_SKILL_MISSING)
  })

  it('records load events with skill_id + sha256 through callback and events array', async () => {
    const events: SkillLoadEvent[] = []
    const callbacks: SkillLoadEvent[] = []
    const provider = createRoleSkillProvider({
      manifest: realManifest,
      role: 'ceo',
      preset: 'ast-ceo',
      events,
      onLoad: async (event) => {
        callbacks.push(event)
      },
    })

    const catalog = await provider.list()
    expect(events).toHaveLength(0)
    const skill = catalog.find((candidate) => candidate.name === 'competitive-analysis')
    expect(skill).toBeDefined()
    if (skill === undefined) return

    const definition = await provider.get(skill)
    const expectedSha = realManifest.skills.find((entry) => entry.id === 'competitive-analysis')?.sha256
    expect(expectedSha).toMatch(/^[0-9a-f]{64}$/)
    expect(definition?.metadata).toMatchObject({ skill_id: 'competitive-analysis', sha256: expectedSha })
    expect(definition?.content.length).toBeGreaterThan(100)

    expect(events).toHaveLength(1)
    expect(callbacks).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'skill.loaded',
      skill_id: 'competitive-analysis',
      sha256: expectedSha,
      name: 'competitive-analysis',
      role: 'ceo',
      preset: 'ast-ceo',
      provider: SKILL_PROVIDER_NAME,
      path: 'skills/competitive-analysis/SKILL.md',
    })
    expect(callbacks[0]).toEqual(events[0])

    await captureAstErrorAsync(() => provider.get('independent-assurance-gate'))
    expect(events).toHaveLength(1)
  })

  it('supports .ast/skills local namespace supplements (manifest overlay entries and discovered files)', async () => {
    const projectRoot = tempRoot('ast-project-')
    const localContent = '---\nname: Local Skill\ndescription: Local description\n---\n\n# Local\n\nLOCAL_BODY_MARKER\n'
    const localPath = '.ast/skills/local-skill/SKILL.md'
    mkdirSync(join(projectRoot, '.ast', 'skills', 'local-skill'), { recursive: true })
    writeFileSync(join(projectRoot, localPath), localContent, 'utf8')

    const { agiRoot, manifest } = writeTempCheckout(
      'demo-skill',
      '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n',
    )
    const manifestWithLocal: RoleSkillManifest = {
      ...manifest,
      roles: [
        {
          id: 'alpha',
          skills: {
            required: ['demo-skill'],
            optional: [],
            harness_specific: ['project:local-skill'],
            recommended_external: [],
          },
        },
      ],
    }
    const provider = createRoleSkillProvider({
      manifest: manifestWithLocal,
      role: 'alpha',
      agiRoot,
      projectRoot,
    })
    const catalog = await provider.list()
    expect(catalog.map((candidate) => candidate.name)).toEqual(['demo-skill', 'project-local-skill'])
    expect(catalog.find((candidate) => candidate.name === 'project-local-skill')?.locator).toMatchObject({
      skill_id: 'project:local-skill',
      path: localPath,
      origin: 'project',
    })

    const definition = await provider.get('project-local-skill')
    expect(definition?.content).toContain('LOCAL_BODY_MARKER')
    expect(provider.events[0]).toMatchObject({ skill_id: 'project:local-skill', sha256: hashSkillContent(localPath, localContent) })

    writeFileSync(join(projectRoot, localPath), `${localContent}\nTAMPER\n`, 'utf8')
    const tampered = await captureAstErrorAsync(() => provider.get('project-local-skill'))
    expect(tampered.code).toBe(AST_ERROR_CODES.AST_HASH_MISMATCH)

    // Overlay-manifest style entry with an explicit .ast path also resolves under projectRoot.
    const overlayContent = '---\nname: Overlay Skill\ndescription: Overlay description\n---\n# Overlay\nOVERLAY_MARKER\n'
    const overlayPath = '.ast/skills/overlay-skill/SKILL.md'
    mkdirSync(join(projectRoot, '.ast', 'skills', 'overlay-skill'), { recursive: true })
    writeFileSync(join(projectRoot, overlayPath), overlayContent, 'utf8')
    const overlayManifest: RoleSkillManifest = {
      skills: [
        ...(manifest.skills as ManifestSkillEntry[]),
        {
          id: 'project:overlay-skill',
          name: 'Overlay Skill',
          description: 'Overlay description',
          path: overlayPath,
          sha256: hashSkillContent(overlayPath, overlayContent),
          bytes: Buffer.byteLength(overlayContent),
          origin: 'project',
        },
      ],
      roles: [
        {
          id: 'alpha',
          skills: {
            required: ['demo-skill'],
            optional: ['project:overlay-skill'],
            harness_specific: [],
            recommended_external: [],
          },
        },
      ],
      overlay: { namespace: 'project' },
    }
    const overlayProvider = createRoleSkillProvider({
      manifest: overlayManifest,
      role: 'alpha',
      agiRoot,
      projectRoot,
    })
    expect((await overlayProvider.list()).map((candidate) => candidate.name)).toContain('project-overlay-skill')
    expect((await overlayProvider.get('project-overlay-skill'))?.content).toContain('OVERLAY_MARKER')
  })

  it('maps skill ids to dsh kebab-case names and rejects name collisions', () => {
    expect(toDshSkillName('copy-editing')).toBe('copy-editing')
    expect(toDshSkillName('project:local-skill')).toBe('project-local-skill')
    expect(toDshSkillName('nutrigx_advisor')).toBe('nutrigx-advisor')
    expect(isSafeRelativePath('skills/copy-editing/SKILL.md')).toBe(true)
    expect(isSafeRelativePath('../escape/SKILL.md')).toBe(false)
    expect(isSafeRelativePath('/abs/SKILL.md')).toBe(false)

    const collisionManifest: RoleSkillManifest = {
      skills: [
        { id: 'foo_bar', description: 'a', path: 'skills/foo_bar/SKILL.md', sha256: 'a'.repeat(64) },
        { id: 'foo-bar', description: 'b', path: 'skills/foo-bar/SKILL.md', sha256: 'b'.repeat(64) },
      ],
      roles: [
        {
          id: 'alpha',
          skills: { required: ['foo_bar', 'foo-bar'], optional: [], harness_specific: [], recommended_external: [] },
        },
      ],
    }
    const collision = captureAstError(() => buildAllowedSkills({ manifest: collisionManifest, role: 'alpha' }))
    expect(collision.code).toBe(AST_ERROR_CODES.AST_NAMESPACE_COLLISION)
  })

  it('never reads host skill roots and defaults AGI root to the checkout', () => {
    expect(defaultAgiRoot()).toBe(repoRoot)
    expect(loadRuntimeManifest().skills.length).toBe(realManifest.skills.length)
    expect(resolveAgiRoot({ agiRoot: '/custom/agi', env: { AST_AGI_ROOT: '/env/agi' } })).toBe('/custom/agi')
    expect(resolveAgiRoot({ env: { AST_AGI_ROOT: '/env/agi' } })).toBe('/env/agi')
    expect(resolveAgiRoot({ env: {} })).toBe(repoRoot)
    expect(SKILL_PROVIDER_ISOLATION).toEqual({ includeDefaultRoots: false, readsHostSkillRoots: false })

    // Even with host decoy directories present, the provider only advertises
    // manifest-allowlisted role skills.
    const home = tempRoot('ast-home-')
    for (const [dir, name] of [
      [join(home, '.agents', 'skills', 'host-decoy-skill'), 'host-decoy-skill'],
      [join(home, '.dsh', 'skills', 'user-decoy-skill'), 'user-decoy-skill'],
    ] as const) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: decoy\n---\n# decoy\n`, 'utf8')
    }
    const provider = createRoleSkillProvider({
      manifest: realManifest,
      role: 'ceo',
      env: { HOME: home, AST_AGI_ROOT: repoRoot },
    })
    const names = provider.allowedSkills.map((skill) => skill.name)
    expect(names).not.toContain('host-decoy-skill')
    expect(names).not.toContain('user-decoy-skill')
    expect(names).toContain('competitive-analysis')
    expect(names).not.toContain('independent-assurance-gate')
  })
})

describe('ast-role-plugin Cordis adapter (T3.3)', () => {
  it('registers a provider on the given preset ctx scope and enforces the role whitelist', async () => {
    const { ctx: ceoCtx, providers: ceoProviders } = fakeSkillContext()
    const { ctx: governorCtx, providers: governorProviders } = fakeSkillContext()
    const auditDir = tempRoot('ast-audit-')
    const auditLog = join(auditDir, 'skills.jsonl')

    expect(rolePlugin.name).toBe('ast-role-plugin')
    expect(rolePlugin.inject).toContain('skills')
    expect(rolePlugin.skillProviderIsolation).toEqual({ includeDefaultRoots: false, readsHostSkillRoots: false })

    const ceoConfig = { ...roleConfig(realManifest, 'ceo'), agiRoot: repoRoot, auditLog }
    const governorConfig = { ...roleConfig(realManifest, 'governor'), agiRoot: repoRoot, auditLog }
    rolePlugin.apply(ceoCtx, ceoConfig)
    rolePlugin.apply(governorCtx, governorConfig)

    expect(ceoProviders).toHaveLength(1)
    expect(governorProviders).toHaveLength(1)

    const ceoCatalog = await ceoProviders[0]!.list()
    const governorCatalog = await governorProviders[0]!.list()
    const ceoNames = ceoCatalog.map((candidate: { name: string }) => candidate.name)
    const governorNames = governorCatalog.map((candidate: { name: string }) => candidate.name)

    expect(ceoNames).toContain('competitive-analysis')
    expect(ceoNames).not.toContain('independent-assurance-gate')
    expect(governorNames).toContain('independent-assurance-gate')
    expect(governorNames).not.toContain('competitive-analysis')

    const ceoSkill = ceoCatalog.find((candidate: { name: string }) => candidate.name === 'competitive-analysis')
    const loaded = await ceoProviders[0]!.get(ceoSkill)
    expect(loaded?.content).toContain('Competitive Analysis')

    await expect(
      ceoProviders[0]!.get({ name: 'independent-assurance-gate' }),
    ).rejects.toMatchObject({ code: AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED })
    await expect(
      governorProviders[0]!.get({ name: 'competitive-analysis' }),
    ).rejects.toMatchObject({ code: AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED })

    const auditLines = readFileSync(auditLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as SkillLoadEvent)
    expect(auditLines).toHaveLength(1)
    expect(auditLines[0]).toMatchObject({
      event: 'skill.loaded',
      skill_id: 'competitive-analysis',
      sha256: realManifest.skills.find((skill) => skill.id === 'competitive-analysis')?.sha256,
      role: 'ceo',
    })
  })

  it('honours registration abort signals and is wired into every preset with isolated roots', async () => {
    let aborted: AbortController | undefined
    const pending: Array<{ name: string; list: Function; get: Function }> = []
    const ctx = {
      skills: {
        registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => { name: string; list: Function; get: Function }) {
          const controller = new AbortController()
          aborted = controller
          const provider = create({ signal: controller.signal, invalidate: () => {} })
          pending.push(provider)
          return () => {}
        },
      },
    }
    rolePlugin.apply(ctx, { ...roleConfig(realManifest, 'ceo'), agiRoot: repoRoot })
    expect(await pending[0]!.list()).toHaveLength(19)
    aborted?.abort(new Error('disposed'))
    await expect(pending[0]!.list()).rejects.toThrow('disposed')

    const presetDir = join(packageRoot, 'presets')
    const presetFiles = readdirSync(presetDir).filter((name) => name.endsWith('.patch.yml'))
    expect(presetFiles).toHaveLength(106)
    for (const file of presetFiles) {
      const content = readFileSync(join(presetDir, file), 'utf8')
      expect(content).toContain('name: "@ast/runtime-dsh/role-plugin"')
      expect(content).toContain('includeDefaultRoots: false')
    }
  })
})
