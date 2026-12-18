const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { pathToFileURL } = require("url");

function loadPlaywright() {
  try {
    return require("playwright");
  } catch (err) {
    const fallback = process.env.PLAYWRIGHT_MODULE;
    if (!fallback) {
      throw new Error("playwright not found. Run `npm install` in scripts/hook_ab, or set PLAYWRIGHT_MODULE=/path/to/playwright.");
    }
    return require(fallback);
  }
}

const { chromium } = loadPlaywright();
const FPS = 30;

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { config: path.join(__dirname, "config.example.json"), out: path.join(__dirname, "output") };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config") out.config = path.resolve(args[++i]);
    else if (args[i] === "--out") out.out = path.resolve(args[++i]);
    else if (args[i] === "--fps") out.fps = parseInt(args[++i], 10);
  }
  return out;
}

function run(cmd, argv) {
  execFileSync(cmd, argv, { stdio: "pipe" });
}

(async () => {
  const opts = parseArgs();
  const fps = opts.fps || FPS;
  const cfg = JSON.parse(fs.readFileSync(opts.config, "utf8"));
  const duration = Number(cfg.duration || 15);
  const bpm = Number(cfg.bpm || 96);
  const width = Number(cfg.width || 1920);
  const height = Number(cfg.height || 1080);
  const total = Math.round(duration * fps);
  fs.mkdirSync(opts.out, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const beatSec = 60 / bpm;
  const beatRows = [];
  const lineRows = [];

  for (const variant of cfg.variants) {
    const id = variant.id || "X";
    const dir = path.join(opts.out, id);
    const framesDir = path.join(dir, "frames");
    fs.rmSync(framesDir, { recursive: true, force: true });
    fs.mkdirSync(framesDir, { recursive: true });

    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1
    });
    await page.addInitScript(
      ({ cfg, variant }) => {
        window.HOOK_CONFIG = Object.assign({}, cfg, { variants: [variant] });
      },
      { cfg, variant }
    );
    await page.goto(pathToFileURL(path.join(__dirname, "index.html")).href, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);

    const started = Date.now();
    for (let i = 0; i < total; i++) {
      const t = i / fps;
      await page.evaluate((tt) => window.renderAt(tt), t);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({
        path: path.join(framesDir, `frame_${String(i).padStart(4, "0")}.jpg`),
        type: "jpeg",
        quality: 92
      });
      if (i % 60 === 0 || i === total - 1) {
        console.log(`${id} frame ${i + 1}/${total} t=${t.toFixed(2)} elapsed=${((Date.now() - started) / 1000).toFixed(1)}s`);
      }
    }
    await page.close();

    const click = path.join(dir, "click.wav");
    run(process.env.PYTHON || "python3", [
      path.join(__dirname, "..", "make_click.py"),
      "--bpm", String(bpm),
      "--duration", String(duration),
      "--out", click
    ]);

    const clickMp4 = path.join(dir, `${id}_click.mp4`);
    const silentMp4 = path.join(dir, `${id}_silent.mp4`);
    const common = ["-y", "-v", "error", "-framerate", String(fps), "-i", path.join(framesDir, "frame_%04d.jpg")];
    run("ffmpeg", [...common, "-i", click, "-c:v", "libx264", "-preset", "medium", "-crf", "18",
      "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart", clickMp4]);
    run("ffmpeg", [...common, "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", silentMp4]);

    // contact sheet: one frame every 2 seconds
    run("ffmpeg", ["-y", "-v", "error", "-i", clickMp4, "-vf",
      "fps=1/2,scale=320:-1,tile=5x2:padding=6:margin=6:color=white", "-frames:v", "1",
      path.join(dir, `${id}_contact.png`)]);

    // beat sheet
    const beats = Math.ceil(duration / beatSec);
    for (let i = 0; i < beats; i++) {
      beatRows.push({
        variant: id,
        bar: Math.floor(i / 4) + 1,
        beat: (i % 4) + 1,
        time: +(i * beatSec).toFixed(3)
      });
    }
    for (const line of variant.lines || []) {
      const beatIndex = Math.round(line.start / beatSec);
      lineRows.push({
        variant: id,
        start: line.start,
        end: line.end,
        bar: Math.floor(beatIndex / 4) + 1,
        beat: (beatIndex % 4) + 1,
        text: line.text
      });
    }
    console.log(`${id} -> ${clickMp4}`);
  }

  await browser.close();

  fs.writeFileSync(
    path.join(opts.out, "beat_sheet.csv"),
    "variant,bar,beat,time\n" +
      beatRows.map((r) => `${r.variant},${r.bar},${r.beat},${r.time}`).join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(opts.out, "subtitle_sheet.csv"),
    "variant,start,end,bar,beat,text\n" +
      lineRows.map((r) => `${r.variant},${r.start},${r.end},${r.bar},${r.beat},"${String(r.text).replace(/"/g, '""')}"`).join("\n") + "\n",
    "utf8"
  );

  const md = [
    "---",
    "tags:",
    "  - 工作",
    "  - 技能",
    "  - 钩子",
    "created: " + new Date().toISOString().slice(0, 10),
    "---",
    "",
    "# Hook A/B 输出",
    "",
    `- BPM: ${bpm}`,
    `- Duration: ${duration}s`,
    `- Resolution: ${width}x${height}`,
    `- Variants: ${cfg.variants.length}`,
    "",
    "| ID | Label | Click | Silent | Contact |",
    "|---|---|---|---|---|",
    ...cfg.variants.map((v) => `| ${v.id} | ${v.label} | ${v.id}/${v.id}_click.mp4 | ${v.id}/${v.id}_silent.mp4 | ${v.id}/${v.id}_contact.png |`),
    "",
    "先静音看 3 条，再开 click 轨看字幕是否落在拍上。",
    "选定一个再进完整片，不要把 3 条都往下做。"
  ].join("\n");
  fs.writeFileSync(path.join(opts.out, "README.md"), md, "utf8");
  console.log("done", opts.out);
})();
