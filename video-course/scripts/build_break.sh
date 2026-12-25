#!/bin/bash
# 生成"课间转场"视频片段（带感情配音 + 休息卡片）
# 用法: bash build_break.sh [voice] [speed] [out.mp4]
# 示例:
#   bash build_break.sh zf_021 1.1 output/break.mp4
set -e
VOICE="${1:-zf_001}"
SPEED="${2:-1.1}"
OUT="${3:-output/break.mp4}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== 1/3 生成课间配音（${VOICE} / speed=${SPEED}） =="
.venv/bin/python scripts/tts_gen.py "scripts/99-break-script.md" "$VOICE" "audio/break" "$SPEED"

echo "== 2/3 幻灯片导出 =="
mkdir -p build/break
npx --yes @marp-team/marp-cli slides/99-break.md --images png --output build/break 2>&1 | tail -1

echo "== 3/3 合成 =="
bash scripts/compose_video.sh "audio/break/segments.json" "build" "$OUT"

echo "✅ 完成: $OUT（插入章节之间即可）"