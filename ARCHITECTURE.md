# 🗺️ Repository architecture

AGI Super Team is organized as two planes:

- **Asset plane (content authority).** Versioned instructions, team composition, safe packaging, discovery indexes, and verification evidence. `skills/`, `agents/`, `config/`, and `catalog/` keep the roles and sources of truth below; the asset plane is not an agent runtime.
- **Runtime plane (implementation, preview).** `runtime/ast-conductor/` is an independent package, workspace root, and CI job with its own `ast` binary. It implements orchestration by **read-only consuming** the canonical `config/*.json` and `skills/*/SKILL.md`. It never contributes canonical `SKILL.md` entrypoints, is never a content authority, and does not change canonical skill counts, catalog discovery, or asset-plane validation. Its preview entry is documented in the root READMEs; no runtime command is available yet.

Start with the shared [repository context](./CONTEXT.md). The machine-readable ownership contract is [`config/repository-architecture.json`](./config/repository-architecture.json), and consequential choices are recorded in [`docs/adr/`](./docs/adr/).

## The layers

| Layer | Authored source | Consumer | Contract |
|---|---|---|---|
| Reusable instructions | `skills/*/SKILL.md` | Catalog, Agents, distributions | Tracked physical entrypoint; no symlink |
| Team composition | `agents/`, `starter-kits/`, `config/team-manifest.json` | Generic installer and docs | Manifest is roster and kit authority |
| Distribution | `bin/adapters/`, `config/harness-adapters/`, curated plugin manifests | External harnesses | Presence is not compatibility evidence |
| Verification evidence | `scripts/`, `tests/`, CI | Maintainers and release gates | Structural checks do not imply runtime outcomes |
| Discovery and navigation | `catalog/`, `docs/`, README indexes | Humans, search, coding agents | Generated files never become source authority |
| Runtime implementation (separate plane) | `runtime/ast-conductor/` package source | `ast` CLI, project `.ast/` overlays, runtime CI | Read-only consumer of canonical contracts; not content authority; no `SKILL.md` contribution |

```mermaid
flowchart LR
  subgraph Inputs["Authored inputs"]
    Skills["skills/"]
    Agents["agents/"]
    Manifest["config/team-manifest.json"]
    Taxonomy["config/skill-taxonomy.json"]
  end

  Manifest --> Installer["install.sh"]
  Skills --> Installer
  Agents --> Installer
  Installer --> Workspace["Generic workspace files"]

  Skills --> CatalogBuilder["Catalog builder"]
  Taxonomy --> CatalogBuilder
  Manifest --> CatalogBuilder
  CatalogBuilder --> Catalog["catalog/ generated output"]

  Skills --> Validator["Repository validator"]
  Agents --> Validator
  Manifest --> Validator
  Validator --> Receipt["Repository evidence"]

  Contract["Canonical Team Contract"]
  Contract --> Adapters["Claude / Codex / OpenClaw / Hermes Adapters"]
  Adapters --> Harness["External harness"]
  Adapters --> AdapterReceipt["Connection + pending runtime receipt"]
  Workspace --> Harness

  subgraph Runtime["Runtime plane: independent package + CI"]
    RuntimePkg["runtime/ast-conductor/<br/>implementation (preview)"]
  end
  Skills -. "read-only canonical input" .-> RuntimePkg
  Manifest -. "read-only canonical input" .-> RuntimePkg

  Skills --> QualityAudit["Skill quality audit"]
  QualityBaseline["config/skill-quality-baseline.json"] --> QualityAudit
  QualityAudit --> QualityReport["catalog/skill-quality.json"]
  QualityReport --> QualityGate["CI quality gate"]
```

## Sources of truth

- Team and kit membership: [`config/team-manifest.json`](./config/team-manifest.json)
- Skill category and candidate risk signals: [`config/skill-taxonomy.json`](./config/skill-taxonomy.json)
- Reviewed classification labels and fixed sample membership: [`config/skill-taxonomy-gold.json`](./config/skill-taxonomy-gold.json)
- Canonical physical skill inventory: tracked `skills/*/SKILL.md` files interpreted by [`scripts/repository_model.py`](./scripts/repository_model.py)
- Removed machine-local link tombstones: [`config/external-skill-sources.json`](./config/external-skill-sources.json); nullable source fields are not provenance
- Generated catalog: [`catalog/`](./catalog/) is an output, never a source
- Runtime implementation: [`runtime/ast-conductor/`](./runtime/ast-conductor/) reads the authorities above read-only; it is never a source for skills, roster, taxonomy, catalog content, or install behavior

README counts, badges, plugin manifests, and generated JSON must not override these authorities.

## Asset plane and runtime plane boundaries

- **Authority stays in the asset plane.** `skills/`, `agents/`, `config/`, and the generated `catalog/` keep their existing ownership; runtime code cannot rewrite or shadow them.
- **Runtime is a separate implementation.** `runtime/ast-conductor/` has its own package, workspace, tests, and CI job. It may add orchestration, executors, memory, and CLI code; it must not add canonical `skills/`, `agents/`, or `config/team-manifest.json` files.
- **No canonical `SKILL.md` in the runtime tree.** Example fixtures under `runtime/ast-conductor/examples/**/.ast/skills/` may contain local `SKILL.md` files, but they are never discovered by canonical skill scanning or counted in the physical skill inventory.
- **Dependency direction is one-way.** The runtime plane reads canonical asset contracts through a pinned, hashed snapshot; asset-plane execution surfaces (`install.sh`, `config/team-manifest.json`, `config/agent-hierarchy.json`, and canonical skill/catalog scripts) must not depend on `runtime/`.
- **Project customization lives in `<project>/.ast/`.** Local roles, skills, and overlays are declared per project; they do not create a second canonical roster in the runtime package.
- **Registration is explicit.** The architecture contract registers `runtime` and `runtime/ast-conductor` with the `implementation` role and no authority. They are never classified as generated output, public navigation, or an authored authority.

## Module classification

| Module | Interface | Implementation | Depth / leverage |
|---|---|---|---|
| Canonical skill library | tracked physical `skills/<id>/SKILL.md` | `skills/` | Foundational; consumed by every pack and catalog |
| Team composition | `config/team-manifest.json` | `agents/`, `starter-kits/` | Composed; one roster drives installer and validation |
| Safe installation | `./install.sh … <kit-or-agent>` | `install.sh`, installer fixtures | Composed; one safety boundary protects every deployment |
| Catalog discovery | taxonomy + fixed reviewed labels in; Markdown/JSON index + agreement report out | taxonomy, Gold Set, builders, `catalog/` | Composed; one rule set serves human and machine discovery with a separate semantic regression contract |
| Distribution Adapters | `renderAdapterArtifacts` + `buildConnectionSpec` | `bin/adapters/`, `config/harness-adapters/`, curated plugins | Boundary; isolates harness conventions from canonical content |
| Verification evidence | `npm test`, `npm run validate:strict` | `scripts/`, `tests/`, CI | Foundational; prevents drift across public surfaces |
| Public navigation | README routes and maintained Pages | README files, `docs/`, `cookbook/`, `assets/` | Boundary; keeps copied claims out of source authority |
| Governance memory | context, architecture, ADRs | `CONTEXT.md`, this file, `docs/adr/` | Foundational; preserves language and decisions |
| AST Conductor runtime | independent package interface at `runtime/ast-conductor/` with its own CI (bin `ast` planned) | `runtime/ast-conductor/` | Boundary; adds a runtime implementation outside content authority and canonical counts |

The registry also records each primary path role: `authored-authority`, `authored-source`, `generated-output`, `distribution-adapter`, `implementation`, `evidence`, `public-navigation`, or `governance`. The runtime tree is recorded as `implementation` with `authority: false`.

## Important seams and Adapters

- `team-manifest portability class → install.sh selection → workspace Skills + generated TOOLS.md` is the generic-install Seam; only `required` and `optional` cross it.
- `team-manifest assignments → catalog builder → skill-index assignments + portability_class` is the human/machine classification Seam.
- `skill-taxonomy → catalog builder → catalog/` is a generated discovery Seam.
- `fixed Gold labels + generated skill index → taxonomy evaluator → reviewed-set agreement report` is a semantic-regression Seam. It measures label agreement, not runtime quality.
- Root full-library harness manifests are legacy or manifest-only Adapters.
- The four primary external Adapters consume canonical Agents and assigned physical Skills without modifying either source tree. They emit native artifacts, a connection spec, and a pending receipt contract.
- `--connect` only performs harness-specific structural wiring. OpenClaw uses previewed `agents.list` upsert with unmanaged-Agent preservation and no bindings; Claude/Codex use filesystem discovery; Hermes remains blueprint-only.
- `plugins/agi-super-team-codex/` is an independently curated Codex Adapter; it remains manifest-only until a matching client receipt exists.
- `canonical config + skills → pinned read-only snapshot → runtime/ast-conductor/` is the runtime-contract Seam. Asset-plane validators, catalog builders, and the installer stay on the asset side of this Seam and never consume runtime output.
- `CHARTER.md` and `COLLABORATION.md` are required shared generic-workspace inputs. Installed role packs use relative links to them.

## Public entry points

```text
README.md
├── setup.md                         generic preview and apply
├── .codex/INDEX.md                  curated Codex distribution
├── starter-kits/README.md           choose an outcome
├── skills/README.md                 support, portability, and discovery
│   └── catalog/README.md            complete generated inventory
├── agents/README.md                 generic role packs
├── cookbook/README.md               long-form references
├── runtime/ast-conductor/README.md  runtime layer (independent package, preview)
└── docs/guides/index.html           maintained editorial guides
```

Legacy root documents may remain as stable routing paths. They must not duplicate current install commands or inventory facts.

## Deletion tests

| Remove | Expected impact | Architectural conclusion |
|---|---|---|
| `config/team-manifest.json` | Installer, catalog usage, and validator must fail before writes | High-Depth authority Interface |
| `config/skill-taxonomy.json` | Catalog build/check must fail | Authored classification authority |
| `config/skill-taxonomy-gold.json` | Semantic evaluation must fail closed | Reviewed, fixed-membership evaluation authority |
| `catalog/` | `npm run build:skills` recreates discovery outputs; `npm run build:skill-quality` recreates the quality report | Generated outputs, never authority |
| One distribution Adapter | Only that harness surface is lost | Adapter boundary is local |
| `CHARTER.md` or `COLLABORATION.md` | Installer preflight must fail with zero writes | Required shared installation Seam |
| A runtime receipt | Source content stays valid but `Verified` disappears | Evidence is not source truth |
| `runtime/ast-conductor/` | Asset validation, skill count, catalog, and installation remain unchanged; only the `ast` runtime and its CI disappear | Separate implementation plane; removing it must not alter content authority |

## Change map

| When changing | Update | Verify |
|---|---|---|
| Agent or kit membership | `config/team-manifest.json`, referenced Agent files | `npm run validate -- --warnings-as-errors` |
| Skill metadata or taxonomy | Skill `SKILL.md`, taxonomy, and reviewed label only when its source changed | `npm run check:skills`, `npm run check:skill-quality`, and `npm run check:taxonomy-evaluation` |
| Generic installer behavior | `install.sh` and installer fixtures | `npm run test:installer` |
| Curated Codex package | `plugins/agi-super-team-codex/` and its index | Repository tests plus client receipt when available |
| Site data or SEO | `docs/`, data builder, site contracts | `npm run test:repository` |
| Repository boundary or path role | architecture registry, context, relevant ADR | `npm run check:architecture` |
| Runtime layer boundary or entry | `runtime/ast-conductor/` (its own package and CI), architecture registry, root README runtime entry | `npm run check:architecture`, `npm run validate:strict` |

## Contract score boundary

`npm run check:architecture` measures automated architecture-classification contracts: path ownership, authority separation, generated lineage, Adapter status, navigation, decision memory, and taxonomy debt ceilings. `npm run check:taxonomy-evaluation` separately measures agreement with the fixed reviewed Gold Set. Neither score proves Skill quality, safety, clean harness installs, fixture outcomes, or external beta evidence. The runtime layer is covered by its own package tests and CI job; the asset-plane score only verifies that runtime paths are registered and isolated from content authority.

## Current deepening candidates

1. Validated repository configuration Module
2. Installer deployment-plan Module
3. Distribution inventory Module
4. Skill evidence and review Module
5. Guide publication Module

These are exploration candidates, not approved interfaces. The current low-risk priority is clearer ownership, deterministic evidence, and characterization tests before structural movement.
