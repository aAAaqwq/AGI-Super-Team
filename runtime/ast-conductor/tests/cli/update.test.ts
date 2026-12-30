import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

  it('keeps newly added role agents and skills across an update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ast-update-test-'))
    try {
      const write = (relative: string, content: string) => {
        const target = join(root, relative)
        mkdirSync(join(target, '..'), { recursive: true })
        writeFileSync(target, content, 'utf8')
      }
      write('agents/ceo/AGENTS.md', 'old canonical')
      write('skills/demo/SKILL.md', 'old skill')
      write('agents/custom-role/AGENTS.md', 'custom role')
      write('skills/custom-skill/SKILL.md', 'custom skill')
      write('agents/ceo/CUSTOM.md', 'custom note in role dir')
      write('skills/demo/CUSTOM.md', 'custom note in skill dir')

      const install = vi.fn(() => {
        rmSync(root, { recursive: true, force: true })
        mkdirSync(join(root, 'agents/ceo'), { recursive: true })
        mkdirSync(join(root, 'skills/demo'), { recursive: true })
        writeFileSync(join(root, 'agents/ceo/AGENTS.md'), 'new canonical', 'utf8')
        writeFileSync(join(root, 'skills/demo/SKILL.md'), 'new skill', 'utf8')
        return { ok: true }
      })
      const capture = captureIo()
      expect(
        await runUpdate([], capture.io, {
          currentVersion: () => '0.2.0',
          fetchLatest: () => '0.3.0',
          install,
          packageRoot: root,
        }),
      ).toBe(0)
      expect(readFileSync(join(root, 'agents/ceo/AGENTS.md'), 'utf8')).toBe('new canonical')
      expect(readFileSync(join(root, 'skills/demo/SKILL.md'), 'utf8')).toBe('new skill')
      expect(readFileSync(join(root, 'agents/custom-role/AGENTS.md'), 'utf8')).toBe('custom role')
      expect(readFileSync(join(root, 'skills/custom-skill/SKILL.md'), 'utf8')).toBe('custom skill')
      expect(readFileSync(join(root, 'agents/ceo/CUSTOM.md'), 'utf8')).toBe('custom note in role dir')
      expect(readFileSync(join(root, 'skills/demo/CUSTOM.md'), 'utf8')).toBe('custom note in skill dir')
      expect(capture.stdout()).toContain('4 个 agents/skills 文件已保留')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('restores newly added files when the install step fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ast-update-test-'))
    try {
      mkdirSync(join(root, 'agents/custom-role'), { recursive: true })
      writeFileSync(join(root, 'agents/custom-role/AGENTS.md'), 'custom role', 'utf8')
      const install = vi.fn(() => {
        rmSync(root, { recursive: true, force: true })
        return { ok: false, message: 'simulated npm failure' }
      })
      const capture = captureIo()
      expect(
        await runUpdate([], capture.io, {
          currentVersion: () => '0.2.0',
          fetchLatest: () => '0.3.0',
          install,
          packageRoot: root,
        }),
      ).toBe(1)
      expect(readFileSync(join(root, 'agents/custom-role/AGENTS.md'), 'utf8')).toBe('custom role')
      expect(capture.stderr()).toContain('AST_UPDATE_FAILED')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
