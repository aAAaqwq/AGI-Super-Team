import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { probeDsh } from '../../packages/runtime-dsh/src/profile.js'

export function findTestDsh(): string | null {
  const bin = process.env.DSH_BIN?.trim()
  if (!bin) return null
  if (!isAbsolute(bin)) throw new Error('DSH_BIN must specify an absolute executable path')
  const probe = probeDsh({ dshBin: bin })
  if (!probe.ok) throw new Error(probe.detail)
  return bin
}

// Resolve from the selected executable, not the temporary plugin or another dsh install.
export function dshLlmSpecifier(bin: string): string {
  const entry = createRequire(realpathSync(bin)).resolve('@deepseek-ai/dsh-llm')
  return JSON.stringify(pathToFileURL(entry).href)
}
