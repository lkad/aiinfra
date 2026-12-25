# 一键生成章节视频样片
# 用法: bash build_chapter.sh <章号> [voice] [speed]
# 示例:
#   bash build_chapter.sh 01                    # 默认 zf_001 + 语速1.0
#   bash build_chapter.sh 02 zf_002 1.05        # 换音色+稍快
set -e
CH="${1:-01}"
VOICE="${2:-zf_001}"
SPEED="${3:-1.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== 1/3 生成配音（Kokoro ${VOICE} / ${SPEED}） =="
.venv/bin/python scripts/tts_gen.py "scripts/${CH}-script.md" "$VOICE" "audio/${CH}" "$SPEED"

echo "== 2/3 幻灯片导出 PNG =="
mkdir -p "build/${CH}"
npx --yes @marp-team/marp-cli "slides/${CH}-iron-law.md" --images png --output "build/${CH}" 2>&1 | tail -2

echo "== 3/3 合成视频 =="
bash scripts/compose_video.sh "audio/${CH}/segments.json" "build" "output/${CH}-iron-law.mp4"

echo "✅ 完成: output/${CH}-iron-law.mp4"