import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DSH_EXPECTED_VERSION, PROFILE_NAME, initProfile, probeDsh } from '../../packages/runtime-dsh/src/profile.js'
import {
  DELEGATE_MCP_RESOURCE_TOOLS,
  DELEGATE_MCP_TOOLS,
  DELEGATE_MCP_TOOL_NAME,
} from '../../packages/runtime-dsh/src/delegate-mcp.js'
// The dsh plugin files are plain .mjs with no declaration build; load them via
// URL so strict TypeScript does not look for a .d.ts that dsh never needs.
const pluginModule: Record<string, any> = await import(
  new URL('../../packages/runtime-dsh/src/plugin.mjs', import.meta.url).href
)
const guardModule: Record<string, any> = await import(
  new URL('../../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href
)
const {
  DEFAULT_MANIFEST_PATH,
  ROLE_CONTEXT_NAME,
  ROLE_CONTEXT_ORDER,
  ROLE_SECTION_NAME,
  ROLE_SECTION_ORDER,
  apply,
  buildRolePrompt,
  createAstHooks,
  loadManifest,
  resolveRole,
  roleIdFromPreset,
} = pluginModule as {
  DEFAULT_MANIFEST_PATH: string
  ROLE_CONTEXT_NAME: string
  ROLE_CONTEXT_ORDER: number
  ROLE_SECTION_NAME: string
  ROLE_SECTION_ORDER: number
  apply: (ctx: any, config?: Record<string, any>) => any
  buildRolePrompt: (manifest: any, roleId: string, evaluator: any) => any
  createAstHooks: (options: Record<string, any>) => any
  loadManifest: (manifestPath?: string) => any
  resolveRole: (options: Record<string, any>) => string | null
  roleIdFromPreset: (presetId: unknown, manifest: unknown) => string | null
}
const { createPolicyEvaluator, evaluateToolCall } = guardModule as {
  createPolicyEvaluator: (manifest: any, options?: Record<string, any>) => any
  evaluateToolCall: (manifest: any, call: Record<string, any>, options?: Record<string, any>) => any
}

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-hooks-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const SECRET = 'SECRET_TOKEN_SHOULD_NOT_BE_LOGGED'

function skillBlock(required: string[], optional: string[] = [], harness_specific: string[] = [], recommended_external: string[] = []) {
  return { required, optional, harness_specific, recommended_external }
}

function makeManifest(overrides: Record<string, unknown> = {}) {
  const approvals = ['publish', 'deploy', 'payment', 'live-trade', 'delete']
  const policy = {
    schemaVersion: 1,
    preset: 'standard',
    humanApprovalRequired: approvals,
    maxDepth: 2,
    maxConcurrentChildren: 2,
    allowUndeclaredTools: false,
    presets: {
      standard: { humanApprovalRequired: approvals, maxDepth: 2, maxConcurrentChildren: 2, allowUndeclaredTools: false },
      strict: {
        humanApprovalRequired: [...approvals, 'external-message'],
        maxDepth: 2,
        maxConcurrentChildren: 1,
        allowUndeclaredTools: false,
      },
    },
    absoluteFloor: { humanApprovalRequired: approvals, maxDepth: 2, maxConcurrentChildren: 2, allowUndeclaredTools: false },
  }
  return {
    _generated: { header: 'GENERATED — do not edit by hand; regenerate with `pnpm sync:agi`', generator: 'ast-conductor/sync-agi', schemaVersion: 1 },
    schemaVersion: 1,
    contract: 'runtime-manifest',
    source: { repo: 'test', commit: '0'.repeat(40) },
    contract_hash: '0'.repeat(64),
    inventory: { roles: 3, skills: 6, managers: 1, specialists: 1, kits: 1 },
    roster: { count: 3, coordinator: 'ceo', ids: ['ceo', 'cto', 'governor'] },
    roles: [
      {
        id: 'ceo',
        name: 'CEO (Test)',
        focus: 'company direction',
        trigger: 'cross-functional decisions',
        outputs: ['decision memo'],
        boundary: 'does not replace domain owners',
        do_not_use_when: 'single-domain detail',
        skills: skillBlock(['competitive-analysis', 'shared-skill'], ['ceo-optional']),
        source_files: [{ path: 'agents/ceo/MEMORY.md', sha256: 'a'.repeat(64), bytes: 12 }],
      },
      {
        id: 'cto',
        name: 'CTO (Test)',
        focus: 'technical architecture',
        trigger: 'architecture decisions',
        outputs: ['design doc'],
        boundary: 'does not do product prioritization',
        do_not_use_when: 'pure marketing',
        skills: skillBlock(['shared-skill'], ['cto-only', 'not-indexed-skill']),
        source_files: [{ path: 'agents/cto/MEMORY.md', sha256: 'b'.repeat(64), bytes: 12 }],
      },
      {
        id: 'governor',
        name: 'Governor (Test)',
        focus: 'independent verification',
        trigger: 'high risk conclusions',
        outputs: ['gate decision'],
        boundary: 'does not implement',
        do_not_use_when: 'drafting deliverables',
        skills: skillBlock([]),
        source_files: [],
      },
    ],
    hierarchy: {
      coordinator: 'ceo',
      max_depth: 2,
      recommended_max_threads: 4,
      execution_policy: 'wave',
      managers: {
        cto: { max_concurrent_children: 2, routing_file: 'config/cto.json', role_refs: ['pe'], subagents: ['seo-specialist'] },
      },
    },
    intent: {},
    specialists: {},
    skills: [
      { id: 'competitive-analysis' },
      { id: 'shared-skill' },
      { id: 'ceo-optional' },
      { id: 'cto-only' },
      { id: 'seo-skill' },
      { id: 'unused-skill' },
    ],
    kits: [],
    taxonomy: {},
    policy,
    sources: { policy_hash: 'f'.repeat(64) },
    ...overrides,
  }
}

function writeManifest(dir: string, manifest: unknown = makeManifest()): string {
  const path = join(dir, 'runtime-manifest.json')
  writeFileSync(path, JSON.stringify(manifest), 'utf8')
  return path
}

function applyForTest(ctx: any, config: Record<string, any> = {}) {
  const { manifest, ...rest } = config
  if (manifest === undefined) return apply(ctx, rest)
  const dir = tempRoot('ast-hooks-manifest-')
  const manifestPath = writeManifest(dir, manifest)
  return apply(ctx, { ...rest, manifestPath })
}

interface RecordingPrompt {
  sections: Array<Record<string, unknown>>
  contexts: Array<Record<string, unknown>>
  section(definition: Record<string, unknown>): () => void
  context(definition: Record<string, unknown>): () => void
}

function recordingPrompt(): RecordingPrompt {
  const sections: Array<Record<string, unknown>> = []
  const contexts: Array<Record<string, unknown>> = []
  return {
    sections,
    contexts,
    section(definition) {
      sections.push(definition)
      return () => {}
    },
    context(definition) {
      contexts.push(definition)
      return () => {}
    },
  }
}

interface FakeHostOptions {
  presetByAgentCtx?: Map<object, string>
  presetForSession?: (session: unknown) => unknown
}

function createFakeHost(options: FakeHostOptions = {}) {
  const presetByAgentCtx = options.presetByAgentCtx ?? new Map<object, string>()
  const { presetForSession } = options
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  const hostPrompt = recordingPrompt()
  const agentPrompts = new Map<string, RecordingPrompt>()
  const agentCtxs = new Map<string, { systemPrompt: RecordingPrompt }>()
  const ctx = {
    systemPrompt: hostPrompt,
    on(event: string, handler: (...args: any[]) => any) {
      const existing = handlers.get(event) ?? []
      existing.push(handler)
      handlers.set(event, existing)
      return () => {}
    },
    get(service: string) {
      if (service === 'systemPrompt') return hostPrompt
      if (service === 'agentPresets') {
        return {
          composedPreset: (agentCtx: object) => presetByAgentCtx.get(agentCtx),
          presetForSession: (session: unknown) =>
            presetForSession === undefined ? undefined : presetForSession(session),
        }
      }
      return undefined
    },
    async emit(event: string, ...args: any[]) {
      const results: unknown[] = []
      for (const handler of handlers.get(event) ?? []) results.push(await handler(...args))
      return results
    },
    handlers,
  }
  function makeAgent(id: string, presetId?: string) {
    const prompt = recordingPrompt()
    const agentCtx = { systemPrompt: prompt }
    agentPrompts.set(id, prompt)
    agentCtxs.set(id, agentCtx)
    if (presetId !== undefined) presetByAgentCtx.set(agentCtx, presetId)
    return {
      id,
      session: { id },
      ctx: agentCtx,
    }
  }
  const nextCalls: string[] = []
  const next = async (label = 'default') => {
    nextCalls.push(label)
    return { kind: 'allow', label }
  }
  return { ctx, hostPrompt, agentPrompts, makeAgent, next, nextCalls }
}

const silent = () => {}

describe('AST host prompt injection (T3.4)', () => {
  it('registers scoped stable section and dynamic context with role identity, boundary, skills and memory reference', async () => {
    const host = createFakeHost()
    const manifest = makeManifest()
    const hooks = applyForTest(host.ctx, { manifest, declaredTools: ['skill', 'subagent', 'echo'] })
    const agent = host.makeAgent('agent-ceo', 'ast-ceo')
    await host.ctx.emit('agent/created', { agent, source: 'startup' })

    // Scope isolation: role contributions live on agent.ctx, not the host registry.
    expect(host.hostPrompt.sections).toHaveLength(0)
    expect(host.hostPrompt.contexts).toHaveLength(0)
    const prompt = host.agentPrompts.get('agent-ceo')
    expect(prompt).toBeDefined()
    expect(prompt?.sections).toHaveLength(1)
    expect(prompt?.contexts).toHaveLength(1)

    const section = prompt?.sections[0]
    expect(section?.name).toBe(ROLE_SECTION_NAME)
    expect(section?.order).toBe(ROLE_SECTION_ORDER)
    expect(section?.interpolate).toBe(false)
    expect(section?.text).toContain('CEO (Test)')
    expect(section?.text).toContain('role: ceo')
    expect(section?.text).toContain('does not replace domain owners')
    expect(section?.text).toContain('competitive-analysis')
    expect(section?.text).toContain('shared-skill')
    expect(section?.text).not.toContain('cto-only')
    expect(section?.text).toContain('记忆引用（只读）')
    expect(section?.text).toContain('agents/ceo/MEMORY.md')
    expect(section?.text).toContain('sha256=')

    const context = prompt?.contexts[0]
    expect(context?.name).toBe(ROLE_CONTEXT_NAME)
    expect(context?.order).toBe(ROLE_CONTEXT_ORDER)
    expect(context?.interpolate).toBe(false)
    expect(context?.text).toContain('role=ceo')
    expect(context?.text).toContain('publish, deploy, payment, live-trade, delete')
    expect(context?.text).toContain('echo')
    expect(context?.text).not.toContain('委派白名单')
    // Team cognition lives in the cached stable section; callable markers come
    // from the shared delegation policy (coordinator -> CEO ast_delegate note).
    expect(section?.text).toContain('### A. 核心团队（3 个角色）')
    expect(section?.text).toContain(
      'cto | CTO (Test) | technical architecture | does not do product prioritization | pure marketing',
    )
    expect(section?.text).toContain('### C. 其他角色的下属专家（共 0 位')
    expect(section?.text).toContain('### D. 我能直接调用谁')
    expect(section?.text).toContain('[可调用：通过 ast_delegate 调用] cto')
    expect(section?.text).toContain('[可调用：通过 ast_delegate 调用] governor')
    expect(section?.text).toContain('可直接调用（2）: cto, governor')
    expect(ROLE_SECTION_ORDER).toBeLessThan(ROLE_CONTEXT_ORDER)
    expect(hooks.evidence.snapshot().some((entry: any) => entry.type === 'prompt-registered' && entry.role === 'ceo')).toBe(true)
  })

  it('keeps sibling agents isolated by scope', async () => {
    const host = createFakeHost()
    const manifest = makeManifest()
    applyForTest(host.ctx, { manifest, declaredTools: ['skill'] })
    const ceo = host.makeAgent('agent-ceo', 'ast-ceo')
    const cto = host.makeAgent('agent-cto', 'ast-cto')
    await host.ctx.emit('agent/created', { agent: ceo, source: 'startup' })
    await host.ctx.emit('agent/created', { agent: cto, source: 'startup' })

    const ceoText = String(host.agentPrompts.get('agent-ceo')?.sections[0]?.text)
    const ctoText = String(host.agentPrompts.get('agent-cto')?.sections[0]?.text)
    expect(ceoText).toContain('competitive-analysis')
    expect(ceoText).not.toContain('cto-only')
    expect(ctoText).toContain('cto-only')
    expect(ctoText).not.toContain('competitive-analysis')
  })

  it('resolves the role from config, preset service, and AST_ROLE fallback', () => {
    const manifest = makeManifest()
    expect(resolveRole({ agent: { id: 'a', ctx: {} }, ctx: undefined, config: { role: 'cto' }, manifest })).toBe('cto')

    const agentCtx = {}
    const presetCtx = {
      get(service: string) {
        return service === 'agentPresets'
          ? { composedPreset: (value: unknown) => (value === agentCtx ? 'ast-governor' : undefined) }
          : undefined
      },
    }
    expect(resolveRole({ agent: { id: 'b', ctx: agentCtx }, ctx: presetCtx, manifest })).toBe('governor')
    expect(resolveRole({ agent: { id: 'c', ctx: {} }, ctx: undefined, manifest, env: { AST_ROLE: 'cto' } })).toBe('cto')
    expect(resolveRole({ agent: { id: 'd', ctx: {} }, ctx: undefined, manifest, env: {} })).toBeNull()
  })

  it('builds a role prompt from the real generated manifest', () => {
    const manifest = loadManifest(DEFAULT_MANIFEST_PATH)
    const evaluator = createPolicyEvaluator(manifest, { declaredTools: ['skill', 'subagent'] })
    const prompt = buildRolePrompt(manifest, 'ceo', evaluator)
    expect(prompt.stable).toContain('CEO (Elon Musk)')
    expect(prompt.allowedSkills).toContain('competitive-analysis')
    expect(prompt.stable).toContain('agents/ceo/MEMORY.md')
    expect(prompt.dynamic).toContain('publish, deploy, payment, live-trade')
    // Coordinator declared tools include the ast_delegate MCP surface; others do not.
    expect(prompt.dynamic).toContain(DELEGATE_MCP_TOOL_NAME)
    expect(prompt.dynamic).toContain('list_mcp_resources')
    const ctoPrompt = buildRolePrompt(manifest, 'cto', evaluator)
    expect(ctoPrompt.dynamic).not.toContain(DELEGATE_MCP_TOOL_NAME)
    expect(ctoPrompt.dynamic).not.toContain('list_mcp_resources')
  })

  it('resolves and registers a specialist preset prompt without AST_UNKNOWN_ROLE', async () => {
    const manifest = loadManifest(DEFAULT_MANIFEST_PATH)
    expect(roleIdFromPreset('ast-frontend-developer', manifest)).toBe('frontend-developer')
    expect(roleIdFromPreset('frontend-developer', manifest)).toBe('frontend-developer')
    expect(roleIdFromPreset('ast-not-a-role', manifest)).toBeNull()
    expect(
      resolveRole({ agent: { id: 'a', ctx: {} }, ctx: undefined, config: {}, manifest, env: {} }),
    ).toBeNull()
    expect(resolveRole({
      agent: { id: 'b', ctx: {} },
      ctx: undefined,
      manifest,
      env: { AST_ROLE: 'ast-frontend-developer' },
    })).toBe('frontend-developer')

    const evaluator = createPolicyEvaluator(manifest, { declaredTools: ['skill', 'subagent'] })
    const prompt = buildRolePrompt(manifest, 'frontend-developer', evaluator)
    expect(prompt.role.id).toBe('frontend-developer')
    expect(prompt.stable).toContain('# AST 角色边界（frontend-developer）')
    expect(prompt.stable).toContain('身份: 前端开发者（role: frontend-developer）')
    expect(prompt.stable).toContain('boundary: ')
    expect(prompt.stable).toContain('### A. 核心团队（14 个角色）')
    expect(prompt.stable).toContain('### D. 我能直接调用谁')
    expect(prompt.stable).toContain('本角色没有委派调用权')
    expect(prompt.allowedSkills).toEqual([])
    expect(prompt.dynamic).toContain('委派深度上限: 0')

    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifest, declaredTools: ['skill', 'subagent'] })
    const agent = host.makeAgent('agent-fe', 'ast-frontend-developer')
    await host.ctx.emit('agent/created', { agent, source: 'startup' })
    const sections = host.agentPrompts.get('agent-fe')?.sections ?? []
    expect(sections).toHaveLength(1)
    expect(String(sections[0]?.text)).toContain('AST 角色边界（frontend-developer）')
    expect(String(sections[0]?.text)).toContain('团队认知')
    expect(
      hooks.evidence.snapshot().some(
        (entry: any) => entry.type === 'prompt-registered' && entry.role === 'frontend-developer',
      ),
    ).toBe(true)
    expect(
      hooks.evidence.snapshot().some(
        (entry: any) => entry.type === 'hook-error' && entry.code === 'AST_UNKNOWN_ROLE',
      ),
    ).toBe(false)

    const preStep = host.ctx.handlers.get('agent/pre-step')?.[0]!
    let nextCalls = 0
    await preStep({ agent, messages: [], turn: 1, step: 1 }, async () => {
      nextCalls += 1
      return { kind: 'enter', messages: [] }
    })
    expect(nextCalls).toBe(1)
  })
})

describe('tools/pre-execute guard', () => {
  function setup(options: { presetId?: string; manifest?: any; declaredTools?: string[] | Record<string, string[]> } = {}) {
    const host = createFakeHost()
    const manifest = options.manifest ?? makeManifest()
    const hooks = applyForTest(host.ctx, {
      manifest,
      declaredTools: options.declaredTools ?? ['skill', 'subagent', 'echo', 'deploy', 'delete', 'publish_site', 'payment.create'],
    })
    const agent = host.makeAgent('agent-1', options.presetId ?? 'ast-ceo')
    host.ctx.emit('agent/created', { agent, source: 'startup' })
    const preExecute = async (exec: Record<string, unknown>) => {
      let nextCalled = false
      const handlers = host.ctx.handlers.get('tools/pre-execute') ?? []
      expect(handlers).toHaveLength(1)
      const result = await handlers[0]!(
        { agent, callId: 'call-1', ...exec },
        async () => {
          nextCalled = true
          return { kind: 'allow' }
        },
      )
      return { result, nextCalled }
    }
    return { host, hooks, agent, preExecute }
  }

  it('allows whitelisted skills and calls next', async () => {
    const { preExecute, hooks } = setup()
    const { result, nextCalled } = await preExecute({ name: 'skill', arguments: { name: 'competitive-analysis' } })
    expect(result).toEqual({ kind: 'allow' })
    expect(nextCalled).toBe(true)
    const decisions = hooks.evidence.snapshot().filter((entry: any) => entry.type === 'tool-decision')
    expect(decisions.at(-1)).toMatchObject({
      decision: 'allow',
      role: 'ceo',
      toolName: 'skill',
      target: 'competitive-analysis',
    })
  })

  it('denies unauthorised skills with AST_SKILL_NOT_ALLOWED and does not call next', async () => {
    const { preExecute, hooks } = setup()
    const { result, nextCalled } = await preExecute({ name: 'skill', arguments: { name: 'cto-only' } })
    expect(nextCalled).toBe(false)
    expect(result).toMatchObject({
      kind: 'deny',
      info: { name: 'AstPolicyGuard', code: 'AST_SKILL_NOT_ALLOWED' },
    })
    expect(String(result.reason)).toContain('AST_SKILL_NOT_ALLOWED')
    expect(hooks.evidence.snapshot().at(-1)).toMatchObject({
      type: 'tool-decision',
      decision: 'deny',
      code: 'AST_SKILL_NOT_ALLOWED',
      target: 'cto-only',
    })
  })

  it('denies skills absent from the manifest skill index with AST_SKILL_MISSING', async () => {
    const { preExecute } = setup({ presetId: 'ast-cto' })
    const { result, nextCalled } = await preExecute({ name: 'skill', arguments: { name: 'not-indexed-skill' } })
    expect(nextCalled).toBe(false)
    expect(result.info.code).toBe('AST_SKILL_MISSING')
  })

  it('denies undeclared tools (fail closed) and allows declared tools', async () => {
    const { preExecute } = setup()
    const denied = await preExecute({ name: 'mystery_tool', arguments: {} })
    expect(denied.nextCalled).toBe(false)
    expect(denied.result).toMatchObject({ kind: 'deny', info: { code: 'AST_POLICY_DENIED' } })

    const allowed = await preExecute({ name: 'echo', arguments: { text: 'ok' } })
    expect(allowed.nextCalled).toBe(true)
    expect(allowed.result).toEqual({ kind: 'allow' })
  })

  it('enforces the hierarchy subagent whitelist and fails closed on missing targets', async () => {
    const ceo = setup({ presetId: 'ast-ceo' })
    const ceoToCto = await ceo.preExecute({ name: 'subagent', arguments: { agent_preset: 'ast-cto', prompt: 'x' } })
    expect(ceoToCto.nextCalled).toBe(true)

    const ceoToSelf = await ceo.preExecute({ name: 'subagent', arguments: { agent_preset: 'ast-ceo', prompt: 'x' } })
    expect(ceoToSelf.nextCalled).toBe(false)
    expect(ceoToSelf.result.info.code).toBe('AST_DELEGATION_FORBIDDEN')

    const cto = setup({ presetId: 'ast-cto' })
    const ctoAllowed = await cto.preExecute({ name: 'subagent', arguments: { agent_preset: 'ast-seo-specialist', prompt: 'x' } })
    expect(ctoAllowed.nextCalled).toBe(true)

    const ctoToCeo = await cto.preExecute({ name: 'subagent', arguments: { agent_preset: 'ast-ceo', prompt: 'x' } })
    expect(ctoToCeo.result.info.code).toBe('AST_DELEGATION_FORBIDDEN')

    const ctoMissingTarget = await cto.preExecute({ name: 'subagent', arguments: { prompt: 'x' } })
    expect(ctoMissingTarget.nextCalled).toBe(false)
    expect(ctoMissingTarget.result.info.code).toBe('AST_POLICY_DENIED')

    const governor = setup({ presetId: 'ast-governor' })
    const governorDelegates = await governor.preExecute({ name: 'subagent', arguments: { agent_preset: 'ast-cto', prompt: 'x' } })
    expect(governorDelegates.result.info.code).toBe('AST_DELEGATION_FORBIDDEN')
  })

  it('asks for human approval on irreversible actions and never allows them directly', async () => {
    const { preExecute, hooks } = setup()
    const deploy = await preExecute({ name: 'deploy', arguments: { target: 'prod' } })
    expect(deploy.nextCalled).toBe(false)
    expect(deploy.result).toMatchObject({ kind: 'ask' })
    expect(String(deploy.result.reason)).toContain('AST_APPROVAL_REQUIRED')
    expect(String(deploy.result.displayReason)).toContain('deploy')

    const payment = await preExecute({ name: 'payment.create', arguments: {} })
    expect(payment.nextCalled).toBe(false)
    expect(payment.result.kind).toBe('ask')

    const deleteTool = await preExecute({ name: 'delete', arguments: {} })
    expect(deleteTool.nextCalled).toBe(false)
    expect(deleteTool.result.kind).toBe('ask')

    const decisions = hooks.evidence.snapshot().filter((entry: any) => entry.type === 'tool-decision' && entry.decision === 'ask')
    expect(decisions.length).toBe(3)
    // Without an approval bridge dsh converts `ask` to APPROVAL_UNAVAILABLE
    // (fail-closed); the guard itself must never downgrade ask to allow.
    expect(decisions.every((entry: any) => entry.code === 'AST_APPROVAL_REQUIRED')).toBe(true)
  })

  it('keeps denials ahead of approvals (unauthorised irreversible calls cannot be approved)', async () => {
    const { preExecute } = setup({ declaredTools: ['skill'] })
    const { result, nextCalled } = await preExecute({ name: 'deploy', arguments: {} })
    expect(nextCalled).toBe(false)
    expect(result.kind).toBe('deny')
    expect(result.info.code).toBe('AST_POLICY_DENIED')
  })

  it('fails closed on unresolved roles, malformed calls, and evaluation errors', async () => {
    const host = createFakeHost()
    applyForTest(host.ctx, { manifest: makeManifest(), declaredTools: ['skill'] })
    const unknownAgent = host.makeAgent('unknown-agent')
    const handler = host.ctx.handlers.get('tools/pre-execute')?.[0]
    const unknown = await handler!({ agent: unknownAgent, name: 'skill', arguments: { name: 'shared-skill' } }, silent)
    expect(unknown).toMatchObject({ kind: 'deny', info: { code: 'AST_UNKNOWN_ROLE' } })

    const malformed = await handler!({ agent: host.makeAgent('a2', 'ast-ceo'), name: 'echo', arguments: 'not-an-object' }, silent)
    expect(malformed).toMatchObject({ kind: 'deny', info: { code: 'AST_POLICY_DENIED' } })

    const poisonArgs = new Proxy({}, {
      ownKeys() {
        throw new Error('poisoned arguments')
      },
    })
    const errored = await handler!({ agent: host.makeAgent('a3', 'ast-ceo'), name: 'echo', arguments: poisonArgs }, silent)
    expect(errored).toMatchObject({ kind: 'deny', info: { code: 'AST_POLICY_DENIED' } })
  })

  it('allows coordinator ast_delegate MCP tools and keeps every other role denied', async () => {
    const realManifest = loadManifest(DEFAULT_MANIFEST_PATH)
    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifest: realManifest, declaredTools: ['skill', 'subagent'] })
    const ceoAgent = host.makeAgent('agent-ceo-mcp', 'ast-ceo')
    const ctoAgent = host.makeAgent('agent-cto-mcp', 'ast-cto')
    host.ctx.emit('agent/created', { agent: ceoAgent, source: 'startup' })
    host.ctx.emit('agent/created', { agent: ctoAgent, source: 'startup' })
    const handler = host.ctx.handlers.get('tools/pre-execute')?.[0]
    expect(handler).toBeDefined()
    const call = async (agent: any, name: string) => {
      let nextCalled = false
      const result = await handler!(
        {
          agent,
          callId: `call-${name}`,
          name,
          arguments: { brief: 'design a rate-limit API', primary: 'cto', supporting: [] },
        },
        async () => {
          nextCalled = true
          return { kind: 'allow' }
        },
      )
      return { result, nextCalled }
    }

    for (const toolName of [DELEGATE_MCP_TOOL_NAME, ...DELEGATE_MCP_RESOURCE_TOOLS]) {
      const ceo = await call(ceoAgent, toolName)
      expect(ceo.nextCalled, `ceo ${toolName}`).toBe(true)
      expect(ceo.result).toEqual({ kind: 'allow' })
      const cto = await call(ctoAgent, toolName)
      expect(cto.nextCalled, `cto ${toolName}`).toBe(false)
      expect(cto.result).toMatchObject({ kind: 'deny', info: { code: 'AST_POLICY_DENIED' } })
    }
    expect(hooks.evaluator.declaredToolsFor('ceo')).toEqual(
      expect.arrayContaining(['skill', 'subagent', ...DELEGATE_MCP_TOOLS]),
    )
    expect(hooks.evaluator.declaredToolsFor('cto')).not.toEqual(
      expect.arrayContaining([DELEGATE_MCP_TOOL_NAME]),
    )

    // Pure evaluator: brief text containing approval words must not turn the
    // delegation call into an approval prompt; non-coordinators stay denied even
    // if a config declares the name globally.
    const evaluator = createPolicyEvaluator(realManifest, { declaredTools: ['skill', 'subagent'] })
    expect(
      evaluator.evaluateToolCall({
        role: 'ceo',
        toolName: DELEGATE_MCP_TOOL_NAME,
        args: { brief: 'deploy payment delete', primary: 'cto' },
      }).decision,
    ).toBe('allow')
    expect(evaluator.evaluateToolCall({ role: 'cto', toolName: DELEGATE_MCP_TOOL_NAME, args: {} })).toMatchObject({
      decision: 'deny',
      code: 'AST_POLICY_DENIED',
    })
    const misconfigured = createPolicyEvaluator(realManifest, {
      declaredTools: ['skill', DELEGATE_MCP_TOOL_NAME],
    })
    expect(
      misconfigured.evaluateToolCall({ role: 'cto', toolName: DELEGATE_MCP_TOOL_NAME, args: {} }).decision,
    ).toBe('deny')
    expect(
      misconfigured.evaluateToolCall({ role: 'ceo', toolName: DELEGATE_MCP_TOOL_NAME, args: {} }).decision,
    ).toBe('allow')
  })

  it('matches contracts policy for the real manifest', () => {
    const manifest = loadManifest(DEFAULT_MANIFEST_PATH)
    const options = { declaredTools: ['skill', 'subagent', 'deploy'] }
    expect(evaluateToolCall(manifest, { role: 'ceo', toolName: 'skill', args: { name: 'competitive-analysis' } }, options).decision).toBe('allow')
    const denied = evaluateToolCall(manifest, { role: 'ceo', toolName: 'skill', args: { name: '5minbtc' } }, options)
    expect(denied).toMatchObject({ decision: 'deny', code: 'AST_SKILL_NOT_ALLOWED' })
    const delegation = evaluateToolCall(manifest, { role: 'governor', toolName: 'subagent', args: { agent_preset: 'ast-ceo' } }, options)
    expect(delegation).toMatchObject({ decision: 'deny', code: 'AST_DELEGATION_FORBIDDEN' })
    const approval = evaluateToolCall(manifest, { role: 'ceo', toolName: 'deploy', args: {} }, options)
    expect(approval).toMatchObject({ decision: 'ask', code: 'AST_APPROVAL_REQUIRED' })
  })

  it('treats specialist ids as known roles with empty skills and leaf delegation semantics', () => {
    const manifest = loadManifest(DEFAULT_MANIFEST_PATH)
    const evaluator = createPolicyEvaluator(manifest, { declaredTools: ['skill', 'subagent', 'echo', 'deploy'] })

    // Known role, but no skills: skill calls fail as not-allowed rather than unknown-role.
    expect(evaluator.evaluateToolCall({
      role: 'frontend-developer',
      toolName: 'skill',
      args: { name: 'competitive-analysis' },
    })).toMatchObject({ decision: 'deny', code: 'AST_SKILL_NOT_ALLOWED' })
    expect(evaluator.evaluate({
      role: 'frontend-developer',
      action: 'skill',
      skillId: 'competitive-analysis',
    })).toMatchObject({ decision: 'deny', code: 'AST_SKILL_NOT_ALLOWED' })
    expect(evaluator.allowedSkillsFor('frontend-developer')).toEqual([])
    expect(evaluator.evaluateToolCall({ role: 'wizard', toolName: 'echo', args: {} })).toMatchObject({
      decision: 'deny',
      code: 'AST_UNKNOWN_ROLE',
    })

    // Generic declaredTools / approval paths keep working for specialists.
    expect(evaluator.evaluateToolCall({ role: 'frontend-developer', toolName: 'echo', args: {} }).decision).toBe('allow')
    expect(evaluator.evaluateToolCall({ role: 'frontend-developer', toolName: 'deploy', args: {} })).toMatchObject({
      decision: 'ask',
      code: 'AST_APPROVAL_REQUIRED',
    })
    expect(evaluator.evaluateToolCall({ role: 'frontend-developer', toolName: 'mystery', args: {} })).toMatchObject({
      decision: 'deny',
      code: 'AST_POLICY_DENIED',
    })

    // Manager -> specialist is allowed; leaf/specialist/coordinator paths are not.
    expect(evaluator.evaluateToolCall({
      role: 'cto',
      toolName: 'subagent',
      args: { agent_preset: 'ast-frontend-developer' },
    }).decision).toBe('allow')
    expect(evaluator.evaluate({
      role: 'cto',
      action: 'subagent',
      subagentId: 'frontend-developer',
    }).decision).toBe('allow')
    for (const call of [
      { role: 'pe', toolName: 'subagent', args: { agent_preset: 'ast-frontend-developer' } },
      { role: 'governor', toolName: 'subagent', args: { agent_preset: 'ast-frontend-developer' } },
      { role: 'frontend-developer', toolName: 'subagent', args: { agent_preset: 'ast-pe' } },
      { role: 'ceo', toolName: 'subagent', args: { agent_preset: 'ast-frontend-developer' } },
    ]) {
      expect(evaluator.evaluateToolCall(call), `${call.role} -> ${String(call.args.agent_preset)}`).toMatchObject({
        decision: 'deny',
        code: 'AST_DELEGATION_FORBIDDEN',
      })
    }
    expect(evaluator.evaluate({
      role: 'ceo',
      action: 'subagent',
      subagentId: 'frontend-developer',
    })).toMatchObject({ decision: 'deny', code: 'AST_DELEGATION_FORBIDDEN' })
    expect(evaluator.evaluate({
      role: 'frontend-developer',
      action: 'subagent',
      subagentId: 'pe',
    })).toMatchObject({ decision: 'deny', code: 'AST_DELEGATION_FORBIDDEN' })
  })
})

describe('agent/pre-step validation', () => {
  it('passes valid payloads through and fails loud on unknown roles or malformed messages', async () => {
    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifest: makeManifest(), declaredTools: ['skill'] })
    const preStep = host.ctx.handlers.get('agent/pre-step')?.[0]!
    const agent = host.makeAgent('a1', 'ast-ceo')

    let nextCalls = 0
    const decision = await preStep(
      { agent, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], turn: 1, step: 1 },
      async () => {
        nextCalls += 1
        return { kind: 'enter', messages: [] }
      },
    )
    expect(nextCalls).toBe(1)
    expect(decision.kind).toBe('enter')

    const unknownAgent = host.makeAgent('unknown')
    await expect(preStep({ agent: unknownAgent, messages: [] }, async () => ({ kind: 'enter', messages: [] })))
      .rejects.toMatchObject({ code: 'AST_UNKNOWN_ROLE' })

    await expect(preStep({ agent, messages: 'bad' }, async () => ({ kind: 'enter', messages: [] })))
      .rejects.toMatchObject({ code: 'AST_POLICY_DENIED' })
    expect(hooks.evidence.snapshot().some((entry: any) => entry.type === 'hook-error' && entry.code === 'AST_UNKNOWN_ROLE')).toBe(true)
  })
})

describe('post-execute and turn-stopping evidence', () => {
  it('records post-execute results without modifying them or leaking content', async () => {
    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifest: makeManifest(), declaredTools: ['skill'] })
    const agent = host.makeAgent('a1', 'ast-ceo')
    host.ctx.emit('agent/created', { agent, source: 'startup' })
    const postExecute = host.ctx.handlers.get('tools/post-execute')?.[0]!
    const result = {
      isError: true,
      content: [{ type: 'text', text: `failure ${SECRET}` }],
      error: { info: { code: 'AST_POLICY_DENIED' } },
    }
    let nextResult: unknown
    const seed = { kind: 'accept' }
    const returned = await postExecute(
      { agent, name: 'skill', callId: 'c1', arguments: { name: 'cto-only' } },
      result,
      async () => {
        nextResult = seed
        return seed
      },
    )
    expect(returned).toBe(seed)
    expect(nextResult).toBe(seed)
    expect(result.content[0]?.text).toContain(SECRET)

    const snapshot = hooks.evidence.snapshot()
    const recorded = snapshot.find((entry: any) => entry.type === 'tool-result')
    expect(recorded).toMatchObject({
      agentId: 'a1',
      role: 'ceo',
      toolName: 'skill',
      callId: 'c1',
      isError: true,
      errorCode: 'AST_POLICY_DENIED',
    })
    expect(recorded?.contentDigest).toMatchObject({
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      bytes: expect.any(Number),
    })
    expect(JSON.stringify(snapshot)).not.toContain(SECRET)
  })

  it('records turn-stopping evidence without blocking and tolerates collector failures', async () => {
    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifest: makeManifest(), declaredTools: ['skill'] })
    const agent = host.makeAgent('a1', 'ast-cto')
    host.ctx.emit('agent/created', { agent, source: 'startup' })
    const turnStopping = host.ctx.handlers.get('agent/turn-stopping')?.[0]!
    const returned = await turnStopping({ agent, turn: 3 })
    expect(returned).toBeUndefined()
    expect(hooks.evidence.snapshot().at(-1)).toMatchObject({
      type: 'turn-stopping',
      agentId: 'a1',
      role: 'cto',
      turn: 3,
    })

    const brokenHost = createFakeHost()
    const broken = applyForTest(brokenHost.ctx, {
      manifest: makeManifest(),
      declaredTools: ['skill'],
      onAudit() {
        throw new Error('audit sink down')
      },
    })
    const brokenAgent = brokenHost.makeAgent('a2', 'ast-cto')
    await expect(brokenHost.ctx.handlers.get('agent/turn-stopping')?.[0]!({ agent: brokenAgent, turn: 1 }))
      .resolves.toBeUndefined()
    expect(broken.evidence.size).toBe(1)
  })

  it('is constructible directly for pure handler tests', async () => {
    const hooks = createAstHooks({ manifest: makeManifest(), config: { role: 'ceo', declaredTools: ['skill'] }, ctx: undefined })
    const first = await hooks.onPreExecute(
      { agent: { id: 'x', ctx: {} }, name: 'skill', arguments: { name: 'shared-skill' } },
      async () => ({ kind: 'allow' }),
    )
    expect(first).toEqual({ kind: 'allow' })
    expect(hooks.evidence.snapshot()).toHaveLength(1)
  })
})

describe('manifest and configuration fail loud', () => {
  it('throws AST_MANIFEST_INVALID for missing or corrupt manifest files', () => {
    const root = tempRoot()
    expect(() => loadManifest(join(root, 'missing.json'))).toThrow(/AST_MANIFEST_INVALID/)
    const corrupt = join(root, 'corrupt.json')
    writeFileSync(corrupt, '{not json', 'utf8')
    expect(() => loadManifest(corrupt)).toThrow(/AST_MANIFEST_INVALID/)
    const host = createFakeHost()
    expect(() => applyForTest(host.ctx, { manifestPath: join(root, 'missing.json') })).toThrow(/AST_MANIFEST_INVALID/)
  })

  it('rejects a manifest policy that loosens the undeclared-tools floor', () => {
    const manifest = makeManifest()
    manifest.policy.allowUndeclaredTools = true
    expect(() => createPolicyEvaluator(manifest)).toThrow(/cannot allow undeclared tools/)
  })

  it('loads from AST_MANIFEST_PATH and config.manifestPath', () => {
    const root = tempRoot()
    const manifestPath = writeManifest(root)
    const host = createFakeHost()
    const hooks = applyForTest(host.ctx, { manifestPath, declaredTools: ['skill'] })
    expect(hooks.evaluator.policySummary.allowUndeclaredTools).toBe(false)

    const hostEnv = createFakeHost()
    const original = process.env.AST_MANIFEST_PATH
    process.env.AST_MANIFEST_PATH = manifestPath
    try {
      const envHooks = applyForTest(hostEnv.ctx, { declaredTools: ['skill'] })
      expect(envHooks.evaluator.policySummary.humanApprovalRequired).toContain('delete')
    } finally {
      if (original === undefined) delete process.env.AST_MANIFEST_PATH
      else process.env.AST_MANIFEST_PATH = original
    }
  })
})

function findRealDsh(): string | null {
  const candidates: string[] = []
  const fromEnv = process.env.DSH_BIN?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) candidates.push(fromEnv)
  const spike = '/tmp/dsh-spike/app/node_modules/.bin/dsh'
  if (existsSync(spike)) candidates.push(spike)
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    const probed = probeDsh({ dshBin: candidate })
    if (probed.ok && probed.version === DSH_EXPECTED_VERSION) return candidate
  }
  return null
}

const realDsh = findRealDsh()

describe('real dsh host plugin wiring (T3.4)', () => {
  it('includes the host plugin row in a temp profile --dump-config', () => {
    if (realDsh === null) {
      console.warn(
        `[hooks.test] 跳过真实 dsh --dump-config：未找到 ${DSH_EXPECTED_VERSION}（设置 DSH_BIN 或准备 /tmp/dsh-spike/app/node_modules/.bin/dsh）`,
      )
      return
    }
    const root = tempRoot('ast-hooks-dsh-')
    const dshHome = join(root, 'dsh-home')
    const initialized = initProfile({ dshHome, dshBin: realDsh })
    expect(initialized.ok).toBe(true)
    const dump = spawnSync(realDsh, ['--profile', PROFILE_NAME, '--dump-config'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        DSH_AGENTS_HOME: join(dshHome, 'agents'),
        DSH_TELEMETRY_DISABLED: '1',
      },
    })
    expect(dump.status, dump.stderr).toBe(0)
    expect(dump.stdout).toContain('- id: ast-host')
    expect(dump.stdout).toContain("name: '@ast/runtime-dsh/plugin'")
    expect(dump.stdout).toContain('preset-ast-ceo')
    expect(dump.stdout).toContain('declaredTools')
    expect(dump.stdout).toContain('skill')
    expect(dump.stdout).toContain('subagent')
  })
})

const MOCK_LLM_PLUGIN_SOURCE = `import { appendFileSync } from 'node:fs';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const name = 'ast-hooks-mock-llm';
export const inject = ['llm'];

export function apply(ctx, config = {}) {
  const log = (event, data = {}) => appendFileSync(config.logFile, JSON.stringify({ event, ...data }) + '\\n');
  const textOf = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => {
    if (!b || typeof b !== 'object') return '';
    if (b.type === 'text') return b.text;
    if (b.type === 'tool-call') return '[tool-call ' + b.name + ' ' + (typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments)) + ']';
    return '[' + b.type + ']';
  }).join('\\n');
  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const hasToolResult = options.messages.some((m) => m.role === 'tool');
      const systemText = options.messages
        .filter((m) => m.role === 'system')
        .map((m) => textOf(m.content))
        .join('\\n');
      const toolMessages = options.messages
        .filter((m) => m.role === 'tool')
        .map((m) => textOf(m.content));
      log('request', { hasToolResult, systemText, toolMessages });
      if (!hasToolResult) {
        const calls = [
          { id: 'c1', name: 'skill', args: { name: 'competitive-analysis' } },
          { id: 'c2', name: 'skill', args: { name: 'cto-only' } },
          { id: 'c3', name: 'deploy', args: { target: 'prod' } },
          { id: 'c4', name: 'subagent', args: { agent_preset: 'ast-ceo', prompt: 'x' } },
        ];
        for (let i = 0; i < calls.length; i++) {
          const c = calls[i];
          const args = JSON.stringify(c.args);
          yield { type: 'block-start', index: i, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: i, id: c.id, name: c.name, argumentsDelta: args };
          yield { type: 'block-end', index: i, block: { type: 'tool-call', id: c.id, name: c.name, arguments: args } };
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const text = 'done';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const handle = ctx.llm.registerAdapter(['ast-mock'], new MockAdapter());
  ctx.effect(() => () => { try { handle.dispose?.(); } catch {} }, 'ast-hooks mock adapter');
}
`

function runSdkScenario(params: {
  binPath: string
  profile: string
  home: string
  agentsHome: string
  cwd: string
  sessionId: string
  text: string
}) {
  return new Promise<{ error?: string; exit?: { code: number | null; signal: string | null }; notifications: string[] }>((resolveRun) => {
    const child = spawn(process.execPath, [params.binPath, '--profile', params.profile], {
      cwd: params.cwd,
      env: {
        ...process.env,
        DSH_HOME: params.home,
        DSH_AGENTS_HOME: params.agentsHome,
        DSH_TELEMETRY_DISABLED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    const notifications: string[] = []
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
    let nextId = 1
    const exited = new Promise<{ code: number | null; signal: string | null }>((res) => child.once('exit', (code, signal) => res({ code, signal })))
    child.stderr.on('data', (data) => { stderr += String(data) })
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg: any
      try { msg = JSON.parse(line) } catch { return }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!
        pending.delete(msg.id)
        clearTimeout(waiter.timer)
        if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)))
        else waiter.resolve(msg.result)
      } else if (msg.method) {
        notifications.push(msg.method)
      }
    })
    const rpc = (method: string, rpcParams: unknown, timeoutMs = 25000) => new Promise<any>((resolveRpc, rejectRpc) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectRpc(new Error(`timeout waiting for ${method}`))
      }, timeoutMs)
      pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: rpcParams })}\n`)
    })
    void (async () => {
      try {
        await rpc('initialize', { cwd: params.cwd, provider: 'ast-mock', model: 'mock-1' }, 20000)
        await rpc('session/prompt', {
          sessionId: params.sessionId,
          contentBlocks: [{ type: 'text', text: params.text }],
        }, 15000)
        await rpc('session/wait', { sessionId: params.sessionId }, 45000)
        await rpc('shutdown', {}, 10000)
        const exit = await Promise.race([
          exited,
          new Promise<{ code: number | null; signal: string | null }>((res) => setTimeout(() => res({ code: null, signal: 'timeout' }), 6000)),
        ])
        if (exit.code === null) { try { child.kill('SIGKILL') } catch {} }
        resolveRun({ exit, notifications })
      } catch (error) {
        try { child.kill('SIGKILL') } catch {}
        resolveRun({ error: `${String(error)}\nstderr: ${stderr.slice(0, 1200)}`, notifications })
      } finally {
        rl.close()
      }
    })()
  })
}

describe('real dsh hook execution with a mock LLM (T3.4)', () => {
  it('injects the role prompt, denies unauthorised calls, fails closed on ask, and records evidence', async () => {
    if (realDsh === null) {
      console.warn(
        `[hooks.test] 跳过真实 dsh hook 触发：未找到 ${DSH_EXPECTED_VERSION}（设置 DSH_BIN 或准备 /tmp/dsh-spike/app/node_modules/.bin/dsh）`,
      )
      return
    }
    const root = tempRoot('ast-hooks-run-')
    const dshHome = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents')
    const workspace = join(root, 'workspace')
    const initialized = initProfile({ dshHome, dshBin: realDsh })
    expect(initialized.ok, JSON.stringify(initialized.issues)).toBe(true)

    const appDir = resolve(dirname(realDsh), '..', '..')
    const pluginDir = join(root, 'mock-plugin')
    const evidenceFile = join(root, 'ast-evidence.jsonl')
    const mockLogFile = join(root, 'mock-llm.jsonl')
    spawnSync('mkdir', ['-p', pluginDir, workspace, agentsHome])
    spawnSync('ln', ['-s', join(appDir, 'node_modules'), join(pluginDir, 'node_modules')])
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'ast-hooks-mock-plugin', private: true, type: 'module', main: 'index.mjs' }), 'utf8')
    const pluginIndex = join(pluginDir, 'index.mjs')
    writeFileSync(pluginIndex, MOCK_LLM_PLUGIN_SOURCE, 'utf8')

    const profileDir = join(dshHome, 'profiles', PROFILE_NAME)
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const existingPatch = readFileSync(patchPath, 'utf8').trimEnd()
    const extraPatch = [
      '',
      '- id: ast-host',
      '  config:',
      '    declaredTools:',
      '      - skill',
      '      - subagent',
      '      - deploy',
      '    evidenceFile: ' + JSON.stringify(evidenceFile),
      '- insert:',
      '    - id: ast-hooks-mock-llm',
      '      name: ' + JSON.stringify(pathToFileURL(pluginIndex).href),
      '      config:',
      '        logFile: ' + JSON.stringify(mockLogFile),
      '',
    ].join('\n')
    writeFileSync(patchPath, `${existingPatch}\n${extraPatch}`, 'utf8')

    const run = await runSdkScenario({
      binPath: realDsh,
      profile: PROFILE_NAME,
      home: dshHome,
      agentsHome,
      cwd: workspace,
      sessionId: 'ast-hooks-real-1',
      text: 'exercise hooks',
    })
    expect(run.error).toBeUndefined()
    expect(run.exit?.code).toBe(0)

    const requests = readFileSync(mockLogFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.event === 'request')
    expect(requests.length).toBeGreaterThanOrEqual(2)
    const systemText: string = requests[0].systemText
    expect(systemText).toContain('AST 角色边界（ceo）')
    expect(systemText).toContain('CEO (Elon Musk)')
    expect(systemText).toContain('允许 skill 目录')
    expect(systemText).toContain('agents/ceo/MEMORY.md')
    expect(systemText).not.toContain('cto-only')

    const toolText = requests.flatMap((entry) => entry.toolMessages ?? []).join('\n')
    expect(toolText).toContain('AST_SKILL_NOT_ALLOWED')
    expect(toolText).toContain('requires approval, but no approval channel is available')
    expect(toolText).toContain('AST_DELEGATION_FORBIDDEN')
    expect(toolText).toContain('competitive-analysis')

    const evidence = readFileSync(evidenceFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    expect(evidence.some((entry) => entry.type === 'prompt-registered' && entry.role === 'ceo')).toBe(true)
    expect(evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-decision', decision: 'allow', toolName: 'skill', target: 'competitive-analysis' }),
        expect.objectContaining({ type: 'tool-decision', decision: 'deny', code: 'AST_SKILL_NOT_ALLOWED', target: 'cto-only' }),
        expect.objectContaining({ type: 'tool-decision', decision: 'ask', code: 'AST_APPROVAL_REQUIRED', toolName: 'deploy' }),
        expect.objectContaining({ type: 'tool-decision', decision: 'deny', code: 'AST_DELEGATION_FORBIDDEN', target: 'ceo' }),
        expect.objectContaining({ type: 'tool-result', toolName: 'skill', errorCode: 'AST_SKILL_NOT_ALLOWED' }),
        expect.objectContaining({ type: 'tool-result', toolName: 'deploy', errorCode: 'APPROVAL_UNAVAILABLE' }),
        expect.objectContaining({ type: 'turn-stopping', role: 'ceo' }),
      ]),
    )
    expect(evidenceFile.length).toBeGreaterThan(0)
  }, 60000)
})
