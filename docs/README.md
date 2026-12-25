# AI Infrastructure SRE 知识库

> **这是一个为 [39 AI · AI Infrastructure Engineer](../ai-infra-engineer-study-plan.md) 学习规划配套的"深度知识库"**。
> 主文档给出"学什么 / 怎么学 / 几周做完"；本知识库给出"具体每个技术点的深入内容"。

---

## 📚 文档导航

### Linux 内核基础（Phase 1）

| 文档 | 重点 | 状态 |
|---|---|---|
| [01-linux-vfs-and-io.md](01-linux-vfs-and-io.md) | VFS / page cache / io_uring / libaio | ✅ |
| [02-bpf-and-tracing.md](02-bpf-and-tracing.md) | BPF / bpftrace / perf / 故障定位 | ✅ |

### 分布式存储系统（Phase 2）

| 文档 | 重点 | 状态 |
|---|---|---|
| [03-ceph-deep-dive.md](03-ceph-deep-dive.md) | CRUSH / PG / OSD / CephFS / RGW | ✅ |
| [04-alternative-filesystems.md](04-alternative-filesystems.md) | JuiceFS / 3FS / Alluxio / WekaFS / EulerFS / Lustre 对比 | ✅ |

### 网络层（Phase 2-3）

| 文档 | 重点 | 状态 |
|---|---|---|
| [05-rdma-and-roce.md](05-rdma-and-roce.md) | RDMA verbs / RoCE v2 / PFC / ECN / DCQCN | ✅ |
| [06-nccl-and-collectives.md](06-nccl-and-collectives.md) | NCCL all-reduce / 集合通信 / ring algorithm | ✅ |

### GPU 与推理（Phase 3）

| 文档 | 重点 | 状态 |
|---|---|---|
| [07-gpu-and-cuda.md](07-gpu-and-cuda.md) | GPU 架构 / CUDA / DCGM / 驱动版本对齐 | ✅ |
| [08-vllm-and-inference.md](08-vllm-and-inference.md) | vLLM / TensorRT-LLM / Triton / PagedAttention | ✅ |

### 调度与编排（Phase 4）

| 文档 | 重点 | 状态 |
|---|---|---|
| [09-slurm-basics.md](09-slurm-basics.md) | Slurm 命令 / 配置 / 调度策略 | ✅ |
| [10-volcano-kueue.md](10-volcano-kueue.md) | Volcano gang scheduling / Kueue 多租户 | ✅ |
| [11-k8s-and-crd.md](11-k8s-and-crd.md) | K8s Operator 模式 / CRD / Kubeflow Training | ✅ |

### 可观测性与故障（Phase 4-5）

| 文档 | 重点 | 状态 |
|---|---|---|
| [12-prometheus-monitoring.md](12-prometheus-monitoring.md) | PromQL / recording rules / alerting | ✅ |
| [13-chaos-and-failure.md](13-chaos-and-failure.md) | chaos-mesh / LitmusChaos / Runbook 模板 | ✅ |

### 国产 GPU 与加速器

| 文档 | 重点 | 状态 |
|---|---|---|
| [14-domestic-gpus.md](14-domestic-gpus.md) | 华为昇腾 / 寒武纪 / 海光 / 摩尔线程 / 沐曦 / EulerFS | ✅ |

### 综合实战项目

| 文档 | 重点 | 状态 |
|---|---|---|
| [15-multitenant-training-project.md](15-multitenant-training-project.md) | 多租户 AI 训练沙盒（与主文档 §21 对应） | ✅ |
| [16-llamafactory-finetuning.md](16-llamafactory-finetuning.md) | LLaMA-Factory 微调全流程 | ✅ |

### 深度教程（手把手学习路径）

| 文档 | 重点 | 状态 |
|---|---|---|
| [21-fat-tree-rail-tutorial.md](21-fat-tree-rail-tutorial.md) | Rail-Optimized Fat-Tree 集群网络教程（总-分-总结构，配套 SVG 12） | ✅ |
| [22-ceph-rados-write-path-tutorial.md](22-ceph-rados-write-path-tutorial.md) | Ceph RADOS 写路径全栈教程（Client→Primary→Replicas→Commit，配套 SVG 22） | ✅ |
| [23-vllm-inference-stack-tutorial.md](23-vllm-inference-stack-tutorial.md) | vLLM 推理全栈教程（HTTP→Scheduler→PagedAttention→Stream，配套 SVG 23） | ✅ |
| [24-k8s-ai-training-scheduling-tutorial.md](24-k8s-ai-training-scheduling-tutorial.md) | K8s AI 训练调度全栈教程（Submit→Kueue→Volcano→Device Plugin→Topology，配套 SVG 24） | ✅ |

### 📖 AI Infra 课程教程（仿 CS6216）

| 文档 | 重点 | 状态 |
|---|---|---|
| [ai-infra-course/00-前言.md](ai-infra-course/00-前言.md) | 课程入口（写给谁/怎么用/目录），仿 NUS CS6216 13 周结构 | ✅ |
| [ai-infra-course/](ai-infra-course/) | 13 章系统课程（Iron Law→三堵墙→并行→推理→RAG/Agent→对齐/安全→编排运维→综合项目），技术细节取自课程官方教材 mlsysbook.ai（CC-BY-NC-SA 4.0） | ✅ |

---

## 🎯 推荐阅读顺序

### 想面试 AI Infra SRE / GPU SRE 岗位
1. 03-ceph（必考）
2. 05-rdma（必考）
3. 07-gpu / 06-nccl（必考）
4. 12-prometheus（必考）
5. 13-chaos（必考）
6. 10-volcano-kueue（加分）
7. 09-slurm（加分）

### 想做 AI 平台架构师 / Staff 岗
1. 全部 Phase 2-5 必读
2. 14-domestic-gpus（国内必备）
3. 15-multitenant-project（综合能力）

### 想做 RDMA / 网络专家
1. 05-rdma 主阅读
2. 06-nccl（集合通信依赖 RDMA）
3. 13-chaos（含 RDMA 故障）

---

## 📘 配套教材（UbD 教材）

用 textbook-writer 流水线生成的**系统化教材**（非零散知识库文档，而是有主线、有梯度、题题可验证的成书）：

- **教材目录**：[`../AI-Infra-教材/`](../AI-Infra-教材/) —— 13 章 + 前言 + 答案 + 表现性任务 + 术语表
- **PDF 版**：[`../AI-Infra-教材/AI-Infra-教材.pdf`](../AI-Infra-教材/AI-Infra-教材.pdf)
- **阅读入口**：[`../AI-Infra-教材/00-前言.md`](../AI-Infra-教材/00-前言.md)（写给谁 / 怎么用 / 全书主线图 / 目录）
- **教材设计文档**：[`../AI-Infra-教材/00-教材设计.md`](../AI-Infra-教材/00-教材设计.md)（教学定位 / UbD 五件套 / 章节树 / 梯度报告 / 表现性任务）

**教材与知识库的分工**：知识库（本目录 01-24）是"按技术点查询的手册"；教材是"按学习路径逐章读的成书"——同一主题，手册给深度、教材给主线。教材每道计算题都附独立路径的 Python 复算验证（见 `98-参考答案.md`）。

---

## 🔗 与主文档的关系

| 主文档章节 | 本知识库详情 |
|---|---|
| §四 Phase 1 | → 01 / 02 |
| §五 Phase 2 | → 03 / 04 / 05 |
| §六 Phase 3 | → 05 / 06 / 07 / 08 |
| §七 Phase 4 | → 09 / 10 / 11 / 12 |
| §八 Phase 5 | → 13 |
| §十七 国产 GPU | → 14 |
| §二十一 综合项目 | → 15 / 16 |

---

## 📖 每篇文档的固定结构

```
## 1. 这个东西是什么
## 2. 为什么 AI Infra 关心它
## 3. 核心原理（必须有图）
## 4. 实战命令 / 配置文件
## 5. 常见坑 / 性能调优
## 6. 调试 / 排障流程
## 7. 面试题型库
## 8. 进一步阅读
```

---

> **整个文档库的写作风格**：**100% 实操导向**。读完即用。

> **图示说明**：本知识库的图全部使用 **Mermaid**（文本图表） + **ASCII art** 两类。
> - Mermaid：版本可控、可在 GitHub / VSCode（带 Mermaid 插件）/ Obsidian 直接渲染
> - ASCII：最通用，任何文本编辑器都可见
>
> **如何在 GitHub 看图**：
> 1. 直接看 GitHub 渲染（GitHub 原生支持 mermaid）
> 2. VSCode：装 "Markdown Preview Mermaid Support" 扩展
> 3. Cursor / Vim + grip 等都可
>
> **当前图总数**：67 张 Mermaid 图 + 1 张手绘 SVG（12-rail-optimized-fat-tree.svg）：
>
> | 文档 | 图数 |
> |---|---|
> | 01 VFS / IO | 3 |
> | 02 BPF / Tracing | 3 |
> | 03 Ceph | 4 |
> | 04 Alternative FS（JuiceFS / 3FS） | 3 |
> | 05 RDMA / RoCE | 10 |
> | 06 NCCL / Collectives | 12 |
> | 07 GPU / CUDA | 3 |
> | 08 vLLM / Inference | 4 |
> | 09 Slurm | 4 |
> | 10 Volcano / Kueue | 6 |
> | 11 K8s / CRD | 1 |
> | 12 Prometheus | 3 |
> | 13 Chaos | 3 |
> | 14 Domestic GPUs | 3 |
> | 15 Multitenant Project | 2 |
> | 16 LLaMA-Factory | 3 |
> | **总计** | **67** |
>
> **Mermaid 语法覆盖**：flowchart / sequenceDiagram / stateDiagram-v2 / classDiagram / block-beta

> **更新机制**：随着主文档版本演进，每季度 verify 每个文档中的具体数字与命令。
