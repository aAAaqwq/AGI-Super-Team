---
tags:
  - 工作
  - 技能
created: 2026-10-20
---

# Xiaohongshu creator workflow

Source model: `creator.xiaohongshu.com`, current browser uploader in social-auto-upload commit `008e4ff`.

## Login

1. Open Xiaohongshu Creator Center.
2. Confirm the creator account.
3. Let the user scan the creator-login QR code with the Xiaohongshu app.
4. Stop on CAPTCHA, unusual-login warnings, or a creator/account mismatch.

## Video note

1. Open Publish and choose video mode.
2. Upload one video.
3. Wait for both the editable title field and a clear completed/processed preview; do not rely on the title field alone.
4. Fill the title. The audited implementation truncates to 20 characters; confirm the live limit.
5. Fill the body/description.
6. Add topics one at a time and select the visible suggestion. Do not leave an unmatched raw tag accidentally in the body.
7. Upload and confirm the video cover when supplied.
8. Set originality only if the user owns the rights and explicitly authorizes the declaration.
9. Set immediate or scheduled publishing; verify local date/time.
10. Review account, title, body, topics, cover, declarations, and schedule.
11. Click Publish or Scheduled Publish once.
12. Wait for a success/processing result, then verify on the creator content-management page.

## Image note

1. Choose image mode before selecting files.
2. Upload images in the intended order.
3. Wait until the title/body editor is visible and thumbnails have finished processing.
4. Fill title and body.
5. Add up to the live platform limit of topics; the audited code caps at 10.
6. Confirm any originality or commercial disclosure.
7. Set immediate or scheduled publishing.
8. Review, submit once, and verify in content management.

## Xiaohongshu-specific safety

- Treat unofficial creator automation as carrying significant platform-agreement risk until the user confirms current authorization.
- Prefer the official sharing/open-platform route when it satisfies the use case.
- Keep the normal account/browser/network stable and operate at low, intentional volume.
- Never retry the publish button blindly. The audited code used an unbounded loop; this skill intentionally replaces it with one submit plus management-page verification.
- Stop immediately on verification, throttling, account restriction, or unexplained redirect.

## 平台硬限制与已知坑（合并自 xhs-publisher，2026-12-18）

- 入口：`https://creator.xiaohongshu.com`（创作者中心）。登录后确认创作者账号再进入发布页。
- 标题 **≤20 字**（含标点），超出会截断。
- 正文 **≤1000 字**（含空格、emoji），超出会截断。
- 图片上限 **18 张**（封面 + 追加素材合计）；建议封面 3:4，≥720×960。
- 草稿按钮常见文案：**「暂存离开」**；发布按钮：「发布」。以 fresh snapshot 里的可见文案为准。
- 「上传图文」可能存在多个同名入口/tab：不要盲点第一个或旧 selector；用当前无障碍树选择与图文上传区域对应的可见项，操作后确认页面确实是图文上传态。
- 正文编辑器是 `contenteditable`（TipTap/ProseMirror）：点击进入后输入/设置文本，然后重新读取渲染值确认字数与内容；不要依赖隐藏 DOM 赋值。
- 话题：在正文末尾追加 `#标签1 #标签2` 或通过话题面板选建议；避免未匹配的原始 # 文本留在正文。
- 默认只存草稿，由人工最终发布；未获明确确认不点「发布」。
- 切平台后登录态可能失效；需要重新扫码时交用户处理。
- 旧 `xhs-publisher` 的 Playwright/CDP 脚本与代理环境变量坑已不适用：统一用 cua-driver 操作有头浏览器。
