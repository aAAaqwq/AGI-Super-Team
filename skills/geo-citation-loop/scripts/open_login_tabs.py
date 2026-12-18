#!/usr/bin/env python3
"""打开持久化浏览器配置，供人工登录/过验证码一次。

为什么需要它：豆包 / 千问 / 元宝对**未登录 + 自动化**的组合会分别给出
图片点选验证、滑块验证、微信扫码登录墙。匿名自动化跑不通。
用同一个持久 profile 让真人过一次验证，之后的采集复用这套 cookie 与指纹。

用法：
    python3 open_login_tabs.py                      # 打开豆包/千问/元宝三个标签页
    python3 open_login_tabs.py --profile ~/xxx      # 换 profile 目录
    然后在这个窗口里完成登录或验证码，关掉窗口即可。

之后跑采集时用同一个 --profile 启动，就能拿到已登录的会话。
"""
from __future__ import annotations

import argparse
from pathlib import Path

SITES = [
    ("豆包", "https://www.doubao.com/chat/"),
    ("千问", "https://www.qianwen.com/"),
    # DeepSeek 的登录态在 localStorage.userToken，不在 cookie 里——必须在这里真登一次
    ("DeepSeek", "https://chat.deepseek.com/"),
    # 元宝要微信扫码，暂不使用
    # ("元宝", "https://yuanbao.tencent.com/chat"),
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", default="~/.geo-probe/profile")
    ap.add_argument("--only", default="", help="只开某一个，如 deepseek / doubao / qianwen")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright  # 延迟导入：缺依赖时给出清晰报错

    sites = SITES
    if args.only:
        key = args.only.strip().lower()
        sites = [s for s in SITES if key in s[1] or key in s[0].lower()]
        if not sites:
            raise SystemExit(f"--only {args.only} 没匹配到任何站点")

    profile = Path(args.profile).expanduser()
    profile.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(profile),
            channel="chrome",  # 用真 Chrome：内置 Chromium 会被识别成自动化
            headless=False,
            locale="zh-CN",
            viewport={"width": 1440, "height": 920},
            args=["--disable-blink-features=AutomationControlled"],
        )
        first = ctx.pages[0] if ctx.pages else ctx.new_page()
        for i, (name, url) in enumerate(sites):
            page = first if i == 0 else ctx.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=45000)
            print(f"已打开 {name}：{url}")

        print(f"\nprofile: {profile}")
        print("请在这个窗口里完成登录 / 验证码。字符串多久都等（最长 10 分钟）。")
        print("完成后直接关闭窗口即可，登录态已写进 profile。")
        try:
            first.wait_for_timeout(600_000)
        except Exception:
            pass  # 用户提前关窗 / Ctrl-C 都算正常完成
        try:
            ctx.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
