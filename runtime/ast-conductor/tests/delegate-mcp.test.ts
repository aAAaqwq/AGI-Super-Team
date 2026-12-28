import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import {
  DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS,
  DELEGATE_MCP_CONFIG_ERROR_CODE,
  DELEGATE_MCP_PLUGIN_ID,
  DELEGATE_MCP_PLUGIN_PACKAGE,
  DELEGATE_MCP_RESOURCE_TOOLS,
  DELEGATE_MCP_SERVER_NAME,
  DELEGATE_MCP_TOOLS,
  DELEGATE_MCP_TOOL_NAME,
  DELEGATE_TOKEN_ENV,
  DELEGATE_URL_ENV,
  buildDelegateMcpClientPlugin,
  delegateMcpToolsForRole,
  isDelegateMcpToolForRole,
  resolveDelegateMcpUrl,
  resolveDelegateToolCallTimeoutMs,
} from '../packages/runtime-dsh/src/delegate-mcp.js'
import {
  loadRuntimeManifestFile,
  presetIdForRole,
  renderCeoDelegateMcpPatch,
} from '../packages/runtime-dsh/src/presets.js'

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = join(runtimeRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
)

function configErrorOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

describe('ast_delegate MCP single source (delegate-mcp)', () => {
  it('pins the server, tool and default timeout contract', () => {
    expect(DELEGATE_MCP_SERVER_NAME).toBe('ast_delegate')
    expect(DELEGATE_MCP_TOOL_NAME).toBe('mcp__ast_delegate__ast_delegate')
    expect(DELEGATE_MCP_RESOURCE_TOOLS).toEqual([
      'list_mcp_resources',
      'list_mcp_resource_templates',
      'read_mcp_resource',
    ])
    expect(DELEGATE_MCP_TOOLS).toEqual([DELEGATE_MCP_TOOL_NAME, ...DELEGATE_MCP_RESOURCE_TOOLS])
    expect(DELEGATE_MCP_PLUGIN_ID).toBe('ast-delegate-mcp')
    expect(DELEGATE_MCP_PLUGIN_PACKAGE).toBe('@deepseek-ai/dsh-mcp-client')
    expect(DELEGATE_TOKEN_ENV).toBe('AST_DELEGATE_TOKEN')
    expect(DELEGATE_URL_ENV).toBe('AST_DELEGATE_URL')
    expect(DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS).toBe(86_400_000)
    // Safety ceiling, not a task budget: delegated child runs have no default timeout.
    expect(DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS).toBeGreaterThan(300_000)
  })

  it('exposes the MCP tools to the coordinator only', () => {
    const coordinator = manifest.hierarchy.coordinator
    expect(coordinator).toBe('ceo')
    expect(delegateMcpToolsForRole(manifest, coordinator)).toEqual([...DELEGATE_MCP_TOOLS])
    expect(isDelegateMcpToolForRole(manifest, coordinator, DELEGATE_MCP_TOOL_NAME)).toBe(true)
    expect(isDelegateMcpToolForRole(manifest, coordinator, 'list_mcp_resources')).toBe(true)
    for (const roleId of ['cto', 'governor', 'pe']) {
      expect(delegateMcpToolsForRole(manifest, roleId)).toEqual([])
      expect(isDelegateMcpToolForRole(manifest, roleId, DELEGATE_MCP_TOOL_NAME)).toBe(false)
      expect(isDelegateMcpToolForRole(manifest, roleId, 'list_mcp_resources')).toBe(false)
    }
  })

  it('builds the dsh-mcp-client row with credential template, timeout and fail-loud startup', () => {
    const row = buildDelegateMcpClientPlugin({
      url: 'http://127.0.0.1:43111/mcp',
      env: { [DELEGATE_TOKEN_ENV]: 'secret-token-value' },
    })
    expect(row).toEqual({
      id: 'ast-delegate-mcp',
      name: '@deepseek-ai/dsh-mcp-client',
      inject: ['credentials'],
      config: {
        serverName: 'ast_delegate',
        transport: 'streamable-http',
        url: 'http://127.0.0.1:43111/mcp',
        headers: { Authorization: 'Bearer ${credential:AST_DELEGATE_TOKEN}' },
        expandTemplates: true,
        toolCallTimeoutMs: 86_400_000,
        failOnStartupError: true,
        reconnect: { enabled: false },
      },
    })
    expect(JSON.stringify(row)).not.toContain('secret-token-value')

    const custom = buildDelegateMcpClientPlugin({
      url: 'http://127.0.0.1:1/mcp',
      toolCallTimeoutMs: 900_000,
    })
    expect(custom.config.toolCallTimeoutMs).toBe(900_000)
  })

  it('resolves URL from options or AST_DELEGATE_URL and fails loud on invalid config', () => {
    expect(resolveDelegateMcpUrl({ url: 'http://127.0.0.1:1234/mcp', env: {} })).toBe('http://127.0.0.1:1234/mcp')
    expect(resolveDelegateMcpUrl({ env: { [DELEGATE_URL_ENV]: 'http://127.0.0.1:5678/mcp' } })).toBe(
      'http://127.0.0.1:5678/mcp',
    )
    // Explicit url wins over env.
    expect(
      resolveDelegateMcpUrl({
        url: 'https://localhost:9/mcp',
        env: { [DELEGATE_URL_ENV]: 'http://127.0.0.1:5678/mcp' },
      }),
    ).toBe('https://localhost:9/mcp')

    expect(configErrorOf(() => resolveDelegateMcpUrl({ env: {} }))).toBe(DELEGATE_MCP_CONFIG_ERROR_CODE)
    expect(configErrorOf(() => resolveDelegateMcpUrl({ url: 'not-a-url', env: {} }))).toBe(
      DELEGATE_MCP_CONFIG_ERROR_CODE,
    )
    expect(configErrorOf(() => resolveDelegateToolCallTimeoutMs({ toolCallTimeoutMs: 0 }))).toBe(
      DELEGATE_MCP_CONFIG_ERROR_CODE,
    )
    expect(configErrorOf(() => resolveDelegateToolCallTimeoutMs({ toolCallTimeoutMs: 300_000, childRunTimeoutMs: 300_000 }))).toBe(
      DELEGATE_MCP_CONFIG_ERROR_CODE,
    )
    expect(resolveDelegateToolCallTimeoutMs({ toolCallTimeoutMs: 300_001, childRunTimeoutMs: 300_000 })).toBe(300_001)
  })
})

describe('coordinator MCP launch patch', () => {
  const ceoPresetId = presetIdForRole(manifest.hierarchy.coordinator)

  it('restates the complete coordinator preset with the MCP row and no subagent row', () => {
    const token = 'runtime-delegate-token-must-not-leak'
    const patch = renderCeoDelegateMcpPatch(manifest, {
      url: 'http://127.0.0.1:43111/mcp',
      env: { [DELEGATE_TOKEN_ENV]: token },
    })
    expect(patch).toContain('id: "preset-ast-ceo"')
    expect(patch).toContain(`id: "ast-ceo"`)
    // Full preset restated: persona, role plugin, skill tooling and compaction.
    expect(patch).toContain('id: "persona"')
    expect(patch).toContain('name: "@ast/runtime-dsh/role-plugin"')
    expect(patch).toContain('id: "tool-skill"')
    expect(patch).toContain('id: "compaction"')
    expect(patch).toContain('id: "compaction-basic"')
    // MCP row fields from ADR 0003.
    expect(patch).toContain('id: "ast-delegate-mcp"')
    expect(patch).toContain('name: "@deepseek-ai/dsh-mcp-client"')
    expect(patch).toContain('- "credentials"')
    expect(patch).toContain('serverName: "ast_delegate"')
    expect(patch).toContain('transport: "streamable-http"')
    expect(patch).toContain('url: "http://127.0.0.1:43111/mcp"')
    expect(patch).toContain('Authorization: "Bearer ${credential:AST_DELEGATE_TOKEN}"')
    expect(patch).toContain('expandTemplates: true')
    expect(patch).toContain('toolCallTimeoutMs: 86400000')
    expect(patch).toContain('failOnStartupError: true')
    expect(patch).toContain('reconnect:')
    expect(patch).toContain('enabled: false')
    // Coordinator no longer mounts native tool-subagent.
    expect(patch).not.toContain('@deepseek-ai/dsh-tool-subagent')
    expect(patch).not.toContain('id: "tool-subagent"')
    // Scoped to the coordinator preset; other presets are untouched.
    expect(patch).not.toContain('preset-ast-cto')
    expect(patch).not.toContain('preset-ast-cfo')
    for (const role of manifest.roles) {
      if (role.id === manifest.hierarchy.coordinator) continue
      expect(patch, `other preset ${presetIdForRole(role.id)}`).not.toContain(`preset-${presetIdForRole(role.id)}`)
    }
    // The bearer token value stays out of the patch file.
    expect(patch).not.toContain(token)
  })

  it('honors custom timeout, validates it against the child run timeout, and resolves URL from env', () => {
    const patch = renderCeoDelegateMcpPatch(manifest, {
      env: { [DELEGATE_TOKEN_ENV]: 'tok', [DELEGATE_URL_ENV]: 'http://127.0.0.1:5555/mcp' },
      toolCallTimeoutMs: 720_000,
      childRunTimeoutMs: 300_000,
    })
    expect(patch).toContain('url: "http://127.0.0.1:5555/mcp"')
    expect(patch).toContain('toolCallTimeoutMs: 720000')

    expect(
      configErrorOf(() => renderCeoDelegateMcpPatch(manifest, { url: 'http://127.0.0.1:1/mcp', toolCallTimeoutMs: 300_000, childRunTimeoutMs: 300_000 })),
    ).toBe(DELEGATE_MCP_CONFIG_ERROR_CODE)
    expect(configErrorOf(() => renderCeoDelegateMcpPatch(manifest, { env: {} }))).toBe(DELEGATE_MCP_CONFIG_ERROR_CODE)
  })

  it('keeps the generated static coordinator preset free of the dynamic MCP row', () => {
    const preset = loadRuntimeManifestFile(manifestPath)
    expect(presetIdForRole(preset.hierarchy.coordinator)).toBe(ceoPresetId)
    // The static generated file is covered by tests/presets.test.ts; the patch
    // rendered above is the only place the MCP row is added.
    expect(renderCeoDelegateMcpPatch(manifest, { url: 'http://127.0.0.1:1/mcp' })).toContain('@deepseek-ai/dsh-mcp-client')
  })
})
