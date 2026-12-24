# DIY Plugin Template (`examples/diy-plugin`)

Template for a namespaced AST Conductor extension. It is **not auto-loaded** by the
runtime; it shows the manifest, capability declaration, validation guardrails and
the TypeScript shapes to implement.

## What is here

- `package.json`: example workspace package metadata.
- `src/index.ts`:
  - `DIY_PLUGIN_MANIFEST` (`kind: "policy"`) and `createDiyPolicyHook` — a
    monotonic policy hook that can only return `deny` or `ask`, never widen.
  - `DIY_SKILL_PROVIDER_MANIFEST` (`kind: "skill_provider"`) and
    `createDiySkillProvider` — a static namespaced skill provider skeleton.
  - Exported validation helpers with namespaced ids and capability checks.
- Executor plugins should implement `ExecutorAdapter` from
  `packages/executors/src/adapter.ts` (`capabilities`, `createSession`, `prompt`,
  `cancel`, `events`, `close`) and fail loud for unsupported capabilities.

## Steps to make your own plugin

1. Copy this directory into your workspace/package (for example
   `packages/diy-<name>/`) and keep `id` namespaced as `project:<name>` or
   `local:<name>` — never reuse a canonical id such as `ceo` or `copy-editing`.
2. Declare `kind`, `entry`, `capabilities` and `permissions` in the manifest.
   `validateDiyPlugin()` must pass before the plugin can appear in `ast doctor`
   or receipt `extension_manifest`.
3. Keep policy extensions tightening-only: return `deny`/`ask`, never remove
   canonical human-approval floors or allow undeclared tools.
4. Skill providers must return namespaced ids (`project:<name>`/`local:<name>`)
   with non-empty metadata and body; manifest allowlists and sha256 checks still
   apply in the skill registry.
5. Wire loading explicitly in your extension loader; core changes are not
   required. A plugin loader should validate the manifest, pass an isolated
   config, and record `{ id, kind, version, sha256 }` in the receipt extension
   manifest.

## Safety guards inherited from core

- Canonical safety floors and approval actions remain enforced by the effective
  manifest/PolicyGuard; DIY cannot relax them.
- `.ast/` local roles/skills remain namespaced and hash-tracked; local skills
  are only visible to allowlisted roles.
- Secrets never belong in plugin manifests or configs; use environment-variable
  names and redacted diagnostics.
