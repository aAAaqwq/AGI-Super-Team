import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import {
  PRESET_GENERATED_HEADER,
  PRESET_PREFIX,
  ROLE_PLUGIN_PACKAGE,
  buildRolePresets,
  buildRolePersona,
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
  it('generates exactly one generated preset per canonical role (14)', () => {
    expect(canonicalRoles).toHaveLength(14)
    expect(canonicalRoles.map((role) => role.id)).toEqual([...manifest.roster.ids].sort())

    const files = readdirSync(presetsDir)
      .filter((filename) => filename.endsWith('.patch.yml'))
      .sort()
    expect(files).toEqual(canonicalRoles.map((role) => presetFilenameForRole(role.id)).sort())
    expect(files).toHaveLength(14)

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
  })

  it('keeps each preset to its own identity, boundary and skills', () => {
    const presets = buildRolePresets(manifest)
    expect(presets).toHaveLength(14)
    const seenOrders = new Set<number>()
    for (const preset of presets) {
      const role = canonicalRoles.find((candidate) => candidate.id === preset.roleId)
      expect(role).toBeDefined()
      if (role === undefined) continue
      expect(preset.presetId).toBe(`${PRESET_PREFIX}${role.id}`)
      expect(preset.name).toBe(role.name)
      expect(preset.persona).toBe(buildRolePersona(role, preset.presetId))
      expect(preset.persona).toContain(`身份: ${role.name} (role: ${role.id})`)
      expect(preset.persona).toContain(`focus: ${role.focus}`)
      expect(preset.persona).toContain(`trigger: ${role.trigger}`)
      expect(preset.persona).toContain(`boundary: ${role.boundary}`)
      expect(preset.persona).toContain(`do_not_use_when: ${role.do_not_use_when}`)
      for (const output of role.outputs) expect(preset.persona).toContain(`- ${output}`)
      expect(preset.skills.required).toEqual(role.skills.required)
      expect(preset.skills.optional).toEqual(role.skills.optional)
      expect(preset.skills.harnessSpecific).toEqual(role.skills.harness_specific)
      expect(preset.skills.recommendedExternal).toEqual(role.skills.recommended_external)
      expect(seenOrders.has(preset.order)).toBe(false)
      seenOrders.add(preset.order)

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
    expect(first.presets).toHaveLength(14)
    expect(first.written).toHaveLength(14)
    expect(first.unchanged).toEqual([])
    const firstContents = new Map(
      readdirSync(outDir)
        .sort()
        .map((filename) => [filename, readFileSync(join(outDir, filename), 'utf8')]),
    )

    const second = writePresets({ manifestPath, outDir })
    expect(second.written).toEqual([])
    expect(second.unchanged).toHaveLength(14)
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
    expect(patches.slice(1)).toEqual(canonicalRoles.map((role) => `./presets/${presetFilenameForRole(role.id)}`))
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
    expect(() => renderRoleDefaultPatch('bad/id')).toThrow()
  })

  it('writes only preset patch files and never creates SKILL.md', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ast-presets-skill-'))
    tempDirs.push(outDir)
    const result = writePresets({ manifestPath, outDir })
    const written = walkFiles(outDir).map((file) => file.slice(outDir.length + 1)).sort()
    expect(written).toHaveLength(14)
    expect(written.every((file) => /^ast-[a-z0-9-]+\.patch\.yml$/.test(file))).toBe(true)
    expect(result.presets.every((preset) => !preset.relativePath.endsWith('SKILL.md'))).toBe(true)

    const packageFiles = walkFiles(packageRoot)
    expect(packageFiles.some((file) => file.endsWith('SKILL.md'))).toBe(false)
    const presetDirEntries = readdirSync(presetsDir)
    expect(presetDirEntries).toHaveLength(14)
    for (const filename of presetDirEntries) {
      const stat = statSync(join(presetsDir, filename))
      expect(stat.isFile()).toBe(true)
    }
  })
})
