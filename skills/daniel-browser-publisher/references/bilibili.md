---
tags:
  - 工作
  - 技能
created: 2026-10-20
---

# Bilibili creator workflow

The audited project delegates Bilibili to the external `biliup` binary. The visible-browser flow below maps the same metadata into Bilibili Creator Center; exact live UI remains authoritative.

## Login

1. Open Bilibili Creator Center in the user's normal browser.
2. Let the user complete QR/password/MFA login.
3. Confirm the channel identity and open video submission.

## Video

1. Upload the video file once and wait for processing.
2. Fill the title and description.
3. Select the correct category/partition. The source CLI requires a numeric `tid`; in the browser verify the human-readable category.
4. Add tags.
5. Upload and confirm the cover.
6. Review type/source/copyright/originality fields and set them only from user-supplied facts.
7. Choose immediate or scheduled publication and confirm timezone.
8. Review the complete submission.
9. Submit once.
10. Verify the item in submission management and report whether it is processing, under review, scheduled, rejected, or published.

## Safety notes

- Do not download or execute `biliup` when the requested mode is real-browser Computer Use.
- Do not infer category, copyright source, or originality.
- Bilibili review acceptance is not the same as upload completion.

## 入口与字段上限（合并自 bilibili-publish，2026-12-18 实测）

- 投稿页：`https://member.bilibili.com/platform/upload/video/frame`
- 草稿管理：`https://member.bilibili.com/platform/upload-manager/article?group=draft`
- 登录：B站 APP 扫码 / 手机号验证码；切平台后可能需要重新扫码。

| 字段 | 上限/要求 |
|---|---|
| 标题 | ≤80 字（页面显示 `N/80`） |
| 简介 | ≤2000 字；`contenteditable` 大文本域，先点入再输入 |
| 标签 | ≤12 个，每个 ≤12 字；输入后回车确认 |
| 封面 | 4:3；上传后需点「完成」 |
| 创作声明 | 只按用户明确事实选，例如 AI 内容才选「含AI生成内容」 |
| 草稿按钮 | 「存草稿」；未获明确授权绝不点「立即投稿」 |

## 已知坑

- 分区下拉列表**不是按拼音排序**：需要在下拉列表内滚动寻找；用无障碍树可见项定位，不要凭坐标硬点。
- 系统可能自动误加无关标签（如「说的道理」「音MAD」等）；提交前逐个核对并删除错误标签。
- 简介框是 `contenteditable` div：先点击进入再输入，并回读确认内容完整。
- 封面 4:3：上传后必须点「完成」。
- 草稿按钮文案是「存草稿」，不是「保存」。
- 登录态切平台容易掉：从其他平台切到 B站需重新扫码。
- 旧 `bilibili-publish` 的 `aha_browser_use` / `bu` 后台窗口不可见，已废除；统一用 cua-driver 操作可见有头浏览器。

## 分区参考

| 内容类型 | 推荐分区 |
|---|---|
| 音乐/声音设计/演奏 | 音乐 → 音乐现场/演奏 |
| 知识科普/人文历史 | 知识 → 社科·法律·心理 |
| 影视解说/剪辑 | 影视 → 影视杂谈 |
| 游戏相关 | 游戏 → 单机游戏/电子竞技 |
| 数码/科技评测 | 科技 → 数码/计算机技术 |
