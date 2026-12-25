#!/bin/bash
# 幻灯片 → PNG（Marp 逐页导出）
# 用法: bash slides_to_png.sh <slides.md> <out_dir>
set -e
SLIDES="${1:-slides/01-iron-law.md}"
OUT="${2:-build/01}"
npx --yes @marp-team/marp-cli "$SLIDES" -o "$OUT" --image png --pptx false --pdf false
echo "PNG 已导出到 $OUT"
ls "$OUT"