import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DecisionRunResult, DecisionTaskOutcome } from '../../packages/conductor/src/chat/types.js'
import { buildDelegateToolResult, type AstDelegateStructuredResult } from '../../packages/conductor/src/delegate/result.js'
import { DelegateServer } from '../../packages/conductor/src/delegate/server.js'
import { buildReceipt } from '../../packages/conductor/src/run/receipt.js'

const child = 'run-child'
const report = 'Opening finding\n' + '证据𠮷\n'.repeat(5_000) + 'Final recommendation'
let project: string
let root: string
let outputs: string

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'ast-wire-'))
  root = join(project, '.ast', 'runs')
  outputs = join(root, child, 'outputs')
  mkdirSync(join(root, child), { recursive: true })
})

afterEach(() => rmSync(project, { recursive: true, force: true }))

function expert(role: string, text: string): DecisionTaskOutcome {
  return { taskId: `task-${role}`, role, text, artifacts: [], status: 'succeeded', error: null, sessionId: null, wave: 0 }
}

function decision(tasks: DecisionTaskOutcome[], status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'): DecisionRunResult {
  return {
    runId: child, children: [], tasks,
    routing: {
      schemaVersion: 1, primary: 'cto', supporting: [], intent: 'review', team_size: 1,
      assumption: null, escalation_reason: null, confidence: 1,
    },
    summary: {
      runId: child, status, tasks: [], byTaskId: {}, startedAt: '', completedAt: '', durationMs: 0,
      counts: { total: tasks.length, succeeded: tasks.length, failed: 0, timedOut: 0, cancelled: 0, skipped: 0 },
    },
    receipt: buildReceipt({ run_id: child, status: 'pending', contract_hash: 'a'.repeat(64), policy_hash: 'b'.repeat(64) }),
  }
}

type WireResult = Omit<AstDelegateStructuredResult, 'tasks'> & {
  tasks: readonly (AstDelegateStructuredResult['tasks'][number] & { outputPath?: string })[]
}

async function deliver(input: DecisionRunResult, runRoot?: string) {
  const result = buildDelegateToolResult({ parentRunId: 'run-parent', result: input })
  const server = await DelegateServer.start({
    chatId: 'chat-output', handler: () => result, ...(runRoot === undefined ? {} : { runRoot }),
  })
  try {
    const response = await fetch(server.url, {
      method: 'POST', headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ast_delegate', arguments: {} } }),
    })
    const raw = await response.text()
    const { content, isError } = JSON.parse(raw).result
    expect(content).toHaveLength(2)
    expect(isError).toBe(result.isError)
    return {
      raw, summary: content[0].text as string, json: content[1].text as string,
      wire: JSON.parse(content[1].text) as WireResult, memory: result.structured as AstDelegateStructuredResult,
    }
  } finally {
    await server.close()
  }
}

describe('ast_delegate HTTP result delivery', () => {
  it('sends one copy of a short output and compact JSON, not a second Markdown preview', async () => {
    const reply = await deliver(decision([expert('cto', 'unique finding')]), root)
    expect(reply.raw.match(/unique finding/g)).toHaveLength(1)
    expect(reply.summary).toContain('委派结果')
    expect(reply.json).toBe(JSON.stringify(reply.memory))
    expect(readdirSync(join(root, child))).toEqual([])
  })

  it('bounds multiple large expert reports on the wire and recovers each original after the server closes', async () => {
    const tasks = ['cto', 'cpo', 'cfo'].map(role => ({
      ...expert(role, `${role} ${report}`), artifacts: [{ name: 'evidence', path: '../../untrusted.md' }],
    }))
    const { raw, memory, wire } = await deliver(decision(tasks), root)
    expect(Buffer.byteLength(raw)).toBeLessThan(Buffer.byteLength(JSON.stringify(memory)) / 10)
    expect(memory.tasks.map(t => t.output)).toEqual(tasks.map(t => t.text))
    for (const [index, task] of tasks.entries()) {
      const sent = wire.tasks[index]!
      const path = join(outputs, `${task.taskId}.md`)
      expect(sent).toMatchObject({
        taskId: task.taskId, artifacts: task.artifacts, outputTruncated: true, outputPath: path,
        outputBytes: Buffer.byteLength(task.text),
      })
      expect(sent.output).toContain('Opening finding')
      expect(sent.output).toContain('Final recommendation')
      expect(sent.output.isWellFormed()).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(task.text)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(memory.tasks[index]).not.toHaveProperty('outputPath')
    }
    expect(readdirSync(root)).toEqual([child])
  })

  it('keeps the inline boundary intact and only shortens UTF-8 that can round-trip', async () => {
    const boundary = 'a'.repeat(4096)
    const lossy = `${report}\ud800`
    const { wire } = await deliver(decision([
      expert('cto', boundary), expert('cpo', `${boundary}x`), expert('cfo', lossy),
    ]), root)
    expect(wire.tasks[0]?.output).toBe(boundary)
    expect(wire.tasks[1]?.outputPath).toBe(join(outputs, 'task-cpo.md'))
    expect(wire.tasks[2]?.output).toBe(lossy)
    expect(readdirSync(outputs)).toEqual(['task-cpo.md'])
  })

  it('reuses an identical private output without writing it again, but never trusts stale text', async () => {
    mkdirSync(outputs)
    const path = join(outputs, 'task-cto.md')
    writeFileSync(path, report, { mode: 0o400 })
    const before = statSync(path)
    const { wire } = await deliver(decision([expert('cto', report)]), root)
    expect(wire.tasks[0]?.outputPath).toBe(path)
    expect(statSync(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs })
    const stale = await deliver(decision([expert('cto', report.replace('Opening', 'Changed'))]), root)
    expect(stale.wire).toEqual(stale.memory)
    expect(readFileSync(path, 'utf8')).toBe(report)
  })

  it('keeps an individual task error intact even if the surrounding run reports success', async () => {
    const error = { code: 'AST_EXECUTOR_FAILED', message: 'retry' }
    const { wire } = await deliver(decision([{ ...expert('cto', report), error }]), root)
    expect(wire.tasks[0]).toMatchObject({ error, output: report })
    expect(readdirSync(join(root, child))).toEqual([])
  })

  it.each(['failed', 'cancelled'] as const)('retains the full %s result and error evidence', async status => {
    const error = { code: 'AST_EXECUTOR_FAILED', message: 'Details for recovery' }
    const { wire, memory } = await deliver(decision([expert('cto', report), { ...expert('cfo', report), status, error }], status), root)
    expect(wire).toEqual(memory)
    expect(wire).toMatchObject({ ok: false, passed: false, status, failure: error })
    expect(readdirSync(join(root, child))).toEqual([])
  })

  it.each(['approve', 'reject', 'pending'] as const)('preserves Governor %s and review evidence', async decisionType => {
    const input = decision([expert('cto', report), expert('governor', report)])
    const governor = { decision: decisionType, reviewer: 'governor', rationale: 'Evidence checked' }
    const { wire, memory, summary } = await deliver({ ...input, receipt: { ...input.receipt!, governor } }, root)
    expect(wire).toMatchObject({ ok: true, passed: decisionType === 'approve', receipt: memory.receipt, governor })
    expect(wire.tasks[1]).toEqual(memory.tasks[1])
    expect(summary).toContain(decisionType)
    if (decisionType !== 'approve') expect(wire).toEqual(memory)
  })

  it('falls back to full output without a trusted store or existing child run', async () => {
    const input = decision([expert('cto', report)])
    for (const runRoot of [undefined, join(project, 'missing'), project]) {
      const { wire, memory } = await deliver(input, runRoot)
      expect(wire).toEqual(memory)
    }
    expect(readdirSync(project)).toEqual(['.ast'])
  })

  it.each(['ancestor', 'root', 'child', 'directory', 'file', 'hardlink', 'blocked', 'bad-run', 'bad-task'])(
    'rejects unsafe destinations (%s) without losing output or touching other files', async kind => {
      const outside = join(project, 'outside')
      mkdirSync(outside)
      const target = join(outside, 'target')
      writeFileSync(target, report)
      const file = join(outputs, 'task-cto.md')
      const alias = join(project, 'alias')
      let runRoot = root
      if (kind === 'ancestor' || kind === 'root') {
        symlinkSync(kind === 'root' ? root : join(project, '.ast'), alias)
        runRoot = kind === 'root' ? alias : join(alias, 'runs')
      }
      if (kind === 'child') symlinkSync(outside, join(root, 'linked'))
      if (kind === 'directory') symlinkSync(outside, outputs)
      if (kind === 'blocked') writeFileSync(outputs, 'not a directory')
      if (kind === 'file' || kind === 'hardlink') {
        mkdirSync(outputs)
        if (kind === 'file') symlinkSync(target, file)
        else linkSync(target, file)
      }
      const task = expert('cto', report)
      const input = decision([kind === 'bad-task' ? { ...task, taskId: '../escape' } : task])
      const runId = kind === 'bad-run' ? '../../outside' : kind === 'child' ? 'linked' : child
      const { memory, wire } = await deliver({ ...input, runId }, runRoot)
      expect(wire).toEqual(memory)
      expect(readdirSync(outside)).toEqual(['target'])
      expect(readFileSync(target, 'utf8')).toBe(report)
    },
  )
})
