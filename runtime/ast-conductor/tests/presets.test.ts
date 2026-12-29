import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import {
  COMMAND_COMPACT_PACKAGE,
  COMPACTION_BASIC_PACKAGE,
  COMPACTION_GROUP_ID,
  PRESET_GENERATED_HEADER,
  PRESET_PREFIX,
  ROLE_PLUGIN_PACKAGE,
  TOOL_BASH_PACKAGE,
  TOOL_FS_PACKAGE,
  TOOL_FS_SEARCH_PACKAGE,
  TOOL_JOBS_PACKAGE,
  TOOL_PWSH_PACKAGE,
  TOOL_RESULT_PRUNER_CONFIG,
  TOOL_RESULT_PRUNER_PACKAGE,
  buildRolePresets,
  buildRolePersona,
  buildSpecialistPersona,
  loadRuntimeManifestFile,
  presetFilenameForRole,
  presetIdForRole,
  renderRoleDefaultPatch,
  writePresets,
} from '../packages/runtime-dsh/src/presets.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const presetsDir = join(runtimeRoot, 'packages', 'runtime-dsh', 'presets')
const packageRoot = join(runtimeRoot, 'packages', 'runtime-dsh')
const manifest = validateRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown)
const canonicalRoles = manifest.roles
  .filter((role) => role.origin === 'canonical')
  .slice()
  .sort((left, right) => left.id.localeCompare(right.id))
const canonicalRoleIds = new Set(canonicalRoles.map((role) => role.id))
const specialistEntries = Object.entries(manifest.specialists)
  .flatMap(([parentId, group]) => group.specialists.map((specialist) => ({ parentId, specialist })))
  .sort((left, right) => left.specialist.id.localeCompare(right.specialist.id))
const totalPresets = canonicalRoles.length + specialistEntries.length

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function walkFiles(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = join(root, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

describe('role presets generation (T3.2)', () => {
  it('generates one canonical preset per role (14) plus one leaf preset per specialist (92)', () => {
    expect(canonicalRoles).toHaveLength(14)
    expect(canonicalRoles.map((role) => role.id)).toEqual([...manifest.roster.ids].sort())
    expect(specialistEntries).toHaveLength(92)
    expect(totalPresets).toBe(106)

    const files = readdirSync(presetsDir)
      .filter((filename) => filename.endsWith('.patch.yml'))
      .sort()
    const expectedFiles = [
      ...canonicalRoles.map((role) => presetFilenameForRole(role.id)),
      ...specialistEntries.map(({ specialist }) => presetFilenameForRole(specialist.id)),
    ].sort()
    expect(files).toEqual(expectedFiles)
    expect(files).toHaveLength(totalPresets)

    for (const role of canonicalRoles) {
      const path = join(presetsDir, presetFilenameForRole(role.id))
      const content = readFileSync(path, 'utf8')
      const firstLine = content.split('\n', 1)[0] ?? ''
      expect(firstLine).toBe(`# ${PRESET_GENERATED_HEADER}`)
      expect(content).toContain('name: "@deepseek-ai/dsh-agent-preset"')
      expect(content).toContain(`id: "preset-${presetIdForRole(role.id)}"`)
      expect(content).toContain(`id: "${presetIdForRole(role.id)}"`)
      expect(content).toContain(`name: ${JSON.stringify(ROLE_PLUGIN_PACKAGE)}`)
      expect(content).toContain('includeDefaultRoots: false')
      expect(content).toContain('name: "@deepseek-ai/dsh-tool-skill"')
      for (const field of [role.name, role.focus, role.trigger, role.boundary, role.do_not_use_when]) {
        expect(content).toContain(field)
      }
      for (const output of role.outputs) expect(content).toContain(`- ${output}`)
      expect(content).toContain(`role: ${JSON.stringify(role.id)}`)
      expect(content).toContain(`preset: ${JSON.stringify(presetIdForRole(role.id))}`)
    }

    for (const { parentId, specialist } of specialistEntries) {
      const content = readFileSync(join(presetsDir, presetFilenameForRole(specialist.id)), 'utf8')
      const firstLine = content.split('\n', 1)[0] ?? ''
      expect(firstLine).toBe(`# ${PRESET_GENERATED_HEADER}`)
      expect(content).toContain('name: "@deepseek-ai/dsh-agent-preset"')
      expect(content).toContain(`id: "preset-${presetIdForRole(specialist.id)}"`)
      expect(content).toContain(`id: "${presetIdForRole(specialist.id)}"`)
      expect(content).toContain(`name: ${JSON.stringify(ROLE_PLUGIN_PACKAGE)}`)
      expect(content).toContain('includeDefaultRoots: false')
      expect(content).toContain('name: "@deepseek-ai/dsh-tool-skill"')
      expect(content).toContain(`role: ${JSON.stringify(specialist.id)}`)
      expect(content).toContain(`preset: ${JSON.stringify(presetIdForRole(specialist.id))}`)
      // Specialist presets are leaf-shaped: all four skill lists are empty and
      // there is no tool-subagent row (they may not delegate).
      expect(content).toContain('required: []')
      expect(content).toContain('optional: []')
      expect(content).toContain('harnessSpecific: []')
      expect(content).toContain('recommendedExternal: []')
      expect(content).not.toContain('id: "tool-subagent"')
      expect(content).not.toContain('@deepseek-ai/dsh-tool-subagent')
      const parentRole = canonicalRoles.find((role) => role.id === parentId)
      expect(parentRole).toBeDefined()
      const persona = buildSpecialistPersona(manifest, specialist, parentId)
      expect(content).toContain(persona.split('\n')[0])
      expect(content).toContain(`身份: ${specialist.name} (role: ${specialist.id})`)
      expect(content).toContain(`focus: ${specialist.trigger}`)
      expect(content).toContain(`boundary: ${specialist.boundary}`)
      expect(content).toContain(`do_not_use_when: ${specialist.do_not_use_when}`)
      for (const output of specialist.outputs) expect(content).toContain(`- ${output}`)
      for (const input of specialist.required_inputs) expect(content).toContain(`- ${input}`)
      for (const acceptance of specialist.acceptance) expect(content).toContain(`- ${acceptance}`)
      expect(content).toContain(`partners: ${specialist.partners.join(', ')}`)
      expect(content).toContain(`你是被 ${parentRole?.name}（manager: ${parentId}）调用的叶子专家，不能再委派`)
    }
  })

  it('mounts execution tools (fs read/write/edit, search, shell, jobs) in every preset', () => {
    const presets = buildRolePresets(manifest)
    for (const preset of presets) {
      const content = preset.content
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_BASH_PACKAGE)}`)
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_PWSH_PACKAGE)}`)
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_FS_PACKAGE)}`)
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_FS_SEARCH_PACKAGE)}`)
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_JOBS_PACKAGE)}`)
      expect(content, preset.roleId).toContain("disabled: !!js process.platform === 'win32'")
      expect(content, preset.roleId).toContain("disabled: !!js process.platform !== 'win32'")
    }
    const bundle = readFileSync(join(packageRoot, 'profiles', 'bundle.patch.yml'), 'utf8')
    for (const tool of [
      'read',
      'read_image',
      'write',
      'edit',
      'apply_patch',
      'glob',
      'grep',
      'bash',
      'pwsh',
      'job_list',
      'job_output',
      'job_kill',
    ]) {
      expect(bundle).toContain(`          - ${tool}\n`)
    }
  })

  it('declares the compaction group in every preset so auto compact is mounted', () => {
    const presets = buildRolePresets(manifest)
    for (const preset of presets) {
      const content = preset.content
      expect(content, preset.roleId).toContain(`id: ${JSON.stringify(COMPACTION_GROUP_ID)}`)
      expect(content, preset.roleId).toContain('name: "cordis:group"')
      expect(content, preset.roleId).toContain('group: true')
      expect(content, preset.roleId).toContain('compaction: true')
      expect(content, preset.roleId).toContain('toolResultPruner: true')
      expect(content, preset.roleId).toContain('id: "compaction-basic"')
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(COMPACTION_BASIC_PACKAGE)}`)
      expect(content, preset.roleId).toContain('id: "command-compact"')
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(COMMAND_COMPACT_PACKAGE)}`)
      expect(content, preset.roleId).toContain('id: "tool-result-pruner"')
      expect(content, preset.roleId).toContain(`name: ${JSON.stringify(TOOL_RESULT_PRUNER_PACKAGE)}`)
      expect(content, preset.roleId).toContain(`thresholdChars: ${TOOL_RESULT_PRUNER_CONFIG.thresholdChars}`)
      expect(content, preset.roleId).toContain(`headChars: ${TOOL_RESULT_PRUNER_CONFIG.headChars}`)
      expect(content, preset.roleId).toContain(`tailChars: ${TOOL_RESULT_PRUNER_CONFIG.tailChars}`)
      // compaction-basic relies on dsh defaults, not probe-sized overrides.
      expect(content, preset.roleId).not.toContain('thresholdRatio:')
      expect(content, preset.roleId).not.toContain('retainTokens:')
    }
  })

  it('keeps each preset to its own identity, boundary and skills', () => {
    const presets = buildRolePresets(manifest)
    expect(presets).toHaveLength(totalPresets)
    const seenOrders = new Set<number>()
    for (const preset of presets) {
      expect(seenOrders.has(preset.order), `order ${preset.order}`).toBe(false)
      seenOrders.add(preset.order)
    }
    const canonicalOrderMax = Math.max(
      ...presets.filter((preset) => canonicalRoleIds.has(preset.roleId)).map((preset) => preset.order),
    )
    for (const preset of presets.filter((candidate) => !canonicalRoleIds.has(candidate.roleId))) {
      expect(preset.order).toBeGreaterThan(canonicalOrderMax)
    }
    for (const preset of presets.filter((candidate) => canonicalRoleIds.has(candidate.roleId))) {
      const role = canonicalRoles.find((candidate) => candidate.id === preset.roleId)
      expect(role).toBeDefined()
      if (role === undefined) continue
      expect(preset.presetId).toBe(`${PRESET_PREFIX}${role.id}`)
      expect(preset.name).toBe(role.name)
      expect(preset.persona).toBe(buildRolePersona(role, preset.presetId, manifest))
      expect(preset.persona).toContain(`身份: ${role.name} (role: ${role.id})`)
      expect(preset.persona).toContain(`focus: ${role.focus}`)
      expect(preset.persona).toContain(`trigger: ${role.trigger}`)
      expect(preset.persona).toContain(`boundary: ${role.boundary}`)
      expect(preset.persona).toContain(`do_not_use_when: ${role.do_not_use_when}`)
      expect(preset.persona).toContain('交付型任务才产出以下 outputs 交付物；是否属于交付型任务由你判断')
      for (const output of role.outputs) expect(preset.persona).toContain(`- ${output}`)
      if (role.id === manifest.hierarchy.coordinator) {
        expect(preset.persona).toContain('协调职责:')
        expect(preset.persona).toContain('简单问题或你本人足以判断的问题：直接回答')
        expect(preset.persona).toContain('先只问一个澄清问题')
        expect(preset.persona).toContain('用 ast_delegate 组织下级 C-suite')
        expect(preset.persona).toContain('拿到结果后综合作答')
        expect(preset.persona).toContain('意图路由参考（来自 runtime manifest 的 intent 配置；这是参考，不是关键词表')
        expect(preset.persona).toContain(`policy: ${manifest.intent.policy}`)
        for (const route of manifest.intent.routes) {
          expect(preset.persona).toContain(`intent: ${route.intent} | primary: ${route.primary}`)
        }
        expect(preset.persona).toContain(`escalation: primary=${manifest.intent.escalation.primary}`)
        expect(preset.persona).toContain(`fallback: ${manifest.intent.fallback}`)
      } else {
        expect(preset.persona).not.toContain('协调职责:')
        expect(preset.persona).not.toContain('意图路由参考')
      }
      expect(preset.skills.required).toEqual(role.skills.required)
      expect(preset.skills.optional).toEqual(role.skills.optional)
      expect(preset.skills.harnessSpecific).toEqual(role.skills.harness_specific)
      expect(preset.skills.recommendedExternal).toEqual(role.skills.recommended_external)

      const onDisk = readFileSync(join(presetsDir, presetFilenameForRole(role.id)), 'utf8')
      for (const other of canonicalRoles) {
        if (other.id === role.id) continue
        expect(onDisk).not.toContain(`preset-${presetIdForRole(other.id)}`)
        expect(onDisk).not.toContain(`角色 ID: ${other.id}）`)
        expect(onDisk).not.toContain(`role: ${JSON.stringify(other.id)}`)
      }
    }
  })

  it('regenerates deterministically and idempotently without drift', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ast-presets-'))
    tempDirs.push(outDir)

    const first = writePresets({ manifestPath, outDir })
    expect(first.presets).toHaveLength(totalPresets)
    expect(first.written).toHaveLength(totalPresets)
    expect(first.unchanged).toEqual([])
    const firstContents = new Map(
      readdirSync(outDir)
        .sort()
        .map((filename) => [filename, readFileSync(join(outDir, filename), 'utf8')]),
    )
    expect(firstContents.size).toBe(totalPresets)

    const second = writePresets({ manifestPath, outDir })
    expect(second.written).toEqual([])
    expect(second.unchanged).toHaveLength(totalPresets)
    for (const [filename, content] of firstContents) {
      expect(readFileSync(join(outDir, filename), 'utf8')).toBe(content)
    }

    // The committed generated files must match a fresh render from the manifest.
    for (const preset of first.presets) {
      const filename = preset.relativePath.split('/').pop()
      expect(filename).toBeDefined()
      if (filename === undefined) continue
      expect(readFileSync(join(presetsDir, filename), 'utf8')).toBe(preset.content)
      expect(loadRuntimeManifestFile(manifestPath).contract_hash).toBe(first.contractHash)
    }
  })

  it('lists the bundle patch and every generated preset in package.json dsh.bundle.patch', () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      name: string
      dsh?: { manifestVersion?: number; bundle?: { patch?: string[] } }
      exports?: Record<string, string>
    }
    expect(pkg.name).toBe('@ast/runtime-dsh')
    expect(pkg.dsh?.manifestVersion).toBe(1)
    const patches = pkg.dsh?.bundle?.patch ?? []
    expect(patches[0]).toBe('./profiles/bundle.patch.yml')
    expect(patches.slice(1)).toEqual(
      buildRolePresets(manifest).map((preset) => `./${preset.relativePath}`),
    )
    expect(patches).toHaveLength(totalPresets + 1)
    for (const patch of patches) expect(existsSync(join(packageRoot, patch))).toBe(true)
    expect(pkg.exports?.['./role-plugin']).toBe('./src/role-plugin.mjs')
    expect(existsSync(join(packageRoot, 'src', 'role-plugin.mjs'))).toBe(true)

    const pluginManifest = JSON.parse(readFileSync(join(packageRoot, 'dsh-plugin.json'), 'utf8')) as {
      profile?: string
      bundles?: string[]
      rolePlugin?: string
    }
    expect(pluginManifest.profile).toBe('ast-conductor')
    expect(pluginManifest.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-sdk-preset',
      '@ast/runtime-dsh',
    ])
    expect(pluginManifest.rolePlugin).toBe(ROLE_PLUGIN_PACKAGE)
  })

  it('renders a per-role launch patch that selects ast-<role>', () => {
    for (const role of canonicalRoles) {
      const patch = renderRoleDefaultPatch(role.id)
      expect(patch).toContain('# GENERATED — do not edit by hand')
      expect(patch).toContain('- id: "agent-preset-registry"')
      expect(patch).toContain(`default: ${JSON.stringify(presetIdForRole(role.id))}`)
    }
    const specialistPatch = renderRoleDefaultPatch('frontend-developer')
    expect(specialistPatch).toContain('default: "ast-frontend-developer"')
    expect(() => renderRoleDefaultPatch('bad/id')).toThrow()
  })

  it('writes only preset patch files and never creates SKILL.md', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ast-presets-skill-'))
    tempDirs.push(outDir)
    const result = writePresets({ manifestPath, outDir })
    const written = walkFiles(outDir).map((file) => file.slice(outDir.length + 1)).sort()
    expect(written).toHaveLength(totalPresets)
    expect(written.every((file) => /^ast-[a-z0-9-]+\.patch\.yml$/.test(file))).toBe(true)
    expect(result.presets.every((preset) => !preset.relativePath.endsWith('SKILL.md'))).toBe(true)

    const packageFiles = walkFiles(packageRoot)
    expect(packageFiles.some((file) => file.endsWith('SKILL.md'))).toBe(false)
    const presetDirEntries = readdirSync(presetsDir)
    expect(presetDirEntries).toHaveLength(totalPresets)
    for (const filename of presetDirEntries) {
      const stat = statSync(join(presetsDir, filename))
      expect(stat.isFile()).toBe(true)
    }
  })
})
