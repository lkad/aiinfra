# CRUSH vs Hash · 交互式可视化（嵌入示例）

> **本文件专门测试"在 md 中嵌入 HTML 交互 demo"**。
> 
> 实际操作中，你打开**对应的 [`interactive-crush-vs-hash.html`](interactive-crush-vs-hash.html) 单文件**（双击），**体验最好**。
> 
> 下面是 3 种 md 嵌入方式的对比 + 渲染结果。

---

## 方式 1：`<iframe>`（推荐，能直接看）

下面的 iframe 是**直接渲染的交互 demo**：

<iframe
  src="./interactive-crush-vs-hash.html"
  width="100%"
  height="700px"
  style="border: 1px solid #30363d; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.3);"
  title="CRUSH vs Hash Interactive Demo"
></iframe>

> 看不到 iframe？点 [▶ Open in new tab](./interactive-crush-vs-hash.html) 直接打开。

**支持**：
- ✅ GitHub Pages / Hugo / Docusaurus / VitePress / Astro
- ✅ MkDocs（生成 HTML 后）
- ✅ GitLab Pages / BookStack
- ✅ VS Code Markdown Preview Enhanced
- ✅ Typora
- ✅ Obsidian（自带 iframe 支持）
- ❌ GitHub README.com（沙盒安全策略禁用 iframe）

---

## 方式 2：`<details>` + 折叠（iframe 不被支持时的回退）

如果你在**纯 markdown 静态预览**（如 GitHub web 上直接读），iframe 大概率不渲染。用 `<details>` 折叠：

<details>
<summary><b>▶ 点这里展开交互 demo</b>（如果你看不到上面的 iframe）</summary>

> 大多数 markdown 引擎**不会**在这里渲染 iframe，所以加了一个跳到独立 HTML 的链接 + 一张 SVG 摘要图。

<br>

[<b>▶ 打开完整版交互 demo（推荐）</b>](./interactive-crush-vs-hash.html)

<br>

### 静态图摘要

下面是 3 张静态 mermaid 图，是 demo 的核心 3 帧：

**Frame 1：Hash 映射**

```mermaid
flowchart TB
    O1["img-001"] --> O2["hash=0xabc..."]
    O2 --> O3["mod 8 = 5"]
    O3 --> O4["osd5, osd0, osd8"]

    style O4 fill:#f9a
```

**Frame 2：CRUSH traverse（replica 1）**

```mermaid
flowchart LR
    O1["default"] -->|weighted| O2["rack-2"]
    O2 -->|recursive| O3["host-2"]
    O3 --> O4["osd3 ✓"]

    style O2 fill:#9f9
    style O4 fill:#9c6
```

**Frame 3：CRUSH 结果**

```mermaid
flowchart LR
    O1["osd3 (rack-2)"] -.-> O2["osd7 (rack-4)"] -.-> O3["osd1 (rack-1)"]
    O2 -.-> O1
    O3 -.-> O1
    O1 -.-> O2

    style O1 fill:#9f9
    style O2 fill:#9f9
    style O3 fill:#9f9
```

</details>

---

## 方式 3：直接链接（最保险）

当 iframe 都不工作时，最稳的方式是**一句话指引**：

```
📊 看 [interactive-crush-vs-hash.html 演示](interactive-crush-vs-hash.html)（本地打开）
```

前面 3 种方式的对比：

| 方式 | 渲染结果 | 适用场景 |
|---|---|---|
| **1. iframe** | 直接在文档内可玩 | 文档站 / VS Code / Obsidian |
| **2. `<details>` 折叠** | 摘要图 + 跳转 | GitHub Wiki / Confluence |
| **3. 直接链接** | 一次点击打开新页面 | 任何 markdown |

> **生产环境建议**：文档站用**方式 1**（iframe），GitHub README 用**方式 3**（链接）。

---

## 完整文件结构

```
docs/diagrams/
├── interactive-crush-vs-hash.html   ← 主要：单文件 HTML
├── interactive-crush-demo.md        ← 本文件：md 嵌入示例
└── ...
```

打开 HTML：
```bash
# macOS
open docs/diagrams/interactive-crush-vs-hash.html

# Linux
xdg-open docs/diagrams/interactive-crush-vs-hash.html

# Windows
start docs/diagrams/interactive-crush-vs-hash.html
```

或者直接双击文件。

---

## 关键技术细节

### iframe 写法

```html
<iframe
  src="./interactive-crush-vs-hash.html"  ← 相对路径
  width="100%"
  height="700px"                              ← 给个明确高度
  style="border: 1px solid #ddd;"
  title="CRUSH vs Hash Demo"                   ← 可访问性
></iframe>
```

### 跨平台路径问题

| 文档站 | 推荐路径写法 |
|---|---|
| **相对路径** | `src="./interactive-crush-vs-hash.html"`（本地开发最佳） |
| **绝对路径** | `src="/assets/demo.html"`（自动部署到根目录） |
| **CDN / GitHub Pages** | `src="https://you.github.io/repo/path/demo.html"` |
| **VS Code preview** | `src="./interactive-crush-vs-hash.html"` |

**坑**：
- 文档站部署后路径会变 → 用**绝对路径**或者使用 `baseurl`
- GitHub repo 如果有子目录 → 用相对路径，注意多级 `../`

### 如果 iframe 在 GitHub 站点上完全不显示

这是 GitHub Pages **本身**限制（same-origin policy）：
```
GitHub Pages 站点下的 iframe 内容必须同源（同域名）
意味着 demo.html 必须放在同一个 repo + 同一个 GitHub Pages 部署里
```

如果还是不行，**最稳的方案**：
- 把 demo 链接放到 `<a>` 标签里
- 或者用**目录跳转**：`<a href="./interactive-crush-vs-hash.html" target="_blank">` 直开新页

---

## 实际演示效果

如果你的环境支持 iframe，**上面那个 iframe 就是活的**，可以用 ← / → 键走 step-by-step动画。

如果**看不到 iframe**，说明你的环境不支持，按下面顺序 fallback：

1. 先点 [▶ Open in new tab](./interactive-crush-vs-hash.html)
2. 看到完整 HTML demo 后，下次用 MkDocs/Hugo 重生成这个页
3. 那时 iframe 就能看到

---

## 进阶：把 HTML 嵌入 mkdocs / docusaurus

### MkDocs 配置（推荐方案）

在 `mkdocs.yml` 配置：

```yaml
theme:
  name: material
  features:
    - content.code.copy
  markdown_extensions:
    - attr_list   # 让 [{key=value}] 生效
    - md_in_html  # 让 md 在 HTML 中正常生效
```

然后在 md 文件里：
```markdown
<iframe src="diagrams/interactive-crush-vs-hash.html" width="100%" height="700"></iframe>
```

MkDocs 编译时会**真正嵌入** iframe。✅

### Docusaurus 配置

```jsx
<iframe
  src="/docs/diagrams/interactive-crush-vs-hash.html"
  width="100%"
  height="700"
/>
```

Docusaurus 自带 `<iframe>` 支持。✅

### VitePress 配置

```md
<iframe
  src="/diagrams/interactive-crush-vs-hash.html"
  width="100%"
  height="700px"
></iframe>
```

VitePress 直接支持。✅

### Obsidian 自带 iframe 渲染

直接写：
```md
<iframe src="interactive-crush-vs-hash.html"></iframe>
```

Obsidian 自动渲染。✅

---

## 自验证清单

要不要确认你的 markdown 引擎支持 iframe？试试下面的测试：

<iframe src="https://example.com" width="400" height="60"></iframe>

如果**看到 example.com 的页面** → 你的环境支持 iframe → 上面 CRUSH demo 也能用。

如果**看到 "[iframe]"** 或者空白 → 不支持 → 用方式 3（链接 fallback）。

---

**结论**：要"在 md 里直接看"是可能的，但**不同 markdown 引擎支持程度不同**。

**最稳的方案**：
- **生产文档站**用 iframe（浏览器原生）
- **GitHub README**用直接链接
- **本地开发 / 调试**直接双击打开 HTML

可以**双管齐下**：md 里同时放 iframe 链接 + 直链。**99% 环境都能进**。
