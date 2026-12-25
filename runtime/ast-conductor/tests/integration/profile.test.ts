import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_EXPECTED_VERSION,
  PROFILE_BUNDLES,
  PROFILE_DIAGNOSTIC_CODES,
  PROFILE_NAME,
  RUNTIME_PACKAGE_NAME,
  checkProfile,
  initProfile,
  isYamlTopLevelArray,
  probeDsh,
} from '../../packages/runtime-dsh/src/profile.js'
import { presetIdForRole, renderRoleDefaultPatch } from '../../packages/runtime-dsh/src/presets.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const runtimePackageDir = join(runtimeRoot, 'packages', 'runtime-dsh')
const manifest = JSON.parse(
  readFileSync(join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
) as { roster: { ids: string[] } }

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-profile-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakeDsh(dir: string, version: string): string {
  const path = join(dir, `fake-dsh-${version.replace(/[^0-9A-Za-z.-]/g, '_')}`)
  writeFileSync(path, `#!/bin/sh\necho ${version}\n`, 'utf8')
  chmodSync(path, 0o755)
  return path
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(root)) return out
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        out[rel] = `symlink:${readlinkSync(full)}`
      } else if (entry.isDirectory()) {
        out[`${rel}/`] = 'dir'
        visit(full, rel)
      } else if (entry.isFile()) {
        out[rel] = readFileSync(full, 'utf8')
      }
    }
  }
  visit(root, '')
  return out
}

function findRealDsh(): { bin: string; version: string } | null {
  const candidates: string[] = []
  const fromEnv = process.env.DSH_BIN?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) candidates.push(fromEnv)
  const spikeBin = '/tmp/dsh-spike/app/node_modules/.bin/dsh'
  if (existsSync(spikeBin)) candidates.push(spikeBin)
  candidates.push('dsh')
  let lastMismatch: string | null = null
  for (const bin of candidates) {
    if (bin !== 'dsh' && !existsSync(bin)) continue
    const probed = probeDsh({ dshBin: bin })
    if (probed.ok && probed.version !== null) return { bin, version: probed.version }
    if (probed.found && probed.version !== null) lastMismatch = `${bin} -> ${probed.version}`
  }
  const reason = lastMismatch === null
    ? `未找到可用的 dsh (${DSH_EXPECTED_VERSION})，设置 DSH_BIN 或准备 /tmp/dsh-spike/app/node_modules/.bin/dsh`
    : `找到的 dsh 版本不匹配：${lastMismatch}，需要 ${DSH_EXPECTED_VERSION}`
  console.warn(`[profile.test] 跳过 dsh 真实加载测试：${reason}`)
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

describe('dsh profile bootstrap (T3.1)', () => {
  it('initializes an isolated ast-conductor profile template without touching web', () => {
    const root = tempRoot()
    const dshHome = join(root, 'dsh-home')
    const goodDsh = writeFakeDsh(root, DSH_EXPECTED_VERSION)

    const result = initProfile({
      dshHome,
      agiRef: 'test-agi-ref',
      dshBin: goodDsh,
      runtimePackageDir: runtimePackageDir,
    })
    const profileDir = join(dshHome, 'profiles', PROFILE_NAME)

    expect(result.action).toBe('initialized')
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
    expect(result.profileDir).toBe(profileDir)
    expect(result.createdFiles).toEqual([
      'package.json',
      'cordis.patch.yml',
      'cordis.yml',
      'pnpm-workspace.yaml',
      'node_modules/@ast/runtime-dsh',
    ])

    for (const file of ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml']) {
      expect(existsSync(join(profileDir, file))).toBe(true)
    }
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      name: string
      private: boolean
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
      ast?: { runtime?: string; agiRef?: string }
    }
    expect(pkg.name).toBe('dsh-profile-ast-conductor')
    expect(pkg.private).toBe(true)
    expect(pkg.dependencies[RUNTIME_PACKAGE_NAME]).toBe(`file:${runtimePackageDir}`)
    expect(pkg.dsh.profile.bundles).toEqual([...PROFILE_BUNDLES])
    expect(pkg.ast).toEqual({ runtime: RUNTIME_PACKAGE_NAME, agiRef: 'test-agi-ref' })

    const patchText = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    expect(isYamlTopLevelArray(patchText)).toBe(true)
    expect(patchText).toContain('default: ast-ceo')
    expect(patchText).toContain('disabled: true')
    expect(patchText).toContain('id: hmr')
    expect(existsSync(join(profileDir, 'node_modules', '@ast', 'runtime-dsh', 'package.json'))).toBe(true)

    expect(existsSync(join(dshHome, 'profiles', 'web'))).toBe(false)
    const check = checkProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(check.ok).toBe(true)
    expect(check.readOnly).toBe(true)
    expect(check.issues).toEqual([])
    expect(check.presetFiles).toHaveLength(106)
    expect(check.bundleLinkExists).toBe(true)
    expect(check.patchTopLevelArray).toBe(true)
  })

  it('initializes an empty profile dir, is idempotent, and never overwrites existing entries', () => {
    const root = tempRoot()
    const dshHome = join(root, 'dsh-home')
    const goodDsh = writeFakeDsh(root, DSH_EXPECTED_VERSION)
    const profileDir = join(dshHome, 'profiles', PROFILE_NAME)
    mkdirSync(profileDir, { recursive: true })

    const first = initProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(first.action).toBe('initialized')
    expect(first.ok).toBe(true)

    const customEntry = '\n- id: custom-user-entry\n  config:\n    keep: true\n'
    const patchPath = join(profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, `${readFileSync(patchPath, 'utf8')}${customEntry}`, 'utf8')
    const packagePath = join(profileDir, 'package.json')
    const customPkg = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<string, unknown>
    customPkg.customField = 'keep-me'
    writeFileSync(packagePath, `${JSON.stringify(customPkg, null, 2)}\n`, 'utf8')

    const patchBytes = readFileSync(patchPath, 'utf8')
    const packageBytes = readFileSync(packagePath, 'utf8')
    const treeBefore = snapshotTree(profileDir)

    const second = initProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(second.action).toBe('noop')
    expect(second.createdFiles).toEqual([])
    expect(second.issues).toEqual([])
    expect(second.ok).toBe(true)
    expect(readFileSync(patchPath, 'utf8')).toBe(patchBytes)
    expect(readFileSync(patchPath, 'utf8')).toContain('custom-user-entry')
    expect(readFileSync(packagePath, 'utf8')).toBe(packageBytes)
    expect(snapshotTree(profileDir)).toEqual(treeBefore)
  })

  it('does not modify an existing web profile or other profile directories', () => {
    const root = tempRoot()
    const dshHome = join(root, 'dsh-home')
    const goodDsh = writeFakeDsh(root, DSH_EXPECTED_VERSION)
    const webDir = join(dshHome, 'profiles', 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'package.json'), '{"name":"web-sentinel"}\n', 'utf8')
    writeFileSync(join(webDir, 'cordis.patch.yml'), '# user web patch\n- id: web-user-entry\n  config: {}\n', 'utf8')
    const webBefore = snapshotTree(webDir)
    const profilesBefore = readdirSync(join(dshHome, 'profiles')).sort()

    const result = initProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(result.action).toBe('initialized')
    expect(result.ok).toBe(true)
    expect(snapshotTree(webDir)).toEqual(webBefore)
    expect(readdirSync(join(dshHome, 'profiles')).sort()).toEqual([...profilesBefore, PROFILE_NAME].sort())
    expect(existsSync(join(dshHome, 'profiles', PROFILE_NAME, 'package.json'))).toBe(true)
  })

  it('diagnoses missing dsh, version mismatch, missing profile and invalid patch without writing', () => {
    const root = tempRoot()
    const missingBin = join(root, 'no-such-dsh')
    const mismatchBin = writeFakeDsh(root, '0.2.1-rc.3')
    const goodBin = writeFakeDsh(root, DSH_EXPECTED_VERSION)

    const missingHome = join(root, 'home-missing')
    const missingInit = initProfile({ dshHome: missingHome, dshBin: missingBin, runtimePackageDir })
    expect(missingInit.ok).toBe(false)
    expect(missingInit.issues.map((issue) => issue.code)).toContain(PROFILE_DIAGNOSTIC_CODES.AST_DSH_MISSING)
    expect(missingInit.dsh.found).toBe(false)

    const mismatchHome = join(root, 'home-mismatch')
    const mismatchInit = initProfile({ dshHome: mismatchHome, dshBin: mismatchBin, runtimePackageDir })
    expect(mismatchInit.ok).toBe(false)
    expect(mismatchInit.dsh.version).toBe('0.2.1-rc.3')
    expect(mismatchInit.issues.map((issue) => issue.code)).toContain(
      PROFILE_DIAGNOSTIC_CODES.AST_DSH_VERSION_MISMATCH,
    )

    const emptyHome = join(root, 'home-empty')
    mkdirSync(emptyHome, { recursive: true })
    const missingProfile = checkProfile({ dshHome: emptyHome, dshBin: goodBin, runtimePackageDir })
    expect(missingProfile.ok).toBe(false)
    expect(missingProfile.issues.map((issue) => issue.code)).toContain(PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_MISSING)
    expect(existsSync(join(emptyHome, 'profiles', PROFILE_NAME))).toBe(false)

    const badPatchHome = join(root, 'home-bad-patch')
    const initialized = initProfile({ dshHome: badPatchHome, dshBin: goodBin, runtimePackageDir })
    expect(initialized.ok).toBe(true)
    const patchPath = join(initialized.profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, 'not: an-array\n', 'utf8')
    const before = snapshotTree(badPatchHome)
    const badPatch = checkProfile({ dshHome: badPatchHome, dshBin: goodBin, runtimePackageDir })
    expect(badPatch.ok).toBe(false)
    expect(badPatch.issues.map((issue) => issue.code)).toContain(PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PATCH_INVALID)
    expect(snapshotTree(badPatchHome)).toEqual(before)

    const pkgPath = join(initialized.profileDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base']
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    const badBundles = checkProfile({ dshHome: badPatchHome, dshBin: goodBin, runtimePackageDir })
    expect(badBundles.issues.map((issue) => issue.code)).toContain(
      PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_BUNDLES_MISMATCH,
    )
  })

  it('checkProfile is read-only', () => {
    const root = tempRoot()
    const dshHome = join(root, 'dsh-home')
    const goodDsh = writeFakeDsh(root, DSH_EXPECTED_VERSION)
    const init = initProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(init.ok).toBe(true)
    const before = snapshotTree(dshHome)
    const check = checkProfile({ dshHome, dshBin: goodDsh, runtimePackageDir })
    expect(check.ok).toBe(true)
    expect(snapshotTree(dshHome)).toEqual(before)
  })

  it.skipIf(realDsh === null)(
    'loads profile and all 14 role presets with real dsh --dump-config and per-role --patch selection',
    () => {
      if (realDsh === null) return
      const root = tempRoot()
      const dshHome = join(root, 'dsh-home')
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true })

      const init = initProfile({ dshHome, dshBin: realDsh.bin, runtimePackageDir })
      expect(init.ok).toBe(true)
      expect(init.issues).toEqual([])

      const dumped = runDsh(realDsh.bin, ['--dump-config'], dshHome, workspace)
      expect(dumped.status).toBe(0)
      const config = dumped.stdout

      expect(config).toContain('default: ast-ceo')
      for (const roleId of manifest.roster.ids) {
        expect(config).toContain(`preset-${presetIdForRole(roleId)}`)
        expect(config).toContain(`id: ${presetIdForRole(roleId)}`)
      }
      expect(config).toContain('@ast/runtime-dsh/role-plugin')
      expect(config).toContain('includeDefaultRoots: false')
      expect(config).toContain('id: hmr')
      expect(config).not.toMatch(/^\s*name: web-app/m)

      const rolePatchPath = join(root, 'role-default-cfo.patch.yml')
      writeFileSync(rolePatchPath, renderRoleDefaultPatch('cfo'), 'utf8')
      const roleDump = runDsh(realDsh.bin, ['--patch', rolePatchPath, '--dump-config'], dshHome, workspace)
      expect(roleDump.status).toBe(0)
      expect(roleDump.stdout).toContain('default: ast-cfo')

      const governorPatchPath = join(root, 'role-default-governor.patch.yml')
      writeFileSync(governorPatchPath, renderRoleDefaultPatch('governor'), 'utf8')
      const governorDump = runDsh(
        realDsh.bin,
        ['--patch', governorPatchPath, '--dump-config'],
        dshHome,
        workspace,
      )
      expect(governorDump.status).toBe(0)
      expect(governorDump.stdout).toContain('default: ast-governor')

      expect(existsSync(join(dshHome, 'profiles', 'web'))).toBe(false)
    },
  )
})
