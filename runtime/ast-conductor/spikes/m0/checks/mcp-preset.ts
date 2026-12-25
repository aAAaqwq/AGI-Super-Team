/**
 * Shared MCP preset wiring for the M0 checks.
 *
 * dsh-mcp-manager governs the Host plane only; a plain dsh-mcp-client row
 * inside one preset declaration's `plugins` list is the per-preset form. The
 * bearer token is referenced as `${credential:AST_MCP_TOKEN}` with
 * `expandTemplates: true`, so no secret value is written to the patch file.
 */

import { writeAstHostPatch, writePresetOverridePatch, type ProbeEnv, type TempWorkspace } from '../lib.js'

export const DELEGATE_SERVER_NAME = 'ast_delegate'
export const DELEGATE_TOOL_NAME = `mcp__${DELEGATE_SERVER_NAME}__ast_delegate`
export const DELEGATE_TOKEN_ENV = 'AST_MCP_TOKEN'

export function mcpClientPluginRow(url: string, options: { timeoutMs?: number; serverName?: string } = {}): Record<string, any> {
  return {
    id: 'ast-delegate-mcp',
    name: '@deepseek-ai/dsh-mcp-client',
    inject: ['credentials'],
    config: {
      serverName: options.serverName ?? DELEGATE_SERVER_NAME,
      transport: 'streamable-http',
      url,
      headers: {
        Authorization: `Bearer \${credential:${DELEGATE_TOKEN_ENV}}`,
      },
      expandTemplates: true,
      toolCallTimeoutMs: options.timeoutMs ?? 180_000,
      failOnStartupError: true,
      reconnect: { enabled: false },
    },
  }
}

export function writeCeoMcpPresetPatch(
  env: ProbeEnv,
  ws: TempWorkspace,
  mcpUrl: string,
  options: { stripSubagent?: boolean; timeoutMs?: number; name?: string } = {},
): string {
  return writePresetOverridePatch(
    env.yaml,
    ws,
    'ceo',
    (config) => {
      if (!Array.isArray(config.plugins)) throw new Error('preset config.plugins missing')
      if (options.stripSubagent === true) {
        config.plugins = config.plugins.filter((plugin: any) => plugin.id !== 'tool-subagent')
      }
      config.plugins.push(mcpClientPluginRow(mcpUrl, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      }))
    },
    options.name ?? 'ceo-with-mcp',
  )
}

export function writeProbeAstHostPatch(
  env: ProbeEnv,
  ws: TempWorkspace,
  declaredTools: readonly string[],
  name = 'ast-host-probe',
): string {
  return writeAstHostPatch(env.yaml, ws, { declaredTools: [...declaredTools] }, name)
}
