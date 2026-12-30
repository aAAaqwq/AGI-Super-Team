import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import {
  buildAllowedSkills,
  createRoleSkillProvider,
  defaultManifestPath,
  listLocalSkillIds,
  listScopedSkillIds,
  readSkillBody,
} from '../packages/runtime-dsh/src/skill-provider.js'
import { SessionPool } from '../packages/conductor/src/chat/session-pool.js'
import { createFakeDshRuntime } from './helpers/fake-dsh.js'
// @ts-expect-error -- dsh loads the plain ESM hook directly
import { createPolicyEvaluator } from '../packages/runtime-dsh/src/hooks/guard.mjs'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(defaultManifestPath(), 'utf8')))
let root: string
let projectRoot: string
let userRoot: string

function writeSkill(base: string, name: string, body: string): void {
  const dir = join(base, '.ast', 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Test notes\n---\n${body}\n`)
}

function register(base: string, name: string, owner?: string): void {
  const id = `local:${name}`
  writeFileSync(join(base, '.ast', 'skills.json'), JSON.stringify({ enabled: [id], learnedBy: { [id]: owner } }))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ast-user-skills-'))
  projectRoot = join(root, 'project')
  userRoot = join(root, 'home')
  mkdirSync(projectRoot)
  mkdirSync(userRoot)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('registered personal skills', () => {
  it('loads same-name skills from different roots without scanning unregistered files', async () => {
    writeSkill(projectRoot, 'demo', 'project body')
    writeSkill(userRoot, 'demo', 'personal body')
    for (const base of [projectRoot, userRoot]) {
      register(base, 'demo')
      writeSkill(base, 'unregistered', 'not enabled')
      expect(listLocalSkillIds(base)).toEqual(['local:demo'])
    }
    const options = { manifest, role: 'ceo', projectRoot, userRoot }
    const provider = createRoleSkillProvider(options)
    const candidates = await provider.list()
    expect(candidates.map(({ name }) => name)).toEqual(expect.arrayContaining(['local-demo', 'user-demo']))
    expect((await provider.get('local-demo'))?.content).toBe('project body')
    expect((await provider.get('user-demo'))?.content).toBe('personal body')
    expect((await provider.get('user:demo'))?.content).toBe('personal body')
    expect(provider.events.map(({ skill_id }) => skill_id)).toEqual(['local:demo', 'user:demo', 'user:demo'])
    const skill = buildAllowedSkills(options).find((entry) => entry.skill_id === 'user:demo')!
    expect(skill).toMatchObject({ base: 'user', origin: 'user', tier: 'optional', path: '.ast/skills/demo/SKILL.md' })
    expect((await readSkillBody({ skill, agiRoot: root, projectRoot, userRoot })).content).toBe('personal body')
    expect(listScopedSkillIds(projectRoot, undefined, userRoot)).toEqual(['local:demo', 'user:demo'])
    await expect(provider.get('user-unregistered')).rejects.toMatchObject({ code: 'AST_SKILL_NOT_ALLOWED' })
  })

  it('checks each registry owner before mapping public IDs and dsh aliases in both guard paths', async () => {
    writeSkill(projectRoot, 'team_notes', 'project body')
    writeSkill(userRoot, 'team_notes', 'personal body')
    register(projectRoot, 'team_notes', 'ceo')
    register(userRoot, 'team_notes', 'pe')
    const guard = createPolicyEvaluator(manifest, { projectRoot, userRoot })
    for (const [role, scope, denied] of [['ceo', 'local', 'user'], ['pe', 'user', 'local']] as const) {
      const id = `${scope}:team_notes`
      const provider = createRoleSkillProvider({ manifest, role, projectRoot, userRoot })
      expect(listScopedSkillIds(projectRoot, role, userRoot)).toEqual([id])
      expect(guard.allowedSkillsFor(role)).toContain(id)
      expect(guard.allowedSkillsFor(role)).not.toContain(`${denied}:team_notes`)
      expect(guard.evaluate({ action: 'skill', role, skillId: id }).decision).toBe('allow')
      expect(guard.evaluate({ action: 'skill', role, skillId: `${denied}:team_notes` }).decision).toBe('deny')
      const check = (name: string) => guard.evaluateToolCall({ role, toolName: 'skill', args: { name } }).decision
      expect(check(`${scope}-team-notes`)).toBe('allow')
      expect(check(`${denied}-team-notes`)).toBe('deny')
      expect((await provider.get(`${scope}-team-notes`))?.metadata?.skill_id).toBe(id)
      await expect(provider.get(`${denied}:team_notes`)).rejects.toMatchObject({ code: 'AST_SKILL_NOT_ALLOWED' })
    }
  })

  it('does not let a preset bypass registration or role ownership via an explicit ID', () => {
    for (const base of [projectRoot, userRoot]) {
      writeSkill(base, 'demo', 'private')
      register(base, 'demo', 'pe')
    }
    const options = { manifest, role: 'ceo', projectRoot, userRoot }
    for (const id of ['user:demo', 'local:demo']) {
      expect(() => buildAllowedSkills({ ...options, skills: { required: [id] } })).toThrowError(
        expect.objectContaining({ code: 'AST_SKILL_NOT_ALLOWED' }),
      )
    }
    const guard = createPolicyEvaluator(manifest, { projectRoot, userRoot, localSkills: ['user:other', 'user-other'] })
    expect(guard.evaluate({ action: 'skill', role: 'ceo', skillId: 'user:other' }).decision).toBe('deny')
    expect(guard.evaluateToolCall({ role: 'ceo', toolName: 'skill', args: { name: 'user-other' } }).decision).toBe('deny')
  })

  it('resolves dsh spelling collisions independently for disjoint owner roles', async () => {
    writeSkill(userRoot, 'team_notes', 'CEO body')
    writeSkill(userRoot, 'team-notes', 'PE body')
    const learnedBy = { 'local:team_notes': 'ceo', 'local:team-notes': 'pe' }
    writeFileSync(join(userRoot, '.ast/skills.json'), JSON.stringify({ enabled: Object.keys(learnedBy), learnedBy }))
    const guard = createPolicyEvaluator(manifest, { projectRoot, userRoot })
    for (const role of ['ceo', 'pe']) {
      const provider = createRoleSkillProvider({ manifest, projectRoot, userRoot, role })
      expect((await provider.get('user-team-notes'))?.content).toBe(`${role.toUpperCase()} body`)
      expect(guard.evaluateToolCall({ role, toolName: 'skill', args: { name: 'user-team-notes' } }).decision).toBe('allow')
    }
  })

  it('exposes only the user namespace at home, including a physical alias', () => {
    writeSkill(userRoot, 'demo', 'personal body')
    register(userRoot, 'demo')
    const alias = join(root, 'home-alias')
    symlinkSync(userRoot, alias, 'dir')
    for (const workspace of [userRoot, alias]) {
      expect(listScopedSkillIds(workspace, 'ceo', userRoot)).toEqual(['user:demo'])
      expect(listLocalSkillIds(workspace, 'ceo')).toEqual(['local:demo'])
    }
  })

  it.each(['.ast', '.ast/skills.json', '.ast/skills', '.ast/skills/demo', '.ast/skills/demo/SKILL.md'])(
    'refuses a redirect at %s without disabling the project skill', (relative) => {
      for (const base of [projectRoot, userRoot]) {
        writeSkill(base, 'demo', 'notes')
        register(base, 'demo')
      }
      const path = join(userRoot, relative)
      const moved = join(root, 'redirect')
      renameSync(path, moved)
      symlinkSync(moved, path, relative.endsWith('.md') || relative.endsWith('.json') ? 'file' : 'dir')
      expect(listScopedSkillIds(projectRoot, 'ceo', userRoot)).toEqual(['local:demo'])
      const guard = createPolicyEvaluator(manifest, { projectRoot, userRoot })
      expect(guard.evaluate({ action: 'skill', role: 'ceo', skillId: 'user:demo' }).decision).toBe('deny')
    },
  )

  it('rejects a file replaced with an identical symlink after listing, or a hard link', async () => {
    writeSkill(userRoot, 'demo', 'personal body')
    register(userRoot, 'demo')
    const provider = createRoleSkillProvider({ manifest, role: 'ceo', projectRoot, userRoot })
    expect((await provider.get('user-demo'))?.content).toBe('personal body')
    const path = join(userRoot, '.ast/skills/demo/SKILL.md')
    const moved = join(root, 'redirect')
    renameSync(path, moved)
    symlinkSync(moved, path, 'file')
    await expect(provider.get('user-demo')).rejects.toMatchObject({ code: 'AST_ABSOLUTE_PATH_FORBIDDEN' })
    rmSync(path)
    linkSync(moved, path)
    expect(listScopedSkillIds(projectRoot, 'ceo', userRoot)).toEqual([])
  })

  it('honors the explicit dsh roots rather than the isolated process home or cwd', async () => {
    vi.stubEnv('HOME', root)
    vi.stubEnv('AST_USER_ROOT', userRoot)
    vi.stubEnv('AST_PROJECT_ROOT', projectRoot)
    writeSkill(projectRoot, 'demo', 'project')
    register(projectRoot, 'demo')
    writeSkill(userRoot, 'demo', 'personal')
    register(userRoot, 'demo')
    const provider = createRoleSkillProvider({ manifest, role: 'ceo' })
    expect((await provider.get('local-demo'))?.content).toBe('project')
    expect((await provider.get('user-demo'))?.content).toBe('personal')
    expect(createPolicyEvaluator(manifest).allowedSkillsFor('ceo')).toContain('user:demo')
  })

  it('keeps the user root across /cwd and refreshes only the affected role on edit or revocation', async () => {
    const next = join(root, 'other')
    mkdirSync(next)
    writeSkill(userRoot, 'demo', 'initial')
    register(userRoot, 'demo', 'ceo')
    const runtime = createFakeDshRuntime()
    const pool = new SessionPool({
      manifest, defaultWorkspace: projectRoot,
      dsh: { sessionFactory: runtime.factory, env: { AST_USER_ROOT: userRoot, AST_PROJECT_ROOT: next } },
    })
    try {
      const session = await pool.acquire('chat', 'ceo')
      await session.prompt('first')
      const other = await pool.acquire('chat', 'pe')
      writeSkill(userRoot, 'demo', 'new personal body')
      expect(await pool.acquire('chat', 'pe')).toBe(other)
      await session.prompt('second')
      expect(runtime.sessions).toHaveLength(3)
      expect(runtime.optionsLog.at(-1)).toMatchObject({
        sessionId: session.sessionId, resume: true, env: { AST_PROJECT_ROOT: projectRoot, AST_USER_ROOT: userRoot },
      })
      await pool.setWorkspace('chat', next)
      const resumed = await pool.acquire('chat', 'ceo')
      expect(runtime.optionsLog.at(-1)).toMatchObject({
        sessionId: session.sessionId, resume: true, env: { AST_PROJECT_ROOT: next, AST_USER_ROOT: userRoot },
      })
      expect(await pool.acquire('chat', 'ceo')).toBe(resumed)
      writeFileSync(join(userRoot, '.ast/skills.json'), '{"enabled":[]}')
      expect(await pool.acquire('chat', 'ceo')).not.toBe(resumed)
    } finally {
      await pool.shutdown()
    }
  })

  it('pins the conductor home rather than inheriting an ambient project override', async () => {
    vi.stubEnv('HOME', userRoot)
    vi.stubEnv('AST_USER_ROOT', projectRoot)
    const runtime = createFakeDshRuntime()
    const pool = new SessionPool({ manifest, defaultWorkspace: projectRoot, dsh: { sessionFactory: runtime.factory } })
    try {
      await pool.acquire('chat', 'ceo')
      expect(runtime.optionsLog[0]?.env?.AST_USER_ROOT).toBe(userRoot)
    } finally {
      await pool.shutdown()
    }
  })
})
