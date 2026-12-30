import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { buildAllowedSkills, listLocalSkillIds } from '../../packages/runtime-dsh/src/skill-provider.js'
import { createConductor, type Conductor } from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  new URL('../../packages/contracts/generated/runtime-manifest.json', import.meta.url), 'utf8',
)))
const draft = {
  action: 'create', topic: 'table-check', description: '核对表格去重结果时使用',
  steps: ['按编号分组', '保留最新记录'], pitfall: '整行去重会遗漏旧记录', verification: '核对唯一编号数和输出行数',
}
const dirs: string[] = []
const conductors: Conductor[] = []
afterEach(async () => {
  for (const conductor of conductors.splice(0)) await conductor.shutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function harness(interval = 1) {
  const workspace = mkdtempSync(join(tmpdir(), 'ast-learn-turn-'))
  dirs.push(workspace)
  const runtime = createFakeDshRuntime()
  const home = mkdtempSync(join(tmpdir(), 'ast-learn-home-'))
  dirs.push(home)
  runtime.setBehavior('pe', ({ emit }) => {
    emit({ type: 'tool', name: 'read', phase: 'start', input: { file: 'private-input' } })
    emit({ type: 'tool', name: 'read', phase: 'end', output: 'private-output' })
    emit({ type: 'tool', name: 'read', phase: 'end', output: 'checked' })
    emit({ type: 'usage', usage: { inputTokens: 12, outputTokens: 4 } })
    return { text: '按编号分组，取最新记录，核对通过。' }
  })
  const review = vi.fn(async (_request: { signal?: AbortSignal }) => draft as unknown)
  const conductor = createConductor({
    workspace, manifest, runRoot: join(workspace, 'runs'), executor: new MockExecutor(),
    chat: {
      dsh: { sessionFactory: runtime.factory, initProfile: false }, idleTtlMs: 0,
      skillLearning: { interval, home, env: {}, client: { completeStructured: async <T>(req: { signal?: AbortSignal | undefined }) =>
        await review(req.signal ? { ...req, signal: req.signal } : {}) as T } },
    },
  })
  conductors.push(conductor)
  const turn = (message = '核对去重结果', chatId = 'chat-learning') =>
    conductor.chatTurn({ chatId, message, workspace, agent: 'pe', model: 'test-model' }).result
  return { conductor, review, turn, workspace, runtime, home }
}

describe('chat procedural learning', () => {
  it('counts model iterations per chat, distills after delivery, registers and revises without leaking tool bodies', async () => {
    const { turn, workspace, review, conductor, runtime } = harness(2)
    let finish!: (draft: unknown) => void
    review.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = await turn('从编号分组开始')
    await turn('其他会话', 'chat-other')
    expect(review).not.toHaveBeenCalled()
    const second = await turn()
    expect(second.status).toBe('succeeded')
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce())
    const request = JSON.stringify(review.mock.calls[0])
    expect(request).toContain('test-model')
    expect(request).toContain('从编号分组开始')
    expect(request).not.toMatch(/private-input|private-output|其他会话/)
    expect(listLocalSkillIds(workspace)).toEqual([])
    finish(draft)
    await vi.waitFor(() => expect(listLocalSkillIds(workspace)).toEqual(['local:learned-table-check']))
    review.mockResolvedValueOnce({ ...draft, action: 'update', steps: [...draft.steps, '同一时间保留较大版本'] })
    await turn('比较同一时间的版本')
    const result = await turn()
    expect(result.agentSessions.pe).toBe(first.agentSessions.pe)
    expect(runtime.optionsLog.some((o) => o.resume)).toBe(true)
    await conductor.shutdown()
    expect(review).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(review.mock.calls[1])).toContain(draft.pitfall)
    expect(readFileSync(join(workspace, '.ast/skills/learned-table-check/SKILL.md'), 'utf8')).toContain('同一时间保留较大版本')
  })

  it('does not learn in read-only, disabled, sensitive, failed or tool-free turns', async () => {
    const { turn, review, conductor, runtime } = harness()
    await conductor.setPermissionMode('chat-learning', 'read-only')
    await turn()
    await conductor.setPermissionMode('chat-learning', 'workspace-write')
    await turn('联系 test@example.com')
    await turn('核查合同条款')
    runtime.setBehavior('pe', () => ({ text: '仅供参考' }))
    await turn()
    runtime.setBehavior('pe', ({ emit }) => {
      emit({ type: 'tool', name: 'read', phase: 'error', error: 'unavailable' })
      return { text: '无法验证' }
    })
    await turn()
    runtime.setBehavior('pe', () => { throw new Error('test failure') })
    await expect(turn()).rejects.toThrow()
    const disabled = harness(0)
    await disabled.turn()
    expect(disabled.review).not.toHaveBeenCalled()
    expect(review).not.toHaveBeenCalled()
  })

  it('exposes automatically learned skills only to the originating role in both provider and guard', async () => {
    const { turn, conductor, workspace } = harness()
    await turn()
    await conductor.shutdown()
    const { createPolicyEvaluator } = await import(new URL('../../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href)
    const policy = createPolicyEvaluator(manifest, { declaredTools: ['skill'], projectRoot: workspace })
    const wire = 'local-learned-table-check'
    for (const role of ['pe', 'ceo']) {
      const catalog = buildAllowedSkills({ manifest, role, projectRoot: workspace })
      expect(catalog.some((skill) => skill.name === wire)).toBe(role === 'pe')
      const result = policy.evaluateToolCall({ role, toolName: 'skill', args: { name: wire } })
      expect(result.decision).toBe(role === 'pe' ? 'allow' : 'deny')
    }
  })

  it('uses the actual dsh workspace when a switch precedes the first acquire', async () => {
    const { turn, conductor, workspace, runtime } = harness()
    const other = mkdtempSync(join(tmpdir(), 'ast-learn-other-'))
    dirs.push(other)
    await conductor.setWorkspace('chat-learning', other)
    await turn()
    expect(runtime.optionsLog[0]?.workspace).toBe(other)
    await conductor.shutdown()
    expect(listLocalSkillIds(workspace)).toEqual([])
    expect(listLocalSkillIds(other)).toEqual(['local:learned-table-check'])
  })

  it.each(['rewind', 'read-only', 'cwd'])('discards delayed model output after %s', async (action) => {
    const { turn, review, workspace, conductor } = harness()
    let release!: (value: unknown) => void
    review.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    await turn()
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce())
    if (action === 'rewind') await conductor.resetChat('chat-learning')
    else if (action === 'cwd') await conductor.setWorkspace('chat-learning', tmpdir())
    else await conductor.setPermissionMode('chat-learning', 'read-only')
    expect(review.mock.calls[0]![0].signal?.aborted).toBe(true)
    release(draft)
    await conductor.shutdown()
    expect(listLocalSkillIds(workspace)).toEqual([])
  })

  it.each(['success', 'failure', 'concurrent-edit', 'locked'])('only patches the successfully used manual skill: %s', async (kind) => {
    const { turn, conductor, runtime, workspace, review } = harness()
    const root = join(workspace, '.ast')
    const file = join(root, 'skills/manual/SKILL.md')
    const original = '---\nname: manual\ndescription: Check source rows\n---\n# Keep handwritten content intact\n'
    mkdirSync(join(root, 'skills/manual'), { recursive: true })
    writeFileSync(file, original)
    writeFileSync(join(root, 'skills.json'), JSON.stringify({ enabled: ['local:manual'],
      maintenance: { records: { 'local:manual': { pinned: kind === 'locked' } } } }))
    runtime.setBehavior('pe', ({ emit }) => {
      emit({ type: 'tool', name: 'skill', callId: 'one', phase: 'start', input: { name: 'local-manual' } })
      emit({ type: 'tool', name: 'skill', callId: 'one', phase: kind === 'failure' ? 'error' : 'end' })
      emit({ type: 'tool', name: 'read', phase: 'end' })
      return { text: '核对行数一致，验证通过。' }
    })
    review.mockImplementationOnce(async () => {
      if (kind === 'concurrent-edit') writeFileSync(file, 'manual edit')
      return { ...draft, action: 'patch', topic: 'hand-1' }
    })
    await turn()
    await conductor.shutdown()
    const after = readFileSync(file, 'utf8')
    expect(JSON.stringify(review.mock.calls)).not.toContain('Keep handwritten content intact')
    if (kind === 'success') {
      expect(after.startsWith(original)).toBe(true)
      expect(after).toContain('按编号分组')
      const history = join(root, 'skill-history/manual')
      expect(readFileSync(join(history, readdirSync(history)[0]!), 'utf8')).toBe(original)
    } else expect(after).toBe(kind === 'concurrent-edit' ? 'manual edit' : original)
  })

  it.each(['none', 'project', 'user', 'revoked'])('requires current personal consent for user Skill writes (%s)', async (scope) => {
    const { turn, review, conductor, workspace, runtime, home } = harness()
    const file = join(home, '.ast/skills/note/SKILL.md')
    mkdirSync(join(home, '.ast/skills/note'), { recursive: true })
    mkdirSync(join(workspace, '.ast'), { recursive: true })
    writeFileSync(file, '# private contents')
    writeFileSync(join(home, '.ast/skills.json'), '{"enabled":["local:note"]}')
    if (scope !== 'none') writeFileSync(join(scope === 'project' ? workspace : home, '.ast/config.json'), '{"learning":{"userAutoEdit":true}}')
    runtime.setBehavior('pe', ({ emit }) => {
      emit({ type: 'tool', name: 'skill', phase: 'start', input: { name: 'user-note' } })
      emit({ type: 'tool', name: 'skill', phase: 'end' })
      emit({ type: 'tool', name: 'read', phase: 'end' })
      return { text: '检查通过，按编号保留最新记录。' }
    })
    review.mockImplementationOnce(async () => {
      if (scope === 'revoked') writeFileSync(join(home, '.ast/config.json'), '{}')
      return { ...draft, action: 'patch', topic: 'hand-1' }
    })
    await turn()
    await conductor.shutdown()
    expect(review).toHaveBeenCalledOnce()
    expect(JSON.stringify(review.mock.calls)).not.toContain('private contents')
    expect(readFileSync(file, 'utf8').includes('按编号分组')).toBe(scope === 'user')
  })

  it('keeps a stable skill index before the changing evidence, excluding irrelevant full bodies', async () => {
    const { turn, review, conductor, workspace } = harness()
    const ids = ['local:learned-csv', 'local:learned-images']
    for (const id of ids) {
      const name = id.slice(6)
      const body = `---\nname: ${name}\ndescription: ${name === 'learned-csv' ? '核对去重结果' : '图片像素'}\n---\n${name === 'learned-csv' ? 'CSV 方法细节' : 'UNRELATED FULL BODY'}`
      for (const [dir, filename] of [['skills', 'SKILL.md'], ['skill-history', '00000001-run-abc.md']] as const) {
        const dest = join(workspace, '.ast', dir, name)
        mkdirSync(dest, { recursive: true })
        writeFileSync(join(dest, filename), body)
      }
    }
    writeFileSync(join(workspace, '.ast/skills.json'), JSON.stringify({ enabled: ids, learnedBy: Object.fromEntries(ids.map(id => [id, 'pe'])) }))
    review.mockResolvedValue({ action: 'skip' })
    await turn('核对去重结果 A')
    await turn('核对去重结果 B')
    await conductor.shutdown()
    const [a,b] = review.mock.calls.map((args) => JSON.parse(JSON.stringify(args[0])).messages[1].content as string)
    expect(a).toContain('图片像素')
    expect(a).toContain('CSV 方法细节')
    expect(a).not.toContain('UNRELATED FULL BODY')
    expect(a!.indexOf('图片像素')).toBeLessThan(a!.indexOf('核对去重结果 A'))
    expect(a!.split('"turns":')[0]).toEqual(b!.split('"turns":')[0])
  })

  it('caps previous instructions in a review rather than replaying eight full bodies', async () => {
    const { turn, review, conductor, workspace } = harness()
    const ids = Array.from({ length: 8 }, (_, i) => `local:learned-notes-${i}`)
    for (const id of ids) {
      const name = id.slice(6)
      const body = '测试记录'.repeat(1000)
      for (const [dir, filename] of [['skills', 'SKILL.md'], ['skill-history', '00000001-run-abc.md']] as const) {
        const dest = join(workspace, '.ast', dir, name)
        mkdirSync(dest, { recursive: true })
        writeFileSync(join(dest, filename), body)
      }
    }
    writeFileSync(join(workspace, '.ast/skills.json'), JSON.stringify({ enabled: ids, learnedBy: Object.fromEntries(ids.map(id => [id, 'pe'])) }))
    review.mockResolvedValueOnce({ action: 'skip' })
    await turn()
    await conductor.shutdown()
    const request = JSON.stringify(review.mock.calls[0])
    expect(request).toContain('测试记录')
    expect(request.length).toBeLessThan(9000)
  })

  it('uses tool completions without usage and does not treat a final unverified edit as a check', async () => {
    const { turn, review, conductor, runtime } = harness(2)
    runtime.setBehavior('pe', ({ emit }) => {
      emit({ type: 'tool', name: 'read', phase: 'end' })
      emit({ type: 'tool', name: 'edit', phase: 'end' })
      return { text: '没有复查' }
    })
    await turn()
    runtime.setBehavior('pe', ({ emit }) => {
      emit({ type: 'tool', name: 'skill', phase: 'start', input: { name: 'local-manual' } })
      emit({ type: 'tool', name: 'skill', phase: 'end' })
      emit({ type: 'tool', name: 'read', phase: 'end' })
      return { text: '复查通过' }
    })
    await turn()
    await conductor.shutdown()
    expect(review).toHaveBeenCalledOnce()
    expect(JSON.stringify(review.mock.calls[0])).toContain('local-manual')
    expect(JSON.stringify(review.mock.calls[0])).not.toContain('没有复查')
  })

  it('does not turn provider failure or no-op into a failed task or an empty skill', async () => {
    const { turn, review, workspace, conductor } = harness()
    review.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ action: 'skip' })
    expect((await turn()).status).toBe('succeeded')
    expect((await turn()).status).toBe('succeeded')
    await conductor.shutdown()
    expect(review).toHaveBeenCalledTimes(2)
    expect(listLocalSkillIds(workspace)).toEqual([])
  })
})
