import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES } from '@ast/contracts'
import {
  apiKeyPresence,
  displayBaseUrl,
  loadConfig,
} from '../../packages/cli/src/config.js'
import {
  buildDoctorReport,
  isDoctorSnapshotMode,
  isNodeVersionSupported,
  parseVersion,
  renderDoctorReport,
  runDoctor,
  type DoctorIo,
} from '../../packages/cli/src/commands/doctor.js'
import { CLI_ERROR_CODES } from '../../packages/cli/src/codes.js'
import { RUNTIME_ROOT } from '../../packages/cli/src/paths.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const realManifestPath = join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const realManifest = JSON.parse(readFileSync(realManifestPath, 'utf8')) as { contract_hash: string }

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function setup(): { root: string; home: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), 'ast-cli-doctor-'))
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

function writeProjectModels(cwd: string, overrides: Record<string, unknown> = {}): void {
  writeJson(join(cwd, '.ast', 'config.json'), {
    models: {
      baseURL: 'https://relay.example/v1',
      apiKeyEnv: 'TEST_RELAY_KEY',
      defaultModel: 'm-default',
      roleModels: { ceo: 'm-ceo' },
      ...overrides,
    },
  })
}

function initProfile(home: string): void {
  mkdirSync(join(home, '.dsh', 'profiles', 'ast-conductor'), { recursive: true })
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

describe('Node version range (dsh 0.3.0-rc.4)', () => {
  it('accepts ^24.22.3 || >=26.13.1 and rejects unsupported majors/prereleases', () => {
    expect(isNodeVersionSupported('24.21.0')).toBe(false)
    expect(isNodeVersionSupported('24.22.3')).toBe(true)
    expect(isNodeVersionSupported('v24.22.3')).toBe(true)
    expect(isNodeVersionSupported('24.99.9')).toBe(true)
    expect(isNodeVersionSupported('25.0.0')).toBe(false)
    expect(isNodeVersionSupported('26.13.0')).toBe(false)
    expect(isNodeVersionSupported('26.13.1')).toBe(true)
    expect(isNodeVersionSupported('v26.15.1')).toBe(true)
    expect(isNodeVersionSupported('27.0.0')).toBe(true)
    expect(isNodeVersionSupported('24.22.3-rc.1')).toBe(false)
    expect(isNodeVersionSupported('26.13.1-rc.1')).toBe(false)
    expect(isNodeVersionSupported('not-a-version')).toBe(false)
    expect(parseVersion('garbage')).toBeNull()
  })
})

describe('config loading and merge', () => {
  it('returns missing-code prompt when no config file exists', () => {
    const { home, cwd } = setup()
    const loaded = loadConfig({ home, cwd, env: {} })
    expect(loaded.found).toBe(false)
    expect(loaded.models).toBeNull()
    expect(loaded.issues[0]?.code).toBe(CLI_ERROR_CODES.AST_CONFIG_MISSING)
  })

  it('loads a project config and reports api key presence without the value', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    const loaded = loadConfig({ home, cwd, env: {} })
    expect(loaded.found).toBe(true)
    expect(loaded.sources).toEqual(['project'])
    expect(loaded.models).toMatchObject({
      baseURL: 'https://relay.example/v1',
      apiKeyEnv: 'TEST_RELAY_KEY',
      defaultModel: 'm-default',
      roleModels: { ceo: 'm-ceo' },
    })
    expect(apiKeyPresence('TEST_RELAY_KEY', {})).toBe('missing (redacted)')
    expect(apiKeyPresence('TEST_RELAY_KEY', { TEST_RELAY_KEY: 'sk-super-secret' })).toBe('present (redacted)')
  })

  it('merges ~/.ast/config.json and .ast/config.json (project wins, roleModels merge)', () => {
    const { home, cwd } = setup()
    writeJson(join(home, '.ast', 'config.json'), {
      models: { baseURL: 'https://home.example/v1', apiKeyEnv: 'HOME_KEY', roleModels: { ceo: 'm-ceo' } },
    })
    writeJson(join(cwd, '.ast', 'config.json'), {
      models: { defaultModel: 'm-default', roleModels: { cto: 'm-cto' } },
    })
    const loaded = loadConfig({ home, cwd, env: {} })
    expect(loaded.sources).toEqual(['home', 'project'])
    expect(loaded.models).toMatchObject({
      baseURL: 'https://home.example/v1',
      apiKeyEnv: 'HOME_KEY',
      defaultModel: 'm-default',
      roleModels: { ceo: 'm-ceo', cto: 'm-cto' },
    })
  })

  it('uses AST_CONFIG as sole source when set', () => {
    const { root, home, cwd } = setup()
    writeProjectModels(cwd)
    const explicitPath = join(root, 'explicit.json')
    writeJson(explicitPath, {
      models: { baseURL: 'https://explicit.example/v1', apiKeyEnv: 'EXPLICIT_KEY', defaultModel: 'm-explicit' },
    })
    const loaded = loadConfig({ home, cwd, env: { AST_CONFIG: explicitPath } })
    expect(loaded.sources).toEqual(['env'])
    expect(loaded.models).toMatchObject({
      baseURL: 'https://explicit.example/v1',
      apiKeyEnv: 'EXPLICIT_KEY',
      defaultModel: 'm-explicit',
    })

    const missing = loadConfig({ home, cwd, env: { AST_CONFIG: join(root, 'nope.json') } })
    expect(missing.found).toBe(false)
    expect(missing.issues[0]?.code).toBe(CLI_ERROR_CODES.AST_CONFIG_MISSING)
  })

  it('rejects invalid fields and forbids secrets in config without echoing values', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd, { apiKey: 'sk-live-secret' })
    const withSecret = loadConfig({ home, cwd, env: {} })
    expect(withSecret.models).toBeNull()
    expect(withSecret.issues.some((issue) => issue.code === AST_ERROR_CODES.AST_SCHEMA_INVALID)).toBe(true)
    expect(JSON.stringify(withSecret.issues)).not.toContain('sk-live-secret')

    writeProjectModels(cwd, { baseURL: 'ftp://relay.example/v1', apiKeyEnv: 'NOT A VAR NAME', defaultModel: '' })
    const invalid = loadConfig({ home, cwd, env: {} })
    expect(invalid.models).toBeNull()
    expect(invalid.issues.length).toBeGreaterThanOrEqual(3)
    expect(invalid.issues.every((issue) => issue.code === AST_ERROR_CODES.AST_SCHEMA_INVALID)).toBe(true)
    expect(JSON.stringify(invalid.issues)).not.toContain('NOT A VAR NAME')
  })

  it('strips credentials/query from displayed baseURL', () => {
    const shown = displayBaseUrl('https://user:pass@relay.example/v1?token=abc#frag')
    expect(shown).toBe('https://relay.example/v1')
    expect(shown).not.toContain('pass')
    expect(shown).not.toContain('token')
  })
})

describe('doctor snapshot mode', () => {
  it('detects a packaged snapshot root without .git metadata', () => {
    const { root } = setup()
    const snapshot = join(root, 'pkg')
    mkdirSync(snapshot, { recursive: true })
    expect(isDoctorSnapshotMode(snapshot, snapshot)).toBe(true)
    mkdirSync(join(snapshot, '.git'))
    expect(isDoctorSnapshotMode(snapshot, snapshot)).toBe(false)
    expect(isDoctorSnapshotMode(join(root, 'other'), snapshot)).toBe(false)
  })

  it('does schema/hash self-check only and reports snapshot instead of HEAD freshness', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    let freshnessCalls = 0
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      agiRoot: RUNTIME_ROOT,
      probeDsh: okDsh,
      checkManifest: () => {
        freshnessCalls += 1
        throw new Error('git freshness check must not run in snapshot mode')
      },
    })
    expect(freshnessCalls).toBe(0)
    const manifestCheck = report.checks.find((check) => check.id === 'manifest')
    expect(manifestCheck?.status).toBe('ok')
    expect(manifestCheck?.data?.snapshot).toBe(true)
    expect(manifestCheck?.data?.fresh).toBeNull()
    expect(manifestCheck?.detail).toContain('snapshot')
    expect(manifestCheck?.detail).not.toContain('fresh')
    expect(report.errors).toHaveLength(0)
    expect(report.exitCode).toBe(0)
  })
})

describe('doctor report', () => {
  it('passes against the current real runtime-manifest and prints its contract_hash', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      probeDsh: okDsh,
    })
    const manifestCheck = report.checks.find((check) => check.id === 'manifest')
    expect(manifestCheck?.status).toBe('ok')
    expect(report.contractHash).toBe(realManifest.contract_hash)
    expect(report.exitCode).toBe(0)
    expect(JSON.stringify(report)).not.toContain('sk-secret-value')
    expect(renderDoctorReport(report)).toContain(realManifest.contract_hash)
  })

  it('reports AST_CONTRACT_STALE and exits non-zero when manifest is stale', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'x' },
      probeDsh: okDsh,
      checkManifest: () => ({
        fresh: false,
        expectedText: '',
        expectedHash: 'b'.repeat(64),
        existingHash: 'a'.repeat(64),
        reason: 'contract_hash differs',
      }),
    })
    expect(report.exitCode).toBe(1)
    expect(report.errors.some((issue) => issue.code === AST_ERROR_CODES.AST_CONTRACT_STALE)).toBe(true)
    expect(report.checks.find((check) => check.id === 'manifest')?.status).toBe('error')
  })

  it('reports missing manifest as AST_MANIFEST_INVALID', () => {
    const { root, home, cwd } = setup()
    writeProjectModels(cwd)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: {},
      manifestPath: join(root, 'missing-manifest.json'),
      probeDsh: okDsh,
      checkManifest: () => {
        throw new Error('freshness check must not run when manifest is missing')
      },
    })
    expect(report.exitCode).toBe(1)
    expect(report.errors.some((issue) => issue.code === AST_ERROR_CODES.AST_MANIFEST_INVALID)).toBe(true)
  })

  it('reports tampered manifest as AST_HASH_MISMATCH', () => {
    const { root, home, cwd } = setup()
    writeProjectModels(cwd)
    const tampered = {
      ...(JSON.parse(readFileSync(realManifestPath, 'utf8')) as Record<string, unknown>),
      contract_hash: '0'.repeat(64),
    }
    const tamperedPath = join(root, 'runtime-manifest.json')
    writeJson(tamperedPath, tampered)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: {},
      manifestPath: tamperedPath,
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    expect(report.exitCode).toBe(1)
    expect(report.errors.some((issue) => issue.code === AST_ERROR_CODES.AST_HASH_MISMATCH)).toBe(true)
  })

  it('warns on unsupported Node by default but fails under --strict', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    initProfile(home)
    const deps = {
      nodeVersion: '24.21.0',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'sk-secret-value' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    }
    const defaultReport = buildDoctorReport(deps)
    expect(defaultReport.exitCode).toBe(0)
    expect(defaultReport.warnings.some((issue) => issue.code === CLI_ERROR_CODES.AST_NODE_UNSUPPORTED)).toBe(true)
    expect(JSON.stringify(defaultReport)).not.toContain('sk-secret-value')

    const strictReport = buildDoctorReport(deps, { strict: true })
    expect(strictReport.exitCode).toBe(1)
    expect(strictReport.ok).toBe(false)
    expect(strictReport.checks.find((check) => check.id === 'node')?.code).toBe(
      CLI_ERROR_CODES.AST_NODE_UNSUPPORTED,
    )
  })

  it('reports missing/mismatched dsh and missing config', () => {
    const { home, cwd } = setup()
    const missingDsh = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: {},
      probeDsh: () => ({ found: false, detail: 'PATH 中未找到 dsh 可执行文件' }),
      checkManifest: freshManifestCheck,
    })
    expect(missingDsh.exitCode).toBe(1) // missing model config is an error
    expect(missingDsh.checks.find((check) => check.id === 'dsh')?.code).toBe(CLI_ERROR_CODES.AST_DSH_MISSING)
    expect(missingDsh.errors.some((issue) => issue.code === CLI_ERROR_CODES.AST_CONFIG_MISSING)).toBe(true)

    writeProjectModels(cwd)
    const mismatchDsh = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'x' },
      probeDsh: () => ({ found: true, version: '0.2.1-rc.3' }),
      checkManifest: freshManifestCheck,
    })
    expect(mismatchDsh.checks.find((check) => check.id === 'dsh')?.code).toBe(
      CLI_ERROR_CODES.AST_DSH_VERSION_MISMATCH,
    )
  })

  it('warns on missing apiKeyEnv without printing any secret', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    const report = buildDoctorReport({
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: {},
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    })
    const credentials = report.checks.find((check) => check.id === 'credentials')
    expect(credentials?.status).toBe('warn')
    expect(credentials?.code).toBe(CLI_ERROR_CODES.AST_MISSING_CREDENTIAL)
    expect(credentials?.detail).toContain('missing (redacted)')
    expect(JSON.stringify(report)).not.toContain('present (redacted)')
  })

  it('checks profile/DSH_HOME read-only and never creates anything', () => {
    const { root, home, cwd } = setup()
    writeProjectModels(cwd)
    const deps = {
      nodeVersion: '26.15.1',
      home,
      cwd,
      env: { TEST_RELAY_KEY: 'x' },
      probeDsh: okDsh,
      checkManifest: freshManifestCheck,
    }
    const missing = buildDoctorReport(deps)
    expect(missing.checks.find((check) => check.id === 'profile')?.code).toBe(
      CLI_ERROR_CODES.AST_PROFILE_MISSING,
    )
    expect(existsSync(join(home, '.dsh'))).toBe(false)

    initProfile(home)
    const present = buildDoctorReport(deps)
    expect(present.checks.find((check) => check.id === 'profile')?.status).toBe('ok')

    const customHome = join(root, 'custom-dsh')
    mkdirSync(join(customHome, 'profiles', 'ast-conductor'), { recursive: true })
    const custom = buildDoctorReport({ ...deps, env: { ...deps.env, DSH_HOME: customHome } })
    const customCheck = custom.checks.find((check) => check.id === 'profile')
    expect(customCheck?.status).toBe('ok')
    expect(customCheck?.detail).toContain('$DSH_HOME')
  })
})

describe('doctor CLI surface', () => {
  it('supports --json/--strict with human-text + code errors and no secret values', () => {
    const { home, cwd } = setup()
    writeProjectModels(cwd)
    initProfile(home)
    const captured = captureIo()
    const exitCode = runDoctor(
      ['--json', '--strict'],
      {
        nodeVersion: '24.21.0',
        home,
        cwd,
        env: { TEST_RELAY_KEY: 'sk-should-never-appear' },
        probeDsh: okDsh,
        checkManifest: freshManifestCheck,
      },
      captured.io,
    )
    expect(exitCode).toBe(1)
    const parsed = JSON.parse(captured.stdout()) as {
      strict: boolean
      exitCode: number
      warnings: Array<{ code: string }>
    }
    expect(parsed.strict).toBe(true)
    expect(parsed.exitCode).toBe(1)
    expect(parsed.warnings.map((warning) => warning.code)).toContain(CLI_ERROR_CODES.AST_NODE_UNSUPPORTED)
    expect(captured.stdout()).not.toContain('sk-should-never-appear')
  })

  it('prints help, rejects unknown flags, and keeps --init-profile inert (T3.1)', () => {
    const help = captureIo()
    expect(runDoctor(['--help'], {}, help.io)).toBe(0)
    expect(help.stdout()).toContain('Usage: ast doctor')

    const badFlag = captureIo()
    expect(runDoctor(['--nope'], {}, badFlag.io)).toBe(1)
    expect(badFlag.stderr()).toContain(AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const { home, cwd } = setup()
    const init = captureIo()
    expect(
      runDoctor(['--init-profile'], { home, cwd, env: {} }, init.io),
    ).toBe(1)
    expect(init.stderr()).toContain(CLI_ERROR_CODES.AST_NOT_IMPLEMENTED)
    expect(help.stdout()).not.toContain('T3.1')
    expect(init.stderr()).not.toContain('T3.1')
    expect(existsSync(join(home, '.dsh'))).toBe(false)
  })
})
