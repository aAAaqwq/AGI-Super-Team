import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  AST_ERROR_CODES,
  CONTRACT_SCHEMA_NAMES,
  checkManifestFile,
  generateJsonSchema,
  isAstError,
  loadDefaultPolicy,
  validateRuntimeManifest,
  type RuntimeManifest,
} from '@ast/contracts'

/**
 * `pnpm validate:contracts`: manifest schema + contract_hash + AGI snapshot freshness +
 * JSON Schema drift + default policy validation. Non-zero exit on any failure.
 */

const scriptDir = dirname(fileURLToPath(import.meta.url))
const runtimeRoot = resolve(scriptDir, '..')
const defaultAgiRoot = resolve(runtimeRoot, '..', '..')
const defaultManifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const schemaDir = join(runtimeRoot, 'config', 'schemas')
const manifestLabel = 'packages/contracts/generated/runtime-manifest.json'

interface CliOptions {
  agiRoot: string
  ref: string
  manifestPath: string
  help: boolean
}

const HELP = `Usage: pnpm validate:contracts [--ref <git-ref>] [--agi-root <path>] [--manifest <path>]

Validates contracts without modifying any file:
  1. runtime-manifest.json exists, parses, matches schema and its own contract_hash
  2. runtime-manifest.json is fresh against the AGI-Super-Team snapshot at --ref
  3. config/schemas/*.schema.json matches the Zod-generated JSON Schema (drift)
  4. config/policy/default-policy.json matches the policy schema

Options:
  --ref <ref>       AGI commit/ref to compare against (default: HEAD)
  --agi-root <dir>  AGI-Super-Team checkout (default: repository root)
  --manifest <file> runtime-manifest path (default: ${manifestLabel})
  -h, --help        Show this help`

function parseCliArgs(argv: string[]): CliOptions {
  const parsed = parseArgs({
    args: argv,
    options: {
      ref: { type: 'string' },
      'agi-root': { type: 'string' },
      manifest: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })
  return {
    agiRoot: resolve(parsed.values['agi-root'] ?? defaultAgiRoot),
    ref: parsed.values.ref ?? 'HEAD',
    manifestPath: resolve(parsed.values.manifest ?? defaultManifestPath),
    help: parsed.values.help === true,
  }
}

interface Failure {
  code: string
  message: string
}

function validateSchemas(): string[] {
  const drift: string[] = []
  for (const name of CONTRACT_SCHEMA_NAMES) {
    const file = join(schemaDir, `${name}.schema.json`)
    const expected = `${JSON.stringify(generateJsonSchema(name), null, 2)}\n`
    if (!existsSync(file)) {
      drift.push(`${name}.schema.json 缺失`)
      continue
    }
    let actual: string
    try {
      actual = readFileSync(file, 'utf8')
    } catch {
      drift.push(`${name}.schema.json 无法读取`)
      continue
    }
    try {
      JSON.parse(actual)
    } catch {
      drift.push(`${name}.schema.json 不是合法 JSON`)
      continue
    }
    if (actual !== expected) drift.push(`${name}.schema.json 与 Zod 生成结果不一致`)
  }
  return drift
}

function main(): number {
  let options: CliOptions
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`参数错误：${message} [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`)
    console.error('运行 pnpm validate:contracts --help 查看用法')
    return 1
  }
  if (options.help) {
    console.log(HELP)
    return 0
  }

  const failures: Failure[] = []
  let manifest: RuntimeManifest | null = null

  // 1. Manifest schema + contract_hash
  if (!existsSync(options.manifestPath)) {
    failures.push({
      code: AST_ERROR_CODES.AST_MANIFEST_INVALID,
      message: `runtime-manifest 缺失（${manifestLabel}）；运行 pnpm sync:agi 生成`,
    })
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(options.manifestPath, 'utf8'))
      manifest = validateRuntimeManifest(parsed)
      console.log(`[ok] runtime-manifest schema + contract_hash (${manifest.contract_hash})`)
    } catch (error) {
      if (isAstError(error)) {
        failures.push({
          code: error.code,
          message: `runtime-manifest 校验失败：${error.message}`,
        })
      } else if (error instanceof SyntaxError) {
        failures.push({
          code: AST_ERROR_CODES.AST_MANIFEST_INVALID,
          message: 'runtime-manifest 不是合法 JSON；运行 pnpm sync:agi 重新生成',
        })
      } else {
        throw error
      }
    }
  }

  // 2. Freshness against AGI snapshot (only when the manifest passed schema/hash)
  if (manifest !== null) {
    try {
      const result = checkManifestFile(options.agiRoot, options.ref, options.manifestPath)
      if (result.fresh) {
        console.log(`[ok] runtime-manifest fresh against ${options.ref} (${result.expectedHash})`)
      } else {
        failures.push({
          code: AST_ERROR_CODES.AST_CONTRACT_STALE,
          message: `runtime-manifest 过期：${result.reason ?? '内容不一致'}；expected=${result.expectedHash} existing=${result.existingHash ?? '(missing or invalid)'}；运行 pnpm sync:agi --ref ${options.ref}`,
        })
      }
    } catch (error) {
      if (isAstError(error)) {
        failures.push({
          code: error.code,
          message: `无法校验 runtime-manifest 新鲜度：${error.message}`,
        })
      } else {
        const message = error instanceof Error ? error.message : String(error)
        failures.push({
          code: AST_ERROR_CODES.AST_CONTRACT_STALE,
          message: `无法校验 runtime-manifest 新鲜度：${message}`,
        })
      }
    }
  }

  // 3. JSON Schema drift
  const drift = validateSchemas()
  if (drift.length === 0) {
    console.log(`[ok] schemas in sync (${CONTRACT_SCHEMA_NAMES.length}/${CONTRACT_SCHEMA_NAMES.length})`)
  } else {
    failures.push({
      code: AST_ERROR_CODES.AST_CONTRACT_STALE,
      message: `JSON schema 与 Zod 定义漂移：${drift.join('；')}；运行 pnpm build:schemas`,
    })
  }

  // 4. Default policy schema
  try {
    loadDefaultPolicy()
    console.log('[ok] default policy valid')
  } catch (error) {
    if (isAstError(error)) {
      failures.push({ code: error.code, message: `默认策略校验失败：${error.message}` })
    } else {
      throw error
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`${failure.message} [${failure.code}]`)
    }
    console.error(`validate:contracts: FAILED (${failures.length})`)
    return 1
  }

  console.log(
    `validate:contracts: OK (contract_hash=${manifest?.contract_hash ?? '(unknown)'}, schemas=${CONTRACT_SCHEMA_NAMES.length})`,
  )
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  if (isAstError(error)) {
    console.error(`${error.message} [${error.code}]`)
  } else {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`validate:contracts 失败：${message}`)
  }
  process.exitCode = 1
}
