# All 22 adapter targets and advanced installation

This guide holds the detailed reference moved out of the root README: the full adapter matrix, executive subagent groups, ecosystem plugins, destination overrides, and the legacy generic workspace materializer. For the five primary harness Adapters and their receipts, see the [primary harness Adapter guide](./harness-adapters.md).

The commands below use the public npm package. For reproducible pipelines, pin an exact version:

```bash
AGI_VERSION="$(npm view agi-super-team version)"
npx -y "agi-super-team@${AGI_VERSION}" --tool claude-code --install --connect
```

## All 22 adapter targets

Global adapters normally resolve from the selected OS-home base; project adapters resolve from the selected project directory. OpenClaw and Hermes instead honor their native runtime roots.

| ID | Client/runtime | Scope | Agent delivery | Skill delivery | Status |
|---|---|---|---|---|---|
| `claude-code` | Claude Code | Global | Native Markdown Agent: `.claude/agents` | Canonical: `.claude/skills` | Structurally connected; runtime pending |
| `codex` | Codex | Global | Main-session CEO + TOML: `.codex/agents` | Canonical: `.agents/skills` | Structurally connected; runtime pending |
| `openclaw` | OpenClaw | Global | Native workspace: `<active config dir>/agency-agents/agi-super-team` | Canonical: `<active config dir>/skills/agi-super-team` | Structurally connected; runtime pending |
| `hermes` | Hermes Agent | Global | Role Skills: `$HERMES_HOME/skills/agi-super-team-agents` | Canonical: `$HERMES_HOME/skills/agi-super-team` | Blueprint connected; runtime pending |
| `dsh` | DeepSeek Harness | Global | Preset: `.dsh/.agent-presets/ast-team` | Canonical: `.dsh/skills/agi-super-team` | Structurally connected; runtime pending |
| `pi` | Pi | Global | Agent-as-Skill: `.pi/agent/skills/<id>/SKILL.md` | Native: `.pi/agent/skills` | Adapter |
| `oh-my-pi` | Oh My Pi | Global | Markdown Agent: `.omp/agent/agents` | Native: `.omp/agent/skills` | Adapter |
| `grok-build` | Grok Build | Global | Markdown Agent: `.grok/agents` | Native: `.grok/skills` | Adapter |
| `copilot` | GitHub Copilot | Global | Markdown Agent: `.github/agents`, `.copilot/agents` | Native: `.copilot/skills` | Adapter |
| `antigravity` | Antigravity | Global | Agent: `.gemini/config/agents` | Native: `.gemini/config/skills` | **Experimental** |
| `gemini-cli` | Gemini CLI | Global | Markdown Agent: `.gemini/agents` | Native: `.gemini/skills` | Adapter |
| `opencode` | OpenCode | Global | Markdown Agent: `.config/opencode/agents` | Native: `.config/opencode/skills` | Adapter |
| `cursor` | Cursor | Global | Markdown Agent: `.cursor/agents` | Native: `.cursor/skills` | **Experimental** |
| `trae` | Trae | Project | Project rule: `.trae/rules` | Native: `.trae/skills` | Project adapter |
| `aider` | Aider | Project | Combined project rules: `CONVENTIONS.md` | Combined into the same project context | Project adapter |
| `windsurf` | Windsurf | Project | Combined project rules: `.windsurfrules` | Combined into the same project context | Project adapter |
| `qwen` | Qwen Code | Global | Markdown Agent: `.qwen/agents` | Native: `.qwen/skills` | Adapter |
| `deerflow` | DeerFlow | Project | Agent-as-Skill: `skills/custom/agi-super-team-agents` | Native: `skills/custom/agi-super-team` | Project adapter |
| `workbuddy` | WorkBuddy | Global | Agent-as-Skill: `.workbuddy/skills/agi-super-team-agents` | Native: `.workbuddy/skills/agi-super-team` | Adapter |
| `codewhale` | CodeWhale | Global | Agent-as-Skill: `.codewhale/skills/agi-super-team-agents` | Native: `.codewhale/skills/agi-super-team` | Adapter |
| `kiro` | Kiro | Global | Markdown Agent: `.kiro/agents` | Native: `.kiro/skills` | Adapter |
| `qoder` | Qoder | Global | Markdown Agent: `.qoder/agents` | Native: `.qoder/skills` | Adapter |

The matrix describes the adapter contract in [`config/cli-adapters.json`](../../config/cli-adapters.json). Cursor and Antigravity are experimental. These are **22 AI client/runtime adapter targets**, not 22 interchangeable CLIs: an adapter can install native Agents, native Skills, project rules/context, or role packs degraded to Agent-as-Skill. File placement does not prove that a client loaded or executed the content.

## Install executive subagent groups

The default remains the 14 top-level roles. Add one executive pyramid, or all 92 optional specialists — these flags work identically for every `--tool`:

```bash
npx -y agi-super-team@latest --tool <id> --with-subagents cto
npx -y agi-super-team@latest --tool <id> --with-subagents cfo --with-subagents clo
npx -y agi-super-team@latest --tool <id> --all-subagents --install
```

The hierarchy is CEO → eleven manager executives → leaf specialists. CTO also references the existing canonical PE as delivery lead; it does not create a second PE identity. All 92 source files under `agents/*/subagents/*/AGENTS.md` are byte-for-byte copies from pinned `jnMetaCode/agency-agents-zh`; local routing and safety envelopes remain separate. See [`config/agent-sources.lock.json`](../../config/agent-sources.lock.json) for source URLs and SHA-256 digests. Nested Codex routing requires `max_depth = 2`; with four threads, run one manager plus at most two children per wave.

| Manager | Direct reports | Routing focus |
|---|---:|---|
| CTO | 22 engineering specialists + canonical PE | Narrow-domain uncertainty goes to a specialist first; approved cross-module delivery goes to PE |
| CPO | 3 design specialists | Unknown user problem → UX research; unknown structure → UX architecture; structure set → UI design |
| CCO | 19 content/growth specialists | Disambiguate by work object, platform, and production stage; one owner, at most one collaborator |
| CFO | 8 finance specialists | Accounting, FP&A, forecasting, tax, fraud, and pricing route separately |
| CDO | 5 data specialists | Remediation, consolidation, extraction, and identity graphs have separate owners |
| CQO | 4 quant specialists | Investment research, model QA, experiment tracking, and spatial data split by task |
| CMO | 7 marketing specialists | Brand, localization, PR, email, paid media, and attribution split by task |
| CRO | 6 research specialists | Trends, feedback, social, news, search terms, and evidence collection split by task |
| CSO | 8 sales specialists | Discovery, outbound, sales engineering, deals, proposals, pipeline, success, and accounts |
| COO | 4 operations specialists | Daily operations, project delivery, change, and meeting follow-ups split by task |
| CLO | 6 legal/compliance specialists | Contracts, policy, privacy, documents, AI governance, and health marketing compliance |

Use the canonical [`orchestrate-agi-super-team`](../../skills/orchestrate-agi-super-team/SKILL.md) Skill when a task needs the complete Team → C-suite → Skills/Subagents → Governor → CEO → human-approval flow. It detects the current framework's real delegation limits and records any flat or sequential fallback instead of pretending native nesting occurred.

## Ecosystem plugins

Some clients can also install this repository as a native plugin through their own marketplace. The repository carries the manifests for these:

| Client | Mechanism | Manifest | Status |
|---|---|---|---|
| Codex | `codex plugin marketplace add aAAaqwq/AGI-Super-Team` | [`.agents/plugins/marketplace.json`](../../.agents/plugins/marketplace.json) | Verified end-to-end |
| Claude Code | marketplace at [`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json) | `claude plugin validate .` | Manifest validates clean |
| Kimi | `plugin.json` at `.kimi-plugin/` or `kimi.plugin.json` | [`.kimi-plugin/plugin.json`](../../.kimi-plugin/plugin.json) | Manifest valid, but only as an install source — plugins are user-scoped and run from a managed copy |
| Cursor | `.cursor-plugin/plugin.json` | [`.cursor-plugin/plugin.json`](../../.cursor-plugin/plugin.json) | Manifest fields corrected to the official schema (`skills`); client load not yet verified |
| Gemini CLI | `gemini extensions install <repo>` | [`gemini-extension.json`](../../gemini-extension.json) | Manifest valid; mechanism documented, end-to-end unverified |
| DeepSeek Harness | `npx -y agi-super-team@latest --tool dsh --install` | — | Adapter present; runtime evidence `pending` |

Skills interoperate because `SKILL.md` follows the [agentskills.io](https://agentskills.io) open standard. The `~/.agents/skills/` root in particular is read by more than one client, so a single install can serve several. See [Coding agent assembly](../researchs/coding-agent-assembly.md) for which mechanisms each client honors and which claims are verified.

## Select destinations, refresh, and verify

Use `--home` to redirect the OS-home base and `--project-dir` for project-scoped targets (defaults to the current directory). Hermes gives a non-empty `HERMES_HOME` precedence; OpenClaw follows `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_PATH`. Combining `--home` with a conflicting runtime override fails before any write. This makes a disposable audit easy:

```bash
AGI_AUDIT_HOME="$(mktemp -d "${TMPDIR:-/tmp}/agi-super-team-home.XXXXXX")"
AGI_AUDIT_PROJECT="$(mktemp -d "${TMPDIR:-/tmp}/agi-super-team-project.XXXXXX")"

npx -y agi-super-team@latest --tool openclaw \
  --home "$AGI_AUDIT_HOME" --project-dir "$AGI_AUDIT_PROJECT"
npx -y agi-super-team@latest --tool openclaw \
  --home "$AGI_AUDIT_HOME" --project-dir "$AGI_AUDIT_PROJECT" --install
npx -y agi-super-team@latest --tool openclaw \
  --home "$AGI_AUDIT_HOME" --project-dir "$AGI_AUDIT_PROJECT" --doctor
```

Run the same `--install` command again to refresh managed content; use `--install --connect` when the connection and pending receipt should also be refreshed, then repeat `--doctor`. Restart or open a new task in the target client and verify that it discovers the expected Agent/Skill surface. `--doctor` verifies installed adapter artifacts, not model behavior or task quality.

## Legacy generic workspace materializer

The npm installer is the primary entry point. The older `install.sh` path remains useful when you want harness-neutral, inspectable role workspaces instead of a client adapter. Preview is the default and writes nothing:

```bash
git clone --depth 1 --branch main https://github.com/aAAaqwq/AGI-Super-Team.git
cd AGI-Super-Team
./install.sh --source "$PWD" --destination /path/to/review-workspace solo-founder
```

Inspect the selected Agents and destinations, then apply only when they match your intent:

```bash
./install.sh --source "$PWD" --destination /path/to/review-workspace --apply solo-founder
```

The generic installer validates every required file before publishing staged workspaces, preserves existing persona and skill files, and rejects dangerous source or destination symlinks. The manifest separates portable `required`/`optional` Skills from `harnessSpecific` catalog entries and unbundled external recommendations; generic installs copy only classes that pass the portability contract. See [setup.md](../../setup.md) for prerequisites, updates, and recovery.

**Success:** the preview writes nothing; apply creates three inspectable role workspaces without overwriting existing files.
