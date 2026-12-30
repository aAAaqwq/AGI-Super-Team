/**
 * Typed public API for the AST role-filtered skill provider.
 *
 * The implementation lives in `./skill-provider.mjs` so dsh can load the
 * matching Cordis plugin (`role-plugin.mjs`) directly without a TypeScript
 * build. This module re-exports it with strict types and converts core errors
 * into `@ast/contracts` {@link AstError} instances (same `.code`/`.details`).
 */

import { AstError, type AstErrorCode } from '@ast/contracts'
// @ts-expect-error -- shared plain-ESM core (no declarations; API typed below)
import * as core from './skill-provider.mjs'

export type SkillLayer = 'core' | 'standard' | 'full'
export type SkillTier = 'required' | 'optional' | 'harness_specific'
export type SkillOrigin = 'canonical' | 'project' | 'local' | 'user' | (string & {})
export type SkillBase = 'agi' | 'project' | 'user'

export interface RoleSkillConfig {
  readonly required?: readonly string[] | undefined
  readonly optional?: readonly string[] | undefined
  readonly harnessSpecific?: readonly string[] | undefined
  readonly harness_specific?: readonly string[] | undefined
  readonly recommendedExternal?: readonly string[] | undefined
  readonly recommended_external?: readonly string[] | undefined
}

export interface NormalizedRoleSkills {
  readonly required: readonly string[]
  readonly optional: readonly string[]
  readonly harness_specific: readonly string[]
  readonly recommended_external: readonly string[]
}

export interface ManifestSkillEntry {
  readonly id: string
  readonly name?: string | undefined
  readonly description: string
  readonly path: string
  readonly sha256: string
  readonly bytes?: number | undefined
  readonly origin?: SkillOrigin | undefined
}

export interface ManifestRoleEntry {
  readonly id: string
  readonly skills: RoleSkillConfig
}

export interface RoleSkillManifest {
  readonly skills: readonly ManifestSkillEntry[]
  readonly roles?: readonly ManifestRoleEntry[] | undefined
  readonly overlay?: { readonly namespace?: 'project' | 'local' | undefined } | undefined
}

export interface ResolveAgiRootOptions {
  readonly agiRoot?: string
  readonly manifestPath?: string
  readonly env?: Record<string, string | undefined>
  readonly moduleUrl?: string
}

/** One allowed skill resolved against the manifest (or a `.ast/skills` entry). */
export interface AllowedSkill {
  readonly skill_id: string
  /** dsh kebab-case name advertised in the catalog and passed to `skill({name})`. */
  readonly name: string
  /** Manifest/frontmatter display name (not used as the dsh skill name). */
  readonly title: string
  readonly description: string
  /** Manifest-relative POSIX path, e.g. `skills/copy-editing/SKILL.md`. */
  readonly path: string
  readonly sha256: string
  readonly bytes: number
  readonly origin: SkillOrigin
  readonly tier: SkillTier
  readonly base: SkillBase
}

export interface BuildAllowedSkillsInput {
  readonly manifest: RoleSkillManifest
  readonly role: string
  readonly skills?: RoleSkillConfig
  readonly layer?: SkillLayer
  readonly projectRoot?: string
  readonly userRoot?: string
  readonly agiRoot?: string
}

export interface SkillLookupOptions {
  readonly cwd?: string
  readonly host?: string
  readonly signal?: AbortSignal
}

export interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface SkillCandidate {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: SkillInvocationPolicy
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: {
    readonly skill_id: string
    readonly sha256: string
    readonly origin: SkillOrigin
    readonly path: string
  }
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly path?: string
}

export interface SkillDefinition {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: SkillInvocationPolicy
  readonly source: string
  readonly provider: string
  readonly content: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly path?: string
  readonly resourceBase?: unknown
}

export interface SkillProvider {
  readonly name: string
  readonly list: (options?: SkillLookupOptions) => Promise<readonly SkillCandidate[]>
  readonly get: (candidate: SkillCandidate | string, options?: SkillLookupOptions) => Promise<SkillDefinition | undefined>
}

export interface SkillLoadEvent {
  readonly event: 'skill.loaded'
  readonly skill_id: string
  readonly sha256: string
  readonly name: string
  readonly title: string
  readonly role: string
  readonly preset: string | null
  readonly provider: string
  readonly path: string
  readonly [key: string]: unknown
}

export interface RoleSkillProvider extends SkillProvider {
  readonly role: string
  readonly preset: string | null
  readonly layer: SkillLayer
  readonly allowedSkills: readonly AllowedSkill[]
  /** Mutable collection of load events recorded by this provider instance. */
  readonly events: readonly SkillLoadEvent[]
  readonly isolation: SkillProviderIsolation
  readonly list: (options?: SkillLookupOptions) => Promise<readonly SkillCandidate[]>
  readonly get: (candidate: SkillCandidate | string, options?: SkillLookupOptions) => Promise<SkillDefinition | undefined>
}

export interface SkillProviderIsolation {
  readonly includeDefaultRoots: false
  readonly readsHostSkillRoots: false
}

export interface ReadSkillBodyInput {
  readonly skill: AllowedSkill
  readonly agiRoot: string
  readonly projectRoot?: string
  readonly userRoot?: string
  readonly signal?: AbortSignal
  readonly readFileImpl?: (path: string) => Promise<string | Uint8Array>
}

export interface SkillBody {
  readonly skill_id: string
  readonly name: string
  readonly title: string
  readonly description: string
  readonly content: string
  readonly sha256: string
  readonly bytes: number
  readonly path: string
}

export interface CreateRoleSkillProviderOptions {
  readonly manifest?: RoleSkillManifest
  readonly manifestPath?: string
  readonly agiRoot?: string
  readonly projectRoot?: string
  readonly userRoot?: string
  readonly role: string
  readonly preset?: string
  readonly skills?: RoleSkillConfig
  readonly layer?: SkillLayer
  readonly providerName?: string
  readonly onLoad?: (event: SkillLoadEvent) => void | Promise<void>
  readonly events?: SkillLoadEvent[]
  readonly readFileImpl?: (path: string) => Promise<string | Uint8Array>
  readonly controlSignal?: AbortSignal
  readonly env?: Record<string, string | undefined>
}

export interface SkillProviderErrorLike extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  toJSON(): unknown
}

export interface SkillProviderErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): SkillProviderErrorLike
}

type Core = Record<string, (...args: never[]) => unknown>

const impl = core as unknown as Core

function rethrowAst(error: unknown): never {
  if (error instanceof Error) {
    const candidate = error as Error & { code?: unknown; details?: unknown }
    if (typeof candidate.code === 'string') {
      const details =
        typeof candidate.details === 'object' && candidate.details !== null
          ? (candidate.details as Record<string, unknown>)
          : undefined
      throw new AstError(candidate.code as AstErrorCode, error.message, details)
    }
  }
  throw error
}

function call<T>(name: string, args: readonly unknown[]): T {
  try {
    const fn = impl[name]
    if (typeof fn !== 'function') throw new Error(`skill-provider core is missing ${name}`)
    return (fn as (...input: readonly unknown[]) => T)(...args)
  } catch (error) {
    rethrowAst(error)
  }
}

// Re-exported constants (typed views over the plain-ESM core).
export const SKILL_PROVIDER_NAME: string = core.SKILL_PROVIDER_NAME
export const SKILL_PROVIDER_RANK: number = core.SKILL_PROVIDER_RANK
export const SKILL_PROVIDER_SOURCE: string = core.SKILL_PROVIDER_SOURCE
export const DEFAULT_SKILL_LAYER: SkillLayer = core.DEFAULT_SKILL_LAYER
export const SKILL_LAYERS: Readonly<Record<SkillLayer, readonly SkillTier[]>> = core.SKILL_LAYERS
export const IN_TREE_TIERS: readonly SkillTier[] = core.IN_TREE_TIERS
export const SKILL_PROVIDER_ISOLATION: SkillProviderIsolation = core.SKILL_PROVIDER_ISOLATION
export const SKILL_INVOCATION: SkillInvocationPolicy = core.SKILL_INVOCATION
export const SkillProviderError: SkillProviderErrorConstructor = core.SkillProviderError
export const isSkillProviderError: (value: unknown) => value is SkillProviderErrorLike = core.isSkillProviderError
export const SKILL_ERROR_CODES: Readonly<Record<keyof typeof core.SKILL_ERROR_CODES, string>> = core.SKILL_ERROR_CODES

export function defaultManifestPath(moduleUrl?: string): string {
  return moduleUrl === undefined
    ? call<string>('defaultManifestPath', [])
    : call<string>('defaultManifestPath', [moduleUrl])
}

export function defaultAgiRoot(moduleUrl?: string): string {
  return moduleUrl === undefined ? call<string>('defaultAgiRoot', []) : call<string>('defaultAgiRoot', [moduleUrl])
}

export function resolveAgiRoot(options: ResolveAgiRootOptions = {}): string {
  return call<string>('resolveAgiRoot', [options])
}

export function loadRuntimeManifest(manifestPath?: string): RoleSkillManifest {
  return manifestPath === undefined
    ? call<RoleSkillManifest>('loadRuntimeManifest', [])
    : call<RoleSkillManifest>('loadRuntimeManifest', [manifestPath])
}

export function assertManifestShape(manifest: unknown): RoleSkillManifest {
  return call<RoleSkillManifest>('assertManifestShape', [manifest])
}

export function normalizeRoleSkills(skills: RoleSkillConfig | undefined): NormalizedRoleSkills | undefined {
  return skills === undefined
    ? call<NormalizedRoleSkills | undefined>('normalizeRoleSkills', [undefined])
    : call<NormalizedRoleSkills | undefined>('normalizeRoleSkills', [skills])
}

export function isSafeRelativePath(path: unknown): path is string {
  return call<boolean>('isSafeRelativePath', [path])
}

export function hashSkillContent(relativePath: string, content: string | Uint8Array): string {
  return call<string>('hashSkillContent', [relativePath, content])
}

export function listLocalSkillIds(projectRoot: string, role?: string): string[] {
  return call<string[]>('listLocalSkillIds', [projectRoot, role])
}

export function listScopedSkillIds(projectRoot: string, role?: string, home?: string): string[] {
  return call<string[]>('listScopedSkillIds', [projectRoot, role, home])
}

export function listScopedSkillFiles(projectRoot: string, role: string, home: string): readonly {
  readonly id: string
  readonly file: string
}[] {
  return call('listScopedSkillFiles', [projectRoot, role, home])
}

export function enabledLocalSkillIds(projectRoot: string, role?: string): string[] {
  return call<string[]>('enabledLocalSkillIds', [projectRoot, role])
}

export function localSkillCatalog(projectRoot: string): {
  readonly enabled: readonly string[]
  readonly learnedBy: Readonly<Record<string, string>>
} {
  return call('localSkillCatalog', [projectRoot])
}

export function parseLocalSkillRegistry(raw: unknown): ReturnType<typeof localSkillCatalog> {
  return call('parseLocalSkillRegistry', [raw])
}

export function localSkillsConfigPath(projectRoot: string): string {
  return call<string>('localSkillsConfigPath', [projectRoot])
}

export function toDshSkillName(skillId: string): string {
  return call<string>('toDshSkillName', [skillId])
}

export function stripSkillFrontmatter(markdown: string): string {
  return call<string>('stripSkillFrontmatter', [markdown])
}

export function parseSkillFrontmatter(markdown: string): Record<string, string> {
  return call<Record<string, string>>('parseSkillFrontmatter', [markdown])
}

export function buildAllowedSkills(input: BuildAllowedSkillsInput): AllowedSkill[] {
  return call<AllowedSkill[]>('buildAllowedSkills', [input])
}

export async function readSkillBody(input: ReadSkillBodyInput): Promise<SkillBody> {
  try {
    return await (impl.readSkillBody as (arg: ReadSkillBodyInput) => Promise<SkillBody>)(input)
  } catch (error) {
    rethrowAst(error)
  }
}

function wrapProvider(raw: RoleSkillProvider): RoleSkillProvider {
  return {
    name: raw.name,
    role: raw.role,
    preset: raw.preset,
    layer: raw.layer,
    allowedSkills: raw.allowedSkills,
    events: raw.events,
    isolation: raw.isolation,
    async list(options = {}) {
      try {
        return await raw.list(options)
      } catch (error) {
        rethrowAst(error)
      }
    },
    async get(candidate, options = {}) {
      try {
        return await raw.get(candidate, options)
      } catch (error) {
        rethrowAst(error)
      }
    },
  }
}

export function createRoleSkillProvider(options: CreateRoleSkillProviderOptions): RoleSkillProvider {
  try {
    const raw = (impl.createRoleSkillProvider as (arg: CreateRoleSkillProviderOptions) => RoleSkillProvider)(options)
    return wrapProvider(raw)
  } catch (error) {
    rethrowAst(error)
  }
}
