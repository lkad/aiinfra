# Mermaid Lint 脚本（CI 校验）

> 在文档库变大、mermaid 图变多时，确保**每次 push 都自动验证所有 mermaid 块能正确解析**，避免把 broken mermaid 推到 main branch。

## 🚀 快速开始

```bash
# 进入此目录
cd docs/scripts/

# 安装依赖（一次）
npm install

# 跑校验
npm run lint                 # 校验所有 .md
node lint-mermaid.mjs file.md
node lint-mermaid.mjs path/to/docs/

# 输出 JSON（CI 用）
npm run lint:json > result.json

# 修复帮助
npm run lint:help
```

## 📋 命令参考

```
node lint-mermaid.mjs [options] [paths...]

Options:
  --json       输出 JSON 格式（CI 用）
  --strict     严格模式（所有失败都打印全上下文）
  --fix-help   打印常见 mermaid 错误的修复指南
  -h, --help  帮助
```

输出示例：

```
✓ docs/03-ceph-deep-dive.md (17 blocks)
⚠ docs/diagrams/01-crush-decision-flow.mmd
  ✗ lines 6-22:
    [error] line ~6: Parse error on line 2: ... got 'PS' ...
    Context:
        1: flowchart TD
      → 2:     A[Object 写入] --> B[hash object_id → pg_id]
        3:     B --> C{CRUSH 算法}
━━━ Summary ━━━
Files checked:   2
Total blocks:    18
  OK:            17
  Failed:        1
```

**退出码**：
- `0` 全部 OK
- `1` 有失败
- `2` 没找到文件

## 🔧 CI 集成

### GitHub Actions (`.github/workflows/mermaid-lint.yml`)

```yaml
name: Mermaid Lint
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'npm'
          cache-dependency-path: docs/scripts/package-lock.json

      - name: Install dependencies
        working-directory: docs/scripts
        run: npm ci

      - name: Lint all mermaid blocks
        working-directory: docs/scripts
        run: npm run lint

      - name: Generate summary
        if: always()
        working-directory: docs/scripts
        run: |
          npm run lint:json > result.json || true
          echo "::set-output name=json::$(cat result.json | jq -c '.[]')"

      - name: Upload artifact
        uses: actions/upload-artifact@v4
        with:
          name: mermaid-lint-report
          path: docs/scripts/result.json
```

### GitLab CI (`.gitlab-ci.yml`)

```yaml
mermaid-lint:
  stage: test
  image: node:20
  before_script:
    - cd docs/scripts && npm ci
  script:
    - npm run lint
  artifacts:
    when: always
    paths:
      - docs/scripts/result.json
    reports:
      junit: docs/scripts/result.xml  # 可选
```

### Pre-commit Hook (`.git/hooks/pre-commit`)

```bash
#!/bin/bash
# 在 .git/hooks/pre-commit 中加：

set -e
cd "$(git rev-parse --show-toplevel)/docs/scripts"

# 找到修改的 .md 文件
files=$(git diff --cached --name-only --diff-filter=ACM | grep -E '\.(md|markdown)$')
if [ -z "$files" ]; then exit 0; fi

# 装依赖（如果第一次）
if [ ! -d node_modules ]; then npm ci --silent; fi

# 校验
node lint-mermaid.mjs $files
```

或在 `.pre-commit-config.yaml` 用 pre-commit 框架：

```yaml
repos:
  - repo: local
    hooks:
      - id: mermaid-lint
        name: Mermaid Block Lint
        entry: bash -c 'cd docs/scripts && node lint-mermaid.mjs "$@"'
        files: '\.md$'
        language: node
```

## 🐛 常见错误快速修复

| 错误信息 | 原因 | 修复 |
|---|---|---|
| `got 'PS'` | label 未加引号含 `=` | 加引号或改符号 |
| `got 'ARROW'` | label 含 `→` 等 | 改用 "to" / "from" |
| `Unterminated string` | label 引号没闭合 | 配对双引号 |
| `Expecting STMT_END` | 子图后少 `end` | 补 `end` |
| `Expecting 'NEWLINE'` | 一行有太多内容 | 折成多行 / 子图 |

完整版见 `node lint-mermaid.mjs --fix-help`

## ⚙️ 设计决策

### 为什么不用 mmdc CLI?

之前想法是直接用 `mmdc -i file.mmd` 校验每个块，但：
- 需要 chromium（100+ MB，CI 装很久）
- 解析错误信息不好解析（stderr 不标准）

`@mermaid-js/parser` / `mermaid.parse()` 是 mermaid 的**官方 parser 库**：
- 纯 JS 无 native 依赖
- 抛出的 ParseError 结构清晰，**能精确到行号**
- 装包 1 MB 内

### 为什么用 .mjs (ESM)?

- mermaid 11+ 默认 ESM-only
- Node 18+ 原生支持 ESM
- `import` 语句更现代

### 为什么用 stdio 而非 fs 直接处理?

- 支持 stdin（可被其他工具 pipe）
- 隔离 IO 与 parse
- 容易在 CI 跑

## 🔍 测试

```bash
# 在干净环境跑
cd docs/scripts
npm install
npm run lint

# 应该看到：
# - 上次 commit 之后没动 .md → 全部通过
# - 上次 mermaid 错误没修 → 列出 2 处
```

## 📊 未来可优化

- [ ] **自动修复模式** — 某些简单错误能修
- [ ] **图片 diff** — 渲染后 PNG 比对，发现视觉差异
- [ ] **block-level incremental check** — `lint-staged` 集成
- [ ] **VSCode extension** — 编辑时实时检查
- [ ] **GitHub PR bot** — 改动 mermaid 自动评论 diff

## 参考

- [mermaid 官方](https://mermaid.js.org/syntax/intro.html)
- [mermaid-cli GitHub](https://github.com/mermaid-js/mermaid-cli)
- [@mermaid-js/parser npm](https://www.npmjs.com/package/@mermaid-js/parser)

---

**v1.0** — 2026-07-31
