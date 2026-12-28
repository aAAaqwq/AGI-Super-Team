import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_DELEGATE_TOOL_TIMEOUT_MS,
  DELEGATE_TIMEOUT_ENV,
  DELEGATE_TOOL_TIMEOUT_BUFFER_MS,
  resolveDelegateTimeouts,
} from '../src/delegate-timeouts.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function writeConfig(path: string, delegate: unknown): void {
  mkdirSync(join(path, '.ast'), { recursive: true })
  writeFileSync(join(path, '.ast', 'config.json'), JSON.stringify({ delegate }), 'utf8')
}

describe('delegate timeout resolution', () => {
  it('defaults to no child-run deadline and a 24h MCP safety ceiling', () => {
    const home = tempDir('ast-deleg-home-')
    const cwd = tempDir('ast-deleg-ws-')
    const resolved = resolveDelegateTimeouts({ cwd, home, env: {} })
    expect(resolved.childRunTimeoutMs).toBeUndefined()
    expect(resolved.toolCallTimeoutMs).toBe(DEFAULT_DELEGATE_TOOL_TIMEOUT_MS)
    expect(DEFAULT_DELEGATE_TOOL_TIMEOUT_MS).toBe(86_400_000)
  })

  it('precedence: CLI flags > env > project config > home config', () => {
    const home = tempDir('ast-deleg-home-')
    const cwd = tempDir('ast-deleg-ws-')
    writeConfig(home, { timeoutMs: 1000, toolTimeoutMs: 9000 })
    writeConfig(cwd, { timeoutMs: 3000 })
    expect(
      resolveDelegateTimeouts({
        cwd,
        home,
        env: {
          [DELEGATE_TIMEOUT_ENV.childRunTimeoutMs]: '4000',
          [DELEGATE_TIMEOUT_ENV.toolCallTimeoutMs]: '5000',
        },
      }),
    ).toEqual({ childRunTimeoutMs: 4000, toolCallTimeoutMs: 5000 })

    expect(
      resolveDelegateTimeouts({
        cwd,
        home,
        env: {},
        flagChildRunTimeoutMs: 6000,
        flagToolCallTimeoutMs: 7000,
      }),
    ).toEqual({ childRunTimeoutMs: 6000, toolCallTimeoutMs: 7000 })

    // Project config overrides home; toolTimeoutMs only exists in home here.
    expect(resolveDelegateTimeouts({ cwd, home, env: {} })).toEqual({
      childRunTimeoutMs: 3000,
      toolCallTimeoutMs: 9000,
    })
  })

  it('treats 0 as no child-run deadline and auto-raises the tool ceiling for explicit child timeouts', () => {
    const home = tempDir('ast-deleg-home-')
    const cwd = tempDir('ast-deleg-ws-')
    expect(
      resolveDelegateTimeouts({
        cwd,
        home,
        env: { [DELEGATE_TIMEOUT_ENV.childRunTimeoutMs]: '0' },
      }),
    ).toEqual({ childRunTimeoutMs: undefined, toolCallTimeoutMs: DEFAULT_DELEGATE_TOOL_TIMEOUT_MS })

    // A huge explicit child timeout still gets a larger MCP ceiling.
    const huge = DEFAULT_DELEGATE_TOOL_TIMEOUT_MS + 500_000
    expect(
      resolveDelegateTimeouts({
        cwd,
        home,
        env: { [DELEGATE_TIMEOUT_ENV.childRunTimeoutMs]: String(huge) },
      }),
    ).toEqual({ childRunTimeoutMs: huge, toolCallTimeoutMs: huge + DELEGATE_TOOL_TIMEOUT_BUFFER_MS })
  })

  it('rejects invalid env/config values and tool<=child ordering', () => {
    const home = tempDir('ast-deleg-home-')
    const cwd = tempDir('ast-deleg-ws-')
    expect(() =>
      resolveDelegateTimeouts({
        cwd,
        home,
        env: { [DELEGATE_TIMEOUT_ENV.childRunTimeoutMs]: 'abc' },
      }),
    ).toThrow(/AST_DELEGATE_TIMEOUT_MS/)
    expect(() =>
      resolveDelegateTimeouts({
        cwd,
        home,
        env: { [DELEGATE_TIMEOUT_ENV.toolCallTimeoutMs]: '0' },
      }),
    ).toThrow(/AST_DELEGATE_TOOL_TIMEOUT_MS/)
    expect(() =>
      resolveDelegateTimeouts({
        cwd,
        home,
        env: {},
        flagChildRunTimeoutMs: 600_000,
        flagToolCallTimeoutMs: 600_000,
      }),
    ).toThrow(/必须大于/)
    writeConfig(cwd, { timeoutMs: -1 })
    expect(() => resolveDelegateTimeouts({ cwd, home, env: {} })).toThrow(/delegate\.timeoutMs/)
  })
})
