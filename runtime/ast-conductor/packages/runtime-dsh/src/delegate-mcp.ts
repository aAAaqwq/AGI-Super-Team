/**
 * Typed public API over `./delegate-mcp.mjs`, the single source of truth for
 * the CEO-only ast_delegate MCP wiring. `guard.mjs` imports the plain-ESM core
 * directly so tool guards and launch patches cannot drift.
 */

import type { RuntimeManifest } from '@ast/contracts'
// @ts-expect-error -- shared plain-ESM core (no declarations; API typed below)
import * as core from './delegate-mcp.mjs'

export const DELEGATE_MCP_SERVER_NAME: string = core.DELEGATE_MCP_SERVER_NAME
export const DELEGATE_MCP_TOOL_NAME: string = core.DELEGATE_MCP_TOOL_NAME
export const DELEGATE_MCP_RESOURCE_TOOLS: readonly string[] = core.DELEGATE_MCP_RESOURCE_TOOLS
export const DELEGATE_MCP_TOOLS: readonly string[] = core.DELEGATE_MCP_TOOLS
export const DELEGATE_MCP_PLUGIN_ID: string = core.DELEGATE_MCP_PLUGIN_ID
export const DELEGATE_MCP_PLUGIN_PACKAGE: string = core.DELEGATE_MCP_PLUGIN_PACKAGE
export const DELEGATE_TOKEN_ENV: string = core.DELEGATE_TOKEN_ENV
export const DELEGATE_TOKEN_CREDENTIAL_REF: string = core.DELEGATE_TOKEN_CREDENTIAL_REF
export const DELEGATE_URL_ENV: string = core.DELEGATE_URL_ENV
export const DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS: number = core.DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS
export const DELEGATE_MCP_CONFIG_ERROR_CODE: string = core.DELEGATE_MCP_CONFIG_ERROR_CODE

export type EnvRecord = Readonly<Record<string, string | undefined>>

export interface DelegateMcpLaunchOptions {
  /** Per-chat DelegateServer URL; falls back to `AST_DELEGATE_URL`. */
  readonly url?: string
  /** Environment used to resolve `AST_DELEGATE_URL`; defaults to `process.env`. */
  readonly env?: EnvRecord
  /** Per-call timeout in ms; defaults to `DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS`. */
  readonly toolCallTimeoutMs?: number
  /** When provided, the timeout must be strictly greater than this child run timeout. */
  readonly childRunTimeoutMs?: number
}

export interface DelegateMcpClientPluginRow {
  readonly id: string
  readonly name: string
  readonly inject: readonly string[]
  readonly config: {
    readonly serverName: string
    readonly transport: 'streamable-http'
    readonly url: string
    readonly headers: { readonly Authorization: string }
    readonly expandTemplates: true
    readonly toolCallTimeoutMs: number
    readonly failOnStartupError: true
    readonly reconnect: { readonly enabled: false }
  }
}

export interface DelegateMcpConfigError extends Error {
  readonly code: string
}

export function isCoordinatorRole(manifest: RuntimeManifest, roleId: string): boolean {
  return core.isCoordinatorRole(manifest, roleId) as boolean
}

export function delegateMcpToolsForRole(manifest: RuntimeManifest, roleId: string): readonly string[] {
  return core.delegateMcpToolsForRole(manifest, roleId) as readonly string[]
}

export function isDelegateMcpToolForRole(manifest: RuntimeManifest, roleId: string, toolName: string): boolean {
  return core.isDelegateMcpToolForRole(manifest, roleId, toolName) as boolean
}

export function resolveDelegateMcpUrl(options: DelegateMcpLaunchOptions = {}): string {
  return core.resolveDelegateMcpUrl({
    ...(options.url !== undefined ? { url: options.url } : {}),
    env: options.env ?? process.env,
  }) as string
}

export function resolveDelegateToolCallTimeoutMs(options: DelegateMcpLaunchOptions = {}): number {
  return core.resolveDelegateToolCallTimeoutMs({
    ...(options.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: options.toolCallTimeoutMs } : {}),
    ...(options.childRunTimeoutMs !== undefined ? { childRunTimeoutMs: options.childRunTimeoutMs } : {}),
  }) as number
}

export function buildDelegateMcpClientPlugin(options: DelegateMcpLaunchOptions = {}): DelegateMcpClientPluginRow {
  return core.buildDelegateMcpClientPlugin({
    ...(options.url !== undefined ? { url: options.url } : {}),
    env: options.env ?? process.env,
    ...(options.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: options.toolCallTimeoutMs } : {}),
    ...(options.childRunTimeoutMs !== undefined ? { childRunTimeoutMs: options.childRunTimeoutMs } : {}),
  }) as DelegateMcpClientPluginRow
}
