# ffmpeg / ffprobe / PIL 拆解命令

本文件里的命令在本机（macOS，ffmpeg 8.1.2，Pillow 12.2.0）实际跑过。
标「未验证」的是没在当前环境跑通的写法，用之前先小样本试。

**本机 ffmpeg 没有 `drawtext`（没编 libfreetype）**，所以联系表里烧不了时间码。
时间靠「起始秒 + 帧序号 ÷ fps」反推，或用 PIL 后期加字（第 8 节）。

## 目录

1. [环境与变量](#1-环境与变量)
2. [元信息](#2-元信息)
3. [四档抽帧](#3-四档抽帧)
4. [快速 seek vs 精确 seek](#4-快速-seek-vs-精确-seek)
5. [全分辨率单帧](#5-全分辨率单帧)
6. [场景切换 / 黑场 / 冻结](#6-场景切换--黑场--冻结)
7. [音频：音量、BPM、drop](#7-音频音量bpmdrop)
8. [PIL 测量](#8-pil-测量)
9. [无 drawtext 的替代](#9-无-drawtext-的替代)
10. [验证状态](#10-验证状态)

---

## 1. 环境与变量

```bash
ffmpeg -version | head -1
ffmpeg -hide_banner -filters | grep -E "drawtext|tile|scdet|blackdetect|freezedetect|palettegen"
python3 -c "import PIL; print(PIL.__version__)"
```

先设变量，后面的命令直接复制：

```bash
SRC="/absolute/path/to/源视频.mp4"
OUT="./teardown"
mkdir -p "$OUT/sheets" "$OUT/frames" "$OUT/audio"
```

路径含空格或中文时始终加引号。

---

## 2. 元信息

```bash
ffprobe -v error -select_streams v:0 \
  -show_entries stream=width,height,r_frame_rate,avg_frame_rate,nb_frames \
  -show_entries format=duration,size,bit_rate \
  -of default=noprint_wrappers=1 "$SRC"
```

查有没有音轨（**必查**，mp4 经常没有；没有时 `volumedetect` 返回空，不是命令错）：

```bash
ffprobe -v error \
  -show_entries stream=index,codec_type,codec_name,channels,sample_rate \
  -of compact "$SRC"
```

本次样本输出：只有 `codec_type=video`，音频在单独的 `音频.m4a`。

---

## 3. 四档抽帧

四档的意义：4 秒一帧会漏掉 0.3 s 的甩镜和 0.5 s 的冲击。

| 档 | fps | 每张覆盖 | tile | 单张帧数 | scale | 用途 |
|---|---:|---:|---|---:|---|---|
| 巡览 | 1 | 20 s | 5×4 | 20 | 300 | 全局结构 |
| 定点 | 4 | 5 s | 5×4 | 20 | 300 | 事件进出、读数跳变 |
| 转场 | 8 | 2.5 s | 5×4 | 20 | 270 | 推近/硬切/叠化 |
| 逐帧 | 30 | 0.8 s | 4×6 | 24 | 200 | 甩镜、冲击、单帧闪白 |

### 3.1 1 fps 巡览（每段 24 s）

```bash
for st in 0 36 76 112 144 184; do
  ffmpeg -y -v error -ss "$st" -t 24 -i "$SRC" \
    -vf "fps=1,scale=300:-1,tile=5x4" -frames:v 1 \
    "$OUT/sheets/sheet_${st}.jpg"
done
```

### 3.2 4 fps 定点（每张 5 s）

```bash
for st in 5 24 43 52 88 118 156 200; do
  ffmpeg -y -v error -ss "$st" -t 5 -i "$SRC" \
    -vf "fps=4,scale=300:-1,tile=5x4" -frames:v 1 \
    "$OUT/sheets/fast_${st}.jpg"
done
```

### 3.3 8 fps 转场（每张 2.5 s）

```bash
ffmpeg -y -v error -ss 86.8 -t 2.5 -i "$SRC" \
  -vf "fps=8,scale=270:-1,tile=5x4" -frames:v 1 \
  "$OUT/sheets/z_86.8.jpg"
```

### 3.4 30 fps 逐帧（0.8 s = 24 帧）

```bash
ffmpeg -y -v error -ss 86.6 -t 0.8 -i "$SRC" \
  -vf "fps=30,scale=200:-1,tile=4x6" -frames:v 1 \
  "$OUT/sheets/u_86.6.jpg"
```

### 3.5 时间码反推

tile 按行优先排列，帧序号从 1 开始：

```
第 k 帧的时刻 = 起始秒 + (k - 1) / fps
```

例：`-ss 40 -t 5`、`fps=4`、`tile 5x4`，第 7 帧 = 40 + 6/4 = 41.5 s。

联系表没有时间码，建议文件名带起始秒和档位（`fast_040_4fps.jpg`），并在报告里写清。

---

## 4. 快速 seek vs 精确 seek

```bash
# 快速：-ss 在 -i 前，对齐关键帧，可能偏最多一个 GOP
ffmpeg -y -v error -ss 44.5 -i "$SRC" -frames:v 1 "$OUT/frames/fast_44.5.png"

# 精确：-ss 在 -i 后，逐帧解码，慢但时间准
ffmpeg -y -v error -i "$SRC" -ss 44.5 -frames:v 1 "$OUT/frames/precise_44.5.png"
```

**纪律：**

- 中段 2 秒网格只用快速 seek，秒数只用于排序。
- 写进结论的关键秒（开头 10 秒、结尾 20 秒、每个事件点）用精确 seek。
- 长片分段抽帧时，每段各自 seek 的误差是有界的；把联系表帧序号直接换算成全局秒数会累积漂移。
  这就是「中段 2 秒网格漂移 3–8 秒」的来源。

校准开头 + 结尾的批量写法：

```bash
# 开头 0–10 s 逐秒
for t in 0 1 2 3 4 5 6 7 8 9 10; do
  ffmpeg -y -v error -i "$SRC" -ss "$t" -frames:v 1 "$OUT/frames/head_${t}.png"
done

# 结尾 20 s 逐秒（时长换成实际值）
DUR=232
for t in $(seq $((DUR-20)) 1 "$DUR"); do
  ffmpeg -y -v error -i "$SRC" -ss "$t" -frames:v 1 "$OUT/frames/tail_${t}.png"
done
```

精确 seek 每次都从片头解码，长片会很慢；只对关键段用。

---

## 5. 全分辨率单帧

颜色、字号、伪影判定一律用 PNG 原尺寸：

```bash
ffmpeg -y -v error -i "$SRC" -ss 204.0 -frames:v 1 "$OUT/frames/full_204.0.png"
```

不要用 JPEG 量颜色：4:2:0 会把饱和边缘拉向橙/粉，实测均值偏亮 5–8%。

---

## 6. 场景切换 / 黑场 / 冻结

### 6.1 场景切换

```bash
ffmpeg -hide_banner -nostats -i "$SRC" -vf "scdet=threshold=8" -an -f null - 2>&1 \
  | grep "lavfi.scd"
```

输出形如：

```
lavfi.scd.score: 8.594, lavfi.scd.time: 6.666667
```

`score` 越大变化越猛；`time` 是切点。threshold 按片调：动效多的片子调高到 10–15，静帧多的调到 4–6。

### 6.2 黑场

```bash
ffmpeg -hide_banner -nostats -i "$SRC" \
  -vf "blackdetect=d=0.2:pix_th=0.05" -an -f null - 2>&1 \
  | grep blackdetect
```

`d=0.2` 是最短黑场时长；`pix_th=0.05` 是亮度阈值。命令可运行；本次样本 0–8 s 无命中。

### 6.3 冻结

```bash
ffmpeg -hide_banner -nostats -i "$SRC" \
  -vf "freezedetect=n=0.001:d=0.5" -an -f null - 2>&1 \
  | grep -i freeze
```

用来找「数字停住/画面卡住」的段落。本次样本 0–8 s 无命中。

---

## 7. 音频：音量、BPM、drop

### 7.1 先确认有没有音轨

```bash
ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$SRC"
```

没有 `audio` 就单独抽（本次样本就是）：

```bash
ffmpeg -y -v error -i "$SRC" -vn -ac 2 -ar 44100 "$OUT/audio/audio.m4a"
```

如果源已经有单独音频文件（如 `音频.m4a`），直接用它。

### 7.2 整体音量

```bash
AUDIO="$OUT/audio/audio.m4a"
ffmpeg -hide_banner -nostats -i "$AUDIO" -af volumedetect -f null - 2>&1 \
  | grep -E "mean_volume|max_volume"
```

本次样本：`mean_volume: -14.4 dB`、`max_volume: -0.0 dB`。

### 7.3 BPM 与电平骤降（drop）

纯 numpy，不需要 librosa/aubio。已验证能跑：

```bash
python3 -I - "$AUDIO" <<'PY'
import sys, subprocess, numpy as np

SR, HOP = 22050, 0.02
raw = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", sys.argv[1],
     "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
    capture_output=True, check=True).stdout
x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768

n = int(SR * HOP)
env = np.sqrt(np.mean(x[:len(x)//n*n].reshape(-1, n) ** 2, axis=1))
t = np.arange(len(env)) * HOP

# --- BPM：onset 自相关，60–180 BPM ---
on = np.maximum(0, np.diff(env, prepend=env[0]))
on -= on.mean()
ac = np.correlate(on, on, "full")[len(on)-1:]
lags = np.arange(len(ac)) * HOP
cand = (lags > 60/180) & (lags < 60/60)
lag = lags[cand][np.argmax(ac[cand])]
print("BPM approx %.1f (lag %.3fs)" % (60/lag, lag))

# --- drop：0.5 s 平滑电平的最大下降点 ---
w = int(0.5 / HOP)
s = np.convolve(env, np.ones(w)/w, "same")
d = np.diff(s)
idx = np.argsort(d)[:5]
print("biggest level drops (s):",
      sorted(round(float(t[i]), 1) for i in idx if i > w*2))
PY
```

本次样本：BPM ≈ 130.4；电平骤降点 2.4 / 13.9 / 87.3 / 197.2 / 208.3 s。

注意：

- BPM 是近似值（±1），有半拍/倍拍歧义；用脚打拍子核对。
- 「drop」这里指**持续电平的骤降**，不等于音乐上的 drop。要确认是编曲 drop 还是单纯的抽空，得结合画面和耳朵。
- 想对齐剪辑点，把 `env` 按 0.1 s 打成 CSV，找局部峰值：

```bash
python3 -I - "$AUDIO" <<'PY'
import sys, subprocess, numpy as np
SR, HOP = 22050, 0.02
raw = subprocess.run(["ffmpeg","-v","error","-i",sys.argv[1],
    "-ac","1","-ar",str(SR),"-f","s16le","-"], capture_output=True, check=True).stdout
x = np.frombuffer(raw, dtype=np.int16).astype(np.float32)/32768
n = int(SR*HOP)
env = np.sqrt(np.mean(x[:len(x)//n*n].reshape(-1,n)**2, axis=1))
for i in range(0, len(env), 5):          # 每 0.1 s 一行
    print("%.2f,%.4f" % (i*HOP, env[i]))
PY
```

---

## 8. PIL 测量

所有脚本用 `python3 -I -` 从 stdin 读，不依赖当前目录，避免被同目录脚本劫持。

### 8.1 区域取色（中位/均值）

```bash
python3 -I - "$OUT/frames/full_204.0.png" <<'PY'
import sys
from PIL import Image
import numpy as np

a = np.asarray(Image.open(sys.argv[1]).convert("RGB"))

def region(x0, y0, x1, y1):
    r = a[y0:y1, x0:x1].reshape(-1, 3)
    med = tuple(int(v) for v in np.median(r, axis=0))
    mean = tuple(int(v) for v in np.mean(r, axis=0))
    print("median #%02X%02X%02X  mean #%02X%02X%02X" % (*med, *mean))

region(20, 20, 120, 120)        # 背景
region(100, 320, 1020, 500)     # 大数字区域
PY
```

### 8.2 主色与占比（量化调色板）

```bash
python3 -I - "$OUT/frames/full_204.0.png" <<'PY'
import sys
from PIL import Image

im = Image.open(sys.argv[1]).convert("RGB")
q = im.quantize(colors=8, method=Image.Quantize.MEDIANCUT)
pal = q.getpalette()
total = im.width * im.height
rows = []
for cnt, idx in q.getcolors():
    r, g, b = pal[idx*3:idx*3+3]
    rows.append((cnt, "#%02X%02X%02X" % (r, g, b)))
for cnt, hx in sorted(rows, reverse=True):
    print("%8d  %s  %5.1f%%" % (cnt, hx, cnt/total*100))
PY
```

本次样本 44.5 s 帧：`#000000` 22.2%、`#13090B` 15.3%、`#220A0C` 14.7%……
注意：这是量化后的色块，不是「标称色」；取角色色仍用 8.1 的区域中位。

### 8.3 亮部 bbox（量文字/主体位置与尺寸）

```bash
python3 -I - "$OUT/frames/full_204.0.png" <<'PY'
import sys
from PIL import Image
import numpy as np

a = np.asarray(Image.open(sys.argv[1]).convert("RGB"))
lum = a.max(axis=2)
mask = lum > 200
ys, xs = np.where(mask)
print("bbox x %d–%d  y %d–%d  count %d" %
      (xs.min(), xs.max(), ys.min(), ys.max(), len(xs)))
print("cap height %d px  -> font ≈ %d px (÷0.73, 估读)"
      % (ys.max()-ys.min()+1, round((ys.max()-ys.min()+1)/0.73)))
PY
```

把 `y` 范围先裁到文字区域再跑，不然会把图表亮部一起框进去：

```python
sub = a[320:500, 100:1020]
```

字号换算：

- 拉丁大写字母 cap height ≈ 字号 × 0.70–0.73。
- 汉字 bbox 高度 ≈ 字号 × 0.85–0.95。
- 都标「估读」；不同字体会差 10%。

### 8.4 柱宽 / 间距（run-length）

在图表区取一条横线，阈值后找连续亮段：

```bash
python3 -I - "$OUT/frames/full_44.5.png" <<'PY'
import sys
from PIL import Image
import numpy as np

a = np.asarray(Image.open(sys.argv[1]).convert("RGB"))

def runs_at(y, thr=90):
    on = a[y].max(axis=1) > thr
    out, i, n = [], 0, len(on)
    while i < n:
        if on[i]:
            j = i
            while j < n and on[j]:
                j += 1
            out.append((i, j-i))
            i = j
        else:
            i += 1
    return out

for y in (1200, 1400, 1600):
    r = [(x, w) for x, w in runs_at(y) if 2 <= w <= 60]
    if not r:
        continue
    widths = [w for _, w in r]
    starts = [x for x, _ in r]
    gaps = [b-a for a, b in zip(starts, starts[1:])]
    print("y=%d  n=%d  width median=%d  pitch median=%d"
          % (y, len(r), int(np.median(widths)), int(np.median(gaps))))
PY
```

本次样本 44.5 s：y=1200 宽中位 4 px、y=1400 宽中位 9 px（不同景别不同）。
阈值 90 和宽度范围 2–60 都要按片调；先抽一帧看结果合不合理，再信数字。

### 8.5 行/列亮度剖面（找排版节奏）

```bash
python3 -I - "$OUT/frames/full_44.5.png" <<'PY'
import sys
from PIL import Image
import numpy as np
a = np.asarray(Image.open(sys.argv[1]).convert("L")).astype(np.float32)
prof = a[900:1850, :].mean(axis=0)
prof -= prof.mean()
ac = np.correlate(prof, prof, "full")[len(prof)-1:]
ac[:3] = 0
print("column period guess:", int(np.argmax(ac[3:120]) + 3), "px")
PY
```

**未验证/不可靠**：自相关很容易被纹理和噪声带到 3–5 px 的假周期。
优先用 8.4 的 run-length；剖面只用来找「大段留白/密集区」的边界，不用来报精确间距。

### 8.6 粒子数（估读）

没有 scipy 时，用亮度阈值 + 平均粒子面积反推：

```bash
python3 -I - "$OUT/frames/full_45.0.png" <<'PY'
import sys
from PIL import Image
import numpy as np
a = np.asarray(Image.open(sys.argv[1]).convert("RGB"))
roi = a[600:1000, 500:1000]          # 喷泉区域，按片调
mask = roi.max(axis=2) > 180
px = int(mask.sum())
print("bright px", px, "estimated particles (÷6–12 px each):",
      round(px/12), "–", round(px/6))
PY
```

只能给区间，不能给准确数。报告里写「约 150–300，估读」。

### 8.7 给帧加时间码（PIL，替代 drawtext）

```bash
python3 -I - "$OUT/frames/full_44.5.png" "$OUT/frames/labeled_44.5.png" <<'PY'
import sys
from PIL import Image, ImageDraw, ImageFont
im = Image.open(sys.argv[1]).convert("RGB")
d = ImageDraw.Draw(im)
try:
    f = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 40)
except Exception:
    f = ImageFont.load_default()
d.text((20, 20), "t=44.5s  f=1/30", font=f, fill=(255, 255, 0))
im.save(sys.argv[2])
PY
```

批量时把时刻作为参数传进去。

---

## 9. 无 drawtext 的替代

本机 `ffmpeg -filters | grep drawtext` 为空，联系表不能烧字。三个替代：

1. **文件名带时间**：`sheet_040_4fps.jpg`，报告里写「起始 40 s，每帧 0.25 s」。
2. **帧序号反推**：`t = 起始秒 + (k-1)/fps`，第 3.5 节。
3. **PIL 后期加字**：第 8.7 节。适合只给关键帧加标签，不适合给 20 帧联系表逐格加（要自己算每格坐标）。

如果哪天换了带 freetype 的 ffmpeg，可以这样烧时间码（**未验证**）：

```bash
ffmpeg -y -v error -ss 40 -t 5 -i "$SRC" \
  -vf "fps=4,scale=300:-1,drawtext=text='%{pts\\:hms}':x=6:y=6:fontsize=18:fontcolor=yellow,tile=5x4" \
  -frames:v 1 "$OUT/sheets/labeled.jpg"
```

---

## 10. 验证状态

| 命令 | 状态 | 备注 |
|---|---|---|
| ffprobe 元信息 / stream 列表 | 已验证 | 样本 1080×1920 / 30fps / 232.23 s，无音轨 |
| 1 fps tile 5×4 | 已验证 | 输出 197 KB JPEG |
| 4 fps tile 5×4 | 已验证 | 264 KB |
| 8 fps tile 5×4 | 已验证 | 181 KB |
| 30 fps tile 4×6 | 已验证 | 129 KB |
| 快速 / 精确 seek 单帧 | 已验证 | 精确帧 1.3 MB PNG |
| scdet | 已验证 | 6.67 s score 8.594；8.97 s score 14.327 |
| blackdetect / freezedetect | 命令可运行 | 样本 0–8 s 无命中，阈值按片调 |
| volumedetect（m4a） | 已验证 | mean −14.4 dB / max −0.0 dB |
| 无音轨 mp4 直接 volumedetect | 已验证会静默 | 必须先 ffprobe |
| BPM / drop（numpy） | 已验证 | 130.4 BPM；drop 列表见 7.3 |
| PIL 区域取色 / 量化调色板 | 已验证 | Pillow 12.2.0 |
| PIL 亮部 bbox / 字号换算 | 已验证 bbox；字号为估读 | 比值 0.73 是经验值 |
| PIL run-length 柱宽 | 已验证 | 阈值需按片调 |
| PIL 自相关测间距 | 未验证/不可靠 | 易被纹理干扰，优先 run-length |
| PIL 粒子计数 | 估读 | 无 scipy，按面积反推 |
| PIL 帧上加字 | 已验证 | Arial.ttf + 默认字体兜底 |
| palettegen | 已验证可运行 | 读色仍建议用 PIL quantize |
| drawtext | 不可用 | 本机 ffmpeg 无 freetype |
