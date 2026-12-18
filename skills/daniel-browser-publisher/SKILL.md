---
tags:
  - 工作
  - 技能
name: daniel-browser-publisher
description: 统一浏览器发布器：用 cua-driver 操作真实有头浏览器，在官方创作者后台完成上传、填写与存草稿，经确认后发布并核验。覆盖抖音、小红书、B站、快手、视频号、公众号、知乎、YouTube/TikTok 等。触发：发抖音、发小红书、发B站、多平台发布、publish、存草稿。
---

# 统一浏览器发布器（daniel-browser-publisher）

> **唯一浏览器发布 Skill**。2026-12-18 起，原平台专用发布技能（`douyin-smart-publish`、`xhs-publisher`、`bilibili-publish`）已合并进本技能的平台参考并归档；不再用 Playwright / 无头浏览器 / 各平台独立脚本发稿。
> `daniel-api-publisher` 是另一条独立通道（私有 API 直连，高风险，仅批量矩阵场景），不是本技能的默认路径。

## 一套规则，平台参考只放差异

- **共用（本文件）**：发布简报、驱动方式、操作纪律、安全门、提交与核验、接管条件、回执。
- **平台参考（`references/<platform>.md`）**：入口 URL、字段上限、按钮/标签陷阱、平台特有流程。只读目标平台那一份。
- 禁止在平台参考里另写驱动脚本或第二套自动化；平台差异是数据，不是实现。

## 驱动：cua-driver（唯一）

需要完整 CLI/MCP 语法时读 `cua-driver` skill；常用动作：

1. 预检：`cua-driver status`；异常看 `cua-driver doctor`。不健康先修再发，不要绕道脚本。
2. 观察：`list_windows` 找目标浏览器窗口 → `get_window_state({pid, window_id})` 拿截图 + 无障碍树 + `element_token`。
3. 操作：优先用 `element_token` 做 `click` / `type_text` / `set_value` / `scroll`；无障碍树够不到时才用同窗口截图的像素坐标 `x,y`；按键用 `press_key` / `hotkey`。多步顺序动作可用 `run_steps`。
4. 每次导航、弹窗、上传、切 tab 后重新 `get_window_state`；旧 `element_token` 全部作废，禁止复用。
5. 默认后台投递。`delivery_mode:"foreground"` 会抢焦点和真实指针，只有用户已授权可见控制时才用；被拒绝就停下问，不升级。
6. 上传文件：
   - 页面已在 cua-driver 绑定 tab 中：用 `browser_prepare`（需要时）→ `browser_set_input_files`。
   - 否则走原生文件选择框：点击上传控件 → 对新对话框 `get_window_state` → `⌘⇧G` 输入绝对路径 → 回车/打开 → 等上传完成。
   - 不要用 Playwright `input[type=file]` 注入或旧 selector 碰运气。
7. 登录、扫码、短信、滑块、验证码、MFA 全部交给用户完成。不导出、不打印 cookie；不把登录态复制进技能目录。
8. 关键节点留证据（截图路径记进回执）：打开页 → 上传完成 → 填写后 → 提交前 → 提交后。目录 `/tmp/<platform>_safety/` 或本次运行目录。
9. 最终状态用 fresh snapshot 或 `verify_state` 证明；`effect:"unverifiable"` 不算成功。

## 发布简报（先齐再动手）

- 平台、账号、目标去向（草稿 / 立即 / 定时）
- 视频还是图文；素材绝对路径与顺序；封面路径
- 标题、正文/描述、话题标签、合集/分区
- 可见性、定时（含时区）
- 受众/儿童向、商业/产品链接、原创性、AI 生成/合成内容声明
- 是否已授权最终发布动作

缺失项只问缺的；**不要替用户推断**原创性、商业声明、AI 声明、受众分类或法律确认。

## 默认策略与安全门

- **默认只存草稿**，不直接发布。
- 只有用户在看完提交前摘要后明确说「发布/可以发/ok」才允许点最终发布；该授权只对本次账号+本次内容有效。
- 提交前必须回传：账号、标题、描述/话题、封面、可见性/定时、声明、素材顺序、当前截图。
- 无论用户是否授权，遇到以下一律停手转「待接管」：登录/验证码/滑块/安全警告、账号不符、上传或转码状态不明、页面字段与简报不一致、频率限制提示、平台要求用户没有授权过的声明、同一账号疑似被别处操作。
- 失败升级：同一失败点 3 次（上传/描述）或按钮点击 2 次即停；登录/风控类失败 1 次即停。停止后保存截图、URL、时间与失败步骤，不盲目重试。
- 不确定是否已提交：记下 URL/状态/截图，不重复点发布；到内容管理页按标题/时间查清状态，返回 `published|scheduled|draft|not-found|unknown`，不自动重发。

## 路由

先读 [通用发布流程](references/common-workflow.md) 与 [检测面与账号安全边界](references/detection-and-safety.md)，再只加载目标平台参考：

- 抖音：[douyin.md](references/douyin.md)（含草稿按钮文案变体、登录页识别、字段上限、图文/视频流程）
- 小红书：[xiaohongshu.md](references/xiaohongshu.md)
- 哔哩哔哩：[bilibili.md](references/bilibili.md)
- 快手：[kuaishou.md](references/kuaishou.md)
- 微信视频号：[wechat-channels.md](references/wechat-channels.md)
- CSDN/百家号/其他：[legacy-platforms.md](references/legacy-platforms.md)
- YouTube/TikTok：[youtube.md](references/youtube.md)

页面文案和顺序只当路标，不是永久 selector；实时 UI 与参考冲突时以实时 UI 为准，并停止在不可解释的差异处。X Article 长文可用独立工具 `x-article-publisher`；普通 X 帖与知乎仍按可见界面流程。

## 平台硬约束速查（以实时 UI 为准）

| 平台 | 标题 | 正文/简介 | 标签 | 媒体上限 | 草稿入口文案 |
|---|---|---|---|---|---|
| 抖音 | ≤55 字 | 建议 ≤200 字（含话题） | 3–5 个 `#话题` | 图文 2–35 张；视频 ≤16GB | `存草稿` / `暂存离开` / `草稿` |
| 小红书 | ≤20 字 | ≤1000 字 | `#标签` 追加正文或面板选择 | 图文 ≤18 张（含封面） | `暂存离开`（图文页） |
| B站 | ≤80 字 | ≤2000 字 | ≤12 个，每个 ≤12 字 | 封面 4:3；视频按界面 | `存草稿`（绝不点 `立即投稿`） |

## 返回发布回执

```yaml
platform:
account_label:
content_mode:
title:
visibility_or_schedule:
result: published|scheduled|draft|not-found|unknown|blocked
content_url_or_id:
verified_on_management_page: true|false
disclosures_confirmed:
security_challenges:
evidence: [截图路径 / 关键快照]
remaining_risks:
```

不宣称真实浏览器或 cua-driver「不可检测」；它只减少部分自动化标记，服务端与行为检测仍然存在。
