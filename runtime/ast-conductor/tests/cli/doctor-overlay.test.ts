import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES } from '@ast/contracts'
import {
  buildDoctorReport,
  renderDoctorReport,
  runDoctor,
  type DoctorIo,
} from '../../packages/cli/src/commands/doctor.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const exampleWorkspace = join(packageRoot, 'examples', 'project-overlay')
const realManifestPath = join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const realManifest = JSON.parse(readFileSync(realManifestPath, 'utf8')) as {
  contract_hash: string
  source: { commit: string }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function setup(): { root: string; home: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), 'ast-doctor-overlay-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  return { root, home, cwd }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeHomeModels(home: string): void {
  writeJson(join(home, '.ast', 'config.json'), {
    models: {
      baseURL: 'https://relay.example/v1',
      apiKeyEnv: 'TEST_RELAY_KEY',
      defaultModel: 'm-default',
    },
  })
}

function projectConfig(ref: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    contract: { source: 'agi-super-team', ref },
    execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
    ...extra,
  }
}

const freshManifestCheck = () => ({
  fresh: true,
  expectedText: '',
  expectedHash: realManifest.contract_hash,
})

const okDsh = () => ({ found: true, version: '0.3.0-rc.4' })

function captureIo(): { io: DoctorIo; stdout: () => string; stderr: () => string } {
  let out = ''
  let err = ''
  return {
    io: {
      writeStdout: (text) => {
        out += text
      },
      writeStderr: (text) => {
        err += text
      },
    },
    stdout: () => out,
    stderr: () => err,
  }
}

describe('ast doctor effective config / overlay', () => {
  it('prints a clear no-.ast hint and canonical field sources', () => {
    const { home, cwd } = setup()
    writeHomeModels(home)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'sk-never-print-this' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })

    expect(report.exitCode).toBe(0)
    expect(report.effective).not.toBeNull()
    const effective = report.effective!
    expect(effective.status).toBe('no-ast')
    expect(effective.applied).toBe(false)
    expect(effective.overlay_hash).toBeNull()
    expect(effective.sources.roles).toBe('canonical')
    expect(effective.sources.skills).toBe('canonical')
    expect(effective.sources.policy).toBe('canonical')
    expect(effective.contract.status).toBe('canonical')
    expect(effective.team.canonical).toEqual({ roles: 14, skills: 880 })
    expect(effective.team.effective).toEqual({ roles: 14, skills: 880 })

    const overlayCheck = report.checks.find((check) => check.id === 'overlay')
    expect(overlayCheck?.status).toBe('info')
    expect(overlayCheck?.detail).toContain('未发现 .ast')
    const rendered = renderDoctorReport(report)
    expect(rendered).toContain('== effective config ==')
    expect(rendered).toContain('未发现可应用的 .ast overlay')
    expect(rendered).not.toContain('sk-never-print-this')
    expect(JSON.stringify(report)).not.toContain(home)
  })

  it('treats model-only .ast/config.json as config, not as a project overlay', () => {
    const { home, cwd } = setup()
    writeHomeModels(home)
    writeJson(join(cwd, '.ast', 'config.json'), {
      models: { baseURL: 'https://relay.example/v1', apiKeyEnv: 'TEST_RELAY_KEY', defaultModel: 'm-project' },
    })
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'x' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    expect(report.exitCode).toBe(0)
    expect(report.effective?.status).toBe('model-config-only')
    expect(report.effective?.applied).toBe(false)
    expect(report.checks.find((check) => check.id === 'overlay')?.status).toBe('info')
  })

  it('reports the example overlay: applied team, field sources, diff, overlay hash and contract status', () => {
    const { root, home } = setup()
    writeHomeModels(home)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd: root,
      workspace: exampleWorkspace,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })

    expect(report.exitCode).toBe(0)
    const overlayCheck = report.checks.find((check) => check.id === 'overlay')
    expect(overlayCheck?.status).toBe('ok')
    expect(overlayCheck?.detail).toContain('roles=+1')
    expect(overlayCheck?.detail).toContain('skills=+1')

    const effective = report.effective!
    expect(effective.status).toBe('applied')
    expect(effective.applied).toBe(true)
    expect(effective.namespace).toBe('project')
    expect(effective.overlay_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(effective.team.canonical).toEqual({ roles: 14, skills: 880 })
    expect(effective.team.effective).toEqual({ roles: 15, skills: 881 })
    expect(effective.diff.roles_added).toEqual(['project:local-echo'])
    expect(effective.diff.skills_added).toEqual(['project:local-echo-skill'])
    expect(effective.diff.bindings_added).toEqual({
      ceo: ['project:local-echo-skill'],
      'project:local-echo': ['project:local-echo-skill'],
    })

    // Per-field sources: canonical vs .ast.
    expect(effective.sources).toMatchObject({
      contract: '.ast',
      kit: 'canonical',
      execution: '.ast',
      roles: '.ast',
      skills: '.ast',
      skills_bindings: '.ast',
      policy: 'canonical',
      policy_preset: 'canonical',
      memory: 'canonical',
      ui: '.ast',
    })
    const rolesField = effective.fields.roles
    expect(rolesField?.effective).toEqual({
      count: 15,
      added: ['project:local-echo'],
    })
    const policyField = effective.fields.policy
    expect(policyField?.source).toBe('canonical')
    expect(policyField?.canonical).toEqual(policyField?.effective)

    expect(effective.contract.status).toBe('matched')
    expect(effective.contract.canonical_hash).toBe(realManifest.contract_hash)
    expect(effective.contract.manifest_commit).toBe(realManifest.source.commit)
    expect(effective.contract.pinned_ref).toBe(realManifest.source.commit)
    expect(effective.contract.changed).toBe(true)
    expect(effective.contract.effective_hash).not.toBe(realManifest.contract_hash)

    const rendered = renderDoctorReport(report)
    expect(rendered).toContain('project:local-echo')
    expect(rendered).toContain('overlay_hash=')
    expect(JSON.stringify(report)).not.toContain('sk-secret-value')
    expect(JSON.stringify(report)).not.toContain(home)
    expect(JSON.stringify(report)).not.toContain('/Users/')
    expect(JSON.stringify(report)).not.toContain(exampleWorkspace)
  })

  it('emits effective JSON over --workspace and rejects policy widening with AST_POLICY_DENIED', () => {
    const { root, home, cwd } = setup()
    writeHomeModels(home)
    const captured = captureIo()
    const exitCode = runDoctor(
      ['--json', '--workspace', exampleWorkspace],
      {
        nodeVersion: '26.15.1',
        home,
        cwd,
        env: { TEST_RELAY_KEY: 'sk-secret-value' },
        probeDsh: okDsh,
        checkManifest: freshManifestCheck,
      },
      captured.io,
    )
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(captured.stdout()) as {
      effective: {
        status: string
        applied: boolean
        overlay_hash: string
        diff: { roles_added: string[]; skills_added: string[] }
        contract: { status: string }
      }
    }
    expect(parsed.effective.status).toBe('applied')
    expect(parsed.effective.applied).toBe(true)
    expect(parsed.effective.overlay_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.effective.diff.roles_added).toEqual(['project:local-echo'])
    expect(parsed.effective.diff.skills_added).toEqual(['project:local-echo-skill'])
    expect(parsed.effective.contract.status).toBe('matched')
    expect(captured.stdout()).not.toContain('sk-secret-value')
    expect(captured.stdout()).not.toContain(home)

    const rejectedRoot = join(root, 'rejected')
    mkdirSync(join(rejectedRoot, '.ast'), { recursive: true })
    writeJson(
      join(rejectedRoot, '.ast', 'config.json'),
      projectConfig(realManifest.source.commit, { policy: { maxDepth: 3 } }),
    )
    const rejected = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd: rejectedRoot,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    expect(rejected.exitCode).toBe(1)
    const overlayCheck = rejected.checks.find((check) => check.id === 'overlay')
    expect(overlayCheck?.status).toBe('error')
    expect(overlayCheck?.code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(rejected.errors.some((issue) => issue.code === AST_ERROR_CODES.AST_POLICY_DENIED)).toBe(true)
    expect(rejected.effective?.status).toBe('rejected')
    expect(rejected.effective?.error?.code).toBe(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(rejected.effective?.contract.pinned_ref).toBe(realManifest.source.commit)
    expect(renderDoctorReport(rejected)).toContain(AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(JSON.stringify(rejected)).not.toContain('sk-secret-value')
  })

  it('shows tightening policy diffs from .ast/config.json with field sources', () => {
    const { home, cwd } = setup()
    writeHomeModels(home)
    writeJson(
      join(cwd, '.ast', 'config.json'),
      projectConfig(realManifest.source.commit, {
        policy: { preset: 'strict', humanApprovalRequired: ['custom-action'], maxConcurrentChildren: 1 },
      }),
    )
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'x' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    expect(report.exitCode).toBe(0)
    const effective = report.effective!
    expect(effective.status).toBe('applied')
    expect(effective.sources.policy).toBe('.ast')
    expect(effective.sources.policy_preset).toBe('.ast')
    expect(effective.sources.policy_human_approval_required).toBe('.ast')
    expect(effective.sources.policy_max_concurrent_children).toBe('.ast')
    expect(effective.diff.policy).toMatchObject({
      preset_before: 'standard',
      preset_after: 'strict',
      max_depth_before: 2,
      max_depth_after: 2,
      max_concurrent_children_before: 2,
      max_concurrent_children_after: 1,
      changed: true,
    })
    expect(effective.diff.policy.approvals_added).toEqual(
      expect.arrayContaining(['external-message', 'destructive-fs', 'credential-access', 'custom-action']),
    )
    expect(effective.fields.policy?.effective).toMatchObject({
      preset: 'strict',
      maxConcurrentChildren: 1,
    })
  })

  it('reports a stale .ast contract ref as AST_CONTRACT_STALE without leaking paths or secrets', () => {
    const { home, cwd } = setup()
    writeHomeModels(home)
    const staleRef = '0'.repeat(40)
    writeJson(join(cwd, '.ast', 'config.json'), projectConfig(staleRef))
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    expect(report.exitCode).toBe(1)
    expect(report.errors.some((issue) => issue.code === AST_ERROR_CODES.AST_CONTRACT_STALE)).toBe(true)
    expect(report.effective?.status).toBe('rejected')
    expect(report.effective?.contract.status).toBe('mismatch')
    expect(report.effective?.contract.pinned_ref).toBe(staleRef)
    expect(JSON.stringify(report)).not.toContain(home)
    expect(JSON.stringify(report)).not.toContain('sk-secret-value')
  })
})
