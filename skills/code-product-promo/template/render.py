#!/usr/bin/env python3
"""把 index.html 逐帧渲染成 mp4（24fps 确定性时间轴）。

用法:
    python3 render.py --out out/agentbox_like
    python3 render.py --html index.html --fps 24 --width 1280 --height 720

依赖: playwright（python -m playwright install chromium）、ffmpeg。
"""
import argparse
import os
import subprocess
import sys
import time


def main() -> None:
    ap = argparse.ArgumentParser()
    here = os.path.dirname(os.path.abspath(__file__))
    ap.add_argument("--html", default=os.path.join(here, "index.html"))
    ap.add_argument("--out", default=os.path.join(here, "out"))
    ap.add_argument("--fps", type=int, default=24)
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--start", type=float, default=0.0, help="起始秒")
    ap.add_argument("--end", type=float, default=0.0, help="结束秒（0 = 全片）")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    frames_dir = os.path.join(args.out, "frames")
    os.makedirs(frames_dir, exist_ok=True)
    url = "file://" + os.path.abspath(args.html) + "?manual=1"

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=[
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl",
            "--ignore-gpu-blocklist",
        ])
        page = browser.new_page(viewport={"width": args.width, "height": args.height},
                                device_scale_factor=1)
        page.goto(url)
        page.wait_for_function("window.__ready === true", timeout=30000)
        duration = page.evaluate("window.__duration")
        end = args.end or duration
        first = int(round(args.start * args.fps))
        last = int(round(min(end, duration) * args.fps))
        total = last - first
        start = time.time()
        for i in range(total):
            t = (first + i) / args.fps
            page.evaluate("(t) => window.renderAt(t)", t)
            page.screenshot(path=os.path.join(frames_dir, "f_%05d.png" % (first + i)))
            if i % 48 == 0:
                print("frame %d/%d  %.1fs" % (i, total, time.time() - start), flush=True)
        browser.close()

    out_mp4 = os.path.join(args.out, "promo.mp4")
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-framerate", str(args.fps),
        "-start_number", str(first), "-i", os.path.join(frames_dir, "f_%05d.png"),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", out_mp4,
    ], check=True)
    print("done ->", out_mp4)


if __name__ == "__main__":
    main()
