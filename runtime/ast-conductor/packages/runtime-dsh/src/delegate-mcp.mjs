/**
 * Single source of truth for the CEO-only `ast_delegate` MCP wiring.
 *
 * dsh-mcp-manager governs only the Host plane; a plain
 * `@deepseek-ai/dsh-mcp-client` row inside one preset declaration's `plugins`
 * list is the per-preset form. The URL is supplied per process through a
 * generated launch patch (see `presets.ts`), and the bearer token is referenced
 * as `${credential:AST_DELEGATE_TOKEN}` so no secret value is ever written to
 * disk. The launch-patch generator, the dsh policy guard and role prompt
 * declared-tool lists all read the names below.
 */

/** MCP server name; tool names become `mcp__<serverName>__<tool>`. */
export const DELEGATE_MCP_SERVER_NAME = 'ast_delegate'

/** Fully qualified tool name exposed by the delegate MCP server. */
export const DELEGATE_MCP_TOOL_NAME = `mcp__${DELEGATE_MCP_SERVER_NAME}__ast_delegate`

/**
 * Resource tools dsh-mcp-client registers alongside the server's own tools.
 * They are declared for the coordinator only, matching the MCP tool itself.
 */
export const DELEGATE_MCP_RESOURCE_TOOLS = Object.freeze([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/** Every tool name the coordinator's declaredTools allowlist adds for ast_delegate. */
export const DELEGATE_MCP_TOOLS = Object.freeze([
  DELEGATE_MCP_TOOL_NAME,
  ...DELEGATE_MCP_RESOURCE_TOOLS,
])

export const DELEGATE_MCP_PLUGIN_ID = 'ast-delegate-mcp'
export const DELEGATE_MCP_PLUGIN_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/** Env var read by the credentials provider; referenced, never embedded. */
export const DELEGATE_TOKEN_ENV = 'AST_DELEGATE_TOKEN'
export const DELEGATE_TOKEN_CREDENTIAL_REF = DELEGATE_TOKEN_ENV

/** Runtime override for the per-chat DelegateServer URL. */
export const DELEGATE_URL_ENV = 'AST_DELEGATE_URL'

/**
 * Safety ceiling for one ast_delegate MCP call (24 hours), not a task budget:
 * delegated agents have no default child-run deadline. Keep it above any
 * configured childRunTimeoutMs so a long delegation completes inside the call.
 */
export const DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000

export const DELEGATE_MCP_CONFIG_ERROR_CODE = 'AST_DSH_CONFIG_INVALID'

const HTTP_URL_RE = /^https?:\/\/[^\s"'`]+$/

function configError(message) {
  const error = new Error(message)
  error.code = DELEGATE_MCP_CONFIG_ERROR_CODE
  return error
}

export function isCoordinatorRole(manifest, roleId) {
  return typeof roleId === 'string' && manifest?.hierarchy?.coordinator === roleId
}

/** MCP tools declared for one role: coordinator only, everyone else none. */
export function delegateMcpToolsForRole(manifest, roleId) {
  return isCoordinatorRole(manifest, roleId) ? [...DELEGATE_MCP_TOOLS] : []
}

export function isDelegateMcpToolForRole(manifest, roleId, toolName) {
  if (!isCoordinatorRole(manifest, roleId)) return false
  return DELEGATE_MCP_TOOLS.includes(toolName)
}

export function resolveDelegateMcpUrl(options = {}) {
  const direct = typeof options.url === 'string' ? options.url.trim() : ''
  const env = options.env ?? {}
  const fromEnv = typeof env[DELEGATE_URL_ENV] === 'string' ? env[DELEGATE_URL_ENV].trim() : ''
  const url = direct.length > 0 ? direct : fromEnv
  if (url.length === 0) {
    throw configError(`ast_delegate MCP url 缺失：传入 url 或设置环境变量 ${DELEGATE_URL_ENV}`)
  }
  if (!HTTP_URL_RE.test(url)) {
    throw configError('ast_delegate MCP url 非法：必须是 http(s) URL')
  }
  return url
}

export function resolveDelegateToolCallTimeoutMs(options = {}) {
  const raw = options.toolCallTimeoutMs ?? DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw configError('ast_delegate toolCallTimeoutMs 必须是正整数（毫秒）')
  }
  const childRunTimeoutMs = options.childRunTimeoutMs
  if (childRunTimeoutMs !== undefined) {
    if (typeof childRunTimeoutMs !== 'number' || !Number.isInteger(childRunTimeoutMs) || childRunTimeoutMs <= 0) {
      throw configError('childRunTimeoutMs 必须是正整数（毫秒）')
    }
    if (raw <= childRunTimeoutMs) {
      throw configError(
        `ast_delegate toolCallTimeoutMs (${raw}ms) 必须大于子 run timeoutMs (${childRunTimeoutMs}ms)`,
      )
    }
  }
  return raw
}

/**
 * Build the `dsh-mcp-client` plugin row mounted inside the coordinator preset.
 * `inject: ['credentials']` is required for `${credential:...}` expansion.
 */
export function buildDelegateMcpClientPlugin(options = {}) {
  const url = resolveDelegateMcpUrl(options)
  const toolCallTimeoutMs = resolveDelegateToolCallTimeoutMs(options)
  return {
    id: DELEGATE_MCP_PLUGIN_ID,
    name: DELEGATE_MCP_PLUGIN_PACKAGE,
    inject: ['credentials'],
    config: {
      serverName: DELEGATE_MCP_SERVER_NAME,
      transport: 'streamable-http',
      url,
      headers: {
        Authorization: `Bearer \${credential:${DELEGATE_TOKEN_CREDENTIAL_REF}}`,
      },
      expandTemplates: true,
      toolCallTimeoutMs,
      failOnStartupError: true,
      reconnect: { enabled: false },
    },
  }
}
