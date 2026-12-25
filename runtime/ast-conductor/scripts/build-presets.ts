#!/usr/bin/env tsx
/**
 * Build generated dsh role presets (canonical roles + leaf specialists) from the
 * committed runtime manifest.
 *
 * Usage:
 *   pnpm build:presets                 # regenerate packages/runtime-dsh/presets/ast-*.patch.yml
 *   pnpm build:presets --check         # fail when generated files are missing or stale
 *   pnpm --filter @ast/runtime-dsh build:presets
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AST_ERROR_CODES } from '@ast/contracts'
import {
  PRESET_FILE_PATTERN,
  buildRolePresets,
  loadRuntimeManifestFile,
  writePresets,
  type WritePresetsResult,
} from '../packages/runtime-dsh/src/presets.js'

interface CliOptions {
  check: boolean
  manifestPath: string | null
  outDir: string | null
}

const scriptDir = dirname(fileURLToPath(import.meta.url))
const runtimeRoot = resolve(scriptDir, '..')

function printHelp(): void {
  console.log(`Usage: pnpm build:presets [--check] [--manifest <file>] [--out <dir>]

Generates dsh agent presets (ast-<id>.patch.yml) from
packages/contracts/generated/runtime-manifest.json: one canonical preset per
AGI role plus one leaf preset per manifest specialist. Idempotent; never writes
AGI sources or SKILL.md.

Options:
  --check             Verify generated presets are current; exit 1 when missing/stale
  --manifest <file>   runtime-manifest.json path (default: packages/contracts/generated/runtime-manifest.json)
  --out <dir>         Output directory (default: packages/runtime-dsh/presets)
  --help              Show this help`)
}

function parseArgs(argv: readonly string[]): CliOptions {
  let check = false
  let manifestPath: string | null = null
  let outDir: string | null = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    if (arg === '--check') {
      check = true
      continue
    }
    if (arg === '--manifest' || arg === '--out') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error(`build:presets: ${arg} requires a value`)
        process.exit(2)
      }
      if (arg === '--manifest') manifestPath = resolve(value)
      else outDir = resolve(value)
      index += 1
      continue
    }
    console.error(`build:presets: unknown argument ${JSON.stringify(arg)}`)
    process.exit(2)
  }
  return { check, manifestPath, outDir }
}

function checkOutDir(result: WritePresetsResult): string[] {
  const problems: string[] = []
  if (!existsSync(result.outDir)) {
    return result.presets.map((preset) => `missing ${preset.relativePath.split('/').pop() ?? preset.relativePath}`)
  }
  for (const preset of result.presets) {
    const filename = preset.relativePath.split('/').pop() ?? preset.relativePath
    const target = join(result.outDir, filename)
    if (!existsSync(target)) {
      problems.push(`missing ${filename}`)
      continue
    }
    if (readFileSync(target, 'utf8') !== preset.content) problems.push(`stale ${filename}`)
  }
  const wanted = new Set(result.presets.map((preset) => preset.relativePath.split('/').pop()))
  for (const filename of readdirSync(result.outDir).sort()) {
    if (PRESET_FILE_PATTERN.test(filename) && !wanted.has(filename)) problems.push(`unexpected ${filename}`)
  }
  return problems
}

function main(): number {
  const options = parseArgs(process.argv.slice(2))
  const manifestPath = options.manifestPath ?? join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
  const outDir = options.outDir ?? join(runtimeRoot, 'packages', 'runtime-dsh', 'presets')
  const manifest = loadRuntimeManifestFile(manifestPath)

  if (options.check) {
    const presets = buildRolePresets(manifest)
    const problems = checkOutDir({
      manifestPath,
      outDir,
      contractHash: manifest.contract_hash,
      presets,
      written: [],
      unchanged: [],
      removed: [],
    })
    if (problems.length > 0) {
      console.error(`build:presets --check failed [${AST_ERROR_CODES.AST_CONTRACT_STALE}]: ${problems.join('; ')}`)
      return 1
    }
    console.log(`presets up to date: ${presets.length} files (contract_hash=${manifest.contract_hash})`)
    return 0
  }

  const result = writePresets({ manifestPath, outDir })
  console.log(
    `presets: ${result.presets.length} total, ${result.written.length} written, ${result.unchanged.length} unchanged, ${result.removed.length} removed (contract_hash=${result.contractHash})`,
  )
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`build:presets failed: ${message}`)
  process.exitCode = 1
}
