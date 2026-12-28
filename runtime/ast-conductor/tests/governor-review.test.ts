import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'

const pluginModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/plugin.mjs', import.meta.url).href
)
const guardModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href
)
const {
  buildRolePrompt,
  buildGovernorReviewTool,
  createAstHooks,
  COORDINATOR_CALLABLE_MARKER,
} = pluginModule as {
  buildRolePrompt: (manifest: any, roleId: string, evaluator: any) => any
  buildGovernorReviewTool: () => any
  createAstHooks: (options: any) => any
  COORDINATOR_CALLABLE_MARKER: string
}
const { createPolicyEvaluator } = guardModule as {
  createPolicyEvaluator: (manifest: any, options?: Record<string, any>) => any
}

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')) as unknown,
)
const evaluator = createPolicyEvaluator(manifest, { declaredTools: ['skill', 'subagent'] })

describe('governor review protocol', () => {
  it('lists only tools each role actually has in its system prompt', () => {
    const governor = buildRolePrompt(manifest, 'governor', evaluator)
    expect(governor.dynamic).toContain('已声明工具:')
    expect(governor.dynamic).toContain('governor_review')
    expect(governor.dynamic).not.toMatch(/已声明工具:.*subagent/)
    expect(governor.stable).not.toMatch(/委派白名单/)

    const cto = buildRolePrompt(manifest, 'cto', evaluator)
    expect(cto.dynamic).toContain('subagent')
    expect(cto.dynamic).not.toContain('governor_review')

    const ceo = buildRolePrompt(manifest, 'ceo', evaluator)
    expect(ceo.dynamic).toContain('mcp__ast_delegate__ast_delegate')
    expect(ceo.dynamic).not.toMatch(/已声明工具:.*subagent/)
    expect(ceo.stable).toContain(COORDINATOR_CALLABLE_MARKER)
  })

  it('registers governor.review only on the governor agent scope and allows only governor to call it', () => {
    const registered: Array<{ readonly agentId: string; readonly tool: any }> = []
    const makeAgent = (id: string, preset: string) => ({
      id,
      preset,
      ctx: {
        tools: {
          register(tool: any) {
            registered.push({ agentId: id, tool })
            return () => {}
          },
        },
      },
    })
    const fakeCtx = {
      systemPrompt: { section() {}, context() {} },
      get(service: string) {
        if (service === 'systemPrompt') return fakeCtx.systemPrompt
        return undefined
      },
    }
    const collector = {
      recordPromptRegistered() {},
      recordToolDecision() {},
      recordHookError() {},
      recordToolResult() {},
      recordTurnStopping() {},
    }
    const hooks = createAstHooks({ manifest, config: {}, ctx: fakeCtx, env: {}, collector })
    hooks.onAgentCreated({ agent: makeAgent('agent-ceo', 'ast-ceo') })
    hooks.onAgentCreated({ agent: makeAgent('agent-governor', 'ast-governor') })
    expect(registered).toHaveLength(1)
    expect(registered[0]?.agentId).toBe('agent-governor')
    expect(registered[0]?.tool.name).toBe('governor_review')

    const tool = buildGovernorReviewTool()
    expect(tool.parameters.required).toEqual(
      expect.arrayContaining(['schemaVersion', 'decision', 'rationale', 'reviewedArtifacts', 'checks', 'evidence']),
    )
    expect(tool.output.render({}, { decision: 'approve' })[0]?.text).toContain('approve')

    expect(
      evaluator.evaluateToolCall({ role: 'governor', toolName: 'governor_review', args: {} }).decision,
    ).toBe('allow')
    expect(
      evaluator.evaluateToolCall({ role: 'governor', toolName: 'governor.review', args: {} }).decision,
    ).toBe('allow')
    expect(
      evaluator.evaluateToolCall({ role: 'cto', toolName: 'governor_review', args: {} }).decision,
    ).toBe('deny')
    expect(
      evaluator.evaluateToolCall({ role: 'governor', toolName: 'subagent', args: {} }).decision,
    ).toBe('deny')
  })
})
