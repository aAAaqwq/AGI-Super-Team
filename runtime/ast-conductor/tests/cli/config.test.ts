import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateProjectConfig } from '@ast/contracts'
import { MODEL_CONFIG_FIELDS } from '../../packages/cli/src/config.js'
import { CLI_ERROR_CODES } from '../../packages/cli/src/codes.js'
import { findSecretField, parseConfigKey } from '../../packages/cli/src/commands/config-store.js'
import { runConfig, runConfigure, type ConfigCommandDeps } from '../../packages/cli/src/commands/config.js'
import { parseRoleModelSpecs, runConfigWizard } from '../../packages/cli/src/commands/config-wizard.js'
import {
  MODEL_CONFIG_JSON_SCHEMA,
  MODEL_CONFIG_REQUIRED_FIELDS,
} from '../../packages/cli/src/commands/config-inspect.js'
import { CONFIG_SETTABLE_KEYS } from '../../packages/cli/src/commands/config-store.js'
import { main } from '../../packages/cli/src/index.js'

const ANSI_RE = /\u001b\[/
const EXAMPLE_BASE = 'https://relay.example/v1'
const EXAMPLE_ENV = 'TEST_RELAY_KEY'
const EXAMPLE_MODEL = 'deepseek-v4-flash'
const SECRET_VALUE = 'sk-super-secret-do-not-print'

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface TestEnv {
  readonly root: string
  readonly home: string
  readonly cwd: string
  readonly env: Record<string, string | undefined>
}

function setup(): TestEnv {
  const root = mkdtempSync(join(tmpdir(), 'ast-config-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  return { root, home, cwd, env: {} }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function homeConfigPath(home: string): string {
  return join(home, '.ast', 'config.json')
}

function projectConfigPath(workspace: string): string {
  return join(workspace, '.ast', 'config.json')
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
  const code = await runConfig(
    args,
    { cwd: env.cwd, home: env.home, env: env.env, ...extra },
    capture.io,
  )
  return { code, ...capture }
}

function parseJson<T = Record<string, unknown>>(capture: Capture): T {
  expect(capture.stdout()).not.toMatch(ANSI_RE)
  return JSON.parse(capture.stdout()) as T
}

function writeValidHome(env: TestEnv, overrides: Record<string, unknown> = {}): void {
  writeJson(homeConfigPath(env.home), {
    models: {
      baseURL: EXAMPLE_BASE,
      apiKeyEnv: EXAMPLE_ENV,
      defaultModel: EXAMPLE_MODEL,
      ...overrides,
    },
  })
}

function writeCompleteHome(env: TestEnv, extraModels: Record<string, unknown> = {}): void {
  writeValidHome(env, {
    roleModels: { ceo: 'm-ceo' },
    timeoutMs: 30000,
    ...extraModels,
  })
}

function okDsh() {
  return { found: true, version: '0.3.0-rc.4' }
}

function askFromQueue(answers: string[]): {
  ask: (question: string) => Promise<string>
  questions: string[]
} {
  const queue = [...answers]
  const questions: string[] = []
  return {
    ask: async (question: string) => {
      questions.push(question)
      if (queue.length === 0) return ''
      return queue.shift() as string
    },
    questions,
  }
}

describe('ast config file', () => {
  it('prints home, project, and AST_CONFIG target paths without writing', async () => {
    const env = setup()
    const user = await runConfigCmd(['file', '--json'], env)
    expect(user.code).toBe(0)
    const userPayload = parseJson<{ ok: boolean; scope: string; path: string; exists: boolean }>(user)
    expect(userPayload).toMatchObject({ ok: true, scope: 'user', path: homeConfigPath(env.home), exists: false })
    expect(existsSync(homeConfigPath(env.home))).toBe(false)

    const ws = join(env.root, 'project-a')
    mkdirSync(ws, { recursive: true })
    const project = await runConfigCmd(['file', '--scope', 'project', '--workspace', ws, '--json'], env)
    expect(project.code).toBe(0)
    expect(parseJson(project)).toMatchObject({
      scope: 'project',
      requestedScope: 'project',
      path: projectConfigPath(ws),
      exists: false,
    })

    const explicit = join(env.root, 'alt-config.json')
    const fromEnv = await runConfigCmd(['file', '--json'], env, { env: { AST_CONFIG: explicit } })
    expect(fromEnv.code).toBe(0)
    const envPayload = parseJson<{ scope: string; path: string; note?: string }>(fromEnv)
    expect(envPayload.scope).toBe('env')
    expect(envPayload.path).toBe(explicit)
    expect(envPayload.note).toContain('AST_CONFIG')

    const explicitUser = await runConfigCmd(['file', '--scope', 'user', '--json'], env, {
      env: { AST_CONFIG: explicit },
    })
    expect(parseJson<{ scope: string; path: string }>(explicitUser)).toMatchObject({
      scope: 'user',
      path: homeConfigPath(env.home),
    })

    const human = await runConfigCmd(['file', '--scope', 'project', '--workspace', ws], env)
    expect(human.code).toBe(0)
    expect(human.stdout()).toBe(`${projectConfigPath(ws)}\n`)
    expect(human.stdout()).not.toMatch(ANSI_RE)
  })

  it('supports --help at top level and per subcommand', async () => {
    const env = setup()
    const top = await runConfigCmd(['--help'], env)
    expect(top.code).toBe(0)
    expect(top.stdout()).toContain('Usage: ast config')
    expect(top.stdout()).toContain('ast configure')
    expect(top.stdout()).toContain('models.roleModels.<role>')
    expect(top.stdout()).not.toMatch(ANSI_RE)

    const setHelp = await runConfigCmd(['set', '--help'], env)
    expect(setHelp.code).toBe(0)
    expect(setHelp.stdout()).toContain('Usage: ast config set')
    expect(setHelp.stdout()).toContain('--scope')
  })
})

describe('ast config set / list / get (home)', () => {
  it('writes home config atomically, lists effective values/sources, and never prints secrets', async () => {
    const env = setup()
    const runtimeEnv = { [EXAMPLE_ENV]: SECRET_VALUE, ...env.env }

    expect((await runConfigCmd(['set', 'models.baseURL', 'https://relay.example/v1/'], env, { env: runtimeEnv })).code).toBe(0)
    const apiKey = await runConfigCmd(['set', 'models.apiKeyEnv', EXAMPLE_ENV, '--json'], env, { env: runtimeEnv })
    expect(apiKey.code).toBe(0)
    expect(parseJson(apiKey)).toMatchObject({
      ok: true,
      key: 'models.apiKeyEnv',
      value: EXAMPLE_ENV,
      apiKeyStatus: 'present (redacted)',
      scope: 'user',
      changed: true,
    })
    expect(apiKey.stdout()).not.toContain(SECRET_VALUE)
    expect((await runConfigCmd(['set', 'models.defaultModel', EXAMPLE_MODEL], env, { env: runtimeEnv })).code).toBe(0)
    expect((await runConfigCmd(['set', 'models.roleModels.ceo', 'm-ceo'], env, { env: runtimeEnv })).code).toBe(0)
    expect((await runConfigCmd(['set', 'models.timeoutMs', '45000'], env, { env: runtimeEnv })).code).toBe(0)

    const stored = readJson<{ models: Record<string, unknown> }>(homeConfigPath(env.home))
    expect(stored.models).toEqual({
      baseURL: EXAMPLE_BASE,
      apiKeyEnv: EXAMPLE_ENV,
      defaultModel: EXAMPLE_MODEL,
      roleModels: { ceo: 'm-ceo' },
      timeoutMs: 45000,
    })
    expect(readFileSync(homeConfigPath(env.home), 'utf8')).not.toContain(SECRET_VALUE)
    expect(readdirSync(join(env.home, '.ast'))).toEqual(['config.json'])

    const list = await runConfigCmd(['list', '--json'], env, { env: runtimeEnv })
    expect(list.code).toBe(0)
    const listPayload = parseJson<{
      ok: boolean
      found: boolean
      sources: string[]
      displayPaths: string[]
      models: Record<string, unknown>
      fieldSources: Record<string, string>
      roleModelSources: Record<string, string>
    }>(list)
    expect(listPayload).toMatchObject({
      ok: true,
      found: true,
      sources: ['home'],
      displayPaths: ['~/.ast/config.json'],
      fieldSources: {
        baseURL: 'home',
        apiKeyEnv: 'home',
        defaultModel: 'home',
        roleModels: 'home',
        timeoutMs: 'home',
        streamIdleTimeoutMs: 'default',
      },
      roleModelSources: { ceo: 'home' },
    })
    expect(listPayload.models).toEqual({
      baseURL: EXAMPLE_BASE,
      apiKeyEnv: EXAMPLE_ENV,
      apiKeyStatus: 'present (redacted)',
      defaultModel: EXAMPLE_MODEL,
      roleModels: { ceo: 'm-ceo' },
      timeoutMs: 45000,
      streamIdleTimeoutMs: 120000,
    })
    expect(list.stdout()).not.toContain(SECRET_VALUE)

    const humanList = await runConfigCmd(['show'], env, { env: runtimeEnv })
    expect(humanList.code).toBe(0)
    expect(humanList.stdout()).not.toMatch(ANSI_RE)
    expect(humanList.stdout()).toContain(`baseURL: ${EXAMPLE_BASE} (source: home)`)
    expect(humanList.stdout()).toContain(`apiKeyEnv: ${EXAMPLE_ENV}`)
    expect(humanList.stdout()).toContain('present (redacted)')
    expect(humanList.stdout()).toContain('timeoutMs: 45000 (source: home)')
    expect(humanList.stdout()).toContain('streamIdleTimeoutMs: 120000 (source: default)')
    expect(humanList.stdout()).not.toContain(SECRET_VALUE)

    const whole = await runConfigCmd(['get', '--json'], env, { env: runtimeEnv })
    expect(whole.code).toBe(0)
    expect(parseJson<{ key: string | null; models: Record<string, unknown> }>(whole)).toMatchObject({
      ok: true,
      key: null,
      models: { baseURL: EXAMPLE_BASE, roleModels: { ceo: 'm-ceo' } },
    })

    const keyCases: Array<[string, unknown, string | null, string?]> = [
      ['models.baseURL', EXAMPLE_BASE, 'home'],
      ['models.apiKeyEnv', EXAMPLE_ENV, 'home', 'present (redacted)'],
      ['models.defaultModel', EXAMPLE_MODEL, 'home'],
      ['models.roleModels', { ceo: 'm-ceo' }, 'home'],
      ['models.roleModels.ceo', 'm-ceo', 'home'],
      ['models.roleModels.cto', null, null],
      ['models.timeoutMs', 45000, 'home'],
      ['models.streamIdleTimeoutMs', 120000, 'default'],
    ]
    for (const [key, value, source, apiKeyStatus] of keyCases) {
      const got = await runConfigCmd(['get', key, '--json'], env, { env: runtimeEnv })
      expect(got.code).toBe(0)
      const payload = parseJson<{ ok: boolean; key: string; value: unknown; source: string | null; apiKeyStatus?: string }>(got)
      expect(payload).toMatchObject({ ok: true, key, value, source })
      if (apiKeyStatus !== undefined) expect(payload.apiKeyStatus).toBe(apiKeyStatus)
    }

    const plainGet = await runConfigCmd(['get', 'models.roleModels.ceo'], env, { env: runtimeEnv })
    expect(plainGet.code).toBe(0)
    expect(plainGet.stdout()).toBe('models.roleModels.ceo = m-ceo (source: home)\n')
    expect(plainGet.stdout()).not.toMatch(ANSI_RE)
    expect(plainGet.stdout()).not.toContain(SECRET_VALUE)
  })

  it('list reports missing config cleanly and get requires a config', async () => {
    const env = setup()
    const list = await runConfigCmd(['list', '--json'], env)
    expect(list.code).toBe(0)
    expect(parseJson(list)).toMatchObject({
      ok: true,
      found: false,
      models: null,
      fieldSources: {},
      roleModelSources: {},
    })
    expect((list.stdout())).not.toMatch(ANSI_RE)

    const plain = await runConfigCmd(['list'], env)
    expect(plain.code).toBe(0)
    expect(plain.stdout()).toContain('未找到模型配置')

    const get = await runConfigCmd(['get', '--json'], env)
    expect(get.code).toBe(1)
    const payload = parseJson<{ ok: boolean; error: { code: string } }>(get)
    expect(payload).toMatchObject({ ok: false, error: { code: CLI_ERROR_CODES.AST_CONFIG_MISSING } })
  })

  it('rejects invalid values, unknown keys, and plaintext secrets without touching the file', async () => {
    const env = setup()
    writeCompleteHome(env)
    const original = readFileSync(homeConfigPath(env.home), 'utf8')

    const cases: Array<[string[], string]> = [
      [['set', 'models.baseURL', 'ftp://relay.example/v1'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.baseURL', 'https://relay.example/v1/chat/completions'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.apiKeyEnv', 'not a var'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'models.apiKeyEnv', SECRET_VALUE], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'models.defaultModel', ''], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.timeoutMs', '999'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.timeoutMs', '600001'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.timeoutMs', 'abc'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.streamIdleTimeoutMs', '3600001'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.roleModels.Bad_Role', 'm'], CLI_ERROR_CODES.AST_CONFIG_INVALID],
      [['set', 'models.roleModels.../bad', 'm'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      [['set', 'models.roleModels', '{"apiKey":"sk-secret"}'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'models.foo', 'bar'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      [['set', 'apiKey', 'sk-nope'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'models.apiKey', 'sk-nope'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['set', 'models.authorization', 'Bearer sk-nope'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['get', 'models.foo', '--json'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      [['get', 'models.apiKey', '--json'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      [['unset', 'models.foo', '--json'], CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      [['unset', 'models.secret', '--json'], CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
    ]
    for (const [args, expectedCode] of cases) {
      const result = await runConfigCmd(args, env)
      expect(result.code, args.join(' ')).toBe(1)
      if (args.includes('--json')) {
        const payload = parseJson<{ ok: boolean; error: { code: string } }>(result)
        expect(payload.ok).toBe(false)
        expect(payload.error.code, args.join(' ')).toBe(expectedCode)
      } else {
        expect(result.stderr(), args.join(' ')).toContain(expectedCode)
      }
      expect(result.stdout()).not.toContain(SECRET_VALUE)
      expect(result.stderr()).not.toContain(SECRET_VALUE)
      expect(readFileSync(homeConfigPath(env.home), 'utf8')).toBe(original)
    }
  })

  it('accepts namespaced roles and canonical kebab-case role ids', async () => {
    const env = setup()
    writeCompleteHome(env)
    expect((await runConfigCmd(['set', 'models.roleModels.project:local-echo', 'm-local'], env)).code).toBe(0)
    expect((await runConfigCmd(['set', 'models.roleModels.ceo-2', 'm-ceo-2'], env)).code).toBe(0)
    const stored = readJson<{ models: { roleModels: Record<string, string> } }>(homeConfigPath(env.home))
    expect(stored.models.roleModels).toEqual({
      ceo: 'm-ceo',
      'project:local-echo': 'm-local',
      'ceo-2': 'm-ceo-2',
    })
  })

  it('unset removes keys and roles idempotently', async () => {
    const env = setup()
    writeCompleteHome(env, { roleModels: { ceo: 'm-ceo', cto: 'm-cto' }, streamIdleTimeoutMs: 90000 })

    const removeRole = await runConfigCmd(['unset', 'models.roleModels.ceo', '--json'], env)
    expect(removeRole.code).toBe(0)
    expect(parseJson(removeRole)).toMatchObject({ ok: true, key: 'models.roleModels.ceo', changed: true })
    let stored = readJson<{ models: Record<string, unknown> }>(homeConfigPath(env.home))
    expect(stored.models.roleModels).toEqual({ cto: 'm-cto' })

    const missingRole = await runConfigCmd(['unset', 'models.roleModels.ceo', '--json'], env)
    expect(missingRole.code).toBe(0)
    expect(parseJson(missingRole)).toMatchObject({ ok: true, changed: false })
    expect((missingRole.stdout())).toContain('未设置')

    const removeTimeout = await runConfigCmd(['unset', 'models.timeoutMs', '--json'], env)
    expect(removeTimeout.code).toBe(0)
    expect(parseJson(removeTimeout)).toMatchObject({ changed: true })
    stored = readJson<{ models: Record<string, unknown> }>(homeConfigPath(env.home))
    expect(stored.models.timeoutMs).toBeUndefined()
    const timeout = await runConfigCmd(['get', 'models.timeoutMs', '--json'], env)
    expect(parseJson(timeout)).toMatchObject({ value: 60000, source: 'default' })

    const removeAllRoles = await runConfigCmd(['unset', 'models.roleModels'], env)
    expect(removeAllRoles.code).toBe(0)
    stored = readJson<{ models: Record<string, unknown> }>(homeConfigPath(env.home))
    expect(stored.models.roleModels).toBeUndefined()

    const missingFile = setup()
    const absent = await runConfigCmd(['unset', 'models.defaultModel', '--json'], missingFile)
    expect(absent.code).toBe(0)
    expect(parseJson(absent)).toMatchObject({ ok: true, changed: false })
    expect(existsSync(homeConfigPath(missingFile.home))).toBe(false)
  })

  it('refuses to write when the existing file is invalid JSON or already contains secret fields', async () => {
    const env = setup()
    const path = homeConfigPath(env.home)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{ not json', 'utf8')
    const invalid = await runConfigCmd(['set', 'models.defaultModel', 'm'], env)
    expect(invalid.code).toBe(1)
    expect(invalid.stderr()).toContain(CLI_ERROR_CODES.AST_CONFIG_INVALID)
    expect(readFileSync(path, 'utf8')).toBe('{ not json')

    writeJson(path, {
      models: {
        baseURL: EXAMPLE_BASE,
        apiKeyEnv: EXAMPLE_ENV,
        defaultModel: EXAMPLE_MODEL,
        apiKey: SECRET_VALUE,
      },
    })
    const original = readFileSync(path, 'utf8')
    const secret = await runConfigCmd(['set', 'models.defaultModel', 'm-new', '--json'], env)
    expect(secret.code).toBe(1)
    expect(parseJson<{ error: { code: string; message: string } }>(secret)).toMatchObject({
      ok: false,
      error: { code: CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET },
    })
    expect(secret.stdout()).not.toContain(SECRET_VALUE)
    expect(readFileSync(path, 'utf8')).toBe(original)

    const list = await runConfigCmd(['list', '--json'], env)
    expect(list.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(list)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET },
    })
  })
})

describe('home + project merge and sources', () => {
  it('merges home then project (roleModels by key) and reports per-field sources', async () => {
    const env = setup()
    writeJson(homeConfigPath(env.home), {
      models: {
        baseURL: 'https://home.example/v1',
        apiKeyEnv: 'HOME_KEY',
        roleModels: { ceo: 'm-ceo-home' },
        timeoutMs: 30000,
      },
    })
    writeJson(projectConfigPath(env.cwd), {
      models: {
        defaultModel: 'm-project',
        roleModels: { cto: 'm-cto-project' },
      },
    })

    const list = await runConfigCmd(['list', '--json'], env, { env: { HOME_KEY: SECRET_VALUE } })
    expect(list.code).toBe(0)
    const payload = parseJson<{
      sources: string[]
      displayPaths: string[]
      models: Record<string, unknown>
      fieldSources: Record<string, string>
      roleModelSources: Record<string, string>
    }>(list)
    expect(payload.sources).toEqual(['home', 'project'])
    expect(payload.displayPaths).toEqual(['~/.ast/config.json', '.ast/config.json'])
    expect(payload.models).toMatchObject({
      baseURL: 'https://home.example/v1',
      apiKeyEnv: 'HOME_KEY',
      apiKeyStatus: 'present (redacted)',
      defaultModel: 'm-project',
      roleModels: { ceo: 'm-ceo-home', cto: 'm-cto-project' },
      timeoutMs: 30000,
      streamIdleTimeoutMs: 120000,
    })
    expect(payload.fieldSources).toEqual({
      baseURL: 'home',
      apiKeyEnv: 'home',
      defaultModel: 'project',
      roleModels: 'project',
      timeoutMs: 'home',
      streamIdleTimeoutMs: 'default',
    })
    expect(payload.roleModelSources).toEqual({ ceo: 'home', cto: 'project' })

    const base = parseJson<{ value: string; source: string }>(
      await runConfigCmd(['get', 'models.baseURL', '--json'], env),
    )
    expect(base).toMatchObject({ value: 'https://home.example/v1', source: 'home' })
    const ceo = parseJson<{ value: string; source: string }>(
      await runConfigCmd(['get', 'models.roleModels.ceo', '--json'], env),
    )
    expect(ceo).toMatchObject({ value: 'm-ceo-home', source: 'home' })
    const cto = parseJson<{ value: string; source: string }>(
      await runConfigCmd(['get', 'models.roleModels.cto', '--json'], env),
    )
    expect(cto).toMatchObject({ value: 'm-cto-project', source: 'project' })
    const stream = parseJson<{ value: number; source: string }>(
      await runConfigCmd(['get', 'models.streamIdleTimeoutMs', '--json'], env),
    )
    expect(stream).toMatchObject({ value: 120000, source: 'default' })
  })

  it('uses AST_CONFIG as the sole source when set', async () => {
    const env = setup()
    writeCompleteHome(env)
    const explicit = join(env.root, 'explicit.json')
    writeJson(explicit, {
      models: {
        baseURL: 'https://explicit.example/v1',
        apiKeyEnv: 'EXPLICIT_KEY',
        defaultModel: 'm-explicit',
      },
    })
    const extra = { AST_CONFIG: explicit, EXPLICIT_KEY: SECRET_VALUE }
    const list = await runConfigCmd(['list', '--json'], env, { env: extra })
    expect(list.code).toBe(0)
    const payload = parseJson<{
      sources: string[]
      displayPaths: string[]
      models: Record<string, unknown>
      fieldSources: Record<string, string>
    }>(list)
    expect(payload.sources).toEqual(['env'])
    expect(payload.displayPaths).toEqual(['AST_CONFIG'])
    expect(payload.fieldSources).toMatchObject({
      baseURL: 'env',
      apiKeyEnv: 'env',
      defaultModel: 'env',
    })
    expect(payload.models).toMatchObject({
      baseURL: 'https://explicit.example/v1',
      defaultModel: 'm-explicit',
      apiKeyStatus: 'present (redacted)',
    })
    expect(payload.models.timeoutMs).toBe(60000)
  })

  it('displays baseURL without embedded credentials or query parameters', async () => {
    const env = setup()
    writeValidHome(env, { baseURL: 'https://user:pass@relay.example/v1?token=secret#frag' })
    const list = await runConfigCmd(['list', '--json'], env)
    expect(list.code).toBe(0)
    const payload = parseJson<{ models: { baseURL: string } }>(list)
    expect(payload.models.baseURL).toBe('https://relay.example/v1')
    expect(list.stdout()).not.toContain('pass')
    expect(list.stdout()).not.toContain('token=secret')
  })
})

describe('ast config set/patch --scope project', () => {
  const contractRef = 'e1c967ee45499267025726e50fea2d60d32aced5'

  function projectConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 1,
      contract: { source: 'agi-super-team', ref: contractRef },
      execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      roles: { extra: ['.ast/roles/local-echo'] },
      skills: { extraRoots: ['.ast/skills'], bindings: { ceo: ['project:local-echo-skill'] } },
      models: {
        baseURL: 'https://home.example/v1',
        apiKeyEnv: 'HOME_KEY',
        defaultModel: 'm-old',
      },
      ui: { panels: ['org', 'skills'] },
      ...overrides,
    }
  }

  it('preserves ProjectConfig fields and passes validateProjectConfig after writes', async () => {
    const env = setup()
    const ws = join(env.root, 'proj')
    mkdirSync(ws, { recursive: true })
    const path = projectConfigPath(ws)
    writeJson(path, projectConfig())

    const patch = await runConfigCmd(
      [
        'patch',
        JSON.stringify({ models: { defaultModel: 'm-new', roleModels: { ceo: 'm-ceo' }, timeoutMs: 45000 } }),
        '--scope',
        'project',
        '--workspace',
        ws,
        '--json',
      ],
      env,
    )
    expect(patch.code).toBe(0)
    expect(parseJson(patch)).toMatchObject({
      ok: true,
      scope: 'project',
      changed: true,
      applied: ['models.defaultModel', 'models.roleModels', 'models.timeoutMs'],
    })
    const afterPatch = readJson(path)
    expect(afterPatch).toMatchObject({
      version: 1,
      contract: { source: 'agi-super-team', ref: contractRef },
      execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      roles: { extra: ['.ast/roles/local-echo'] },
      skills: { extraRoots: ['.ast/skills'], bindings: { ceo: ['project:local-echo-skill'] } },
      ui: { panels: ['org', 'skills'] },
    })
    expect(validateProjectConfig(afterPatch).models).toMatchObject({
      baseURL: 'https://home.example/v1',
      apiKeyEnv: 'HOME_KEY',
      defaultModel: 'm-new',
      roleModels: { ceo: 'm-ceo' },
      timeoutMs: 45000,
    })

    const setRole = await runConfigCmd(
      ['set', 'models.roleModels.cto', 'm-cto', '--scope', 'project', '--workspace', ws, '--json'],
      env,
    )
    expect(setRole.code).toBe(0)
    expect(validateProjectConfig(readJson(path)).models?.roleModels).toEqual({ ceo: 'm-ceo', cto: 'm-cto' })

    const unsetRole = await runConfigCmd(
      ['unset', 'models.roleModels.ceo', '--scope', 'project', '--workspace', ws, '--json'],
      env,
    )
    expect(unsetRole.code).toBe(0)
    expect(validateProjectConfig(readJson(path)).models?.roleModels).toEqual({ cto: 'm-cto' })

    expect(readdirSync(join(ws, '.ast'))).toEqual(['config.json'])
  })

  it('writes model-only project config for new workspaces and can add models to ProjectConfig via patch', async () => {
    const env = setup()
    const ws = join(env.root, 'new-proj')
    mkdirSync(ws, { recursive: true })

    for (const [key, value] of [
      ['models.baseURL', EXAMPLE_BASE],
      ['models.apiKeyEnv', EXAMPLE_ENV],
      ['models.defaultModel', EXAMPLE_MODEL],
    ] as const) {
      const result = await runConfigCmd(['set', key, value, '--scope', 'project', '--workspace', ws], env)
      expect(result.code).toBe(0)
    }
    const stored = readJson<{ models: Record<string, unknown> }>(projectConfigPath(ws))
    expect(stored).toEqual({
      models: { baseURL: EXAMPLE_BASE, apiKeyEnv: EXAMPLE_ENV, defaultModel: EXAMPLE_MODEL },
    })

    // ProjectConfig without models: single-field set would violate ProjectConfigSchema (models requires 3 fields).
    const projWs = join(env.root, 'proj-no-models')
    mkdirSync(projWs, { recursive: true })
    const withoutModels = projectConfig()
    delete withoutModels.models
    writeJson(projectConfigPath(projWs), withoutModels)
    const original = readFileSync(projectConfigPath(projWs), 'utf8')
    const rejected = await runConfigCmd(
      ['set', 'models.baseURL', EXAMPLE_BASE, '--scope', 'project', '--workspace', projWs, '--json'],
      env,
    )
    expect(rejected.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(rejected)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_INVALID },
    })
    expect(readFileSync(projectConfigPath(projWs), 'utf8')).toBe(original)

    const added = await runConfigCmd(
      [
        'patch',
        JSON.stringify({
          models: { baseURL: EXAMPLE_BASE, apiKeyEnv: EXAMPLE_ENV, defaultModel: EXAMPLE_MODEL },
        }),
        '--scope',
        'project',
        '--workspace',
        projWs,
        '--json',
      ],
      env,
    )
    expect(added.code).toBe(0)
    const patched = readJson(projectConfigPath(projWs))
    expect(validateProjectConfig(patched).models).toMatchObject({
      baseURL: EXAMPLE_BASE,
      apiKeyEnv: EXAMPLE_ENV,
      defaultModel: EXAMPLE_MODEL,
    })
    expect(patched.roles).toEqual(withoutModels.roles)
  })

  it('writes AST_CONFIG when set and no --scope is given, with a note; explicit --scope overrides', async () => {
    const env = setup()
    const explicit = join(env.root, 'env', 'config.json')
    const extraEnv = { AST_CONFIG: explicit }
    const set = await runConfigCmd(['set', 'models.baseURL', EXAMPLE_BASE, '--json'], env, { env: extraEnv })
    expect(set.code).toBe(0)
    const payload = parseJson<{ scope: string; path: string; note?: string }>(set)
    expect(payload.scope).toBe('env')
    expect(payload.path).toBe(explicit)
    expect(payload.note).toContain('AST_CONFIG')
    expect(readJson<{ models: { baseURL: string } }>(explicit).models.baseURL).toBe(EXAMPLE_BASE)

    const userWrite = await runConfigCmd(
      ['set', 'models.defaultModel', EXAMPLE_MODEL, '--scope', 'user', '--json'],
      env,
      { env: extraEnv },
    )
    expect(userWrite.code).toBe(0)
    expect(parseJson(userWrite).scope).toBe('user')
    expect(readJson<{ models: { defaultModel: string } }>(homeConfigPath(env.home)).models.defaultModel).toBe(
      EXAMPLE_MODEL,
    )
    expect(readJson<{ models: Record<string, unknown> }>(explicit).models.defaultModel).toBeUndefined()
  })

  it('rejects invalid workspace and directory targets with AST_CONFIG_WRITE_FAILED', async () => {
    const env = setup()
    const missingWorkspace = join(env.root, 'missing-workspace')
    const badWs = await runConfigCmd(
      ['set', 'models.baseURL', EXAMPLE_BASE, '--scope', 'project', '--workspace', missingWorkspace, '--json'],
      env,
    )
    expect(badWs.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(badWs)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED },
    })
    expect(existsSync(missingWorkspace)).toBe(false)

    const astDir = join(env.home, '.ast')
    mkdirSync(join(astDir, 'config.json'), { recursive: true })
    const dirTarget = await runConfigCmd(['set', 'models.baseURL', EXAMPLE_BASE, '--json'], env)
    expect(dirTarget.code).toBe(1)
    expect(parseJson<{ error: { code: string } }>(dirTarget)).toMatchObject({
      error: { code: CLI_ERROR_CODES.AST_CONFIG_WRITE_FAILED },
    })
  })
})

describe('ast config patch', () => {
  it('merges roleModels by key, accepts wrapping and @file, and preserves non-target fields', async () => {
    const env = setup()
    const path = homeConfigPath(env.home)
    writeJson(path, {
      models: {
        baseURL: EXAMPLE_BASE,
        apiKeyEnv: EXAMPLE_ENV,
        defaultModel: EXAMPLE_MODEL,
        roleModels: { ceo: 'm-ceo', cto: 'm-cto' },
        api: 'openai-completions',
      },
      keep: { untouched: true },
    })

    const merged = await runConfigCmd(
      ['patch', '{"defaultModel":"m-next","roleModels":{"cto":"m-cto-2","cmo":"m-cmo"}}', '--json'],
      env,
    )
    expect(merged.code).toBe(0)
    expect(parseJson(merged)).toMatchObject({
      ok: true,
      changed: true,
      applied: ['models.defaultModel', 'models.roleModels'],
    })
    let stored = readJson<{ models: Record<string, unknown>; keep: unknown }>(path)
    expect(stored.models).toMatchObject({
      baseURL: EXAMPLE_BASE,
      apiKeyEnv: EXAMPLE_ENV,
      defaultModel: 'm-next',
      roleModels: { ceo: 'm-ceo', cto: 'm-cto-2', cmo: 'm-cmo' },
      api: 'openai-completions',
    })
    expect(stored.keep).toEqual({ untouched: true })

    const patchFile = join(env.root, 'patch.json')
    writeJson(patchFile, { models: { timeoutMs: 70000, streamIdleTimeoutMs: 130000 } })
    const fromFile = await runConfigCmd(['patch', `@${patchFile}`, '--json'], env)
    expect(fromFile.code).toBe(0)
    stored = readJson(path)
    expect(stored.models).toMatchObject({ timeoutMs: 70000, streamIdleTimeoutMs: 130000 })

    const identical = await runConfigCmd(['patch', '{"defaultModel":"m-next"}', '--json'], env)
    expect(identical.code).toBe(0)
    expect(parseJson(identical)).toMatchObject({ ok: true, changed: false })

    const emptyEnv = setup()
    const empty = await runConfigCmd(['patch', '{}', '--json'], emptyEnv)
    expect(empty.code).toBe(0)
    expect(parseJson(empty)).toMatchObject({ ok: true, changed: false, applied: [] })
    expect(existsSync(homeConfigPath(emptyEnv.home))).toBe(false)
  })

  it('rejects unknown/secret/non-object patches without modifying the file', async () => {
    const env = setup()
    writeCompleteHome(env)
    const original = readFileSync(homeConfigPath(env.home), 'utf8')
    const cases: Array<[string, string]> = [
      ['{"unknownField":"x"}', CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY],
      ['{"models":{"apiKey":"sk-secret"}}', CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      ['{"token":"sk-secret"}', CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      ['{"models":{"baseURL":"ftp://x"}}', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['{"models":{"apiKeyEnv":"sk-secret"}}', CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET],
      ['{"models":{"roleModels":{"Bad_Role":"m"}}}', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['{"models":{"timeoutMs":10}}', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['{"models":{"baseURL":"https://x/v1"},"defaultModel":"m"}', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['[]', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['not json', CLI_ERROR_CODES.AST_CONFIG_INVALID],
      ['@missing-patch-file.json', CLI_ERROR_CODES.AST_CONFIG_INVALID],
    ]
    for (const [arg, expectedCode] of cases) {
      const result = await runConfigCmd(['patch', arg, '--json'], env)
      expect(result.code, arg).toBe(1)
      expect(parseJson<{ error: { code: string } }>(result).error.code, arg).toBe(expectedCode)
      expect(result.stdout()).not.toContain('sk-secret')
      expect(readFileSync(homeConfigPath(env.home), 'utf8')).toBe(original)
    }
  })
})

describe('ast config schema', () => {
  it('prints a model JSON Schema and allowed keys', async () => {
    const env = setup()
    const result = await runConfigCmd(['schema', '--json'], env)
    expect(result.code).toBe(0)
    const payload = parseJson<{
      ok: boolean
      schema: typeof MODEL_CONFIG_JSON_SCHEMA
      allowedKeys: string[]
      requiredFields: string[]
    }>(result)
    expect(payload.ok).toBe(true)
    expect(payload.schema.type).toBe('object')
    expect(payload.schema.additionalProperties).toBe(false)
    expect(payload.schema.required).toEqual([...MODEL_CONFIG_REQUIRED_FIELDS])
    expect(Object.keys(payload.schema.properties).sort()).toEqual([...MODEL_CONFIG_FIELDS].sort())
    expect(payload.allowedKeys).toEqual([...CONFIG_SETTABLE_KEYS])
    expect(payload.requiredFields).toEqual([...MODEL_CONFIG_REQUIRED_FIELDS])
    expect(payload.schema.properties.apiKeyEnv.pattern).toBe('^[A-Z][A-Z0-9_]*$')
    expect(payload.schema.properties.roleModels.additionalProperties).toBe(false)

    const plain = await runConfigCmd(['schema'], env)
    expect(plain.code).toBe(0)
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('"additionalProperties": false')
    expect(plain.stdout()).toContain('models.roleModels.<role>')
  })
})

describe('ast config validate', () => {
  function validate(
    env: TestEnv,
    options: { env?: Record<string, string | undefined>; probeDsh?: () => { found: boolean; version?: string; detail?: string } } = {},
  ) {
    return runConfigCmd(['validate', '--json'], env, {
      ...(options.env !== undefined ? { env: options.env } : {}),
      probeDsh: options.probeDsh ?? okDsh,
    })
  }

  it('validates config, credential presence and dsh version without printing secrets', async () => {
    const env = setup()
    writeCompleteHome(env)
    const runtimeEnv = { [EXAMPLE_ENV]: SECRET_VALUE }
    const result = await validate(env, { env: runtimeEnv })
    expect(result.code).toBe(0)
    const payload = parseJson<{
      ok: boolean
      valid: boolean
      exitCode: number
      sources: string[]
      displayPaths: string[]
      config: Record<string, unknown>
      credentials: Record<string, unknown>
      dsh: Record<string, unknown>
      issues: unknown[]
    }>(result)
    expect(payload).toMatchObject({
      ok: true,
      valid: true,
      exitCode: 0,
      sources: ['home'],
      displayPaths: ['~/.ast/config.json'],
      config: {
        baseURL: EXAMPLE_BASE,
        apiKeyEnv: EXAMPLE_ENV,
        apiKeyStatus: 'present (redacted)',
        defaultModel: EXAMPLE_MODEL,
        roleModels: { ceo: 'm-ceo' },
        timeoutMs: 30000,
        streamIdleTimeoutMs: 120000,
      },
      credentials: { apiKeyEnv: EXAMPLE_ENV, status: 'present (redacted)', ok: true },
      dsh: {
        ok: true,
        status: 'ok',
        found: true,
        version: '0.3.0-rc.4',
        expected: '0.3.0-rc.4',
        code: null,
      },
      issues: [],
    })
    expect(result.stdout()).not.toContain(SECRET_VALUE)

    const plain = await runConfigCmd(['validate'], env, {
      env: runtimeEnv,
      probeDsh: okDsh,
    })
    expect(plain.code).toBe(0)
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('AST config validate')
    expect(plain.stdout()).toContain('present (redacted)')
    expect(plain.stdout()).toContain('dsh — 与锁定版本 0.3.0-rc.4 一致')
    expect(plain.stdout()).not.toContain(SECRET_VALUE)
  })

  it('reports missing, invalid, and plaintext-secret configs with stable codes', async () => {
    const missingEnv = setup()
    const missing = await validate(missingEnv)
    expect(missing.code).toBe(1)
    const missingPayload = parseJson<{ ok: boolean; valid: boolean; issues: Array<{ code: string }> }>(missing)
    expect(missingPayload).toMatchObject({ ok: false, valid: false })
    expect(missingPayload.issues[0]?.code).toBe(CLI_ERROR_CODES.AST_CONFIG_MISSING)

    const invalidEnv = setup()
    writeValidHome(invalidEnv, { baseURL: 'ftp://bad.example/v1' })
    const invalid = await validate(invalidEnv)
    expect(invalid.code).toBe(1)
    expect(parseJson<{ valid: boolean; issues: Array<{ code: string }> }>(invalid)).toMatchObject({
      valid: false,
      issues: [{ code: CLI_ERROR_CODES.AST_CONFIG_INVALID }],
    })

    const invalidRoleEnv = setup()
    writeValidHome(invalidRoleEnv, { roleModels: { Bad_Role: 'm' } })
    const invalidRole = await validate(invalidRoleEnv)
    expect(invalidRole.code).toBe(1)
    expect(parseJson<{ valid: boolean; issues: Array<{ code: string }> }>(invalidRole)).toMatchObject({
      valid: false,
      issues: [{ code: CLI_ERROR_CODES.AST_CONFIG_INVALID }],
    })

    const secretEnv = setup()
    writeJson(homeConfigPath(secretEnv.home), {
      models: {
        baseURL: EXAMPLE_BASE,
        apiKeyEnv: EXAMPLE_ENV,
        defaultModel: EXAMPLE_MODEL,
        apiKey: SECRET_VALUE,
      },
    })
    const secret = await validate(secretEnv)
    expect(secret.code).toBe(1)
    const secretPayload = parseJson<{ valid: boolean; issues: Array<{ code: string }> }>(secret)
    expect(secretPayload.valid).toBe(false)
    expect(secretPayload.issues[0]?.code).toBe(CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET)
    expect(secret.stdout()).not.toContain(SECRET_VALUE)
  })

  it('reports missing credential env with redacted status', async () => {
    const env = setup()
    writeValidHome(env)
    const result = await validate(env, { env: {} })
    expect(result.code).toBe(1)
    const payload = parseJson<{
      ok: boolean
      valid: boolean
      config: { apiKeyStatus: string }
      credentials: { apiKeyEnv: string; status: string; ok: boolean }
      issues: Array<{ code: string; severity: string }>
    }>(result)
    expect(payload).toMatchObject({
      ok: false,
      valid: true,
      config: { apiKeyStatus: 'missing (redacted)' },
      credentials: { apiKeyEnv: EXAMPLE_ENV, status: 'missing (redacted)', ok: false },
    })
    expect(payload.issues).toContainEqual(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_MISSING_CREDENTIAL, severity: 'error' }),
    )
  })

  it('reports dsh missing/version mismatch as warnings without failing config validation', async () => {
    const env = setup()
    writeValidHome(env)
    const runtimeEnv = { [EXAMPLE_ENV]: SECRET_VALUE }

    const missing = await validate(env, {
      env: runtimeEnv,
      probeDsh: () => ({ found: false, detail: 'PATH 中未找到 dsh 可执行文件' }),
    })
    expect(missing.code).toBe(0)
    const missingPayload = parseJson<{
      ok: boolean
      dsh: { status: string; code: string; found: boolean }
      issues: Array<{ code: string; severity: string }>
    }>(missing)
    expect(missingPayload).toMatchObject({ ok: true, dsh: { status: 'warn', found: false } })
    expect(missingPayload.dsh.code).toBe(CLI_ERROR_CODES.AST_DSH_MISSING)
    expect(missingPayload.issues).toContainEqual(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_DSH_MISSING, severity: 'warn' }),
    )

    const mismatch = await validate(env, {
      env: runtimeEnv,
      probeDsh: () => ({ found: true, version: '0.3.0-rc.3' }),
    })
    expect(mismatch.code).toBe(0)
    const mismatchPayload = parseJson<{
      dsh: { status: string; code: string; version: string }
    }>(mismatch)
    expect(mismatchPayload.dsh).toMatchObject({
      status: 'warn',
      version: '0.3.0-rc.3',
      code: CLI_ERROR_CODES.AST_DSH_VERSION_MISMATCH,
    })
  })

  it('loads project config from --workspace', async () => {
    const env = setup()
    const ws = join(env.root, 'proj-validate')
    mkdirSync(ws, { recursive: true })
    writeJson(projectConfigPath(ws), {
      models: {
        baseURL: 'https://project.example/v1',
        apiKeyEnv: 'PROJECT_KEY',
        defaultModel: 'm-project',
      },
    })
    const capture = captureIo()
    const code = await runConfig(
      ['validate', '--workspace', ws, '--json'],
      { cwd: env.cwd, home: env.home, env: { PROJECT_KEY: SECRET_VALUE }, probeDsh: okDsh },
      capture.io,
    )
    expect(code).toBe(0)
    const payload = JSON.parse(capture.stdout()) as {
      sources: string[]
      displayPaths: string[]
      config: { baseURL: string; defaultModel: string }
    }
    expect(payload.sources).toEqual(['project'])
    expect(payload.displayPaths).toEqual(['.ast/config.json'])
    expect(payload.config).toMatchObject({
      baseURL: 'https://project.example/v1',
      defaultModel: 'm-project',
    })
    expect(capture.stdout()).not.toContain(SECRET_VALUE)
  })
})

describe('guided setup (ast config / ast configure)', () => {
  it('refuses non-TTY interactive runs and points to non-interactive subcommands', async () => {
    const env = setup()
    const result = await runConfigCmd([], env, { isTTY: false })
    expect(result.code).toBe(1)
    expect(result.stderr()).toContain(CLI_ERROR_CODES.AST_CONFIG_INTERACTIVE_REQUIRED)
    expect(result.stderr()).toContain('非交互')
    expect(result.stderr()).toContain('ast config set')
    expect(existsSync(homeConfigPath(env.home))).toBe(false)

    const configure = captureIo()
    const configureCode = await runConfigure(
      ['--scope', 'project', '--workspace', env.cwd],
      { cwd: env.cwd, home: env.home, env: {}, isTTY: false },
      configure.io,
    )
    expect(configureCode).toBe(1)
    expect(configure.stderr()).toContain(CLI_ERROR_CODES.AST_CONFIG_INTERACTIVE_REQUIRED)
    expect(existsSync(projectConfigPath(env.cwd))).toBe(false)
  })

  it('parseRoleModelSpecs validates comma/newline role=model pairs', () => {
    expect(parseRoleModelSpecs('ceo=m-ceo, cto=m-cto')).toEqual({
      ok: true,
      entries: [
        { role: 'ceo', model: 'm-ceo' },
        { role: 'cto', model: 'm-cto' },
      ],
    })
    expect(parseRoleModelSpecs('project:local-echo=m-local\nast-ceo=m-ceo')).toEqual({
      ok: true,
      entries: [
        { role: 'project:local-echo', model: 'm-local' },
        { role: 'ast-ceo', model: 'm-ceo' },
      ],
    })
    expect(parseRoleModelSpecs('')).toEqual({ ok: true, entries: [] })
    expect(parseRoleModelSpecs('ceo').ok).toBe(false)
    expect(parseRoleModelSpecs('ceo=').ok).toBe(false)
    expect(parseRoleModelSpecs('Bad_Role=m').ok).toBe(false)
    expect(parseRoleModelSpecs('ceo=m,broken').ok).toBe(false)
  })

  it('writes defaults/explicit answers through an injected prompt and never asks for or prints secrets', async () => {
    const env = setup()
    const runtimeEnv = { MY_RELAY_KEY: SECRET_VALUE }
    const { ask, questions } = askFromQueue([
      'https://relay.example/v1/',
      'MY_RELAY_KEY',
      EXAMPLE_MODEL,
      'y',
      'ceo=m-ceo, project:local-echo=m-local',
      '',
      '45000',
      '',
      'y',
    ])
    const result = await runConfigCmd([], env, { ask, env: runtimeEnv })
    expect(result.code).toBe(0)
    expect(result.stdout()).not.toMatch(ANSI_RE)
    expect(result.stdout()).toContain('即将写入模型配置')
    expect(result.stdout()).toContain('present (redacted)')
    expect(result.stdout()).toContain('已写入')
    expect(result.stdout()).not.toContain(SECRET_VALUE)
    expect(result.stderr()).toBe('')
    expect(questions.join('\n')).not.toContain(SECRET_VALUE)
    expect(questions.some((question) => question.includes('apiKeyEnv'))).toBe(true)

    const stored = readJson<{ models: Record<string, unknown> }>(homeConfigPath(env.home))
    expect(stored).toEqual({
      models: {
        baseURL: EXAMPLE_BASE,
        apiKeyEnv: 'MY_RELAY_KEY',
        defaultModel: EXAMPLE_MODEL,
        roleModels: { ceo: 'm-ceo', 'project:local-echo': 'm-local' },
        timeoutMs: 45000,
      },
    })
    expect(readFileSync(homeConfigPath(env.home), 'utf8')).not.toContain(SECRET_VALUE)
    expect(readdirSync(join(env.home, '.ast'))).toEqual(['config.json'])
  })

  it('keeps existing values and defaults on empty answers, including unrelated fields', async () => {
    const env = setup()
    const path = homeConfigPath(env.home)
    writeJson(path, {
      models: {
        baseURL: 'https://old.example/v1',
        apiKeyEnv: 'OLD_KEY',
        defaultModel: 'm-old',
        roleModels: { ceo: 'm-ceo-old' },
        timeoutMs: 30000,
        streamIdleTimeoutMs: 90000,
      },
      keep: 'me',
    })
    const { ask } = askFromQueue(['', '', '', '', '', '', 'y'])
    const result = await runConfigCmd([], env, { ask, env: { OLD_KEY: SECRET_VALUE } })
    expect(result.code).toBe(0)
    expect(readJson(path)).toEqual({
      models: {
        baseURL: 'https://old.example/v1',
        apiKeyEnv: 'OLD_KEY',
        defaultModel: 'm-old',
        roleModels: { ceo: 'm-ceo-old' },
        timeoutMs: 30000,
        streamIdleTimeoutMs: 90000,
      },
      keep: 'me',
    })
    expect(result.stdout()).not.toContain(SECRET_VALUE)
  })

  it('re-prompts after invalid values and supports cancellation', async () => {
    const env = setup()
    const { ask, questions } = askFromQueue([
      'ftp://bad.example/v1',
      '',
      '',
      '',
      'y',
      'Bad_Role=m',
      'ceo=m-ceo',
      '',
      '',
      '',
      'y',
    ])
    const result = await runConfigCmd([], env, { ask })
    expect(result.code).toBe(0)
    expect(result.stderr()).toContain('baseURL 必须是 http(s) URL')
    expect(result.stderr()).toContain('角色名必须是 canonical')
    expect(readJson<{ models: { roleModels: Record<string, string> } }>(homeConfigPath(env.home)).models.roleModels).toEqual({
      ceo: 'm-ceo',
    })
    expect(questions.filter((q) => q.startsWith('baseURL'))).toHaveLength(2)

    const cancelEnv = setup()
    const cancelAsk = askFromQueue(['', '', '', '', '', '', 'n'])
    const cancelled = await runConfigCmd([], cancelEnv, { ask: cancelAsk.ask })
    expect(cancelled.code).toBe(0)
    expect(cancelled.stdout()).toContain('已取消')
    expect(existsSync(homeConfigPath(cancelEnv.home))).toBe(false)
  })

  it('emits pure JSON with --json (summary on stderr) and supports --scope project preserving ProjectConfig', async () => {
    const env = setup()
    const ws = join(env.root, 'wizard-project')
    mkdirSync(ws, { recursive: true })
    const path = projectConfigPath(ws)
    writeJson(path, {
      version: 1,
      contract: { source: 'agi-super-team', ref: 'e1c967ee45499267025726e50fea2d60d32aced5' },
      execution: { executor: 'dsh', profile: 'ast-conductor', workspace: '.' },
      models: {
        baseURL: 'https://old.example/v1',
        apiKeyEnv: 'OLD_KEY',
        defaultModel: 'm-old',
      },
      ui: { panels: ['org'] },
    })
    const { ask } = askFromQueue(['https://new.example/v1', 'OLD_KEY', 'm-new', '', '', '', 'y'])
    const capture = captureIo()
    const code = await runConfigWizard(
      ['--scope', 'project', '--workspace', ws, '--json'],
      { cwd: env.cwd, home: env.home, env: { OLD_KEY: SECRET_VALUE }, ask },
      capture.io,
    )
    expect(code).toBe(0)
    expect(capture.stdout()).not.toMatch(ANSI_RE)
    const payload = JSON.parse(capture.stdout()) as {
      ok: boolean
      changed: boolean
      scope: string
      path: string
      models: { baseURL: string; apiKeyStatus: string }
    }
    expect(payload).toMatchObject({
      ok: true,
      changed: true,
      scope: 'project',
      path,
      models: { baseURL: 'https://new.example/v1', apiKeyStatus: 'present (redacted)' },
    })
    expect(capture.stdout()).not.toContain(SECRET_VALUE)
    expect(capture.stderr()).toContain('即将写入模型配置')
    const stored = readJson(path)
    expect(validateProjectConfig(stored).models).toMatchObject({
      baseURL: 'https://new.example/v1',
      apiKeyEnv: 'OLD_KEY',
      defaultModel: 'm-new',
    })
    expect(stored.ui).toEqual({ panels: ['org'] })
    expect(stored.execution).toEqual({ executor: 'dsh', profile: 'ast-conductor', workspace: '.' })
  })
})

describe('CLI registration and helpers', () => {
  it('ast --help lists config/configure and main dispatches help without network', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })
    expect(await main(['--help'])).toBe(0)
    expect(out).not.toMatch(ANSI_RE)
    expect(out).toContain('ast config')
    expect(out).toContain('ast configure')
    expect(out).toContain('Model config: guided setup')
    out = ''
    expect(await main(['config', '--help'])).toBe(0)
    expect(out).toContain('Usage: ast config')
    out = ''
    expect(await main(['configure', '--help'])).toBe(0)
    expect(out).toContain('Usage: ast config')
  })

  it('parseConfigKey and findSecretField expose stable key/secret semantics', () => {
    expect(parseConfigKey('models.baseURL')).toEqual({ kind: 'field', field: 'baseURL' })
    expect(parseConfigKey('models.roleModels')).toEqual({ kind: 'roleModels' })
    expect(parseConfigKey('models.roleModels.project:local-echo')).toEqual({
      kind: 'roleModel',
      role: 'project:local-echo',
    })
    expect(() => parseConfigKey('models.unknown')).toThrowError(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_CONFIG_UNKNOWN_KEY }),
    )
    expect(() => parseConfigKey('models.apiKey')).toThrowError(
      expect.objectContaining({ code: CLI_ERROR_CODES.AST_CONFIG_PLAINTEXT_SECRET }),
    )
    expect(findSecretField({ models: { apiKey: 'x' } })).toBe('models.apiKey')
    expect(findSecretField({ models: { roleModels: { token: 'm' } } })).toBeNull()
    expect(findSecretField({ models: { nested: { Authorization: 'Bearer x' } } })).toBe(
      'models.nested.Authorization',
    )
  })
})
