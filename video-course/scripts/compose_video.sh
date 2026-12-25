#!/bin/bash
# ffmpeg 合成：幻灯片 PNG（按配音时长停留）+ 配音 mp3 → 章节 MP4
# 用法: bash compose_video.sh <segments.json> <png_dir> <out.mp4>
set -e
JSON="${1:-audio/01/segments.json}"
PNGDIR="${2:-build}"
OUT="${3:-output/01-iron-law.mp4}"
FRAME_RATE=30
W=1920
H=1080

mkdir -p "$(dirname "$OUT")" build/frames

python3 - "$JSON" "$PNGDIR" <<'PYEOF'
import json, pathlib, sys
j = json.load(open(sys.argv[1], encoding="utf-8"))
pngdir = pathlib.Path(sys.argv[2])
segs = j["segments"]
# 页的时长 = 该页所有配音段时长之和 + 页间过渡 0.8s
page_dur = {}
for s in segs:
    page_dur[s["page"]] = page_dur.get(s["page"], 0) + s["duration_s"] + 0.8

# 收集所有 PNG（命名如 01.001、01.002 ... 或 01-1.png）
all_pngs = sorted(pngdir.glob("*.png"))
all_pngs += sorted(pngdir.glob("*.[0-9][0-9][0-9]"))

def find_png(page):
    for c in all_pngs:
        num = c.name.rsplit(".", 1)[-1]
        if num.isdigit() and int(num) == page:
            return c
    # 回退：按顺序取第 page 个
    ordered = sorted(all_pngs, key=lambda p: p.name)
    if page <= len(ordered):
        return ordered[page - 1]
    return None

lines = []
for page in sorted(page_dur):
    dur = round(page_dur[page], 2)
    png = find_png(page)
    if png is None:
        print(f"警告: 找不到第 {page} 页 PNG，跳过", file=sys.stderr)
        continue
    lines.append(f"file '{png.resolve()}'")
    lines.append(f"duration {dur}")
if lines:
    lines.append(lines[-2])
pathlib.Path("build/frames/concat.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
print(f"生成 concat.txt: {len(page_dur)} 页, 总时长 {sum(page_dur.values()):.1f}s")
PYEOF

# 合并音频（各段按顺序拼接，段间 0.3s 静音）
python3 - "$JSON" <<'PYEOF'
import json, subprocess, sys
j = json.load(open(sys.argv[1], encoding="utf-8"))
segs = j["segments"]
cmd = ["ffmpeg", "-y"]
for s in segs:
    cmd += ["-i", s["file"]]
filter_complex = []
for i in range(len(segs)):
    filter_complex.append(f"[{i}:a]aresample=44100,apad=pad_dur=0.3[a{i}]")
filter_complex.append("".join(f"[a{i}]" for i in range(len(segs))) + f"concat=n={len(segs)}:v=0:a=1[outa]")
cmd += ["-filter_complex", ";".join(filter_complex), "-map", "[outa]",
        "-c:a", "aac", "-b:a", "192k", "build/frames/audio_full.m4a"]
subprocess.run(cmd, check=True, capture_output=True)
print("音频合并完成")
PYEOF

# 合成视频
ffmpeg -y \
  -f concat -safe 0 -i build/frames/concat.txt \
  -i build/frames/audio_full.m4a \
  -vf "fps=$FRAME_RATE,scale=$W:$H:force_original_aspect_ratio=decrease,pad=$W:$H:(ow-iw)/2:(oh-ih)/2" \
  -c:v libx264 -preset medium -crf 20 \
  -c:a aac -b:a 192k \
  -shortest \
  "$OUT" 2>&1 | tail -3

echo "完成: $OUT"
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$OUT")
echo "视频时长: ${DUR}s"