<p align="right"><a href="./README_CN.md">🇨🇳 中文</a> · <a href="./README.es-ES.md">Español</a></p>

<p align="center">
  <img src="docs/assets/team-intelligence.webp" alt="AGI Super Team: an organized cross-harness team of agents and skills" width="900">
</p>

<p align="center"><img src="docs/assets/logo-intelligence.webp" width="64" height="64" alt="AGI Super Team logo"></p>

<h1 align="center">AGI Super Team</h1>

<p align="center"><strong>An organized, installable team of Agents + Skills for local AI agent frameworks.</strong></p>

<p align="center">
  Give one brief. The CEO routes executives, executives dispatch specialists, Skills supply methods, and an independent Governor reviews the result.
</p>

AGI Super Team is a versioned **Agents + Skills team system**, not a Codex-only plugin. One organizational contract — **14 top-level roles, 92 optional specialists, 8 outcome Teams, reusable Skills, and explicit human approval** — installs into **22 local AI coding clients** (Claude Code, Codex, OpenClaw, Hermes, DeepSeek Harness, and 17 more) through explicit adapters. Each adapter maps that contract to what the target client actually supports.

The repository owns versioned instructions, selection rules, and safe installation. Your AI client owns the model, tools, credentials, and execution. A separate runtime layer under [`runtime/ast-conductor/`](./runtime/ast-conductor/) is in development preview and will consume this canonical contract read-only; it is not a second content authority.

[**Explore the website →**](https://aaaaqwq.github.io/AGI-Super-Team/)

## See what your team actually does

Ask for a landing page. Get a scoped brief, working files, and a review you can inspect. This is an illustrative workflow, not a log of a completed run.

![Example workflow: CEO and CPO scope a landing page; PE and specialists build it; Governor reviews; you decide the next step.](./docs/assets/team-workflow.svg)

| Your goal | Work to expect | Team |
|---|---|---|
| Build a product | Product brief → implementation → review | [product-delivery](./starter-kits/product-delivery/) |
| Create a content series | Source notes → channel-ready drafts → claims review | [content-creator](./starter-kits/content-creator/) |
| Research a decision | Question → evidence map → decision memo | [research-decision](./starter-kits/research-decision/) |

## 🧠 The system in one minute

| Layer | What you get | Why it matters |
|---|---|---|
| **🧩 Skills** | Canonical physical `SKILL.md` files grouped into 14 outcome categories | Reuse focused playbooks instead of rebuilding instructions for every task |
| **🤖 Agents** | 14 top-level role packs plus 92 optional direct specialists with exact routing and source locks | Give planning, engineering, product, content, research, and review clear ownership |
| **🔁 Team packs** | 8 manifest-driven outcome Teams, from Solo Founder to Full Team | Start with the smallest team that can own the outcome instead of loading everything |

<p>
  <a href="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml"><img src="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml/badge.svg" alt="Repository contracts"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT license"></a>
  <a href="https://awesome-llm.su/en/projects/aAAaqwq/AGI-Super-Team"><img src="https://awesome-llm.su/badge/aAAaqwq/AGI-Super-Team.svg" alt="Awesome LLM Projects"></a>
  <img src="https://img.shields.io/badge/outcome%20fixture-validation%20pending-64748b" alt="Outcome fixture validation pending">
</p>

Team, C-suite, Subagents, and Skills form an outcome-driven graph rather than a directory inheritance chain. A Team selects the smallest sufficient C-suite; each executive receives assigned Skills on one branch and an allowlisted specialist roster on another; all evidence flows through an independent Governor gate.

```mermaid
flowchart TD
  O["Outcome / Brief"] --> C["Coordinator scopes"]
  C --> T["Team Kit<br/>roster, outputs, checks"]
  T --> CEO["CEO coordinator"]
  CEO --> M["Smallest sufficient C-suite"]
  CEO --> G["Independent Governor"]
  M -->|"role assignment"| SK["Canonical Skills<br/>reusable methods"]
  M -->|"bounded delegation"| L["Direct Subagents<br/>domain specialists"]
  L --> RI["Specialist role contract<br/>trigger, inputs, outputs, boundary"]
  SK --> W["Evidence-backed work"]
  RI --> W
  W --> G
  G --> CEO
  CEO --> H["Human approval<br/>release, money, credentials, irreversible actions"]
```

Skills and Subagents are parallel capability branches beneath a C-suite role, not an automatic `Subagent → Skill` inheritance chain. See [How Teams, C-suite Agents, Subagents, and Skills connect](./docs/guides/team-agent-skill-architecture.md) for the contract compiler, runtime sequence, framework mappings, and invariants.

## 🎯 Start with an outcome

Choose the army that matches the outcome. Each Team has a CEO coordinator, a bounded executive core, an independent Governor gate, and access to additional executives or specialists when a named evidence gap requires them.

| Team army | Give it | Intended evaluation outputs | Core team |
|---|---|---|---|
| [🚀 Solo Founder](./starter-kits/solo-founder/) | A bounded product idea or launch brief | Product decision, test-first plan, launch evidence, Governor decision | CEO, CPO, PE, Governor |
| [✍️ Content Creator](./starter-kits/content-creator/) | Approved sources, audience, and channel | Evidence brief, channel-ready drafts, measurement plan, claims review | CEO, CRO, CCO, CMO, Governor |
| [📊 Quant Research](./starter-kits/quant-trader/) | A hypothesis and historical data | Reproducible backtest specification, risk memo, independent gate | CEO, CQO, CDO, CFO, Governor |
| [🧱 Product Delivery](./starter-kits/product-delivery/) | A validated user problem and delivery constraints | Product brief, architecture decision, tested change, release handoff | CEO, CPO, CTO, PE, Governor |
| [🔬 Research Decision](./starter-kits/research-decision/) | A consequential question and decision criteria | Research plan, evidence map, cited synthesis, decision memo | CEO, CRO, CDO, Governor |
| [📣 Go To Market](./starter-kits/go-to-market/) | Validated positioning and a launch/revenue objective | Positioning brief, launch assets, revenue experiment, risk gate | CEO, CPO, CMO, CCO, CSO, Governor |
| [🚨 Operations Response](./starter-kits/operations-response/) | A bounded incident or delivery failure | Incident scope, containment, verified recovery, post-incident review | CEO, COO, CTO, PE, Governor |
| [🏛️ Executive Team](./starter-kits/full-team/) | A cross-functional company brief | Executive routing plan, specialist artifacts, independent review, verified handoff | All 14 top-level roles available; CEO coordinates, Governor reviews |

Start with the smallest complete army that can own the outcome. `full-team` makes all 14 top-level roles eligible, but the CEO still dispatches only the roles and specialists justified by the brief.

## ✨ Browse Skills by provenance

Choose a trust boundary before browsing by topic. Provenance labels describe reviewed origin evidence; they do not claim runtime verification.

| [Project original](./catalog/#project-original-skills) | [Adapted](./catalog/#adapted-skills) | [Collected](./catalog/#collected-skills) | [Unknown origin](./catalog/#unknown-origin-skills) |
|---|---|---|---|
| Digest-backed first-party work | Modified from a named source | Preserved from a named source | Awaiting source review |

## 🧭 Browse skills by outcome

The root README stays curated. Use the generated catalog when you need the complete, searchable inventory.

| Build and operate | Reach and create | Decide and automate |
|---|---|---|
| [🤖 AI Agents & Orchestration](./catalog/#ai-agents-orchestration) | [📈 Marketing, SEO & Growth](./catalog/#marketing-seo-growth) | [📊 Data, Analytics & Research](./catalog/#data-analytics-research) |
| [💻 Software Engineering](./catalog/#software-engineering) | [✍️ Content, Media & Publishing](./catalog/#content-media-publishing) | [🧭 Business Operations & Strategy](./catalog/#business-operations-strategy) |
| [☁️ Cloud, DevOps & Reliability](./catalog/#cloud-devops-reliability) | [🤝 Sales, CRM & Customer Success](./catalog/#sales-crm-customer-success) | [⚙️ Apps & Workflow Automation](./catalog/#apps-workflow-automation) |
| [🛡️ Security, Privacy & Legal](./catalog/#security-privacy-legal) | [🎨 Product, Design & UX](./catalog/#product-design-ux) | [💹 Finance, Trading & Markets](./catalog/#finance-trading-markets) |
| [🧰 Specialized Domains & Utilities](./catalog/#general-utilities) | [🇨🇳 Chinese Platform Workflows](./catalog/#chinese-platform-workflows) | |

Explore the repository by depth:

| Path | Best for |
|---|---|
| [Skills overview](./skills/) | Support levels, bounded starting points, and discovery guidance |
| [Generated skill catalog](./catalog/) | Every canonical physical skill grouped by task outcome |
| [Agents](./agents/) | Persona, identity, workflow, and tool guidance |
| [Practical guides](./docs/guides/) | Codex, Claude Code, compatibility, team choice, and workflow boundaries |
| [Cookbooks](./cookbook/) | Longer material for content, prompts, research, and quantitative workflows |
| [Architecture map](./ARCHITECTURE.md) | Sources of truth, generated outputs, public entry points, and change ownership |
| [Team / Agent / Skill linking model](./docs/guides/team-agent-skill-architecture.md) | Team selection, Manager routing, Skill assignment, Adapter compilation, and runtime delegation |
| [Shared language](./CONTEXT.md) | Module, Interface, Adapter, evidence, and product terminology |

To compare reviewed external skill sources before installing one, see [`agent-skill-repository-index`](./skills/agent-skill-repository-index/).

<a id="coding-agent-quick-start"></a>
## ⚡ Quick Start for Coding Agents

Paste this prompt into Claude Code, Codex, OpenClaw, or another coding agent. It authorizes installation only after a clean preview.

```text
Install AGI Super Team from https://github.com/aAAaqwq/AGI-Super-Team into this coding-agent environment.

1. Detect the current client and run `npx -y agi-super-team@latest --list-tools`.
2. Choose exactly one matching adapter. Never use `--all-tools` for this installation.
3. If this client supports native subagents, include `--all-subagents`; otherwise omit it and state the limitation.
4. Run the selected command without `--install` first. Show the resolved package version, destinations, managed files, and conflicts.
5. If the target is unambiguous and the preview is clean, run the same selection with `--install --connect`, then run a separate `--doctor` check.
6. Stop instead of overwriting unmanaged files, using credentials, or guessing when the framework or destination is unclear.
7. Report what was installed, whether native delegation is available, and whether I must restart or open a new task.
```

## 🐝 Run your first swarm

After installation, restart the client or open a new task. Start with this reusable prompt:

```text
Swarm agents: <your outcome>

Act as the CEO coordinator.
- Define the outcome and acceptance checks.
- Choose the smallest sufficient team.
- Parallelize only independent work with explicit file ownership.
- Use Skills as methods and require an independent Governor review.
- Synthesize one verified result.

If native multi-agent delegation is unavailable, execute the same role plan sequentially and say so. Do not publish, deploy, spend money, use credentials, or take irreversible action without my approval.
```

`Swarm agents:` is the routing cue, not a promise of unlimited parallelism. The installed framework controls actual concurrency, nesting, tools, and model access.

<a id="install-into-your-agent-framework"></a>
<a id="manual-cli-installation"></a>
## 🛠️ Manual CLI installation

Preview writes nothing; `--install` is the only write boundary. Replace `claude-code` with an ID from `--list-tools`.

```bash
npx -y agi-super-team@latest --list-tools
npx -y agi-super-team@latest --tool claude-code                  # preview
npx -y agi-super-team@latest --tool claude-code --install --connect
npx -y agi-super-team@latest --tool claude-code --doctor         # verify
```

The npm package carries the full Skill library and keeps its `SKILL.md` entrypoints discoverable, together with `catalog/skill-index.json`. By default it installs only the Skills assigned to the selected Agents by `config/team-manifest.json`; use `--skill <name>` for individual Skills, `--all-skills` for the whole library, and `--list-skills` to list every name. Browse the provenance-backed [Daniel's Original Skills](./skills/original/) collection for reviewed first-party work.

Use `--all-tools` only when you intentionally want every global and project adapter. For reproducible pipelines, resolve and pin an exact version:

```bash
AGI_VERSION="$(npm view agi-super-team version)"
npx -y "agi-super-team@${AGI_VERSION}" --tool claude-code --install --connect
```

`npm view agi-super-team version` shows what `@latest` resolves to; `node -p "require('./package.json').version"` shows this source tree. Dist-tags other than `latest` are not guaranteed to point at a current release; see the [dated 1.5.0 release diagnosis](./docs/guides/npm-release-status.md) for one recovery example.

### Pick your framework

Five frameworks carry the full harness Adapter contract, including native Agent generation and a connection receipt:

| Platform | `--tool` | Installed capability |
|---|---|---|
| Claude Code | `claude-code` | Native Markdown Agents + canonical Skills + Claude orchestrator |
| Codex | `codex` | Main-session CEO + native TOML Agents + canonical Skills |
| OpenClaw | `openclaw` | Namespaced Agent workspaces + canonical Skills + safe config merge |
| Hermes Agent | `hermes` | Role Skills + canonical Skills + Profiles/Kanban blueprints |
| DeepSeek Harness | `dsh` | Declarative cordis patch enabling the Skill root + AGENTS.md CEO block + preset |

`--install` materializes files; `--install --connect` also writes a connection receipt. OpenClaw dry-runs and then upserts managed `agents.list` entries while preserving unmanaged Agents and creating no channel bindings. Claude and Codex use filesystem discovery. Hermes emits blueprints but does not create Profiles, Cron jobs, or a Gateway. See the [primary harness Adapter guide](./docs/guides/harness-adapters.md) for paths, permissions, and receipt requirements.

Optional executive subagent groups install with the same flags on any `--tool`:

```bash
npx -y agi-super-team@latest --tool <id> --with-subagents cto
npx -y agi-super-team@latest --tool <id> --all-subagents --install
```

The other seventeen targets, the full 22-adapter matrix, subagent routing tables, ecosystem plugins, destination overrides, and the legacy `install.sh` path are documented in [All 22 adapter targets and advanced installation](./docs/guides/adapter-matrix.md). Cursor and Antigravity are experimental. Adapters install files; they do not prove that a client loaded or executed them.

<p align="center">
  <a href="#coding-agent-quick-start"><strong>Install the team</strong></a>&nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="./.codex/INDEX.md">Inspect the Codex package</a>
</p>

## ✅ What is useful today

You can browse a deterministic skill catalog, inspect every Agent instruction, preview a manifest-selected team, and assemble local role workspaces without overwriting existing files.

| Claim | Evidence | Status |
|---|---|---|
| Repository inventory, counts, and references | `npm run validate -- --warnings-as-errors` | **Verified in this checkout** |
| Generic installer preview, preflight, no-clobber, and staging | `npm test` | **Verified in this checkout** |
| Generated catalog covers the canonical inventory | `npm run check:skills` | **Verified in this checkout** |
| Primary-outcome classification agrees with the fixed reviewed set | [Gold Set method](./docs/skill-taxonomy-gold-set.md) + [generated report](./catalog/skill-taxonomy-evaluation.json) | **Reviewed-set gate passed in this checkout** |
| Client loading for an adapter without a matching receipt | Revision-matched harness receipt | **Validation pending** |
| Task quality or business outcome | Public fixture, baseline, rubric, and artifacts | **Validation pending** |

## 🧾 Reproducible installation receipt

Create a disposable destination, prove preview wrote nothing, apply, and verify the three expected Solo Founder workspaces:

```bash
AGI_SOLO_DEST="$(mktemp -d "${TMPDIR:-/tmp}/agi-solo-founder.XXXXXX")"

./install.sh --source "$PWD" --destination "$AGI_SOLO_DEST" solo-founder
test -z "$(find "$AGI_SOLO_DEST" -mindepth 1 -print -quit)"

./install.sh --source "$PWD" --destination "$AGI_SOLO_DEST" --apply solo-founder
test -f "$AGI_SOLO_DEST/workspace-ceo/SOUL.md"
test -f "$AGI_SOLO_DEST/workspace-pe/SOUL.md"
test -f "$AGI_SOLO_DEST/workspace-cco/SOUL.md"

python3 -m venv .venv
. .venv/bin/activate
python -m pip install --requirement requirements-dev.txt
npm test
npm run validate -- --warnings-as-errors
npm run check:skills
npm run check:taxonomy-evaluation
npm run check:architecture
```

This receipt proves manifest-driven selection, preview safety, staged copying, and repository integrity for the inspected checkout and destination state. It does not prove harness loading, task quality, or business outcomes.

<details>
<summary><strong>👀 See the preview → apply → verify storyboard</strong></summary>

<p align="center">
  <img src="assets/demo-install.gif" alt="Terminal storyboard showing a read-only preview, explicit apply, and repository checks" width="900">
</p>

The animation uses sanitized paths and is illustrative, not runtime evidence. Read the [storyboard transcript](./assets/demo-install.txt).

</details>

## 🗂️ Repository architecture

```mermaid
flowchart LR
  subgraph R["AGI Super Team repository: asset plane (content authority)"]
    S["skills/<br/>reusable playbooks"]
    A["agents/<br/>14 top-level roles + 92 optional specialists"]
    M["team-manifest.json<br/>8 kits + skill mappings"]
    C["plugins/agi-super-team-codex/<br/>curated Codex package"]
  end

  S --> I["install.sh<br/>preview → preflight → staged copy"]
  A --> I
  M --> I
  I --> W["workspace-agent<br/>inspectable local files"]
  W --> H["External harness<br/>model + tools + execution"]
  C --> H
  H --> O["Task artifacts<br/>behavioral evidence pending"]

  S --> G["Catalog generator"]
  M --> G
  G --> K["catalog/<br/>generated discovery index"]

  S --> V["Validator + tests"]
  A --> V
  M --> V
  I --> V
  V --> E["Repository receipt<br/>structure + install safety"]

  subgraph RT["Runtime plane: runtime/ast-conductor/ (preview)"]
    AST["AST Conductor<br/>independent package + CI"]
  end
  S -. "read-only canonical input" .-> AST
  M -. "read-only canonical input" .-> AST
```

Sources of truth: [`config/team-manifest.json`](./config/team-manifest.json) owns Agents, kits, and Skill assignments; [`config/repository-architecture.json`](./config/repository-architecture.json) owns Modules, path owners, generated lineage, and Adapter status; [`scripts/repository_model.py`](./scripts/repository_model.py) is the shared inventory model used by validation and generation. [`agents/`](./agents/) and [`skills/`](./skills/) are authored inputs; [`catalog/`](./catalog/) is generated output and never an inventory source; [`config/external-skill-sources.json`](./config/external-skill-sources.json) records tombstones for removed machine-local links, including unresolved provenance fields. README text and generated catalog files are not inventory sources.

The runtime plane is registered as `implementation` (never generated output, navigation, or authored authority). It reads these authorities read-only and never contributes a canonical `SKILL.md` entrypoint.

## 🧱 Runtime layer (in development, preview)

[`runtime/ast-conductor/`](./runtime/ast-conductor/) is an independent package (separate workspace and CI job) for the AST Conductor orchestration runtime. It is designed to read canonical `config/` and `skills/` contracts read-only, and later releases will provide `ast chat` and `ast run`. No `ast` command is available or shipped from this repository yet, and the runtime layer does not affect the canonical Skill inventory. See the [runtime package README](./runtime/ast-conductor/README.md).

## 🧠 Team topology

```text
Founder / operator
└── CEO: coordination and quality gates
    ├── CTO / PE: architecture and implementation
    ├── CPO / CCO / CMO: product, content, and growth
    ├── CQO / CFO / CDO: quantitative research, finance, and data
    ├── CLO / CRO / CSO / COO: legal, research, sales, and operations
    └── Governor: independent review and escalation
```

Mentor names are creative framing. They do not imply affiliation, endorsement, or guaranteed imitation.

## 🔌 Choose a distribution

Use the [one-prompt Coding Agent installer](#coding-agent-quick-start) or the [npm installer](#manual-cli-installation) for a named Agent framework. Use the [curated Codex package](./.codex/INDEX.md) for Codex-specific details, or the [legacy generic workspace materializer](./docs/guides/adapter-matrix.md) for harness-neutral files. The [Claude Code guide](./docs/guides/claude-code-install.html) and [Harness compatibility guide](./docs/guides/harness-compatibility.html) provide background; current Adapter manifests and commit-matched receipts govern support claims.

The generic path requires Bash and Node.js; repository verification also requires npm and Python 3. Adapter presence never establishes feature parity.

## 🛡️ Boundaries and human approval

The asset layer of AGI Super Team is not a model, autonomous orchestrator, or agent runtime; the optional runtime layer under `runtime/ast-conductor/` is a separate development-preview package and does not change the asset-layer boundary. Installing files does not make a harness load or execute them automatically.

- Preview is the default and performs no writes; `--install` is the explicit write boundary. Reapplying the same selection is idempotent, differing managed destinations are backed up first, symlinked or unsafe destinations are refused, and `--no-agents` / `--no-skills` can narrow the payload. Backups are local recovery aids, not a complete snapshot or uninstall system.
- Inspect third-party commands and dependencies before execution.
- Never place credentials, private data, browser sessions, or production configuration in a skill or issue.
- Keep financial workflows in research or paper-trading environments until independently validated.
- Require explicit human approval for posts, messages, transactions, deployments, and destructive operations.
- Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/aAAaqwq/AGI-Super-Team/security/advisories/new).

The adapter design was inspired in part by [`jnMetaCode/agency-agents-zh`](https://github.com/jnMetaCode/agency-agents-zh) at fixed commit [`2ecfabf8`](https://github.com/jnMetaCode/agency-agents-zh/commit/2ecfabf8e944ccdfed63ad8c44d5241290af6977).

## 🤝 Contribute and get help

- [Report a reproducible issue](https://github.com/aAAaqwq/AGI-Super-Team/issues/new/choose)
- [Contributing and provenance](./CONTRIBUTING.md)
- [Setup and recovery](./setup.md)
- [Security policy](./SECURITY.md)
- [MIT License](./LICENSE)

Eight datasets in this repository — the skill catalog, agent indexes, harness packages, quality and taxonomy reports among them — are generated from `skills/` and `config/` and committed alongside them. Enable the pre-commit hook once per clone so that editing either directory regenerates them instead of letting them drift:

```bash
git config core.hooksPath .githooks
```

The hook regenerates that derived data on commits touching `skills/` or `config/`, stages what it rewrote, and blocks the commit when a generator fails or when the change pushes a metric past the quality-baseline ratchet. It is not enabled by default — `core.hooksPath` is per-clone state — so run the command above after cloning. See [CONTRIBUTING.md](./CONTRIBUTING.md) for both guards and the manual fallback.

## ⭐ GitHub Stars

Track AGI Super Team's public star trend over time. The live visualization is provided by Star History; click the chart to inspect the interactive timeline.

<p align="center">
  <a href="https://www.star-history.com/?type=date&amp;legend=top-left&amp;repos=aAAaqwq%2FAGI-Super-Team">
    <img src="https://api.star-history.com/svg?repos=aAAaqwq/AGI-Super-Team&amp;type=Date&amp;legend=top-left" alt="AGI Super Team Star History chart">
  </a>
  <br>
  <sub>Live chart by Star History · <a href="https://github.com/aAAaqwq/AGI-Super-Team/stargazers">View Stargazers on GitHub</a></sub>
</p>

If AGI Super Team has genuinely saved you time, feel free to [Star the repository](https://github.com/aAAaqwq/AGI-Super-Team) so you can find it again.
