import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { buildRoleDelegationPolicy } from '../packages/runtime-dsh/src/subagent-bridge.js'

// The dsh plugin files are plain .mjs with no declaration build; load them via
// URL so strict TypeScript does not look for a .d.ts that dsh never needs.
const pluginModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/plugin.mjs', import.meta.url).href
)
const guardModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href
)
const { buildRolePrompt, loadManifest, CALLABLE_MARKER, COORDINATOR_CALLABLE_MARKER } = pluginModule as {
  buildRolePrompt: (manifest: any, roleId: string, evaluator: any) => any
  loadManifest: (manifestPath?: string) => any
  CALLABLE_MARKER: string
  COORDINATOR_CALLABLE_MARKER: string
}
const { createPolicyEvaluator } = guardModule as {
  createPolicyEvaluator: (manifest: any, options?: Record<string, any>) => any
}

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
)
const roles = manifest.roles
const roleIds = roles.map((role) => role.id)
const specialistGroups = manifest.specialists
const totalSpecialists = Object.values(specialistGroups).reduce(
  (sum, group) => sum + group.specialists.length,
  0,
)
const evaluator = createPolicyEvaluator(manifest, { declaredTools: ['skill', 'subagent'] })

interface TeamSections {
  readonly a: string
  readonly b: string | null
  readonly c: string
  readonly d: string
}

function extractTeamSections(stable: string): TeamSections {
  const start = stable.indexOf('## 团队认知')
  expect(start, 'team section header').toBeGreaterThanOrEqual(0)
  const team = stable.slice(start)
  const indexA = team.indexOf('### A.')
  const indexB = team.indexOf('### B.')
  const indexC = team.indexOf('### C.')
  const indexD = team.indexOf('### D.')
  expect(indexA).toBeGreaterThan(0)
  expect(indexC).toBeGreaterThan(indexA)
  expect(indexD).toBeGreaterThan(indexC)
  return {
    a: team.slice(indexA, indexB === -1 ? indexC : indexB),
    b: indexB === -1 ? null : team.slice(indexB, indexC),
    c: team.slice(indexC, indexD),
    d: team.slice(indexD),
  }
}

interface RosterEntry {
  readonly marker: string | null
  readonly id: string
  readonly fields: readonly string[]
}

function parseRosterSection(section: string): RosterEntry[] {
  const entries: RosterEntry[] = []
  for (const line of section.split('\n')) {
    if (!line.startsWith('- ')) continue
    let text = line.slice(2)
    let marker: string | null = null
    const markerMatch = /^(\[可调用(?:：[^\]]*)?\])\s+/.exec(text)
    if (markerMatch !== null) {
      marker = markerMatch[1] ?? null
      text = text.slice(markerMatch[0].length)
    }
    const fields = text.split(' | ')
    const id = fields[0] ?? ''
    if (id.length === 0 || id.startsWith('(')) continue
    entries.push({ marker, id, fields })
  }
  return entries
}

function sectionFor(roleId: string): { prompt: any; sections: TeamSections } {
  const prompt = buildRolePrompt(manifest, roleId, evaluator)
  return { prompt, sections: extractTeamSections(prompt.stable) }
}

describe('team cognition in role prompts (AC-T4)', () => {
  it('compact mode only shortens indirect specialist lists, never instructions or callable targets', () => {
    for (const role of roles) {
      const full = extractTeamSections(buildRolePrompt(manifest, role.id, evaluator).stable)
      const compact = extractTeamSections(pluginModule.buildRolePrompt(manifest, role.id, evaluator, { compact: true }).stable)
      expect(compact.a).toBe(full.a)
      expect(compact.b).toBe(full.b)
      expect(compact.d).toBe(full.d)
      expect(compact.c.length).toBeLessThan(full.c.length / 3)
      for (const [id, group] of Object.entries(specialistGroups)) {
        if (id !== role.id) expect(compact.c).toContain(`${id}:${group.specialists.length}`)
      }
    }
  })

  it('derives A/B/C/D from the manifest for all 14 roles (14 core roles, 92 specialists)', () => {
    expect(roleIds).toHaveLength(14)
    expect(totalSpecialists).toBe(92)

    for (const role of roles) {
      const { prompt, sections } = sectionFor(role.id)
      const policy = buildRoleDelegationPolicy(manifest, role.id)

      // A. Every role sees the full 14-role core team with manifest fields verbatim.
      expect(sections.a).toContain(`### A. 核心团队（${roles.length} 个角色）`)
      const aEntries = parseRosterSection(sections.a)
      expect(aEntries.map((entry) => entry.id)).toEqual(roleIds)
      for (const coreRole of roles) {
        const entry = aEntries.find((candidate) => candidate.id === coreRole.id)
        expect(entry, `A entry for ${coreRole.id}`).toBeDefined()
        expect(entry?.fields).toEqual([
          coreRole.id,
          coreRole.name,
          coreRole.focus,
          coreRole.boundary,
          coreRole.do_not_use_when,
        ])
      }

      // B. Only managers list their own direct specialists with trigger/boundary fields.
      const ownGroup = specialistGroups[role.id]
      const isManager = Object.prototype.hasOwnProperty.call(manifest.hierarchy.managers, role.id)
      let bEntries: RosterEntry[] = []
      if (isManager) {
        expect(ownGroup, `specialist group for manager ${role.id}`).toBeDefined()
        expect(sections.b).not.toBeNull()
        expect(sections.b).toContain(
          `### B. 本角色直属专家（${ownGroup?.specialists.length ?? 0} 位）`,
        )
        bEntries = parseRosterSection(sections.b ?? '')
        expect(bEntries.map((entry) => entry.id)).toEqual(ownGroup?.specialists.map((entry) => entry.id))
        for (const specialist of ownGroup?.specialists ?? []) {
          const entry = bEntries.find((candidate) => candidate.id === specialist.id)
          expect(entry, `B entry for ${specialist.id}`).toBeDefined()
          expect(entry?.fields).toEqual([
            specialist.id,
            specialist.name,
            specialist.trigger,
            specialist.do_not_use_when,
          ])
        }
      } else {
        expect(sections.b).toBeNull()
        expect(ownGroup).toBeUndefined()
      }

      // C. Every role sees other roles' specialists grouped by owner, names only.
      const others = Object.entries(specialistGroups)
        .filter(([groupId]) => groupId !== role.id)
        .sort(([left], [right]) => left.localeCompare(right))
      const otherCount = others.reduce((sum, [, group]) => sum + group.specialists.length, 0)
      expect(sections.c).toContain(`### C. 其他角色的下属专家（共 ${otherCount} 位`)
      const cLines = sections.c.split('\n').filter((line) => line.startsWith('- '))
      expect(cLines).toHaveLength(others.length)
      for (const [groupId, group] of others) {
        const line = cLines.find((candidate) => candidate.startsWith(`- ${groupId} `))
        expect(line, `C group for ${groupId}`).toBeDefined()
        const match = /^- ([a-z0-9-]+) .*?（(\d+) 位）: (.*)$/.exec(line ?? '')
        expect(match?.[1]).toBe(groupId)
        expect(Number(match?.[2])).toBe(group.specialists.length)
        expect(match?.[3]).toBe(group.specialists.map((entry) => entry.name).join('、'))
      }
      expect(sections.c).not.toContain('[可调用')
      expect((isManager ? (ownGroup?.specialists.length ?? 0) : 0) + otherCount).toBe(totalSpecialists)

      // D. Callable markers and the D list match buildRoleDelegationPolicy item by item.
      const expectedCallable = policy.allowedAgentPresets
        .map((presetId: string) => presetId.replace(/^ast-/, ''))
        .sort()
      const marked = [...aEntries, ...bEntries]
        .filter((entry) => entry.marker !== null)
        .map((entry) => entry.id)
      expect(marked).toHaveLength(new Set(marked).size)
      expect([...marked].sort()).toEqual(expectedCallable)
      const expectedMarker = policy.kind === 'coordinator' ? COORDINATOR_CALLABLE_MARKER : CALLABLE_MARKER
      for (const entry of [...aEntries, ...bEntries].filter((candidate) => candidate.marker !== null)) {
        expect(entry.marker).toBe(expectedMarker)
      }
      const callableLine = sections.d
        .split('\n')
        .find((line) => line.startsWith('可直接调用（'))
      expect(callableLine).toBe(
        `可直接调用（${expectedCallable.length}）: ${expectedCallable.join(', ') || '(无)'}`,
      )
      expect(sections.d).toContain('越界规则')
      expect(sections.d).toContain('归谁负责')
      expect(prompt.dynamic).not.toContain('委派白名单')
    }
  })

  it('marks CEO targets as ast_delegate and every manager target (pe + specialists) callable', () => {
    const ceo = sectionFor('ceo')
    const ceoPolicy = buildRoleDelegationPolicy(manifest, 'ceo')
    expect(ceoPolicy.kind).toBe('coordinator')
    const ceoA = parseRosterSection(ceo.sections.a)
    for (const entry of ceoA) {
      if (entry.id === 'ceo') expect(entry.marker).toBeNull()
      else expect(entry.marker).toBe(COORDINATOR_CALLABLE_MARKER)
    }
    expect(ceo.sections.d).toContain('通过 ast_delegate 调用')

    const cto = sectionFor('cto')
    const ctoB = parseRosterSection(cto.sections.b ?? '')
    const frontend = ctoB.find((entry) => entry.id === 'frontend-developer')
    expect(frontend?.fields[1]).toBe('前端开发者')
    const ctoPolicy = buildRoleDelegationPolicy(manifest, 'cto')
    expect(ctoPolicy.allowedTargets).toContain('frontend-developer')
    expect(ctoPolicy.allowedTargets).toContain('pe')
    // Specialists now have generated leaf presets, so tool-subagent can spawn them.
    expect(ctoPolicy.allowedAgentPresets).toContain('ast-frontend-developer')
    expect(frontend?.marker).toBe(CALLABLE_MARKER)
    const ctoA = parseRosterSection(cto.sections.a)
    expect(ctoA.find((entry) => entry.id === 'pe')?.marker).toBe(CALLABLE_MARKER)
    const expectedCtoCallable = ctoPolicy.allowedAgentPresets
      .map((presetId: string) => presetId.replace(/^ast-/, ''))
      .sort()
    expect(expectedCtoCallable).toHaveLength(23)
    expect(expectedCtoCallable).toContain('pe')
    expect(expectedCtoCallable).toContain('frontend-developer')
    expect(cto.sections.d).toContain(`可直接调用（23）: ${expectedCtoCallable.join(', ')}`)
    expect(cto.sections.d).not.toContain('尚未接入运行时 preset')
    for (const entry of ctoB) expect(entry.marker).toBe(CALLABLE_MARKER)
  })

  it('gives managers without canonical leaf role_refs callable specialists too (e.g. CCO)', () => {
    const cco = sectionFor('cco')
    const ccoPolicy = buildRoleDelegationPolicy(manifest, 'cco')
    expect(ccoPolicy.kind).toBe('manager')
    expect(ccoPolicy.allowedAgentPresets).toHaveLength(19)
    expect(ccoPolicy.mountsSubagentTool).toBe(true)
    expect(ccoPolicy.defaultAgentPreset).toBe(ccoPolicy.allowedAgentPresets[0])
    const ccoB = parseRosterSection(cco.sections.b ?? '')
    expect(ccoB).toHaveLength(19)
    for (const entry of ccoB) expect(entry.marker).toBe(CALLABLE_MARKER)
    const callable = ccoPolicy.allowedAgentPresets
      .map((presetId: string) => presetId.replace(/^ast-/, ''))
      .sort()
    expect(cco.sections.d).toContain(`可直接调用（19）: ${callable.join(', ')}`)
    expect(cco.sections.d).not.toContain('尚未接入运行时 preset')
  })

  it('gives leaf roles and Governor no delegation rights and states the hand-off rule', () => {
    for (const roleId of ['governor', 'pe']) {
      const { sections } = sectionFor(roleId)
      expect(sections.b).toBeNull()
      expect(sections.a).not.toContain('[可调用')
      expect(sections.d).toContain('本角色没有委派调用权')
      expect(sections.d).toContain('可直接调用（0）: (无)')
      expect(sections.d).toContain('归谁负责')
    }
  })

  it('builds a resolvable leaf prompt for a specialist with team block and no delegation rights', () => {
    const prompt = buildRolePrompt(manifest, 'frontend-developer', evaluator)
    const sections = extractTeamSections(prompt.stable)
    const specialist = manifest.specialists.cto?.specialists.find((entry) => entry.id === 'frontend-developer')
    expect(specialist).toBeDefined()
    expect(prompt.stable).toContain('# AST 角色边界（frontend-developer）')
    expect(prompt.stable).toContain(`身份: 前端开发者（role: frontend-developer）`)
    expect(prompt.stable).toContain(`focus: ${specialist?.trigger}`)
    expect(prompt.stable).toContain(`boundary: ${specialist?.boundary}`)
    expect(prompt.stable).toContain(`do_not_use_when: ${specialist?.do_not_use_when}`)
    expect(prompt.stable).toContain('允许 skill 目录（仅这些可加载）: (无)')
    expect(prompt.stable).toContain('记忆引用（只读）: 无（specialist 无 canonical MEMORY.md')
    expect(prompt.allowedSkills).toEqual([])
    expect(prompt.dynamic).toContain('AST scope: role=frontend-developer')
    expect(prompt.dynamic).toContain('委派深度上限: 0')

    expect(sections.a).toContain(`### A. 核心团队（${roles.length} 个角色）`)
    expect(sections.b).toBeNull()
    expect(sections.c).toContain(`### C. 其他角色的下属专家（共 ${totalSpecialists} 位`)
    expect(sections.a).not.toContain('[可调用')
    expect(sections.b ?? '').not.toContain('[可调用')
    expect(sections.d).toContain('本角色没有委派调用权：不能直接调用其他角色或专家。')
    expect(sections.d).toContain('可直接调用（0）: (无)')
    expect(sections.d).toContain('越界规则')
    expect(sections.d).toContain('归谁负责')

    const policy = buildRoleDelegationPolicy(manifest, 'frontend-developer')
    expect(policy).toMatchObject({
      roleId: 'frontend-developer',
      presetId: 'ast-frontend-developer',
      kind: 'specialist',
      canDelegate: false,
      maxDepth: 0,
      maxConcurrentChildren: 0,
      allowedTargets: [],
      allowedAgentPresets: [],
      defaultAgentPreset: null,
      mountsSubagentTool: false,
    })
  })

  it('loads the same manifest through the plugin loader', () => {
    const loaded = loadManifest(manifestPath)
    expect(loaded.contract_hash).toBe(manifest.contract_hash)
  })
})

describe('team prompt snapshot (AC-T1)', () => {
  it('pins the core-team roster (A) seen by the CEO', () => {
    const { sections } = sectionFor('ceo')
    expect(sections.a).toMatchSnapshot()
  })

  it('pins per-role markers, B section, C group layout and D section', () => {
    const snapshot: Record<string, unknown> = {}
    for (const role of roles) {
      const { sections } = sectionFor(role.id)
      const aEntries = parseRosterSection(sections.a)
      const bEntries = sections.b === null ? [] : parseRosterSection(sections.b)
      const cLines = sections.c.split('\n').filter((line) => line.startsWith('- '))
      snapshot[role.id] = {
        aMarkers: [...aEntries, ...bEntries]
          .filter((entry) => entry.marker !== null)
          .map((entry) => `${entry.marker} ${entry.id}`),
        b: sections.b,
        cGroups: cLines.map((line) => /^- ([a-z0-9-]+) .*?（(\d+) 位）/.exec(line)?.slice(1, 3).join(':') ?? line),
        d: sections.d,
      }
    }
    expect(snapshot).toMatchSnapshot()
  })
})
