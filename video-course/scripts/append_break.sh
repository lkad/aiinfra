#!/bin/bash
# 章节视频 + 课间转场 合并（chapter.mp4 → 章节主体 + break.mp4）
# 用法: bash append_break.sh <chapter.mp4> <break.mp4> <out.mp4>
set -e
CH="${1:-output/01-iron-law-kokoro.mp4}"
BRK="${2:-output/break.mp4}"
OUT="${3:-output/01-with-break.mp4}"

ffmpeg -y \
  -i "$CH" -i "$BRK" \
  -filter_complex "[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[outv][outa]" \
  -map "[outv]" -map "[outa]" \
  -c:v libx264 -preset medium -crf 20 \
  -c:a aac -b:a 192k \
  "$OUT" 2>&1 | tail -2

echo "✅ 合并完成: $OUT"
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$OUT")
echo "总时长: ${DUR}s"