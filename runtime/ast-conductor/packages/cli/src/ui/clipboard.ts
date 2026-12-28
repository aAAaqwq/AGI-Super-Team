import { spawnSync } from 'node:child_process'

/**
 * Copies text to the system clipboard using the platform's native helper.
 * Never logs or echoes the copied text; failures return human copy + code.
 */

export const CLIPBOARD_TIMEOUT_MS = 2000
export const CLIPBOARD_UNAVAILABLE_MESSAGE =
  '复制失败：未找到剪贴板命令（安装 xclip 或 wl-clipboard 后重试） [AST_CLIPBOARD_UNAVAILABLE]'

export type ClipboardFailureCode = 'AST_CLIPBOARD_UNAVAILABLE' | 'AST_CLIPBOARD_FAILED'

export type ClipboardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ClipboardFailureCode; readonly message: string }

export type ClipboardFn = (text: string) => ClipboardResult

export interface ClipboardCommand {
  readonly command: string
  readonly args: readonly string[]
}

export interface ClipboardCommandOutcome {
  readonly status: number | null
  readonly error?: { readonly code?: string | undefined; readonly message?: string | undefined } | null | undefined
}

export type ClipboardRunner = (
  command: string,
  args: readonly string[],
  input: string,
) => ClipboardCommandOutcome

export interface ClipboardDeps {
  readonly platform?: NodeJS.Platform | undefined
  readonly runner?: ClipboardRunner | undefined
}

export function clipboardCommandsFor(platform: NodeJS.Platform): readonly ClipboardCommand[] {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }]
  if (platform === 'win32') return [{ command: 'clip', args: [] }]
  return [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
  ]
}

const defaultRunner: ClipboardRunner = (command, args, input) => {
  const result = spawnSync(command, [...args], {
    input,
    timeout: CLIPBOARD_TIMEOUT_MS,
    encoding: 'utf8',
    windowsHide: true,
  })
  return {
    status: result.status,
    error: result.error
      ? {
          code: (result.error as NodeJS.ErrnoException).code,
          message: result.error.message,
        }
      : null,
  }
}

function failureDetail(outcome: ClipboardCommandOutcome): string {
  const code = outcome.error?.code
  if (typeof code === 'string' && code.length > 0) return code === 'ETIMEDOUT' ? '超时' : code
  if (outcome.status !== null) return `退出码 ${outcome.status}`
  return '未知错误'
}

export function copyToClipboard(text: string, deps: ClipboardDeps = {}): ClipboardResult {
  const platform = deps.platform ?? process.platform
  const runner = deps.runner ?? defaultRunner
  let lastFailure: { readonly command: string; readonly outcome: ClipboardCommandOutcome } | undefined
  for (const candidate of clipboardCommandsFor(platform)) {
    let outcome: ClipboardCommandOutcome
    try {
      outcome = runner(candidate.command, candidate.args, text)
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { readonly code: unknown }).code)
          : ''
      outcome = {
        status: null,
        error: { code, message: error instanceof Error ? error.message : String(error) },
      }
    }
    if (outcome.error?.code === 'ENOENT') continue
    if (outcome.status === 0 && outcome.error == null) return { ok: true }
    lastFailure = { command: candidate.command, outcome }
  }
  if (lastFailure === undefined) {
    return { ok: false, code: 'AST_CLIPBOARD_UNAVAILABLE', message: CLIPBOARD_UNAVAILABLE_MESSAGE }
  }
  return {
    ok: false,
    code: 'AST_CLIPBOARD_FAILED',
    message: `复制失败：剪贴板命令 ${lastFailure.command} 执行失败（${failureDetail(lastFailure.outcome)}） [AST_CLIPBOARD_FAILED]`,
  }
}
