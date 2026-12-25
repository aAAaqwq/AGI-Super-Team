# ADR 0003: `ast chat` CEO 会话所需的 dsh 0.3.0-rc.4 能力（M0 spike）

- **状态**：已实测（4 pass / 2 partial / 0 fail；partial 均为“dsh 有能力、当前 AST profile/preset 尚未接线”）
- **日期**：2026-12-24
- **范围**：`chat-ceo-default-spec.md` §7 M0 ①–⑥
- **探针**：
  - 入口：`runtime/ast-conductor/spikes/m0/probe.ts`
  - 公共库：`runtime/ast-conductor/spikes/m0/lib.ts`
  - MCP streamable-http 探针服务器：`runtime/ast-conductor/spikes/m0/mcp-server.mjs`
  - 可脚本化 mock LLM 插件：`runtime/ast-conductor/spikes/m0/mock-llm-plugin.mjs`
  - 各能力检查：`runtime/ast-conductor/spikes/m0/checks/{resume,compaction,mcp-scope,timeout,leaf-prompt,ceo-no-subagent}.ts`
- **证据运行**：
  - `pnpm exec tsx spikes/m0/probe.ts --live` → `4 pass, 2 partial, 0 fail`
  - `pnpm exec tsx spikes/m0/probe.ts`（offline，无中转调用）→ 同样的 4/2/0
  - 环境：dsh `0.3.0-rc.4`、Node `v24.21.0`、live 模型 `deepseek-v4-flash`（`~/.ast/config.json` + `HANXAI_CN_API_KEY`，探针仅传递/引用变量名，不打印密钥）
  - 本次探针快照：git `4ad736f0`；`plugin.mjs=94640a67f116`、`presets.ts=5f72ff7978dc`、`subagent-bridge.ts=d2866589ec4e`、`ast-ceo.patch.yml=5521657a2165`、`runtime-manifest.json=f3489dc4b084`（sha256 前 12 位）。探针把当时工作树的 `packages/runtime-dsh` 复制到临时目录再跑，不修改仓库文件。

## Context

`chat-ceo-default-spec.md` §3 把实现押在六项 dsh 能力上；M1（SessionPool / DelegateServer / resume）开工前必须先在 dsh `0.3.0-rc.4` 上确认它们真实成立。待回答的问题：

1. 持久 `DSH_HOME` + `session/resume` 能否跨进程重启（含 cancel/kill 后）；resume 需要什么输入和文件，失败错误长什么样。
2. 长对话能否自动触发 dsh compact，触发后会话是否还能继续。
3. 能否把一个 MCP server（`streamable-http`，127.0.0.1 + bearer token）只挂给 `ast-ceo` 一个 preset；CEO 能调用、同进程其他 preset 看不到；在 `cordis.patch.yml` / preset 里怎样声明、鉴权头怎样配。
4. MCP 工具调用超时能否配置到分钟级，默认多少。
5. C-suite 通过 dsh `subagent` 调用的叶子专家，系统提示是否经过 `packages/runtime-dsh/src/plugin.mjs` 的 `buildRolePrompt`（即叶子能否看到要加的团队段）。
6. 关闭 CEO 的原生 `tool-subagent` 后，CEO 是否仍能对话并调用 MCP 工具。

本 spike 不改 `packages/`；所有 profile/preset 变体都在临时目录里的 `--patch` overlay 上做。离线检查用 `spikes/m0/mock-llm-plugin.mjs`（记录每次模型请求的 `toolNames` / `systemText` / 工具结果）；live 检查只做最小真实回合（共约 6 个用户回合，使用 `deepseek-v4-flash`）。

## Decision

### 1. 结论摘要

| # | 问题 | 结论 | 状态 |
|---|---|---|---|
| ① | 持久 `DSH_HOME` + `session/resume` 跨进程恢复 | **可行**。`sessionId` 由客户端生成并持久化；跨进程必须显式 `session/resume` 再 `session/prompt`。SIGTERM / SIGKILL 后均可 resume，历史仍在；优雅关闭后直接 `session/prompt` 会报 `already exists`。 | **pass** |
| ② | 长对话自动触发 compact | **dsh 引擎可行，但当前 AST profile 未挂载**。`sdk-preset` 在 Host 层 disable 了 `compaction-basic` / `command-compact` / `tool-result-pruner`，生成的 `ast-*` preset 也没声明它们。把 `compaction` group 加进 `ast-ceo` preset 后，自动压缩触发、会话继续。 | **partial** |
| ③ | 仅挂给 `ast-ceo` 的 MCP server | **可行**。在 `preset-ast-ceo.config.plugins` 里追加一条普通 `@deepseek-ai/dsh-mcp-client`（不是 `dsh-mcp-manager`，manager 只管 Host 全局面），`inject: ['credentials']` + `expandTemplates: true` + `Authorization: 'Bearer ${credential:AST_MCP_TOKEN}'`。同一个 dsh 进程里 CEO 有 `mcp__ast_delegate__ast_delegate`，CTO 子代理只有 `["skill","subagent"]`。 | **pass** |
| ④ | MCP 工具超时默认值与分钟级配置 | **可行**。默认 `60,000 ms`；`toolCallTimeoutMs` schema 无 min/max clamp，直接传给工具调用。1000ms 时 `slow_probe` 报 `REQUEST_TIMEOUT`；180000ms 时同一工具成功。 | **pass** |
| ⑤ | C-suite 调用的叶子专家是否经 `buildRolePrompt` | **机制可行，但当前 specialist 还走不通**。规范叶子 `ast-pe` 的 subagent 子会话确实经过 Host `agent/created` → `buildRolePrompt`，系统提示含角色边界和团队段；`ast-frontend-developer` 当前不在 manifest roles、也没有生成 preset，`AST_UNKNOWN_ROLE`（2 条 hook error），不会进入模型。给临时 manifest 加入该角色并建临时 preset 后，同一路径正常注入团队段。 | **partial** |
| ⑥ | CEO 关闭原生 `tool-subagent` 后仍正常 | **可行**。去掉 `preset-ast-ceo` 的 `tool-subagent` 后，dump 中无该行、工具列表无 `subagent`；mock 和 live 都能正常对话并调用 `mcp__ast_delegate__ast_delegate`。 | **pass** |

### 2. M1 必须遵守的落地约束

1. **持久目录与 resume 协议**
   - 每个 chat 用持久 `DSH_HOME`（如 `<workspace>/.ast/dsh-home/<chat-id>/`），首次 `initProfile` 一次；`DSH_AGENTS_HOME` 也放在同一 chat 目录下；保持 workspace 路径稳定（会话文件按 cwd 编码分目录）。
   - `sessionId` 由 conductor 生成并写入 `ChatSession.agentSessions[role]`（`session/prompt` 只返回 `messageId`，没有 `session/create`）。进程重启后顺序必须是：`initialize` → `session/resume {sessionId}` → `session/prompt {sessionId}`。直接 `session/prompt` 对已持久化 session 会失败（`session "..." already exists`）。
   - resume 失败要 **fail-loud**：错误是 JSON-RPC `-32603` + 可读 message；提示 `/new`，不要悄悄新建。
   - 保留整个 chat `DSH_HOME`（至少 `sessions/` 与 `storages/`）；实测会话文件为 `sessions/<encoded-cwd>/<sessionId>/session.v4.jsonl.zstd`（17 KB 量级）+ `session.lock`。
   - 恢复会话挂的是日志里记录的 preset（实测 CEO 会话在新进程 default 改成 `ast-cto` 后仍得到 `ceo` 的角色边界）。因此“每个 (chat, role) 的常驻会话”天然是每角色独立 dsh 进程最稳；若同进程跨角色，只能通过 resume 恢复已记录 preset 的会话，新建会话仍只能用进程 default preset。
2. **MCP 挂载与鉴权**
   - 用普通 `dsh-mcp-client` 行作为 `preset-ast-ceo.config.plugins` 的子行；**不要**用 `dsh-mcp-manager`（manager 的 `servers` 与 `server` 行都在 Host 面，所有 preset 都会看到）。
   - preset 子行不能按 id 单独 patch：`sdk-preset` README 明确要“restate the whole `config` of its preset declaration”；M1 需要么在 `build-presets` 里把 MCP 行生成进 `ast-ceo`，要么每次启动生成一份重述完整 CEO `plugins` 的 launch patch（探针采用后者）。
   - 鉴权头实测配方：
     ```yaml
     - id: ast-delegate-mcp
       name: '@deepseek-ai/dsh-mcp-client'
       inject: ['credentials']          # 必须；否则报 “MCP credential templates require a credentials provider”
       config:
         serverName: ast_delegate
         transport: streamable-http
         url: http://127.0.0.1:<port>/mcp
         headers:
           Authorization: 'Bearer ${credential:AST_MCP_TOKEN}'
         expandTemplates: true
         toolCallTimeoutMs: 180000      # 见 ④
         failOnStartupError: true
         reconnect: { enabled: false }
     ```
     token 值经 dsh 进程环境变量 `AST_MCP_TOKEN` 传入，不落盘、不打印。`url` 探针按每次随机端口生成在临时 launch patch 中；若 M1 想用静态 preset，需另验 `!!js process.env.AST_DELEGATE_URL` 或 `${credential:...}` 的 URL 写法。
   - **工具守卫缺口**：`ast-host` 的 `tools/pre-execute` 按 `declaredTools` 精确拒绝未声明工具，当前 bundle patch 只有 `['skill','subagent']`。M1 必须把 CEO 的 MCP 工具（以及自动出现的 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`）列入 CEO 的 declaredTools，否则模型看得见但调用会被 `AST_POLICY_DENIED`。
   - `ast-host` 的 `PolicyGuard` 还需允许 CEO 的 `mcp__ast_delegate__ast_delegate`；MCP 工具名不是 `subagent`/`skill`，不会自动走委派分支。
3. **自动 compact**
   - 必须把 compaction group 声明进角色 preset（标准 preset 的形态：`cordis:group` + `isolate: {compaction: true, toolResultPruner: true}`），至少 CEO；否则当前 profile 下 auto compact 不工作。推荐生成进所有 `ast-*` preset。
   - 默认策略：`thresholdRatio=0.8`、`headroomTokens=65536`、`retainRatio=0.16`、`maxTokens=65536`；按当前 `provider-config` 默认 `contextWindow=128000`、`maxTokens=8192`，默认触发点约 **54,272 tokens**（`min(128000*0.8, 128000-8192-65536)`）。探针为控制成本临时改为 `contextWindow=24576 / thresholdRatio=0.5 / headroomTokens=512 / retainTokens=1`，不是建议值。
4. **工具超时**
   - 默认 60000ms 对委派子 run 太短。挂载时设 `toolCallTimeoutMs` 分钟级且 **大于子 run `timeoutMs`**（例如子 run 300s 时设 600s）；同时不要给 dsh `session/prompt`/`session/wait` 设置更短的客户端超时（当前 `DshSession` 未设 `promptTimeoutMs`，保持不设）。
5. **叶子专家**
   - 只靠给 `buildRolePrompt` 加团队段不会让 `ast-frontend-developer` 看到：当前 manifest 只有 14 个 canonical roles，`resolveRole` 对 specialist id 返回 null，随后 `agent/pre-step` 抛 `AST_UNKNOWN_ROLE`，子会话模型请求根本不会发生。M1 若要让 C-suite 调叶子专家并看到团队段，必须同时：① 生成 specialist preset（`ast-frontend-developer` 等）；② 让 manifest/role 解析/委派策略认识这些 specialist（至少可解析的角色记录；或扩展 `roleIdFromPreset`、`buildRolePrompt`、`buildRoleDelegationPolicy` 的 specialist 分支）；③ 扩 C-suite `tool-subagent.allowedAgentPresets`。本 spike 用临时 manifest 证明：三者到位后，叶子系统提示会同时包含 `AST 角色边界（frontend-developer）` 和团队段。
6. **关闭 CEO 原生委派**
   - 从 `ast-ceo` preset 的 `plugins` 里删掉 `tool-subagent` 即可；对话、skill、MCP 调用均正常。注意随之移除的还有原生 `subagent` 工具，`ast-host` 的 delegation 守卫对 CEO 不再触发，权限应转到 `ast_delegate` 服务端校验（spec §3.4）。

## 证据

### 环境与复现

```sh
# 离线（无中转调用；mock LLM）
cd runtime/ast-conductor
pnpm exec tsx spikes/m0/probe.ts

# 全量含 live（最小真实调用）
pnpm exec tsx spikes/m0/probe.ts --live

# 单项复现
pnpm exec tsx spikes/m0/probe.ts --only 1 --live
pnpm exec tsx spikes/m0/probe.ts --only 2 --live
pnpm exec tsx spikes/m0/probe.ts --only 3 --live
pnpm exec tsx spikes/m0/probe.ts --only 4
pnpm exec tsx spikes/m0/probe.ts --only 5
pnpm exec tsx spikes/m0/probe.ts --only 6 --live
```

完整运行的头部与摘要：

```text
dsh 0.3.0-rc.4 at /Users/danielli/.local/lib/node_modules/@deepseek-ai/dsh
node v24.21.0; live=true
git HEAD 4ad736f0
snapshot sha256: plugin.mjs=94640a67f116 presets.ts=5f72ff7978dc subagent-bridge.ts=d2866589ec4e ast-ceo.patch.yml=5521657a2165 manifest=f3489dc4b084

== summary: 4 pass, 2 partial, 0 fail ==
```

探针把 `packages/runtime-dsh` + manifest 复制到每个 check 的临时 `runtime/packages/runtime-dsh` 与 `runtime/packages/contracts/generated/`，profile 模板由 `initProfile` 初始化，所有 profile/preset 变体都是临时 `--patch`；仓库 `packages/`、`tests/` 均未被探针写入。密钥/MCP token 通过环境变量传入并进入统一脱敏函数。

---

### ① 持久 `DSH_HOME` + `session/resume`（pass）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 1 --live`

```text
[PASS] 1 persistent DSH_HOME + session/resume across restart / kill
  EVIDENCE: [mock] SIGKILL after completed turn -> {"code":null,"signal":"SIGKILL"}
  EVIDENCE: [mock] resumed after SIGKILL: requestCount=2 sawSeed=true sawAsk=true ...
  EVIDENCE: [mock] mid-turn SIGTERM -> {"code":0,"signal":null}
  EVIDENCE: [mock] resumed after mid-turn SIGTERM: resume={} ... sawSeed=true sawInterrupted=true sawAsk=true
  EVIDENCE: [mock] resume under default ast-cto kept recorded preset: roleBoundary(ceo)=true roleBoundary(cto)=false
  EVIDENCE: [live] seed sessionId=ast-ceo-m0-live-resume-... reply="记住了。"
  EVIDENCE: [live] graceful shutdown exit={"code":0,"signal":null}
  EVIDENCE: [live] session/prompt without resume -> {"code":-32603,"message":"session \"ast-ceo-m0-live-resume-...\" already exists"}
  EVIDENCE: [live] resume unknown session -> {"code":-32603,"message":"session \"no-such-session-...\" not found"}
  EVIDENCE: [live] resume existing session -> {}
  EVIDENCE: [live] resume already-open session -> {"code":-32603,"message":"SDK session is already open or opening: ast-ceo-m0-live-resume-..."}
  EVIDENCE: [live] post-resume reply="AZURE-7"
  EVIDENCE: [live] files: sessions/.../ast-ceo-m0-live-resume-.../session.lock (0B), sessions/.../ast-ceo-m0-live-resume-.../session.v4.jsonl.zstd (17242B)
```

**结论细节**：

- **resume 所需输入**：就是持久化目录 + 同一个 `sessionId` + 同一 workspace；`session/resume` 只接受 `{sessionId, permissionMode?}`，未知字段会被拒绝。`sessionId` 由客户端在首次 `session/prompt` 传入（`DshSession` 已按 `ast-${roleId}-${uuid}` 生成），服务端不返回它，必须由 conductor 持久化。
- **必须显式 resume**：新进程直接 `session/prompt` 已有的持久化 session，会在开跑前失败为 `session "..." already exists`（错误帧 `code: -32603`）。resume 成功后 `session/wait` 正常。
- **kill/cancel 场景**：已完成回合后 SIGKILL → 新进程 resume 成功，原用户消息仍在；回合中 SIGTERM（取消等价，协议无 cancel 方法）→ 进程以 code 0 退出，新进程 resume 成功，原消息和被打断的用户消息都在历史里。`session.lock` 文件残留不阻塞下一次 resume。
- **preset 恢复**：resume 挂载日志记录的 preset；新进程 default 改为 `ast-cto` 后，原 `ast-ceo` 会话仍拿到 CEO 角色边界（`roleBoundary(ceo)=true roleBoundary(cto)=false`）。
- **失败形态**：`session/resume` 失败统一是 JSON-RPC `-32603` + message（`session "..." not found`、`SDK session is already open or opening: ...`）；`subagent` session 不能直接 resume（源码 `createSession` 会抛 `subagent session "..." cannot be resumed directly; resume its root session instead`，本探针未单独构造该场景）。
- **文件保留**：实测只需保留整个 `$DSH_HOME`；会话日志在 `sessions/<encoded-cwd>/<sessionId>/session.v4.jsonl.zstd`，另有 `session.lock`（0B）和 `storages/` 下的投影缓存。路径包含 cwd 编码，所以同一 chat 的 workspace 必须稳定。

---

### ② 自动 compact（partial）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 2 --live`

```text
[PARTIAL] 2 automatic compaction trigger and continued conversation
  EVIDENCE: dsh-compaction-basic defaults: thresholdRatio=0.8, headroomTokens=65_536, retainRatio=0.16
  EVIDENCE: provider-config defaults (128000 window / 8192 output) => default trigger ~54272 tokens (54272/128000)
  EVIDENCE: stock profile: host compaction-basic disabled=true, command-compact disabled=true, tool-result-pruner disabled=true; preset-ast-ceo has compaction-basic=false
  EVIDENCE: [mock] turn1 compactionEvents=0; turn2 compactionEvents=["compaction/start","compaction/summary","compaction/end"]
  EVIDENCE: [mock] compaction/end hasError=false; summaryLen=31; turn2 reply="mock-ok"; summaryRequest=true
  EVIDENCE: [live] turn1 usage={"inputTokens":1590,"outputTokens":18,"totalTokens":13512,"cacheReadTokens":11904}; turn1 compactionEvents=0
  EVIDENCE: [live] turn2 compactionEvents=["compaction/start","compaction/summary","compaction/end"]; shadowedSeqs=[8,9,10]; shadowedTokens=4067
  EVIDENCE: [live] compaction/end error=null; turn2 reply="第二轮完成。我还能继续对话，随时可以接续下一步任务。"
```

**当前 profile 为什么不算完整通过**：`dsh-sdk-preset` bundle patch 在 Host 平面把 `compaction-basic`、`command-compact`、`tool-result-pruner` 设为 `disabled: true`（因为它假设每个 preset 自己声明），而 `runtime-dsh` 生成的 `ast-*` preset 只有 `persona / ast-role / skill-filesystem / tool-skill / tool-subagent`，没有 compaction group。因此当前 `ast chat` 会话默认 **不会** 自动压缩，长对话会直接撞模型窗口。`--dump-config` 证据见上。

**接线后触发形态**（探针的临时 preset 补丁，标准 preset 同款结构）：

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
      config:              # 仅探针为两次调用内触发而调小；生产用默认值
        thresholdRatio: 0.5
        headroomTokens: 512
        retainTokens: 1
        maxTokens: 1024
    - id: command-compact
      name: '@deepseek-ai/dsh-command-compact'
    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }
```

**机制补充**：
- 触发点在 `agent/pre-step`：压力用 `ctx.tokenMeter` 量最新 durable routed request；本次 live turn1 的 `totalTokens=13512`（`inputTokens+cacheRead+output`），超过 `floor(min(24576*0.5, 24576-1024-512))=12288` 后，turn2 在预检压缩。
- 探针用的 `retainTokens: 1` 是为在只有一轮历史时留下“最近尾部”之外的可压缩区间；真实默认 `retainRatio=0.16` 会在更长的对话里自然选到旧的 balanced span。`compaction/summary` 把旧区间（`shadowedSeqs=[8,9,10]`, `shadowedTokenCount=4067`）替换为 checkpoint 消息；`compaction/end` 无 error，随后 turn2 正常回答。
- `/compact` 命令同样在当前 profile 里被 Host 层 disable，需随 group 一起声明（M1 如需命令暴露）。
- 工具结果裁剪器 `tool-result-pruner` 会先跑（无需模型调用）；本次没有超大工具输出，实际走 summary。

---

### ③ 仅挂给 `ast-ceo` 的 MCP server（pass）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 3 --live`（live 证据与 ⑥ 复用同一 CEO+MCP 场景）

```text
[PASS] 3 MCP server scoped to ast-ceo only (streamable-http + bearer token)
  EVIDENCE: docs: manager-per-preset-says-use-client=true, manager-global-only=true, host-row-reaches-all-presets=true, client-credential-template=true
  EVIDENCE: wire auth: no-header status=401, wrong-token status=401
  EVIDENCE: [mock] same process CEO request: ceoTools=["list_mcp_resource_templates","list_mcp_resources","mcp__ast_delegate__ast_delegate","read_mcp_resource","skill","subagent"]
  EVIDENCE: [mock] child CTO request found=true childSession=... childTools=["skill","subagent"] childHasMcp=false childHasSubagent=true
  EVIDENCE: [mock] MCP server dshRequests=4 initCount=1 authAllOk=true toolCalls=[]
  EVIDENCE: [live] ceo-no-subagent MCP requests=5 initCount=1 authAllOk=true methods=["server/discover","initialize","notifications/initialized","tools/list","tools/call"]
  EVIDENCE: [live] session tool/call=["mcp__ast_delegate__ast_delegate"]; mcp.toolCalls=[{"name":"ast_delegate","args":{"brief":"m0 live probe","primary":"cto"}}]; toolResultHasMarker=true
  EVIDENCE: [live] CEO reply="我已调用 ast_delegate，把 \"m0 live probe\" 交给 cto；工具返回：`MCP_DELEGATE_OK brief=m0 live probe primary=cto auth=ok`..."
```

**声明方式（查清的三种行）**：

| 方式 | 位置 | 可见范围 | 结论 |
|---|---|---|---|
| `dsh-mcp-manager` 的 `config.servers` | Host 行 | 整个进程 | 不可用于 per-preset（manager 只治理全局面） |
| `dsh-mcp-manager/server` 行 | Host 行 | 整个进程 | 同上 |
| `@deepseek-ai/dsh-mcp-client` 行 | **`preset-ast-ceo.config.plugins`** | 仅该 preset scope | **可行（本探针采用）** |

对应 dsh 文档原文：
- `dsh-mcp-manager/README.md`：“Keep plain `dsh-mcp-client` rows instead when a deployment pins its servers in the composition, or when a server belongs to one agent preset rather than the whole Host; the manager governs the global plane only.”
- `dsh-sdk-preset/README.md`：“Tools a Host row registers reach the Agents of every preset; an MCP client inserted by a launch patch is such a row.” —— 所以一定要把 `mcp-client` 放进 preset 的 `plugins`，不能作为顶层 launch patch 行。
- 另外文档明确：**preset 子行不能按 id patch**；`--patch` 要重述整个 `preset-ast-ceo` 的 `config`（含完整 `plugins` 列表），或由 `build:presets` 生成。

**鉴权实测**：
- 探针 MCP server 对每请求校验 `Authorization: Bearer <token>`；无头/错 token 均 401。dsh 侧用 `inject: ['credentials']` + `expandTemplates: true` + `headers.Authorization: 'Bearer ${credential:AST_MCP_TOKEN}'`，token 只在 dsh 进程 env 中；server 看到 `authAllOk=true`，未打印 token。
- 一次未加 `inject: ['credentials']` 的运行在 plugin load 阶段失败：`MCP credential templates require a credentials provider`。这个注入必须写在 preset 的 `mcp-client` 行上（Host 有 credentials 服务还不够）。
- dsh-mcp-client 还会顺带注入 3 个资源工具：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`；CTO 子会话里也没有它们（`childTools=["skill","subagent"]`）。M1 的 `declaredTools` / 策略需要决定放行还是拒绝这 3 个工具（不放行会被 `ast-host` 拒绝）。
- 同进程隔离证据：CEO 通过 `subagent` 调 `ast-cto`，CTO 子请求的工具集只有 `["skill","subagent"]`、没有任何 `mcp__*`；MCP server 的 JSON-RPC `initialize` 计数为 **1**（只有 CEO preset 挂载并连接了一次）。live 的 `method` 序列还显示 dsh 客户端先发了 `server/discover`，探针最小 server 没实现该 method 后回退到 2025-era `initialize`；正式 DelegateServer 应实现 2026-07-28 或接受回退。

---

### ④ MCP 工具调用超时（pass）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 4`

```text
[PASS] 4 MCP tool-call timeout default and minutes-level configuration
  EVIDENCE: source: DEFAULT_TOOL_CALL_TIMEOUT_MS=60_000; schema="toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS)"; hasMinMaxClamp=false; passesToCall(timeout: opts.toolCallTimeoutMs)=true; README-default-60s=true
  EVIDENCE: [short-timeout] timeoutMs=1000 patchHasValue=true elapsedMs=1085 toolResultEvents=1 secondRequest=true toolText="Error: MCP tool \"slow_probe\" failed: REQUEST_TIMEOUT: Request timed out"
  EVIDENCE: [minutes-timeout] timeoutMs=180000 patchHasValue=true elapsedMs=2572 toolResultEvents=1 secondRequest=true toolText="SLOW_PROBE_DONE after_host_delay=2500ms"
  EVIDENCE: verdict: short-timeout failed=true; 180000ms succeeded=true; serverSlowMs=2500
```

- **默认值**：`@deepseek-ai/dsh-mcp-client` `src/config.ts` 的 `DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000`；README 也写 “per-call timeout (default 60 seconds)”。
- **分钟级可行**：`toolCallTimeoutMs` schema 是 `z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS)`，**没有** min/max 上限（相邻的 `startupTimeoutMs` / `closeTimeoutMs` 才有 `max(MAX_TIMER_DELAY_MS)`，约 24.8 天）；`tools.ts` 直接把 `timeout: opts.toolCallTimeoutMs` 传给 MCP SDK 调用。180000ms 在 `--dump-config` 中按原值保留，慢工具 2500ms 在 2572ms 内成功。
- **失败形态**：超时后模型收到的是普通工具错误文本 `Error: MCP tool "slow_probe" failed: REQUEST_TIMEOUT: Request timed out`（`tool/result` 事件 1 条，第二轮模型请求仍发生，会话不崩）。这正适合 spec §3.6 的“超时作为工具结果返回给 CEO”。
- **M1 设置**：`toolCallTimeoutMs` 必须大于子 run 的 `timeoutMs`（含裕量）；不要依赖默认 60s。当前 `DshSession` 的 `requestTimeoutMs` 只约束 `session/prompt` 的入队响应，不约束整轮；`promptTimeoutMs` 默认未设，也不应设得比 MCP 超时短。

---

### ⑤ 叶子专家的系统提示是否经过 `buildRolePrompt`（partial）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 5`

```text
[PARTIAL] 5 leaf experts invoked via C-suite subagent receive buildRolePrompt/team section
  EVIDENCE: [A canonical leaf ast-pe via CTO subagent] childRequested=true childSession=... childSystemHasRoleBoundary=true childSystemHasTeamBlock=true promptRegisteredForPe=true childTools=["skill"]
  EVIDENCE: [B specialist ast-frontend-developer, stock manifest] childRequested=false childSystemHasRoleBoundary=false childSystemHasTeamBlock=false AST_UNKNOWN_ROLE hookErrors=2 firstError="agent preset does not map to a canonical AST role" parentToolText="started subagent agent-1"
  EVIDENCE: [C specialist with temp manifest role] childRequested=true childSystemHasRoleBoundary=true childSystemHasTeamBlock=true promptRegisteredForFrontend=true childTools=["skill"]
```

- **A（规范叶子 `ast-pe`，由 `ast-cto` 用 `subagent` 调用）**：子会话确实经过 Host `ast-host` 的 `agent/created` → `buildRolePrompt`；子会话首次模型请求的 system prompt 同时包含 `AST 角色边界（pe）` 和团队段（当前快照中的 `团队认知` / `核心团队`），evidence 记了 `prompt-registered role=pe`。子会话工具只有 `["skill"]`（PE 是叶子，无 `tool-subagent`）。
- **B（当前 specialist `ast-frontend-developer`）**：manifest 的 `roles` 只有 14 个 canonical 角色，没有 specialist；`resolveRole` 返回 null，`agent/created` 记 `AST_UNKNOWN_ROLE`（`agent preset does not map to a canonical AST role`），`agent/pre-step` 也报 `AST_UNKNOWN_ROLE`（2 条 hook error），子会话没有产生模型请求、没有角色边界和团队段。这不是说 subagent hook 不覆盖叶子，而是 **specialist 还不可解析**。
- **C（临时给 manifest 补一个 `frontend-developer` 角色 + 临时 `ast-frontend-developer` preset + CTO `allowedAgentPresets`）**：同一路径立刻生效，子请求含 `AST 角色边界（frontend-developer）` 与团队段，`prompt-registered role=frontend-developer`。
- **对 M1 的直接影响**：M1 的“团队段进 `buildRolePrompt`”对 canonical leaf 生效；若 M1 仍只生成 14 个 canonical preset、不扩展 specialist 解析，则 spec §3.3/AC-T 的叶子场景（`ast-frontend-developer`）看不到团队段且无法运行。需要把 specialist preset 生成/角色解析列入 M1（或明确降级为后续里程碑，但 spec 的 C→叶子委派现状已依赖它）。

---

### ⑥ CEO 关闭原生 `tool-subagent` 后仍正常（pass）

**关键命令**：`pnpm exec tsx spikes/m0/probe.ts --only 6 --live`

```text
[PASS] 6 CEO works without native tool-subagent (conversation + MCP tool)
  EVIDENCE: [mock] dump preset-ast-ceo has tool-subagent=false has dsh-mcp-client=true
  EVIDENCE: [mock] CEO toolNames=["list_mcp_resource_templates","list_mcp_resources","mcp__ast_delegate__ast_delegate","read_mcp_resource","skill"] hasSubagent=false hasMcpTool=true; requests=2 afterToolTexts=["MCP_DELEGATE_OK brief=mock brief primary=cto auth=ok"] reply="after-mcp-tool"
  EVIDENCE: [mock] MCP server toolCalls=[{"name":"ast_delegate","args":{"brief":"mock brief","primary":"cto"}}] called=true authAllOk=true
  EVIDENCE: [live] ceo-no-subagent MCP requests=5 initCount=1 authAllOk=true methods=["server/discover","initialize","notifications/initialized","tools/list","tools/call"]
  EVIDENCE: [live] session tool/call=["mcp__ast_delegate__ast_delegate"]; mcp.toolCalls=[{"name":"ast_delegate","args":{"brief":"m0 live probe","primary":"cto"}}]; toolResultHasMarker=true
  EVIDENCE: [live] CEO reply="我已调用 ast_delegate，把 \"m0 live probe\" 交给 cto；工具返回：`MCP_DELEGATE_OK brief=m0 live probe primary=cto auth=ok`（鉴权通过，委派链路正常）。"
```

- 临时 `preset-ast-ceo` 删掉 `tool-subagent` 后：`--dump-config` 中该 preset 无 `@deepseek-ai/dsh-tool-subagent`、有 `@deepseek-ai/dsh-mcp-client`；mock 记录 CEO `toolNames` 无 `subagent`、有 `mcp__ast_delegate__ast_delegate`（+ 3 个资源工具），两轮模型请求（工具调用→工具结果→最终回答）正常。
- live 单回合：CEO 真的调用了 `mcp__ast_delegate__ast_delegate`，MCP server 收到 `tools/call`，CEO 最终回复准确复述 `MCP_DELEGATE_OK`。说明关掉原生 `tool-subagent` 不影响对话、`ast-host` 角色边界/守卫、或 MCP 调用。
- 与 spec 的差异提醒：`ast-host` 当前 `declaredTools` 只有 `skill/subagent`；为了上面这条路径，探针把 `ast-host` 覆盖成了 `declaredTools: ['skill', 'mcp__ast_delegate__ast_delegate']`（④ 则加了 slow 工具名）。M1 必须把这一项纳入生成配置/守卫，否则 CEO 会看到但不能调用。

---

## 未决问题

1. **SessionPool 的进程拓扑**：resume 会恢复日志记录的 preset，但新建会话只能用进程的 default preset；如果采用“每个 chat 一个 dsh 进程”，除 default 角色外其他角色首次会话无法创建。当前证据支持“每 (chat, role) 一个 dsh 进程（或首次创建后可以 defer 到 role 进程）”；若 M1 想要同进程多角色，需要额外设计（先创建再 resume，或扩展 Host `agentPresets.select` 的非协议路径）。需在 M1 定案。
2. **动态 MCP URL/token 的配置形态**：探针验证了“每次启动时生成重述 CEO preset 的 launch patch（字面 URL + `${credential:AST_MCP_TOKEN}`）”。静态 preset 里 `url: !!js process.env.AST_DELEGATE_URL` 未在本探针实测；`build-presets` 是否直接把 MCP 行写进生成物（会需要每次 chat 动态端口）或改用 `!!js`/环境变量，需要 M1 定。`dsh-mcp-manager` 明确只在 Host 面，不适用。
3. **specialist preset 的数量与生成方式**：92 个 specialist 是否全部生成 `ast-<specialist>` preset、是否进入 manifest `roles` / roster（会影响团队段 A 段计数、`buildRoleDelegationPolicy` 的 roster 校验、`buildRolePrompt` 的 `AST_UNKNOWN_ROLE`），还是单独的角色解析分支；本 spike 的临时 manifest 证明路径可行，但不代表最终形状。
4. **MCP 资源工具与守卫**：启用任何 `dsh-mcp-client` 会自动多出 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`；`ast-host` 的 `declaredTools` 应显式放行还是拒绝，以及是否把它们纳入角色可调用工具说明。角色级 `declaredTools` 目前是全局数组或全量替换的对象，缺少“默认 skill/subagent + 角色追加 MCP”的合并语义，可能需要扩展 guard。
5. **compact 策略与成本**：默认 `~54,272 tokens` 才触发（按 128k/8k 配置）；团队段让系统提示变大后，实际可用上下文和摘要成本需 M1 实测（spec §8.3/8.4）。auto compact 挂到所有角色还是仅 CEO/长会话角色、是否开启 `/compact` 命令，需要产品选择。
6. **MCP 协议版本**：探针最小服务器未实现 `server/discover`，dsh 客户端回退到 legacy `initialize` 并成功；生产 DelegateServer 是使用 `@modelcontextprotocol/server` 2.2.0（同时支持 2026-07-28）还是自写服务器，需要确认其 `server/discover` 行为和定时/断线重连。备选 stdio MCP（spec §3.4/§8）本 spike 未验证。
7. **resume 的额外失败形态**：已测 `not found` / `already exists` / `already open`；未测损坏的 `session.v4.jsonl.zstd`、torn-tail 恢复失败、跨 workspace resume、`subagent` session 直接 resume 的 JSON-RPC 形态（源码明确拒绝）。M1 的 fail-loud 错误码映射应覆盖这些。
8. **Node 引擎**：本机仍为 Node `v24.21.0`（`engines.node` 要求 `^24.22.3 || >=26.13.1`）；与 ADR 0001 相同，探针能跑通但不能作受支持版本证据，CI 需升级。另外本次 `pnpm typecheck`、`pnpm vitest run` 均通过（487 tests；运行环境同样报 EBADENGINE WARN）。

## M1a 落地记录（2026-12-24）

> 对应 spec §7 M1a / ADR 0003 §2。选型与代码入口如下。

1. **MCP 动态 URL/token（未决问题 2 定案：launch patch）**
   - 采用 M0 实测过的 **launch patch 重述完整 CEO preset**，不采用静态 `!!js` 环境变量。原因：DelegateServer 端口是每个 chat 随机的，`failOnStartupError: true` 若写进静态 `ast-ceo.patch.yml` 会让没有 DelegateServer 的 CEO 进程直接起不来。
   - 生成物 `packages/runtime-dsh/presets/ast-ceo.patch.yml` **不含** `dsh-mcp-client` 行；运行时由 `renderCeoDelegateMcpPatch()`（`packages/runtime-dsh/src/presets.ts`）重述 `preset-ast-ceo` 的完整 `config`（含 persona / ast-role / tool-skill / compaction）并追加 `ast-delegate-mcp` 行。`spawnDshRoleProcess` 通过 `delegateMcp` 选项自动写临时 launch patch；`DshExecutor` 的 `ExecutorSessionInput.delegateMcp` 透传。
   - 单一路径来源：`packages/runtime-dsh/src/delegate-mcp.mjs`（TS 包装 `delegate-mcp.ts`）。统一导出 `DELEGATE_MCP_SERVER_NAME=ast_delegate`、`DELEGATE_MCP_TOOL_NAME=mcp__ast_delegate__ast_delegate`、资源工具名、`DELEGATE_TOKEN_ENV=AST_DELEGATE_TOKEN`、`DELEGATE_URL_ENV=AST_DELEGATE_URL`、`DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS=600000` 与 `buildDelegateMcpClientPlugin()`。
   - 行字段：`inject: ['credentials']`、`serverName: ast_delegate`、`transport: streamable-http`、`url`（显式传入或 `AST_DELEGATE_URL`）、`headers.Authorization: 'Bearer ${credential:AST_DELEGATE_TOKEN}'`、`expandTemplates: true`、`failOnStartupError: true`、`reconnect: { enabled: false }`、`toolCallTimeoutMs`（默认 600000，可配；若传 `childRunTimeoutMs` 则必须严格大于它）。token 值只进子进程 env，patch 中只有 credential 引用。
   - 真 dsh `--dump-config` 复核：CEO 段有 `dsh-mcp-client`、无 `tool-subagent`；同进程 CTO 段无 `dsh-mcp-client`。见 `tests/integration/subagent.test.ts`。

2. **CEO declaredTools / PolicyGuard（未决问题 4 定案：guard 派生）**
   - `bundle.patch.yml` 的 `declaredTools` 保持 `[skill, subagent]` 基础列表，不手写第二份 MCP 工具名。
   - `hooks/guard.mjs` 从 `delegate-mcp.mjs` 的 `isDelegateMcpToolForRole(manifest, role, toolName)` 派生：仅 `manifest.hierarchy.coordinator` 放行 `mcp__ast_delegate__ast_delegate` 与 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`；其他角色即使误把工具名写进全局 declaredTools 也保持拒绝。`declaredToolsFor(role)` 与 prompt 的「已声明工具」同步体现。
   - MCP 工具调用的参数（`brief/primary/supporting`）不进入审批类别匹配候选键，`brief` 里出现 `deploy/payment/delete` 不会误触发 `AST_APPROVAL_REQUIRED`。

3. **自动 compact**
   - 所有 `ast-*` preset 追加标准 compaction group：`cordis:group` + `isolate: { compaction: true, toolResultPruner: true }`，子行 `compaction-basic`（留空使用 dsh 默认：thresholdRatio 0.8 / headroomTokens 65536 / retainRatio 0.16）、`command-compact`、`tool-result-pruner`（8192/4096/1024）。生成逻辑在 `presets.ts` 的 `buildCompactionGroup()`。

4. **CEO 不再挂原生 `tool-subagent`**
   - `delegation-policy.mjs`：`mountsSubagentTool` 仅在 `kind === 'manager'` 且存在合法 `allowedAgentPresets` 时为真；`defaultAgentPreset` 随之仅在挂载时为非 null。CEO 的 `canDelegate` / `allowedTargets` / `allowedAgentPresets` 保持不变（供 `ast_delegate` 校验与团队段 `[可调用：通过 ast_delegate 调用]` 标记使用）。manager 的 `tool-subagent` 生成物不变。

5. **持久 DSH_HOME 与 resume**
   - `DshSessionOptions` / `ExecutorSessionInput` 新增：`dshHome`、`sessionId`、`resume`、`extraPatches`、`extraPatchFiles`、`agentsHome`、`delegateMcp`。显式 `dshHome` 时 `DSH_AGENTS_HOME` 默认落在 `<dshHome>/agents-home`，`cleanup()` 只删临时 patch 目录、保留持久目录。`resume=true` 强制要求显式 `sessionId` 与 `dshHome`，否则 `AST_DSH_CONFIG_INVALID`。
   - 协议顺序：`initialize` → `session/resume { sessionId }` →（首个）`session/prompt`。resume 任一失败（`not found` / `already exists` / `already open` / RPC 超时 / 进程退出）统一包装为 `AST_DSH_RESUME_FAILED`（details 带 `sessionId`、`causeCode`、`rpcCode`，message 含人话与 `/new`），不发送 `session/prompt`、不生成新 id。`DshExecutor` 将其映射为 `AST_EXECUTOR_RESUME_FAILED`（`details.dshCode=AST_DSH_RESUME_FAILED`），`capabilities.resume=true`。

6. **specialist 叶子专家（未决问题 3 定案，2026-12-24）**
   - **不**把 92 个 specialist 加进 `manifest.roles` / `manifest.roster`（团队段 A 段仍 14 个 canonical 角色，roster 语义不变，manifest 生成物不手改）。改为在运行层把 specialist 做成“可解析的叶子角色”。
   - `presets.ts` / `build:presets`：在 14 个 canonical preset 之后，为每个 specialist 生成 `ast-<id>.patch.yml`（共 106 个，order 接在 canonical 之后）。specialist preset 形态同 leaf：persona 由 manifest 字段（身份/名称、trigger 作为 focus、boundary、do_not_use_when、outputs、required_inputs、acceptance、partners、叶子声明）生成，`ast-role` 的四个 skill 列表为空，含 `skill-filesystem` / `tool-skill` / compaction，不生成 `tool-subagent`。
   - `delegation-policy.mjs`：新增 `isSpecialist(manifest, id)` 与 `kind='specialist'`；`buildRoleDelegationPolicy` 接受 specialist（`allowedTargets=[]`, `maxDepth=0`, `canDelegate=false`, `mountsSubagentTool=false`）；`availablePresetSet` 纳入 `ast-<specialist>`，manager 的 `allowedAgentPresets` 自动包含其直属 specialist；coordinator 的 targets 仍只到 roster（CEO→C-suite 走 `ast_delegate`）。`subagent-bridge.ts` 的 `RoleDelegationKind` 同步加 `'specialist'`。
   - `plugin.mjs`：`manifestRolesById` / `roleIdFromPreset` / `resolveRole` 认识 specialist；`buildRolePrompt` 为 specialist 构造 role-like 对象（focus=trigger、空 skills、无 MEMORY.md 时回退）；团队段照常生成（A 14、C 其他专家分组、D 无委派权）；manager 的 B 段与 D 段通过共享策略把 specialist 标 `[可调用]`，之前无 canonical leaf 的 manager（如 CCO）也生成 `tool-subagent` 行。
   - `hooks/guard.mjs`：已知角色集合扩展为 roster + specialists；specialist 的 `roleSkills` 视为空集合（skill 调用返回 `AST_SKILL_NOT_ALLOWED` 而非 `AST_UNKNOWN_ROLE`）；manager→specialist 放行，leaf/specialist/coordinator→specialist 拒绝；declaredTools/approval 走通用路径。
   - 仍未决：specialist skill 白名单为空；persona 只有 manifest 字段，没有 AGI 源文件全文；specialist 未做真实模型 live 冒烟。

## 附：探针文件说明

| 文件 | 职责 |
|---|---|
| `spikes/m0/probe.ts` | 入口；解析 `--live` / `--keep` / `--only`；打印快照 hash 与逐项证据，写 `runRoot/m0-results.json` |
| `spikes/m0/lib.ts` | 临时 profile/manifest/preset 副本、yaml/patch 生成、dsh 进程 JSON-RPC 客户端、mock 插件与脱敏 |
| `spikes/m0/mcp-server.mjs` | 最小 streamable-http MCP server（bearer auth、legacy initialize、tools/list/tools/call、可选 slow_probe；`GET/DELETE` 405） |
| `spikes/m0/mock-llm-plugin.mjs` | 可脚本化 `LlmAdapter`（记录请求/工具列表/system 文本，可发出脚本化工具调用、延迟、固定 usage、compaction summary） |
| `spikes/m0/checks/resume.ts` | ① live 重启恢复 + mock SIGKILL/mid-turn SIGTERM/错误形态/预设持久 |
| `spikes/m0/checks/compaction.ts` | ② stock dump 断言 + mock/live 触发与续聊 |
| `spikes/m0/checks/mcp-scope.ts` | ③ 文档/facts + 401 + 同进程 CEO/CTO 对比 + 复用 live CEO 场景 |
| `spikes/m0/checks/mcp-preset.ts` | CEO 的 MCP preset 行与 `ast-host` declaredTools 补丁 helper |
| `spikes/m0/checks/ceo-live.ts` | ③/⑥ 共用的 live CEO（无 `tool-subagent`）+ MCP 调用场景 |
| `spikes/m0/checks/timeout.ts` | ④ 源码默认值/无上限 + 1000ms 失败 / 180000ms 成功 |
| `spikes/m0/checks/leaf-prompt.ts` | ⑤ canonical leaf / stock specialist / temp manifest specialist 三组对照 |
| `spikes/m0/checks/ceo-no-subagent.ts` | ⑥ mock 工具列表与 MCP 回合 + 复用 live CEO 场景 |
