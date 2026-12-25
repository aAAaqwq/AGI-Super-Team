#!/usr/bin/env tsx
/**
 * M0 capability probe for dsh 0.3.0-rc.4 (ADR 0003).
 *
 * Usage:
 *   pnpm exec tsx spikes/m0/probe.ts            # offline/mock checks (no relay spend)
 *   pnpm exec tsx spikes/m0/probe.ts --live     # adds the minimal real relay calls
 *   pnpm exec tsx spikes/m0/probe.ts --only 1,3 --live
 *   pnpm exec tsx spikes/m0/probe.ts --keep     # keep temp run dir for inspection
 *
 * All state lives under a temp dir; the repo is only read (a snapshot of
 * packages/runtime-dsh is copied into the temp dir). No token/key is printed.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
  CONDUCTOR_ROOT,
  EXPECTED_DSH_VERSION,
  MANIFEST_PATH,
  RUNTIME_DHS_DIR,
  createRunRoot,
  findDsh,
  loadJsYaml,
  loadLlmConfig,
  redact,
  registerSecret,
  sha256File,
  type CheckOutcome,
  type ProbeEnv,
} from './lib.js'
import { runResumeCheck } from './checks/resume.js'
import { runCompactionCheck } from './checks/compaction.js'
import { runMcpScopeCheck } from './checks/mcp-scope.js'
import { runTimeoutCheck } from './checks/timeout.js'
import { runLeafPromptCheck } from './checks/leaf-prompt.js'
import { runCeoNoSubagentCheck } from './checks/ceo-no-subagent.js'

interface CliFlags {
  live: boolean
  keep: boolean
  only: Set<string> | null
}

function parseCli(argv: string[]): CliFlags {
  const flags: CliFlags = { live: false, keep: false, only: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--live') flags.live = true
    else if (arg === '--keep') flags.keep = true
    else if (arg === '--only') {
      const raw = argv[++index] ?? ''
      flags.only = new Set(raw.split(',').map((item) => item.trim()).filter(Boolean))
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: tsx spikes/m0/probe.ts [--live] [--keep] [--only 1,2,3,4,5,6]\n',
      )
      process.exit(0)
    }
  }
  return flags
}

function gitHead(): string {
  const result = spawnSync('git', ['-C', CONDUCTOR_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : 'unknown'
}

async function main(): Promise<number> {
  const flags = parseCli(process.argv.slice(2))
  const dsh = findDsh()
  if (dsh.version !== EXPECTED_DSH_VERSION) {
    throw new Error(`dsh version mismatch: found ${dsh.version}, expected ${EXPECTED_DSH_VERSION}`)
  }
  registerSecret(process.env.HANXAI_CN_API_KEY)
  const yaml = await loadJsYaml(dsh)
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ProbeEnv['manifest']

  let modelConfig: ProbeEnv['modelConfig']
  try {
    modelConfig = loadLlmConfig()
  } catch (error) {
    if (flags.live) throw error
    modelConfig = {
      baseURL: 'http://127.0.0.1:1/v1',
      apiKeyEnv: 'AST_M0_UNUSED_KEY',
      defaultModel: 'mock-1',
    }
  }

  const { runRoot, cleanup } = createRunRoot(flags.keep)
  mkdirSync(runRoot, { recursive: true })
  const runtimeSnapshotDir = join(runRoot, '_runtime-snapshot')
  cpSync(RUNTIME_DHS_DIR, runtimeSnapshotDir, {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules',
  })
  const env: ProbeEnv = {
    dsh,
    yaml,
    runRoot,
    runtimeSnapshotDir,
    live: flags.live,
    manifest,
    modelConfig,
    shared: {},
  }

  const snapshotHashes = {
    gitHead: gitHead(),
    plugin: sha256File(join(runtimeSnapshotDir, 'src', 'plugin.mjs')),
    presetsTs: sha256File(join(runtimeSnapshotDir, 'src', 'presets.ts')),
    subagentBridge: sha256File(join(runtimeSnapshotDir, 'src', 'subagent-bridge.ts')),
    astCeoPreset: sha256File(join(runtimeSnapshotDir, 'presets', 'ast-ceo.patch.yml')),
    manifest: sha256File(MANIFEST_PATH),
  }

  process.stdout.write('== AST M0 spike: dsh capabilities (ADR 0003) ==\n')
  process.stdout.write(`dsh ${dsh.version} at ${dsh.root}\n`)
  process.stdout.write(`node ${process.version}; live=${flags.live}; runRoot=${runRoot}\n`)
  process.stdout.write(`git HEAD ${snapshotHashes.gitHead}\n`)
  process.stdout.write(
    `snapshot sha256: plugin.mjs=${snapshotHashes.plugin.slice(0, 12)} presets.ts=${snapshotHashes.presetsTs.slice(0, 12)} subagent-bridge.ts=${snapshotHashes.subagentBridge.slice(0, 12)} ast-ceo.patch.yml=${snapshotHashes.astCeoPreset.slice(0, 12)} manifest=${snapshotHashes.manifest.slice(0, 12)}\n\n`,
  )

  const checks: Array<{ id: string; run: (env: ProbeEnv) => Promise<CheckOutcome> }> = [
    { id: '1', run: runResumeCheck },
    { id: '2', run: runCompactionCheck },
    { id: '3', run: runMcpScopeCheck },
    { id: '4', run: runTimeoutCheck },
    { id: '5', run: runLeafPromptCheck },
    { id: '6', run: runCeoNoSubagentCheck },
  ]
  const outcomes: CheckOutcome[] = []
  for (const check of checks) {
    if (flags.only !== null && !flags.only.has(check.id)) continue
    process.stdout.write(`\n--- check ${check.id} ---\n`)
    const outcome = await check.run(env)
    outcomes.push(outcome)
    process.stdout.write(`[${outcome.status.toUpperCase()}] ${outcome.id} ${outcome.name}\n`)
    for (const line of outcome.evidence) process.stdout.write(`  EVIDENCE: ${redact(line)}\n`)
    for (const line of outcome.notes) process.stdout.write(`  NOTE: ${redact(line)}\n`)
  }

  const failed = outcomes.filter((outcome) => outcome.status === 'fail')
  const partial = outcomes.filter((outcome) => outcome.status === 'partial')
  const passed = outcomes.filter((outcome) => outcome.status === 'pass')
  process.stdout.write(
    `\n== summary: ${passed.length} pass, ${partial.length} partial, ${failed.length} fail ==\n`,
  )
  const resultPath = join(runRoot, 'm0-results.json')
  writeFileSync(
    resultPath,
    `${JSON.stringify({ dsh: dsh.version, gitHead: snapshotHashes.gitHead, snapshotHashes, live: flags.live, outcomes }, null, 2)}\n`,
    'utf8',
  )
  process.stdout.write(`results: ${resultPath}\n`)
  if (!flags.keep) cleanup()
  else process.stdout.write(`kept temp run dir: ${runRoot}\n`)
  return failed.length > 0 ? 1 : 0
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`m0 probe failed: ${redact(error instanceof Error ? error.stack ?? error.message : String(error))}\n`)
    process.exit(1)
  },
)
