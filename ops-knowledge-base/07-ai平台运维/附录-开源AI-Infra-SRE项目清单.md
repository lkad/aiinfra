# 附录：开源 AI Infra / SRE 项目清单

> 运维 AI 平台时的"工具箱地图"：按**运维职能**分类，每条给出项目、用途与运维价值。
> star 数经 GitHub API 实测（2026-10-17），含活跃度与许可证；⚠️ 标记为已停更/废弃项目。
> 采集方式：GitHub API 实测核验（2026-10-17）+ 行业已知官方项目交叉核对。

---

## 1. GPU 监控与集群可观测（最核心）

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **NVIDIA/DCGM** | 官方 | 数据中心 GPU 管理（指标/健康/Xid/ECC） | GPU 监控的事实标准，所有 GPU 监控的上游 |
| **NVIDIA/dcgm-exporter** | 官方 | DCGM 指标导出为 Prometheus 格式 | K8s GPU 监控标配（与 03-可观测性 衔接） |
| **wookayin/gpustat** | 4,391 | 命令行 GPU 状态（nvidia-smi 增强版） | 单机快查；`gpustat-web` 是集群 Web 版（370+） |
| **PatWie/cluster-smi** | 84（2026-06 活跃） | 整个 GPU 集群的 nvidia-smi | 多机统一视图，适合运维大屏 |
| **facebookresearch/gcm** | 240（2026-10 活跃） | GPU Cluster Monitoring（Meta 开源） | 大规模研究集群监控的参考实现 |
| **PrincetonUniversity/jobstats** | 144（2026-10 活跃） | CPU/GPU 集群的作业监控 | 作业维度监控（谁在用、用了多少） |
| **run-ai/rntop** | 85（⚠️ 2024-02 停更，慎用） | top 风格的集群 GPU 监控 | 实时排障视图 |
| **lablup/backend.ai** | 675（2026-10 活跃，LGPL-3.0） | 容器化计算集群平台 | 一站式集群管理（含资源调度+监控） |

## 2. K8s AI 调度与编排

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **volcano-sh/volcano** | 官方/CNCF | K8s 批调度（gang scheduling） | AI 训练任务"要么全起要么全不起"的标准方案（02/07 模块核心） |
| **kubernetes-sigs/kueue** | CNCF | K8s 作业队列与多租户配额 | 公平共享、quota、抢占（多租户集群必备） |
| **koordinator-sh/koordinator** | 1,763（Apache-2.0） | QoS 感知调度 + 混部 | 在线/离线混部、资源超卖（提升利用率） |
| **kai-scheduler/KAI-Scheduler** | 1,588（Apache-2.0） | K8s 原生 AI 调度器 | GPU 拓扑感知、gang scheduling 的轻量选择 |
| **kubeflow/training-operator** | 官方 | PyTorchJob/MPIJob/TFJob CRD | 分布式训练任务的 K8s 原生编排 |
| **kubernetes-retired/kube-batch** | ⚠️ 已废弃（retired，Volcano 前身） | 批调度（Volcano 前身） | 历史项目，理解 gang scheduling 演进 |
| **clearml/clearml-server** | 470 量级 | AI 工作流 CI/CD + 实验管理 | 训练实验追踪与流水线 |
| **Azure/taugrid** | 57 | 云原生 AI 基础设施平台 | 团队级 run/schedule/monitor |

## 3. GPU 共享与虚拟化（提升利用率）

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **NVIDIA/gpu-operator** | 官方 | GPU 驱动/容器运行时/设备插件自动化 | K8s GPU 节点标准部署（含 DCGM、MIG、Time-Slicing） |
| **Project-HAMi/HAMi** | 4,823（Apache-2.0，2026-10 活跃） | GPU 虚拟化与共享（原 k8s-vgpu） | 一卡多容器、显存/算力切分，推理场景提利用率 |
| **AliyunContainerService/gpushare-device-plugin** | 497（⚠️ 2023-01 停更） | GPU 共享设备插件 | 阿里开源的 GPU 共享方案 |
| **4paradigm/k8s-vgpu-scheduler** | 597（⚠️ 2024-05 停更，已被 HAMi 取代） | vGPU 调度 | 国产化 vGPU 场景 |
| **cnvrg/metagpu** | 100（⚠️ 2023-05 停更） | GPU 共享设备插件 | 轻量共享方案 |

## 4. 集合通信 / RDMA（AI 网络运维）

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **NVIDIA/nccl** | 官方 | GPU 集合通信库 | AllReduce 等通信的基准（07 模块核心） |
| **NVIDIA/nccl-tests** | 官方 | NCCL 性能测试套件 | 建性能基线、验证网络（`all_reduce_perf`） |
| **uccl-project/uccl** | 新兴 | 可扩展集合通信库（OSDI'26） | NCCL 的便携替代（跨 GPU/NIC 厂商，见 09 专题） |
| **NVIDIA/network-operator** | 官方 | K8s 网络/RDMA/GPUDirect 管理 | RDMA 训练 Pod 的网络栈（SR-IOV/RDMA-shared） |
| **linux-rdma/perftest** | 官方 | ib_write_bw 等 RDMA 测试 | 裸网卡带宽/延迟验证 |

## 5. LLM 推理运维 / AI 网关

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **vllm-project/vllm** | 头部 | LLM 推理引擎（PagedAttention） | 推理服务事实标准（07 模块） |
| **sglang-project/sglang** | 头部 | 高性能 LLM 推理 | 与 vLLM 并列的推理引擎选择 |
| **BerriAI/litellm** | 61,432（2026-10 活跃） | LLM 网关（100+ 供应商统一端点） | token 限流、多模型路由、成本治理（09-06 API 网关） |
| **theopenco/llmgateway** | 1,691（2026-10 活跃） | LLM 请求路由/管理/分析 | 多供应商治理 |
| **niklasfrick/spark-dashboard** | 136 | 实时硬件 + LLM 推理监控 | GPU/CPU/内存/推理一体化看板 |
| **azrtydxb/Fastllm-proxy** | 108 | 低开销 LLM 路由 | 高可用推理代理 |

## 6. 故障演练 / 混沌工程

| 项目 | 星标量级 | 用途 | 运维价值 |
|---|---|---|---|
| **chaos-mesh/chaos-mesh** | 7,940（Apache-2.0，2026-10 活跃） | K8s 混沌工程（网络/Pod/IO/压力） | AI 集群故障演练标准（04/07 模块） |
| **litmuschaos/litmus** | 5,730（Apache-2.0，2026-10 活跃） | K8s 混沌工程 | 另一主流选择（CNCF） |
| **krkn-chaos/krkn-operator** | 7 | 多集群混沌编排 | 多云/多集群演练 |
| **lumbrjx/obzev0** | 53 | C/Go 混沌工具 | 轻量韧性测试 |
| **alexlokshin/kube-entropy** | 36 | K8s 简单混沌工具 | 入门级演练 |

## 7. 可观测性底座（通用但 AI 必用）

| 项目 | 用途 |
|---|---|
| **prometheus/prometheus** | 指标采集与告警（03 模块） |
| **grafana/grafana** | 可视化 |
| **open-telemetry/opentelemetry-collector** | 指标/日志/链路统一采集 |
| **grafana/loki** | 日志 |
| **jaegertracing/jaeger** | 链路追踪 |

## 8. 集群/云原生基础设施

| 项目 | 星标量级 | 用途 |
|---|---|---|
| **ray-project/ray** | 44,052（Apache-2.0，2026-10 活跃） | 分布式计算框架（含 Ray Serve/训练） |
| **skypilot-org/skypilot** | 10,714（Apache-2.0，2026-10 活跃） | 多云 GPU 调度（17+ 云统一） |
| **dstackai/dstack** | 2,284（MPL-2.0，2026-10 活跃） | GPU 编排（云+本地，LLMOps） |
| **determined-ai/determined** | 3,245（⚠️ 2025-03 后停更，HPE 收购） | 深度学习训练平台 |
| **kubeflow/kubeflow** | 15,913（Apache-2.0，2026-09 活跃） | ML 平台套件 |
| **slurm/slurm** | 官方 | HPC/训练集群调度（老牌，07 模块） |

---

## 选型速查（按运维场景）

| 我要做什么 | 首选 |
|---|---|
| 监控 GPU 集群 | **DCGM + dcgm-exporter + Prometheus + Grafana** |
| K8s 上跑分布式训练（gang） | **Volcano**（或 KAI-Scheduler） |
| 多租户配额与公平 | **Kueue** |
| 一台 GPU 多容器共享 | **HAMi**（或 GPU Operator Time-Slicing/MIG） |
| 验证训练网络 | **nccl-tests + perftest** |
| 部署/管理 RDMA 训练 Pod | **Network Operator + GPU Operator** |
| LLM 网关（限流/路由/成本） | **LiteLLM**（或 vLLM 前置自制网关） |
| 故障演练 | **chaos-mesh**（或 litmus） |
| 多云 GPU 调度 | **SkyPilot**（或 dstack） |
| 一栈式集群平台 | **backend.ai** / **determined** / **Kubeflow** |

---

> ⚠️ **采集说明**：本清单由 GitHub API 检索（2026-10）与行业已知官方项目交叉核对。star 数量级会随时间变化，选型前请以项目当前活跃度（commit/issue/release）、许可证（Apache-2.0/MIT 优先）与社区为准。部分头部项目（DCGM/NCCL/Volcano/chaos-mesh/vLLM/LiteLLM 等）为行业事实标准，未逐一附链接，可在 GitHub 按 `owner/repo` 直接检索。