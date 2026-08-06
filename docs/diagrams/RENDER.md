# 在 code-server 中查看交互 demo · 零安装指南

> **目标**：把 [`interactive-crush-vs-hash.html`](interactive-crush-vs-hash.html) 跑起来，但**尽量少装东西**。
>
> **一共 5 种方法，从 0 安装到多安装**。**优先尝试方法 1**（VS Code Live Preview），最稳定。

---

## 方法 1：VS Code Live Preview（推荐 · 单个扩展）

code-server **是 VS Code**，VS Code 有官方 Live Preview 扩展。

**.vscode/settings.json 已经配好**：

```json
{
    "livePreview.defaultPreviewPath": "/docs/diagrams/interactive-crush-vs-hash.html"
}
```

### 操作步骤

1. **装 Live Preview 扩展**
   - 在 code-server 里按 `Ctrl+Shift+X`（扩展市场）
   - 搜 "Live Preview"（Microsoft 出品）
   - 点 Install（一键，约 6 MB，**官方无依赖**）
   - **不用 Npm install**——这是纯 VS Code 扩展，**不依赖本项目**

2. **打开 HTML 文件**
   - 在 code-server 左侧文件树点 `docs/diagrams/interactive-crush-vs-hash.html`
   - 编辑器打开后，右上角找这个图标：

```
┌────────────────────────────────────┐
│  ▶ Show Live Preview  ←─点这个     │
└────────────────────────────────────┘
```

3. **或者用快捷键**：
   - 在 HTML 文件打开的状态下，按 `Ctrl+Shift+V`（部分版本）

4. **享受交互 demo**：用 `←` `→` 键逐步走 step-by-step

### 为什么 Live Preview 是首选

- ✅ **官方扩展**（Microsoft）— 安全 / 长期维护
- ✅ **零 npm 依赖**（不像 mermaid-cli 要装 chromium）
- ✅ **不依赖 Node**（VS Code 内置运行时）
- ✅ **JS / CSS 热重载** — 改了文件立刻刷新预览
- ✅ **右键 → Open with Live Preview** — 任何 HTML 都能用

> **如果已经装了 Live Preview**，可以**直接跳过下面所有方法**。

---

## 方法 2：VS Code 内置 Simple Browser（零安装）

不装任何扩展，直接用 VS Code 已经有的功能。

### 操作步骤

1. `Ctrl+Shift+P`（命令面板）
2. 输入 `Simple Browser: Show`
3. 在打开的小输入框里填：

   ```
   https://localhost:8080/docs/diagrams/interactive-crush-vs-hash.html
   ```

   ⚠️ **这个 URL 是 code-server 的静态文件 URL**——很多代码 server 部署会自动 serve workspace 文件。

4. 或者**用 file:// 协议直接加载**：

   ```
   file:///mnt/aiinfra/docs/diagrams/interactive-crush-vs-hash.html
   ```

   但这个**只在 code-server 跟容器内浏览器在同一台机**时有效。

### 优缺点

- ✅ 零安装
- ❌ 不是所有 code-server 都开静态文件服务
- ❌ 不支持热重载

---

## 方法 3：一行命令静态服务器（最低依赖：Python）

code-server 通常自带 Python3，不需额外装。

### 操作步骤

1. 打开 code-server 的 **Terminal**（`Ctrl+``）
2. 跑：

   ```bash
   cd /mnt/aiinfra/docs/diagrams
   python3 -m http.server 8765
   ```

3. 然后：
   - 用 VS Code 内的 **Simple Browser**（方法 2）打开 `http://localhost:8765/interactive-crush-vs-hash.html`
   - 或者用我提供的 `serve.sh`：

   ```bash
   ./serve.sh
   ```

4. **关闭**：`Ctrl+C`

### `serve.sh` 自动检测

脚本会自动检测**最快最稳的服务方式**：

| 优先级 | 工具 | 说明 |
|---|---|---|
| 1 | **python3 -m http.server** | 默认 · 最快启动 |
| 2 | python -m http.server | 兼容 python 2/3 |
| 3 | **npx http-server** | 备选 · 需要联网下载（首次） |
| 4 | busybox httpd | 嵌入式方案 |

### 优缺点

- ✅ 零安装（python3 默认有）
- ✅ 跨平台（mac / linux / windows 都行）
- ❌ 不会热重载

---

## 方法 4：VS Code Task（图形化入口）

我已经在 `.vscode/tasks.json` 配好了，**Ctrl+Shift+P → Tasks: Run Task**，选择：

| 任务 | 做什么 |
|---|---|
| **Diagrams: Live Preview CRUSH Demo** | 提示 + 自动开 Live Preview |
| **Diagrams: Serve via Python HTTP** | 启动 Python 服务器（port 8765） |
| **Diagrams: Serve via Node HTTP** | 启动 npx 服务器（需联网） |
| **Diagrams: Open in Browser (Simple Browser)** | 命令面板提示 |

### 怎么跑

1. `Ctrl+Shift+P` → 输入 "Tasks: Run Task"
2. 选 "Diagrams: Serve via Python HTTP"
3. 终端新窗口显示 serving 日志
4. 然后用 Simple Browser（方法 2）打开 `http://localhost:8765/interactive-crush-vs-hash.html`

---

## 方法 5：VS Code Markdown Preview 内嵌

这是**最 hacky**也最优雅的方法：用 VS Code markdown preview 直接渲染 .md 文件中的 iframe。

### 操作步骤

1. 在 code-server 打开 `docs/diagrams/interactive-crush-demo.md`
2. `Ctrl+Shift+V`（markdown preview）

### 为什么这个能工作

`interactive-crush-demo.md` 里有这一段：

```markdown
<iframe
  src="./interactive-crush-vs-hash.html"
  width="100%"
  height="700px"
></iframe>
```

VS Code markdown preview **会渲染 iframe**，且**用相对路径**直接吃同一 workspace 的 HTML 文件——**这就是零配置的方案**！

### 优缺点

- ✅ 零安装（VS Code 默认支持）
- ✅ 不需 HTTP server
- ✅ 可以一边看 HTML 一边读 .md 说明
- ❌ 只有 VS Code 能这样（GitHub README 渲染不一定支持）

---

## ⚠️ 如果上面都不行

### 给容器外的浏览器访问

如果你的 code-server 跑在 **Docker / 容器**内，且你**想在 host 浏览器**看：

1. **VS Code 端口转发**：点 code-server 顶端的 `Ports` 标签 → `+` → 加 `8765` → 选 "Forwarded Address" → 浏览器开 `https://localhost:8765/interactive-crush-vs-hash.html`

2. **或者改 server bind**：把 python 的 `-m http.server 8765` 改成 `-m http.server 0.0.0.0:8765`（需要权限）

3. **拷贝出来到 host**：

   ```bash
   # 在本机（不在容器里）：
   scp user@code-server:/mnt/aiinfra/docs/diagrams/interactive-crush-vs-hash.html ~/Desktop/
   open ~/Desktop/interactive-crush-vs-hash.html
   ```

---

## 推荐路径总结

```
code-server 用户
   ↓
方法 1 (装 Live Preview) ←─ **首选**
   ↓ 失败
方法 5 (markdown preview) ←─ 已经能 iframe 就行
   ↓ 失败
方法 3 (Python http.server)
   ↓ 失败
方法 2 (Simple Browser + file://)
```

## 最坏情况 — 把文件推到外部

如果**全部 5 种方法都没用**（比如极致受限环境），最坏兜底：

```bash
# 容器里拷出到 host（一定 work）
docker cp code-server:/mnt/aiinfra/docs/diagrams/interactive-crush-vs-hash.html /tmp/

# 或者用 base64
cat /mnt/aiinfra/docs/diagrams/interactive-crush-vs-hash.html | base64 -w0 > /tmp/demo.b64
# host 上
base64 -d /tmp/demo.b64 > ~/demo.html
open ~/demo.html
```

**单文件 HTML 最大优点**：base64 编码大约 50KB，完全可以邮件传输！

---

## 推荐方法：VS Code Live Preview

**你已经装好扩展了**（推荐），操作如下：

1. 打开 `docs/diagrams/interactive-crush-vs-hash.html`（已配 Live Preview 默认路径）
2. 右上角点 `▶ Show Live Preview` 图标
3. 整个 HTML 就出现在右侧

### 当前 Live Preview 配置

`.vscode/settings.json`：
```json
{
    "livePreview.defaultPreviewPath": "/docs/diagrams/interactive-crush-vs-hash.html"
}
```

要换路径？直接编辑：
```json
{
    "livePreview.defaultPreviewPath": "/docs/diagrams/interactive-ceph-selector.html"
}
```

---

## 三个可用的交互 demo

| Demo | 文件 | 内容 |
|---|---|---|
| **CRUSH vs Hash 对比** | `interactive-crush-vs-hash.html` | 一个 object 如何被放置 + 故障对比 |
| **CRUSH 数据热点分析** | `interactive-crush-hotspots.html` | 5 个热点成因 + 7 步修法 + 数据可视化 |
| **AI Infra 存储选型助手** | `interactive-ceph-selector.html` | 选你的训练场景 → 推荐 4 模式 + 5 阶段成长故事 |

**切换**只需改 `.vscode/settings.json` 里的 `livePreview.defaultPreviewPath`，或者打开另一个 HTML 文件直接点预览。

---

## 其他 4 种方法（备选）

（这部分内容与上一版相同，从略）

- **方法 2：VS Code 内置 Simple Browser**（零安装）
- **方法 3：Python 一行命令静态服务器**（零安装）
- **方法 4：markdown preview iframe 嵌入**（零安装）
- **方法 5：容器外 / 应急 / 邮件传出**（最坏兜底）

参考上一版本 README。

