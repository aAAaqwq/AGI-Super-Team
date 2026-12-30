import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runSkills } from '../packages/cli/src/commands/skills.js'
import { listLocalSkillIds } from '../packages/runtime-dsh/src/skill-provider.js'
import { curateSkills, recordActivity, setSkillState } from '../packages/conductor/src/skills/maintenance.js'

const day = 86_400_000
const settings = { userAutoEdit: false, autoEdit: true, curatorEnabled: true, reviewInterval: 15, idleMinutes: 120, intervalDays: 7, staleDays: 14, archiveDays: 30 }
let root: string
let home: string
let workspace: string
const registry = () => join(workspace, '.ast/skills.json')
const file = (name: string) => join(workspace, '.ast/skills', name, 'SKILL.md')
function add(name: string, body = name, role?: string) {
  mkdirSync(join(workspace, '.ast/skills', name), { recursive: true })
  writeFileSync(file(name), `---\nname: ${name}\ndescription: Source checks\n---\n${body}\n`)
  const doc = existsSync(registry()) ? JSON.parse(readFileSync(registry(), 'utf8')) : { enabled: [] }
  writeFileSync(registry(), JSON.stringify({ ...doc, enabled: [...doc.enabled, `local:${name}`],
    learnedBy: { ...doc.learnedBy, [`local:${name}`]: role } }))
}
const read = () => JSON.parse(readFileSync(registry(), 'utf8'))
async function cli(...args: string[]) {
  let out = ''
  const write = (s: string) => { out += s }
  const code = await runSkills([...args, '--json'], { cwd: workspace, home }, { writeStdout: write, writeStderr: write })
  return { code, data: JSON.parse(out) }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ast-curate-'))
  home = join(root, 'home')
  workspace = join(root, 'project')
  mkdirSync(home); mkdirSync(workspace)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('local skill lifecycle', () => {
  it('seeds once, marks stale, reactivates on use and restores archived entries without changing bytes', () => {
    add('a'); add('b'); add('c')
    const before = readFileSync(file('b'))
    setSkillState(workspace, 'c', 'pin', day)
    const tick = (at: number, used: string[] = []) => recordActivity(workspace, settings, used, at * day)
    tick(10)
    expect(read().maintenance.lastRun).toBe(10 * day)
    tick(15)
    expect(read().maintenance.lastRun).toBe(10 * day)
    tick(25)
    expect(read().maintenance.records['local:a'].stale).toBe(true)
    tick(26, ['local:a'])
    expect(read().maintenance.records['local:a']).toMatchObject({ stale: false, uses: 1 })
    tick(41)
    expect(listLocalSkillIds(workspace)).toEqual(['local:a', 'local:c'])
    expect(readFileSync(file('b'))).toEqual(before)
    setSkillState(workspace, 'b', 'restore', 42 * day)
    expect(listLocalSkillIds(workspace)).toContain('local:b')
    expect(read().maintenance.records['local:b'].pinned).toBe(true)
  })

  it('merges duplicate procedures in the same scope only and skips pinned, conflicting, changed or composite skills', () => {
    for (const id of ['one', 'two', 'three', 'four', 'five']) add(id, 'Check values')
    add('different', 'Keep the highest value')
    add('another-role', 'Check values', 'cto')
    setSkillState(workspace, 'four', 'pin', day)
    writeFileSync(join(file('five'), '..', 'notes.md'), 'support')
    recordActivity(workspace, settings, ['local:two'], day)
    writeFileSync(file('three'), 'edited by hand')
    const before = readFileSync(registry())
    const preview = curateSkills(workspace, settings, false, 9 * day)
    expect(preview.merged).toEqual([{ from: 'local:one', into: 'local:two' }])
    expect(readFileSync(registry())).toEqual(before)
    const applied = curateSkills(workspace, settings, true, 9 * day)
    expect(applied.merged).toEqual(preview.merged)
    expect(listLocalSkillIds(workspace)).toEqual(['local:another-role', 'local:different', 'local:five', 'local:four', 'local:three', 'local:two'])
    expect(curateSkills(workspace, settings, true, 9 * day).merged).toEqual([])
    expect(readFileSync(file('one'), 'utf8')).toContain('Check values')
    expect(readFileSync(file('three'), 'utf8')).toBe('edited by hand')
  })

  it('does not count merged usage a second time after restore', () => {
    add('copy', 'Same procedure'); add('main', 'Same procedure')
    recordActivity(workspace, settings, ['local:copy', 'local:main'], day)
    recordActivity(workspace, settings, ['local:main'], 2 * day)
    expect(curateSkills(workspace, settings, true, 4 * day).merged).toEqual([{ from: 'local:copy', into: 'local:main' }])
    setSkillState(workspace, 'copy', 'restore', 5 * day)
    const rows = read().maintenance.records
    expect(rows['local:copy'].uses + rows['local:main'].uses).toBe(3)
  })

  it('does not age out freshly edited skills; disabling maintenance leaves the registry unchanged', () => {
    add('notes')
    recordActivity(workspace, settings, [], day)
    writeFileSync(file('notes'), 'new')
    recordActivity(workspace, settings, [], 40 * day)
    expect(listLocalSkillIds(workspace)).toContain('local:notes')
    const before = readFileSync(registry())
    recordActivity(workspace, { ...settings, curatorEnabled: false }, [], 80 * day)
    expect(readFileSync(registry())).toEqual(before)
  })

  it('exposes explicit personal scope, keeps same-named project content separate and supports reversible CLI maintenance', async () => {
    add('demo')
    const source = join(root, 'demo')
    mkdirSync(source)
    writeFileSync(join(source, 'SKILL.md'), 'user content')
    expect((await cli('add', source, '--scope', 'user')).data.id).toBe('user:demo')
    expect((await cli('list')).data.localSkills.sort()).toEqual(['local:demo', 'user:demo'])
    expect((await cli('list', '--scope', 'user')).data.localSkills).toEqual(['user:demo'])
    expect((await cli('pin', 'demo')).code).toBe(0)
    expect((await cli('unpin', 'demo')).code).toBe(0)
    add('duplicate', 'demo')
    expect((await cli('curate')).data.merged).toHaveLength(1)
    expect(listLocalSkillIds(workspace)).toHaveLength(2)
    const result = (await cli('curate', '--apply')).data
    expect(result.merged).toHaveLength(1)
    expect(listLocalSkillIds(workspace)).toHaveLength(1)
    expect((await cli('restore', result.merged[0].from)).code).toBe(0)
    expect(listLocalSkillIds(workspace)).toHaveLength(2)
    expect((await cli('remove', 'demo', '--scope', 'user')).code).toBe(0)
    expect(listLocalSkillIds(home)).toEqual([])
    expect(existsSync(file('demo'))).toBe(true)
    expect((await cli('add', source, '--scope', 'unexpected')).code).not.toBe(0)
  })
})
