# Spec：`ast chat` 终端前端重设计（Claude Code 式布局 + 快捷键 + 快速复制）

> 状态：草案（2026-12-27）。
> 范围：`packages/cli/src/ui/**`、`packages/cli/src/commands/**`、`packages/cli/src/render/**` 与对应测试。
> 参考：Claude Code 2.1.314 真实首屏截图 + 客户端二进制中提取的快捷键/文案模式；`ui-ux-pro-max` 的键盘可发现性、对比度、确认反馈、加载反馈规则。

## 1. 问题（用户反馈与基线证据）

用户反馈：「还是很丑，ui/ux 过于乱，参考 Claude Code 的 cli 前端结合客户端源码，可适当直接套用，比如一些快捷键切换、快速复制等」。

2026-12-27 在 120×30 真实 Terminal 截图（`/tmp/ast-visual-ref/ast-before-120x30.png`）与 Claude Code 首屏（`/tmp/ast-visual-ref/claude-startup.png`）对照，差距是**版式结构**而非配色：

| 现状 | Claude Code |
|---|---|
| 顶部横幅带完整 `--resume <36 位 id>`，与输入提示重复 | 左上角紧凑吉祥物 + `Claude Code v…` + 模型/effort + 工作目录，三行收住 |
| 4 行居中大吉祥物 + 状态行常驻在对话和输入之间，占 ~6 行 | 无常驻吉祥物，吉祥物只是欢迎区的品牌标记 |
| 输入区只有 `ceo ›` + 提示行，没有边界 | 上下两条横线包住输入框；占位提示在输入行内；页脚左右显示模式/角色/快捷键与模型/目录 |
| 无快捷键发现入口；无 `? for shortcuts` | 页脚常驻提示，`? for shortcuts`，`shift+tab` 切模式，`ctrl+o` 展开历史，`ctrl+r` 搜历史 |
| 工具/委派行平铺 | `⏺ 工具(...)` + `⎿` 子行、`(ctrl+o to expand)` 折叠/展开 |
| 无复制能力 | `/copy [N]` 复制第 N 新回答；复制后确认提示 |
| `Esc` 无行为；`Ctrl+C` 空闲即退出 | `Esc` 取消/双击清空输入；空闲 `Ctrl+C` 需再按一次（或 `Ctrl+D`）才退出 |

## 2. 参考依据

### 2.1 Claude Code 客户端（2.1.314 二进制字符串 + 首屏截图）

- 快捷键动作与默认键：`shift+tab` → `chat:cycleMode`；`ctrl+o` → `app:toggleTranscript`（`(ctrl+o to expand)` / `expand history`）；`ctrl+r` → `history:search`（`search history`）；`ctrl+g` → `chat:externalEditor`（`edit in $EDITOR`）；`ctrl+t` → `app:toggleTodos`；`esc` → `chat:cancel`；`?` → `? for shortcuts`。
- 文案：`Press X again to exit`、`(press Ctrl+C again to exit, or Ctrl+D)`、`Copied characters to clipboard`、`Copied to clipboard`、`/copy — Copy Claude's last response to clipboard (or /copy N for the Nth-latest)`、`[Pasted text #N +X lines]`、`Type to Search`、`No matching sessions found.`。
- 首屏版式（120×30 截图）：左上角小号像素吉祥物；右侧 `Claude Code v2.1.314`（白色粗体）+ 版本（次要）；下一行模型 + effort + 计费；下一行工作目录（次要）；底部一条右对齐 `● high · /effort`，横线，`❯` 输入行 + 灰色占位，横线，页脚 `>> auto mode on (shift+tab to cycle) · ← 12 agents`（品牌色/次要色）；其余留白。

### 2.2 `ui-ux-pro-max` 规则（与本任务相关）

- 对比度：正文 4.5:1+，次要文字不得灰上加灰（上一轮已修，本次保持 token）。
- 键盘可发现性：快捷键要能在界面里被发现（`?` 浮层 + 页脚提示 + `/shortcuts`）。
- 确认反馈：成功操作要有简短确认（复制成功 toast/系统行）；失败要给可执行动作。
- 加载反馈：等待与流式阶段有明确状态，且与输入区状态一致（不可提交时明确提示）。
- 一致反馈：同一状态用同一套颜色/措辞。

## 3. 目标版式（120×30 示例）

### 3.1 首屏（新会话）

```
 ╭─────╮  AST Conductor
 │ ·‿· │  live · deepseek-flash · ceo
 ╰──┬──╯  ~/Documents/MyVault · 会话 8a3c3d67
    ╱ ╲

────────────────────────────────────────────────────────────────────────────
› 输入任务，/help 查看命令
────────────────────────────────────────────────────────────────────────────
·‿· live · ceo (shift+tab 切换) · ? 快捷键 · ctrl+y 复制        deepseek-flash · ~/MyVault
```

- 欢迎块只出现于新会话/恢复会话的顶部（随对话滚动），不再有独立横幅与常驻大吉祥物。
- 吉祥物 4 行小图（品牌色 `#D97757`），右侧三行：标题（白粗体）、模式·模型·角色（次要色 + 品牌色状态点）、短工作目录 · 短会话 id（次要色）。
- 窄屏（<60 列）：无吉祥物图形，欢迎块压缩为一行 `AST · live · ceo · ~/ws`。

### 3.2 对话中

```
› 帮我审查一下这个 API 限流设计

⏺ ceo
  （Markdown 正文）

  ⏺ ast_delegate → CTO
    ⎿ ✓ cto skill · api-design 完成
    ⎿ ✓ cto 完成（2.4s） · 详情 ctrl+o 展开
  ⎿ 回执 receipt-4943a2da… · ceo、cto · /receipt

────────────────────────────────────────────────────────────────────────────
› 输入任务，/help 查看命令
────────────────────────────────────────────────────────────────────────────
·‿· live · ceo (shift+tab 切换) · ? 快捷键 · ctrl+y 复制        deepseek-flash · ~/MyVault
```

- 用户消息：`›`（品牌色/白）+ 正文；块前后各一空行。
- 助手消息：`⏺ ceo`（`⏺` 品牌色/白，角色名白粗体），正文按当前 Markdown 渲染（缩进 2 空格以对齐 `⏺` 后的内容列）。
- 工具/委派改为树形：
  - 顶层 `⏺ ast_delegate → CTO`（成功/进行中/warn/error 用现有 tone 色）。
  - 子行统一 `  ⎿ ` 前缀（2 空格 + `⎿ ` + 内容），不再用 `▸/✓/⚙/⇢` 混排；`▸ cto 开始执行` 作为子行。
  - 回执行 `  ⎿ 回执 …` 用次要色，跟在回答/委派后。
  - 默认折叠细节；尾部提示 `(ctrl+o 展开)`；`ctrl+o` 切换展开后显示细节（工具参数摘要/任务 id/完整回执字段等）并提示 `(ctrl+o 收起)`。
- 空行规则：用户块/助手块/过程块/错误块之间统一一个空行，不重复。

### 3.3 运行中（思考/流式/等待批准）

```
  ✻ 思考中… · ceo · 3s (esc 取消)
────────────────────────────────────────────────────────────────────────────
› 输入任务，/help 查看命令        ← 输入框保持可见但变暗；草稿保留、Enter 不提交
────────────────────────────────────────────────────────────────────────────
·‿· live · ceo (shift+tab 切换) · ? 快捷键 · ctrl+y 复制        deepseek-flash · ~/MyVault
```

- 状态行放在输入区上方（替代当前 spinner + 大量 activity 文案）：`✻ 思考中… · {角色} · {秒}s (esc 取消)`；流式时 `✻ 流式输出 · {角色} …`；等待批准时 `✻ 等待批准 · {角色} (esc 取消)`。
- Esc 或 Ctrl-C 取消当前回合；取消后可继续输入。

### 3.4 审批框

保持现有审批框内容与限宽，但放在输入区位置（替换输入框），页脚（模式/提示）保留；标题/原因/y/n/r/Ctrl-C 不变。

### 3.5 `?` 快捷键浮层

```
快捷键
  shift+tab  切换角色（ceo → cco → … → pe → ceo）
  ctrl+o     展开/收起工具与回执细节
  ctrl+r     搜索输入历史
  ctrl+y     复制最近一条回答
  ctrl+l     清屏
  esc        取消当前回合 / 双击清空输入
  ctrl+c     取消当前回合；空闲时再按一次退出
  ctrl+d     退出
  ?          打开/关闭本浮层
  alt+enter  换行（行尾 \ 亦可）
  tab        补全命令/角色
  esc        关闭
```

- 输入为空且空闲时按 `?` 打开；浮层优先于输入编辑；`esc`/`?`/任意提交关闭。输入非空时 `?` 正常输入。

### 3.6 斜杠命令菜单

- 输入以 `/` 开头且命令 token 中不含空格时，在输入框上方显示过滤候选列表（最多 6 行）：`▸ /agent [id|序号]  查看角色索引或切换当前角色`；`↑/↓` 移动高亮（此时不切历史）、`Tab` 补全、`Enter` 执行选中命令（无参数命令立即执行；带参数命令补全为 `/cmd ` 留待输入参数）。无匹配显示 `无匹配命令`。
- 命令元数据（名称/参数/描述/分组）只定义一处：`chat-commands.ts` 导出 `COMMAND_METADATA`，`/help`、菜单、Tab 补全、`/shortcuts` 共用。

## 4. 颜色 token（在现有 `ui/theme.ts` 上收敛）

| token | 值 | 用途 |
|---|---|---|
| brand | `#E59373` | 吉祥物、用户 `›`、页脚模式/状态脸、选中高亮（暖色品牌；在真实终端底色 `#2A2E3A` 上实测 ≥4.5:1） |
| text | `#E6E6E6` | 正文、标题 |
| secondary | `#93A4B5` | 次要文字、提示、回执、页脚 hint（保持 ≥4.5:1） |
| border | `#7A8794` | 两条横线、表格线、树形连接（非文本在真实底色上 ≥3:1） |
| accent | `#5FD7E0` | 工具名、`⏺` 助手标记、命令名、链接 |
| success / warn / error | `#5CD68A` / `#FFD166` / `#FF6B6B` | 与现有一致 |

所有颜色仅在 `ui/theme.ts` 定义；EventList/Markdown/Mascot/PromptInput/ApprovalPrompt 从 token 取。

## 5. 快捷键（单一来源 `ui/keymap.ts`）

`keymap.ts` 定义 `ACTIONS`：id、keys（chord 数组）、label、description、group。App 的键盘处理、`?` 浮层、`/shortcuts` 命令、测试都从它读取，禁止多处硬编码键名。

| 键 | action | 行为 |
|---|---|---|
| `shift+tab` | `chat:cycleAgent` | 按角色索引顺序循环切换 activeAgent（ceo → 其余 manifest 顺序 → ceo），复用 `/agent <id>` 同一路径（持久化 activeAgent、清 input、打印 `已切换到 X` 简短确认或仅更新页脚 + 一行确认）；页脚显示 `(shift+tab 切换)` |
| `ctrl+o` | `app:toggleExpanded` | 切换展开/折叠：工具/委派细节、回执字段；折叠时显示 `(ctrl+o 展开)`，展开时显示 `(ctrl+o 收起)` |
| `ctrl+r` | `history:search` | 进入增量历史搜索：提示行 `历史搜索: <query> ▏`，输入过滤历史（最近的匹配优先），再按 `ctrl+r` 取更旧匹配；`Enter` 接受进输入（不提交），`Esc` 取消 |
| `ctrl+y` | `chat:copyLast` | 复制最近一条 assistant 回答（原始 Markdown 文本）到系统剪贴板；成功 toast `已复制到剪贴板（第 1 条，N 字）`；失败给动作提示 |
| `/copy [N]` | 命令 | 复制倒数第 N 条 assistant 回答（缺省 1）；非法 N 报错 `用法：/copy [N]`；同一剪贴板 helper |
| `ctrl+l` | `app:clearScreen` | 清屏（等同 `/clear`） |
| `esc` | `chat:interrupt` | busy/审批中：取消当前回合（同 Ctrl-C 取消）；空闲且输入非空：第一次提示 `再按 Esc 清空输入`（2s），第二次清空；空闲且输入空：无操作 |
| `ctrl+c` | `app:interruptOrExit` | busy：取消当前回合；空闲：第一次 toast `再按一次 Ctrl+C 退出（或 Ctrl+D）`（2s），第二次退出 |
| `ctrl+d` | `app:exit` | 空闲退出；busy 不退出 |
| `/shortcuts` | 命令 | 以文本输出同一份快捷键表（与 `?` 浮层同源） |
| `alt+enter` | `chat:newline` | 换行（与 `shift+enter`、行尾 `\` 并存） |
| `tab` | completion | 保持现有命令/角色补全 + 斜杠菜单 |

说明：
- `Shift+Tab` 在 ast 语境对应 Claude Code 的 `chat:cycleMode`——我们没有 permission mode，但有多角色对话，因此切换当前对话角色；页脚始终显示 `(shift+tab 切换)` 使其可发现。
- 延迟/暂不做：`ctrl+g` 外部 `$EDITOR`（需 Ink suspend/resume，风险高，列 TODO）；`/keybindings` 自定义键位文件（后续可基于 keymap.ts 扩展）。

## 6. 剪贴板 helper（`ui/clipboard.ts`）

- `copyToClipboard(text, deps?) → { ok: true } | { ok: false, code: 'AST_CLIPBOARD_UNAVAILABLE' | 'AST_CLIPBOARD_FAILED', message }`。
- 平台命令：darwin `pbcopy`；linux 依次尝试 `wl-copy`、`xclip -selection clipboard`、`xsel --clipboard --input`；win32 `clip`。使用 `spawnSync`（input: text，timeout 2s），不打印文本。
- 失败文案：`复制失败：未找到剪贴板命令（安装 xclip 或 wl-clipboard 后重试） [AST_CLIPBOARD_UNAVAILABLE]`。
- 测试可注入 fake clipboard（App/命令 context 增加可选 `clipboard` 依赖）。

## 7. 验收标准（AC）

- AC1 首屏：新会话 120×30 首屏为 Claude Code 式欢迎块（紧凑吉祥物 + 标题/模型/目录三行），无顶部横幅、无 `--resume` 长 id、无常驻大吉祥物；窄屏 <60 列退化为单行欢迎。
- AC2 对话版式：用户 `›`、助手 `⏺ ceo` + 2 空格缩进正文、工具/委派 `⏺ …` + `  ⎿ ` 子行、回执 `  ⎿ 回执 …`（次要色）；块间统一一空行；无重复提示。
- AC3 输入区：上下两条横线包住输入；占位提示在输入行内；页脚左右信息在 120 列完整、80 列省略右半、46 列仅 `·‿· live · ceo · shift+tab · ?`。
- AC4 运行中：状态行 `✻ 思考中… · ceo · Ns (esc 取消)` 位于输入区上方；输入变暗、草稿保留、回车不提交；Esc/Ctrl-C 取消显示「已取消」。
- AC5 审批框：仍为当前人话版本，替换输入区，页脚保留。
- AC6 `?` 浮层：空输入按 `?` 打开快捷键表（来自 keymap.ts），`esc`/`?` 关闭；输入非空时 `?` 作为字符输入。
- AC7 Shift+Tab：循环切换角色，等价 `/agent <id>`；页脚提示始终可见；不破坏 Tab 补全。
- AC8 Ctrl+O：展开/收起工具细节与回执；折叠提示 `(ctrl+o 展开)`，展开提示 `(ctrl+o 收起)`。
- AC9 Ctrl+R：历史搜索过滤、`ctrl+r` 循环更旧匹配、Enter 接受、Esc 取消；不影响普通 ↑↓ 历史。
- AC10 复制：`/copy`、`/copy 2`、`Ctrl+Y` 复制正确文本到剪贴板并显示确认；无剪贴板命令时给可执行错误；不依赖真实 pbcopy 的测试用注入。
- AC11 Esc/Ctrl+C/Ctrl+D：空闲 Ctrl+C 二次确认退出、Ctrl+D 退出、Esc 双击清空、busy 时取消不退出。
- AC12 `/shortcuts`：输出与 `?` 浮层同一份 keymap 表；`/help`、命令菜单、Tab 补全共用 `COMMAND_METADATA`。
- AC13 斜杠菜单：输入 `/` 显示过滤候选（≤6 行，`▸` 高亮），↑↓ 移动、Tab 补全、Enter 执行/补全；无匹配提示；宽度不足不溢出。
- AC14 回归：所有既有测试更新后全绿（typecheck + vitest + validate:contracts + build:presets --check + demo），无 tmux/终端残留。

## 8. 里程碑 / 实现顺序

1. **M1 版式重做**：`theme.ts` 新增 brand/border；`Welcome` 块替换横幅+常驻吉祥物；EventList 树形工具/回执与助手/用户版式；`Composer`（上下横线 + 占位 + 状态行 + 页脚）；输入提示行合并进占位；现有测试更新。
2. **M2 快捷键与复制**：`ui/keymap.ts`、`ui/clipboard.ts`、App 键盘处理重构（Esc / double Ctrl+C / Ctrl+D / Ctrl+L / Ctrl+O / Ctrl+Y / Shift+Tab / `?` 浮层 / Ctrl+R 历史搜索）；`/copy [N]`、`/shortcuts` 命令；`COMMAND_METADATA` 单一来源。
3. **M3 斜杠菜单**：输入 `/` 候选浮层（过滤、↑↓、Tab、Enter、无匹配、宽度保护）。
4. **M4 视觉验收**：真实 Terminal 截图（120×30、100×30、46×20；live 简单问答 + 委派 + 审批 + `?` 浮层 + 斜杠菜单 + 复制反馈），`frontend-visual-reviewer` 2 视角复验，修完再 PR。

## 9. 未覆盖 / 暂不做

- 终端浅色主题、Windows Terminal 的图形差异（颜色用 ANSI/truecolor，256 色可降级）。
- `ctrl+g` 外部编辑器、可配置 `~/.ast/keybindings.json`（keymap.ts 已为后续留出结构）。
- 图片粘贴 / `ctrl+v` 图片（现有文本粘贴走 usePaste）。
- 鼠标交互（终端鼠标模式）。
