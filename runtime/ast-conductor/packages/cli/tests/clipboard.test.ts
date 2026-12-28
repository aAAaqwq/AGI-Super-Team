import { describe, expect, it } from 'vitest'
import {
  CLIPBOARD_UNAVAILABLE_MESSAGE,
  clipboardCommandsFor,
  copyToClipboard,
  type ClipboardCommandOutcome,
} from '../src/ui/clipboard.js'

function fakeRunner(outcomes: Record<string, ClipboardCommandOutcome | 'ENOENT'>) {
  const calls: Array<{ readonly command: string; readonly args: readonly string[]; readonly input: string }> = []
  return {
    calls,
    runner: (command: string, args: readonly string[], input: string): ClipboardCommandOutcome => {
      calls.push({ command, args, input })
      const outcome = outcomes[command]
      if (outcome === 'ENOENT') return { status: null, error: { code: 'ENOENT', message: 'spawn ENOENT' } }
      return outcome ?? { status: null, error: { code: 'ENOENT', message: 'spawn ENOENT' } }
    },
  }
}

describe('clipboard helper', () => {
  it('uses pbcopy on darwin and passes the text through stdin without echoing it', () => {
    const fake = fakeRunner({ pbcopy: { status: 0 } })
    expect(copyToClipboard('raw 回答\n', { platform: 'darwin', runner: fake.runner })).toEqual({ ok: true })
    expect(fake.calls).toEqual([{ command: 'pbcopy', args: [], input: 'raw 回答\n' }])

    const clip = fakeRunner({ clip: { status: 0 } })
    expect(copyToClipboard('hello', { platform: 'win32', runner: clip.runner })).toEqual({ ok: true })
    expect(clip.calls[0]).toMatchObject({ command: 'clip', args: [], input: 'hello' })
  })

  it('tries wl-copy, xclip and xsel on linux in order', () => {
    expect(clipboardCommandsFor('linux')).toEqual([
      { command: 'wl-copy', args: [] },
      { command: 'xclip', args: ['-selection', 'clipboard'] },
      { command: 'xsel', args: ['--clipboard', '--input'] },
    ])
    const fake = fakeRunner({
      'wl-copy': 'ENOENT',
      xclip: { status: 0 },
      xsel: { status: 0 },
    })
    expect(copyToClipboard('答案', { platform: 'linux', runner: fake.runner })).toEqual({ ok: true })
    expect(fake.calls.map((call) => call.command)).toEqual(['wl-copy', 'xclip'])
    expect(fake.calls[1]).toEqual({ command: 'xclip', args: ['-selection', 'clipboard'], input: '答案' })

    const xselOnly = fakeRunner({ xsel: { status: 0 } })
    expect(copyToClipboard('答案', { platform: 'linux', runner: xselOnly.runner })).toEqual({ ok: true })
    expect(xselOnly.calls.map((call) => call.command)).toEqual(['wl-copy', 'xclip', 'xsel'])
    expect(xselOnly.calls[2]?.args).toEqual(['--clipboard', '--input'])
  })

  it('reports the actionable unavailable message when no clipboard command exists', () => {
    const fake = fakeRunner({})
    const result = copyToClipboard('secret answer', { platform: 'linux', runner: fake.runner })
    expect(result).toEqual({
      ok: false,
      code: 'AST_CLIPBOARD_UNAVAILABLE',
      message: CLIPBOARD_UNAVAILABLE_MESSAGE,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('AST_CLIPBOARD_UNAVAILABLE')
      expect(result.message).toBe(
        '复制失败：未找到剪贴板命令（安装 xclip 或 wl-clipboard 后重试） [AST_CLIPBOARD_UNAVAILABLE]',
      )
      expect(result.message).not.toContain('secret answer')
    }
    expect(fake.calls.map((call) => call.command)).toEqual(['wl-copy', 'xclip', 'xsel'])
  })

  it('reports a failed command with its exit detail and never leaks the copied text', () => {
    const fake = fakeRunner({
      pbcopy: { status: 1 },
    })
    const result = copyToClipboard('do not print me', { platform: 'darwin', runner: fake.runner })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('AST_CLIPBOARD_FAILED')
      expect(result.message).toContain('pbcopy')
      expect(result.message).toContain('退出码 1')
      expect(result.message).toContain('[AST_CLIPBOARD_FAILED]')
      expect(result.message).not.toContain('do not print me')
    }

    const timeout = fakeRunner({ pbcopy: { status: null, error: { code: 'ETIMEDOUT', message: 'timed out' } } })
    const timedOut = copyToClipboard('x', { platform: 'darwin', runner: timeout.runner })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.message).toContain('超时')
  })

  it('treats a throwing ENOENT runner as command-not-found', () => {
    const result = copyToClipboard('x', {
      platform: 'darwin',
      runner: () => {
        const error = new Error('spawn pbcopy ENOENT') as Error & { code?: string }
        error.code = 'ENOENT'
        throw error
      },
    })
    expect(result).toEqual({ ok: false, code: 'AST_CLIPBOARD_UNAVAILABLE', message: CLIPBOARD_UNAVAILABLE_MESSAGE })
  })
})
