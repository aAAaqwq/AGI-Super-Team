#!/usr/bin/env bash
set -euo pipefail

ROOT="${1:-/path/to/配音工作包}"
WORK="$ROOT/调优/_work"
IN="$ROOT/爆款风格/indextts2_猫开场.flac"
OUT="$ROOT/调优/before_after_人味.mp3"
mkdir -p "$WORK"

# 1) 原声：只重采样 + 截 5.5s，作为 A 段
ffmpeg -y -v error -i "$IN" -af "aresample=48000" -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/demo_before_full.wav"
ffmpeg -y -v error -i "$WORK/demo_before_full.wav" -t 5.50 \
  -af "afade=t=in:st=0:d=0.02,afade=t=out:st=5.46:d=0.04" \
  -c:a pcm_s16le "$WORK/demo_before_5s.wav"

# 2) EQ + 压缩
ffmpeg -y -v error -i "$IN" -af "aresample=48000,volume=-6dB,highpass=f=75:p=2,bass=g=1.0:f=300:width_type=q:width=0.8,equalizer=f=2800:width_type=q:width=1.1:g=-1.5,treble=g=-6.0:f=5000:width_type=q:width=0.6,equalizer=f=6500:width_type=q:width=1.0:g=-1.0,acompressor=threshold=-18dB:ratio=2:attack=8:release=120:makeup=1.2:knee=5:detection=rms" \
  -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/demo_eq.wav"

# 3) 合成气口：粉噪空气声 + 棕噪鼻腔声
ffmpeg -y -v error \
  -f lavfi -i "anoisesrc=color=pink:amplitude=0.6:duration=0.34:sample_rate=48000" \
  -f lavfi -i "anoisesrc=color=brown:amplitude=0.5:duration=0.34:sample_rate=48000" \
  -filter_complex "[0:a]highpass=f=500,lowpass=f=4500,equalizer=f=1600:width_type=q:width=1.0:g=2,afade=t=in:st=0:d=0.07,afade=t=out:st=0.10:d=0.24,volume=-21dB[a];[1:a]highpass=f=120,lowpass=f=900,afade=t=in:st=0:d=0.07,afade=t=out:st=0.10:d=0.24,volume=-25dB[b];[a][b]amix=inputs=2:normalize=0[out]" \
  -map "[out]" -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/breath.wav"

# 4) 气口入位 + 短反射 + 房间底噪
#    气口：0.03s（开口前）、3.10s（两句之间）
ffmpeg -y -v error -i "$WORK/demo_eq.wav" -i "$WORK/breath.wav" \
  -f lavfi -i "anoisesrc=color=pink:amplitude=0.5:duration=5.6:sample_rate=48000" \
  -filter_complex "[1:a]asplit=2[b0][b1];[b0]adelay=30|30[b0d];[b1]adelay=3100|3100[b1d];[0:a][b0d][b1d]amix=inputs=3:normalize=0:duration=first[mix];[mix]aecho=0.9:0.9:7|13|19|29|43|67|97|139|193|251:0.30|0.26|0.22|0.18|0.14|0.11|0.08|0.06|0.04|0.03[wet];[2:a]lowpass=f=3000,volume=-56dB[room];[wet][room]amix=inputs=2:normalize=0:duration=first[out]" \
  -map "[out]" -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/demo_after_full.wav"
ffmpeg -y -v error -i "$WORK/demo_after_full.wav" -t 5.50 \
  -af "afade=t=in:st=0:d=0.02,afade=t=out:st=5.46:d=0.04" \
  -c:a pcm_s16le "$WORK/demo_after_5s.wav"

# 5) 两段各自拉到 -17 LUFS；固定增益来自本素材实测，其他素材请先测
ffmpeg -y -v error -i "$WORK/demo_before_5s.wav" \
  -af "volume=-2.02dB,alimiter=limit=0.794:level=false:latency=true" \
  -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/demo_before_norm.wav"
ffmpeg -y -v error -i "$WORK/demo_after_5s.wav" \
  -af "volume=5.51dB,alimiter=limit=0.794:level=false:latency=true" \
  -ar 48000 -ac 1 -c:a pcm_s16le "$WORK/demo_after_norm.wav"

# 6) A + 0.5s 静音 + B，输出 11.5s 试听
ffmpeg -y -v error -i "$WORK/demo_before_norm.wav" -i "$WORK/demo_after_norm.wav" \
  -f lavfi -t 0.5 -i "anullsrc=r=48000:cl=mono" \
  -filter_complex "[0:a][2:a][1:a]concat=n=3:v=0:a=1[out]" \
  -map "[out]" -ar 48000 -ac 2 -c:a libmp3lame -b:a 192k "$OUT"

echo "OK -> $OUT"
