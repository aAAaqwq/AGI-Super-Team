import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LearningConfigSchema, parseProjectConfig, validateProjectConfig } from '@ast/contracts'
import { loadSkillSettings, loadSkillSettingsReport, type SkillSettings } from '../../packages/conductor/src/skills/settings.js'
import { loadConfig } from '../../packages/cli/src/config.js'
import { CLI_ERROR_CODES } from '../../packages/cli/src/codes.js'
import { runConfig, type ConfigCommandDeps } from '../../packages/cli/src/commands/config.js'
import { loadAstModelConfig } from '../../packages/runtime-dsh/src/provider-config.js'

const ANSI_RE = /\u001b\[/
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface TestEnv {
  readonly root: string
  readonly home: string
  readonly workspace: string
  readonly env: Record<string, string | undefined>
}

function setup(): TestEnv {
  const root = mkdtempSync(join(tmpdir(), 'ast-learning-config-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  return { root, home, workspace, env: {} }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function userConfigPath(home: string): string {
  return join(home, '.ast', 'config.json')
}

function projectConfigPath(workspace: string): string {
  return join(workspace, '.ast', 'config.json')
}

function localConfigPath(workspace: string): string {
  return join(workspace, '.ast', 'config.local.json')
}

interface Capture {
  readonly io: { writeStdout(text: string): void; writeStderr(text: string): void }
  stdout(): string
  stderr(): string
}

function captureIo(): Capture {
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

async function runConfigCmd(
  args: string[],
  env: TestEnv,
  extra: Partial<ConfigCommandDeps> = {},
): Promise<{ code: number } & Capture> {
  const capture = captureIo()
  const code = await runConfig(args, { cwd: env.workspace, home: env.home, env: env.env, ...extra }, capture.io)
  return { code, ...capture }
}

function parseJson<T = Record<string, unknown>>(capture: Capture): T {
  expect(capture.stdout()).not.toMatch(ANSI_RE)
  return JSON.parse(capture.stdout()) as T
}

function models() {
  return {
    baseURL: 'https://relay.example/v1',
    apiKeyEnv: 'TEST_RELAY_KEY',
    defaultModel: 'm-home',
  }
}

describe('loadSkillSettings defaults and precedence', () => {
  it('returns documented defaults when no config exists', () => {
    const env = setup()
    const settings = loadSkillSettings(env.workspace, env.home, {})
    expect(settings).toEqual({
      reviewInterval: 15,
      autoEdit: true,
      userAutoEdit: false,
      curatorEnabled: true,
      intervalDays: 7,
      staleDays: 14,
      archiveDays: 30,
      idleMinutes: 120,
    })
    const report = loadSkillSettingsReport({ workspace: env.workspace, home: env.home, env: {} })
    expect(report.settings).toEqual(settings)
    expect(report.fieldSources).toEqual({
      reviewInterval: 'default',
      autoEdit: 'default',
      userAutoEdit: 'default',
      curatorEnabled: 'default',
      intervalDays: 'default',
      staleDays: 'default',
      archiveDays: 'default',
      idleMinutes: 'default',
    })
  })

  it('merges user then project then local (local wins) and reports sources', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), {
      learning: {
        reviewInterval: 20,
        autoEdit: true,
        userAutoEdit: true,
        curatorEnabled: true,
        intervalDays: 10,
        staleDays: 20,
        archiveDays: 40,
        idleMinutes: 60,
      },
    })
    writeJson(projectConfigPath(env.workspace), {
      learning: {
        reviewInterval: 21,
        autoEdit: false,
        curatorEnabled: false,
        intervalDays: 11,
        staleDays: 21,
        archiveDays: 41,
        idleMinutes: 61,
      },
    })
    writeJson(localConfigPath(env.workspace), {
      learning: { reviewInterval: 22, staleDays: 22 },
    })

    expect(loadSkillSettings(env.workspace, env.home, {})).toMatchObject({
      reviewInterval: 22,
      autoEdit: false,
      userAutoEdit: true,
      curatorEnabled: false,
      intervalDays: 11,
      staleDays: 22,
      archiveDays: 41,
      idleMinutes: 61,
    })

    const report = loadSkillSettingsReport({ workspace: env.workspace, home: env.home, env: {} })
    expect(report.fieldSources).toMatchObject({
      reviewInterval: 'local',
      staleDays: 'local',
      autoEdit: 'project',
      userAutoEdit: 'user',
      intervalDays: 'project',
    })
    expect(report.sources).toEqual(['user', 'project', 'local'])
    expect(report.displayPaths).toEqual(['~/.ast/config.json', '.ast/config.json', '.ast/config.local.json'])
  })

  it('reads learning blocks from wrapped model configs, bare model configs, and ProjectConfig shapes', () => {
    const wrapped = setup()
    writeJson(userConfigPath(wrapped.home), {
      models: models(),
      learning: { reviewInterval: 31 },
    })
    expect(loadSkillSettings(wrapped.workspace, wrapped.home, {}).reviewInterval).toBe(31)

    const bare = setup()
    writeJson(userConfigPath(bare.home), {
      ...models(),
      learning: { reviewInterval: 32 },
    })
    expect(loadSkillSettings(bare.workspace, bare.home, {}).reviewInterval).toBe(32)

    const project = setup()
    writeJson(projectConfigPath(project.workspace), {
      version: 1,
      contract: { source: 'agi-super-team', ref: 'a'.repeat(40) },
      execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      learning: { reviewInterval: 33 },
    })
    expect(loadSkillSettings(project.workspace, project.home, {}).reviewInterval).toBe(33)
    expect(validateProjectConfig(readJson(projectConfigPath(project.workspace))).learning).toEqual({
      reviewInterval: 33,
    })
  })

  it('authorizes userAutoEdit only from ~/.ast/config.json', () => {
    const project = setup()
    writeJson(userConfigPath(project.home), { learning: { autoEdit: true } })
    writeJson(projectConfigPath(project.workspace), { learning: { userAutoEdit: true, autoEdit: false } })
    expect(loadSkillSettings(project.workspace, project.home, {})).toMatchObject({
      userAutoEdit: false,
      autoEdit: false,
    })

    const local = setup()
    writeJson(userConfigPath(local.home), { learning: { userAutoEdit: false } })
    writeJson(localConfigPath(local.workspace), { learning: { userAutoEdit: true } })
    expect(loadSkillSettings(local.workspace, local.home, {}).userAutoEdit).toBe(false)

    const explicit = setup()
    const explicitPath = join(explicit.root, 'explicit.json')
    writeJson(userConfigPath(explicit.home), { learning: { userAutoEdit: true } })
    writeJson(explicitPath, { learning: { userAutoEdit: true, reviewInterval: 9 } })
    expect(loadSkillSettings(explicit.workspace, explicit.home, { AST_CONFIG: explicitPath })).toMatchObject({
      userAutoEdit: false,
      reviewInterval: 9,
    })
  })

  it('reads only user config when workspace and home roots are equal', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), {
      learning: { reviewInterval: 40, userAutoEdit: true },
    })
    writeJson(join(env.home, '.ast', 'config.local.json'), {
      learning: { reviewInterval: 1 },
    })
    expect(loadSkillSettings(env.home, env.home, {})).toMatchObject({
      reviewInterval: 40,
      userAutoEdit: true,
    })
    const report = loadSkillSettingsReport({ workspace: env.home, home: env.home, env: {} })
    expect(report.sources).toEqual(['user'])
    expect(report.displayPaths).toEqual(['~/.ast/config.json'])
  })

  it('lets AST_SKILL_REVIEW_INTERVAL override config and treats 0 as disabled', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { learning: { reviewInterval: 25 } })
    expect(loadSkillSettings(env.workspace, env.home, { AST_SKILL_REVIEW_INTERVAL: '40' }).reviewInterval).toBe(40)
    expect(loadSkillSettings(env.workspace, env.home, { AST_SKILL_REVIEW_INTERVAL: '0' }).reviewInterval).toBe(0)
    expect(loadSkillSettings(env.workspace, env.home, { AST_SKILL_REVIEW_INTERVAL: '   ' }).reviewInterval).toBe(25)
    expect(loadSkillSettingsReport({
      workspace: env.workspace,
      home: env.home,
      env: { AST_SKILL_REVIEW_INTERVAL: '0' },
    }).fieldSources.reviewInterval).toBe('env')

    for (const bad of ['abc', '-1', '1.5']) {
      expect(() =>
        loadSkillSettings(env.workspace, env.home, { AST_SKILL_REVIEW_INTERVAL: bad }),
      ).toThrowError(/AST_SKILL_REVIEW_INTERVAL/)
    }
  })

  it('refuses dirty learning config instead of falling back to defaults', () => {
    const malformed = setup()
    writeJson(userConfigPath(malformed.home), { learning: { reviewInterval: 20 } })
    mkdirSync(dirname(userConfigPath(malformed.home)), { recursive: true })
    writeFileSync(userConfigPath(malformed.home), '{ not json', 'utf8')
    expect(() => loadSkillSettings(malformed.workspace, malformed.home, {})).toThrowError()

    const cases: Array<[string, unknown]> = [
      ['non-object learning block', { learning: [] }],
      ['wrong field type', { learning: { reviewInterval: '15' } }],
      ['negative reviewInterval', { learning: { reviewInterval: -1 } }],
      ['non-integer intervalDays', { learning: { intervalDays: 1.5 } }],
      ['unknown learning key', { learning: { unknownKnob: true } }],
      ['zero staleDays', { learning: { staleDays: 0 } }],
    ]
    for (const [label, doc] of cases) {
      const env = setup()
      writeJson(localConfigPath(env.workspace), doc)
      expect(() => loadSkillSettings(env.workspace, env.home, {}), label).toThrowError()
    }

    const projectDirty = setup()
    writeJson(projectConfigPath(projectDirty.workspace), { learning: { archiveDays: -5 } })
    expect(() => loadSkillSettings(projectDirty.workspace, projectDirty.home, {})).toThrowError()
  })

  it('accepts reviewInterval 0 from config as disabled', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { learning: { reviewInterval: 0 } })
    expect(loadSkillSettings(env.workspace, env.home, {}).reviewInterval).toBe(0)
  })
})

describe('shared learning contract schema', () => {
  const baseProject = {
    version: 1,
    contract: { source: 'agi-super-team', ref: 'a'.repeat(40) },
    execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
  }

  it('validates optional learning fields and rejects invalid values', () => {
    expect(LearningConfigSchema.parse({ reviewInterval: 0, idleMinutes: 0 })).toEqual({
      reviewInterval: 0,
      idleMinutes: 0,
    })
    expect(
      validateProjectConfig({
        ...baseProject,
        learning: { reviewInterval: 0, autoEdit: false, intervalDays: 3, staleDays: 5, archiveDays: 9 },
      }).learning,
    ).toMatchObject({ reviewInterval: 0, autoEdit: false, staleDays: 5 })
    expect(() => parseProjectConfig({ ...baseProject, learning: { reviewInterval: -1 } })).toThrowError()
    expect(() => parseProjectConfig({ ...baseProject, learning: { unknownKnob: true } })).toThrowError()
    expect(() => parseProjectConfig({ ...baseProject, learning: { autoEdit: 'yes' } })).toThrowError()
    expect(() => parseProjectConfig({ ...baseProject, learning: { userAutoEdit: true } })).toThrowError()
  })
})

describe('model overrides in .ast/config.local.json', () => {
  it('loads local model overrides in runtime-dsh and CLI config loading', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), {
      models: {
        baseURL: 'https://home.example/v1',
        apiKeyEnv: 'HOME_KEY',
        defaultModel: 'm-home',
        roleModels: { ceo: 'm-ceo-home' },
        timeoutMs: 30_000,
      },
    })
    writeJson(projectConfigPath(env.workspace), {
      models: {
        defaultModel: 'm-project',
        roleModels: { cto: 'm-cto-project' },
      },
    })
    writeJson(localConfigPath(env.workspace), {
      models: {
        defaultModel: 'm-local',
        roleModels: { cmo: 'm-cmo-local' },
        timeoutMs: 45_000,
      },
    })

    const dsh = loadAstModelConfig({ home: env.home, cwd: env.workspace, env: {} })
    expect(dsh.sources).toEqual(['home', 'project', 'local'])
    expect(dsh.displayPaths).toEqual(['~/.ast/config.json', '.ast/config.json', '.ast/config.local.json'])
    expect(dsh.config).toMatchObject({
      baseURL: 'https://home.example/v1',
      apiKeyEnv: 'HOME_KEY',
      defaultModel: 'm-local',
      roleModels: { ceo: 'm-ceo-home', cto: 'm-cto-project', cmo: 'm-cmo-local' },
      timeoutMs: 45_000,
    })

    const cli = loadConfig({ home: env.home, cwd: env.workspace, env: {} })
    expect(cli.sources).toEqual(['home', 'project', 'local'])
    expect(cli.displayPaths).toEqual(['~/.ast/config.json', '.ast/config.json', '.ast/config.local.json'])
    expect(cli.models).toMatchObject({
      baseURL: 'https://home.example/v1',
      defaultModel: 'm-local',
      roleModels: { ceo: 'm-ceo-home', cto: 'm-cto-project', cmo: 'm-cmo-local' },
      timeoutMs: 45_000,
    })
    expect(cli.fieldSources).toMatchObject({
      baseURL: 'home',
      defaultModel: 'local',
      timeoutMs: 'local',
      roleModels: 'local',
    })
    expect(cli.roleModelSources).toEqual({ ceo: 'home', cto: 'project', cmo: 'local' })
  })

  it('accepts bare-root models in local config and keeps AST_CONFIG as the sole model source', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { models: models() })
    writeJson(localConfigPath(env.workspace), {
      defaultModel: 'm-local-bare',
      roleModels: { cto: 'm-cto-bare' },
    })
    const cli = loadConfig({ home: env.home, cwd: env.workspace, env: {} })
    expect(cli.models).toMatchObject({ defaultModel: 'm-local-bare', roleModels: { cto: 'm-cto-bare' } })

    const explicit = join(env.root, 'explicit.json')
    writeJson(explicit, { models: { ...models(), defaultModel: 'm-explicit' } })
    const dsh = loadAstModelConfig({ home: env.home, cwd: env.workspace, env: { AST_CONFIG: explicit } })
    expect(dsh.sources).toEqual(['env'])
    expect(dsh.config.defaultModel).toBe('m-explicit')
  })

  it('does not fail when config.local.json only holds learning settings', () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { models: models() })
    writeJson(localConfigPath(env.workspace), { learning: { reviewInterval: 0 } })
    expect(loadAstModelConfig({ home: env.home, cwd: env.workspace, env: {} }).config.baseURL).toBe(
      'https://relay.example/v1',
    )
    expect(loadConfig({ home: env.home, cwd: env.workspace, env: {} }).models?.baseURL).toBe(
      'https://relay.example/v1',
    )
    expect(loadSkillSettings(env.workspace, env.home, {}).reviewInterval).toBe(0)
  })
})

describe('ast config learning.* commands', () => {
  it('sets, gets and unsets learning keys across user, project and local scopes', async () => {
    const env = setup()
    const setLocal = await runConfigCmd(
      ['set', 'learning.reviewInterval', '30', '--scope', 'local', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(setLocal.code).toBe(0)
    expect(parseJson(setLocal)).toMatchObject({
      ok: true,
      key: 'learning.reviewInterval',
      value: 30,
      scope: 'local',
      path: localConfigPath(env.workspace),
      displayPath: '.ast/config.local.json',
      changed: true,
    })
    expect(readJson(localConfigPath(env.workspace))).toEqual({ learning: { reviewInterval: 30 } })

    const setUser = await runConfigCmd(
      ['set', 'learning.autoEdit', 'false', '--scope', 'user', '--json'],
      env,
    )
    expect(setUser.code).toBe(0)
    expect(readJson(userConfigPath(env.home))).toEqual({ learning: { autoEdit: false } })

    const setUserInterval = await runConfigCmd(
      ['set', 'learning.reviewInterval', '20', '--scope', 'user', '--json'],
      env,
    )
    expect(setUserInterval.code).toBe(0)

    const setProject = await runConfigCmd(
      ['set', 'learning.curatorEnabled', 'true', '--scope', 'project', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(setProject.code).toBe(0)
    expect(readJson(projectConfigPath(env.workspace))).toEqual({ learning: { curatorEnabled: true } })

    const getLocal = await runConfigCmd(
      ['get', 'learning.reviewInterval', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(getLocal.code).toBe(0)
    expect(parseJson(getLocal)).toMatchObject({
      ok: true,
      key: 'learning.reviewInterval',
      value: 30,
      source: 'local',
    })

    const getUser = await runConfigCmd(
      ['get', 'learning.autoEdit', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(parseJson(getUser)).toMatchObject({ value: false, source: 'user' })

    const getUserScoped = await runConfigCmd(
      ['get', 'learning.reviewInterval', '--scope', 'user', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(parseJson(getUserScoped)).toMatchObject({ value: 20, source: 'user' })
    const getLocalScoped = await runConfigCmd(
      ['get', 'learning.reviewInterval', '--scope', 'local', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(parseJson(getLocalScoped)).toMatchObject({ value: 30, source: 'local' })

    const getDefault = await runConfigCmd(
      ['get', 'learning.staleDays', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(parseJson(getDefault)).toMatchObject({ value: 14, source: 'default' })

    const getEnv = await runConfigCmd(
      ['get', 'learning.reviewInterval', '--workspace', env.workspace, '--json'],
      env,
      { env: { AST_SKILL_REVIEW_INTERVAL: '0' } },
    )
    expect(parseJson(getEnv)).toMatchObject({ value: 0, source: 'env' })

    const plainGet = await runConfigCmd(
      ['get', 'learning.reviewInterval', '--workspace', env.workspace],
      env,
    )
    expect(plainGet.code).toBe(0)
    expect(plainGet.stdout()).toBe('learning.reviewInterval = 30 (source: local)\n')

    const wholeLearning = await runConfigCmd(
      ['get', 'learning', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(wholeLearning.code).toBe(0)
    expect(parseJson<{ value: SkillSettings }>(wholeLearning).value).toMatchObject({
      reviewInterval: 30,
      autoEdit: false,
      curatorEnabled: true,
      intervalDays: 7,
    })

    const unset = await runConfigCmd(
      ['unset', 'learning.reviewInterval', '--scope', 'local', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(unset.code).toBe(0)
    expect(parseJson(unset)).toMatchObject({ ok: true, changed: true, key: 'learning.reviewInterval' })
    expect(readJson(localConfigPath(env.workspace))).toEqual({})

    const unsetAgain = await runConfigCmd(
      ['unset', 'learning.reviewInterval', '--scope', 'local', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(unsetAgain.code).toBe(0)
    expect(parseJson(unsetAgain)).toMatchObject({ ok: true, changed: false })
  })

  it('rejects userAutoEdit outside user scope and never writes it', async () => {
    const env = setup()
    for (const scope of ['project', 'local'] as const) {
      const result = await runConfigCmd(
        ['set', 'learning.userAutoEdit', 'true', '--scope', scope, '--workspace', env.workspace, '--json'],
        env,
      )
      expect(result.code, scope).toBe(1)
      expect(parseJson<{ error: { code: string } }>(result)).toMatchObject({
        error: { code: CLI_ERROR_CODES.AST_CONFIG_INVALID },
      })
    }
    expect(existsSync(projectConfigPath(env.workspace))).toBe(false)
    expect(existsSync(localConfigPath(env.workspace))).toBe(false)

    const explicit = join(env.root, 'explicit.json')
    const envWrite = await runConfigCmd(
      ['set', 'learning.userAutoEdit', 'true', '--json'],
      env,
      { env: { AST_CONFIG: explicit } },
    )
    expect(envWrite.code).toBe(1)
    expect(existsSync(explicit)).toBe(false)

    const user = await runConfigCmd(['set', 'learning.userAutoEdit', 'true', '--scope', 'user', '--json'], env)
    expect(user.code).toBe(0)
    expect(readJson(userConfigPath(env.home))).toEqual({ learning: { userAutoEdit: true } })
    expect(loadSkillSettings(env.workspace, env.home, {}).userAutoEdit).toBe(true)
  })

  it('preserves ProjectConfig and bare model shapes when writing learning keys', async () => {
    const env = setup()
    const projectDoc = {
      version: 1,
      contract: { source: 'agi-super-team', ref: 'a'.repeat(40) },
      execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      roles: { extra: ['.ast/roles/local-echo'] },
    }
    writeJson(projectConfigPath(env.workspace), projectDoc)
    const set = await runConfigCmd(
      ['set', 'learning.intervalDays', '5', '--scope', 'project', '--workspace', env.workspace, '--json'],
      env,
    )
    expect(set.code).toBe(0)
    const after = readJson(projectConfigPath(env.workspace))
    expect(after).toMatchObject({
      version: 1,
      roles: { extra: ['.ast/roles/local-echo'] },
      learning: { intervalDays: 5 },
    })
    expect(validateProjectConfig(after).learning).toEqual({ intervalDays: 5 })

    const bareEnv = setup()
    writeJson(localConfigPath(bareEnv.workspace), models())
    const bareSet = await runConfigCmd(
      ['set', 'learning.idleMinutes', '45', '--scope', 'local', '--workspace', bareEnv.workspace, '--json'],
      bareEnv,
    )
    expect(bareSet.code).toBe(0)
    const bareAfter = readJson(localConfigPath(bareEnv.workspace))
    expect(bareAfter).toMatchObject({ ...models(), learning: { idleMinutes: 45 } })
    expect(bareAfter).not.toHaveProperty('models')
  })

  it('refuses dirty learning config on read and write instead of ignoring it', async () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { learning: { reviewInterval: -1 } })
    const original = readFileSync(userConfigPath(env.home), 'utf8')

    const get = await runConfigCmd(['get', 'learning.reviewInterval', '--json'], env)
    expect(get.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(get)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_INVALID },
    })

    const set = await runConfigCmd(['set', 'learning.autoEdit', 'false', '--json'], env)
    expect(set.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(set)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_INVALID },
    })
    expect(readFileSync(userConfigPath(env.home), 'utf8')).toBe(original)

    const badWrite = await runConfigCmd(['set', 'learning.intervalDays', '0', '--json'], env)
    expect(badWrite.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(badWrite)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_INVALID },
    })
  })

  it('rejects invalid learning values and unknown/secret keys without touching files', async () => {
    const env = setup()
    const clean = setup()
    writeJson(userConfigPath(clean.home), { learning: { reviewInterval: 20 } })
    const original = readFileSync(userConfigPath(clean.home), 'utf8')

    const cases: Array<[string[], string]> = [
      [['set', 'learning.reviewInterval', '1.5'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'learning.reviewInterval', 'abc'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'learning.intervals', '5'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      [['set', 'learning.apiKey', 'sk-nope', '--scope', 'user', '--workspace', clean.workspace], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'learning.curatorEnabled', 'maybe'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['unset', 'learning.foo', '--json'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
    ]
    for (const [args, code] of cases) {
      const result = await runConfigCmd(args, clean)
      expect(result.code, args.join(' ')).toBe(1)
      if (args.includes('--json')) {
        expect(parseJson<{ error: { code: string } }>(result)).toMatchObject({ error: { code } })
      } else {
        expect(result.stderr(), args.join(' ')).toContain(code)
      }
    }
    expect(readFileSync(userConfigPath(clean.home), 'utf8')).toBe(original)

    const badValue = await runConfigCmd(['set', 'learning.reviewInterval', 'abc', '--json'], env)
    expect(badValue.code).toBe(1)
    expect(existsSync(userConfigPath(env.home))).toBe(false)
  })

  it('writes model overrides to --scope local and keeps local out of model sources when it has only learning', async () => {
    const env = setup()
    writeJson(userConfigPath(env.home), { models: models() })
    for (const [key, value] of [
      ['models.defaultModel', 'm-local'],
      ['models.timeoutMs', '45000'],
    ] as const) {
      const result = await runConfigCmd(
        ['set', key, value, '--scope', 'local', '--workspace', env.workspace, '--json'],
        env,
      )
      expect(result.code, key).toBe(0)
    }
    expect(readJson(localConfigPath(env.workspace))).toEqual({
      models: { defaultModel: 'm-local', timeoutMs: 45_000 },
    })
    const list = await runConfigCmd(['list', '--json'], env)
    expect(list.code).toBe(0)
    expect(parseJson(list)).toMatchObject({
      sources: ['home', 'local'],
      displayPaths: ['~/.ast/config.json', '.ast/config.local.json'],
      models: { baseURL: 'https://relay.example/v1', defaultModel: 'm-local', timeoutMs: 45_000 },
    })

    const learningOnly = setup()
    writeJson(userConfigPath(learningOnly.home), { models: models() })
    writeJson(localConfigPath(learningOnly.workspace), { learning: { reviewInterval: 0 } })
    const learningOnlyList = await runConfigCmd(['list', '--json'], learningOnly)
    expect(parseJson<{ sources: string[]; learning: SkillSettings }>(learningOnlyList)).toMatchObject({
      sources: ['home'],
      learning: { reviewInterval: 0 },
    })
  })

  it('rejects dirty learning config in ast config validate', async () => {
    const env = setup()
    writeJson(userConfigPath(env.home), {
      models: models(),
      learning: { reviewInterval: -1 },
    })
    const result = await runConfigCmd(['validate', '--json'], env, {
      env: { TEST_RELAY_KEY: 'secret-value' },
      probeDsh: () => ({ found: true, version: '0.3.0-rc.4' }),
    })
    expect(result.code).toBe(1)
    expect(parseJson<{ issues: Array<{ code: string }> }>(result).issues).toContainEqual(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_CONFIG_INVALID }),
    )
  })

  it('exposes effective learning settings in list and preserves model listing', async () => {
    const env = setup()
    writeJson(userConfigPath(env.home), {
      models: models(),
      learning: { reviewInterval: 25, autoEdit: false },
    })
    const list = await runConfigCmd(['list', '--json'], env)
    expect(list.code).toBe(0)
    const payload = parseJson<{
      ok: boolean
      models: { baseURL: string }
      learning: SkillSettings
      learningSources?: Record<string, string>
    }>(list)
    expect(payload.models.baseURL).toBe('https://relay.example/v1')
    expect(payload.learning).toMatchObject({ reviewInterval: 25, autoEdit: false, staleDays: 14 })
    expect(payload.learningSources?.reviewInterval).toBe('user')

    const human = await runConfigCmd(['list'], env)
    expect(human.code).toBe(0)
    expect(human.stdout()).toContain('learning.reviewInterval')
  })
})
