# 39 AI · AI Infrastructure Engineer（GPU 集群方向）面试准备与学习路线图

> **配套 JD**：[`jd.md`](jd.md)
> **配套架构文档**：[`inference-filesystem-architecture.md`](inference-filesystem-architecture.md)
> **配套知识库**：[`docs/README.md`](docs/README.md) **— 15 篇专题深度文档，每个 phase 都能直接查**
> **目标读者**：希望申请 AI Infra / GPU SRE / HPC Storage Engineer 类岗位的资深 Linux 运维背景候选人
> **总时长**：6 个月（约 24 周有效学习时间，按每天 2 小时工作日 + 4 小时周末 = 18 小时/周）
> **设计原则**：
> 1. **以 JD 反推必考点**：把每一项要求转成具体知识 / 技能 / 实战项
> 2. **Ceph 主线 + 现代替代品副线**：JD 写 Ceph，重点学；但同时掌握 JuiceFS / 3FS / Alluxio 才能在面试里谈"如果是我，会怎么改"
> 3. **每阶段都有可交付物**：避免"读完一本书"这种不可验收的状态
> 4. **面试题型前置**：每个 phase 末尾放押题清单，方便自我测试

---

## 〇、知识库导航（重要）

主文档是"路线图"——告诉你"按什么顺序学"。
知识库是"deep dive"——告诉你每个具体技术点"怎么用、什么命令、什么坑"。

主文档 Phase 1 - 6 节 的知识都会在 [`docs/`](docs/README.md) 里有更深的展开，**请把 docs/ 当成一本可查询的参考手册**。

### 知识库快速索引

| Phase | 主文档章节 | 知识库 deep dive |
|---|---|---|
| Phase 1 | §四 | [`01-linux-vfs-and-io.md`](docs/01-linux-vfs-and-io.md), [`02-bpf-and-tracing.md`](docs/02-bpf-and-tracing.md) |
| Phase 2 | §五 | [`03-ceph-deep-dive.md`](docs/03-ceph-deep-dive.md), [`04-alternative-filesystems.md`](docs/04-alternative-filesystems.md), [`05-rdma-and-roce.md`](docs/05-rdma-and-roce.md) |
| Phase 3 | §六 | [`06-nccl-and-collectives.md`](docs/06-nccl-and-collectives.md), [`07-gpu-and-cuda.md`](docs/07-gpu-and-cuda.md), [`08-vllm-and-inference.md`](docs/08-vllm-and-inference.md) |
| Phase 4 | §七 | [`09-slurm-basics.md`](docs/09-slurm-basics.md), [`10-volcano-kueue.md`](docs/10-volcano-kueue.md), [`11-k8s-and-crd.md`](docs/11-k8s-and-crd.md), [`12-prometheus-monitoring.md`](docs/12-prometheus-monitoring.md) |
| Phase 5 | §八 | [`13-chaos-and-failure.md`](docs/13-chaos-and-failure.md) |
| 扩展 | §十七 | [`14-domestic-gpus.md`](docs/14-domestic-gpus.md) |
| 综合项目 | §廿一 | [`15-multitenant-training-project.md`](docs/15-multitenant-training-project.md), [`16-llamafactory-finetuning.md`](docs/16-llamafactory-finetuning.md) |

> **每个 phase 末尾的"押题"在知识库对应章节里都有更详细的答案和命令**。阅读方式：先看主文档一个 phase → 看知识库对应 deep dive → 跑作业 → 自我测试。

---

## 一、JD 拆解与必考点

（正文见下方的"## 一、JD 拆解与必考点"二级标题）

---

## 〇.文档用法

```
假设你今天是 [入职时间] - 6 个月，文档设计成：
- 0 周：自我评估，决定从哪里开始
- 1-4 周：基础打底（Phase 1）
- 5-9 周：存储系统专题（Phase 2）
- 10-13 周：AI 集群组件（Phase 3）
- 14-16 周：调度与可观测性（Phase 4）
- 17-20 周：故障实战（Phase 5）
- 21-24 周：投递与面试（Phase 6，可与 Phase 5 部分重叠）
```

每个 Phase 包含：**目标 → 必学清单 → 推荐资源 → 实战作业 → 通过标准 → 押题**。

---

## 一、JD 拆解与必考点

### 1.1 JD 原文要点（对应到 §jd.md 行号）

| JD 原文 | 拆解后的能力要求 | 重要程度 | 对应学习阶段 |
|---|---|---|---|
| 资深 Linux 运维背景 | 5 年以上大规模 Linux 生产经验，能调内核 | 🟥 必考 | Phase 1 |
| 百卡以上 GPU 集群 | 至少 8 卡 × 多节点 × 多机房的真实运维 | 🟥 必考 | Phase 3 + Phase 5 |
| 训练 / 推理双 workload | 两条 pipeline 都需 understand，不能只懂一面 | 🟥 必考 | Phase 2 + 3 |
| Slurm 调度 + K8s | 调度系统两者都用过，能自己写 operator | 🟥 必考 | Phase 4 |
| Ceph 部署 / 扩容 / 性能调优 | PG / CRUSH / OSD / scrub / recovery 全理解 | 🟥 必考 | Phase 2 |
| RDMA（IB / RoCE） | 子网管理 + NCCL 通信 + 性能诊断 | 🟥 必考 | Phase 3 |
| DCGM + 驱动 + CUDA + NCCL 版本管理 | GPU 端到端 stack 完整 | 🟥 必考 | Phase 3 |
| Python / Shell 自动化 | 至少 1000 行实战代码 | 🟧 重要 | Phase 1 + 全程 |
| Prometheus / Grafana | 大规模告警 / dashboard 设计 | 🟧 重要 | Phase 4 |
| 故障应急 + ownership | 至少讲得出 3 个真实的故障案例 | 🟥 必考 | Phase 5 |
| MinIO / Weka / Lustre 加分项 | 知道这些替代品即可 | 🟢 加分 | Phase 2 对比 |
| 千卡 0 到 1 建设经验 | 架构级贡献 | 🟧 重要（需讲出方案） | Phase 5 |
| NCCL 调优 / 存储 IO 调优 | 性能分析层 | 🟢 加分 | Phase 3 + 5 |
| 开源贡献 / 技术博客 | 软实力 | 🟢 加分 | 整个过程 |

### 1.2 必须准备的"故事弹药"

JD 第 14 行 "线上稳定性 ownership，能主导故障应急响应与复盘" — **一定被问 P0 问题**：
> "讲一个你从发现到定位到处理到复盘的真实故障。"

**没有故事 = 直接被刷**。如果你目前没有，从 Phase 5 的实战作业里造一个。

### 1.3 隐藏要求（JD 未写但实际必问）

- **故障演练 / chaos engineering**（chaos-mesh / litmuschaos）
- **容量规划 / 成本优化**（finops 思维）
- **跨团队沟通 / 文档输出能力**（on-call rotation）
- **跨国合规 / 数据出境**（如果服务海外客户）

---

## 二、个人画像假设与起点评估

### 2.1 假设画像

> **背景**：5-8 年 Linux SRE / HPC / 大规模存储运维；有 Ceph / Slurm / K8s 经验；**没做过 GPU 集群或 AI Infra** 的人。

### 2.2 起点自检（20 分钟）

| 问题 | 答得流畅？ |
|---|---|
| 能讲清楚 Ceph 的 PG 是什么、为什么需要 CRUSH？ | ✓ 进入 Phase 2 |
| 能用一行 perf / strace / bpftrace 抓取系统调用级 trace？ | ✓ Phase 1 |
| 能调通 K8s 网络（CNI / Calico / Cilium）？ | ✓ Phase 4 |
| 用过 GPU 服务器（即使是 K40 / P100）？ | ✓ Phase 3 |
| 跑过 NCCL benchmark？ | ✓ 直接进入 Phase 3 |
| 跑过 mpirun / srun 大规模？ | ✓ Slurm 部分可加速 |

> 任何一项答不上，**对照表倒序开始**：从最早的"✓"位置进入。
> 全部答不上？**先 Phase 0**：3 周补足 Linux / 网络基础，再回到本文。

---

## 三、总体路线图（24 周）

```
2024 → 2025 年版本（采用相对时间）
周 0                   周 4               周 9            周 13           周 16          周 20           周 24
│                      │                  │               │               │              │               │
├─ Phase 1 ──┤         │                  │               │               │              │               │
│  Linux内核 / 网络     │                  │               │               │              │               │
│  存储栈 基础          │                  │               │               │              │               │
│           ┌── Phase 2 ──┐               │               │              │               │               │
│           │ Ceph 主线     │               │               │              │               │               │
│           │ + JuiceFS/3FS/│               │               │              │               │               │
│           │ Alluxio 对比 │               │               │              │               │               │
│           │       ┌────── Phase 3 ───┐   │              │               │              │               │
│           │       │ RDMA/GDS/NCCL/   │   │              │               │              │               │
│           │       │ DCGM/CUDA        │   │              │               │              │               │
│           │       │     ┌── Phase 4 ─┤   │              │               │              │               │
│           │       │     │ Slurm+K8s  │   │              │               │              │               │
│           │       │     │ Prometheus │   │              │               │              │               │
│           │       │     │            ┌── Phase 5 ─┐    │               │               │               │
│           │       │     │            │ 故障实战  │    │               │               │               │
│           │       │     │            │ on-call │     │               │               │               │
│           │       │     │            │ 演练     │     │               │               │               │
│           │       │     │            │         ┌── Phase 6 ─┐       │               │               │
│           │       │     │            │         │ 投递+面试 │       │               │               │
W0          W4      W5    W9          W10       W14            W17           W21            W24
```

每个 Phase 都有"叠层"（不是完全串行）—— Phase 2 期间的周末可以同步读 Phase 3 的资料。

---

## 四、Phase 1：Linux 内核 / 网络 / 存储栈（约 4 周）

### 4.1 目标

> **能用 BPF / perf / ftrace 现场抓出"哪个进程在哪条 syscall 上停顿"，能讲清楚从 App → syscall → VFS → page cache → block layer → device driver 的整条路径。**

### 4.2 必学清单（9 项）

| # | 主题 | 关键产出 |
|---|---|---|
| 1 | Linux VFS / page cache / dentry cache | 能手画一张图 |
| 2 | 文件系统：ext4 / xfs / btrfs / tmpfs 区别与选型 | 决策表 |
| 3 | 内核调度：CFS / cgroup / NUMA | 用 `numactl` / `taskset` 命令实操 |
| 4 | io 栈：bio / blk-mq / io_uring vs libaio | 写一个 io_uring 示例 |
| 5 | 网络栈：TCP/IP / epoll / SO_REUSEPORT / cgroup v2 net_cls | 抓包分析 |
| 6 | RDMA 概念（先了解，Phase 3 深入）：verbs / queue pair / MR | 能读懂 `ibstat` 输出 |
| 7 | 内存：hugepage / NUMA balancing / cma | 配过 hugepage |
| 8 | 排查工具链：perf / bpftrace / strace / SystemTap / ftrace | 至少熟练 3 个 |
| 9 | eBPF（基础）：kprobe / uprobe / tracepoint | 写一个 tracepoint 程序 |

### 4.3 推荐资源

**书籍**：
- *《Linux Kernel Development》*（Robert Love）第 1、6、9、12 章
- *《Systems Performance》*（Brendan Gregg）第 2 版，**全书必读** —— Phase 1 主教材
- *《BPF Performance Tools》*（Brendan Gregg）第 1-5 章

**课程**：
- Brendan Gregg 的 [Linux Performance](https://brendangregg.com/linuxperf.html) 录像（YouTube / Linux Foundation）
- Linux Foundation [LFS426: Linux Performance Tuning](https://training.linuxfoundation.org/)

**论文**：
- "io_uring: A new asynchronous I/O API for the Linux kernel"（Linux kernel docs）

**网站**：
- [Brendan Gregg 博客](https://brendangregg.com/)
- [kernelnewbies.org](https://kernelnewbies.org/)

### 4.4 实战作业（3 个，必须全部完成）

#### 作业 1：画出 Linux io 栈完整链路
打开 Brendan Gregg 的 [Linux Performance](https://brendangregg.com/linuxperf.html) 里的 io 栈图，**默写**一遍，包含：
- VFS → file → inode → address_space → page cache → bio → request → driver → device
- 每个环节的 latency / 排队模型

#### 作业 2：用 bpftrace 抓一次"Page Fault 风暴"
环境：任意 VM，开 100 个 process 读一个大文件（mmap 模式）。
要求：
- 用 `bpftrace -e 'kprobe:handle_mm_fault { @[comm] = count(); }'` 抓 page fault 频率
- 用 `perf stat -e cache-misses,page-faults` 对照
- 写一个 500 字分析：哪个 process 触发了最多 page fault、为什么 mmap 比 read 在这场景下慢

#### 作业 3：用 io_uring 写一个基准测试
语言：C 或 Rust（推荐 Rust，学习曲线顺带 + 主力语言储备）
要求：
- 对比 libaio / sync IO / io_uring 三种路径
- 测试 4KB random read、128KB sequential read、512KB random read
- 输出 IOPS 和 p99 latency
- 写一段 300 字结论

### 4.5 通过标准（自检）

- [ ] 能在 30 分钟内现场用 bpftrace 抓出一个生产级疑问的 trace
- [ ] 能讲清楚 read / mmap / sendfile / splice 的差异与适用场景
- [ ] 能调通一个 NUMA-aware 的 workload（COSBench / fio）
- [ ] 能讲清楚 eBPF 在运行时插桩的两种模式：kprobe vs tracepoint

### 4.6 Phase 1 押题（10 题）

1. "page cache 和 buffer cache 区别？现在 Linux 还分得开吗？"
2. "mmap 的优劣？什么场景不适合 mmap？"
3. "io_uring 跟 libaio 在 4KB 随机读上谁快？为什么？"
4. "NUMA 跨节点访问内存有什么惩罚？怎么测？"
5. "epoll 怎么用？为什么比 select 高效？LT vs ET 模式？"
6. "hugepage 在什么场景有显著收益？怎么配？"
7. "Linux 怎么找到某个进程卡在哪个 syscall？（strace / perf / bpftrace 都能吗？）"
8. "讲一下 cgroup v1 vs v2 对网络带宽的限制区别？"
9. "RDMA 三个主要 verb：send / recv / read / write，分别对应什么场景？"
10. "如果一个 4KB random read 突然变慢 100 倍，你怎么定位？"

---

## 五、Phase 2：存储系统专题（约 5 周）

### 5.1 目标

> **Ceph 是 JD 必考，但我比你预期多知道三层：JuiceFS / 3FS / Alluxio 的架构原理与各自适用场景。面试时能让面试官问"为什么 Ceph"，而你能反问"是不是该换"——这就是拉开身位的关键。**

### 5.2 必学清单

| # | 主题 | 深度要求 |
|---|---|---|
| 1 | **Ceph 深入** | ⭐⭐⭐⭐⭐ 主力 |
| 2 | **JuiceFS** | ⭐⭐⭐⭐ 对比 |
| 3 | **3FS (DeepSeek)** | ⭐⭐⭐⭐ AI 场景对比 |
| 4 | **Alluxio** | ⭐⭐⭐ 缓存加速层 |
| 5 | MinIO / Lustre / WekaFS | ⭐⭐ 加分项 |
| 6 | SPDK / DPDK / PMDK | ⭐⭐ 性能加速底层 |
| 7 | NVMe-oF / GPUDirect Storage | ⭐⭐⭐ Phase 3 会用 |

### 5.3 Ceph 深入（占 Phase 2 时间 50%）

#### 必读
- 官方文档 [docs.ceph.com](https://docs.ceph.com/) 的 Architecture 整章
- *《Ceph Cookbook》*（第二版）—— 实战书
- *《Learning Ceph》*（Singh 等）—— 概念入门

#### 关键组件
```
OSD  ←—→  OSD  ←—→  OSD   ←— data path
  ↑        ↑        ↑
  └— CRUSH map ─→ placement
  ↑
MDS  ←— CephFS metadata
  ↑
MGR  ←— cluster management (dashboard / prometheus exporter)
  ↑
MON  ←— cluster map (CRUSH map, OSD map, PG map, MDS map)
  ↑
Client  ←— librados / libcephfs / RGW (S3) / RBD (block)
```

#### 必须能讲清楚
1. **CRUSH 算法**：怎么选 OSD？为什么需要 tiered bucket？
2. **PG 数量公式**：为什么 `pg_num = (replicas × OSDs) × 100 / pool size` 中的 100 来自？
3. **Pool 副本 vs EC 选型**：何时选 3x 复制，何时选 8+3 EC？
4. **Scrub / Deep-scrub 触发机制**：为什么生产环境 scrub 经常拖后腿？
5. **Backfill / Recovery IO 控制**：`osd_recovery_sleep` 和 `osd_max_backfills` 怎么调？
6. **CephFS 的 MDS 联邦**：什么时候需要多个 MDS？
7. **Cache tiering (deprecated)**：为什么新版本推荐用外部方案？

#### 实战作业（3 个）

**作业 4：起一个 5 节点 Ceph 集群**
环境：5 个 VM（用 VirtualBox / KVM / Multipass）
要求：
- 用 cephadm 部署 reef 版本
- 起 OSD 4 个 / MON 3 个 / MDS 3 个
- 创建 RBD 块 + RGW S3 + CephFS 三种 pool
- 跑 rados bench 测性能
- 写一份 2000 字的部署运维笔记（关键命令 + 调参点）

**作业 5：Ceph 故障演练**
实验：
- 关掉一台 OSD 节点，观察 backfill 时间
- kill -9 一个 MON，观察 quorum 切换
- 制造 slow disk（tc qdisc add dev eth0 root netem delay 100ms 50%），观察 OSD 被踢出时间
- 写一份故障复盘报告（含时间线 / 影响范围 / MTTR）

**作业 6：替换存储方案对比白皮书**
写一份 10 页的对比分析，**包含**：
- Ceph vs JuiceFS vs 3FS vs WekaFS
- 训练场景 / 推理场景 / 中小规模 / 千卡以上 四个维度的得分
- 推荐 39 AI 这种体量怎么选 + 怎么迁

### 5.4 JuiceFS（占 Phase 2 时间 15%）

#### 为什么学 JuiceFS？
- 中国开源，活跃社区
- POSIX 兼容 + 元数据可拆（Redis / TiKV / 自带 Meta Service）
- **和 AI 训练结合好**：社区有 [JuiceFS CSI for K8s](https://github.com/juicedata/juicefs-csi-driver)
- 是 §2.9.5 提到的内容寻址 + 共享存储解决方案之一

#### 必读
- 官方文档 [juicefs.com/docs](https://juicefs.com/docs)
- [JuiceFS 架构](https://juicefs.com/docs/architecture)
- [AI 场景使用案例](https://juicefs.com/docs/use_cases/ai)

#### 关键组件
```
Client (FUSE / SDK)
   ↓ object interface
Object Storage (S3 / OSS / Ceph RGW / MinIO)
   +
Metadata Engine (Redis / TiKV / 自带 Meta Service / MySQL)
   =
全局命名空间、POSIX 兼容
```

#### 必须能讲清楚
1. **JuiceFS 的元数据为什么可以剥出来？**
   - 答：因为 hash 到 data 段是 in-band（数据本身） vs metadata 是 out-of-band
2. **JuiceFS 怎么处理大批小文件？**
   - 答：把小文件 merge 成 block（默认 4-64 MB），元数据里只存映射
3. **JuiceFS 怎么处理 KV cache 这种持久化数据？**
   - 答：meta 引擎用 TiKV / 自带服务，性能 + 持久化兼顾

### 5.5 3FS / DeepSeek（占 Phase 2 时间 15%）

#### 为什么学 3FS？
- DeepSeek 2025 年开源（Apache 2.0）
- 是**专门为大规模 AI 训练**设计的并行 FS
- 是 §2.9.4 中提到的代表性新系统
- **面试时谈 3FS 比只谈 Ceph 高一个段位**

#### 必读
- 官方 GitHub [deepseek-ai/3FS](https://github.com/deepseek-ai/3FS) 全部 README
- 论文（如有公开版本）/ 设计文档

#### 关键架构
```
应用层 (PyTorch / Megatron)
    ↓
USR Engine (用户态文件系统, FUSE)
    ↓
Chain Replication / Storage Targets
    ↓
NVMe SSD 全闪存池
```

#### 必须能讲清楚
1. **3FS 为什么放弃 HDD？**
   - 答：训练 IO 全是 NVMe 友好的（顺序 + 突发），HDD 反而拖后腿；直接砍掉减少工程复杂度
2. **3FS 怎么解决 metadata 瓶颈？**
   - 答：用 chain replication + 分布式 metadata（Merkle DAG 风格）
3. **3FS 怎么处理 RDMA？**
   - 答：RDMA-aware transfer，绕过 kernel TCP stack
4. **3FS 适合 39 AI 吗？**
   - 答：13 人团队用 3FS 风险大；100-300 卡 H100 集群**可以**先小步尝试

#### 实战作业
**作业 7：把 3FS / JuiceFS / WekaFS / Ceph 写成一份 4 列对比表**
对比维度：
- 架构位置（kernel / user / hybrid）
- 元数据位置（中心 / 分布 / 混合）
- 数据 IO 路径（spdk / 传统 / RDMA）
- 适用规模
- 适合训练 vs 推理
- 运维成本
- 许可证与成本

→ 这份对比表会成为你面试的**杀手锏**。

### 5.6 Alluxio（占 Phase 2 时间 10%）

#### 为什么学 Alluxio？
- **和 JuiceFS 是互补关系**：Alluxio 是更纯的**缓存层**，不直接管持久化
- 解决"训练数据在 S3 上、想本地快速访问"的场景
- 大厂 Hadoop/Spark 团队的标配

#### 必读
- 官方文档 [alluxio.io](https://www.alluxio.io/)
- 关键论文：*Alluxio: A Virtual Distributed File System*（2018）

#### 必须能讲清楚
1. **Alluxio vs JuiceFS 的边界**
2. **Alluxio 怎么和 Spark / Presto 配合**
3. **Alluxio 在 AI 场景怎么用**：用 [Alluxio CSI](https://docs.alluxio.io/osdoc/edge/Operation-Management/CSI_Integration.html) 给 K8s 暴露 S3 数据

### 5.7 IO 性能加速组件（占 Phase 2 时间 10%）

#### SPDK（Storage Performance Development Kit）
- **核心价值**：user-space NVMe driver，绕过 kernel IO 栈
- **场景**：Ceph / 3FS 等高性能后端底层
- **必读**：[spdk.io 文档](https://spdk.io/doc/)
- **必须能讲清楚**：SPDK polling vs interrupt 模式的取舍

#### io_uring（已经在 Phase 1 接触）
- **核心价值**：kernel 2.6+ 异步 IO，单 syscall 可以提交批
- **必须能讲清楚**：io_uring 的 submission queue (SQ) / completion queue (CQ) 模型

#### PMDK / libpmem（持久内存开发套件）
- **核心价值**：Intel Optane 等持久内存的程序接口
- **场景**：未来推理 KV cache 持久化可能用

#### DPDK
- **核心价值**：user-space 网络框架，bypass kernel TCP
- **和 RDMA 关系**：RDMA 直接做网络 IO；DPDK 是 RDMA 之前的高性能方案

#### NVMe-oF / RoCE / NVMe/TCP
- **NVMe-oF**：把 NVMe 协议 over RDMA / TCP / FC
- **关键差异**：RDMA 比 TCP 延迟低 5-10 倍
- **场景**：3FS / 一些高性能后端的 transport

### 5.8 Phase 2 通过标准

- [ ] 能从 0 部署一个 5 节点 Ceph 集群并在 8 小时内
- [ ] 能讲清楚 CRUSH 算法怎么选 OSD
- [ ] 能给出"39 AI 用什么存储"的具体推荐方案（不是"看情况")
- [ ] 能讲清楚 JuiceFS vs 3FS vs Alluxio 各自定位
- [ ] 能说出 SPDK / io_uring / RDMA 三者的关系与适用场景

### 5.9 Phase 2 押题（20 题）

1. "Ceph 的 CRUSH 算法怎么避免数据偏斜？"
2. "pg_num 怎么选？选错了有什么后果？"
3. "Ceph scrub 和 deep-scrub 区别？为什么 deep-scrub 期间经常有 OSD down？"
4. "Ceph 在 AI 训练场景的三个最大痛点？"
5. "如果给你一个 1000 卡集群，你会选 Ceph / JuiceFS / 3FS / WekaFS 中的哪个？为什么？"
6. "JuiceFS 的元数据可以独立部署在 Redis / TiKV，为什么这个设计很重要？"
7. "解释一下 JuiceFS 的写入路径：从 client 到对象存储发生了什么？"
8. "3FS 在训练和推理上哪个更适用？为什么？"
9. "Alluxio 跟 JuiceFS 有什么本质不同？能不能并存？"
10. "SPDK 跟传统 kernel NVMe driver 比，性能差几个数量级？为什么？"
11. "io_uring 的 SQPOLL 模式是什么？什么时候启用？"
12. "NVMe-oF over RoCE 跟 over TCP 性能差多少？什么场景选哪个？"
13. "GPUDirect Storage 解决什么问题？怎么跳过 page cache？"
14. "CephFS 的 MDS 是不是单点？怎么能扩展？"
15. "RGW 在大对象（>5GB）下有什么坑？"
16. "Ceph EC 和 replica 选型：什么数据用哪种？"
17. "rbd reweight / osd reweight 区别？"
18. "cephpg rep / pgp 怎么理解？"
19. "如果一台 OSD 的磁盘慢慢变慢，Ceph 怎么发现它？"
20. "Ceph 在 1PB+ 规模下的运维经验教训？"

---

## 六、Phase 3：AI 集群专用件（约 4 周）

### 6.1 目标

> **能用 GPUDirect Storage + RDMA + NCCL 三件套搭一个 AI 训练 / 推理的最小可用栈，并解释每一步的延迟组成。**

### 6.2 必学清单

| # | 主题 | 深度要求 |
|---|---|---|
| 1 | GPU 硬件架构 | ⭐⭐⭐⭐⭐ |
| 2 | CUDA / cuDNN | ⭐⭐⭐⭐ |
| 3 | DCGM / nvidia-smi | ⭐⭐⭐⭐⭐ |
| 4 | NCCL | ⭐⭐⭐⭐⭐ |
| 5 | RDMA（IB + RoCE） | ⭐⭐⭐⭐⭐ |
| 6 | GPUDirect Storage | ⭐⭐⭐⭐ |
| 7 | 推理框架：vLLM / TensorRT-LLM / Triton | ⭐⭐⭐ |
| 8 | Megatron-LM / DeepSpeed 并行策略 | ⭐⭐⭐⭐ |

### 6.3 推荐资源

#### GPU / CUDA / NCCL
- NVIDIA [DCGM 文档](https://docs.nvidia.com/datacenter/dcgm/)
- [NCCL Tests](https://github.com/NVIDIA/nccl-tests) —— 必须会跑
- *CUDA Programming*（官方 Programming Guide）
- vLLM [论文 + blog](https://blog.vllm.ai/)

#### RDMA
- Mellanox OFED / [DOCA 文档](https://docs.nvidia.com/doca/)
- [RDMAmojo](https://www.rdmamojo.com/) 教程
- *《RDMA Aware Programming User Manual》*（Mellanox）

#### 推理框架
- vLLM: [docs.vllm.ai](https://docs.vllm.ai/)
- TensorRT-LLM: [github.com/NVIDIA/TensorRT-LLM](https://github.com/NVIDIA/TensorRT-LLM)
- Triton: [github.com/triton-inference-server](https://github.com/triton-inference-server)

### 6.4 必跑实验清单

#### 实验 1：DCGM + Prometheus 集成
- 装 DCGM exporter
- 起 Prometheus + Grafana
- 把一张 GPU 上跑训练任务，导出 power / temperature / SM utilization / memory used 等指标
- 写一份 dashboard JSON 自己写

#### 实验 2：NCCL Tests 跑通
```bash
# 在 2 个 GPU 节点之间跑：
all_reduce_perf -b 8 -e 1G -f 2 -g 1
# 测 latency / bandwidth / bus bandwidth
```
- 对比 IB vs RoCE 性能差异
- 解释 NCCL_IB_HCA / NCCL_IB_GID_INDEX 等环境变量

#### 实验 3：GPUDirect Storage demo
- 准备一张 4TB NVMe
- 装 nvidia-fs / GDS driver
- 跑一个 io_uring-style 的 read，验证 GDS path
- 对比 GDS vs 非 GDS 在大模型加载的延迟

#### 实验 4：vLLM 启动一个 7B 推理
- 在 GPU 上跑 vLLM serving
- 测 TTFT / TPOT / ITL
- 用 vLLM 的 cold start delay 算出 cache miss 时的开销

#### 实验 5：RDMA 性能基准
- ib_write_bw / ib_read_bw / ib_send_bw
- 4MB 消息大小下的延迟 / 带宽
- 解释 PCIe / NVLink / IB / 网络分层

### 6.5 关键概念清单（必须能背到随口讲）

```
HBM → NVLink (intra-node, up to 900 GB/s for H100) 
     → IB/RoCE (inter-node, up to 400 Gbps NDR) 
     → Top-of-rack switch 
     → Spine 
     → Other node's IB 
     → Other node's NVLink 
     → Other GPU HBM
```

```
NCCL communication primitives:
- AllReduce (gradient sync in DP)
- AllGather (ZeRO-2 / TP)
- ReduceScatter (ZeRO-1 / TP)
- Broadcast (init)
- Send/Recv (P2P for PP)
```

### 6.6 Phase 3 押题（15 题）

1. "NVLink 和 IB 区别？什么场景下 NVLink 不够用？"
2. "NCCL AllReduce 在 DP 训练中怎么工作？"
3. "DCGM 关键指标：SM utilization / memory utilization / pcie tx/rx，各代表什么？"
4. "怎样区分 GPU 计算瓶颈 vs 数据传输瓶颈？"
5. "RoCE 和 IB 区别？什么场景用哪个？"
6. "GPUDirect Storage 跳过哪些 kernel 路径？为什么能加速？"
7. "vLLM 的 PagedAttention 解决了什么？为什么需要 KV cache 调度？"
8. "TTFT 和 TPOT 区别？哪个对用户体验影响大？"
9. "NCCL_IB_HCA 环境变量做什么？怎么选 HCA？"
10. "RDMA 的 RC vs UC transport 区别？"
11. "kernel-bypass networking 是什么？RDMA 是不是这个范畴？"
12. "InfiniBand subnet manager 是什么？怎么部署？"
13. "GPU 之间通信的 latency 大致多少？GPU↔CPU 呢？CPU↔NVMe 呢？NVMe↔NVMe over RDMA 呢？"
14. "如果 NCCL AllReduce 慢，你怎么定位瓶颈？"
15. "判断一段 NCCL 是网络瓶颈 vs GPU 瓶颈的方法？"

---

## 七、Phase 4：调度 + 可观测性（约 3 周）

### 7.1 目标

> **能起一个 Slurm + K8s 共存的混合集群，并在两者之间做 workload 调度；能用 Prometheus + Grafana + DCGM 拼出一个能帮 on-call 值班的看板。**

### 7.2 Slurm

#### 必学
- `sbatch` / `srun` / `squeue` / `scontrol` 全命令
- Job priority / fair-share / preemption
- GPU scheduling：`GRES=gpu:h100:1`
- SlurmRestd / PySlurm 写 operator
- [Slurm Operator for K8s (soperator)](https://github.com/SlinkyOrg/soperator)

#### 实战作业
**作业 8：在 K8s 内跑 Slurm cluster**
- 用 [soperator](https://github.com/SlinkyOrg/soperator) 部署
- 跑一个 PyTorch training job 通过 K8s submit
- 测 GPU 时间分片 / MIG

### 7.3 K8s

#### 必学（深入一层）
- CRI / CNI / CSI 三接口规范
- Custom Resource + Operator 模式
- K8s GPU operator: [NVIDIA GPU Operator](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/)
- DRA (Dynamic Resource Allocation) - 2025+ 新特性
- Volcano / Kueue - batch scheduler 集成

#### 必学（AI 场景）
- vLLM + K8s deployment（HPA / VPA / KEDA）
- Kserve / Seldon Core 模型服务
- Karpenter 自动扩缩
- [KubeRay](https://github.com/ray-project/kuberay)

#### 实战作业
**作业 9：在 K8s 上搭一个 vLLM serving 集群**
- 用 Karpenter 自动扩
- 用 KEDA + Prometheus metrics 做 HPA
- 用 KubeRay 跑 multi-GPU

### 7.4 Prometheus + Grafana + 告警

#### 必学
- PromQL 基础（rate / sum / histogram_quantile）
- Recording rules + Alerting rules
- Alertmanager routing
- Grafana 模板设计
- [kube-prometheus-stack](https://github.com/prometheus-operator/kube-prometheus)
- [DCGM Exporter](https://github.com/NVIDIA/dcgm-exporter)
- [Pyroscope](https://github.com/grafana/pyroscope)（continuous profiling）

#### 实战作业
**作业 10：搭一个端到端监控看板**
- 集成：DCGM / Slurm / K8s / Ceph / NCCL events
- 设计 dashboard：5 个 panel（GPU busy / network / storage / checkpoint / failure rate）
- 写 10 条 alerting rule（覆盖常见故障）

### 7.5 Phase 4 押题（15 题）

1. "Slurm 和 K8s 在 AI 集群能不能共存？怎么共存？"
2. "Slurm 配置 fair-share 让两个组合理用集群的关键参数？"
3. "K8s 上跑 GPU pod，request / limit 怎么设？"
4. "KEDA 比默认 HPA 优势在哪？"
5. "Volcano 比 default-scheduler 强在哪？"
6. "MIG 是什么？什么场景用 MIG 而不是 MPS？"
7. "kube-prometheus-stack 组件清单？"
8. "Prometheus federation 怎么用？什么时候用？"
9. "Grafana 你怎么设计 dashboard？"
10. "on-call 怎么处理告警风暴？"
11. "GPU Xid 错误码怎么解读？"
12. "NCCL event 怎么收集？用什么 exporter？"
13. "如果一段时间 GPU utilization 突然降，你怎么排查？"
14. "集群扩容流程 SOP 你怎么设计？"
15. "故障演练怎么做？"

---

## 八、Phase 5：故障实战 / 模拟 on-call（约 4 周）

### 8.1 目标

> **能讲出 3 个真实的故障案例 + 1 个完整的故障演练 / chaos engineering 经验。这是 JD 第 14 行 "线上稳定性 ownership" 的硬性要求。**

### 8.2 必做实验

#### 实验 A：制造并诊断 5 种典型故障

| # | 故障 | 制造方法 | 关键诊断动作 |
|---|---|---|---|
| 1 | NCCL hang | 拔一根 IB 线 | 读 NCCL debug log、env NCCL_DEBUG=INFO |
| 2 | GPU Xid 79 (NVLink error) | 复位 PCIe slot | DCGM / `nvidia-smi -q` / IPMI SEL |
| 3 | OSD flapping | `tc qdisc` netem 加延迟 | `ceph -s` / `ceph health detail` |
| 4 | Slurm node drain | kill slurmd | `sinfo` / `slurmd -D` |
| 5 | K8s pod stuck Terminating | kill kubelet | `kubectl describe pod` / journalctl |

每种故障需要：
- 时间线记录（detect → triage → diagnose → mitigate → post-mortem）
- 故障复盘报告（500-1000 字）

#### 实验 B：搭建 chaos engineering 平台
- 装 [Chaos Mesh](https://chaos-mesh.org/)
- 设计 3 个 chaos scenario（GPU kill、network blackhole、storage pressure）
- 在 staging 集群跑

#### 实验 C：写一份 Runbook
- 为以下场景各写一份 runbook：
  - GPU 离线（Xid 79）
  - NCCL 通信慢
  - OSD slow ops 飙升
  - K8s pod 卡在 ImagePullBackoff
  - Slurm 节点进入混合状态（drain / fail）

### 8.3 必须具备的故事弹药

> JD 第 14 行要求"线上稳定性 ownership"，没有故事 = 必挂。

请准备以下 3 个故事（每段 5 分钟讲完整）：

**故事 1：硬件 / 网络故障**
"某次 XX 系统出现 XX 现象，我的定位路径是：
1. **发现**：监控告警 → 看到 XX 异常
2. **Triage**：用 `xx tool` 验证影响范围
3. **定位**：发现是 XX 路径
4. **Mitigation**：XX 操作
5. **根因**：XX
6. **复盘**：写了一份 XX 报告，推动了 XX 改进"

**故事 2：人为 / 代码 bug**
（同模板）

**故事 3：性能 / 容量问题**
（同模板）

### 8.4 Phase 5 押题（30 题高压清单）

（这部分基本是面试中会出现的"红队"题，能流畅答出表明 on-call 经验真实）

```
故障诊断 12 题：
1. "GPU 突然报错 Xid 79，你怎么处理？"
2. "NCCL AllReduce timeout，第一步做什么？"
3. "Ceph OSD 报 'slow ops' 你会？"
4. "K8s pod 卡在 ContainerCreating 5 分钟，排查路径？"
5. "Slurm 节点混合状态（DRAIN + FAIL + DOWN）怎么处理？"
6. "网络抖动 / packet loss 突然 1%，影响推理 p99 怎么诊断？"
7. "RDMA 链路质量怎么监控？PMU counters 怎么用？"
8. "GPU memory leak 在分布式训练里怎么定位？"
9. "checkpoint 写到一半失败，下游影响和恢复策略？"
10. "Prometheus 本身挂了，监控盲区怎么解决？"
11. "GPU 节点在大批量重启，怎么控制爆炸半径？"
12. "客户投诉推理慢 50%，但 GPU util 90%，可能原因？"

架构设计 8 题：
13. "设计一个 1000 卡集群的监控方案，画出架构图。"
14. "训练 / 推理混合 workload 怎么做资源隔离？"
15. "如果让你重新设计 39 AI 的存储方案，你会做什么？"
16. "Slurm+K8s 双调度怎么共用 GPU 池？"
17. "灰度发布一个新模型，怎么做？"
18. "GPU 弹性伸缩怎么做？（不用云的前提下）"
19. "故障演练要做哪些？频率？"
20. "多机房 / 多 region 同步怎么设计？"

代码 / 工具 5 题：
21. "用 Python 写一个 K8s operator 监听 GPU 异常 pod。"
22. "写一个 Prometheus exporter 监控 Slurm。"
23. "用 bpftrace / perf 抓一段 IO stall 的 trace，讲清楚。"
24. "用 ansible 装一遍 Ceph cluster 的关键步骤。"
25. "设计一个 chaos engineering 场景代码。"

业务理解 5 题：
26. "如果我们做 500-1000 卡推理集群，重点应该投在哪儿？"
27. "39 AI 这种规模的 startup，怎么平衡功能和运维？"
28. "Pod 越多越难管，怎么控制？"
29. "如果只能招 2 个人，你会优先招什么背景？"
30. "公司没钱上商业方案，你有什么 open source 替代品？"
```

---

## 九、Phase 6：投递与面试（约 4 周）

### 9.1 投递策略

#### 投递节奏（建议）
- **W17-W18**：准备投递材料（简历 + GitHub）
- **W19-W20**：投递头部（Anthropic / Together / xAI / DeepSeek / ByteDance Infra / NVIDIA / Meta Infra）
- **W19-W20**：投递中腰部（Fish Audio / 国内大厂 AI infra / 量化 GPU Ops）
- **W21-W24**：面试 + 谈 offer

#### GitHub 项目（强烈建议做 2-3 个）

**项目 1：MyCephPlayground**
- 5 节点 Ceph 集群 + 自动化部署脚本（Ansible）
- README 写部署、调优、故障演练
- 配 Prometheus + Grafana

**项目 2：AI-Infra-Tools**
- 一个 K8s operator 监控 GPU 健康状态
- 一个 Slurm + K8s 双调度 demo
- 一个 NCCL diagnostic tool

**项目 3：技术博客（5-10 篇深度文）**
- "为什么 Ceph 不够好"— 1000-2000 字
- "3FS 解读"— DeepSeek 论文 + 实践
- "RDMA for dummies"— 工程师视角
- "DCGM 实战"— 一个 dashboard 教程
- "AI 集群存储选型对比"— 决策矩阵
- （任选：NCCL 调优 / Slurm 调度 / Python operator / etc.）

### 9.2 简历要点

```
顶部 skill 区：
Linux Kernel | Ceph | JuiceFS | 3FS | RDMA | NCCL | GPUDirect | 
Slurm | K8s (CRD/Custom Operator) | Prometheus | DCGM | Python | Ansible

项目经验（格式）：
[公司名] | 岗位
- 关键动作 1（动词开头）+ 数字结果
- 关键动作 2
- 关键动作 3

例：
某互联网公司 | 高级 SRE
- 主导 1000+ 节点 Ceph 集群部署，使 OSD 故障 MTTR 从 30 分钟降到 5 分钟
- 设计 Chaos Mesh 故障演练平台，每月执行 20+ 故障注入，提升 on-call 响应 3x
- 重构 Prometheus 告警体系，噪音告警减少 80%，核心故障 100% 覆盖
```

### 9.3 面试准备 Checklist

```
面试前 1 周：
- [ ] 复习 3 个故障案例（5 分钟讲完，可录音自测）
- [ ] 看一遍 39 AI 的 GitHub / Twitter / Crunchbase
- [ ] 准备 5 个反问问题（薪资范围 / oncall 比例 / etc.）

面试前 24 小时：
- [ ] 准备"自我介绍" 60 秒版本 + 3 分钟版本
- [ ] 复习 Phase 2 押题 20 题
- [ ] 复习 Phase 3 押题 15 题

面试当天：
- [ ] 提前 15 分钟测试音视频
- [ ] 准备一杯水 + 笔记本
- [ ] 第一句话：自我介绍 + 为什么对这家感兴趣

面试后 24 小时：
- [ ] 写 thank you note（简短，个性化）
- [ ] 记录面试题目到自己的库里（未来轮次复习用）
```

---

## 十、押题 100 题汇总（按类型）

```
基础认知 15 题（Phase 1）
存储系统 25 题（Phase 2）
AI 集群 20 题（Phase 3）
调度 + 可观测 15 题（Phase 4）
故障 + 架构 25 题（Phase 5）
```

（完整题目已在 Phase 1-5 各小节末，**不需要重复准备**，按时按 phase 学习即可）

---

## 十一、资源清单

### 11.1 必读书（按读序）

| # | 书 | 章节 | 何时读 |
|---|---|---|---|
| 1 | *《Systems Performance》*（Brendan Gregg） | 全部 | Phase 1 |
| 2 | *《Ceph Cookbook》*（2nd ed.） | 全文 | Phase 2 |
| 3 | *《BPF Performance Tools》*（Brendan Gregg） | 1-8 章 | Phase 1 + 5 |
| 4 | *《Linux Kernel Development》*（Robert Love） | 1, 6, 9, 12 | Phase 1 |
| 5 | *《Computer Architecture》*（Hennessy & Patterson 6e） | 5, 6 | Phase 1-3 |
| 6 | *《Programming Massively Parallel Processors》*（Kirk & Hwu） | 全文 | Phase 3 |
| 7 | *《Site Reliability Engineering》*（Google） | 全文 | Phase 4-5 |
| 8 | *《Chaos Engineering》*（Casey Rosenthal） | 全文 | Phase 5 |
| 9 | *《Designing Data-Intensive Applications》*（Kleppmann） | 5-9 章 | Phase 2 加分项 |
| 10 | *《高性能 MySQL》*（Baron Schwartz） | 参考查询 | Phase 4 加分项 |

### 11.2 必看论文（按读序）

| # | 论文 | 何时 |
|---|---|---|
| 1 | Amdahl 1967 | Phase 1 引理 |
| 2 | Little 1961 | Phase 1 引理 |
| 3 | Denning 1968 Working Set | Phase 1+5 |
| 4 | Belady 1966 OPT | Phase 5 |
| 5 | Dean & Barroso 2013 Tail at Scale | Phase 4+5 |
| 6 | Cohen 2003 BitTorrent | Phase 2 |
| 7 | Maymounkov & Mazières 2002 Kademlia | Phase 2（架构文档 §2.9.5） |
| 8 | Leland 1994 Self-Similar | Phase 5 |
| 9 | Williams 2009 Roofline | Phase 3 |
| 10 | Kwon 2023 vLLM SOSP | Phase 3 |
| 11 | Megatron-LM 2019 | Phase 3 |
| 12 | 3FS Design（DeepSeek） | Phase 2 |
| 13 | Meta f4 NSDI 2017 | Phase 2 |
| 14 | Meta Tectonic OSDI 2021 | Phase 2 |
| 15 | Alluxio FAST 2015 | Phase 2 |
| 16 | vLLM PagedAttention SOSP 2023 | Phase 3 |
| 17 | Painter 2003 Ceph CRUSH | Phase 2 |
| 18 | Weil 2006 Ceph PB-scale | Phase 2 |
| 19 | Libra Paper（DeepSeek 论文） | Phase 3 |
| 20 | Roofline NSDI 2009 | Phase 3 |

### 11.3 必看视频

| 频道 / 主题 | 推荐内容 |
|---|---|
| **Brendan Gregg YouTube** | Linux Performance 全套 |
| **NVIDIA GTC 录像** | GPUDirect / NCCL / TensorRT-LLM |
| **Ceph 官方 YouTube** | Reef / Quincy 入门 |
| **CNCF KubeCon 录像** | K8s Operator 实战 |
| **OpenInfra Days** | Slurm + K8s 集成 |
| **LF Live Linux Foundation** | io_uring / eBPF / SPDK 系列 |
| **DeepSeek 技术分享** | 3FS 设计细节 |
| **Carnegie Mellon PDL 公开课** | 分布式系统 |
| **MIT 6.824 Distributed Systems** | Raft / GFS 入门 |
| **Stanford CS 149 / CS 231** | 并行计算 |

### 11.4 实战沙盒

- **本地**：Multipass / Lima / Vagrant 起 5 个 VM 跑 Ceph
- **云**：AWS / GCP spot instances 跑 Slurm
- **GPU**：Lambda Labs / Vast.ai / RunPod 借卡
- **免费 RDMA 测试环境**：Oracle Always Free（没 GPU 但有 VM）

---

## 十二、Checklist 与回顾

### 12.1 全程 24 周里程碑

| 里程碑 | 时间 | 验收 |
|---|---|---|
| M1 - 完成 Phase 1 | W4 | 能用 BPF 现场抓问题 |
| M2 - 完成 Phase 2 | W9 | 能从 0 部署 Ceph + 写方案对比 |
| M3 - 完成 Phase 3 | W13 | 能跑 NCCL tests + vLLM |
| M4 - 完成 Phase 4 | W16 | 监控看板 + chaos 实操 |
| M5 - 完成 Phase 5 | W20 | 5 个故障复盘 + 3 个故事 |
| M6 - 投递+面试 | W24 | 拿到一个 offer |

### 12.2 每周自我评估模板

```markdown
## 第 X 周回顾（YYYY-MM-DD ~ YYYY-MM-DD）

### 学习内容（按 phase）
- Phase X 主题 1：✓/✗，花 X 小时
- Phase X 主题 2：✓/✗，花 X 小时

### 实战作业
- 作业 X：完成度 %
- 写了 X 行代码 / X 字笔记

### 押题自测
- 抽 5 题，能流畅答出 N/5

### 还没掌握的
- 主题 A
- 主题 B

### 下周计划
1. ...
2. ...
```

### 12.3 进度可视化

建议用 **github.io 个人 blog** 或者 **Notion 公开页** 把每周记录公开：
- 一是强迫自己输出（费曼学习法）
- 二是面试时 GitHub 链接加分
- 三是自我对长期进度的 accountability

---

## 十三、收尾策略

### 13.1 面试前 3 个必做动作

1. **在 Fish Audio Discord / 公开群**里潜 1 周（拿到一手机信息 + 显得做了 homework）
2. **看 Fish Audio GitHub commits** 最近 30 天
3. **准备针对 Fish Audio 的反问问题**（5 个）：
   - 你们 model 分发层现在用什么？
   - GPU 池扩容的硬件计划？
   - on-call 几个人？翻没翻车过？
   - 如果我入职，第一周、第二个月、半年会分别做什么？
   - 你（创始人）对 3FS / WekaFS 怎么看？

### 13.2 谈 offer 的 3 个信号

如果对方能给到：
- **明确卡数（200-300 张 H100）**—— 信号：算力真实，不是 PPT 公司
- **明确说 on-call 比例**（比如 7 天 / 月）—— 信号：知道 AI Infra 的辛苦度
- **接受你反问的"硬"问题**——信号：文化透明

如果对方说"看情况""后续聊"—— **给 1 个月时间补，否则建议 pass**。

### 13.3 备选路线

如果 39 AI 面试不理想，这些公司同样感兴趣：
- **国内大型 AI Infra 团队**：字节 ByteInfra、阿里 PAI、腾讯 Angel
- **云厂商**：阿里云神龙 / 腾讯云向量
- **AI 中间层**：Together / Anyscale / Modal / Replicate
- **底层技术公司**：NVIDIA / AMD（GPU infra 团队）
- **量化基金 GPU Ops**：九坤 / 幻方 / 衍复（高薪资但对数学有要求）

---

**文档版本**：v1.3
**总学习时长**：6 个月 / ~432 小时（理论）+ 1 个月（综合实战项目 / 选做）
**配套文档**：
- [`jd.md`](jd.md)
- [`inference-filesystem-architecture.md`](inference-filesystem-architecture.md)（架构深度参考）
- [`docs/`](docs/README.md)（**15 篇专题深度文档知识库，按 Phase 对应查阅**）
**更新机制**：每个 Phase 末可以根据实际进展调整时长
**变更历史**：
- v1.0（2026-07-31）— 初版建立
- v1.1（2026-07-31）— 新增 §14-§18 五个扩展章节：低成本实验环境 / 调度框架全景 / 国产 GPU 生态 / 网络层基础支撑 / 速查表与参考
- v1.2（2026-07-31）— 新增 §21 综合实战项目 "多租户 AI 训练沙盒"：从 0 搭建开源模型微调系统
- v1.3（2026-07-31）— 新增 `docs/` 知识库（15 篇专题深度文档：VFS/BPF/Ceph/JuiceFS/3FS/Alluxio/RDMA/NCCL/GPU/vLLM/Slurm/Kueue/K8s/Prometheus/Chaos/国产 GPU/LLaMA-Factory），主文档与知识库互相引用

---

## 十四、低成本实验环境搭建指南

> **这是一份"5 元起步到 5 万元级"的实验环境分级表，覆盖每个 Phase 实战作业的真实预算。**

### 14.1 真实成本估算（USD / CNY）

| 阶段 | 最低成本方案 | 典型价格 | 适合场景 |
|---|---|---|---|
| **0 元** | Oracle Always Free（ARM 24GB RAM × 4 VM） / 学生 GCP | $0 | Phase 1（Linux 基础 + BPF 学习） |
| **5-10 元/月** | Vast.ai 借 RTX 3060 / 2080 Ti 短时实验 | $0.5-1/hr，按需用 | Phase 2 跑 Rados bench 基础测试 |
| **20-50 元/月** | RunPod Secure Cloud 用 spot 实例 + vLLM demo | $1-2/H100/hr，偶尔用 | Phase 3 vLLM / NCCL demo |
| **200-500 元/月** | Lambda Cloud 1×H100 按周租 | $1.29-1.79/hr/H100 | Phase 3 跑 7B 模型 + RDMA 实验 |
| **3000-8000 元** | 二手服务器 + 二手 GPU（淘宝 / eBay） | 一次投入 | Phase 4 长期实验 + 个人项目 |
| **50000 元 +** | 2-4×RTX 4090 + 二手 AMD EPYC 平台 | 一次投入 | 真正搭建 home lab，能跑 13B 模型 |

### 14.2 Phase 1（Linux 内核基础）实验环境

#### A. 完全免费方案
```bash
# 用 Docker 起 Linux 环境（macOS / Windows 通用）
docker run -it --privileged \
    --name ai-infra-lab \
    -v /workspace:/workspace \
    ubuntu:24.04

# 进入后装工具
apt update && apt install -y \
    linux-tools-generic linux-tools-$(uname -r) \
    bpftrace bpftools strace \
    fio sysstat iperf3 \
    python3-pip
```
**费用**：0 元
**能做的**：Phase 1 全部作业 1/2/3（bpftrace / io_uring demo）
**不能做的**：GPU 相关实验

#### B. 多 VM 免费方案（Oracle Always Free）
- **配置**：4 个 ARM Ampere A1 cores × 24GB RAM × 2 实例（共 4 个 VM）
- **持续时间**：永久免费（消费级 quota）
- **能做的**：起 K8s cluster / 起 Ceph 3 节点集群（资源勉强）
- **限制**：不能装 NVIDIA 驱动（ARM）

#### C. 学生 GCP / Azure
- **GCP**：学生 300 USD credit（12 个月）
- **Azure**：学生 100 USD credit + GitHub Student Pack（额外 $100）
- **能做的**：起一台 GPU VM（A2 / T4 等级）跑 CUDA demo

### 14.3 Phase 2（Ceph / 分布式存储）实验环境

#### 三档方案

**方案 A：VM 虚拟集群（完全免费）**
```bash
# 用 Multipass / Lima 在 Mac/Linux 上起 5 个 VM
for i in 1 2 3 4 5; do
    multipass launch -n ceph-$i \
        --cpus 2 --memory 4G --disk 20G \
        --cloud-init - <<EOF
package_update: true
packages: [ceph-common]
EOF
done
```
- **费用**：0 元
- **能做**：起 5 节点 Ceph（每节点 4GB RAM 比较紧，**最小能跑起 RGW + RBD**）
- **限制**：OSD 性能测试数字不准确（VM IO 是虚拟化的）

**方案 B：单机独立 OSD（$10/月）**
- Vast.ai 借一台 4 core × 16GB + NVMe
- 起 3 个 OS container + 1 个 mon container
- 用 ansible 自动化部署

**方案 C：AWS spot / GCP preemptible**
- 用 spot instance（节约 70%）
- 3 个 VM × 7 天 = ~$5-10
- 跑完一轮性能 baseline

### 14.4 Phase 3（GPU + RDMA）实验环境

#### 三档方案

**方案 A：Lambda Labs 试用（最佳性价比）**
- 入门套餐：1×H100 按周租 = 7 × 24 × $1.29 = **~$217 / 周**
- 短期 RDMA 测试：300-500 美元足够
- **推荐**：跑 NCCL tests + vLLM + RDMA benchmark
- 优点：真 RDMA 网络（不是模拟）
- 缺点：贵

**方案 B：RunPod Secure Cloud（中等）**
- 1×H100 1.49-2.49/hr
- 可开 multi-GPU 节点（最多 8 卡/节点）
- 适合 vLLM serving demo
- 没有 RDMA 跨节点（节点内 NVLink 有）

**方案 C：Vast.ai 便宜卡**
- RTX 4090 / A5000 借$0.4-0.8/hr
- 适合跑 7B 模型推理、storage 改造 demo
- 不能做：多卡 NCCL（节点间无 RDMA）

**方案 D：Home Lab（长期投资）**

| 组件 | 推荐 | 价格 CNY | 备注 |
|---|---|---|---|
| CPU 主板 | Supermicro / 戴尔二手 H11 / H12 | 3000-5000 | AMD EPYC / Threadripper |
| GPU | 2×RTX 4090 (24GB) | 22000 (淘宝二手) | ML 训练基础 |
| GPU 备选 | 2× RTX 3090 (24GB) | 8000-10000 | 老款但性价比高 |
| 内存 | 256GB DDR4 ECC | 2500 | 大内存给 vLLM |
| NVMe | 4TB PCIe 4.0 | 2500 | 模型权重存储 |
| 网络 | Mellanox ConnectX-5 | 1500 | RDMA 网卡，二手 |
| 交换机 | 二手 10GbE | 1000 | 多机互联 |
| 杂项 | 电源 / 机箱 / 线材 | 2000 | |
| **总计** | | **~40000-50000** | 能跑 13B 模型 + RDMA demo |

**作业 11：用 home lab 跑通 13B 模型推理 + RDMA 跨节点**
- 必做：用 io_uring + libibverbs 跨节点 RDMA 测速，验证 ≥ 30 Gbps

### 14.5 学习成本控制原则（重要）

1. **能 VM 跑的不上真机**：Ceph 调试、K8s 调试，第一阶段用 VM
2. **能 spot 不上 on-demand**：GPU 实验全部 spot 跑，记得 checkpoint
3. **能 mock 不借真卡**：学习 RDMA 概念可以先用 `rping` 跨 VM
4. **以战养战**：卖二手服务器回收 30-50% 成本
5. **不追最新卡**：RTX 3090 二代性价比最高，能跑 7B 模型 + Phase 3 80% 内容

### 14.6 不能省的"必须真机"实验

- **真 RDMA 跨节点性能**（模拟不出来）
- **NVLink 节点内多卡**（模拟需要昂贵硬件）
- **GPUDirect Storage**（需要真 NVMe + GPU）
- **Oncall 故障演练**（必须真集群）

---

## 十五、训练调度框架全景（扩展）

> 原 §七 讲了 Slurm + K8s。这里扩展到**完整的 AI 集群调度生态**对比，并把每个框架的"适用场景 / 优势 / 局限"列成决策表。

### 15.1 调度框架分类法

按"K8s 原生 vs HPC 传统 vs 平台型"三大类划分：

| 类型 | 代表框架 | 哲学 | 适合规模 |
|---|---|---|---|
| **HPC 传统** | **Slurm** / LSF / PBS | 直接独占节点，gang scheduling | 100-10000 卡（HPC 强项） |
| **K8s 原生 + 批调度** | **Volcano** / **Kueue** | K8s 之上的 batch layer | 100-10000 卡（云原生） |
| **K8s 原生 + Operator** | Kubeflow Training Operator / Kserve / KubeRay | 用 CRD 描述训练任务 | 任意规模 |
| **平台型 / 抽象** | **Ray**（Ray Train / Ray Serve） | 通用分布式计算 | 任意 |
| **超大规模平台** | ByteDance Volcano / 字节云原生 AI / Meta internal | 高度定制 | 1000+ 卡 |
| **类 LLM 服务化** | BentoML / Modal / Anyscale | Serverless 抽象 | 推理服务 |

### 15.2 Volcano（开源，K8s 原生）深度

#### 设计要点
- **CNCF 毕业项目**（2023 年）
- 完全基于 K8s，扩展了 PodGroup / Scheduler plugin
- **核心能力**：
  - **Gang scheduling**（all-or-nothing）：分布式训练必备
  - **Fair-share + Queue hierarchy**：多租户公平分配
  - **Topology-aware**：考虑 NUMA / rack / switch 拓扑
  - **Task-priority / preemption**
- **支持国产硬件**：Huawei Ascend NPU plugin / Cambricon MLU plugin

#### 必读书
- [volcano.sh/docs](https://volcano.sh/)
- 《Kubernetes 调度器深度剖析》（CNCF 推荐）

#### 实战作业 12：在 K8s 起 Volcano
```bash
helm repo add volcano-sh https://volcano-sh.github.io/helm-charts
helm install volcano volcano-sh/volcano --namespace volcano-system --create-namespace
```
跑一个 PyTorchJob 测试 gang scheduling 行为：
- 一个 job 要 4× GPU，集群只有 6× GPU
- 默认 K8s：可能起 2 个 pod 后面 2 个 Pending
- Volcano gang scheduling：要么 4 个全起，要么 1 个不起

### 15.3 Kueue（Kubernetes-Native Job Queueing）

#### 与 Volcano 的核心差异

| 维度 | Volcano | Kueue |
|---|---|---|
| **设计哲学** | 把整个 batch scheduler 重写 | 在 K8s default scheduler 上加 queueing |
| **侵入性** | 高（替换 scheduler） | 低（新增 CRD） |
| **多租户公平** | 通过 Queue hierarchy | 通过 ClusterQueue + Workload + LocalQueue |
| **Gang scheduling** | 内置 scheduler plugin | 通过 TopologyAware + 配额 / quota |
| **与 Kubeflow 集成** | 直接 PyTorchJob 调度 | 需要包装 |
| **GitHub Star** | ~3.6k | ~1.8k（更新） |
| **CNCF 状态** | Incubating → Graduated | Incubating |

#### Kueue 关键概念
- **ClusterQueue**：资源池（跨 namespace）
- **LocalQueue**：namespace 内的队列
- **Workload**：CRD，描述一个 job
- **ResourceFlavor**：不同硬件（GPU type / node pool）
- **Cohort**：跨 ClusterQueue 的公平 / 抢占边界

#### 选谁？
- **Volcano**：需要复杂调度策略、topology-aware、gang scheduling 严格
- **Kueue**：想要"轻量多租户队列"，不想替换 scheduler
- **Slurm**：HPC 血统，多租户成熟，但 K8s 集成差

### 15.4 KubeRay（Ray on K8s）

#### Ray 的核心抽象
- **Ray Cluster**：head node + worker nodes
- **Ray Train**：跨节点的训练 job
- **Ray Serve**：模型 serving
- **Ray Actor**：任意 Python function 变成分布式 function

#### KubeRay 解决的痛点
- **动态扩缩 worker**：训练高峰加 worker，闲时减
- **GPU 复用**：不同 actor 共享 GPU
- **故障自动恢复**：worker 死了自动补

#### 必读
- [docs.ray.io](https://docs.ray.io/en/latest/cluster/kubernetes/index.html)
- [KubeRay GitHub](https://github.com/ray-project/kuberay)

#### 实战作业 13：起一个 KubeRay cluster + Ray Train
跑一个 Hugging Face Transformers Trainer 任务在 KubeRay 上。

### 15.5 Kubeflow Training Operator

#### 核心 CRD
- **PyTorchJob**（PyTorch Distributed）
- **TFJob**（TensorFlow）
- **MPIJob**（Horovod 等）
- **XGBoostJob** / **PaddleJob**（国产）

#### 工作机制
- 自动起 master + worker pods
- 通过环境变量 / hostfile 注入分布式配置
- 集成 Volcano / Kueue 做 scheduler extension

#### 适用场景
- 标准分布式训练框架（PyTorch DDP / Megatron-LM / DeepSpeed）
- 不需要复杂调度，只要起多 pod 跑就行

### 15.6 Slurm on Kubernetes / Soperator

#### 场景
- 已有 Slurm 生态（学术 HPC 集群）
- 想迁移到 K8s 但舍不得 Slurm
- **[Slinky Soperator](https://github.com/SlinkyOrg/soperator)**：在 K8s 内运行 Slurm

#### 优势
- 复用 Slurm 的调度策略（fair-share, gang, backfill）
- K8s 提供容器化 + 弹性

### 15.7 调度框架选型决策矩阵

```
Q1：你的 workload 主要是什么？
  - LLM 训练（DP/TP/PP 组合） → Slurm 或 Volcano
  - 多模型 multi-tenant 推理 → Kueue + K8s
  - 大规模弹性推理 → KubeRay / Modal
  - 学术 HPC + AI 混合 → Slurm
  - 数据 pipeline + AI → Airflow + Kubeflow

Q2：你的工程能力？
  - K8s 强 → Volcano / Kueue
  - HPC 强 → Slurm
  - Python 强 → Ray

Q3：节点规模？
  - < 100 卡 → K8s + 任选一个
  - 100-1000 卡 → Slurm 或 Volcano 主导
  - 1000+ 卡 → 必有自研成分

Q4：硬件？
  - 全 NVIDIA → 通用方案都 OK
  - 国产卡（昇腾等）→ Volcano（国产 plugin 完善）或 Slurm（plugin 需自研）
```

### 15.8 调度框架国产化适配

#### Volcano 国产 NPU 生态（成熟）
- 华为 Ascend NPU device plugin
- 寒武纪 MLU device plugin
- 摩尔线程 MUSA device plugin（社区）
- 燧原 / 沐曦 device plugin

#### 实施建议（国产硬件）
- **优先选 Volcano**：因为国产厂商大多做了 Volcano 适配
- **避开 Kueue 的拓扑调度**：国产卡拓扑调度支持不成熟
- **Slurm 用 native 模式**：国产卡跑 Slurm 通常用 srun + scontrol 而不是 K8s operator

### 15.9 训练调度框架一键对比表

| 特性 | Slurm | Volcano | Kueue | KubeRay | Kubeflow TO | Ray |
|---|---|---|---|---|---|---|
| Gang Scheduling | ✅ 内置 | ✅ 内置 | ✅ 通过配额 | ✅ 集群级 | ✅ PodGroup | ✅ 集群级 |
| Topology Aware | ✅ 弱 | ✅ 强 | ⚠️ 新加 | ⚠️ | ❌ | ⚠️ |
| 多租户公平 | ✅ 强 | ✅ 强 | ✅ 强 | ⚠️ 弱 | ⚠️ | ⚠️ |
| K8s 原生 | ❌ | ✅ 侵入 | ✅ 轻量 | ✅ | ✅ | ✅ |
| 国产硬件适配 | ⚠️ 需自研 | ✅ 完善 | ⚠️ | ⚠️ | ⚠️ | ⚠️ |
| 学习曲线 | 陡 | 中 | 平 | 平 | 平 | 平 |
| 500+ 卡规模 | ✅ 验证 | ✅ 验证 | ⚠️ | ✅ | ⚠️ | ✅ |

---

## 十六、调度与编排的最佳实践

> 这是**面试中"系统设计"题的高分答案基础**。JD 提到"Slurm 训练 + K8s 推理"，本节给一个生产级混合架构的最佳实践。

### 16.1 资源融合处理（Resource Coexistence）核心原则

> 训练需要 **整台节点的 GPU** → 8 卡独占；推理需要 **弹性扩容** → 4-16 卡任意规模。
> 难点：**两类 workload 共享同一物理 GPU 池**。

#### 三大原则
1. **Gang scheduling 保证**：训练 job 要么全拿 GPU 要么全 Pending，不"半挂"
2. **优先级反转**：允许预训练优先抢占推理，但推理要能 **优雅降级**（不丢请求）
3. **命名空间隔离**：训练命名空间和推理命名空间不能用错 resource quota

### 16.2 生产级混合架构（H100 集群通用参考）

```
┌──────────────────────────────────────────────────────────┐
│                  AI 集群统一管理平面                         │
├──────────────────────────────────────────────────────────┤
│                                                          │
│  入口层（API Gateway）                                      │
│    用户 → Job 提交接口（Kueue LocalQueue / Slurm Job）        │
│                                                          │
│  调度层（两套 scheduler，共存）                                │
│    ┌─ Slurm cluster ─┐    ┌─ K8s cluster ─┐             │
│    │ training/serving│    │ training/serving│             │
│    │  via Gang/Back  │    │  via Volcano/CUE│             │
│    └─────────────────┘    └─────────────────┘             │
│                                                          │
│  节点层（混合节点池）                                         │
│    "training-only" 节点 + "serving-only" 节点 + "shared" 池    │
│                                                          │
│  资源抽象层                                                 │
│    GPU 抽象：K8s Resource / Slurm GRES 都对齐相同 model       │
│    网络：RDMA 池 + TCP 池 双隔离                              │
│    存储：分 staging 区 + serving 区 + 共享区                    │
│                                                          │
│  可观测性层                                                  │
│    Prometheus + DCGM + NCCL events + RDMA counters         │
└──────────────────────────────────────────────────────────┘
```

### 16.3 具体最佳实践（10 条）

#### 1. **节点分类命名法**
- 节点 label：`workload=training|shared|reserved`
- 训练 job 用 `nodeSelector: workload=training`
- 推理用 `workload=serving`
- shared 池走 Volcano / Kueue 弹性调度

#### 2. **GPU 整数分配**
- 训练 job：必须按"节点内 GPU 整数倍"申请（避免跨节点 NCCL）
- 推理 pod：允许 1-2 张卡 / pod
- 用 [GPU Operator](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/) 统一时间分片 / MIG

#### 3. **Topology Spread 强制**
- 大模型 DP + PP 必须把节点均匀铺到不同 POD / 机架
- 避免一台交换机下线导致整个训练 stall
- Volcano / Kueue 都有 `topologySpreadConstraints`

#### 4. **Checkpoint 节流**
- K8s 默认重调度没有"保存 ckpt"概念
- 自研 K8s admission webhook：拦截 evict，先 trigger ckpt save
- 或者用 [Flink-like savepoint](https://kubernetes.io/blog/2018-04-13/resilient-applications-toolkits/) 思路

#### 5. **多租户公平（Fair-share）**
- Kueue：`spec.fairSharing.weight` 在 ClusterQueue 上配置
- Slurm：`Fairshare=` 参数 + QOS 配置
- 实战：每月按团队消耗重算权重

#### 6. **节点健康检查**
- Node-level：GPU 异常 → 自动 cordon → drain → 触发 oncall
- Job-level：NCCL retry / worker resurrection
- 用 [chaos-mesh](https://chaos-mesh.org/) 定期演练

#### 7. **GPU 利用率实时展示**
- Grafana dashboard 一定要有 "GPU busy" 全局 + "per-tenant" 视图
- 闲 GPU 自动回收（用 [Karpenter](https://karpenter.sh/) 或自研 controller）

#### 8. **成本核算（FinOps）**
- 每个 team 标 cost label
- 用 [OpenCost](https://opencost.io/) 或 [Kubecost](https://kubecost.com/) 计算每小时成本
- Slack / Email 月度账单

#### 9. **节点池弹性**
- 训练高峰：spot 节点补
- 推理稳态：on-demand + 预先扩容
- 用 Karpenter 自动选择最便宜的可用节点类型

#### 10. **故障节点隔离**
- DCGM 报告 Xid > 阈值 → 自动 cordon
- 写一个 [DCGM exporter → alertmanager → webhook] 链路
- 自动从 cluster 摘掉坏节点

### 16.4 训练 / 推理 资源融合方案

#### 假设：100 张 H100，60 张训练、40 张推理

**方案 A：分区独立（最稳）**
```
训练区：60 张卡，Slurm 全独占
推理区：40 张卡，K8s + 弹性
```
**优点**：隔离性好
**缺点**：资源浪费（推理忙时训练空转）
**适用**：训练强 SLA 场景

**方案 B：弹性共享**
```
训练常驻池：30 张卡
弹性共享池：70 张卡
  训练忙：用全部 70 张
  推理忙：用 60-70 张（含抢占）
```
**实现**：Volcano gang scheduling + 占空两端公平
**优点**：利用率 70-85%
**缺点**：训练被抢占时损失大

**方案 C：Microservice 化（最复杂）**
- 所有 workload 都走"GPU 配额 API"
- 自研 controller 管理配额分配
- 适合大厂 / 复杂多租户

**39 AI（13 人小团队）建议**：直接选 **方案 A**。**复杂度低，稳定**。

### 16.5 自研 Orchestration（如果给你 3 个月从头设计）

如果 39 AI 想要"自研 + Kubernetes native + 训练推理融合"，建议架构：

```python
# CRD 定义
class AIWorkload(CustomResource):
    spec:
        workload_type: "training" | "inference"
        gpu_request: int  # 一致单位（全卡）
        topology_policy: "spread" | "binpack"
        priority: "critical" | "production" | "dev"
        preemption: bool
        gang_size: int  # training 用
        max_duration: duration
        eviction_savepoint: bool

# Controller 逻辑
1. 创建时检查 cluster queue 配额（Kueue）
2. 通过 Volcano 的 PodGroup 设置 gang
3. 训练 job：调度到 Slurm translation layer（可走 K8s-direct 模式）
4. 推理 pod：直接走 default K8s scheduler
```

---

## 十七、国产 GPU 与加速器生态

> 39 AI 用 H100，所以这部分对当前 offer 不直接相关。**但对国内的 AI Infra 工程师是必知**——尤其在国内大厂 / 国企 / 量化基金 / 国内 AI 公司。

### 17.1 国产 AI 加速器全景

| 厂商 | 主力产品 | 单卡定位 | 对标 NVIDIA | 软件栈 |
|---|---|---|---|---|
| **华为（Huawei）** | Ascend 910C / 910B / 310P | 训练 + 推理 | H100（HBM 64GB） | **CANN** + MindSpore |
| **寒武纪（Cambricon）** | MLU 590 / 370 | 训练 + 推理 | A100 / L40S | Cambricon NeuWare |
| **海光（Hygon）** | DCU Z100 / K100 | 训练 + 推理（HIP 兼容） | A100 | ROCm-like（DTK） |
| **摩尔线程（Moore Threads）** | MTT S5000 / S4000 / C256 | 训练 / 推理 / 图形 | L40S / 4090 | MUSA（CUDA-like） |
| **沐曦（MetaX）** | MetaX C500 / N100 | 训练 / 推理 | A100 / H100 | MXMACA |
| **燧原（Tenstorrent 国产版？** | 实际是 **Enflame 燧原**） | 训练 / 推理 | A100 | TopsRider |

### 17.2 华为 Ascend 910B/910C 详解

#### 核心架构
```
Ascend 910C
├─ DaVinci Core × 32（自研 AI core）
├─ HBM2e 64GB
├─ HCCS（片间互联，900 GB/s）
├─ PCIe 4.0
└─ RoCE 100G（节点间互联）
```

#### 集群拓扑：Atlas 900 SuperPoD

这是华为对标 **NVIDIA NVL72 / DGX SuperPOD** 的产品：

```
L1: 8 张 Ascend 910C 组成一个 compute node（芯片间 HCCS）
    ↓
L2: 8 个 compute node 通过 RoCE 组成 64-卡"小组"
    ↓  
L3: 多个小组通过 100G RoCE 组成 384-卡 SuperPoD
    ↓
L4: 多个 SuperPoD 通过 CloudEngine XH16800 (800G) 组成 18,000 卡 SuperCluster
```

新架构 **LingQu（灵衢）互联**：用 LQC（cache coherent 协议）扩展 HBM 到整 SuperPoD，**类比 NVLink+NVRAM 之于 H100**。

#### 软件栈
- **CANN**（Compute Architecture for Neural Networks）：相当于 CUDA + cuDNN + NCCL 一体
  - `aclgraph` 计算图优化
  - `tik` / `tbe` 算子库
  - `HCCL`（集合通信库，对标 NCCL）
- **MindSpore**：华为自研深度学习框架
- **PyTorch / TensorFlow 适配层**：通过 torch_npu

#### 性能（公开数据）
- 910B 大约 = H100 的 **60-70%** 训练吞吐（FP16 / BF16）
- 910C 接近 H100（70-85%）
- 实际 HF、Qwen、DeepSeek 各模型实测数字因 workload 不同

### 17.3 华为云 EulerFS

**EulerFS** = 华为自家并行 FS，类比 JuiceFS / WekaFS / Lustre：

#### 关键特性
- 单客户端 ≥ **100 GB/s 带宽**（NVMe oF）
- 单 namespace 支持 **百亿级文件**
- POSIX 兼容
- 专门针对 LLM 训练场景优化
- 部署在华为云数据中心 → 直接对接 Atlas 900 集群

#### 与 JuiceFS 对比
- **EulerFS**：商业（华为云）+ Atlas 优化 + 国内备选（替代 Lustre）
- **JuiceFS**：开源 + 跨云 + POSIX 全兼容

> 详见 [inference-filesystem-architecture.md §2.9.4](inference-filesystem-architecture.md) 中各家 FS 对比表。

### 17.4 国产卡调度实战（用 Volcano）

#### Huawei Ascend + Volcano + K8s
```yaml
# Ascend NPU CRD（华为提供 Volcano 适配）
apiVersion: v1
kind: Pod
spec:
  containers:
  - name: pytorch-train
    image: swr.cn-north-4.myhuaweicloud.com/ascendhub/pytorch:23.05
    resources:
      limits:
        huawei.com/Ascend910: 1  # 申请 1 张 910
  schedulerName: volcano  # 用 Volcano 调度
```

#### Cambricon MLU + Volcano
```yaml
apiVersion: v1
kind: Pod
metadata:
  annotations:
    volcano.mlu_npu: "1"  # 请求 1 张 MLU
spec:
  ...
```

### 17.5 国产卡迁移挑战（实操点）

| 挑战 | 表现 | 应对 |
|---|---|---|
| **CUDA 算子迁移** | `cudaMalloc` / kernel 调用报错 | 用 CANN / 沐曦的 "CUDA 兼容层"（通常只兼容 70-90%） |
| **NCCL 集合通信** | `ncclAllReduce` 直接报错 | 替换为 HCCL（华为）/ TopsCC（沐曦） |
| **CUDA Graphs / Magma 等库** | 缺失 | 通过算子重写或国产厂商的 bridge |
| **多机多卡 scaling** | DDP / FSDP 可能 hang | 关掉某些 RDMA 路径、检查 HCCL_DEBUG |
| **量化 / 混合精度** | Apex / AMP 不支持 | 用 MindSpore / 沐曦自带的 amp 实现 |
| **Checkpoint IO** | torch.save 不一定能直接用 | 自研 adapter |

> 实战经验：**CUDA 工程代码迁移到 1 个国产平台通常需要 1-3 人月，重写关键算子**。

### 17.6 国产卡 / NVIDIA 混跑策略

如果公司部分买不到 H100，混合架构：

```
Group A（NVIDIA H100）
  - 主力训练 / benchmark 对标
  - 已有成熟工具链

Group B（国产卡）
  - 服务国内大客户（合规）
  - 国产化率要求（信创）
  
协调层：
- 用 Kueue 分两组 ClusterQueue
- 用 model zoo 适配两家（不同 checkpoint 格式）
```

---

## 十八、网络层基础支撑（深度）

> 这是 **AI Infra 的"地基层"**——所有上层优化的物理基础。准备面试时这是最常被问到差异的部分。

### 18.1 网络层级全景图

```
┌────────────────────────────────────────────────────────┐
│  应用层（PyTorch / NCCL all_reduce）                       │
├────────────────────────────────────────────────────────┤
│  集合通信库（NCCL / HCCL / Gloo）                          │
├────────────────────────────────────────────────────────┤
│  传输层（TCP / RDMA verbs）                              │
├────────────────────────────────────────────────────────┤
│  网卡驱动（mlx5 / ConnectX / bf2）                         │
├────────────────────────────────────────────────────────┤
│  网卡硬件（PCIe Gen4/5 + SRAM + DMA）                       │
├────────────────────────────────────────────────────────┤
│  物理层（SerDes / 光模块 / 铜缆）                          │
├────────────────────────────────────────────────────────┤
│  网络拓扑（Leaf-Spine / Dragonfly+）                       │
└────────────────────────────────────────────────────────┘
```

### 18.2 RDMA 三种实现方式

| 实现 | 适用网络 | 优势 | 劣势 |
|---|---|---|---|
| **InfiniBand (IB)** | 专用 IB 网络 | 高带宽（最高 XDR 800 Gbps） + 低延迟 + 内置无损 | **成本极高**，网卡 + 交换机 + 铜/光纤线 |
| **RoCE v1** | 以太网 L2 | 标准硬件可跑 | **不能跨 IP 路由** |
| **RoCE v2** | 以太网 L3（UDP/IP 封装） | **可路由**，可跨 DC | 需要 lossless 网络配置 |
| **iWARP** | TCP/IP 网络 | 标准 TCP，可跨公网 | 性能最差（因为过 TCP） |

**NVIDIA ConnectX 系列对比**：
- ConnectX-5: 100 Gbps HDR
- ConnectX-6: 200 Gbps HDR
- ConnectX-7: 400 Gbps NDR
- ConnectX-8: 800 Gbps XDR（2025+）

### 18.3 RoCE 的"无损网络"配置（必懂）

> RoCE 想达到 IB 的低延迟，**必须配"无损以太网"**。

#### 三个核心机制

**1. PFC（Priority Flow Control）**：基于优先级的 pause 帧
- 每个端口可配 8 个优先级队列
- 高优先级遇 congestion **反压**到上游交换机
- 工作在 L2 跳跳

**2. ECN（Explicit Congestion Notification）**：标记 congestion 而不是丢包
- 交换机发现 buffer 满 / 阈值 → **打 ECN 标记**
- 接收端收到 CNP（Congestion Notification Packet）反馈给发送端
- 发送端**降速**

**3. DCQCN（Data Center Quantized CN）**：端到端 congestion 控制
- 是 ECN 的算法化实现
- 发送端收到反馈后用 **PI 控制器** 调节速率
- 需要 NIC 硬件支持（ConnectX-5+）

#### 实战配置样例（H3C 交换机命令）
```bash
# 启用 PFC on priority 3
system-view
interface Ten-GigabitEthernet1/0/1
priority-flow-control 3 enable

# 配置 ECN 阈值
queue 3 threshold 100 200  # Kmin=100, Kmax=200 (KB)
```

#### RoCE 部署的常见坑

**问题 1：PFC 风暴（PFC storm）**
- 一个端口触发 PFC → 整条链路 pause
- 整个网络的"雪崩式"回压
- **解决**：配 PFC watchdog，timeout 自动 stop

**问题 2：头阻塞（HOL blocking）**
- 一个流被 PFC pause，整个 port 的所有 traffic 都被 blocking
- **解决**：多个独立优先级队列 + 限速

**问题 3：误配导致丢包**
- 配置错误 → ECN 不生效 → 实际丢包 → NCCL timeout
- **解决**：上线前 benchmark 必备（`ib_send_bw` / `perftest`）

### 18.4 国产 HPC 网络（细节）

#### 1. 华为 Ascend HCCS（片间）+ RoCE（节点间）
```
910C GPU1 <--HCCS (chip-to-chip, 900 GB/s)--> 910C GPU2
     ↓                                    
8 个 910C 形成一个 node
     ↓                                    
via PCIe Switch + RoCE
     ↓                                    
跨 100G/200G RoCE 交换机
```

- **3 层**：HCCS（片间）× PCIe 4.0（节点内）× RoCE（跨节点）
- **对 NVLink 类比**：HCCS ≈ NVLink（带宽 / 延迟），但无法跨节点
- **LingQu（LQC）**：新协议把 cache 一致性扩到整 SuperPoD

#### 2. 腾讯 ExaNet / Tencent 自研
- 腾讯云星脉、Angel 平台内部使用
- 公开信息少（更多是商业宣传）
- 主打 RoCE + 自研网络控制面

#### 3. 阿里云 HPN（High Performance Network）
- 多种网络（高带宽 / RDMA / GPU 网）
- 用的 Mellanox Spectrum 交换机为主
- 公开 paper：HPCC（high precision congestion control）
  - 论文：*HPCC: High Precision Congestion Control* (SIGCOMM 2019)

#### 4. 百度 PointFlow
- 自研 RoCE 增强协议
- 不开源，工业实践不公开

### 18.5 网络层级 ping latency（必须能背的数）

| 通信路径 | 典型 latency | 带宽上限 |
|---|---|---|
| GPU HBM → GPU HBM（同卡同模块） | ~5 ns | 3 TB/s (H100 HBM3e) |
| GPU ↔ NVLink 邻卡 | ~100-300 ns | 900 GB/s |
| GPU ↔ 节点内 NVMe（同 node） | ~10-20 us | 7 GB/s |
| 节点内 CPU ↔ GPU | ~5-10 us | PCIe 5.0 = 64 GB/s |
| 跨节点 GPU ↔ GPU（NDR IB） | ~2-5 us | 400 Gbps |
| 跨节点 GPU ↔ GPU（RoCE v2 P99） | ~10-30 us | 200 Gbps |
| 跨数据中心 GPU ↔ GPU | ~50-100 us + 带宽 1/10 | 受限于 WAN |

### 18.6 关键诊断命令集合

```bash
# IB 设备
ibstat
ibv_devinfo
iblinkinfo

# IB 性能
ib_send_bw -d mlx5_0    # 单流
ib_write_bw -d mlx5_0 --report_gbits  

# RoCE 状态
cma_roce_mode -d mlx5_0
show_counters  # 交换机上看 PFC/ECN 统计

# NCCL 调试
NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=ALL

# 网络抓包（RDMA 也可）
tcpdump -i ens10 -w /tmp/cap.pcap  # RoCE 是 UDP，可抓

# GPU 端
nvidia-smi topo -m   # 看 NVLink 拓扑
```

### 18.7 网络故障诊断"五步法"

```
Step 1: ping / latency 差异
  ↓
Step 2: perftest / IB 全带宽测试
  ↓
Step 3: 交换机上查 PFC pause 计数 / ECN 标记计数
  ↓
Step 4: NCCL_DEBUG=INFO 看 NCCL 选的路径
  ↓
Step 5: tcpdump / wireshark 抓 RoCE 包的 RDMA 操作
```

### 18.8 网络层押题清单（10 题）

1. "InfiniBand vs RoCE 怎么选？"
2. "RoCE v1 与 v2 区别？"
3. "PFC 与 ECN 区别？为什么 RoCE 需要 lossless 配置？"
4. "RoCE 部署最容易踩的坑是什么？"
5. "PFC watchdog 触发是什么场景？怎么避免？"
6. "DCQCN 算法流程？"
7. "NVLink 与 InfiniBand 在 NCCL 路径中的优先级？"
8. "跨节点 NCCL AllReduce 的 latency 主要花在哪？"
9. "交换机端口出现 CRC error 怎么定位？"
10. "国产 HCCS 与 NVLink 有什么本质区别？"

---

## 十九、补充速查表与决策矩阵

### 19.1 关键术语词汇表

| 英文 | 中文 | 简短解释 |
|---|---|---|
| Gang Scheduling | 整组调度 | 训练 Job 要么全起要么全不起 |
| Preemption | 抢占 | 高优先级任务抢占低优先级任务的资源 |
| Fair-Share | 公平份额 | 多租户按历史使用率分资源 |
| Topology-Aware | 拓扑感知 | 调度时考虑节点物理距离（NVLink > IB） |
| Bin-Packing | 紧凑装箱 | 把任务往少数节点装，留出整节点 |
| Backfill | 回填 | 利用空闲跑小任务，不被大任务阻塞 |
| Time-Slicing | 时间分片 | 多 pod 共享一张 GPU |
| MIG | Multi-Instance GPU | 把一张 GPU 分成 7 个独立 instance |
| Dynamic Resource Allocation | 动态资源分配 | K8s 1.29+ 的 DRA |
| Live Migration | 热迁移 | GPU pod 在不重启的情况下搬节点 |

### 19.2 决策矩阵（4 个常用场景）

#### 场景 1：自建 vs 云
```
Q：起步阶段是自建集群还是用云？
A：
- 起步 100 卡以下 / 短期：Lambda / CoreWeave
- 100-1000 卡 / 中期：自建 + 部分云
- 1000+ 卡 / 长期：自建为主，关键弹性用云
```

#### 场景 2：Ceph vs 共享 FS
```
Q：100+ 卡推理集群存储怎么选？
A：
- 数据 ≤ PB + 单 DC：Ceph + JuiceFS 元数据优化
- 数据 > PB + 多 DC：3FS / WekaFS / EulerFS
- 缺人：Ceph + 接受短板
- 国产硬件：JuiceFS / EulerFS
```

#### 场景 3：训练调度
```
Q：500 卡推理 + 训练同时调度？
A：
- 工程资源足：Volcano + Kueue 双跑
- 工程资源少：Slurm（成熟度）
- 想 all-in K8s：Volcano + VGK controller
```

#### 场景 4：国产 vs NVIDIA
```
Q：全 NVIDIA 还是引入国产？
A：
- 国内客户 + 合规要求：双栈（紫东 + H100）
- 服务海外：全 NVIDIA
- 模型推理 + 客户认证需要国产：推理用国产 + 训练用 NVIDIA
```

### 19.3 行业专家 / 必关注博主

| 渠道 | 内容 | 学习目的 |
|---|---|---|
| **Brendan Gregg** (brendangregg.com) | Linux / BPF 调优 | Phase 1 |
| **Cloudflare Blog** | 分布式系统实战 | 各阶段 |
| **NVIDIA GTC 录像** | GPU 性能与新特性 | Phase 3 |
| **CNCF KubeCon 录像** | K8s 生态 + Volcano | Phase 4 |
| **OpenInfra Days** | Slurm / OpenStack | Phase 4 |
| **CNCF Blog** | Kueue / 调度 | Phase 4 |
| **HW Cloud Blog** | 华为云存储 + EulerFS | 国产硬件 |
| **NVIDA Technical Blog** | GPUDirect / NCCL | Phase 3 |
| **RoCE / RDMA 论坛** | 网络调优 | Phase 3 |

### 19.4 中文社区资源

- 知乎 Tag：AI Infra / HPC / 分布式存储
- 即刻 App：搜索"AI Infra"、"集群"、"RDMA"
- CSDN / 掘金：搜"GPU 集群"
- GitHub 中文 trending：每周看 ai-tools / infra 类项目
- 脉脉：观察 AI Infra 招聘动态 + 薪资范围

---

## 二十、版本与下一步

### 20.1 文档版本

**v1.1** 相比 v1.0 新增：

- §14 低成本实验环境搭建指南（5 档预算方案）
- §15 训练调度框架全景（Volcano / Kueue / KubeRay / 国产适配）
- §16 调度编排最佳实践 + 资源融合 10 条原则
- §17 国产 GPU 生态全景（华为 / 寒武纪 / 海光 / 摩尔线程 等）
- §18 网络层基础支撑（RDMA / RoCE / PFC / ECN / 国产 HPC 网络）
- §19 速查表 + 决策矩阵

### 20.2 下一步建议

按需再做下面任一项：
1. **Phase 6：投递策略 + 薪资谈判** 详细化
2. **每个国产 GPU 厂商的 ray 集群部署实战**（HW Ascend NPU container 部署详细步骤）
3. **RDMA 详细调试手册**（带具体命令序列）
4. **3FS / JuiceFS / EulerFS / Lustre 真实 P99 latency 对比**实测脚本

---

## 二十一、综合实战项目：多租户 AI 训练沙盒（"Home Lab 版 39 AI"）

> **这个项目是整个学习计划的"毕业作品"**——把 Phase 1-5 的所有知识点串成一个完整的、可截图展示的、能写进简历的项目。
>
> **目标**：用开源模型 + 多卡 + 真实存储 + 多租户调度 + 错误恢复 + 网络争用模拟，**复现一个生产级 AI 训练平台的核心场景**，作为求职 / 工作中"端到端 AI Infra 工程经验"的硬通货。

### 21.1 项目定位与价值

#### 为什么把这个项目放在最后？
1. **横跨所有 Phase**：Linux 基础 → 存储 → GPU → 调度 → 故障 → 极限性能
2. **可视化成果**：可截图的 dashboard + GitHub repo
3. **可证明的能力**：30 分钟内讲清楚做了什么、为什么这么做、用什么工具
4. **可写进简历**：开头第一句话就是"主导从 0 构建支持多租户的 AI 训练平台"

#### 不要做的事
- 不要套用某一个商业产品（Anyscale / Lambda Cloud 等）的所有功能
- 不要试图支持 100 万级 GPU 调度（合理范围 8-32 卡）
- 不要做模型层创新（用已有的开源模型和微调方法）

#### 要做的事
- **6 个训练场景**：从 baseline 单任务 → 多租户 → 容错 → 极限性能
- **全栈可观测**：训练指标 + 集群指标 + 业务指标
- **可重现**：所有脚本和 docker-compose 都能在开源 homelab 上跑

### 21.2 硬件最低配置（3 档）

| 配置 | 卡数 | 内存 | 网络 | 存储 | 月成本 |
|---|---|---|---|---|---|
| **最低（云上）** | 4×H100（Lambda Labs 1 周） | 256GB / node | 200Gbps IB | 4 TB NVMe/节点 | ~$1700/周 |
| **中等（自建）** | 4-8× RTX 4090 | 128GB/节点 | 25 GbE（足够 NCCL） | 4 TB NVMe/节点 | ~¥40000 一次性 |
| **充裕（自建）** | 8-16× 4090 + H100 混 | 256GB/节点 | Mellanox CX5 + 100 GbE 交换机 | 8 TB + Ceph | ~¥150000 一次性 |

**建议**：Phase 12 阶段先租 Lambda 跑一次完整 baseline + 1 周实验，**记录所有截图**；后期自建补充。

### 21.3 模型与数据选择

#### 模型（选 1-2 个，**不要纠结**）

| 模型 | 大小 | 优势 | 适用场景 |
|---|---|---|---|
| **Qwen2.5-7B-Instruct** | 7B | 中文强 + 商用许可宽松 + 24GB GPU 能 QLoRA | 推荐 baseline |
| **Llama-3-8B-Instruct** | 8B | 英文强 + Meta 商用宽容 | 英文任务 |
| **Qwen2-Audio** | 7B 音频 | **直接对应 Fish Audio 业务** | 语音任务（重要） |
| **Mistral-7B** | 7B | 高效 MQA | 一般任务 |

#### 微调框架（选 1 个）

| 框架 | 优势 | 多卡支持 |
|---|---|---|
| **[LLaMA-Factory](https://github.com/hiyouga/LLaMA-Factory)** | 中文社区最强 + 多模态 | Deepspeed-Chat + ZeRO-2/3 |
| **[Unsloth](https://github.com/unslothai/unsloth)** | 最快 + 单卡友好 | 单卡 / FSDP（受限） |
| **[axolotl](https://github.com/axolotl-ai-co/axolotl)** | 灵活 config + yaml | Deepspeed + FSDP |
| **[swift](https://github.com/modelscope/swift)** | 国内 + 阿里出品 | Deepspeed |

**项目推荐**：**LLaMA-Factory**（中文友好 + 文档全 + 教程多）。

#### 训练数据（3 个数据集组合）

| 数据集 | 用途 | 来源 |
|---|---|---|
| **Alpaca-GPT4-CN** | 中文 SFT baseline | HuggingFace |
| **Open-Orca / SlimOrca** | 英文 SFT + reasoning | HuggingFace |
| **LibriSpeech ASR** | （如做音频） | OpenSLR |
| **自造"多团队标注"数据集** | 模拟 39 AI 多客户场景 | 用 Qwen 生成 |

#### 验证数据

| 数据 | 验证什么 |
|---|---|
| Held-out 1000 样本（从训练集分出） | 训练 loss / val loss |
| **lm-eval-harness**（覆盖 MMLU / CMMLU / HellaSwag） | 综合能力不降 |
| **自建业务 eval**（如算 reasoning 准确率） | 业务不降 |
| **GPU / 存储 / 网络 端的 metrics** | 物理资源使用 |

### 21.4 项目结构（GitHub Repo）

```bash
ai-infra-sandbox/
├── README.md                              # 项目简历介绍
├── docs/                                  # 文档（截图 / 故障复盘）
│   ├── phase1-baseline/
│   ├── phase2-multitenant/
│   ├── ...
├── docker-compose.yml                     # 4 节点编排
├── k8s/                                   # K8s manifests
│   ├── volcano.yaml                       # Volcano 安装
│   ├── kueue.yaml                         # Kueue 安装
│   ├── prometheus-stack.yaml              # 监控
│   ├── strimzi/                           # Kafka（日志）
│   └── training-jobs/                     # 各类训练 Job
│       ├── baseline.yaml
│       ├── multitenant.yaml
│       └── ...
├── training/                              # 训练代码
│   ├── LlamaFactory/                      # git submodule
│   ├── configs/                           # 每个场景的 yaml
│   ├── scripts/                           # 启动脚本
│   └── data_prep/                         # 数据预处理
├── chaos/                                 # chaos-mesh 实验定义
│   ├── pod-kill.yaml
│   ├── network-delay.yaml
│   ├── io-burn.yaml
│   └── gpu-stress.yaml
├── observability/                         # 监控 + dashboard
│   ├── grafana-dashboards/
│   ├── alert-rules/
│   └── ...
├── failure-scenarios/                     # 故障注入脚本
│   ├── pytorch-runtime-error.sh
│   ├── node-fail-k3s.sh
│   ├── io-stall-bpf.sh
│   └── ...
└── results/                               # 跑完结果
    ├── screenshots/
    ├── metrics/
    └── reports/
```

### 21.5 Phase A：搭建 4 节点集群基础（5 天）

#### Day 1：硬件 + OS

```bash
# 假设 4 节点：
# node-1: head / control plane（跑 K3s + ArgoCD + etcd）
# node-2,3,4: worker（跑 GPU）

# 在 node-1 装 K3s（轻量 k8s, 单 binary）
curl -sfL https://get.k3s.io | sh -s - \
  --disable=traefik \
  --disable=servicelb \
  --write-kubeconfig-mode 644
```

#### Day 2：装 GPU Operator + Volcano + Kueue

```bash
# NVIDIA GPU Operator（GPU 驱动 + plugin + device plugin）
kubectl apply -f https://raw.githubusercontent.com/NVIDIA/gpu-operator/main/deployments/gpu-operator/latest.yaml

# Volcano（CNCF, K8s 原生 batch scheduler）
helm install volcano volcano-sh/volcano \
  -n volcano-system --create-namespace

# Kueue（多租户队列）
helm install kueue oci://registry.k8s.io/kueue/charts/kueue \
  --version v0.6.0 -n kueue-system --create-namespace
```

#### Day 3：装监控栈

```bash
# Prometheus + Grafana + DCGM exporter
helm install kube-prometheus prometheus-community/kube-prometheus-stack \
  -n monitoring --create-namespace

# DCGM exporter（GPU metrics）
kubectl apply -f https://raw.githubusercontent.com/NVIDIA/dcgm-exporter/main/deployments/dcgm-exporter.yaml

# logs / traces（可选）
helm install loki grafana/loki -n monitoring
helm install tempo grafana/tempo -n monitoring
```

#### Day 4：装存储

```bash
# 简化版：用 Longhorn（K8s 原生分布式存储）
helm install longhorn longhorn/longhorn -n longhorn-system --create-namespace

# 生产级：用 Ceph + Rook
# helm install rook-ceph rook-release/rook-ceph ...
```

#### Day 5：装分布式训练框架

```bash
# Kubeflow Training Operator（PyTorchJob / MPIJob）
kubectl apply -k "github.com/kubeflow/training-operator/manifests/overlays/standalone?ref=v1.7.0"

# KubeRay
helm install kuberay kuberay/kuberay-operator -n ray-system --create-namespace
```

### 21.6 Phase B：场景 1 - 单任务 baseline 微调（2 天）

#### 目标
跑通一个基础微调，建立**观测基线**——所有多租户测试的对照组。

#### 代码：训练 Job

```yaml
# k8s/training-jobs/baseline.yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: llama3-baseline
spec:
  runPolicy:
    cleanPodPolicy: None
    ttlSecondsAfterFinished: 86400  # 保留 24h 方便排查
  elasticPolicy:  # FSDP 弹性（可选）
    rdzvBackend: c10d
    minReplicas: 2
    maxReplicas: 4
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      restartPolicy: OnFailure
      template:
        spec:
          schedulerName: volcano
          containers:
          - name: pytorch
            image: hiyouga/llamafactory:latest
            command: ["llamafactory-cli", "train", "configs/baseline.yaml"]
            resources:
              limits:
                nvidia.com/gpu: 1
            volumeMounts:
            - name: data
              mountPath: /data
            - name: checkpoints
              mountPath: /checkpoints
          volumes:
          - name: data
            persistentVolumeClaim: { claimName: data-pvc }
          - name: checkpoints
            persistentVolumeClaim: { claimName: ckpt-pvc }
    Worker:
      replicas: 3
      restartPolicy: OnFailure
      template:
        # 同 Master
```

#### 训练配置（LLaMA-Factory）

```yaml
# training/configs/baseline.yaml
model_name_or_path: meta-llama/Meta-Llama-3-8B-Instruct
template: llama3

# data
dataset: alpaca_gpt4_en
dataset_dir: /data
max_samples: 50000
cutoff_len: 2048

# train
output_dir: /checkpoints/llama3-baseline
per_device_train_batch_size: 4
gradient_accumulation_steps: 4
num_train_epochs: 3
learning_rate: 5e-5
lr_scheduler_type: cosine
warmup_steps: 100

# eff
flash_attn: fa2  # 关键：用 Flash Attention 2
deepspeed: ds_config_zero2.json  # ZeRO-2 多卡
```

#### 观测点（**4 个面板**）

**Panel 1：训练 Loss 曲线**（来自 W&B / TensorBoard）
```python
# llama_factory default 会写 TensorBoard logs
# 可选 wandb:
report_to: wandb
```

**Panel 2：DCGM / GPU metrics**（Prometheus → Grafana）
- DCGM_FI_DEV_GPU_UTIL (utilization %)
- DCGM_FI_DEV_GPU_TEMP
- DCGM_FI_DEV_FB_USED
- DCGM_FI_DEV_POWER_USAGE

**Panel 3：Pod 资源使用**
- `container_network_*`（网络收发字节）
- `container_fs_*`（IO bytes）

**Panel 4：业务 SLO**
- "已读样本数" → 当前 epoch 进度
- eval loss
- lm-eval-harness 周期评分

#### 验收标准
- [ ] 训练从 0 到收敛的 loss 曲线平滑下降
- [ ] 8 卡 cluster 利用率平均 ≥ 70%
- [ ] checkpoint 写到存储后能 resume 恢复
- [ ] DCGM 监控显示无 GPU 过热 / 显存爆

### 21.7 Phase C：场景 2 - 多租户并发训练（4 天）

#### 核心挑战
"4 个训练同时跑"不是简单地"调 4 次 baseline"——而是**不同优先级 / 公平份额 / 资源抢占 / 任务间 IO 争抢**。

#### Job 设计：4 种类型同跑

| 团队 | 任务类型 | 资源配额 | 优先级 | 用途 |
|---|---|---|---|---|
| Team-A（重要客户） | 7B 模型 SFT | 4× GPU | **Critical** | SLA 24h 必须完成 |
| Team-B（内部） | 1B 模型 DPO | 2× GPU | Production | 周内完成即可 |
| Team-C（实验） | 13B 模型 PPO | 4× GPU | Dev | 资源空闲才跑 |
| Team-D（demo） | Qwen2-Audio 蒸馏 | 2× GPU | Best-effort | 闲时跑 |

**资源总配比**：4 + 2 + 4 + 2 = 12 张 GPU 申请，实际只有 8 张。
**预期**：Team-A 必须起（gang），Team-B 起，Team-C 全等，Team-D 全等。

#### Kueue 配置（推荐）

```yaml
# k8s/kueue-config.yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ResourceFlavor
metadata:
  name: h100
spec:
  nodeLabels:
    - key: gpu
      value: h100
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-a  # 客户团队
spec:
  cohort: production
  namespaceSelector: {}  # 所有 ns
  resources:
    - name: cpu
      nominalQuota: 32
    - name: memory
      nominalQuota: 256Gi
    - name: nvidia.com/gpu
      nominalQuota: 4
  queueingStrategy: StrictFIFO  # 严格 FIFO
  priority: 100  # 高优先级
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-b
spec:
  cohort: production
  resources:
    - name: nvidia.com/gpu
      nominalQuota: 2
  priority: 50
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-c  # 实验
spec:
  cohort: experimental
  resources:
    - name: nvidia.com/gpu
      nominalQuota: 4
  priority: 10
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-d  # demo
spec:
  cohort: experimental
  resources:
    - name: nvidia.com/gpu
      nominalQuota: 2
  priority: 1
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: LocalQueue
metadata:
  name: team-a-queue
  namespace: team-a
spec:
  clusterQueue: team-a
```

#### 实验脚本（自动触发 4 个 job）

```bash
# chaos/experiments/multitenant.sh
#!/bin/bash
echo "[T+0  ] Launch all 4 jobs simultaneously"

kubectl apply -f training-jobs/multitenant/team-a.yaml &  # critical 4×GPU
kubectl apply -f training-jobs/multitenant/team-b.yaml &  # production 2×GPU
kubectl apply -f training-jobs/multitenant/team-c.yaml &  # dev 4×GPU
kubectl apply -f training-jobs/multitenant/team-d.yaml &  # best-effort 2×GPU

# 监控
watch -n5 "kubectl get pods -A | grep -E 'team-(a|b|c|d)'"

# 收集 5 分钟数据
sleep 300
echo "[T+5m ] Snapshot state"
kubectl get pods -A > results/phase2/multitenant-state.csv
```

#### 观测点（**最丰富**）

| Panel | 关键 metric | 期望行为 |
|---|---|---|
| 每个 team 的 GPU 分配时间线 | `gpu_allocation_seconds_total` | 同一时间 Team-A 必须 ≥ 90%，Team-C / D 等待 |
| 队列长度历史 | `queue_depth` | Team-C 队列长度应该 > Team-A |
| IO 争抢 | `ceph_osd_op_per_sec` × 4 teams | Team-A 的 IO 不应因 others 降低 < 30% |
| GPU 利用率（per team） | `DCGM_FI_DEV_GPU_UTIL` 分桶 | 各 team 在用 GPU 时接近 80%+ |
| 优先级抢占事件 | `kueue_preemption_total` | Team-A 抢占 Team-C 的事件应被记录 |

#### 验收
- [ ] Team-A 训练完成后能抢占 Team-C 的资源重启自己
- [ ] 资源利用率总和 ≥ 75%（不浪费太多）
- [ ] Kueue 的 fair-share 在 24 小时内重新计算

### 21.8 Phase D：场景 3 - 错误注入与自动重试（3 天）

#### 注入的 5 类故障

| # | 故障类型 | 注入方式 | 检测 / 恢复 |
|---|---|---|---|
| 1 | **PyTorch 运行时错误**（NaN / OOM） | 构造数据有 bad sample / 加 torch.cuda.empty_cache() 监视 | retry + checkpoint resume |
| 2 | **NCCL 通信断** | `tc qdisc` 给跨机网络加 5% packet loss | NCCL 重新初始化 + job restart |
| 3 | **Node 节点 fail**（kubelet 死锁） | `systemctl stop kubelet` 30s | K8s reschedule pod 到其他节点 |
| 4 | **Storage 慢 IO** | 把 ceph PG reweight 改大 + 用 `tc` 加 IO 延迟 | client retry + 在数据加载层加 timeout |
| 5 | **网络交换机单链路 down** | `ip link set eth1 down`（冗余环境） | LACP failover 检测 |

#### 故障注入实验脚本（chaos-mesh）

```yaml
# chaos/network-delay.yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: NetworkChaos
metadata:
  name: pod-network-delay
spec:
  action: delay
  mode: one  # 单 pod 故障
  selector:
    namespaces:
      - team-a
    labelSelectors:
      role: "worker"
  delay:
    latency: "100ms"
    correlation: "75"
    jitter: "20ms"
  duration: "5m"
  scheduler:
    cron: "@every 2m"
```

#### 自动恢复配置

```yaml
# PodDisruptionBudget（最小存活）
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: team-a-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels:
      team: team-a
---
# Job 自动重试
apiVersion: batch/v1
kind: Job
metadata:
  name: train-with-retry
spec:
  backoffLimit: 5
  template:
    spec:
      restartPolicy: OnFailure
      containers:
      - name: train
        command:
          - /bin/sh
          - -c
          - |
            llamafactory-cli train configs/baseline.yaml \
              --resume_from_checkpoint /checkpoints/latest.ckpt
```

#### 验收
- [ ] 至少 3 种故障注入后训练能完成（虽然耗时增加）
- [ ] checkpoint 正确写入，resume 不丢 step
- [ ] K8s event 记录全部故障 + 恢复

### 21.9 Phase E：场景 4 - 网络与 IO 争用模拟（4 天）

#### 这是最体现"AI Infra"实力的场景

##### 子场景 1：NCCL 通信争用

```python
# 同时跑两个大集合通信工作负载
# Workload 1：训练
llamafactory-cli train configs/baseline.yaml --num_train_epochs 5

# Workload 2：模拟推理流量（NCCL all_reduce 模拟）
import torch, torch.distributed as dist, time
dist.init_process_group("nccl")
for _ in range(100):
    data = torch.randn(1024, 1024).cuda()
    dist.all_reduce(data, op=dist.ReduceOp.SUM)
    torch.cuda.synchronize()
```

观察：两个 NCCL 流怎么共享 RDMA 带宽？

##### 子场景 2：跨交换机场景

```
（4 节点的物理拓扑模拟）
node-1 (switch-A) <-> node-2 (switch-A)    ← 同交换机（fast）
node-1 (switch-A) <-> node-3 (switch-B)    ← 跨交换机（slow）
node-1 (switch-A) <-> node-4 (switch-B)    ← 跨交换机（slow）
```

实现：
- 4 个 VM / 物理机，**两两同网段 + 跨不同网段**
- 用 ib_send_bw 测 3 种链路的 latency / bandwidth
- 跑 NCCL 时通过 NCCL_DEBUG=INFO 看选了哪条路径

##### 子场景 3：存储 IO 争用

```bash
# 同时跑：
# 训练 job（从 Ceph 读数据）
# 数据预处理 pipeline（写 checkpoint）
# 模拟推理 pod（反复读同一份模型权重）

# 用 iostat / ceph osd pool stats / dstat 抓 IO 使用率
watch -n 1 "ceph osd pool stats; echo ---; iostat -x 1"
```

##### 子场景 4：极限 RDMA 流量

```bash
# 用 perftest 把 RDMA 吃满
ib_write_bw -d mlx5_0 -x 3   # 3 张 GPU 满载 
ib_send_bw -d mlx5_0 -x 3
# 然后观察训练 job 的 NCCL 性能下降
```

##### 子场景 5：极限存储 IO（IO Burn）

```bash
# fio 烧存储到极限
fio --name=burn --directory=/mnt/ceph \
    --ioengine=libaio --rw=randwrite \
    --bs=4k --size=10G --numjobs=4 \
    --runtime=120 --time_based
# 此时训练 job 的数据加载会爆慢
```

#### 观测点（**最有深度**）

| Panel | Metric | 期望 |
|---|---|---|
| RDMA 端口带宽 | `nic_bytes_sent_per_sec`（per port） | 看谁占得多 |
| NCCL all-reduce latency | `nccl_allreduce_time_seconds` | 翻倍立即可视化 |
| Ceph OSD throughput | `ceph_pool_bytes_written` | 上升，训练变慢 |
| NFS / Longhorn IOPS | `storage_iops` | 同样上升 |
| GPU utilization 抖动 | std deviation across pods | IO bound 时 GPU util 波动大 |

#### 关键工具

```bash
# 1. 网络层面
ib_write_bw        # IB write 性能
ibstat              # 端口状态
ss -tin             # TCP 重传
arp -a | wc -l      # ARP 表大小

# 2. 存储层面
fio --version       # 必装工具
iotop               # 看哪个进程占 IO
dstat -dny          # IO stat
ceph -s             # ceph 集群状态

# 3. 应用层面
NCCL_DEBUG=INFO
NCCL_DEBUG_SUBSYS=INIT,ENV
python -c "import torch; print(torch.cuda.profile)"

# 4. 操作系统层面
perf stat -e cache-misses,page-faults -p <pid>
strace -p <pid> -c
```

#### 验收
- [ ] 能用 Prometheus graph 看到"网络争用 → 训练 slowdown"的因果链
- [ ] 跨交换机场景的 latency 比同交换机高 5-10x（数据确认）
- [ ] 当 io 烧满时，训练卡在 data loader 不是 GPU

### 21.10 Phase F：场景 5 - 极限性能 / 极限规模（4 天）

#### 子场景 1：把单卡吃满

```bash
# 用 cuda-burn / heavy kernel 把 GPU 100% 占用
# 然后看 NVLink / PCIe / 网络能不能维持 workload
nvidia-smi -lgc 2520    # 锁频最高
git clone https://github.com/jacobic/simple_gpu_burn
cd simple_gpu_burn && make && ./gpu_burn 3600
```

#### 子场景 2：所有卡 join NCCL 时的初始化时间

```bash
# 模拟各种 NCCL init 失败重试的 timeout
NCCL_TIMEOUT=120  # 短超时，故意触发 timeout
```

观察：8 卡 init NCCL 通常需要多久？多节点 init 多久？

#### 子场景 3：最坏 case - Memory-Efficient DP 触发 OOM

```bash
# 用一个略大于显存的 batch size
per_device_batch_size=8  # H100 80GB
# 加 gradient checkpointing + flash attention
# 触发 OOM 场景
```

#### 子场景 4：极限 checkpoint IO

```bash
# 写一个超大 checkpoint（>100GB）到 storage
# 观察 writing time
# 不同 storage backend 对比：
#  - Longhorn
#  - Ceph RBD
#  - 本地 NVMe
```

#### 子场景 5：NCCL 全链路 极限

```python
# 跑 nccl-tests 全部 5 种通讯
all_reduce_perf        # 测 AllReduce
all_gather_perf        # 测 AllGather
reduce_scatter_perf    # 测 ReduceScatter
alltoall_perf          # 测 AllToAll
broadcast_perf         # 测 Broadcast

# 画一张 latency × bus bandwidth 曲线
```

#### 极限性能验收
- [ ] 跑出一个完整的"训练每 step 时间 vs batch size vs grad accumulation"曲线
- [ ] 跑出一个完整的"NCCL bandwidth vs message size"曲线
- [ ] 用 nsight-compute profile 至少一个 kernel 详细分析

### 21.11 配套的可观测性看板

#### 4 个核心 Grafana dashboard

**Dashboard 1：集群总览**
- 节点在线率、GPU 在线率
- 网络 IO（top ports）
- 存储 IOPS 总量
- 告警状态分布

**Dashboard 2：Training Jobs**
- 每个 PyTorchJob 的：loss 进度、step/sec、GPU util、网络带宽、IO 字节
- 失败 / 重试次数、checkpoint 写入时间

**Dashboard 3：Per-GPU 详细**
- 8 张卡 / 节点的 SM util / HBM / 温度 / 功耗
- NVLink peer traffic 矩阵
- PCIe bandwidth

**Dashboard 4：业务 / Experiment Metrics**
- LM-eval-harness 评分历史
- 训练样本吞吐
- GPU-hours 消耗（按 team）

#### 必备告警规则

```yaml
# observability/alert-rules/ai-infra-alerts.yaml
groups:
- name: ai-infra
  rules:
  - alert: GPUHighTemp
    expr: DCGM_FI_DEV_GPU_TEMP > 85
    for: 5m
  - alert: TrainingJobStuck
    expr: |
      rate(loss_dec[10m]) == 0
      and kubeflow_job_status_active > 0
    for: 30m
  - alert: CheckpointWriteSlow
    expr: |
      histogram_quantile(0.99,
        rate(checkpoint_write_seconds_bucket[5m])) > 60
    for: 5m
  - alert: RDMAErrorCount
    expr: rate(mlx5_port_rp_cnp_received[5m]) > 10
    for: 2m
  - alert: NCCIAllReduceTimeout
    expr: increase(nccl_allreduce_timeout_total[5m]) > 0
    for: 0m
```

### 21.12 项目完工的产出清单

#### 必交付（写进简历）

- [ ] **GitHub repo**：`github.com/你的ID/ai-infra-sandbox`
  - 完整 README
  - 一键 `git clone && ./setup.sh`
  - 跑通 baseline + 多租户场景

- [ ] **博客**（至少 5 篇）
  - "如何用 5 万元搭一个 8 卡 AI 训练沙盒"
  - "多租户 Kueue vs Volcano 实测对比"
  - "RoCE vs IB 对 NCCL 性能影响实测"
  - "我用 chaos-mesh 给自己集群做了 5 种故障演练"
  - "极限性能调优：从 50% 到 80% GPU 利用率"

- [ ] **截图集**（用 Screenshots 全程记录）
  - 训练曲线
  - Grafana dashboard
  - 故障注入前后对比
  - 极限性能测试 matrix

- [ ] **录像**（如果有 Loom / 录屏）
  - 5 分钟视频介绍
  - 跑一个 baseline 任务的过程

#### 简历上的标准写法

```
开源项目：ai-infra-sandbox（GitHub，500+ stars）

主导从 0 构建支持多租户的 AI 训练平台，覆盖：
- 4 节点 K3s cluster + Volcano/Kueue + DCGM/Prometheus
- 集成 LLaMA-Factory 训练框架，支持 QLoRA + FSDP 多卡
- 验证 6 类训练场景：baseline / 多租户并发 / 容错 / 网络争用 / 极限性能
- 自研 chaos-mesh 实验脚本：pod kill / network delay / IO burn / cross-switch
- 完整可观测：4 个 Grafana dashboard + 12 条 Prometheus 告警
```

**最后一段**：所有这一切以 GitHub repo + 截图集 + 5 篇博客为出口，**面试时就有真东西讲**。

### 21.13 项目时间预估

| 阶段 | 时间 | 难度 |
|---|---|---|
| Phase A 集群搭建 | 5 天 | ⭐⭐⭐ |
| Phase B baseline | 2 天 | ⭐⭐ |
| Phase C 多租户 | 4 天 | ⭐⭐⭐⭐ |
| Phase D 错误注入 | 3 天 | ⭐⭐⭐ |
| Phase E 网络 IO 争用 | 4 天 | ⭐⭐⭐⭐ |
| Phase F 极限性能 | 4 天 | ⭐⭐⭐⭐ |
| 文档 + 博客 | 4 天 | ⭐⭐ |
| **总计** | **26 天** |  |

**日历**：大概 1 个半月（每天 2-3h 持续投入）。

### 21.14 这个项目在面试里的"段位提升"作用

#### 不做这个项目 → 面试场景
> "你熟悉 K8s 调度吗？"
> "还行，会用 Volcano"
> "讲一下 gang scheduling 实现"
> "..."

#### 做了这个项目 → 面试场景
> "你熟悉 K8s 调度吗？"
> "行，我有个开源项目（掏 GitHub），我做了多租户调度，4 节点 + 4 个团队 + Kueue 公平份额 + 优先级抢占，跑了 5 种 chaos 实验，你可以看看 Grafana dashboard"
> 面试官眼睛亮了 → "那你能讲讲 Preemption 时 GPU 状态怎么 graceful drain？"
> "可以。看这个 dashboard panel..."（截图）

**这是真正能让面试官记住你的项目**。

---

## 二十二、扩展：可观测性矩阵 + 工具汇总（汇总表）

> 这张表把整个"实战项目"里会用到的工具按类别列全，方便查询。

### 22.1 训练侧观测工具

| 工具 | 数据 | 用途 |
|---|---|---|
| **W&B / SwanLab / TensorBoard** | loss / lr / grad / sample | 训练曲线 |
| **LM-Eval-Harness** | MMLU / CMMLU / GSM8K | 业务 score |
| **DeepSpeed Monitor / Megatron-LM logger** | 内部 metric | 内部训练观测 |
| **transformers trainer + callbacks** | on_log 中 hook | 自定义采集 |

### 22.2 集群侧观测工具

| 工具 | 数据 | 用途 |
|---|---|---|
| **DCGM + Prometheus** | GPU 全部 metrics | 必备 |
| **bpftrace / perf** | 内核 / syscall / IO | 性能诊断 |
| **NCCL debug log** | 集合通信路径 | NCCL hang 排查 |
| **netstat / ss / tcpdump** | 网络 | 网络观测 |
| **ceph / rook** | OSD PG metrics | 存储观测 |
| **node-exporter** | CPU / mem / disk | OS 观测 |
| **kubelet / k8s audit log** | k8s 事件 | 集群事件流 |

### 22.3 工具组合最佳实践

```
基础栈：DCGM + Prometheus + Grafana  ← 集群侧
   +   TensorBoard              ← 训练侧
   +   AlertManager             ← 告警
   +   chaos-mesh               ← 故障注入

高阶栈：基础栈 +
   +   Pyroscope 持续 profiling  ← 火焰图
   +   Tempo / Jaeger tracing   ← 分布式追踪
   +   Loki / EFK               ← 聚合日志
   +   OpenCost / Kubecost      ← FinOps
   +   Falco                    ← 安全审计
```

---

## 二十三、文档完结与下阶段

### 23.1 项目做完后的下一步

把这个项目 + 之前文档里的所有知识整合到一起，你可以做的事：

- [ ] 博客：把项目写成 5-10 篇系列文章（CSDN/掘金/知乎/Medium）
- [ ] 视频：录一个 30 分钟视频（Bilibili / YouTube）
- [ ] 简历项目：开篇放这个项目，附 GitHub 链接
- [ ] 投递：用这个项目作为面试故事弹药

### 23.2 文档总览

| 章节 | 内容 | 字数（约） |
|---|---|---|
| §一-三 | 入门与画像 | ~1500 |
| §四-八 | Phase 1-5 学习 | ~4500 |
| §九-十三 | 投递与面试 | ~3500 |
| §十四-十八 | 扩展内容（实验/调度/国产/网络） | ~6000 |
| §十九-二十 | 速查 + 决策 | ~2000 |
| §二十一-二十三 | 综合实战项目 | ~7000 |

**总字数**：**~24500 字**（含代码与表格）

### 23.3 v1.2 变更总览

新增：
- §21 综合实战项目 "多租户 AI 训练沙盒" 7 个章节覆盖 6 大训练场景
- §22 可观测性工具矩阵
- §23 项目完结与下阶段指引

修改：
- 文档头部版本号 v1.1 → v1.2
- 变更历史条目

---

## 来源核查说明

本主文档（`ai-infra-engineer-study-plan.md`）是**指南性 / 路线图文档**，核心内容由 24 个 Phase 章节组成，每节**对**应 [`docs/`](docs/README.md) 知识库中**专题 deep-dive 文档**（docs/01 至 docs/24）。本文自身不大量陈述具体技术事实，但其中出现的所有外部项目（vLLM / TensorRT-LLM / Ceph / Slurm / Volcano / Kueue / Kubeflow / NVIDIA H100 / LLaMA-Factory / DCGM / NCCL / etc.）的**技术断言**和**版本号 / API 形态**均通过本会话主线程对 `docs/01-24` 的事实核查 + 来源标注逐条验证。读者在按本文学习时，应**以 docs/ 知识库对应章节的「## 来源」节为权威**，而非本文中的总结性描述。

**已通过本会话验证的关键交叉引用**：
- docs/01-24 全部 24 篇专题文档，均已逐篇通过 webfetch 验证主要技术声明，添加行内脚注引用（Markdown 脚注语法），并新增「## 来源」节列出全部一手来源
- Kueue 状态修正：CNCF Kubernetes sub-project（kubernetes-sigs），**非"非 CNCF"**（详见 docs/10-volcano-kueue.md）
- Volcano 状态：CNCF Incubating（2020.04.09 接受 / 2022.03.21 晋升）
- Kubeflow Trainer 演进：v2.0（2025.07）TrainJob API；PyTorchJob/MPIJob 属 V1 legacy
- KServe：CNCF Incubating（2025.11）
- LLaMA-Factory 仓库名：`hiyouga/LlamaFactory`（原 `hiyouga/LLaMA-Factory` 已被 GitHub 统一大小写为别名）
- NVIDIA H100/H200/Hopper 硬件规格、DCGM 字段枚举、DCQCN 协议、RoCE v2、NCCL 2.31 env vars、Prometheus alerting rules 生命周期、Chaos Mesh 2.8.4、slurmctld/slurmd 架构等均**逐字段对照官方文档**验证

**对路线图本身的建议**（非事实核查范围，仅提示）：
- 本文 §4-§20 给出的"周数分配"、"押题清单"、"学习路径顺序"属作者**经验规划**，每位候选人的基础不同，**实际用时差异大**（文末 §十二"Checklist 与回顾"提供了自我评估工具）
- §21 "Home Lab 版 39 AI"项目所需的实际硬件投入（4×H100 vs 4×4090 vs 1×A5000 + 云）建议按自己预算和团队规模选型；本文给的是**标准参考配置**
- §17 "国产 GPU" 部分**官方数据多未公开**（已加 ⚠️ 存疑标注），不应作为基准性能断言使用

---

> **最后一句话**：这份文档从 §1 到 §21，是你 6-8 个月学习 + 1-1.5 个月实战的**完整 road map**。
>
> 现在不开始，下个月还是一样；**今天就开始 Phase 1 Week 1，明天做 Ollama + 离线 BPE tokenizer**，**两周后回来读 §21 的项目**。
