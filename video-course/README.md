# AI Infra 视频教程（免费方案）

把 `docs/ai-infra-course/` 教材做成通俗易懂的视频教程。**全部免费、零 GPU、零 Docker**。

## 工具链

| 环节 | 工具 | 说明 |
|---|---|---|
| 配音 | **Kokoro-82M（本地）** ⭐ | 82M 参数开源模型，CPU 秒级生成，Apache 2.0 免费商用；中文 100+ 音色、有情感起伏 |
| 配音 | edge-tts（兜底） | Kokoro 不可用时自动退回，无账号免费 |
| 幻灯片 | Marp CLI | Markdown → PPT/PNG，支持 KaTeX 公式 + Mermaid |
| 合成 | ffmpeg | 图 + 音频 → MP4 |

## 使用

```bash
# 一键生成第 1 章（Kokoro zf_001 音色）
bash scripts/build_chapter.sh 01

# 换音色 / 调语速
bash scripts/build_chapter.sh 01 zf_002 1.05

# 单独跑配音
.venv/bin/python scripts/tts_gen.py scripts/01-script.md zf_001 audio/01 1.0

# 课间转场（带感情：轻松/俏皮）
bash scripts/build_break.sh zf_001 1.1         # 生成 output/break.mp4（默认 zf_001）

# 章节视频 + 课间转场 合并
bash scripts/append_break.sh output/01-iron-law-kokoro.mp4 output/break.mp4 output/01-full.mp4
```

## 🎬 课间转场（break card）

每章讲完插入 18 秒课间休息卡（休息 → 回来），让长课程有喘息节奏：

- 幻灯片：`slides/99-break.md`（渐变背景 + 休息/回来两页）
- 口播稿：`scripts/99-break-script.md`（口语化带情绪："好啦！课间休息五分钟～"）
- 配音：Kokoro 语速 1.15 更活泼；试听 `/tmp/opencode/break_zf_*.wav` 挑音色
- 合并：`bash scripts/append_break.sh <章节> <课间> <输出>`

## 环境

```bash
# Python 3.10（Kokoro 要求 >=3.9；本机已通过 pyenv 装 3.10.14）
pip install kokoro misaki[zh] soundfile
# 模型自动从 HuggingFace 下载 hexgrad/Kokoro-82M-v1.1-zh（~400MB，首次）
```

## 中文音色（v1.1-zh 共 100+ 个）

| 音色 | 风格（试听后选择） | 备注 |
|---|---|---|
| zf_001 | 女声，平稳清晰 | 默认 |
| zf_002 | 女声，稍柔和 | 备选 |
| zf_008 | 女声，自然亲切 | 备选 |
| zf_018 / zf_036 | 男声（试听确认） | 课程男声 |

试听：`/tmp/opencode/voice_zf_XXX.wav`（测试句合成）

> 腾讯云 TTS 已弃用（免费资源包领取繁琐）；`tts_gen.py` 现为 Kokoro 首选 + edge-tts 兜底，`.env` 不再需要。