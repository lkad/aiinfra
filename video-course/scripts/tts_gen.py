#!/usr/bin/env python3
"""
AI Infra 视频教程 - 配音生成（Kokoro 本地首选，edge-tts 兜底）
引擎顺序: Kokoro-82M (本地CPU) → edge-tts (无账号兜底)
用法:
  python3 tts_gen.py scripts/01-script.md zf_001 audio/01
  python3 tts_gen.py scripts/01-script.md zf_018 audio/01 1.05   # 指定音色+语速
"""
import asyncio, json, pathlib, subprocess, sys
import numpy as np
import soundfile as sf

# ---- Kokoro 引擎（本地 CPU）----
_KOKORO = None  # (pipeline, 已加载)

def kokoro_load():
    global _KOKORO
    if _KOKORO is None:
        from kokoro import KPipeline
        pipeline = KPipeline(lang_code='z', repo_id='hexgrad/Kokoro-82M-v1.1-zh')
        _KOKORO = pipeline
    return _KOKORO


def kokoro_tts(text, voice="zf_001", speed=1.0, out_path=None):
    """Kokoro 合成中文，返回音频数组；支持自然分段"""
    pipeline = kokoro_load()
    # 收集所有段（Kokoro 自动按句切分）
    audios = []
    for gs, ps, audio in pipeline(text, voice=voice, speed=speed):
        audios.append(np.asarray(audio))
    if not audios:
        raise RuntimeError("Kokoro 生成失败（空输出）")
    full = np.concatenate(audios) if len(audios) > 1 else audios[0]
    if out_path:
        sf.write(out_path, full, 24000, format='WAV')
    return full


# ---- edge-tts 兜底（无 Kokoro 时）----
async def _edge_tts(text, voice, out_path):
    import edge_tts
    tts = edge_tts.Communicate(text, voice)
    await tts.save(str(out_path))


def parse_script(path: pathlib.Path):
    segs = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "|" in line:
            page, text = line.split("|", 1)
            segs.append({"page": int(page.strip()), "text": text.strip()})
    return segs


def get_duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    return round(float(r.stdout.strip()), 2)


def main():
    script = sys.argv[1] if len(sys.argv) > 1 else "scripts/01-script.md"
    voice = sys.argv[2] if len(sys.argv) > 2 else "zf_001"
    out_dir = sys.argv[3] if len(sys.argv) > 3 else "audio/01"
    speed = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0

    segs = parse_script(pathlib.Path(script))
    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    # 探测引擎
    try:
        kokoro_load()
        engine = "kokoro"
    except Exception as e:
        engine = "edge"
        print(f"[提示] Kokoro 不可用（{e}），退回 edge-tts", file=sys.stderr)

    result = {"provider": engine, "voice": voice, "speed": speed, "segments": []}

    for i, seg in enumerate(segs):
        outfile = out / f"seg{i+1:02d}_p{seg['page']:02d}.wav"
        text = seg["text"]
        if engine == "kokoro":
            kokoro_tts(text, voice=voice, speed=speed, out_path=outfile)
        else:
            e_voice = "zh-CN-XiaoxiaoNeural"
            asyncio.run(_edge_tts(text, e_voice, outfile))
        dur = get_duration(outfile)
        result["segments"].append({
            "index": i, "page": seg["page"], "file": str(outfile),
            "duration_s": dur, "text": seg["text"],
        })
        print(f"[{i+1}/{len(segs)}] 页{seg['page']}: {dur}s 完成 ({engine})", flush=True)

    meta = out / "segments.json"
    meta.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    total = sum(s["duration_s"] for s in result["segments"])
    print(f"完成！共 {len(segs)} 段，总时长 {total:.1f}s，引擎={engine}，音色={voice}")
    print(f"清单: {meta}")


if __name__ == "__main__":
    main()