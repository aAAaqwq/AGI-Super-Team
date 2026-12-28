import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES, AstError, validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import {
  HOST_MAX_ACTIVE_SUBAGENTS,
  SUBAGENT_PROVIDER,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_PACKAGE,
  TREE_CONCURRENCY,
  assertDelegationAllowed,
  buildRoleDelegationPolicies,
  buildRoleDelegationPolicy,
  evaluateDelegationAllowed,
  type DelegationRequest,
} from '../../packages/runtime-dsh/src/subagent-bridge.js'
import {
  PRESET_GENERATED_HEADER,
  buildRolePresets,
  loadRuntimeManifestFile,
  presetFilenameForRole,
  presetIdForRole,
  renderCeoDelegateMcpPatch,
  writePresets,
} from '../../packages/runtime-dsh/src/presets.js'
import {
  PROFILE_NAME,
  checkProfile,
  initProfile,
  probeDsh,
} from '../../packages/runtime-dsh/src/profile.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const presetsDir = join(runtimeRoot, 'packages', 'runtime-dsh', 'presets')
const runtimePackageDir = join(runtimeRoot, 'packages', 'runtime-dsh')
const manifest: RuntimeManifest = loadRuntimeManifestFile(manifestPath)

const canonicalRoles = manifest.roles
  .filter((role) => role.origin === 'canonical')
  .slice()
  .sort((left, right) => left.id.localeCompare(right.id))
const canonicalRoleIds = canonicalRoles.map((role) => role.id)
const allPresets = buildRolePresets(manifest)
const presetIds = allPresets.map((preset) => preset.presetId)
const specialistEntries = Object.entries(manifest.specialists)
  .flatMap(([parentId, group]) => group.specialists.map((specialist) => ({ parentId, specialist })))
  .sort((left, right) => left.specialist.id.localeCompare(right.specialist.id))
const policies = buildRoleDelegationPolicies(manifest)

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-subagent-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function expectAstErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, `expected AstError ${code}`).toBeInstanceOf(AstError)
  expect((caught as AstError).code).toBe(code)
}

function parseAllowedPresets(content: string): string[] {
  const lines = content.split('\n')
  const start = lines.findIndex((line) => line.trim() === 'allowedAgentPresets:')
  if (start === -1) return []
  const itemIndent = lines[start + 1]?.search(/\S/) ?? 0
  const values: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const indent = line.search(/\S/)
    if (line.trim().length === 0) continue
    if (indent < itemIndent) break
    const match = /^-\s+"?([^"\s]+)"?$/.exec(line.trim())
    if (match?.[1] !== undefined) values.push(match[1])
  }
  return values
}

function parseMaxDepth(content: string): number | null {
  const match = /^\s+maxDepth:\s+(\d+)\s*$/m.exec(content)
  return match?.[1] !== undefined ? Number(match[1]) : null
}

function parseAgentPreset(content: string): string | null {
  const match = /^\s+agentPreset:\s+"?([^"\s]+)"?\s*$/m.exec(content)
  return match?.[1] ?? null
}

function validDelegation(request: Partial<DelegationRequest> & Pick<DelegationRequest, 'callerRole' | 'targetRole'>): DelegationRequest {
  return {
    currentDepth: 0,
    activeChildren: 0,
    ...request,
  }
}

describe('subagent delegation policy derivation (T3.5)', () => {
  it('allows only the coordinator and managers to delegate; leaves and Governor never', () => {
    const coordinator = manifest.hierarchy.coordinator
    expect(policies[coordinator]?.kind).toBe('coordinator')
    expect(policies[coordinator]?.canDelegate).toBe(true)
    expect(policies.governor?.kind).toBe('governor')
    expect(policies.governor?.canDelegate).toBe(false)
    expect(policies.governor?.maxDepth).toBe(0)

    for (const roleId of Object.keys(manifest.hierarchy.managers)) {
      expect(policies[roleId]?.kind).toBe('manager')
      expect(policies[roleId]?.canDelegate).toBe(true)
    }
    const leafIds = canonicalRoleIds.filter(
      (roleId) => roleId !== coordinator && !Object.hasOwn(manifest.hierarchy.managers, roleId) && roleId !== 'governor',
    )
    expect(leafIds.length).toBeGreaterThan(0)
    for (const roleId of leafIds) {
      expect(policies[roleId]?.kind).toBe('leaf')
      expect(policies[roleId]?.canDelegate).toBe(false)
      expect(policies[roleId]?.maxDepth).toBe(0)
      expect(policies[roleId]?.allowedTargets).toEqual([])
      expect(policies[roleId]?.allowedAgentPresets).toEqual([])
      expect(policies[roleId]?.mountsSubagentTool).toBe(false)
    }
  })

  it('gives specialists leaf policies and accepts them as manager targets but not coordinator targets', () => {
    expect(specialistEntries).toHaveLength(92)
    for (const { specialist } of specialistEntries) {
      const policy = buildRoleDelegationPolicy(manifest, specialist.id)
      expect(policy.kind).toBe('specialist')
      expect(policy.presetId).toBe(presetIdForRole(specialist.id))
      expect(policy.canDelegate).toBe(false)
      expect(policy.maxDepth).toBe(0)
      expect(policy.maxConcurrentChildren).toBe(0)
      expect(policy.allowedTargets).toEqual([])
      expect(policy.allowedAgentPresets).toEqual([])
      expect(policy.defaultAgentPreset).toBeNull()
      expect(policy.mountsSubagentTool).toBe(false)
    }
    expectAstErrorCode(
      () => buildRoleDelegationPolicy(manifest, 'not-a-specialist'),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )

    expect(
      evaluateDelegationAllowed(
        manifest,
        validDelegation({ callerRole: 'cto', targetRole: 'frontend-developer', currentDepth: 1 }),
      ),
    ).toMatchObject({ allowed: true })
    expect(
      evaluateDelegationAllowed(
        manifest,
        validDelegation({ callerRole: 'cto', targetRole: 'ast-frontend-developer', currentDepth: 1 }),
      ),
    ).toMatchObject({ allowed: true })
    expect(
      evaluateDelegationAllowed(
        manifest,
        validDelegation({ callerRole: 'cco', targetRole: 'xiaohongshu-operator', currentDepth: 1 }),
      ),
    ).toMatchObject({ allowed: true })

    // Leaf callers and specialists cannot delegate; the coordinator only reaches roster roles.
    for (const request of [
      { callerRole: 'pe', targetRole: 'frontend-developer' },
      { callerRole: 'governor', targetRole: 'frontend-developer' },
      { callerRole: 'frontend-developer', targetRole: 'pe' },
      { callerRole: 'frontend-developer', targetRole: 'frontend-developer' },
      { callerRole: 'ceo', targetRole: 'frontend-developer' },
    ]) {
      expect(
        evaluateDelegationAllowed(manifest, validDelegation({ ...request, currentDepth: 0 })),
        `${request.callerRole} -> ${request.targetRole}`,
      ).toMatchObject({ allowed: false, code: AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN })
    }
  })

  it('derives coordinator targets from the roster and manager targets from role_refs + subagents', () => {
    const coordinator = manifest.hierarchy.coordinator
    const ceo = policies[coordinator]
    expect(ceo).toBeDefined()
    if (ceo === undefined) return
    expect(ceo.allowedTargets).toEqual(manifest.roster.ids.filter((id) => id !== coordinator).sort())
    expect(ceo.maxDepth).toBe(2)
    // The coordinator delegates through ast_delegate, not dsh's native subagent.
    expect(ceo.mountsSubagentTool).toBe(false)
    expect(ceo.defaultAgentPreset).toBeNull()
    expect(ceo.maxConcurrentChildren).toBe(manifest.hierarchy.recommended_max_threads)
    // Coordinator can reach C-suite, PE and Governor once they exist as ast-* presets.
    for (const target of manifest.hierarchy.managers ? Object.keys(manifest.hierarchy.managers) : []) {
      expect(ceo.allowedAgentPresets).toContain(presetIdForRole(target))
    }
    expect(ceo.allowedAgentPresets).toContain(presetIdForRole('pe'))
    expect(ceo.allowedAgentPresets).toContain(presetIdForRole('governor'))
    expect(ceo.allowedAgentPresets).not.toContain(presetIdForRole(coordinator))

    for (const [managerId, manager] of Object.entries(manifest.hierarchy.managers)) {
      const policy = policies[managerId]
      expect(policy).toBeDefined()
      if (policy === undefined) continue
      const targets = [...new Set([...manager.role_refs, ...manager.subagents])].sort()
      expect(policy.allowedTargets).toEqual(targets)
      // Specialists now have generated ast-* presets, so every legal target is callable.
      const expectedAllowedPresets = targets
        .map((target) => presetIdForRole(target))
        .filter((presetId) => presetIds.includes(presetId))
        .sort()
      expect(policy.allowedAgentPresets).toEqual(expectedAllowedPresets)
      expect(policy.maxDepth).toBe(2)
      expect(policy.maxConcurrentChildren).toBe(
        Math.min(manager.max_concurrent_children, manifest.hierarchy.recommended_max_threads),
      )
      expect(policy.mountsSubagentTool).toBe(true)
      expect(policy.defaultAgentPreset).toBe(expectedAllowedPresets[0])
      for (const presetId of policy.allowedAgentPresets) expect(presetIds).toContain(presetId)
    }

    // All managers are now mounted; CTO reaches PE plus every direct specialist.
    const cto = policies.cto
    expect(cto?.allowedAgentPresets).toHaveLength(23)
    expect(cto?.allowedAgentPresets).toContain('ast-pe')
    expect(cto?.allowedAgentPresets).toContain('ast-frontend-developer')
    expect(cto?.mountsSubagentTool).toBe(true)
    expect(cto?.defaultAgentPreset).toBe(cto?.allowedAgentPresets[0])
    const cco = policies.cco
    expect(cco?.allowedAgentPresets).toHaveLength(19)
    expect(cco?.mountsSubagentTool).toBe(true)
    expect(cco?.defaultAgentPreset).toBe(cco?.allowedAgentPresets[0])
  })

  it('filters allowedAgentPresets to the presets that actually exist', () => {
    const limited = buildRoleDelegationPolicy(manifest, 'ceo', { availablePresetIds: ['ast-cto'] })
    expect(limited.allowedAgentPresets).toEqual(['ast-cto'])
    expect(limited.defaultAgentPreset).toBeNull()
    expect(limited.mountsSubagentTool).toBe(false)

    const managerLimited = buildRoleDelegationPolicy(manifest, 'cto', { availablePresetIds: ['ast-pe'] })
    expect(managerLimited.allowedAgentPresets).toEqual(['ast-pe'])
    expect(managerLimited.defaultAgentPreset).toBe('ast-pe')
    expect(managerLimited.mountsSubagentTool).toBe(true)

    const none = buildRoleDelegationPolicy(manifest, 'cto', { availablePresetIds: ['ast-cfo'] })
    expect(none.allowedTargets).toContain('pe')
    expect(none.allowedAgentPresets).toEqual([])
    expect(none.defaultAgentPreset).toBeNull()
    expect(none.mountsSubagentTool).toBe(false)
  })

  it('exposes tree-level concurrency metadata separately from per-role limits', () => {
    expect(HOST_MAX_ACTIVE_SUBAGENTS).toBe(8)
    expect(TREE_CONCURRENCY).toEqual({
      hostSetting: 'subagent.maxActiveSubagents',
      hostDefaultMaxActiveSubagents: 8,
      scope: 'per-root-tree',
    })
    expect(policies.ceo?.treeMaxActiveSubagents).toBe(8)
    expect(policies.ceo?.recommendedMaxThreads).toBe(manifest.hierarchy.recommended_max_threads)
    expect(policies.ceo?.maxConcurrentChildren).toBe(manifest.hierarchy.recommended_max_threads)
    for (const managerId of Object.keys(manifest.hierarchy.managers)) {
      expect(policies[managerId]?.treeMaxActiveSubagents).toBe(8)
    }
  })
})

describe('generated role presets carry delegation config', () => {
  it('emits tool-subagent for managers with legal ast-* targets only; the coordinator uses ast_delegate', () => {
    const presets = buildRolePresets(manifest)
    expect(presets).toHaveLength(106)

    for (const preset of presets) {
      expect(preset.delegation).toEqual(policies[preset.roleId])
      const content = readFileSync(join(presetsDir, presetFilenameForRole(preset.roleId)), 'utf8')
      expect(content.split('\n', 1)[0]).toBe(`# ${PRESET_GENERATED_HEADER}`)
      expect(content).toContain(`id: "preset-${presetIdForRole(preset.roleId)}"`)

      if (!preset.delegation.mountsSubagentTool) {
        expect(content).not.toContain(SUBAGENT_TOOL_PACKAGE)
        expect(content).not.toContain('id: "tool-subagent"')
        continue
      }

      expect(preset.delegation.kind).toBe('manager')
      expect(content).toContain(`id: "tool-subagent"`)
      expect(content).toContain(`name: ${JSON.stringify(SUBAGENT_TOOL_PACKAGE)}`)
      expect(content).toContain(`provider: ${JSON.stringify(SUBAGENT_PROVIDER)}`)
      expect(content).toContain(`toolName: ${JSON.stringify(SUBAGENT_TOOL_NAME)}`)
      expect(parseMaxDepth(content)).toBe(2)
      const allowed = parseAllowedPresets(content)
      expect(allowed).toEqual(preset.delegation.allowedAgentPresets)
      expect(allowed.length).toBeGreaterThan(0)
      for (const id of allowed) {
        expect(id).toMatch(/^ast-[a-z0-9-]+$/)
        expect(presetIds).toContain(id)
        expect(id).not.toBe(preset.delegation.presetId)
      }
      const defaultPreset = parseAgentPreset(content)
      expect(defaultPreset).not.toBeNull()
      expect(allowed).toContain(defaultPreset)
    }

    const ceoPolicy = policies.ceo
    expect(ceoPolicy?.mountsSubagentTool).toBe(false)
    expect(ceoPolicy?.allowedAgentPresets).toHaveLength(13)
    const ceoContent = readFileSync(join(presetsDir, presetFilenameForRole('ceo')), 'utf8')
    expect(ceoContent).not.toContain(SUBAGENT_TOOL_PACKAGE)
    expect(ceoContent).not.toContain('id: "tool-subagent"')
    // The MCP row is injected at launch (dynamic URL), never baked into the
    // generated preset where a dead URL would fail CEO startup.
    expect(ceoContent).not.toContain('@deepseek-ai/dsh-mcp-client')
    const ctoContent = readFileSync(join(presetsDir, presetFilenameForRole('cto')), 'utf8')
    const ctoAllowed = parseAllowedPresets(ctoContent)
    const ctoPolicy = policies.cto
    expect(ctoAllowed).toEqual(ctoPolicy?.allowedAgentPresets)
    expect(ctoAllowed).toHaveLength(23)
    expect(ctoAllowed).toContain('ast-pe')
    expect(ctoAllowed).toContain('ast-frontend-developer')
    expect(parseMaxDepth(ctoContent)).toBe(2)

    // Leaves, specialists and the independent Governor must not mount the delegation tool.
    for (const roleId of ['pe', 'governor', 'frontend-developer']) {
      const content = readFileSync(join(presetsDir, presetFilenameForRole(roleId)), 'utf8')
      expect(content).not.toContain(SUBAGENT_TOOL_PACKAGE)
      expect(buildRoleDelegationPolicy(manifest, roleId).maxDepth).toBe(0)
      expect(buildRoleDelegationPolicy(manifest, roleId).canDelegate).toBe(false)
      expect(buildRoleDelegationPolicy(manifest, roleId).mountsSubagentTool).toBe(false)
    }
  })

  it('regenerates idempotently with the same delegation rows', () => {
    const outDir = tempRoot('ast-subagent-presets-')
    const first = writePresets({ manifestPath, outDir })
    expect(first.presets).toHaveLength(106)
    expect(first.written).toHaveLength(106)
    expect(first.unchanged).toEqual([])
    const snapshot = new Map(
      readdirSync(outDir)
        .sort()
        .map((filename) => [filename, readFileSync(join(outDir, filename), 'utf8')]),
    )

    const second = writePresets({ manifestPath, outDir })
    expect(second.written).toEqual([])
    expect(second.unchanged).toHaveLength(106)
    for (const [filename, content] of snapshot) {
      expect(readFileSync(join(outDir, filename), 'utf8')).toBe(content)
    }

    // Committed files must equal a fresh render from the manifest.
    for (const preset of buildRolePresets(manifest)) {
      const filename = presetFilenameForRole(preset.roleId)
      expect(readFileSync(join(presetsDir, filename), 'utf8')).toBe(preset.content)
      expect(readFileSync(join(outDir, filename), 'utf8')).toBe(preset.content)
    }
  })
})

describe('assertDelegationAllowed enforcement', () => {
  it('allows legal coordinator -> manager -> leaf delegation paths', () => {
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: 0 })),
    ).not.toThrow()
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'pe', currentDepth: 1 })),
    ).not.toThrow()
    // Preset-id spelling is accepted for the same target.
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'ast-pe', currentDepth: 1 })),
    ).not.toThrow()
    // Manifest-level specialist targets are legal for their manager.
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'ai-engineer', currentDepth: 1 })),
    ).not.toThrow()
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cfo', targetRole: 'financial-analyst', currentDepth: 1 })),
    ).not.toThrow()
    // Coordinator can directly reach canonical PE/Governor roles.
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'pe', currentDepth: 0 })),
    ).not.toThrow()
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'governor', currentDepth: 0 })),
    ).not.toThrow()
  })

  it('rejects non-whitelisted, cross-manager, self, leaf and Governor delegation', () => {
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'ui-designer' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'cfo' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'ai-engineer' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'ceo' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'not-a-role' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'pe', targetRole: 'cto' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'governor', targetRole: 'cto' })),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
  })

  it('rejects delegation beyond maxDepth with AST_DEPTH_EXCEEDED', () => {
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(manifest, validDelegation({ callerRole: 'cto', targetRole: 'pe', currentDepth: 2 })),
      AST_ERROR_CODES.AST_DEPTH_EXCEEDED,
    )
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: 2 })),
      AST_ERROR_CODES.AST_DEPTH_EXCEEDED,
    )
    expect(() =>
      assertDelegationAllowed(manifest, validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: 1 })),
    ).not.toThrow()
  })

  it('rejects concurrent children beyond per-role and tree limits', () => {
    const ctoLimit = policies.cto?.maxConcurrentChildren ?? 0
    expect(ctoLimit).toBeGreaterThan(0)
    expect(() =>
      assertDelegationAllowed(
        manifest,
        validDelegation({ callerRole: 'cto', targetRole: 'pe', currentDepth: 1, activeChildren: ctoLimit - 1 }),
      ),
    ).not.toThrow()
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(
          manifest,
          validDelegation({ callerRole: 'cto', targetRole: 'pe', currentDepth: 1, activeChildren: ctoLimit }),
        ),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )

    const ceoLimit = policies.ceo?.maxConcurrentChildren ?? 0
    expect(ceoLimit).toBeGreaterThan(0)
    expect(() =>
      assertDelegationAllowed(
        manifest,
        validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: 0, activeChildren: ceoLimit - 1 }),
      ),
    ).not.toThrow()
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(
          manifest,
          validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: 0, activeChildren: ceoLimit }),
        ),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )

    expectAstErrorCode(
      () =>
        assertDelegationAllowed(
          manifest,
          validDelegation({
            callerRole: 'ceo',
            targetRole: 'cto',
            currentDepth: 0,
            activeTreeChildren: HOST_MAX_ACTIVE_SUBAGENTS,
          }),
        ),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expect(() =>
      assertDelegationAllowed(
        manifest,
        validDelegation({
          callerRole: 'ceo',
          targetRole: 'cto',
          currentDepth: 0,
          activeTreeChildren: HOST_MAX_ACTIVE_SUBAGENTS - 1,
        }),
      ),
    ).not.toThrow()
  })

  it('fails loud on malformed requests and exposes evaluateDelegationAllowed decisions', () => {
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(
          manifest,
          validDelegation({ callerRole: 'ceo', targetRole: 'cto', currentDepth: -1 }),
        ),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () =>
        assertDelegationAllowed(
          manifest,
          validDelegation({ callerRole: 'ceo', targetRole: 'cto', activeChildren: -1 }),
        ),
      AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN,
    )
    expectAstErrorCode(
      () => assertDelegationAllowed(manifest, validDelegation({ callerRole: 'wizard', targetRole: 'cto' })),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )

    const allowed = evaluateDelegationAllowed(
      manifest,
      validDelegation({ callerRole: 'cto', targetRole: 'pe', currentDepth: 1 }),
    )
    expect(allowed).toMatchObject({ allowed: true })
    expect(allowed.code).toBeUndefined()

    const denied = evaluateDelegationAllowed(
      manifest,
      validDelegation({ callerRole: 'cto', targetRole: 'ui-designer' }),
    )
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
  })
})

function findDeepseekAiDir(bin: string): string | null {
  const candidates = [
    resolve(dirname(bin), '..', '@deepseek-ai'),
    resolve(dirname(bin), '..', 'node_modules', '@deepseek-ai'),
    '/tmp/dsh-spike/app/node_modules/@deepseek-ai',
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'dsh-llm'))) return dir
  }
  return null
}

function findRealDsh(): { bin: string; deepseekAiDir: string | null } | null {
  const candidates: string[] = []
  const fromEnv = process.env.DSH_BIN?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) candidates.push(fromEnv)
  const spikeBin = '/tmp/dsh-spike/app/node_modules/.bin/dsh'
  if (existsSync(spikeBin)) candidates.push(spikeBin)
  candidates.push('dsh')
  for (const bin of candidates) {
    if (bin !== 'dsh' && !existsSync(bin)) continue
    const probed = probeDsh({ dshBin: bin })
    if (probed.ok) return { bin, deepseekAiDir: findDeepseekAiDir(bin) }
  }
  console.warn(`[subagent.test] 跳过真实 dsh 验证：未找到 ${'0.3.0-rc.4'}（设置 DSH_BIN 或准备 /tmp/dsh-spike/app/node_modules/.bin/dsh）`)
  return null
}

const realDsh = findRealDsh()

function runDsh(bin: string, args: string[], dshHome: string, cwd: string) {
  return spawnSync(bin, ['--profile', PROFILE_NAME, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_AGENTS_HOME: join(dshHome, 'agents'),
      DSH_TELEMETRY_DISABLED: '1',
    },
  })
}

function presetSections(dump: string): Map<string, string> {
  const lines = dump.split('\n')
  const starts: Array<{ roleId: string; line: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^- id: preset-ast-([a-z0-9-]+)$/.exec(lines[index] ?? '')
    if (match?.[1] !== undefined) starts.push({ roleId: match[1], line: index })
  }
  const sections = new Map<string, string>()
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const next = starts[index + 1]
    if (start === undefined) continue
    const end = next?.line ?? lines.length
    sections.set(start.roleId, lines.slice(start.line, end).join('\n'))
  }
  return sections
}

describe('real dsh dump-config validation', () => {
  it.skipIf(realDsh === null)(
    'loads generated delegation rows in the ast-conductor profile without breaking presets or web profile',
    () => {
      if (realDsh === null) return
      const root = tempRoot('ast-subagent-dsh-')
      const dshHome = join(root, 'dsh-home')
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true })

      // Sentinel web profile: must remain untouched.
      const webDir = join(dshHome, 'profiles', 'web')
      mkdirSync(webDir, { recursive: true })
      const webPackage = '{"name":"web-sentinel","dsh":{"profile":{"bundles":["sentinel"]}}}\n'
      const webPatch = '# web sentinel patch\n- id: web-user-entry\n  config: {}\n'
      writeFileSync(join(webDir, 'package.json'), webPackage, 'utf8')
      writeFileSync(join(webDir, 'cordis.patch.yml'), webPatch, 'utf8')

      const init = initProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir })
      expect(init.ok).toBe(true)
      expect(init.issues).toEqual([])
      expect(readFileSync(join(webDir, 'package.json'), 'utf8')).toBe(webPackage)
      expect(readFileSync(join(webDir, 'cordis.patch.yml'), 'utf8')).toBe(webPatch)
      expect(checkProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir }).ok).toBe(true)

      const dumped = runDsh(realDsh.bin, ['--dump-config'], dshHome, workspace)
      expect(dumped.status, dumped.stderr).toBe(0)
      const config = dumped.stdout
      expect(config).toContain('default: ast-ceo')
      expect(config).not.toMatch(/^\s*name: web-app/m)
      for (const roleId of canonicalRoleIds) {
        expect(config).toContain(`preset-${presetIdForRole(roleId)}`)
      }
      for (const { specialist } of specialistEntries) {
        expect(config).toContain(`preset-${presetIdForRole(specialist.id)}`)
      }

      const sections = presetSections(config)
      expect(sections.size).toBe(106)
      const ceo = sections.get('ceo') ?? ''
      // The coordinator delegates through ast_delegate, not native tool-subagent.
      expect(ceo).not.toContain(SUBAGENT_TOOL_PACKAGE)
      expect(ceo).not.toContain('id: tool-subagent')
      expect(ceo).not.toContain('allowedAgentPresets:')
      // Every generated preset carries the compaction group (Host rows are disabled).
      expect(ceo).toContain('compaction-basic')
      expect(ceo).toContain('tool-result-pruner')
      // Dynamic-URL MCP row is injected via launch patch, not the static preset.
      expect(ceo).not.toContain('@deepseek-ai/dsh-mcp-client')

      const cto = sections.get('cto') ?? ''
      expect(cto).toContain(SUBAGENT_TOOL_PACKAGE)
      expect(cto).toContain('agentPreset: ast-ai-engineer')
      expect(cto).toContain('- ast-pe')
      expect(cto).toContain('- ast-frontend-developer')
      expect(cto).toContain('maxDepth: 2')
      expect(cto).not.toContain('ast-cfo')
      expect(cto).toContain('compaction-basic')

      // Every manager now has callable specialist presets; CCO had none before.
      const cco = sections.get('cco') ?? ''
      expect(cco).toContain(SUBAGENT_TOOL_PACKAGE)
      expect(cco).toContain('agentPreset: ast-ai-citation-strategist')
      expect(cco).toContain('- ast-xiaohongshu-operator')
      expect(cco).toContain('maxDepth: 2')

      for (const roleId of ['pe', 'governor', 'frontend-developer']) {
        const section = sections.get(roleId) ?? ''
        expect(section).not.toContain(SUBAGENT_TOOL_PACKAGE)
        expect(section).not.toContain('maxDepth:')
      }
      for (const managerId of Object.keys(manifest.hierarchy.managers)) {
        const section = sections.get(managerId) ?? ''
        expect(section).toContain(SUBAGENT_TOOL_PACKAGE)
        expect(section).toContain('compaction-basic')
      }

      // Per-role launch patch selects the role default without losing delegation config.
      const ctoPatch = join(root, 'role-default-cto.patch.yml')
      writeFileSync(ctoPatch, `- id: agent-preset-registry\n  config:\n    default: ast-cto\n`, 'utf8')
      const roleDump = runDsh(realDsh.bin, ['--patch', ctoPatch, '--dump-config'], dshHome, workspace)
      expect(roleDump.status, roleDump.stderr).toBe(0)
      expect(roleDump.stdout).toContain('default: ast-cto')
      expect(roleDump.stdout).toContain(SUBAGENT_TOOL_PACKAGE)

      // The launch patch restates the CEO preset with the MCP client row; other
      // presets in the same process must not see it.
      const mcpPatch = join(root, 'ceo-delegate-mcp.patch.yml')
      writeFileSync(
        mcpPatch,
        renderCeoDelegateMcpPatch(manifest, {
          url: 'http://127.0.0.1:9/mcp',
          env: { AST_DELEGATE_TOKEN: 'secret-never-written-to-patch' },
        }),
        'utf8',
      )
      const mcpDump = runDsh(realDsh.bin, ['--patch', mcpPatch, '--dump-config'], dshHome, workspace)
      expect(mcpDump.status, mcpDump.stderr).toBe(0)
      const mcpSections = presetSections(mcpDump.stdout)
      const mcpCeo = mcpSections.get('ceo') ?? ''
      expect(mcpCeo).toContain('@deepseek-ai/dsh-mcp-client')
      expect(mcpCeo).toContain('serverName: ast_delegate')
      expect(mcpCeo).toContain('toolCallTimeoutMs: 86400000')
      expect(mcpCeo).toContain('failOnStartupError: true')
      expect(mcpCeo).not.toContain(SUBAGENT_TOOL_PACKAGE)
      expect(mcpCeo).toContain('compaction-basic')
      expect(mcpDump.stdout).not.toContain('secret-never-written-to-patch')
      const mcpCto = mcpSections.get('cto') ?? ''
      expect(mcpCto).not.toContain('@deepseek-ai/dsh-mcp-client')
      expect(mcpCto).toContain(SUBAGENT_TOOL_PACKAGE)

      // The web sentinel and profile remain intact after the dumps.
      expect(readFileSync(join(webDir, 'package.json'), 'utf8')).toBe(webPackage)
      expect(readFileSync(join(webDir, 'cordis.patch.yml'), 'utf8')).toBe(webPatch)
      expect(checkProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir }).ok).toBe(true)
      expect(existsSync(join(dshHome, 'profiles', PROFILE_NAME, 'package.json'))).toBe(true)
    },
  )
})

// ---------------------------------------------------------------------------
// Real dsh runtime scenarios driven by a scripted mock LLM adapter (no real
// model calls, same approach as spikes/dsh-probe). The Host AST guard plugin is
// disabled here so these assertions isolate the generated preset rows.
// ---------------------------------------------------------------------------

interface MockDelegationScenarioOptions {
  readonly defaultPreset: string
  readonly script: 'chain' | 'bad' | 'leaf' | 'observe'
  readonly extraPatch?: string
}

interface MockRequestLog {
  readonly event: string
  readonly sessionId: string
  readonly isCeo: boolean
  readonly isCto: boolean
  readonly isPe: boolean
  readonly hasTool: boolean
  readonly toolNames: readonly string[]
  readonly toolMessages: readonly string[]
}

interface MockDelegationScenarioResult {
  readonly error: string | null
  readonly notifications: readonly string[]
  readonly events: readonly MockRequestLog[]
}

const MOCK_DELEGATION_PLUGIN_SOURCE = `import { appendFileSync } from 'node:fs';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
export const name = 'ast-subagent-mock';
export const inject = ['llm'];
export function apply(ctx, config = {}) {
  const logFile = config.logFile;
  const log = (event, data = {}) => appendFileSync(logFile, JSON.stringify({ event, ...data }) + '\\n');
  const textOf = (content) => (Array.isArray(content) ? content : []).map((b) => {
    if (!b || typeof b !== 'object') return '';
    if (b.type === 'text') return b.text;
    if (b.type === 'tool-call') return '[tool-call ' + b.name + ']';
    return '[' + b.type + ']';
  }).join('\\n');
  class Mock extends LlmAdapter {
    async *stream(options) {
      const system = options.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\\n');
      const toolMessages = options.messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
      const hasTool = toolMessages.length > 0;
      const isCeo = system.includes('role: ceo');
      const isCto = system.includes('role: cto');
      const isPe = system.includes('role: pe');
      const toolNames = (options.tools ?? []).map((t) => t.name);
      log('llm-request', {
        sessionId: String(options.sessionId ?? ''),
        isCeo,
        isCto,
        isPe,
        hasTool,
        toolNames,
        toolMessages: toolMessages.map((t) => t.slice(0, 400)),
      });
      if (!hasTool) {
        const script = config.script ?? 'chain';
        let calls = [];
        if (script === 'observe') {
          calls = [];
        } else if (script === 'leaf') {
          calls = [{ id: 'call_leaf_sub', name: 'subagent', args: { description: 'leaf tries delegate', prompt: 'must fail', agent_preset: 'ast-pe' } }];
        } else if (isCto) {
          const preset = script === 'bad' ? 'standard' : 'ast-pe';
          calls = [{ id: 'call_cto_sub', name: 'subagent', args: { description: 'delegate pe', prompt: 'do pe work', agent_preset: preset } }];
        } else if (isCeo) {
          calls = [{ id: 'call_ceo_sub', name: 'subagent', args: { description: 'delegate cto', prompt: 'do cto work', agent_preset: 'ast-cto' } }];
        }
        if (calls.length > 0) {
          for (let i = 0; i < calls.length; i++) {
            const call = calls[i];
            const argsJson = JSON.stringify(call.args);
            yield { type: 'block-start', index: i, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: i, id: call.id, name: call.name, argumentsDelta: argsJson };
            yield { type: 'block-end', index: i, block: { type: 'tool-call', id: call.id, name: call.name, arguments: argsJson } };
          }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
      }
      const text = hasTool ? 'done' : 'root-done';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['ast-mock'], new Mock());
}
`

function readMockEvents(file: string): MockRequestLog[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as MockRequestLog)
    .filter((entry) => entry.event === 'llm-request')
}

function runMockDelegationScenario(
  options: MockDelegationScenarioOptions,
  sessionId: string,
): Promise<MockDelegationScenarioResult> {
  if (realDsh === null) {
    throw new Error('real dsh + @deepseek-ai/dsh-llm are required for mock runtime scenarios')
  }
  const dsh = realDsh
  const deepseekAiDir = dsh.deepseekAiDir
  if (deepseekAiDir === null) {
    throw new Error('@deepseek-ai/dsh-llm is required for mock runtime scenarios')
  }
  const root = tempRoot('ast-subagent-runtime-')
  const dshHome = join(root, 'dsh-home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(deepseekAiDir, join(root, 'node_modules', '@deepseek-ai'), 'dir')
  const pluginPath = join(root, 'mock-plugin.mjs')
  writeFileSync(pluginPath, MOCK_DELEGATION_PLUGIN_SOURCE, 'utf8')
  const eventsFile = join(root, 'events.jsonl')

  const init = initProfile({ dshHome, dshBin: dsh.bin, runtimePackageDir })
  if (!init.ok) {
    return Promise.reject(new Error(`profile init failed: ${JSON.stringify(init.issues)}`))
  }
  const profileDir = join(dshHome, 'profiles', PROFILE_NAME)
  const patchLines = [
    '- id: hmr',
    '  disabled: true',
    // Isolate the preset layer: disable the separate Host guard plugin.
    '- id: ast-host',
    '  disabled: true',
    '- id: agent-preset-registry',
    '  config:',
    `    default: ${options.defaultPreset}`,
    '- insert:',
    '    - id: ast-subagent-mock',
    `      name: ${pluginPath}`,
    '      config:',
    `        logFile: ${eventsFile}`,
    `        script: ${options.script}`,
  ]
  if (options.extraPatch !== undefined) patchLines.push(options.extraPatch.trimEnd())
  writeFileSync(join(profileDir, 'cordis.patch.yml'), `${patchLines.join('\n')}\n`, 'utf8')

  return new Promise((resolvePromise) => {
    const child = spawn(dsh.bin, ['--profile', PROFILE_NAME], {
      cwd: workspace,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        DSH_AGENTS_HOME: join(dshHome, 'agents'),
        DSH_TELEMETRY_DISABLED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
    const notifications: string[] = []
    let nextId = 1
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let message: { id?: number; result?: unknown; error?: unknown; method?: string }
      try {
        message = JSON.parse(line) as typeof message
      } catch {
        return
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)
        if (waiter === undefined) return
        pending.delete(message.id)
        clearTimeout(waiter.timer)
        if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error)))
        else waiter.resolve(message.result)
      } else if (message.method !== undefined) {
        notifications.push(message.method)
      }
    })
    const rpc = (method: string, params: unknown, timeoutMs = 25000): Promise<unknown> =>
      new Promise((resolveRpc, rejectRpc) => {
        const id = nextId
        nextId += 1
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectRpc(new Error(`timeout waiting for ${method}`))
        }, timeoutMs)
        pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    const finish = (error: string | null): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
      rl.close()
      resolvePromise({ error, notifications, events: readMockEvents(eventsFile) })
    }

    ;(async () => {
      try {
        await rpc('initialize', { cwd: workspace, provider: 'ast-mock', model: 'mock-1' }, 20000)
        await rpc('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'role task' }] }, 15000)
        await rpc('session/wait', { sessionId }, 45000)
        await rpc('shutdown', {}, 10000)
        finish(null)
      } catch (error) {
        finish(error instanceof Error ? error.stack ?? error.message : String(error))
      }
    })()
  })
}

describe('real dsh subagent runtime with mock LLM (no real model calls)', () => {
  it.skipIf(realDsh === null || realDsh.deepseekAiDir === null)(
    'removes native subagent from the coordinator preset and keeps the manager -> PE chain',
    async () => {
      const ceoResult = await runMockDelegationScenario(
        { defaultPreset: 'ast-ceo', script: 'observe' },
        'root-ceo-observe',
      )
      expect(ceoResult.error).toBeNull()
      const ceo = ceoResult.events.find(
        (entry) => entry.sessionId === 'root-ceo-observe' && entry.isCeo && !entry.hasTool,
      )
      expect(ceo).toBeDefined()
      expect(ceo?.toolNames).not.toContain('subagent')
      expect(ceo?.toolNames).toContain('skill')
      expect(ceoResult.notifications.filter((name) => name === 'subagent.started')).toHaveLength(0)

      const chain = await runMockDelegationScenario({ defaultPreset: 'ast-cto', script: 'chain' }, 'root-legal')
      expect(chain.error).toBeNull()
      expect(chain.notifications.filter((name) => name === 'subagent.started').length).toBeGreaterThanOrEqual(1)
      expect(chain.notifications.filter((name) => name === 'subagent.finished').length).toBeGreaterThanOrEqual(1)

      const ctoBefore = chain.events.find((entry) => entry.isCto && !entry.hasTool)
      expect(ctoBefore?.toolNames).toContain('subagent')
      const ctoAfter = chain.events.find((entry) => entry.isCto && entry.hasTool)
      expect(ctoAfter?.toolMessages.join('\n')).toContain('started subagent')

      const peBefore = chain.events.find((entry) => entry.isPe && !entry.hasTool)
      expect(peBefore).toBeDefined()
      expect(peBefore?.toolNames).not.toContain('subagent')
    },
    60000,
  )

  it.skipIf(realDsh === null || realDsh.deepseekAiDir === null)(
    'rejects out-of-whitelist agent_preset and depth beyond maxDepth 0 in dsh itself',
    async () => {
      const badWhitelist = await runMockDelegationScenario({ defaultPreset: 'ast-cto', script: 'bad' }, 'root-bad')
      expect(badWhitelist.error).toBeNull()
      const ctoAfter = badWhitelist.events.find((entry) => entry.isCto && entry.hasTool)
      const ctoToolText = ctoAfter?.toolMessages.join('\n') ?? ''
      expect(ctoToolText).toContain('"agent_preset" must be one of')
      expect(ctoToolText).toContain('ast-ai-engineer')
      expect(ctoToolText).toContain('ast-frontend-developer')
      expect(ctoToolText).not.toContain('"standard"')

      const depthCapPatch = [
        '- id: preset-ast-cto',
        '  config:',
        '    id: ast-cto',
        '    order: 120',
        '    plugins:',
        '      - id: tool-subagent',
        `        name: ${JSON.stringify(SUBAGENT_TOOL_PACKAGE)}`,
        '        config:',
        '          provider: spawn',
        '          toolName: subagent',
        '          agentPreset: ast-pe',
        '          allowedAgentPresets:',
        '            - ast-pe',
        '          maxDepth: 0',
      ].join('\n')
      const depthLimited = await runMockDelegationScenario(
        { defaultPreset: 'ast-cto', script: 'leaf', extraPatch: depthCapPatch },
        'root-depth',
      )
      expect(depthLimited.error).toBeNull()
      const depthAfter = depthLimited.events.find((entry) => entry.sessionId === 'root-depth' && entry.hasTool)
      expect(depthAfter?.toolMessages.join('\n')).toContain('subagent depth 1 exceeds maxDepth 0')
    },
    60000,
  )
})
