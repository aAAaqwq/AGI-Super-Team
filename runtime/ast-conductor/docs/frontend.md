# AST Workbench Preview · 桌面端与本机 Web

工作台与 CLI 独立构建、独立版本。当前预览限 macOS ARM64、本机单用户、单负责人文本处理。今日和任务详情共用内嵌输入框。默认「对话」只回复；明确选「交办」后返回可审阅的正文。两种模式都不启用工具或真实委派。任务完成不代表已复核或已外发。

## 本地验证

从 `runtime/ast-conductor/` 执行，使用 Node 26.15.1 和 pnpm 11.7.0。开发机需有 Electron 二进制和 Playwright Chromium（已有兼容浏览器可设置 `AST_TEST_BROWSER` 为可执行文件绝对路径）。

```bash
pnpm install --frozen-lockfile
pnpm --filter ast-desktop exec install-electron  # 首次桌面构建，使用锁定版本自带的安装命令
pnpm build:workbench
pnpm test:workbench       # 两个浏览器上下文、真实本地服务、模拟模型
pnpm test:desktop         # 临时数据目录、随机占位凭据；需允许 AST 专用钥匙串条目，不发模型请求
```

本地预览包：`CSC_IDENTITY_AUTO_DISCOVERY=false pnpm pack:desktop`（仅 ad-hoc 签名，不公证、不发布）。`node scripts/check-desktop.mjs` 校验应用和运行时资源。不要把本地包当作正式发行版。

### 受管浏览器验收（本机、模拟模型）

首次完成 `pnpm install --frozen-lockfile` 后，在 `runtime/ast-conductor/` 的交互终端执行 `pnpm dev:managed`。它只构建当前 Web 客户端，随机回环端口提供真实 Runtime Service 与 Conductor，不需要 Electron、供应商凭据或安装包。macOS 会打开默认浏览器，其他环境访问终端给出的本机 URL。用该终端的单次配对码连接（3 分钟内有效），回车可换码；不要分享终端内容。认证失效后重新配对。

页面标明「受管验收 · 模拟模型」，适合核对提交、事件、取消、会话和回执，不能证明真实推理。工作区是临时目录，正常 Ctrl+C 退出即清理；只使用测试文本。断线不会切换到示例空间。修改源码后重新运行命令获取新构建。CI 用 `pnpm --filter @ast/workbench build` 和 `pnpm test:workbench` 自动验证同一服务入口；它不读取个人模型配置。Vite 热更新仍用于下面的独立示例。

### 只读团队目录

已配对后进入「团队」，按名称、职责或 `@` 加角色 ID 搜索。目录来自受管服务校验过的运行清单；顶层顺序复用 CLI 角色索引，专家按所属负责人列出。查看成员不改变当前对话的接收者，也不会触发推理。可发起文本对话只表示服务有对应配置及通道，不代表供应商已联网验证。此版本仍只允许协调者处理文本；点名和团队实际派发不在本项范围。

## 签阅室前端演练

工作台入口和演练入口使用同一套 `Room`、会话阅读顺序、成果纸面和常驻编辑器。常规构建只从 `apps/web/src/main.tsx` 进入，桌面和浏览器均使用服务返回的记录：按 `chatId` 整理可见历史，按 `runId` 定位一次执行，失败时标明其他正文的来源。任务详情展示该轮公开事件，离开页面只取消订阅。

「带上文」勾选时，客户端只发引用 ID，服务限定在同会话、同路由及配置版本，沿显式关联回溯最多 6 轮、16 KiB 的成功问答。取消勾选从本轮开始新的上下文链。旧记录没有可靠的目的地标识时只读，不自动转发；临时固定模型仅在本进程内复用上文。切换模型或供应商不静默迁移旧内容。当前文本执行器不支持运行中追加，可先编辑下一轮草稿，结束后手动发送。演练中的「补充本轮」不代表真实执行器具备该能力。

### 开发验收：浏览器热更新（默认）

从 `runtime/ast-conductor/` 执行 `pnpm --filter @ast/workbench dev:studio`，打开 <http://127.0.0.1:5173/>。这是独立的 Vite 开发入口，只监听本机，不需要启动 Runtime Service、配对或填写 Key。若端口被占用，先确认是否已有同一工作台实例，不自动切换端口或停止其他服务。结束验收时在启动终端按 Ctrl+C。

修改 React 组件和样式通常可以直接看到更新；手动刷新、改变 Hook 结构或某些模块边界可能重置演练状态。日常界面反馈不需要构建 Web、打 DMG 或替换应用。真实配对、桌面专属能力与安装升级仍需另验。

### 离线快照（可选）

仅需要固定版本的本机文件时，从运行时根目录构建离线演练：

```bash
pnpm --filter @ast/workbench build
node scripts/build-studio.mjs
pnpm exec tsx scripts/verify-studio.ts
```

用浏览器打开 `dist/ast-ui/index.html`。这是独立的本机文件，不在工作台静态资源或安装包内。`apps/web/src/studio/` 只提供虚构样本与内存交互：审阅结尾、版本切换、归入项目、组队与绑定、资料范围、计划与接管演练。刷新即重置。界面演练不构成真实授权、复核、预算或交付凭证。生产入口不读取 URL 参数切换到示例空间。

## 运行与数据范围

- `apps/desktop` 启动独立 Node 进程，`packages/runtime-service` 在 `127.0.0.1` 随机端口提供同一份 `apps/web` 构建与 HTTP/SSE。桌面关闭窗口并不退出服务；退出应用才停止。不是操作系统常驻服务。
- 工作台不再依赖启动时输入 Key。打开「新对话 → 选择模型 → 添加模型」，或「我 → 模型与供应商」。一个 HTTPS 供应商可登记多个模型，手填 ID 或主动获取列表。列表接口会联系供应商，不会自动发起推理；发送对话和交办均可能产生费用。
- 首次添加时指定初始默认，后续在管理页明确更改全局默认。对话显式选择在受理后保存；「跟随默认」恢复继承。取消草稿不改已有对话。切换不会重启服务，已派发的任务保持原路由。失效或删除的指定模型需重新选择。密钥失效后在桌面编辑供应商，再从原任务主动重试。
- macOS 钥匙串保护 Electron `safeStorage` 使用的加密密钥；供应商凭据以密文与本机目录原子保存，绑定供应商和接口地址。换址必须重填 Key。系统拒绝访问时不回退到明文。临时签名的版本升级可能需要用户重新允许钥匙串访问。`dev.4` 没有持久化旧 Key，需要输入一次。不要在任务文本中填写密钥。
- 桌面端可生成一次性配对码并撤销浏览器连接。浏览器仅能查看获准模型和任务、交办与取消，不可管理供应商或读取密钥。配对凭据只在内存中，不经 URL 传递。
- Web 只消费 `@ast/contracts/service` 的公开投影。任务经 `Conductor.chatTurn` 执行，工作台不启动真实 dsh 工具、MCP、电脑控制或角色委派。CLI 共享 `@ast/conductor/sessions` 的文件格式，仍在自己的进程中执行，不与工作台并写。
- 山景图 `apps/web/src/styles/ridge.webp`：取自 [Unsplash](https://images.unsplash.com/photo-1469474968028-56623f02e42e)（2026-12-30），转为 WebP，遵循 [Unsplash License](https://unsplash.com/license)。

---

## 早期 CLI 设计记录（非工作台现状）

以下是桌面预览之前的方案，保留以说明候选面板和历史取舍。插件路线、打包设想和待办不代表当前实现或发布承诺。

### 1. CLI v1 边界

v1 的唯一展示面是 CLI（`packages/cli`）：

- `ast chat`：Ink 8 + React 19 终端交互（流式文本、路由假设横幅、工具/委派/技能过程、斜杠命令、会话恢复、人工审批 y/n、Ctrl-C 取消）。
- `ast run`：单发 run，人读报告或 `--json`。
- `ast doctor` / `sessions` / `receipts` / `memory review` / `skills list` / `version`：只读或审计型命令。
- 渲染逻辑与协议解耦：conductor 事件通过 `ConductorEvent` 进入 `packages/cli/src/render/*` 与 Ink 组件，不把业务规则写进界面。

明确不做：

- 不做 Web 面板、Electron/Tauri 桌面壳、图形化组织图/任务 DAG、Playwright UI e2e。
- 不引入前端构建链（Vite）或 UI 依赖到 runtime workspace。
- 不提供 HTTP/WebSocket server；CLI 与 conductor 同进程。
- `.ast/config.json` 的 `ui.panels` 只是 `ProjectConfigSchema` 的声明枚举（`org` / `skills` / `runs` / `memory` / `reviews` / `receipts`），当前没有消费方。

### 2. 未来前端的目标

目标是复用 dsh 的客户端 UI 插件体系（`dsh-client-ui-*` 的 Slot/Factory 与共享 React 模块），在 AST Conductor 的 Client API 之上提供六个只读/复核视图，而不是再写一套状态与业务逻辑：

| 视图 | 数据源（Conductor API） | 主要操作 | 约束 |
|---|---|---|---|
| **组织 org** | `manifest.roles`、`hierarchy`、`kits`、`.ast/` effective overlay、`ast doctor --json` | 查看角色边界/skill 白名单/委派关系/父级；对比 canonical 与 effective 差异 | 只读；不能在前端改 canonical 组织或 `.ast/` 文件。 |
| **技能 skills** | `manifest.skills`、`Role.skills`；`ast skills list` 对应 Conductor API | 按角色/分类/风险查看白名单与 hash；显示本地技能来源 `.ast/skills` | 只读；加载/启用仍由 manifest 与 SkillBinder 决定。 |
| **运行 runs** | `Conductor.submit()` 的事件流、`listSessions()`、RunStore 事件 | 实时流式事件、路由假设、任务 wave/DAG、工具/委派/技能加载、会话恢复 | 事件只来自 conductor；前端不直接读 `events.jsonl` 或 dsh 进程。 |
| **记忆 memory** | `Conductor.memoryReview()`、`listCandidates()` | 浏览 L3 candidate/verified、来源事件、风险与标签 | 只读；不提供绕过 `ast memory review` 的直接写库入口。 |
| **复核 reviews** | `proposeDiff()` / `approveDiff()` / `rejectDiff()`；`ApprovalBroker` 的审批记录 | 查看 canonical/vault 待审 unified diff、输入 reviewer/reason 做决定；不可逆动作人工审批 | 决定只写审计（`applied:false, written:false`）；hard gate 不可绕过；审批超时/关闭按拒绝。 |
| **回执 receipts** | `getReceipt(runId)`、`ast receipts show --json` | 查看 contract_hash/policy_hash/agents/skills/artifacts/evidence/approvals/status | 只读；`verified` 由 conductor 的结构化 Governor 证据链推导，UI 不得自行标记。 |

### 3. 技术形态与选型（历史候选）

候选方案（记录方向，尚未做 PoC 决策）：

- **Web 面板（优先复用 dsh 客户端）**：React 19 + Vite（SPEC 目标 Vite 6）+ TypeScript + Tailwind；作为 dsh client UI 插件加载，通过 Slot/Factory 注册上述 6 个面板，与 dsh Web 共享 React 运行时模块表。优点：不必重造桌面壳、与 dsh 现有 settings/会话 UI 同栈；风险：依赖 dsh developer preview 的客户端插件 API，需锁版本并与 ADR 0001 同样的方式做 API spike。
- **桌面应用（Electron vs Tauri）**：桌面壳待评估：
  - Electron：可复用 dsh desktop / electron-builder 现有打包经验，生态成熟；体积与内存较大，需处理本地服务生命周期。
  - Tauri：体积小、Rust 壳 + 系统 WebView；但跨平台 WebView 差异、与 dsh 插件的复用程度、打包签名链需额外验证。
  - 评估维度：与 dsh client 插件复用度、审批对话框原生能力、离线运行、自动更新、签名/公证、macOS 目标优先。
- **接口层**：
  - 继续以 Conductor 的 Client API（`createConductor` 暴露的 `Conductor` 接口）作为唯一业务入口；前端只消费 `ConductorEvent`、`RunResult`、`Receipt`、`MemoryReviewResult` 等类型。
  - 传输候选：dsh 客户端已有的 Typert RPC / SDK JSON-RPC 通道（若复用 dsh 客户端插件，优先沿用其 RPC 约定）；或在独立 Web 模式下由本地进程暴露受控 JSON-RPC/HTTP 桥。**当前未实现任何 RPC server 或前端传输层**。
  - 会话/运行状态在 UI 侧只做视图缓存；事实源仍是 RunStore（L2）与 SQLite（L3）；前端不得直接读写 `.ast/memory/ast.sqlite`、`runs/` 或 dsh 内部文件。
- **图形可视化**：组织图/任务 DAG/记忆来源图可评估 `@xyflow/react`（SPEC 预留）；需要先有稳定的 org/hierarchy 与 wave 数据形状，避免把布局逻辑耦合进界面。

### 4. 与现有 CLI/协议的关系

- `ast chat` 已实现的事件流与斜杠命令（`/route`、`/team`、`/skills`、`/memory`、`/receipt`、`/help`、`/quit`）是未来 UI 面板的行为基线；UI 不新增第二套判定逻辑。
- 审批：CLI 的 `ApprovalBroker` 已定义 `ApprovalPromptView` / `ApprovalPromptHandler` / `ApprovalRecord`，未来 UI 只需实现同一 handler 接口（弹窗 y/n + 超时/取消），记录格式不变，`mergeApprovalsIntoReceipt` 继续复用。
- 错误展示：继续遵守「人话 + `AST_*` 编号」；堆栈与诊断细节放折叠诊断面板/日志，不上主界面。
- 用户面文案遵循项目 `ui-copy-contract` 约束（只保留决定、事实、失败动作）。

### 5. 进入实现前的前置条件

1. dsh 客户端插件 API（Slot/Factory/RPC）与面板生命周期做独立 spike，记录 ADR；不满足则评估独立 Web + 本地 RPC 桥。
2. 收敛稳定 Conductor Client API 契约（事件类型、审批、memory review、receipt 状态），补契约测试；避免 UI 直接依赖内部 store 形状。
3. 明确桌面壳选型（Electron/Tauri）与打包/签名/自动更新方案。
4. 补 Playwright 视觉与交互测试、键盘可达性、明暗主题与 320/768/1024/1440 断点验证后，才把 UI 计入交付。
5. 回执 `verified` 推导与 canary 证据链已在 mock 路径落地（`pnpm canary --mock`）；live 真实中转仍未验证。UI 只展示结果，不在前端伪造状态。

### 6. 明确不在前端职责内

- 路由/选人/权限/策略判定（唯一源在 contracts/conductor）。
- 直接启动 dsh 子进程或读取其会话日志。
- 记忆自动晋升与 canonical/vault 落盘（必须经 conductor/memory 的服务与审计）。
- 模型密钥展示或存储（配置只含 `apiKeyEnv` 名称，UI 不接触密钥值）。
