import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSkills } from '../packages/cli/src/commands/skills.js'
import { listLocalSkillIds } from '../packages/runtime-dsh/src/skill-provider.js'
import { buildAllowedSkills } from '../packages/runtime-dsh/src/skill-provider.js'

const guardModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href
)
const { createPolicyEvaluator } = guardModule as {
  createPolicyEvaluator: (manifest: any, options?: Record<string, any>) => any
}

const root = new URL('..', import.meta.url).pathname
const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-local-skill-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function captureSkills(argv: string[], deps: { cwd: string }) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runSkills(argv, deps, {
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => stderr.push(text),
  })
  return { code, stdout: stdout.join(''), stderr: stderr.join('') }
}

describe('project-local skills', () => {
  it('adds a local skill, lists it, exposes it to role providers, and lets the guard allow it', async () => {
    const workspace = tempDir()
    const source = tempDir()
    writeFileSync(
      join(source, 'SKILL.md'),
      '---\nname: team-notes\ndescription: Internal team notes lookup\n---\n# Team Notes\nUse it for notes.\n',
    )

    const added = await captureSkills(['add', source, '--workspace', workspace, '--json'], { cwd: workspace })
    expect(added.code, added.stderr).toBe(0)
    expect(JSON.parse(added.stdout)).toMatchObject({ ok: true, id: 'local:team-notes', name: 'team-notes' })
    expect(listLocalSkillIds(workspace)).toEqual(['local:team-notes'])

    const allowed = buildAllowedSkills({
      manifest: JSON.parse(
        (await import('node:fs')).readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
      ),
      role: 'ceo',
      projectRoot: workspace,
      agiRoot: root,
    })
    const local = allowed.find((skill) => skill.skill_id === 'local:team-notes')
    expect(local).toMatchObject({ name: 'local-team-notes', base: 'project', origin: 'local' })

    const manifest = JSON.parse(
      (await import('node:fs')).readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
    )
    const evaluator = createPolicyEvaluator(manifest, {
      declaredTools: ['skill'],
      projectRoot: workspace,
    })
    // dsh skill tool uses the kebab name (local-team-notes) or the namespaced id.
    expect(evaluator.evaluateToolCall({ role: 'ceo', toolName: 'skill', args: { name: 'local-team-notes' } }).decision).toBe('allow')
    expect(evaluator.evaluateToolCall({ role: 'ceo', toolName: 'skill', args: { name: 'local:team-notes' } }).decision).toBe('allow')

    const listed = await captureSkills(['list', '--workspace', workspace], { cwd: workspace })
    expect(listed.stdout).toContain('本地 skills（1）：local:team-notes')

    const removed = await captureSkills(['remove', 'local:team-notes', '--workspace', workspace, '--json'], { cwd: workspace })
    expect(removed.code, removed.stderr).toBe(0)
    expect(listLocalSkillIds(workspace)).toEqual([])
  })

  it('never deletes an in-place source when asked to force-add it', async () => {
    const workspace = tempDir()
    const dir = join(workspace, '.ast/skills/notes')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), 'manual')
    for (const source of [dir, join(dir, 'SKILL.md')]) {
      expect((await captureSkills(['add', source, '--force'], { cwd: workspace })).code).toBe(1)
      expect((await import('node:fs')).readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe('manual')
    }
  })

  it('refuses to overwrite an existing local skill without --force', async () => {
    const workspace = tempDir()
    mkdirSync(join(workspace, '.ast', 'skills', 'existing'), { recursive: true })
    writeFileSync(join(workspace, '.ast', 'skills', 'existing', 'SKILL.md'), '---\nname: existing\n---\nbody\n')
    const source = tempDir()
    writeFileSync(join(source, 'SKILL.md'), '---\nname: existing\n---\nnew\n')
    const refused = await captureSkills(['add', source, '--workspace', workspace], { cwd: workspace })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('--force')
  })
})
