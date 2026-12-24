<p align="right"><a href="./README.md">English</a> · <a href="./README.es-ES.md">Español</a></p>

<p align="center">
  <img src="docs/assets/team-intelligence.webp" alt="AGI Super Team：跨框架、有组织的 Agents 与 Skills 团队" width="900">
</p>

<p align="center"><img src="docs/assets/logo-intelligence.webp" width="64" height="64" alt="AGI Super Team logo"></p>

<h1 align="center">AGI Super Team</h1>

<p align="center"><strong>面向本地 AI Agent 框架的、有组织、可安装的 Agents + Skills 团队系统。</strong></p>

<p align="center">
  给一个目标：CEO 路由高管，高管调度专家，Skills 提供方法，独立 Governor 验收结果。
</p>

AGI Super Team 是一套版本化、有组织的 **Agents + Skills 团队系统**，不是 Codex 专属插件。同一套组织契约——**14 个顶层角色、92 个可选直属专家、8 支成果型 Team、可复用 Skills 与明确人工批准**——通过 22 个明确的适配器安装进 **22 个本地 AI 编程客户端**（Claude Code、Codex、OpenClaw、Hermes、DeepSeek Harness 以及另外 17 个）。每个适配器只负责把契约映射到目标客户端真实支持的能力。

本仓库负责版本化的指令、选择规则与安全安装；模型、工具、凭据与执行由你的 AI 客户端负责。位于 [`runtime/ast-conductor/`](./runtime/ast-conductor/) 的独立运行时层处于开发预览阶段，将以只读方式消费这份 canonical 契约，不是第二份内容权威源。

[**浏览官网 →**](https://aaaaqwq.github.io/AGI-Super-Team/)

## 一个真实任务，团队具体做什么？

例如你说：“为我的产品做一个落地页。”你会拿到一份界定范围的简报、可检查的文件和一份评审结果。下面展示协作方式，不代表已完成的运行记录。

![落地页任务示例：CEO 与 CPO 确定范围；PE 与专家制作页面；Governor 独立复核；由你决定下一步。](./docs/assets/team-workflow-zh.svg)

| 你想做什么 | 可以期待的交付物 | 选择 Team |
|---|---|---|
| 做一个产品 | 产品简报 → 实现文件 → 评审记录 | [product-delivery](./starter-kits/product-delivery/) |
| 做一组内容 | 来源笔记 → 分渠道成稿 → 主张核验 | [content-creator](./starter-kits/content-creator/) |
| 研究一个决策 | 研究问题 → 证据地图 → 决策备忘录 | [research-decision](./starter-kits/research-decision/) |

## 🧠 一分钟理解整个系统

| 层级 | 你会得到什么 | 为什么有用 |
|---|---|---|
| **🧩 Skills** | 按 14 类成果组织的权威实体 `SKILL.md` | 为重复任务复用聚焦方法，不必每次重写指令 |
| **🤖 Agents** | 14 个顶层角色包 + 92 个可选直属专家，包含人格、工作流、精确路由和来源锁 | 让规划、工程、产品、内容、研究和审查拥有明确负责人 |
| **🔁 Team Packs** | 8 个由 manifest 驱动的成果型 Team，覆盖 Solo Founder 到 Full Team | 围绕成果启用最小充分团队，而不是一开始加载全部角色 |

<p>
  <a href="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml"><img src="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml/badge.svg" alt="仓库契约"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT 许可证"></a>
  <img src="https://img.shields.io/badge/outcome%20fixture-validation%20pending-64748b" alt="成果测试样例待验证">
</p>

Team、C-suite、Subagent 与 Skill 不是目录继承链，而是一张成果驱动的连接图：Team 选择最小充分的 C-suite；每位高管一条支路获得专属 Skills，另一条支路获得允许调用的直属专家；所有产物最后进入独立 Governor 验收。

```mermaid
flowchart TD
  O["成果目标 / Brief"] --> C["协调者界定范围"]
  C --> T["Team Kit<br/>成员、产物、验收"]
  T --> CEO["CEO 协调者"]
  CEO --> M["最小充分 C-suite"]
  CEO --> G["Governor 独立复核"]
  M -->|"角色分配"| SK["Canonical Skills<br/>可复用方法"]
  M -->|"受限委派"| L["直属 Subagents<br/>领域专家"]
  L --> RI["专家角色指令<br/>触发、输入、输出、边界"]
  SK --> W["有证据的工作产物"]
  RI --> W
  W --> G
  G --> CEO
  CEO --> H["人工批准<br/>发布、资金、凭证、不可逆操作"]
```

Skills 与 Subagents 是 C-suite 下的两条并行能力支路，不是 `Subagent → Skill` 的自动继承关系。完整的配置编译过程、运行时委派时序、框架差异和安全不变量见 [Team、C-suite、Subagent 与 Skill 的连接原理](./docs/guides/team-agent-skill-architecture.md)。

## 🎯 从一个成果开始

先选择与成果匹配的军团。每支 Team 都包含 CEO 协调者、范围明确的高管核心、独立 Governor 验收门，并可在出现明确证据缺口时增加其他高管或直属专家。

| Team 军团 | 提供给它 | 预期评估产物 | 核心团队 |
|---|---|---|---|
| [🚀 Solo Founder](./starter-kits/solo-founder/) | 有边界的产品想法或发布 Brief | 产品决策、测试优先计划、发布证据、Governor 结论 | CEO、CPO、PE、Governor |
| [✍️ Content Creator](./starter-kits/content-creator/) | 已批准素材、受众与渠道 | 证据 Brief、渠道内容、衡量计划、声明审查 | CEO、CRO、CCO、CMO、Governor |
| [📊 Quant Research](./starter-kits/quant-trader/) | 研究假设与历史数据 | 可复现回测规范、风险备忘录、独立验收 | CEO、CQO、CDO、CFO、Governor |
| [🧱 Product Delivery](./starter-kits/product-delivery/) | 已验证用户问题与交付约束 | 产品 Brief、架构决策、已测试改动、发布交接 | CEO、CPO、CTO、PE、Governor |
| [🔬 Research Decision](./starter-kits/research-decision/) | 重大问题与决策标准 | 研究计划、证据地图、带引用综合、决策备忘录 | CEO、CRO、CDO、Governor |
| [📣 Go To Market](./starter-kits/go-to-market/) | 已验证定位与上市/营收目标 | 定位 Brief、上市资产、营收实验、风险门禁 | CEO、CPO、CMO、CCO、CSO、Governor |
| [🚨 Operations Response](./starter-kits/operations-response/) | 有边界的事故或交付失败 | 事故范围、遏制方案、恢复证据、事后复盘 | CEO、COO、CTO、PE、Governor |
| [🏛️ Executive Team](./starter-kits/full-team/) | 跨职能公司级 Brief | 高管路由计划、专家产物、独立审查、验证交接 | 全部 14 个顶层角色可用；CEO 协调、Governor 审查 |

优先选择能够完整负责成果的最小军团。`full-team` 会让全部 14 个顶层角色进入可选范围，但 CEO 仍只调度 Brief 有充分理由需要的角色与专家。

## ✨ 按来源浏览 Skills

先选择你能接受的来源边界，再按成果查找。来源标签表示已审查的来源证据，不等于运行时验证。

| [项目原创](./catalog/#project-original-skills) | [适配改造](./catalog/#adapted-skills) | [来源收录](./catalog/#collected-skills) | [来源待核](./catalog/#unknown-origin-skills) |
|---|---|---|---|
| 有摘要凭据的第一方作品 | 基于明确来源修改 | 保留自明确来源 | 等待来源审查 |

## 🧭 按成果浏览技能

根 README 只保留精选入口。需要完整、可检索库存时，请使用自动生成的 catalog。

| 构建与运行 | 获客与创作 | 决策与自动化 |
|---|---|---|
| [🤖 AI Agents 与编排](./catalog/#ai-agents-orchestration) | [📈 营销、SEO 与增长](./catalog/#marketing-seo-growth) | [📊 数据、分析与研究](./catalog/#data-analytics-research) |
| [💻 软件工程](./catalog/#software-engineering) | [✍️ 内容、媒体与发布](./catalog/#content-media-publishing) | [🧭 业务运营与战略](./catalog/#business-operations-strategy) |
| [☁️ 云、DevOps 与可靠性](./catalog/#cloud-devops-reliability) | [🤝 销售、CRM 与客户成功](./catalog/#sales-crm-customer-success) | [⚙️ 应用与工作流自动化](./catalog/#apps-workflow-automation) |
| [🛡️ 安全、隐私与法律](./catalog/#security-privacy-legal) | [🎨 产品、设计与 UX](./catalog/#product-design-ux) | [💹 金融、交易与市场](./catalog/#finance-trading-markets) |
| [🧰 专业领域与通用工具](./catalog/#general-utilities) | [🇨🇳 中文平台工作流](./catalog/#chinese-platform-workflows) | |

按所需深度继续探索：

| 入口 | 最适合 |
|---|---|
| [Skills 概览](./skills/) | 支持等级、范围明确的起点和发现方式 |
| [自动生成的技能目录](./catalog/) | 按任务成果组织全部权威实体技能 |
| [Agents](./agents/) | 人格、身份、工作流和工具指南 |
| [实用指南](./docs/guides/) | Codex、Claude Code、兼容性、团队选择和工作边界 |
| [专题手册](./cookbook/) | 内容、提示词、研究和量化工作流的深入材料 |
| [架构地图](./ARCHITECTURE.md) | 事实来源、生成产物、公开入口和变更责任 |
| [Team / Agent / Skill 连接原理](./docs/guides/team-agent-skill-architecture.md) | Team 选人、Manager 路由、Skill 分配、Adapter 编译与运行时委派 |
| [统一术语](./CONTEXT.md) | Module、Interface、Adapter、证据与产品术语 |

安装前想比较并筛选经过审核的外部 Skill 来源，见 [`agent-skill-repository-index`](./skills/agent-skill-repository-index/)。

<a id="coding-agent-quick-start"></a>
## ⚡ 用 Coding Agent 一键安装

把下面整段提示词粘贴给 Claude Code、Codex、OpenClaw 或其他 Coding Agent。它只在安全预览通过后授权安装。

```text
把 https://github.com/aAAaqwq/AGI-Super-Team 安装到当前 Coding Agent 环境。

1. 识别当前客户端，并运行 `npx -y agi-super-team@latest --list-tools`。
2. 只选择一个准确匹配的 Adapter；本次安装绝不使用 `--all-tools`。
3. 如果当前客户端支持原生子 Agent，则加入 `--all-subagents`；否则省略并说明限制。
4. 先运行不含 `--install` 的预览，展示实际解析的版本、目标目录、受管理文件和冲突。
5. 目标明确且预览干净时，用相同选择运行 `--install --connect`，再单独运行 `--doctor`。
6. 如果存在非托管文件覆盖、凭证需求、框架或目标目录不明确，立即停止，不得猜测。
7. 汇报安装内容、是否支持原生委派，以及是否需要重启客户端或新建任务。
```

## 🐝 用 Swarm agents 召集军团

安装后重启客户端或新建任务，再使用这段可复用提示词：

```text
Swarm agents: <你的目标>

作为 CEO 协调者：
- 定义成果和验收检查。
- 选择最小充分团队。
- 只并发处理相互独立的工作，并明确文件所有权。
- 用 Skills 提供方法，交给独立 Governor 审查。
- 最终综合为一个经过验证的结果。

如果当前环境不支持原生多 Agent 委派，就按同一角色方案顺序执行并如实说明。未经我批准，不得发布、部署、付费、使用凭证或执行不可逆操作。
```

`Swarm agents:` 是路由提示，不代表无限并发。实际并发数、嵌套深度、工具和模型权限由当前框架决定。

<a id="安装到你的-agent-框架"></a>
<a id="manual-cli-installation"></a>
## 🛠️ 手动 CLI 安装

预览默认不写文件；`--install` 是唯一的写入边界。把 `claude-code` 换成 `--list-tools` 输出的目标 ID：

```bash
npx -y agi-super-team@latest --list-tools
npx -y agi-super-team@latest --tool claude-code                  # 预览
npx -y agi-super-team@latest --tool claude-code --install --connect
npx -y agi-super-team@latest --tool claude-code --doctor         # 验证
```

npm 发行包携带完整 Skill 库，保留可发现的 `SKILL.md` 入口，并附带 `catalog/skill-index.json`。默认只把 `config/team-manifest.json` 分配给所选 Agent 的 Skills 复制到目标目录；需要单个 Skill 用 `--skill <name>`，需要整库用 `--all-skills`，`--list-skills` 可列出全部名称。经过来源审查的第一方作品可在 [Daniel 的原创 Skills](./skills/original/) 分类中查看。

只有在确实要同时写入全部全局和项目适配目标时，才使用 `--all-tools`。自动化场景先解析确切版本再固定：

```bash
AGI_VERSION="$(npm view agi-super-team version)"
npx -y "agi-super-team@${AGI_VERSION}" --tool claude-code --install --connect
```

`npm view agi-super-team version` 是 `@latest` 实际解析到的版本；`node -p "require('./package.json').version"` 是本仓库源码版本。`latest` 以外的 dist-tag 不保证指向当前版本；一次源码与 registry 不一致的带日期案例及恢复步骤见 [1.5.0 发布诊断](./docs/guides/npm-release-status.md)。

### 五个主力框架

五个框架支持完整的 harness Adapter 契约，包括原生 Agent 生成与接线凭据：

| 平台 | `--tool` | 安装能力 |
|---|---|---|
| Claude Code | `claude-code` | 原生 Markdown Agent + canonical Skills + Claude orchestrator |
| Codex | `codex` | 主会话 CEO + 原生 TOML Agent + canonical Skills |
| OpenClaw | `openclaw` | 命名空间化 Agent Workspace + canonical Skills + 安全配置合并 |
| Hermes Agent | `hermes` | 角色 Skill + canonical Skills + Profiles/Kanban 蓝图 |
| DeepSeek Harness | `dsh` | 声明式 cordis patch 启用技能根 + AGENTS.md CEO 块 + preset |

`--install` 负责落盘；`--install --connect` 还会生成接线凭据。OpenClaw 会先 dry-run，再按 `id` 合并 `agents.list`，保留非托管 Agent，且不创建 channel binding。Claude/Codex 采用文件系统发现；Hermes 只生成 Profile 蓝图，不自动创建 Profile、Cron 或 Gateway。完整路径、权限和 receipt 契约见[主力框架 Adapter 接入手册](./docs/guides/harness-adapters.md)。

高管子 Agent 军团用同样的参数按需追加：

```bash
npx -y agi-super-team@latest --tool <id> --with-subagents cto
npx -y agi-super-team@latest --tool <id> --all-subagents --install
```

另外十七个目标、完整的 22 适配器矩阵、子 Agent 路由表、生态插件、指定目录与刷新、以及旧版 `install.sh` 通用工作区生成器，统一放到了 [全部 22 个适配目标与高级安装](./docs/guides/adapter-matrix.md)。Cursor 与 Antigravity 处于实验状态。适配器只负责写入文件，不证明客户端已经加载或执行它们。

<p align="center">
  <a href="#coding-agent-quick-start"><strong>安装团队</strong></a>&nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="./.codex/INDEX.md">查看 Codex 包</a>
</p>

## ✅ 今天已经实用的部分

你可以浏览确定性技能目录、检查每个 Agent 指令、预览 manifest 选择的团队，并在不覆盖已有文件的前提下组装本地角色工作区。

| 主张 | 证据 | 状态 |
|---|---|---|
| 仓库库存、数量和引用 | `npm run validate -- --warnings-as-errors` | **当前 checkout 已验证** |
| 通用安装器的预览、预检、no-clobber 和暂存 | `npm test` | **当前 checkout 已验证** |
| 自动生成目录覆盖权威库存 | `npm run check:skills` | **当前 checkout 已验证** |
| 主成果分类与固定独立复核集一致 | [Gold Set 方法](./docs/skill-taxonomy-gold-set.md) + [生成报告](./catalog/skill-taxonomy-evaluation.json) | **当前 checkout 的复核集门禁已通过** |
| 尚无匹配凭据的适配器在客户端中的加载 | 与版本匹配的 Harness Receipt | **Validation pending** |
| 任务质量或商业成果 | 公开 fixture、基线、评估规则和产物 | **Validation pending** |

## 🧾 可复现安装凭据

创建一次性目标目录，证明预览没有写入，再应用并验证 Solo Founder 的三个预期工作区：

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

这份凭据证明当前 checkout 和目标状态下的 manifest 选择、预览安全、暂存复制和仓库完整性；不证明工具加载、任务质量或商业成果。

<details>
<summary><strong>👀 查看 preview → apply → verify 分镜 storyboard</strong></summary>

<p align="center">
  <img src="assets/demo-install.gif" alt="终端分镜：只读预览、显式应用和仓库检查" width="900">
</p>

动画使用脱敏路径，仅为演示 storyboard，不是运行证据。可阅读[分镜文字稿](./assets/demo-install.txt)。

</details>

## 🗂️ 仓库架构

```mermaid
flowchart LR
  subgraph R["AGI Super Team 仓库：资产层（内容权威）"]
    S["skills/<br/>可复用方法"]
    A["agents/<br/>14 个顶层角色 + 92 个可选专家"]
    M["team-manifest.json<br/>8 个团队包 + Skills 映射"]
    C["plugins/agi-super-team-codex/<br/>Codex 精选包"]
  end

  S --> I["install.sh<br/>预览 → 预检 → 暂存复制"]
  A --> I
  M --> I
  I --> W["workspace-agent<br/>可检查本地文件"]
  W --> H["外部 Harness<br/>模型 + 工具 + 执行"]
  C --> H
  H --> O["任务产物<br/>行为证据待完成"]

  S --> G["Catalog 生成器"]
  M --> G
  G --> K["catalog/<br/>自动生成发现索引"]

  S --> V["验证器 + Tests"]
  A --> V
  M --> V
  I --> V
  V --> E["仓库凭据<br/>结构 + 安装安全"]

  subgraph RT["运行时层：runtime/ast-conductor/（预览）"]
    AST["AST Conductor<br/>独立包 + 独立 CI"]
  end
  S -. "只读消费 canonical 输入" .-> AST
  M -. "只读消费 canonical 输入" .-> AST
```

事实来源：[`config/team-manifest.json`](./config/team-manifest.json) 负责 Agents、团队包与 Skill 分配；[`config/repository-architecture.json`](./config/repository-architecture.json) 负责 Modules、路径责任、生成 lineage 与 Adapter 状态；[`scripts/repository_model.py`](./scripts/repository_model.py) 是验证与生成共用的库存模型。[`agents/`](./agents/) 与 [`skills/`](./skills/) 是人工编写的输入；[`catalog/`](./catalog/) 是自动生成输出，永远不是库存事实源；[`config/external-skill-sources.json`](./config/external-skill-sources.json) 记录已删除机器本地链接的 tombstones，也包括尚未解析的来源字段。README 文案和自动生成目录都不是库存事实源。

运行时层在架构契约中登记为 `implementation`（不是生成物、导航或权威源）。它以只读方式消费上述事实源，绝不计入 canonical `SKILL.md` 入口。

## 🧱 运行时层（开发中，预览）

[`runtime/ast-conductor/`](./runtime/ast-conductor/) 是 AST Conductor 编排运行时的独立包（独立 workspace 与 CI job）。它被设计为只读消费 canonical 的 `config/` 与 `skills/` 契约，后续版本计划提供 `ast chat` 与 `ast run`。当前仓库尚不提供可用的 `ast` 命令，它也不影响 canonical Skill 库存。参见[运行时包 README](./runtime/ast-conductor/README.md)。

## 🧠 团队拓扑

```text
创始人 / 操作者
└── CEO：协调与质量门禁
    ├── CTO / PE：架构与实现
    ├── CPO / CCO / CMO：产品、内容与增长
    ├── CQO / CFO / CDO：量化研究、财务与数据
    ├── CLO / CRO / CSO / COO：法律、研究、销售与运营
    └── Governor：独立审查与升级
```

导师姓名只用于创作框架，不代表关联、背书或保证模仿效果。

## 🔌 选择分发方式

为指定 Agent 框架安装时，优先使用[一段提示词安装](#coding-agent-quick-start)或上方的 [npm 安装器](#manual-cli-installation)。需要 Codex 专用细节时查看 [Codex 精选包](./.codex/INDEX.md)；需要与客户端无关的文件时使用[旧版通用工作区生成器](./docs/guides/adapter-matrix.md)。[Claude Code 指南](./docs/guides/claude-code-install.html)与[客户端兼容说明](./docs/guides/harness-compatibility.html)提供补充背景；支持状态以当前 Adapter Manifest 和与 commit 匹配的凭据为准。

通用路径需要 Bash 与 Node.js；仓库验证还需要 npm 与 Python 3。存在适配文件永远不代表功能完全一致。

## 🛡️ 边界与人工批准

AGI Super Team 的资产层不是模型、自治编排器或 Agent 运行时；`runtime/ast-conductor/` 下的可选运行时层是独立的开发预览包，不改变资产层边界。安装文件不会让某个工具自动加载或执行它们。

- 预览默认不写文件；`--install` 是明确的写入边界。对相同选择重复执行按幂等设计，不同的受管理目标先备份再替换，拒绝符号链接等不安全目标；`--no-agents` 或 `--no-skills` 可缩小载荷。本地备份只用于辅助恢复，不是完整快照或卸载系统。
- 执行前检查第三方命令和依赖。
- 不要在 Skill 或 issue 中放入凭据、私人数据、浏览器会话或生产配置。
- 金融工作流在独立验证前仅用于研究或模拟交易。
- 帖子、消息、交易、部署和破坏性操作必须经过人工明确批准。
- 安全漏洞请通过 [GitHub Security Advisories](https://github.com/aAAaqwq/AGI-Super-Team/security/advisories/new) 私密报告。

适配器设计部分参考了 [`jnMetaCode/agency-agents-zh`](https://github.com/jnMetaCode/agency-agents-zh) 的固定提交 [`2ecfabf8`](https://github.com/jnMetaCode/agency-agents-zh/commit/2ecfabf8e944ccdfed63ad8c44d5241290af6977)。

## 🤝 贡献与求助

- [提交可复现 Issue](https://github.com/aAAaqwq/AGI-Super-Team/issues/new/choose)
- [贡献与来源要求](./CONTRIBUTING.md)
- [安装与恢复](./setup.md)
- [安全政策](./SECURITY.md)
- [MIT 许可证](./LICENSE)

仓库中有八份派生数据（技能 catalog、agent 索引、harness 包、质量与分类评估报告等）由 `skills/` 与 `config/` 生成并入库。每份克隆后执行一次，启用 pre-commit hook，让改动这两个目录时自动重新生成、而不是放任漂移：

```bash
git config core.hooksPath .githooks
```

hook 会在提交触及 `skills/` 或 `config/` 时运行 `npm run build:all`，把重写的产物重新 `git add`；任一生成器失败、或改动把某项指标顶破质量基线的棘轮上限，都会阻断提交。它**默认不生效**——`core.hooksPath` 属于每份克隆的本地配置——所以克隆后请执行上面这条命令。两类守卫与手动回退方式见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## ⭐ GitHub Stars

查看 AGI Super Team 的公开 Star 趋势。动态图由 Star History 提供；点击图表可打开交互式时间线。

<p align="center">
  <a href="https://www.star-history.com/?type=date&amp;legend=top-left&amp;repos=aAAaqwq%2FAGI-Super-Team">
    <img src="https://api.star-history.com/svg?repos=aAAaqwq/AGI-Super-Team&amp;type=Date&amp;legend=top-left" alt="AGI Super Team Star History chart">
  </a>
  <br>
  <sub>动态图由 Star History 提供 · <a href="https://github.com/aAAaqwq/AGI-Super-Team/stargazers">在 GitHub 查看 Stargazers</a></sub>
</p>

如果 AGI Super Team 确实帮你省下了时间，欢迎顺手 [Star 本仓库](https://github.com/aAAaqwq/AGI-Super-Team)，方便以后回来查看。
