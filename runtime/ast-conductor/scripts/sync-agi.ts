import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AST_ERROR_CODES,
  AstError,
  checkManifestFile,
  compileRuntimeManifest,
  formatAstError,
  isAstError,
  serializeRuntimeManifest,
} from '@ast/contracts'

interface CliOptions {
  ref: string
  agiRoot: string
  out: string
  check: boolean
}

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, '..')
const defaultAgiRoot = resolve(packageRoot, '..', '..')
const defaultOut = join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')

function printHelp(): void {
  console.log(`Usage: pnpm sync:agi [--ref <git-ref>] [--agi-root <path>] [--out <path>] [--check]

Compiles AGI-Super-Team config + skills at a pinned git commit (read via git plumbing,
never the working tree) into the read-only runtime manifest.

Options:
  --ref <ref>       Git commit/ref to compile (default: HEAD)
  --agi-root <dir>  AGI-Super-Team checkout to read (default: repository root, ../.. from runtime/ast-conductor)
  --out <file>      Output path (default: packages/contracts/generated/runtime-manifest.json)
  --check           Verify the generated file is current; exit 1 with AST_CONTRACT_STALE when stale
  --help            Show this help`)
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { ref: 'HEAD', agiRoot: defaultAgiRoot, out: defaultOut, check: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    const readValue = (flag: string): string => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Missing value for ${flag}`)
      }
      index += 1
      return value
    }
    if (arg === '--ref') options.ref = readValue('--ref')
    else if (arg.startsWith('--ref=')) options.ref = arg.slice('--ref='.length)
    else if (arg === '--agi-root') options.agiRoot = resolve(readValue('--agi-root'))
    else if (arg.startsWith('--agi-root=')) options.agiRoot = resolve(arg.slice('--agi-root='.length))
    else if (arg === '--out') options.out = resolve(readValue('--out'))
    else if (arg.startsWith('--out=')) options.out = resolve(arg.slice('--out='.length))
    else if (arg === '--check') options.check = true
    else if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    } else {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown argument: ${arg}`)
    }
  }
  return options
}

function main(): number {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (isAstError(error)) {
      console.error(formatAstError(error))
      return 1
    }
    throw error
  }

  try {
    if (options.check) {
      const result = checkManifestFile(options.agiRoot, options.ref, options.out)
      if (result.fresh) {
        console.log(`sync:agi: manifest is current (contract_hash=${result.expectedHash})`)
        return 0
      }
      console.error(`Manifest is stale: ${result.reason ?? 'content differs'} [${AST_ERROR_CODES.AST_CONTRACT_STALE}]`)
      console.error(`  expected contract_hash: ${result.expectedHash}`)
      console.error(`  existing contract_hash: ${result.existingHash ?? '(missing or invalid)'}`)
      console.error(`  run: pnpm sync:agi --ref ${options.ref}`)
      return 1
    }

    const manifest = compileRuntimeManifest({ agiRoot: options.agiRoot, ref: options.ref })
    const text = serializeRuntimeManifest(manifest)
    mkdirSync(dirname(options.out), { recursive: true })
    writeFileSync(options.out, text, 'utf8')
    console.log(
      `sync:agi: wrote ${options.out}\n` +
        `  source: ${manifest.source.repo}@${manifest.source.commit}\n` +
        `  roles=${manifest.inventory.roles} skills=${manifest.inventory.skills} managers=${manifest.inventory.managers} ` +
        `specialists=${manifest.inventory.specialists} kits=${manifest.inventory.kits} config_files=${manifest.sources.config_files.length}\n` +
        `  contract_hash=${manifest.contract_hash}`,
    )
    return 0
  } catch (error) {
    if (isAstError(error)) {
      console.error(formatAstError(error))
      if (error.details !== undefined) {
        console.error(JSON.stringify(error.details, null, 2))
      }
      return 1
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error(`sync:agi failed: ${message}`)
    return 1
  }
}

process.exitCode = main()
