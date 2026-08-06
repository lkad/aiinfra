# AGENTS.md — aiinfra

## What this repo is

Personal **study / interview-prep repo** for an AI Infrastructure Engineer role (GPU cluster focus, target: 39 AI). Not a runtime project — the artifacts are markdown documentation and diagrams.

- **Roadmap (master):** [`ai-infra-engineer-study-plan.md`](ai-infra-engineer-study-plan.md) — 6-month phased plan with interview-question banks at the end of each phase
- **Target JD:** [`jd.md`](jd.md) — what the role requires
- **Architecture reference:** [`inference-filesystem-architecture.md`](inference-filesystem-architecture.md) — design-level write-up
- **Knowledge base:** [`docs/README.md`](docs/README.md) — 24 deep-dive topic docs
- **Diagrams:** [`docs/diagrams/`](docs/diagrams/) — 67 Mermaid + 4 SVG + interactive HTML

## When the user asks something, read this first

1. `ai-infra-engineer-study-plan.md` — for "what should I study" / roadmap questions
2. `docs/README.md` — for "deep dive on topic X" → opens the right doc
3. `jd.md` — for "does this match the role"
4. `inference-filesystem-architecture.md` — for architecture / design questions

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

- **Not a git repo yet** (no `.git/` directory). Suggest `git init` if the user wants history.
- `docs/diagrams/node_modules/` exists — Mermaid tooling local install, ignore unless debugging the linter.
- `.vscode/settings.json` pins Live Preview to one specific interactive demo.
- All Chinese-language content. Keep new content in Chinese unless asked.

## What NOT to do

- Don't add code that "runs" — this is a docs-only repo
- Don't introduce a build system, package manager at root, or framework
- Don't translate existing content without asking
- Don't invent new doc sections — fit the 8-section template
- Don't add SVGs when Mermaid can express it