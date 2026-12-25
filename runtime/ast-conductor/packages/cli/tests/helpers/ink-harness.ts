import { EventEmitter } from 'node:events'
import { render as inkRender } from 'ink'
import type { ReactElement } from 'react'

/**
 * Minimal Ink test harness (ink-testing-library style) compatible with Ink 8:
 * debug frames accumulate static + dynamic output, while stdin feeds raw
 * terminal bytes through Ink's real input parser.
 */

class TestStdout extends EventEmitter {
  columns: number
  rows: number
  isTTY = false
  readonly frames: string[] = []
  private last: string | undefined
  destroyed = false
  writableEnded = false

  constructor(columns: number, rows: number) {
    super()
    this.columns = columns
    this.rows = rows
  }

  write = (frame: string): boolean => {
    this.frames.push(frame)
    this.last = frame
    return true
  }

  lastFrame = (): string | undefined => this.last

  resize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    this.emit('resize')
  }
}

class TestStderr extends EventEmitter {
  readonly frames: string[] = []
  write = (frame: string): boolean => {
    this.frames.push(frame)
    return true
  }
}

class TestStdin extends EventEmitter {
  isTTY = true
  data: string | null = null

  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}

  read = (): string | null => {
    const { data } = this
    this.data = null
    return data
  }

  write = (data: string): void => {
    this.data = data
    this.emit('readable')
    this.emit('data', data)
  }

  type = (text: string): void => {
    this.write(text)
  }
}

export interface InkTestInstance {
  readonly stdout: TestStdout
  readonly stderr: TestStderr
  readonly stdin: TestStdin
  readonly frames: readonly string[]
  readonly lastFrame: () => string | undefined
  rerender: (tree: ReactElement) => void
  unmount: () => void
  clear: () => void
}

export function renderInk(
  tree: ReactElement,
  options: { readonly columns?: number; readonly rows?: number } = {},
): InkTestInstance {
  const stdout = new TestStdout(options.columns ?? 80, options.rows ?? 24)
  const stderr = new TestStderr()
  const stdin = new TestStdin()
  const instance = inkRender(tree, {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stderr: stderr as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    debug: true,
    interactive: false,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  return {
    stdout,
    stderr,
    stdin,
    frames: stdout.frames,
    lastFrame: stdout.lastFrame,
    rerender: instance.rerender,
    unmount: instance.unmount,
    clear: instance.clear,
  }
}

/** Flushes React/Ink commits so assertions observe the latest frame. */
export async function settle(ticks = 3): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}
