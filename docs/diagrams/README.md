# 知识库核心图（Mermaid 源文件）

> **核心用途**：把这 11 张最常被引用、最适合面试手绘白板的 AI Infra 知识图导出成独立文件，方便**插入 PPT / Markdown / README / PDF**。

---

## 📂 文件清单

| # | 文件 | 内容 | 来源文档 | 图类型 |
|---|---|---|---|---|
| 01 | `01-crush-decision-flow.mmd` | CRUSH 算法决策流 | [03-ceph-deep-dive.md §3.2](../03-ceph-deep-dive.md) | flowchart |
| 02 | `02-dcqcn-sequence.mmd` | DCQCN ECN 反馈环时序 | [05-rdma-and-roce.md §3.3](../05-rdma-and-roce.md) | sequenceDiagram |
| 03 | `03-allreduce-collectives.mmd` | AllReduce / AllGather / ReduceScatter 三件套 | [06-nccl-and-collectives.md §3.1](../06-nccl-and-collectives.md) | flowchart |
| 04 | `04-ring-allreduce-flow.mmd` | Ring AllReduce 的 reduce-scatter + AllGather 步骤 | [06-nccl-and-collectives.md §3.2](../06-nccl-and-collectives.md) | flowchart |
| 05 | `05-pagedattention-vs-old.mmd` | 传统 KV cache vs PagedAttention 对比 | [08-vllm-and-inference.md §3.1](../08-vllm-and-inference.md) | flowchart |
| 06 | `06-atlas-superpod.mmd` | 华为 Atlas 900 SuperPoD 四层拓扑 | [14-domestic-gpus.md §2.2](../14-domestic-gpus.md) | flowchart |
| 07 | `07-volcano-gang-scheduling.mmd` | Volcano gang scheduling 时序 | [10-volcano-kueue.md §3.1](../10-volcano-kueue.md) | sequenceDiagram |
| 08 | `08-juicefs-architecture.mmd` | JuiceFS 元数据与数据分离架构 | [04-alternative-filesystems.md §3.1](../04-alternative-filesystems.md) | flowchart |
| 09 | `09-multitenant-project-arch.mmd` | 多租户 AI 训练沙盒项目架构 | [15-multitenant-training-project.md §1](../15-multitenant-training-project.md) | flowchart |
| 10 | `10-bpf-architecture.mmd` | BPF 内核追踪完整架构 | [02-bpf-and-tracing.md §3.1](../02-bpf-and-tracing.md) | flowchart |
| 11 | `11-nvlink-topology.mmd` | HGX H100 NVLink/NVSwitch 拓扑 | [06-nccl-and-collectives.md §3.3](../06-nccl-and-collectives.md) | flowchart |
| **12** | **`12-rail-optimized-fat-tree.svg`** | **64-GPU Rail-Optimized Fat-Tree 详细架构**（手绘 SVG，spine/leaf/node/GPU/边带宽全标） | **[05-rdma-and-roce.md §3.4](../05-rdma-and-roce.md)** | **SVG** |
| **22** | **`22-ceph-rados-write-path.svg`** | **Ceph RADOS 写路径 6 步链路**（Client→MSGR→Primary→Replicas→Commit，含 OSD down / 网络分区故障场景） | **[22-ceph-rados-write-path-tutorial.md §2](../22-ceph-rados-write-path-tutorial.md)** | **SVG** |
| **23** | **`23-vllm-inference-stack.svg`** | **vLLM 推理全栈 5 步**（HTTP→Scheduler→Continuous Batching→PagedAttention→SSE，含 TTFT/TPOT 性能数据） | **[23-vllm-inference-stack-tutorial.md §2](../23-vllm-inference-stack-tutorial.md)** | **SVG** |
| **24** | **`24-k8s-ai-training-scheduling.svg`** | **K8s AI 调度 5 步**（Submit→Kueue→Volcano gang→Device Plugin/MIG→Topology，含 gang failure vs success 对比） | **[24-k8s-ai-training-scheduling-tutorial.md §2](../24-k8s-ai-training-scheduling-tutorial.md)** | **SVG** |
| **25** | **`25-traffic-flow-trace.svg`** | **AI 集群流量走向 · 8 跳追踪**（GPU→NVSwitch→PCIe→ConnectX-7→Leaf→Spine→Leaf→ConnectX-7→GPU，每跳带宽 + 延迟 + 总路径时间） | **[21-fat-tree-rail-tutorial.md §2.6](../21-fat-tree-rail-tutorial.md)** | **SVG** |
| **26** | **`26-switch-packet-pipeline.svg`** | **单交换机 Packet Pipeline · 11 阶段**（PHY→MAC→Parser→Buffer→Lookup→Decision→Scheduler→Buffer→MAC→PHY→输出，每阶段 ns 级延迟） | **[05-rdma-and-roce.md §0.1](../05-rdma-and-roce.md)** | **SVG** |
| **27** | **`27-rocev2-packet-header.svg`** | **RoCEv2 包头 9 层结构**（Preamble+Eth+IP+UDP+BTH+Payload+ICRC+CRC，78 字节 overhead ≈ 1.9%） | **[05-rdma-and-roce.md §0.2](../05-rdma-and-roce.md)** | **SVG** |
| **28** | **`28-ecmp-hash-computation.svg`** | **ECMP 5-Tuple Hash 计算**（5 字段→CRC32 Toeplitz→mod 2→Spine-1/2，含 sym_hash 和 resilient hashing 注意事项） | **[05-rdma-and-roce.md §0.3](../05-rdma-and-roce.md)** | **SVG** |
| **29** | **`29-data-flow-system-view.svg`** | **AI 集群数据流 · 系统级宏观 dashboard**（64 GPU 全拓扑 + 单流追踪 + 3 种流量场景 + 3 个瓶颈量化：Spine 上行 / Leaf 端口 / PCIe 总线） | **[05-rdma-and-roce.md §0.4](../05-rdma-and-roce.md)** | **SVG** |
| **30** | **`30-dragonfly-vs-fattree.svg`** | **Fat-Tree vs Dragonfly+ 对比**（当 spine 成为瓶颈时的替代拓扑：leaf-to-leaf 全球链路 + 路由对比 + 选型决策） | **[05-rdma-and-roce.md §0.5](../05-rdma-and-roce.md)** | **SVG** |
| **31** | **`31-dragonfly-full-topology.svg`** | **Dragonfly+ 完整拓扑**（4 组 × 4 leaf = 256 GPU，组内全互联 + 12 条 global link，含 3 种流量场景路径） | **[05-rdma-and-roce.md §0.6](../05-rdma-and-roce.md)** | **SVG** |
| **32** | **`32-topology-decision-matrix.svg`** | **6 维度决策矩阵**（成本 / 配置 / 流量监控 / 故障恢复 / 性能 / 生态，每个维度给量化数字 + 实操建议） | **[05-rdma-and-roce.md §0.7](../05-rdma-and-roce.md)** | **SVG** |

### Blueprint 风格版（`@yizhiyanhua-ai/fireworks-tech-graph` · Style 3）

| # | 文件 | 内容 | 引用 | 类型 |
|---|---|---|---|---|
| **33** | `33-fattree-rail-blueprint.svg` | Rail-Optimized Fat-Tree (Blueprint 风格：深色 + 网格 + cyan + 等宽) | [05-rdma-and-roce.md §0.8](../05-rdma-and-roce.md) | **SVG** |
| **34** | `34-dataflow-blueprint.svg` | Data Flow + 瓶颈分析 (Blueprint 风格) | [05-rdma-and-roce.md §0.8](../05-rdma-and-roce.md) | **SVG** |
| **35** | `35-dragonfly-blueprint.svg` | Dragonfly+ 完整拓扑 (Blueprint 风格) | [05-rdma-and-roce.md §0.8](../05-rdma-and-roce.md) | **SVG** |
| 15 | `15-compare-frame-by-frame.mmd` | CRUSH vs Hash Side-by-Side 对比图 | [animation-crush-vs-hash.md §1](./animation-crush-vs-hash.md) | flowchart |
| 16 | `16-3-frame-storyboard.mmd` | CRUSH Tree Traversal 3 帧故事板（replica 1-3） | [animation-crush-vs-hash.md §3](./animation-crush-vs-hash.md) | flowchart |
| 17 | `17-osd-down-comparison.mmd` | CRUSH OSD Down Recovery 详细图 | [animation-crush-vs-hash.md §4.2](./animation-crush-vs-hash.md) | flowchart |

### 引用约定（重要）

- **`.mmd` 文件**：必须用 ` ```mermaid ` 代码块在 markdown 里嵌入，不能 `![](file.mmd)`（Mermaid 不会渲染 .mmd 文件本身）。
- **`.svg` 文件**：必须用 markdown image 语法 `![alt](file.svg)` 才能被 GitHub / VSCode Preview / Obsidian 渲染；用 `[text](file.svg)` 只是链接不显示图。
- **`.html` 交互 demo**：用链接 `[打开交互 demo](file.html)`，浏览器 `file://` 直接打开。
- **混合 markdown**（mermaid 代码块 + svg 图片）：最常见的是 ` ```mermaid ` 简化概念 + `![](file.svg)` 详细架构，二者并存。

### 加分文件（视觉化辅助）

- `animation-crush-vs-hash.md` — CRUSH vs Hash 完整的**逐帧 storyboard**（用具体 9 OSD/5 节点 + 一个 object 为例）+ 视频制作指南（Manim/Obs-Studio/Excalidraw）+ 面试白板脚本
- `interactive-crush-vs-hash.html` — **交互式 HTML 单文件**（无外部依赖）：可点击 / 键盘导航（← → / Home / End），4 个 tab（总览、Hash 步骤、CRUSH 步骤、故障对比）。**最推荐的工具**：用浏览器 `file://` 直接打开就能玩
- `interactive-crush-hotspots.html` — CRUSH 数据热点成因 + 7 步修法交互 demo（5 个 tab + 数据可视化）
- `interactive-ceph-selector.html` — **AI Infra 存储选型助手**：选你的训练场景（4 维度），看 RBD / CephFS / RGW / librados 哪个最合适。**5 阶段公司成长故事**告诉你如何演进

---

## 🚀 渲染方法

### 方法 1：本地 mmdc（适合本机）

需要 Node.js + 网络（首次安装会下载 puppeteer 几百 MB）：

```bash
# 装
npm install -g @mermaid-js/mermaid-cli

# 渲染单个图（要装本地 chrome / chromium）
./node_modules/.bin/mmdc -i 01-crush-decision-flow.mmd -o exported/01-crush-decision-flow.svg

# 渲染全 11 张图
for f in *.mmd; do
  base=$(basename "$f" .mmd)
  ./node_modules/.bin/mmdc -i "$f" -o "exported/${base}.svg" 2>&1 | tail -2
done
```

### 方法 2：通过 npm install（如果还没装）

```bash
cd diagrams/
npm install
node_modules/.bin/mmdc -i 01-crush-decision-flow.mmd -o exported/01-crush-decision-flow.svg
```

### 方法 3：在线工具（零安装）

把 `.mmd` 文件内容（除掉 `%%` 开头的注释）粘贴到：

- **GitHub Markdown**：直接 commit 进 repo，GitHub 自动渲染
- **[Mermaid Live Editor](https://mermaid.live/)**：可视化编辑 + 导出 PNG/SVG
- **VSCode**：装 "Markdown Preview Mermaid Support" 扩展，直接打开 `.mmd` 文件
- **Obsidian / Typora**：原生支持

### 方法 4：CI / 一键 export 脚本

```bash
#!/bin/bash
# render-all.sh
# 用法: ./render-all.sh
set -e
cd "$(dirname "$0")"

mkdir -p exported

if [ ! -d node_modules ]; then
    npm install --silent
fi

for f in *.mmd; do
  base=$(basename "$f" .mmd)
  echo "Rendering $base..."
  node_modules/.bin/mmdc -i "$f" -o "exported/${base}.svg" \
      -b "#ffffff" \
      -t default \
      --quiet || echo "  ⚠️ $f failed (likely chromium issue)"
done

echo "✓ Done. See exported/ folder."
```

---

## ⚠️ 在当前 /mnt/aiinfra 环境上的已知问题

```
npm install puppeteer 时下载 chrome-headless-shell
→ 通过 puppeteer-chrome-revisions 解压走 CDN
→ 如果 CDN 网络阻塞会失败
```

**症状**：
```
Error: Could not find chrome-headless-shell (ver. 151.0.7922.47)
unzip: cannot find zipfile directory in ...
```

**解法**：
1. 在网络通畅的本地机器上导出 SVG，再复制回项目
2. 或：安装系统级别 chromium 后，配置 `PUPPETEER_EXECUTABLE_PATH=/path/to/chrome`
   ```bash
   PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser \
     node_modules/.bin/mmdc -i 01-crush-decision-flow.mmd -o exported/01.svg
   ```

---

## 🎯 这些图的实战使用场景

| 场景 | 用什么图 |
|---|---|
| 面试白板讲 CRUSH | `01-crush-decision-flow.mmd` |
| 面试画 RDMA 反馈 | `02-dcqcn-sequence.mmd` |
| 解释 AllReduce + Ring | `03-allreduce-collectives.mmd` + `04-ring-allreduce-flow.mmd` |
| 解释 vLLM 显存优化 | `05-pagedattention-vs-old.mmd` |
| 聊国产 AI Infra | `06-atlas-superpod.mmd` |
| 解释 Volcano gang | `07-volcano-gang-scheduling.mmd` |
| 介绍 JuiceFS / 3FS | `08-juicefs-architecture.mmd` |
| 项目 GitHub README | `09-multitenant-project-arch.mmd` |
| 解释 BPF 排查过程 | `10-bpf-architecture.mmd` |
| 解释 GPU 拓扑 | `11-nvlink-topology.mmd` |

**实战练习**：
1. 把这 11 张图打印出来贴墙
2. 每天用其中 1 张图**即兴讲 5 分钟**（不看图，看自己能不能讲全流程）
3. 面试前看一遍，对着图复述

---

## 🔗 图之间的关系（meta graph）

```mermaid
flowchart TB
    subgraph AIInfra["AI Infra 整体"]
        Application["应用<br/>(PyTorch / vLLM / Triton)"]
        GPU["GPU 节点<br/>(H100 + NVLink + IB)"]
        Storage["存储<br/>(Ceph / JuiceFS / 3FS)"]
        Network["网络<br/>(IB / RoCE / PFC / ECN)"]
    end

    subgraph Ops["可观测 + 排查"]
        BPF["BPF / bpftrace"]
        Promote["Prometheus / Grafana"]
    end

    Application --uses--> GPU
    GPU ---> Network
    GPU ---> Storage
    Storage -.->|CRUSH| Network
    Network -.->|"lossless"| Storage
    Application ---> Storage
    BPF -.->|"trace IO"| Network
    BPF -.->|"trace CPU"| Application
    Promote -.->|"metrics"| GPU
```

---

**v1.0** — 11 图独立化（2026-07-31）
