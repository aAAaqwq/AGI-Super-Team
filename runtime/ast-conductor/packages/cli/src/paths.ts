import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const srcDir = dirname(fileURLToPath(import.meta.url))

/** runtime/ast-conductor (this file lives in packages/cli/src). */
export const RUNTIME_ROOT = resolve(srcDir, '..', '..', '..')
export const DEFAULT_AGI_ROOT = resolve(RUNTIME_ROOT, '..', '..')
export const DEFAULT_MANIFEST_PATH = resolve(
  RUNTIME_ROOT,
  'packages',
  'contracts',
  'generated',
  'runtime-manifest.json',
)
export const DEFAULT_SCHEMA_DIR = resolve(RUNTIME_ROOT, 'config', 'schemas')
export const DEFAULT_PROFILE_NAME = 'ast-conductor'
export const DSH_EXPECTED_VERSION = '0.3.0-rc.4'
export const NODE_REQUIRED_RANGE = '^24.22.3 || >=26.13.1'
