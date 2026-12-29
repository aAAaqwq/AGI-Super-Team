import { describe, expect, it, vi } from 'vitest'
import { compareVersions, runUpdate } from '../../packages/cli/src/commands/update.js'

function captureIo() {
  let stdout = ''
  let stderr = ''
  return {
    io: {
      writeStdout: (text: string) => {
        stdout += text
      },
      writeStderr: (text: string) => {
        stderr += text
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

describe('ast update', () => {
  it('reports up to date without installing', async () => {
    const capture = captureIo()
    const install = vi.fn(() => ({ ok: true }))
    expect(
      await runUpdate([], capture.io, {
        currentVersion: () => '0.2.0',
        fetchLatest: () => '0.2.0',
        install,
      }),
    ).toBe(0)
    expect(install).not.toHaveBeenCalled()
    expect(capture.stdout()).toContain('已是最新版本：0.2.0')
  })

  it('checks without installing and installs when newer', async () => {
    const check = captureIo()
    const install = vi.fn(() => ({ ok: true }))
    expect(
      await runUpdate(['--check'], check.io, {
        currentVersion: () => '0.2.0',
        fetchLatest: () => '0.3.0',
        install,
      }),
    ).toBe(0)
    expect(install).not.toHaveBeenCalled()
    expect(check.stdout()).toContain('发现新版本')

    const apply = captureIo()
    expect(
      await runUpdate([], apply.io, {
        currentVersion: () => '0.2.0',
        fetchLatest: () => '0.3.0',
        install,
      }),
    ).toBe(0)
    expect(install).toHaveBeenCalledWith('0.3.0')
    expect(apply.stdout()).toContain('已更新到 0.3.0')
  })

  it('supports --json and reports fetch failures with AST_UPDATE_FAILED', async () => {
    const json = captureIo()
    expect(
      await runUpdate(['--check', '--json'], json.io, {
        currentVersion: () => '0.2.0',
        fetchLatest: () => '0.3.0',
      }),
    ).toBe(0)
    expect(JSON.parse(json.stdout())).toMatchObject({
      ok: true,
      current: '0.2.0',
      latest: '0.3.0',
      updateAvailable: true,
    })

    const failed = captureIo()
    expect(
      await runUpdate([], failed.io, {
        currentVersion: () => '0.2.0',
        fetchLatest: () => {
          throw new Error('offline')
        },
      }),
    ).toBe(1)
    expect(failed.stderr()).toContain('AST_UPDATE_FAILED')
  })

  it('compares semver triples', () => {
    expect(compareVersions('0.3.0', '0.2.9')).toBe(1)
    expect(compareVersions('0.2.0', '0.2.0')).toBe(0)
    expect(compareVersions('0.2.0', '0.2.1')).toBe(-1)
  })
})
