/**
 * M0 check ①: persistent DSH_HOME + session/resume across process restarts.
 *
 * Live path: two relay calls (seed + post-restart question) proving history
 * survives a graceful shutdown. Mock paths (zero paid calls) cover SIGKILL,
 * mid-turn SIGTERM, direct prompt-without-resume error shape, unknown /
 * already-open resume errors, and recorded-preset persistence on resume.
 */

import { existsSync, statSync } from 'node:fs'
import { relative } from 'node:path'

import {
  listSessionFiles,
  makeSessionId,
  newWorkspace,
  readJsonl,
  spawnDshProcess,
  writeHostPatch,
  writeLiveModelPatch,
  writeMockPluginPatch,
  type CheckOutcome,
  type ProbeEnv,
} from '../lib.js'

function errorSummary(error: unknown): string {
  const rpc = (error as { rpc?: { code?: number; message?: string } })?.rpc
  if (rpc !== undefined) return JSON.stringify({ code: rpc.code, message: rpc.message })
  return error instanceof Error ? error.message : String(error)
}

function sessionFilesEvidence(dshHome: string, label: string): string {
  const files = listSessionFiles(dshHome)
  const rel = files.map((file) => {
    const size = existsSync(file) ? statSync(file).size : 0
    return `${relative(dshHome, file)} (${size}B)`
  })
  return `${label} files: ${rel.join(', ') || '(none)'}`
}

async function liveResume(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const ws = newWorkspace(env, 'c1-live')
  const modelPatch = writeLiveModelPatch(env.dsh, ws, env.modelConfig, 'ceo')
  const provider = 'ast-relay'
  const model = env.modelConfig.defaultModel
  const sessionId = makeSessionId('ceo', 'live-resume')
  const seedText = '记住暗号 AZURE-7。回复只需：记住了。'
  const askText = '暗号是什么？只回复暗号本身。'

  const first = spawnDshProcess({ dsh: env.dsh, ws, patches: [modelPatch] })
  let seedReply = ''
  try {
    await first.initialize({ provider, model })
    const seeded = await first.prompt(sessionId, seedText)
    seedReply = seeded.assistantTexts.at(-1) ?? ''
    evidence.push(`[live] seed sessionId=${sessionId} reply=${JSON.stringify(seedReply.slice(-120))}`)
    await first.shutdown()
    evidence.push(`[live] graceful shutdown exit=${JSON.stringify(await first.waitExit(3000))}`)
  } finally {
    await first.close()
  }

  // A fresh process must use session/resume; sending session/prompt for an
  // existing persisted session is a distinct error.
  const direct = spawnDshProcess({ dsh: env.dsh, ws, patches: [modelPatch] })
  try {
    await direct.initialize({ provider, model })
    let directError = 'no-error'
    try {
      await direct.rpc('session/prompt', {
        sessionId,
        contentBlocks: [{ type: 'text', text: 'direct prompt without resume' }],
      })
    } catch (error) {
      directError = errorSummary(error)
    }
    evidence.push(`[live] session/prompt without resume -> ${directError}`)
    await direct.shutdown()
  } finally {
    await direct.close()
  }

  const second = spawnDshProcess({ dsh: env.dsh, ws, patches: [modelPatch] })
  try {
    await second.initialize({ provider, model })
    let unknownError = 'no-error'
    try {
      await second.resume(`no-such-session-${Date.now()}`)
    } catch (error) {
      unknownError = errorSummary(error)
    }
    evidence.push(`[live] resume unknown session -> ${unknownError}`)
    const resumed = await second.resume(sessionId)
    evidence.push(`[live] resume existing session -> ${JSON.stringify(resumed)}`)
    let alreadyOpenError = 'no-error'
    try {
      await second.resume(sessionId)
    } catch (error) {
      alreadyOpenError = errorSummary(error)
    }
    evidence.push(`[live] resume already-open session -> ${alreadyOpenError}`)
    const answered = await second.prompt(sessionId, askText)
    const reply = answered.assistantTexts.at(-1) ?? ''
    evidence.push(`[live] post-resume reply=${JSON.stringify(reply.slice(-160))}`)
    evidence.push(sessionFilesEvidence(ws.dshHome, '[live]'))
    const ok = reply.includes('AZURE-7')
    if (!ok) notes.push('live post-resume reply did not contain AZURE-7')
    await second.shutdown()
    return ok && unknownError !== 'no-error' && alreadyOpenError !== 'no-error'
  } finally {
    await second.close()
  }
}

async function mockKillResume(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const ws = newWorkspace(env, 'c1-mock-kill')
  const { patchPath, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'echo',
    defaultText: 'mock-seed-ok',
    afterToolResultText: 'mock-answer-ok',
    responseDelayMs: 0,
  })
  const sessionId = makeSessionId('ceo', 'mock-kill')

  const first = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await first.initialize()
    await first.prompt(sessionId, 'SEED_MARKER_KILL_1')
    const killed = await first.kill('SIGKILL')
    evidence.push(`[mock] SIGKILL after completed turn -> ${JSON.stringify(killed)}`)
  } finally {
    await first.close()
  }

  const second = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await second.initialize()
    await second.resume(sessionId)
    await second.prompt(sessionId, 'ASK_AFTER_KILL')
    const requests = readJsonl(logFile).filter((entry) => entry.event === 'request' && entry.sessionId === sessionId)
    const lastRequest = requests.at(-1)
    const users: string[] = lastRequest?.userTexts ?? []
    const sawSeed = users.some((text) => text.includes('SEED_MARKER_KILL_1'))
    const sawAsk = users.some((text) => text.includes('ASK_AFTER_KILL'))
    evidence.push(
      `[mock] resumed after SIGKILL: requestCount=${requests.length} sawSeed=${sawSeed} sawAsk=${sawAsk} userTexts=${JSON.stringify(users.map((t) => t.slice(0, 40)))}`,
    )
    await second.shutdown()
    if (!sawSeed) notes.push('mock SIGKILL resume did not include original seed message')
    return sawSeed && sawAsk
  } finally {
    await second.close()
  }
}

async function mockSigtermMidTurn(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const ws = newWorkspace(env, 'c1-mock-term')
  const { patchPath, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'echo',
    defaultText: 'mock-ok',
    responseDelayMs: 2500,
  })
  const sessionId = makeSessionId('ceo', 'mock-term')

  const first = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await first.initialize()
    await first.prompt(sessionId, 'SEED_MARKER_TERM_1')
    await first.shutdown()
  } finally {
    await first.close()
  }

  // Resume and begin a turn that is still streaming when SIGTERM arrives.
  const second = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await second.initialize()
    await second.resume(sessionId)
    await second.rpc('session/prompt', {
      sessionId,
      contentBlocks: [{ type: 'text', text: 'INTERRUPTED_MARKER_TERM_2' }],
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const terminated = await second.kill('SIGTERM')
    evidence.push(`[mock] mid-turn SIGTERM -> ${JSON.stringify(terminated)}`)
  } finally {
    await second.close()
  }

  const third = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await third.initialize()
    const resumeResult = await third.resume(sessionId)
    const answered = await third.prompt(sessionId, 'ASK_AFTER_TERM')
    const requests = readJsonl(logFile).filter((entry) => entry.event === 'request' && entry.sessionId === sessionId)
    const lastRequest = requests.at(-1)
    const users: string[] = lastRequest?.userTexts ?? []
    const sawSeed = users.some((text) => text.includes('SEED_MARKER_TERM_1'))
    const sawInterrupted = users.some((text) => text.includes('INTERRUPTED_MARKER_TERM_2'))
    const sawAsk = users.some((text) => text.includes('ASK_AFTER_TERM'))
    evidence.push(
      `[mock] resumed after mid-turn SIGTERM: resume=${JSON.stringify(resumeResult)} replies=${JSON.stringify(answered.assistantTexts.map((t) => t.slice(0, 40)))} sawSeed=${sawSeed} sawInterrupted=${sawInterrupted} sawAsk=${sawAsk}`,
    )
    await third.shutdown()
    if (!sawSeed) notes.push('mock SIGTERM resume did not include original seed message')
    return sawSeed && sawAsk
  } finally {
    await third.close()
  }
}

async function mockPresetPersistence(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const ws = newWorkspace(env, 'c1-mock-preset')
  const { patchPath, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'echo',
    defaultText: 'mock-preset-ok',
  })
  const sessionId = makeSessionId('ceo', 'mock-preset')

  // Process A uses the profile default (ast-ceo) to create the session.
  const first = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath] })
  try {
    await first.initialize()
    await first.prompt(sessionId, 'preset record check')
    await first.shutdown()
  } finally {
    await first.close()
  }

  // Process B defaults to ast-cto; resuming must keep the recorded ast-ceo preset.
  const ctoDefaultPatch = writeHostPatch(
    env.yaml,
    ws,
    [{ id: 'agent-preset-registry', config: { default: 'ast-cto' } }],
    'default-cto',
  )
  const second = spawnDshProcess({ dsh: env.dsh, ws, patches: [patchPath, ctoDefaultPatch] })
  try {
    await second.initialize()
    await second.resume(sessionId)
    await second.prompt(sessionId, 'after resume under ast-cto default')
    const requests = readJsonl(logFile).filter((entry) => entry.event === 'request' && entry.sessionId === sessionId)
    const last = requests.at(-1)
    const systemText: string = last?.systemText ?? ''
    const hasCeo = systemText.includes('AST 角色边界（ceo）')
    const hasCto = systemText.includes('AST 角色边界（cto）')
    evidence.push(
      `[mock] resume under default ast-cto kept recorded preset: roleBoundary(ceo)=${hasCeo} roleBoundary(cto)=${hasCto}`,
    )
    await second.shutdown()
    if (!hasCeo || hasCto) notes.push('resumed session did not keep its recorded ast-ceo preset')
    return hasCeo && !hasCto
  } finally {
    await second.close()
  }
}

export async function runResumeCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let ok = true

  try {
    const mockKill = await mockKillResume(env, evidence, notes)
    const mockTerm = await mockSigtermMidTurn(env, evidence, notes)
    const mockPreset = await mockPresetPersistence(env, evidence, notes)
    let live = true
    if (env.live) {
      live = await liveResume(env, evidence, notes)
    } else {
      evidence.push('[live] skipped (run with --live to spend 2 minimal relay calls)')
    }
    ok = mockKill && mockTerm && mockPreset && live
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    ok = false
  }

  return {
    id: '1',
    name: 'persistent DSH_HOME + session/resume across restart / kill',
    status: ok ? 'pass' : 'fail',
    evidence,
    notes,
  }
}
