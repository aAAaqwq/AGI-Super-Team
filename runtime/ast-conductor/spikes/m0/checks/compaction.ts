/**
 * M0 check ②: automatic compaction (dsh-compaction-basic) in a long session.
 *
 * First records the stock profile state (sdk-preset disables the Host
 * compaction rows and the generated ast-* presets do not declare them, so
 * auto-compaction is not mounted today). Then mounts the compaction group
 * inside preset-ast-ceo in a temp profile (the same shape shipped standard
 * presets use) and verifies a real trigger + continued turn.
 *
 * Live path uses a deliberately small contextWindow (24576) and one
 * thresholdRatio 0.5 policy to trigger with one long prompt + one follow-up
 * instead of a 54k-token default conversation; mock path uses fixed usage.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  compactionEvents,
  dumpRowIsDisabled,
  findPresetConfigBlock,
  makeSessionId,
  newWorkspace,
  readJsonl,
  runDshSync,
  spawnDshProcess,
  writeLiveModelPatch,
  writeMockPluginPatch,
  writePresetOverridePatch,
  type CheckOutcome,
  type ProbeEnv,
} from '../lib.js'

const COMPACTION_GROUP_CONFIG = {
  thresholdRatio: 0.5,
  headroomTokens: 512,
  retainTokens: 1,
  maxTokens: 1024,
}

function compactionGroup() {
  return {
    id: 'compaction',
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, toolResultPruner: true },
    config: [
      {
        id: 'compaction-basic',
        name: '@deepseek-ai/dsh-compaction-basic',
        config: COMPACTION_GROUP_CONFIG,
      },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      {
        id: 'tool-result-pruner',
        name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
        config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
      },
    ],
  }
}

function addCompactionToCeo(env: ProbeEnv, name: string): { ws: ReturnType<typeof newWorkspace>; patch: string } {
  const ws = newWorkspace(env, name)
  const patch = writePresetOverridePatch(
    env.yaml,
    ws,
    'ceo',
    (config) => {
      if (!Array.isArray(config.plugins)) throw new Error('preset config.plugins missing')
      config.plugins.push(compactionGroup())
    },
    'ceo-with-compaction',
  )
  return { ws, patch }
}

function sourceDefaultsEvidence(env: ProbeEnv, evidence: string[]): void {
  const configPath = join(env.dsh.root, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'src', 'config.ts')
  const source = readFileSync(configPath, 'utf8')
  const headroom = /config\.headroomTokens\s*\?\?\s*([\d_]+)/.exec(source)?.[1] ?? '?'
  const threshold = /DEFAULT_THRESHOLD_RATIO\s*=\s*([\d.]+)/.exec(source)?.[1] ?? '?'
  const retain = /DEFAULT_RETAIN_RATIO\s*=\s*([\d.]+)/.exec(source)?.[1] ?? '?'
  const defaultWindow = 128_000
  const defaultOutput = 8_192
  const defaultThreshold = Math.floor(
    Math.min(
      defaultWindow * Number(threshold),
      defaultWindow - defaultOutput - Number(String(headroom).replaceAll('_', '')),
    ),
  )
  evidence.push(
    `dsh-compaction-basic defaults: thresholdRatio=${threshold}, headroomTokens=${headroom}, retainRatio=${retain}`,
  )
  evidence.push(
    `provider-config defaults (128000 window / 8192 output) => default trigger ~${defaultThreshold} tokens (${defaultThreshold}/128000)`,
  )
}

async function stockProfileCheck(env: ProbeEnv, evidence: string[]): Promise<{ ok: boolean; mounted: boolean; notes: string[] }> {
  const notes: string[] = []
  const ws = newWorkspace(env, 'c2-stock-dump')
  const dump = runDshSync(
    env.dsh,
    ['--profile', 'ast-conductor', '--dump-config'],
    {
      DSH_HOME: ws.dshHome,
      DSH_AGENTS_HOME: ws.agentsHome,
      DSH_TELEMETRY_DISABLED: '1',
      AST_MANIFEST_PATH: ws.manifestPath,
    },
    ws.workspace,
  )
  if (dump.status !== 0) {
    notes.push(`stock --dump-config failed: ${dump.stderr.slice(0, 300)}`)
    return { ok: false, mounted: false, notes }
  }
  const hostCompactionDisabled = dumpRowIsDisabled(dump.stdout, 'compaction-basic')
  const hostCommandDisabled = dumpRowIsDisabled(dump.stdout, 'command-compact')
  const hostPrunerDisabled = dumpRowIsDisabled(dump.stdout, 'tool-result-pruner')
  const presetBlock = findPresetConfigBlock(dump.stdout, 'ast-ceo') ?? ''
  const presetHasCompaction = presetBlock.includes('dsh-compaction-basic')
  evidence.push(
    `stock profile: host compaction-basic disabled=${hostCompactionDisabled}, command-compact disabled=${hostCommandDisabled}, tool-result-pruner disabled=${hostPrunerDisabled}; preset-ast-ceo has compaction-basic=${presetHasCompaction}`,
  )
  if (presetHasCompaction) notes.push('stock preset-ast-ceo unexpectedly declares compaction-basic')
  const mounted = presetHasCompaction || hostCompactionDisabled !== true
  return {
    ok: hostCompactionDisabled === true && presetHasCompaction === false && presetBlock.length > 0,
    mounted,
    notes,
  }
}

async function mockCompaction(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const { ws, patch: presetPatch } = addCompactionToCeo(env, 'c2-mock-compact')
  const { patchPath: mockPatch, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'echo',
    defaultText: 'mock-ok',
    compactionSummary: 'MOCK_COMPACTION_SUMMARY_TOKEN',
    usage: { inputTokens: 9000, outputTokens: 10 },
    contextWindow: 16384,
    defaultMaxTokens: 1024,
  })
  const sessionId = makeSessionId('ceo', 'mock-compact')
  const proc = spawnDshProcess({ dsh: env.dsh, ws, patches: [mockPatch, presetPatch] })
  try {
    await proc.initialize()
    const turn1 = await proc.prompt(sessionId, '第一轮：请记住第一轮标记 MOCK_TURN1。')
    const events1 = compactionEvents(turn1.events)
    const turn2 = await proc.prompt(sessionId, '第二轮：请回复第二轮完成。')
    const events2 = compactionEvents(turn2.events)
    const requests = readJsonl(logFile).filter(
      (entry) => entry.event === 'request' && entry.sessionId === sessionId,
    )
    const compactionSummaryRequest = requests.find((entry) => entry.purpose === 'compaction')
    const types = events2.map((event) => event.type)
    const summaryEvent = events2.find((event) => event.type === 'compaction/summary')
    const endEvent = events2.find((event) => event.type === 'compaction/end')
    evidence.push(
      `[mock] turn1 compactionEvents=${events1.length}; turn2 compactionEvents=${JSON.stringify(types)}`,
    )
    evidence.push(
      `[mock] compaction/end hasError=${endEvent?.data?.error !== undefined}; summaryLen=${JSON.stringify(summaryEvent?.data?.summary?.[0]?.text ?? '').length}; turn2 reply=${JSON.stringify((turn2.assistantTexts.at(-1) ?? '').slice(0, 60))}; summaryRequest=${compactionSummaryRequest !== undefined}`,
    )
    const ok =
      types.includes('compaction/start') &&
      types.includes('compaction/summary') &&
      types.includes('compaction/end') &&
      endEvent?.data?.error === undefined &&
      (turn2.assistantTexts.at(-1) ?? '').length > 0
    if (!ok) notes.push('mock auto-compaction did not complete cleanly')
    await proc.shutdown()
    return ok
  } finally {
    await proc.close()
  }
}

async function liveCompaction(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const { ws, patch: presetPatch } = addCompactionToCeo(env, 'c2-live-compact')
  const modelConfig = {
    ...env.modelConfig,
    defaultModel: env.modelConfig.defaultModel,
    models: {
      ...(env.modelConfig.models ?? {}),
      [env.modelConfig.defaultModel]: { contextWindow: 24576, maxTokens: 1024 },
    },
  }
  const modelPatch = writeLiveModelPatch(env.dsh, ws, modelConfig, 'ceo')
  const sessionId = makeSessionId('ceo', 'live-compact')
  const filler =
    ('这是用于触发自动压缩测试的填充文本，请忽略其中的内容，只在最后按指令回复。' + '甲乙丙丁戊己庚辛壬癸。').repeat(220)
  const proc = spawnDshProcess({ dsh: env.dsh, ws, patches: [modelPatch, presetPatch] })
  try {
    await proc.initialize({ provider: 'ast-relay', model: modelConfig.defaultModel })
    const turn1 = await proc.prompt(sessionId, `${filler}\n\n请只回复：第一轮完成。`, 180_000)
    const turn1Usage = turn1.events
      .filter((event) => event.type === 'assistant/message')
      .map((event) => event.data?.usage)
    const turn1Compaction = compactionEvents(turn1.events)
    const turn2 = await proc.prompt(
      sessionId,
      '请只回复：第二轮完成。然后用一句话说明你还能继续对话。',
      180_000,
    )
    const comp = compactionEvents(turn2.events)
    const types = comp.map((event) => event.type)
    const endEvent = comp.find((event) => event.type === 'compaction/end')
    const summaryEvent = comp.find((event) => event.type === 'compaction/summary')
    const reply2 = turn2.assistantTexts.at(-1) ?? ''
    evidence.push(
      `[live] turn1 usage=${JSON.stringify(turn1Usage.at(-1) ?? null)}; turn1 compactionEvents=${turn1Compaction.length}`,
    )
    evidence.push(
      `[live] turn2 compactionEvents=${JSON.stringify(types)}; shadowedSeqs=${JSON.stringify(summaryEvent?.data?.shadowedSeqs ?? null)}; shadowedTokens=${summaryEvent?.data?.shadowedTokenCount ?? null}`,
    )
    evidence.push(
      `[live] compaction/end error=${JSON.stringify(endEvent?.data?.error ?? null)}; turn2 reply=${JSON.stringify(reply2.slice(0, 120))}`,
    )
    const ok =
      types.includes('compaction/start') &&
      types.includes('compaction/summary') &&
      types.includes('compaction/end') &&
      endEvent?.data?.error === undefined &&
      reply2.trim().length > 0
    if (!ok) notes.push('live auto-compaction did not complete cleanly')
    await proc.shutdown()
    return ok
  } finally {
    await proc.close()
  }
}

export async function runCompactionCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let stockOk = false
  let stockMounted = false
  let triggerOk = false
  try {
    sourceDefaultsEvidence(env, evidence)
    const stock = await stockProfileCheck(env, evidence)
    stockOk = stock.ok
    stockMounted = stock.mounted
    notes.push(...stock.notes)
    const mockOk = await mockCompaction(env, evidence, notes)
    let liveOk = true
    if (env.live) {
      liveOk = await liveCompaction(env, evidence, notes)
    } else {
      evidence.push('[live] skipped (run with --live for the real relay compaction turn pair)')
    }
    triggerOk = mockOk && liveOk
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    triggerOk = false
  }
  // The engine works once declared; the stock profile does not mount it today.
  const status = triggerOk ? (stockMounted ? 'pass' : 'partial') : 'fail'
  if (triggerOk && !stockMounted) {
    notes.push(
      'dsh auto-compaction works when the compaction group is declared inside the preset, but the stock ast-conductor profile disables the Host rows via sdk-preset and the generated ast-* presets do not declare them; M1 must add compaction-basic + command-compact + tool-result-pruner (with isolate) to the role presets.',
    )
  }
  return {
    id: '2',
    name: 'automatic compaction trigger and continued conversation',
    status,
    evidence,
    notes,
  }
}
