# AGENTS.md — aiinfra

## What this repo is

Personal **study / interview-prep repo** for an AI Infrastructure Engineer role (GPU cluster focus, target: 39 AI). Not a runtime project — the artifacts are markdown documentation, diagrams, and a generated textbook.

- **Project overview:** [`PROJECT.md`](PROJECT.md) — source, process, and purpose of this project
- **Roadmap (master):** [`ai-infra-engineer-study-plan.md`](ai-infra-engineer-study-plan.md) — 6-month phased plan with interview-question banks at the end of each phase
- **Target JD:** [`jd.md`](jd.md) — what the role requires
- **Architecture reference:** [`inference-filesystem-architecture.md`](inference-filesystem-architecture.md) — design-level write-up
- **Knowledge base:** [`docs/README.md`](docs/README.md) — 24 deep-dive topic docs
- **Textbook:** [`AI-Infra-教材/`](AI-Infra-教材/) — 13-chapter system textbook (Markdown + PDF) generated via the textbook-writer pipeline
- **Course tutorial:** [`docs/ai-infra-course/`](docs/ai-infra-course/) — 13-week AI Infra System course modeled on NUS CS6216; technical details sourced from mlsysbook.ai (official course textbook, CC-BY-NC-SA 4.0)
- **Ops knowledge base:** [`ops-knowledge-base/`](ops-knowledge-base/) — 58-part "运维工程师→AI 平台运维" training curriculum (10 modules + GPU network deep-dive; Markdown + 323-page PDF); includes computer-architecture foundations, K8s, SRE, AI platform ops
- **Video course pipeline:** [`video-course/`](video-course/) — Markdown textbook → narrated video (Kokoro TTS + Marp + ffmpeg); chapter-01 sample + break cards built
- **Diagrams:** [`docs/diagrams/`](docs/diagrams/) — 14 Mermaid sources + 17 SVG + 4 interactive HTML

## When the user asks something, read this first

1. `ai-infra-engineer-study-plan.md` — for "what should I study" / roadmap questions
2. `docs/README.md` — for "deep dive on topic X" → opens the right doc
3. `AI-Infra-教材/00-前言.md` — for "read it like a book" / systematic learning
4. `jd.md` — for "does this match the role"
5. `inference-filesystem-architecture.md` — for architecture / design questions
6. `PROJECT.md` — for "what is this project / how did it come about"

## Documentation conventions

Every deep-dive doc in `docs/` follows a fixed 8-section structure (see `docs/README.md:118`):

```
1. 这个东西是什么
2. 为什么 AI Infra 关心它
3. 核心原理（必须有图）
4. 实战命令 / 配置文件
5. 常见坑 / 性能调优
6. 调试 / 排障流程
7. 面试题型库
8. 进一步阅读
```

**Style:** 100% practical. Commands, configs, and concrete numbers over theory. 图 always in section 3.

## Diagrams

- **Default format:** Mermaid (renders natively on GitHub, VSCode with Mermaid plugin, Obsidian)
- **Escape hatch:** ASCII art when Mermaid can't express it
- **SVGs** (`docs/diagrams/*.svg`): only 4 hand-drawn or generated — 12, 22, 23, 24. Don't add new SVGs unless Mermaid really can't do it.
- **MMD sources** (`*.mmd`): the source-of-truth. SVG renders are derived.
- **Rendering guide:** [`docs/diagrams/RENDER.md`](docs/diagrams/RENDER.md)
- **Interactive demos** (`*.html`): self-contained, serve via `python3 -m http.server` in `docs/diagrams/`

## Commands

```bash
# Lint Mermaid sources (CI runs this via .github/workflows/mermaid-lint.yml)
cd docs/scripts && npm ci && node lint-mermaid.mjs

# Serve interactive diagram demos locally
cd docs/diagrams && python3 -m http.server 8765
# → http://localhost:8765/interactive-crush-vs-hash.html

# VSCode tasks (.vscode/tasks.json) for serving/previewing diagrams
```

## Repo state quirks

- **Git repo exists** (`.git/` present, initialized 2026-08-06). Suggest committing new work if user wants history.
- `docs/diagrams/node_modules/` exists — Mermaid tooling local install, ignore unless debugging the linter.
- `.vscode/settings.json` pins Live Preview to one specific interactive demo.
- All Chinese-language content. Keep new content in Chinese unless asked.

## What NOT to do

- Don't add code that "runs" — this is a docs-only repo
- Don't introduce a build system, package manager at root, or framework
- Don't translate existing content without asking
- Don't invent new doc sections — fit the 8-section template
- Don't add SVGs when Mermaid can express it