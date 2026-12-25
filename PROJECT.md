# AI Infra 工程师面试备考项目（aiinfra）

> 从一份岗位 JD 出发，用"知识库 + 系统教材"双轨，系统性准备 AI Infrastructure Engineer（GPU 集群方向）面试的项目。

---

## 一、项目来源

这个项目的起点是一份真实的岗位需求——**39 AI（湾区 AI 原生初创公司）的 AI Infrastructure Engineer（GPU 集群方向）JD**（见 [`jd.md`](jd.md)）。

JD 的核心要求：

- 百卡以上 GPU 集群的部署与运维（训练 + 推理双 workload）
- Slurm 调度 + Kubernetes 平台，多租户隔离
- Ceph 分布式存储部署、扩容、性能调优
- RDMA（IB / RoCE）网络 + GPU 运维（DCGM、驱动 / CUDA / NCCL 版本管理）
- 自动化运维工具 + Prometheus / Grafana 监控告警体系
- 线上稳定性 ownership，主导故障应急与复盘

项目把这份 JD 拆解成**能力地图**，逐条转化学习内容——JD 里的每一项要求，都能在文档库/教材里找到对应章节。

---

## 二、项目目的

1. **系统化准备 AI Infra / GPU SRE / HPC Storage 类岗位面试**——不是零散刷题，而是按"数据通路 → 算力使用 → 故障处理"的主线建立完整知识体系；
2. **把"知识"沉淀为"可交付物"**——面试能讲清楚原理、算得出数字、排得了故障、做得出选型、讲得好故事；
3. **建立可复用的学习资产**——既是一套面试备考资料，也是实际运维 AI 集群时可查询的手册。

---

## 三、项目结构

```
aiinfra/
├── jd.md                              # 目标岗位 JD（项目的起点）
├── ai-infra-engineer-study-plan.md    # 主文档：6 个月 / 24 周学习路线图
├── inference-filesystem-architecture.md # 架构设计级文档：500-1000 卡推理集群文件系统
├── docs/                              # 知识库：24 篇专题深度文档
│   ├── 01-linux-vfs-and-io.md         #   Linux 内核 / VFS / IO 栈
│   ├── 02-bpf-and-tracing.md          #   BPF / 性能追踪
│   ├── 03-ceph-deep-dive.md           #   Ceph 深度（必考）
│   ├── 04-alternative-filesystems.md  #   JuiceFS / 3FS / Lustre 等
│   ├── 05-rdma-and-roce.md            #   RDMA / RoCE / PFC / ECN（必考）
│   ├── 06-nccl-and-collectives.md     #   NCCL / 集合通信（必考）
│   ├── 07-gpu-and-cuda.md             #   GPU / CUDA / DCGM（必考）
│   ├── 08-vllm-and-inference.md       #   vLLM / 推理
│   ├── 09-slurm-basics.md             #   Slurm（必考）
│   ├── 10-volcano-kueue.md            #   Volcano / Kueue 调度
│   ├── 11-k8s-and-crd.md              #   K8s / Operator / CRD
│   ├── 12-prometheus-monitoring.md    #   Prometheus / 监控（必考）
│   ├── 13-chaos-and-failure.md        #   混沌工程 / 故障演练（必考）
│   ├── 14-domestic-gpus.md            #   国产 GPU 生态
│   ├── 15-multitenant-training-project.md # 多租户训练沙盒项目
│   ├── 16-llamafactory-finetuning.md  #   LLaMA-Factory 微调
│   ├── 17-20-story-*.md               #   面试故事模板与范例
│   ├── 21-24-tutorial-*.md            #   4 个手把手深度教程
│   ├── diagrams/                      #   14 mermaid 源 + 17 SVG + 4 HTML 交互图
│   └── study-records/                 #   学习记录 / 勘正记录
├── AI-Infra-教材/                     # 系统教材（textbook 流水线生成）
│   ├── 00-前言.md                     #   读者入口（写给谁 / 怎么用 / 目录）
│   ├── 00-教材设计.md                 #   UbD 设计（五件套 / 章节树 / 梯度）
│   ├── 01~13-*.md                     #   13 章正文（四段式，题题可验证）
│   ├── 98-参考答案.md                 #   独立习题答案 + 验证过程
│   ├── 99-表现性任务.md               #   3 个迁移性综合任务
│   ├── 术语表.md                      #   术语 + 符号对照
│   └── AI-Infra-教材.pdf              #   全量 PDF 版
└── AGENTS.md                          # 仓库使用说明
```

---

## 四、项目过程

### 阶段一：能力地图与路线图（2026-08 初）

- 从 `jd.md` 拆解出 6 条职责 + 8 条任职要求，映射成能力点；
- 建立主文档 `ai-infra-engineer-study-plan.md`：6 个月 / 24 周，按 Phase 1-6 排列（Linux 内核 → 存储 → 网络 → GPU/推理 → 调度 → 故障 → 投递面试）；
- 明确"Ceph 主线 + 现代替代品副线"的学习策略。

### 阶段二：知识库构建（24 篇深度文档）

- 按 Phase 逐篇写 `docs/01-24`，每篇固定 8 节结构（是什么 / 为什么 / 核心原理 / 实战命令 / 常见坑 / 调试 / 面试题 / 进一步阅读）；
- 配 14 个 mermaid 源 + 17 个 SVG + 4 个交互 HTML 图，覆盖 CRUSH、NVLink、DCQCN、PagedAttention、Gang 调度、Dragonfly+ 拓扑等。

### 阶段三：事实核查与来源标注（本次会话）

对全部 24 篇知识库文档 + 2 篇根文档做了**逐篇事实核查**：

- 用 `webfetch` 逐一验证关键事实（版本号、默认值、性能数字、协议行为）；
- 为可验证的结论添加**行内脚注** `[^id]` + 文末**来源清单**（官方文档 / 论文 / 仓库为主）；
- 勘正了多处错误（如 PCIe Gen5 带宽、NCCL_NTHREADS 合法值、Kueue 的 CNCF 状态、AlertManager `match:` 废弃等）；
- 无法验证的说法标注 `⚠️ 存疑` 并说明原因；
- 关键发现：Kubeflow Trainer 已演进到 v2、KServe 已是 CNCF Incubating、Kueue 是 CNCF Kubernetes 子项目等。

### 阶段四：系统教材生成（textbook 流水线）

用 textbook-writer 流水线把知识库重排成**有主线、有梯度、可评估**的系统教材：

- **UbD 逆向设计**：先定"学生学完该带走什么"（大概念 / 持久理解 / 核心问题 / 迁移目标 / 学习目标五件套），再倒推章节树；
- **13 章正文**：从 IO 栈到面试冲刺，每章四段式（概念讲解 → 示范例题 → 引导练习 → 独立习题）；
- **题题可验证**：106 道题全部附验证（计算题用 Python 独立复算，概念题核来源），0 条"需作者确认"；
- **融合知识库图表**：把 docs/diagrams 里能用的 Mermaid 图嵌入教材对应章节；
- **输出多形态**：Markdown 教材 + 全量 PDF（457 KB）。

---

## 五、质量机制

- **来源可溯**：知识库关键结论都有脚注指向一手来源（官方文档 / 论文 / 仓库）；
- **真算验证**：教材计算题全部用与解答不同的路径复算（Python），验证代码随答案落盘；
- **梯度检查**：教材 Bloom 梯度自动检查（无单层堆积、无缺层）；
- **断点续写**：教材 `.progress.json` 支持中断续写；
- **mermaid lint**：CI 跑 `lint-mermaid.mjs` 校验所有图语法。

---

## 六、文档导航

| 想做什么 | 打开 |
|---|---|
| 按顺序系统学习 | `ai-infra-engineer-study-plan.md`（路线图） |
| 查某个技术点 | `docs/README.md`（知识库索引） |
| 像读一本书一样读 | `AI-Infra-教材/00-前言.md`（或 PDF） |
| 了解岗位要求 | `jd.md` |
| 看架构级设计 | `inference-filesystem-architecture.md` |

---

> **一句话总结**：这是一个"从一份真实 JD 出发，用知识库 + 系统教材双轨，把 AI Infra 面试需要的每一项能力都变成可验证、可复用的知识资产"的项目。
