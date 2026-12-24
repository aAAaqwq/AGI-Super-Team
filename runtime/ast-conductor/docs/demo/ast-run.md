# ast run 端到端演示（T4.1 / T4.2 · CP4）

最小 `ast run "<goal>"` 链路：读取 manifest 与 `.ast/` 项目配置 → 路由 → 组装团队与 skill 白名单 → 执行器执行 → 回执落盘 → 终端摘要。

> 本文记录的是 **mock 离线演示**（无网络、无 dsh、无付费模型调用）。真实 dsh + 真实 OpenAI 兼容中转的 live run **尚未执行**，需用户批准模型与成本上限后再跑。

## 一条命令复现

```bash
cd runtime/ast-conductor
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"
pnpm install
pnpm demo:ast-run            # 加 --keep 可保留临时目录检查回执
```

`scripts/demo-ast-run.ts` 会把 `examples/project-overlay/.ast` 复制到系统临时目录作为 workspace，运行一次 `ast run ... --mock`，打印路由假设 / 计划 / 技能与事件 / 回执，校验回执通过 `validateReceipt` 后清理临时目录。

直接使用 CLI：

```bash
# 离线 mock（推荐先用这个验证链路；用临时 runs 目录避免写进仓库）
pnpm ast run "梳理内部技术文档结构并给出技术方案" \
  --workspace examples/project-overlay --mock --runs-dir /tmp/ast-runs

# 机器可读输出（纯 JSON，无 ANSI）
pnpm ast run "梳理内部技术文档结构并给出技术方案" \
  --workspace examples/project-overlay --mock --json --runs-dir /tmp/ast-runs

# 指定 kit / 超时 / 自定义 manifest
pnpm ast run "<goal>" --workspace <dir> --kit product-delivery --timeout-ms 60000 \
  --manifest packages/contracts/generated/runtime-manifest.json --mock
```

### 选项

| 选项 | 说明 |
|---|---|
| `--workspace <dir>` | 项目根目录（默认当前目录）。读取 `<workspace>/.ast/config.json`（经 `ProjectConfigSchema` 校验，并检查 `contract.ref` 与 manifest 的 AGI commit 一致） |
| `--kit <id>` | 覆盖项目配置里的 kit |
| `--mock` | 固定合法 `RoutingDecision`（CEO + CTO）+ `MockExecutor` 脚本化事件；不构造 LLM client、不启动 dsh、不联网 |
| `--json` | 输出 `{ok, mode, runId, routing, plan, events, receipt, receiptPath, status, contractHash, policyHash}`；错误输出 `{ok:false, error:{code,message}}` |
| `--timeout-ms <ms>` | 传给调度器的单次 run 超时 |
| `--manifest <path>` | runtime-manifest 路径（默认 `packages/contracts/generated/runtime-manifest.json`） |
| `--runs-dir <dir>` | run store 根目录（默认 `<workspace>/.ast/runs`） |
| `-h, --help` | 命令帮助 |

## 预期输出（节选，来自实际 mock 运行）

```text
== ast run demo (mock, offline) ==
template: examples/project-overlay/.ast/config.json
temp workspace: /var/folders/.../T/ast-demo-run-dKkQTS/project

AST run (mock)
workspace: /var/folders/.../T/ast-demo-run-dKkQTS/project
goal: 梳理内部技术文档结构并给出技术方案

== 路由假设 ==
primary: ceo
supporting: cto
team_size: 2
confidence: 0.86
assumption: mock 路由假设：使用 ceo + cto 验证最小端到端链路
escalation_reason: mock 路由：跨职能技术方案需要协调技术执行与交付视角
intent: mock: 梳理内部技术文档结构并给出技术方案

== 执行计划 ==
governor_review: required=false reviewer=(none) added=false
[wave 0] task-1-ceo | role=ceo | depth=0 | node=primary | skills=15: competitive-analysis, executive-decision-system, first-principles-thinking, …(+12)
[wave 1] task-2-cto | role=cto | depth=1 parent=task-1-ceo | node=supporting | skills=14: api-design-patterns, architecture-decision, architecture-patterns, …(+11)

== 过程事件 ==
[003] task task-1-ceo role=ceo status=running wave=0
[004] tool ceo skill start input={"skill_id":"competitive-analysis"}
[005] tool ceo skill end output={"loaded":true,"sha256":"9bb218fcc9ab35b9d2e004e6b1398691cb1bd32e0902c257ccbe902da744f130"}
[006] text ceo: [mock] ceo 已按允许的 skills 完成分析，输出「决策备忘录」
[007] delegation ceo → cto：按任务包向协作角色分派子任务
[008] artifact ceo 决策备忘录 (out/ceo-deliverable.md) sha256=6bd4750112bb…
[009] task task-2-cto role=cto status=running wave=1
[010] tool cto skill start input={"skill_id":"api-design-patterns"}
[011] tool cto skill end output={"loaded":true,"sha256":"b8cdd5347e98adc45a835990515d5e80db4a4824226a35d3fb87debe5ad272d8"}
[012] text cto: [mock] cto 已按允许的 skills 完成分析，输出「架构决策记录」
[013] artifact cto 架构决策记录 (out/cto-deliverable.md) sha256=ecaefd621795…
[014] task task-1-ceo role=ceo status=succeeded wave=0
[015] task task-2-cto role=cto status=succeeded wave=1
[016] receipt receipt-33af5c23-3ff7-4e82-b30e-3c4330b86cda status=pending

== 回执 ==
status: pending
runId: run-682d4f59-c15f-4bfc-941a-074259bbd388
receipt: /var/folders/.../T/ast-demo-run-dKkQTS/project/.ast/runs/run-682d4f59-c15f-4bfc-941a-074259bbd388/receipt.json
contract_hash: f5fc33f8fad8fbe0ea5434fbd2387639e54dc37a01184aa80bf0031cb7d6c7fa
policy_hash: 4c0e73b90c52fefa6703268747d9116c75b404034cb95dfe5190b871364d6c5b
agents_invoked: ceo, cto
skills_invoked: 28
artifacts: 2 (决策备忘录, 架构决策记录)
```

脚本末尾额外输出回执校验确认：

```text
[demo] receipt validated: receipt-33af5c23-3ff7-4e82-b30e-3c4330b86cda status=pending agents=ceo,cto skills=28
[demo] mock 模式未调用真实网络/dsh；真实中转 live 需用户批准模型与成本上限。
```

> 每次运行都会生成新的临时目录、`run-<uuid>` 与 `receipt-<uuid>`；上面是 2026-12-23 在本机 Node 26.15.1 上的一次实际运行记录。`workspace` 与 `receipt` 路径中的 `/var/folders/.../T/...` 是系统临时目录（不同机器/次运行名不同）。

### 证据要点

- **契约（canonical vs effective）**：
  - canonical manifest：`contract_hash = e56a10fef0c10c98007d743a984060c572d2d76902ad571c4c7f807780efe70f`，AGI commit `e1c967ee45499267025726e50fea2d60d32aced5`，14 roles / 880 skills。
  - 本次 demo 运行在 `examples/project-overlay` 上：overlay 新增本地角色 `project:local-echo`（+1）与本地技能 `project:local-echo-skill`（+1），并把该技能绑定到 `ceo` 与 `project:local-echo`。effective manifest 为 **15 roles / 881 skills**，`contract_hash = f5fc33f8fad8fbe0ea5434fbd2387639e54dc37a01184aa80bf0031cb7d6c7fa`（`overlay_hash = 9b7d0da4007d…`）。
  - `examples/project-overlay/.ast/config.json` 的 `contract.ref` 绑定 AGI commit `e1c967ee45499267025726e50fea2d60d32aced5`，与 manifest `source.commit` 一致。
  - `policy_hash = 4c0e73b90c52fefa6703268747d9116c75b404034cb95dfe5190b871364d6c5b`：overlay 未改 policy，因此与 canonical 相同。
- **runId**：`run-<uuid>`，每次运行新生成；示例 `run-682d4f59-c15f-4bfc-941a-074259bbd388`。
- **回执**：落盘 `<runsDir>/<runId>/receipt.json` + `events.jsonl`，通过 `validateReceipt`；本次演示状态为 `pending`——因为两角色 mock 路由的 plan 没有 Governor 复核任务（`governor_review.required=false`），`deriveReceiptVerification` 在无 Governor 任务时保持原 pending 形状，不伪造 evidence/verified。若 plan 含 Governor 复核任务且结构化 `governor.review` 裁决为 approve、产物 `governor-review.json` 与全部 verification checks 通过，则回执可为 `verified`（见 `pnpm canary --mock`）。
- **技能**：
  - `ceo` standard 层白名单 15 = 14 个 canonical（required 8 + optional 6）加上 overlay 绑定的本地技能 `project:local-echo-skill`；`cto` 14（required 5 + optional 9）。
  - `skills_invoked = 28` 为两角色实际绑定技能按 `skill_id + sha256` 去重后的数量（canonical 并集 27，加上本地技能 1；15 + 14 − 1 个共同技能 `architecture-decision-records` = 28），来自 manifest 白名单与 overlay 绑定；mock 事件中可见首个 skill 的加载 id 与 sha256。
  - 说明：`SkillBinder` 的 `standard` 层只暴露 `required + optional`；`planned.skill_binding` 的 `allowlist` 也就是 receipt 统计的来源。
- **无敏感信息**：无密钥；demo 只在系统临时目录生成并清理，不写仓库。

## mock 与真实执行面的边界

| 维度 | `--mock`（本次演示） | 真实模式（未在本任务执行） |
|---|---|---|
| 路由 | 固定合法 `RoutingDecision`（CEO + CTO），无模型调用 | `createChatClient` 调 OpenAI 兼容中转，JSON schema 约束 + 严格校验；结构化输出失败/低置信按保守单角色回退并展示 assumption |
| 执行器 | `MockExecutor` 按角色脚本化输出 skill/tool/delegation/artifact 事件 | `DshExecutor`：每角色独立 `dsh --profile ast-conductor --patch <role.patch.yml>` 子进程；每个 session 创建临时隔离 `DSH_HOME`/`DSH_AGENTS_HOME`，不触碰 `~/.dsh` |
| 配置要求 | 只需 manifest + 可选 `.ast/config.json`（ProjectConfig） | 额外需要 `~/.ast/config.json` / `<workspace>/.ast/config.json` / `AST_CONFIG` 里的 `models.baseURL/apiKeyEnv/defaultModel`，且 `apiKeyEnv` 指向的环境变量已设置；需要 dsh `0.3.0-rc.4`；密钥不落盘 |
| 网络/成本 | 无网络、无费用 | 会访问配置的中转与付费模型；**live 运行待用户批准模型与成本上限** |
| 审批 | `--mock-approval <action>` 可走 `ApprovalScriptedExecutor`（仅 `ast chat --mock` 支持该 flag）；`ast run --mock` 不触发审批 | `ast chat` live 已注入 `ApprovalBroker.approvalHandler`（dsh `approval/request` → 人工 y/n，缺失/超时 fail-closed）；`ast run` live 当前未注入 approvalHandler，`ask` 会按 fail-closed 处理 |
| 策略校验 | 由 manifest/SkillBinder/TaskPacket 校验；CLI 不注入 PolicyGuard | 同样由 manifest/SkillBinder/TaskPacket/dsh hooks 执行；CLI 当前未向 conductor 注入 `PolicyGuard` |
| 状态语义 | 回执 `pending`（plan 无 Governor 复核任务） | 无 Governor 任务时 `pending`；有 Governor 任务且结构化证据全部通过时 `verified`，否则 `pending`；失败为 `failed`。`ast run` CLI 当前不暴露 `--synthesis`，canary 脚本走完整四阶段与 `verified` 路径 |

### 真实模式本地预检（不产生网络请求）

真实模式在构造 `ChatClient`/`DshExecutor` 前先加载并校验模型配置；缺配置时会直接失败并给出人话 + AST 码：

```text
运行失败：未找到模型配置（~/.ast/config.json / .ast/config.json）：请创建 ~/.ast/config.json 或项目 .ast/config.json（或用 AST_CONFIG 指定文件），并配置 models.baseURL / apiKeyEnv / defaultModel [AST_CONFIG_MISSING]
```

（没有任何模型配置时为 `AST_CONFIG_MISSING`；模型配置缺少必填字段时为 `AST_CONFIG_INVALID`；`contract.ref` 与 manifest 不一致时为 `AST_CONTRACT_STALE`；非法 manifest 为 `AST_MANIFEST_INVALID` / 契约校验码。）

## 测试与验证

```bash
pnpm install --frozen-lockfile
pnpm exec vitest run tests/e2e/ast-run.test.ts
pnpm typecheck
pnpm validate:contracts
pnpm build:presets --check
pnpm test                                   # 全部测试（当前 34 files / 387 tests，含 canary e2e）
pnpm canary --mock                          # 四阶段 canary（离线，产出 verified 回执）
pnpm demo:ast-run
```

`tests/e2e/ast-run.test.ts` 覆盖（全部无网络，且 stub `fetch` 抛错防泄漏）：

1. `--mock` 渲染路由假设（primary/supporting/team_size/confidence/assumption/escalation）、角色计划、skill 加载/委派/产物事件、回执状态与路径；回执落盘并通过 `validateReceipt`；`events.jsonl` 可解析。
2. `--json` 纯 JSON 可解析、无 ANSI，含 routing/plan/events 摘要/receipt。
3. 非法 manifest / 缺失 manifest：人话 + AST 码，非零退出；`--json` 输出结构化错误。
4. 真实模式缺模型配置：`AST_CONFIG_*` 非零退出，且不发起任何网络请求。
5. `contract.ref` 不匹配：`AST_CONTRACT_STALE`。
6. 示例 `examples/project-overlay/.ast/config.json` 通过 `ProjectConfigSchema` 且 pin 到 manifest commit。
7. `ast run --help` 已注册到 CLI。

其他相关测试：

- `tests/integration/diy.test.ts`：overlay 本地角色/技能加载、仅白名单角色可见、policy 放宽被拒；`examples/diy-plugin` manifest 与 skill provider 骨架。
- `tests/cli/doctor-overlay.test.ts`、`tests/overlay-local.test.ts`：effective overlay 计数（15/881）、字段来源、hash 与 diff、拒绝放宽。
- `tests/memory*.test.ts`、`tests/promotion.test.ts`、`tests/memory-diff.test.ts`：L3 存储/晋升/脱敏/风险与 canonical/vault 只读 diff。
- `tests/integration/{profile,hooks,executor,skill-provider,skill-provider-dsh,subagent,approval}.test.ts`：dsh 集成测试在缺少 `DSH_BIN`（或 `/tmp/dsh-spike/app/node_modules/.bin/dsh` 0.3.0-rc.4）时 skip；CI 不设置 `DSH_BIN`。

## 未验证项 / 风险

- 真实 OpenAI 兼容中转 live run（路由 + dsh 每角色会话 + 回执）未执行：需用户批准中转/模型与成本上限。
- 真实 dsh 会话下的 `ask` 审批桥与 Governor `verified` 状态未在 `ast run` 路径联调；`ast run --mock` 回执为 `pending`（无 Governor 任务）。`ast chat` live 的审批桥已实现并有离线/桩测试，`ast run` live 未注入 approvalHandler。结构化 Governor 推导 `verified` 的路径由 `pnpm canary --mock` 覆盖。
- 真实模式默认使用每 session 临时隔离 `DSH_HOME`（自动 `initProfile`）；首次启动耗时会高于 mock，且需要 `dsh@0.3.0-rc.4` 与受支持 Node 版本。
- `ast run` 目前未实现 `PolicyGuard` 注入（CLI 只消费 `@ast/conductor` 根导出）；未授权 skill 仍由 manifest 白名单、SkillBinder 与 dsh hooks 拒绝。
- `ast run` 的两角色演示不产生 Governor 复核任务，因此不会触发 `verified` 推导；需要 `verified` 证据链时使用 canary 流程（`RunInput.synthesis: true` / `pnpm canary --mock`）。canary live 与真实中转仍未验证。
