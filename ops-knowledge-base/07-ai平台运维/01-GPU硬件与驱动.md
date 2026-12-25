# 01-GPU硬件与驱动

> 本模块开篇，也是把运维视角切入"集群里最贵的硬件"的一章（全书第 35 章）。GPU 是 AI 集群的算力心脏，
> 也是传统运维最陌生的一层：它有自己的监控体系（DCGM）、自己的错误码（Xid）、自己的版本对齐规则
> （driver ≥ CUDA runtime）。这一章回答三件事：一张卡"能用"依赖哪几层软件栈、它"坏了"怎么分级、
> 它"变慢"该看哪些指标。学完你能把"GPU 工单"从"重启试试"变成"读 Xid 分级 + 对齐版本 + 看 DCGM 指标"。

## 1. 这个东西是什么

我们说的"GPU 硬件与驱动"，其实是**一张加速卡从裸硅片到能被 `import torch` 调用的完整纵向栈**，从上到下分四层：

- **硬件层**：GPU 芯片（SM 阵列 + Tensor Core + 显存）、节点内互联（NVLink/NVSwitch）、对外的 PCIe 与网卡；
- **驱动层**：宿主上的 NVIDIA 内核模块（`nvidia.ko`）与 CUDA Driver API——这是运维真正装、真正升级、真正对齐的那一层；
- **库层**：CUDA Runtime（`cudart`）、cuBLAS/cuDNN、集合通信库 NCCL——通常随框架镜像分发，不装在宿主机；
- **监控层**：`nvidia-smi`（命令行）与 DCGM（Data Center GPU Manager，数据中心级监控与健康检查），外加从驱动上报的 **Xid 错误码**。

运维的对象因此不是"一块卡"，而是这条栈的每一节。第 2 章（Ch36）会把最下面"节点间互联"那一节单独拆开讲（RDMA/NCCL），本章只负责"单机视角的 GPU 及其软件栈"。之所以先讲它，是因为**上层所有排障都建立在一个前提上：这张卡现在是健康的、版本是对齐的**——卡坏了、驱动和 CUDA 对不上，后面的 NCCL、调度、推理全无从谈起。[^1]

## 2. 为什么运维关心它

- **它是最贵的单点，也是最容易"悄悄坏"的单点**：一张 H100 的价格顶得上一台普通服务器，而它的故障往往不报"硬件错误"，只表现为"训练变慢""任务莫名卡住"。Xid 与 ECC 是硬件把话说清楚的通道，看不懂就只能干等；
- **版本对齐是集群级故障的头号来源**：worker 节点 driver / CUDA runtime 不一致，是 NCCL 建连 hang、`libcudart` 报错的经典根因。这不是"某台机器的问题"，是"集群一致性"问题，只有运维能管；
- **DCGM 是 GPU 集群监控的数据源**：第 39 章（AI 平台监控告警）要搭的告警体系，原始数据全部来自本章要讲的 DCGM 指标——这里不认识指标名，那里就写不出告警规则（呼应 03-可观测性 的 Prometheus 数据模型）；
- **驱动/固件升级是不可逆的重资产动作**：一次全集群驱动升级要停机、要分批、要回滚预案。它属于 04-sre方法论 的"变更管理"范畴，但技术细节在本章；
- **AI 平台衔接**：国产 GPU（昇腾/海光/寒武纪等）在监控、错误码、集合通信、K8s 设备插件上与 NVIDIA 全不相同——做国产化替代时，"GPU 运维"这四个字要重新学一遍，差异在本章第 7 节收口。

一句话：**GPU 运维的第一性原理是"分层定位"**——先分清故障在硬件、驱动、栈版本还是应用，再谈修复。这正是持久理解 U4「AI 平台运维的难点在异构与物理」与 B4「物理即现实」在本模块的第一次亮相。[^2]

## 3. 核心原理

### 3.1 一张 GPU 卡的三层视图：算力 / 存储 / 互联

GPU 的规格表看起来密密麻麻，但运维只需抓住三个维度——**算力（吃）、存储（喂）、互联（搬）**。以 H100 SXM（2022 年发布，本模块的参照机型）为例：[^1]

```
┌────────────────────────────── 一张 H100 SXM ──────────────────────────────┐
│                                                                            │
│   计算单元（吃算力）              存储/缓存（喂算力）        互联（搬数据）   │
│   ┌──────────────────────┐      ┌────────────────────┐    ┌──────────────┐│
│   │ 132 × SM             │      │ L2 Cache ~50 MB    │    │ NVLink 4.0   ││
│   │  每 SM:              │◀────▶│ HBM3 80 GB         │    │ 900 GB/s/卡  ││
│   │   FP32/INT32 核      │      │ 3.35 TB/s          │    │ (18×50 GB/s) ││
│   │   Tensor Core (FP8)  │      └────────────────────┘    └──────┬───────┘│
│   │   L1 / Shared 256 KB │                                       │        │
│   └──────────┬───────────┘                                       │        │
│              │ PCIe Gen5 128 GB/s（双向）                        │        │
└──────────────┼───────────────────────────────────────────────────┼────────┘
               ▼                                                   ▼
        CPU / DDR5 / NVMe                              同节点其他 7 张 GPU
```

*图 1-1：GPU 三层视图——SM 阵列管算力，HBM 管容量与带宽，NVLink 管节点内搬运*

**怎么读这张图（运维版）**：

| 维度 | H100 SXM 关键数字 | 运维含义 |
|---|---|---|
| 算力 | FP16/BF16 989 TFLOPS（dense）、FP8 1979 TFLOPS（dense） | 决定"训练主精度"；FP8 是 FP16 的两倍，但需框架支持与精度验证 |
| 显存 | HBM3 80 GB、带宽 3.35 TB/s | 80 GB 决定"模型 + KV cache 装不装得下"；3.35 TB/s 决定算力能否被喂饱 |
| 互联 | NVLink 4.0，**双向 900 GB/s / 单向 450 GB/s**（18 links × 50 GB/s 双向） | 节点内 8 卡全互联，TP/PP 通信不是瓶颈；跨节点才看第 2 章的网络 |
| 功耗 | TDP 700 W | 8 卡节点 ≈ 5.6 kW 纯 GPU，加 CPU/内存约 6–7 kW——机房供电与散热预算的输入 |
| 主机接口 | PCIe Gen5，双向 ~128 GB/s | 与 CPU、存储通信；GPUDirect 让它绕过 CPU 直达网卡 |

> 💡 **常见坑**：显存"装得下"不等于"能训练"。权重只是第一项，训练还要放**梯度、优化器状态、激活值**——粗略地说 Adam 训练时每参数要占权重 2 字节 + 梯度 2 字节 + 优化器状态（Adam 的 m/v + fp32 主权重）约 12 字节，量级比推理高一个数量级。运维回答"能不能跑"时，先问是训练还是推理，再谈容量。

### 3.2 CUDA 软件栈与版本对齐：一条"不能倒挂"的链

GPU 不是"插上就能用"的——从代码到硬件要穿过一摞软件。这一摞的**版本关系是一条单向依赖链**，运维的大部分"GPU 环境问题"都是它被打破：

```
PyTorch / TensorFlow / vLLM              用户态框架（编译时绑定一个 CUDA 版本）
        │
        ▼
CUDA Runtime API + cuBLAS / cuDNN / NCCL  库层（通常随框架或容器镜像分发）
        │
        ▼
CUDA Driver API (libcuda)                 随驱动安装（宿主层）
        │
        ▼
NVIDIA 内核模块 (nvidia.ko)               随驱动安装（宿主层，nvidia-smi 也来自它）
        │
        ▼
GPU 硬件
```

*图 1-2：CUDA 软件栈——上层只能用下层支持范围内的版本*

**核心规则（背下来）**：**CUDA Runtime 的版本 ≤ 驱动支持的最高 CUDA 版本**。驱动决定"天花板"，Runtime 写在框架镜像里；驱动新可以跑旧 Runtime（向后兼容），但 Runtime 新于驱动则直接失败。这就是为什么集群要**统一驱动、用容器隔离 Runtime**——宿主一套驱动，各框架镜像自带各自的 CUDA/cuDNN/NCCL，互不打架。[^3]

驱动与 CUDA 版本的大致对应（仅作量级参考，精确值以 NVIDIA 官方 Compatibility 表为准）：

| Driver 分支 | 支持的最高 CUDA runtime | 同期 cuDNN | 同期 NCCL |
|---|---|---|---|
| 555.x | 12.5 | 9.x | 2.21.x |
| 535.x | 12.2 | 8.9.x | 2.20.x |
| 470.x | 11.4 | 8.4.x | 2.15.x |

`nvidia-smi` 右上角显示的 `CUDA Version: 12.x` 就是**这个驱动支持的最高 Runtime 版本**，不是你已安装的 toolkit 版本——这两个数经常被误读，也是"我明明装了 CUDA 12.4 怎么还报错"的根源。

> 💡 **常见坑**：`nvcc --version` 查的是**编译器（toolkit）**版本，`nvidia-smi` 查的是**驱动支持上限**，`torch.version.cuda` 查的是**框架编译所用**的版本。这三个数不一致是正常的，别用一个去否定另一个。真正要一致的是"框架期望的 CUDA Runtime ≤ 驱动上限"。

### 3.3 GPU-Util 的语义：为什么 100% 不等于满载

`nvidia-smi` 里最显眼的 `GPU-Util` 常被当成"算力利用率"，但它**不是**。它的准确含义是：**采样周期内 SM 上有 kernel 活动的时间占比**——只回答"SM 忙不忙"，不回答"算得满不满、算得对不对"。[^4]

```
GPU-Util = 采样窗口内有 kernel 在 SM 上执行的时间 / 采样窗口总时间
           （它不区分 kernel 是"真计算"还是"通信/拷贝/小启动"）
```

*图 1-3：GPU-Util 是"活动时间占比"，不是"算力使用率"*

这个口径决定了它既会**虚高**也会**虚低**：

- **虚高**：NCCL 的 all-reduce kernel 也在 SM 上跑，通信时 util 可能 100%，但有效算力吞吐很低；大量小 kernel 频繁启动，SM 有活干但每个都很小；
- **虚低**：GPU 在等 DataLoader 喂数据（IO）、等 NCCL 同步（通信）时 SM 空闲，util 低但这是"它在等别人"，不是 GPU 的问题。

**所以判断瓶颈从不看单指标，看组合**（把第 2 章网络、03-可观测性 的磁盘指标串起来）：

| GPU util | 磁盘 util | 网络吞吐 | 结论 | 查哪一层 |
|---|---|---|---|---|
| 低 | 高 | 低 | 等数据（IO bound） | DataLoader / 存储 |
| 高 | 低 | 高 | 等通信（NCCL bound） | 第 2 章 RDMA/NCCL |
| 低 | 低 | 低 | 计算没喂饱 / kernel 启动开销 | batch size / kernel |
| 高 | 低 | 低 | 正常计算 | — |

*表 1-1：四象限判断瓶颈——util 高不等于"在算"，要看它和谁一起高（见表后图）*

```
        磁盘/IO 高                 网络/NCCL 高
          ┌──────────────┐          ┌──────────────┐
 GPU util │ 等数据（IO）  │          │ 等通信（NCCL）│
    低    │ 加预取/换存储 │          │ 查 RDMA/PFC  │
          └──────────────┘          └──────────────┘
 GPU util │ 没喂饱/启动开销│         │ 正常计算      │
    高    │ 调 batch/kernel│         │ 继续          │
          └──────────────┘          └──────────────┘
```

### 3.4 DCGM 指标：运维真正要盯的几个数

DCGM 是 NVIDIA 的数据中心级 GPU 管理组件，提供比 `nvidia-smi` 更细、可批量采集的指标，并通过 **dcgm-exporter** 暴露成 Prometheus 格式（第 39 章的监控底座）。运维不需要背下几百个字段，先盯住下面这组"体检项"：

| 关注点 | DCGM API 字段（官方枚举） | dcgm-exporter 常见指标名 | 运维含义 |
|---|---|---|---|
| SM 利用率 | `DCGM_FI_DEV_GPU_UTIL_RATIO` | `DCGM_FI_DEV_GPU_UTIL` | 0–100，SM 活动时间占比（见 3.3） |
| 显存已用 | `DCGM_FI_DEV_FB_USED` | `DCGM_FI_DEV_FB_USED` | MB；贴顶即存在 OOM/碎片风险 |
| 显存总量 | `DCGM_FI_DEV_FB_TOTAL` | `DCGM_FI_DEV_FB_TOTAL` | = FB_FREE + FB_USED + FB_RESERVED |
| 温度 | `DCGM_FI_DEV_GPU_TEMP_CELSIUS` | `DCGM_FI_DEV_GPU_TEMP` | °C；接近上限触发降频 |
| 功耗 | `DCGM_FI_DEV_BOARD_POWER_WATTS` | `DCGM_FI_DEV_POWER_USAGE` | W；对比 TDP 判断是否真在满载 |
| SM 时钟 | `DCGM_FI_DEV_SM_CLOCK` | `DCGM_FI_DEV_SM_CLOCK` | MHz；观察是否被降频 |
| Xid 错误 | `DCGM_FI_DEV_XID_ERROR` | `DCGM_FI_DEV_XID_ERROR`（导出时常加 S） | 错误码，见 3.5 |
| ECC DBE | `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL` | `DCGM_FI_DEV_ECC_DBE_AGG` | 双 bit 错误聚合计数，**单调递增** |
| ECC SBE | `DCGM_FI_DEV_ECC_SBE_AGG_TOTAL` | `DCGM_FI_DEV_ECC_SBE_AGG` | 单 bit 错误聚合计数，单调递增 |
| PCIe 收发 | `DCGM_FI_DEV_PCIE_TX_BYTES` / `_RX_BYTES` | 同名字段 | 主机侧搬数据量 |

*表 1-2：DCGM 常用字段——API 枚举名与 exporter 指标名并不完全一致*

> 💡 **常见坑**：**DCGM 的 API 字段枚举名与 dcgm-exporter 导出的 Prometheus 指标名常有差异**（如 `_UTIL_RATIO` vs `_UTIL`、`_TEMP_CELSIUS` vs `_TEMP`）。告警规则里写指标名之前，先 `curl localhost:9400/metrics | grep DCGM` 确认真实名字，不要照抄 API 文档。[^5]

**几个判读要点**：ECC 的 SBE/DBE 聚合字段是**单调递增的计数器**（counter 语义，参考 03-可观测性），正确用法是看 `rate()` 而非绝对值；单 bit（SBE）可容忍但要看增速，双 bit（DBE）不可容忍。功耗是"util 是否虚高"的照妖镜——util 100% 但功耗远低于 TDP，说明 SM 在忙但没满载（空转/小 kernel/通信）。

### 3.5 Xid 错误语义与故障分级：GPU 故障的"错误码"

Xid 是 NVIDIA 驱动遇到硬件/软件错误时打到**内核日志**（`dmesg` / `journalctl -k`）的错误码。它是运维定位 GPU 硬件故障的第一手证据。按"处理动作"分三级，是最实用的记法：[^2]

```
Xid 分级（按处理动作，不按数字大小）
├─ 应用层（重启应用/查应用 bug）
│    Xid 13  Graphics Engine Exception      → RESTART_APP + Compute Sanitizer
│    Xid 31  GPU memory page fault (MMU)    → 多为应用 bug，RESTART_APP + memcheck
│    Xid 63  GPU memory remapping event     → 信息性事件，IGNORE（不代表必须换卡）
│
├─ 硬件级（需 reset / 关注 RMA）
│    Xid 48  Double Bit ECC (DBE)           → GPU reset 或 reboot 才能清除；可触发 row remap
│    Xid 92  High single-bit ECC rate       → 看是否达 retirement 阈值；通常 IGNORE
│    Xid 94  Contained ECC error            → 已被 contained，无需动作
│    Xid 74  NVLink error                   → 部分卡掉队；reset/reboot 才能清除
│
└─ 物理级（必须重启节点/BMC，换硬件）
     Xid 79  GPU has fallen off the bus      → RESTART_BM：重启节点，必要时重启 BMC
```

*图 1-4：Xid 三级处理——应用层重启、硬件级重置、物理级重启节点*

| Xid | 官方含义 | 立即动作（NVIDIA 术语） | 运维处理 |
|---|---|---|---|
| 13 | Graphics Engine Exception | RESTART_APP | 重启训练进程；用 Compute Sanitizer 查应用 |
| 31 | GPU memory page fault (MMU fault) | RESTART_APP | 多为应用 bug；重启 + memcheck |
| 48 | Double Bit ECC Error | WORKFLOW_XID_48 | GPU reset/reboot 清除；反复出现走 RMA |
| 63 | GPU memory remapping event | IGNORE | 信息性，**不等于"显存损坏需替换"** |
| 74 | NVLink Error | WORKFLOW_NVLINK_ERR | reset/reboot 清除；查 NVLink 链路与 NVSwitch |
| 79 | GPU has fallen off the bus | RESTART_BM | **重启节点/BMC**，再查供电/温控/PCIe |
| 92 | High single-bit ECC error rate | IGNORE | 观察是否达 retirement 阈值 |
| 94 | Contained ECC error | IGNORE | 已被 contained，记录即可 |

*表 1-3：常见 Xid 及处理动作（以 NVIDIA Xid Errors Catalog 为准）*

> 💡 **常见坑**：Xid 79 之后"重启应用"是无效操作——GPU 已经从 PCIe 总线消失，应用重启后根本找不到它。必须先恢复硬件（重启节点/BMC 重新枚举 PCIe），再考虑是否从 checkpoint 续训。这个坑在 06-AI平台排障综合（Ch40）会反复出现。

### 3.6 驱动/固件升级：集群里最需要纪律的动作

驱动升级是 GPU 运维里"收益有限、风险很高"的典型变更：不动它没人夸，动错了整个集群训练集体失败。所以它必须走 04-sre方法论（Ch22 变更管理）的流程——**分批、可回滚、有验证**。技术上要守住四条：

```
驱动/固件升级的运维纪律
├─ 1. 全集群版本一致：用 CMDB/监控抓每台机的 driver_version，diff 出偏差机
├─ 2. 先灰度后全量：拿一个队列/一个分区先升，跑 nccl-tests + 一段训练验证
├─ 3. 回滚预案：保留旧驱动包；记录升级前的 nvidia-smi -q 输出做基线
└─ 4. 升级窗口：驱动加载需要卸载内核模块，运行中的训练会中断 → 必须排空(drain)节点
```

*图 1-5：驱动升级四条纪律——一致性、灰度、回滚、窗口*

具体通道分两类：**宿主驱动**用发行版包管理（如 `nvidia-driver-535`）或 NVIDIA runfile；**K8s 环境**用 NVIDIA GPU Operator 统一管理驱动、容器 toolkit、device plugin、DCGM、MIG——这也是第 3 章（Ch37）里 device plugin 的来源。GPU 固件（VBIOS）通常由整机厂商（如 HGX/DGX 系统）随系统更新发布，不单独刷。

`nvidia-smi -pm 1`（persistence mode，持久化模式）值得单独提：开启后驱动常驻，避免每个进程启动时重新初始化 GPU，减少任务启动延迟——多租户频繁起小任务的集群收益明显。

### 3.7 国产 GPU 的运维差异：换一套"眼睛"和"血管"

国产加速卡（华为昇腾、海光 DCU、寒武纪 MLU、摩尔线程、沐曦等）在硬件上和 NVIDIA 对标，但**运维界面几乎全换**。做国产化替代时，下面是必须重学的四件事：[^6]

| 维度 | NVIDIA | 国产典型（以昇腾为例） |
|---|---|---|
| 命令行工具 | `nvidia-smi` | `npu-smi`（⚠️ 需作者确认具体子命令与版本差异） |
| 监控采集 | DCGM + dcgm-exporter | 华为 `npu-exporter` 类组件 / CANN 工具链（⚠️ 需作者确认组件名） |
| 集合通信 | NCCL | HCCL（API 对齐 NCCL，底层走 HCCS/RoCE） |
| K8s 设备插件 | `nvidia-device-plugin` | Ascend Device Plugin（resource 名如 `huawei.com/Ascend910`） |
| 框架接入 | `torch.cuda` | `torch_npu`（`.npu()` 替换 `.cuda()`，backend 用 `hccl`） |
| 错误码体系 | Xid（统一目录） | 各厂商自有诊断体系，**没有统一的"Xid 等位物"** |

*表 1-4：NVIDIA 与国产卡运维界面对照（国产细节标 ⚠️ 待作者按厂商文档核实）*

关键差异有三条：**监控指标名不同**（告警规则要重写，不能照搬 `DCGM_FI_*`）、**集合通信库不同**（第 2 章的 NCCL 排障思路可迁移，但命令与日志格式不同）、**算子兼容性有缺口**（迁移时约 10–30% 算子需走 CPU 回退或厂商算子库，运维要能识别这种"能跑但慢"的隐性故障）。

## 4. 实战命令 / 配置文件

> ⚠️ **环境说明**：本教材实验环境无 GPU，以下命令均**未实测**，语法依据 NVIDIA 官方文档整理，**需在 GPU 环境验证**。执行前请确认版本，不同驱动/exporter 版本输出可能有差异。

```bash
# ── 1. 设备发现与实时观测 ──
nvidia-smi                       # 总览：每卡 util/显存/温度/功耗 + 每进程占用
nvidia-smi -q                    # 全量详情（含 ECC、Xid、时钟、功耗、序列号）
nvidia-smi dmon -s u -d 5        # 持续采样：-s u 看 util，每 5 秒一行
nvidia-smi topo -m               # 卡间拓扑：NV* 表示走 NVLink（数字=跳数），SYS 表示走 PCIe+NUMA
CUDA_VISIBLE_DEVICES=0,3 python train.py   # 只用 0/3 号卡（进程级隔离）

# ── 2. 版本对齐检查（集群一致性排查的第一步）──
echo "Driver : $(nvidia-smi --query-gpu=driver_version --format=csv,noheader | sort -u)"
echo "CUDA上限: $(nvidia-smi | grep -oP 'CUDA Version: \K[0-9.]+')"
echo "nvcc   : $(nvcc --version 2>/dev/null | grep -oP 'release \K[0-9.]+')"
python -c "import torch; print('torch CUDA:', torch.version.cuda); print('cuDNN:', torch.backends.cudnn.version())"
# 判读：torch CUDA ≤ nvidia-smi CUDA 上限。所有 worker 的 driver 版本必须一致。

# ── 3. DCGM：健康检查与指标采集 ──
dcgmi discovery -l               # 发现本机 GPU
dcgmi health -c                  # 一次性健康检查（含 ECC/Xid/PCIe 等）
dcgmi diag -r 1                  # 分级诊断：1 快检、2 中等、3 长测、4 压力（耗时递增）
dcgmi policy --get               # 查看当前健康策略（哪些错误触发告警）
# DCGM Exporter（Prometheus 采集端点，端口 9400）：
docker run -d --name dcgm-exporter --gpus all --cap-add SYS_ADMIN \
    -p 9400:9400 nvcr.io/nvidia/k8s/dcgm-exporter:3.4.0-4.1.0-ubuntu22.04
curl -s localhost:9400/metrics | grep DCGM_FI_DEV_GPU_UTIL   # 确认真实指标名

# ── 4. 故障证据链 ──
dmesg -T | grep -E "Xid|NVRM"    # Xid 与驱动错误（-T 显示人类可读时间）
journalctl -k --since "1 hour ago" | grep -i nvrm
nvidia-smi -q | grep -A 4 -i "ECC"          # ECC 计数（区分 SBE/DBE）
ipmitool -I lanplus -H <bmc-ip> -U <u> -P <p> sel list   # BMC 事件日志：供电/温度/PCIe
ipmitool -I lanplus -H <bmc-ip> -U <u> -P <p> sdr list   # 传感器：电压/风扇/温度

# ── 5. 恢复与调优动作 ──
nvidia-smi -pm 1                 # 开启持久化模式（减少任务启动初始化延迟）
nvidia-smi -r                    # GPU reset（需无进程占用；Xid 48/74 清除用）
nvidia-smi -lgc <freq>           # 锁 GPU 频率（做稳定性能基线与对比时用）
nvidia-smi -lmc <freq>           # 锁显存频率（排查降频/热问题时用）
```

**配置文件要点**：宿主驱动版本记录在 `/proc/driver/nvidia/version`；K8s 环境用 NVIDIA GPU Operator 的 `ClusterPolicy` 统一声明驱动与 device plugin（第 3 章展开）。GPU 电源/散热默认策略由 `nvidia-smi -q -d POWER,CLOCK,PERFORMANCE` 查看，生产集群通常保留默认 persistence，不盲目锁频。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| `import torch` 报 `libcudart` 版本不对 | 框架编译的 CUDA Runtime 高于驱动上限 | 升级宿主驱动，或换与驱动匹配的框架镜像；NGC 镜像自带对齐版本 |
| 训练启动就 hang、日志停在 `NCCL INFO` | 各 worker 的 driver/CUDA 不一致 | 用第 4 节的版本检查脚本全集群 diff，统一驱动 |
| GPU util 100% 但训练吞吐很低 | util 口径是"SM 活动占比"（通信/小 kernel 也计入） | 结合功耗/SM 时钟/网络吞吐判断；见 3.3 四象限 |
| GPU util 长期 0%，卡被占着不动 | 进程在等 IO/通信，或僵尸进程占用 | `nvidia-smi` 看进程；`ps -o stat,wchan` 看进程状态；排查 DataLoader 与 NCCL |
| `free` 好、显存却 OOM | 显存碎片或 batch 过大，不是系统内存问题 | `nvidia-smi` 看 per-process 显存；调小 batch/开 PyTorch 显存碎片整理 |
| 频繁出现 Xid 13/31 | 多为应用 bug（非法访存） | 重启应用 + Compute Sanitizer；不要动硬件 |
| Xid 48 反复出现 | 硬件级 DBE，显存可能已损坏 | reset 后复测；达阈值走厂家 RMA，别带病跑训练 |
| 重启应用后 Xid 79 依旧 | GPU 已从 PCIe 总线掉线 | 必须重启节点/BMC；查 `ipmitool sel` 判断供电/PMIC |
| MIG 实例配置失败 / 数量不对 | profile 组合受显存与 SM 预算约束 | H100 80GB 各 profile 上限：1g.10gb→7、1g.20gb→4、2g.20gb→3、3g.40gb→2、4g.40gb→1、7g.80gb→1[^7] |
| 告警里查不到 `DCGM_FI_DEV_GPU_TEMP` | exporter 指标名与 API 字段名不一致 | 先 `curl :9400/metrics | grep` 取真实名，再写规则 |

**调优主线**：GPU 侧的"调优"多数不是调 GPU，而是**修它旁边的短板**——等数据就换/加预取，等通信就查网络（第 2 章），显存贴顶就调 batch/并行策略。GPU 本身能调的只有频率（`-lgc`，做基线用）与持久化模式（`-pm 1`，起任务更快）。**判断"要不要动 GPU 参数"的前提，是先用四象限确认瓶颈确实在 GPU**。

## 6. 调试 / 排障流程

**Runbook A：Xid 故障（先分级，再动手）**

```
dmesg 出现 Xid 错误
  │
  ├─1. 抓全上下文：dmesg -T | grep -E "Xid|NVRM"   → 记录 Xid 号 + 触发频率 + 时间点
  ├─2. 先分级（3.5 的三级）：
  │      Xid 13/31/63          → 应用层：重启应用 + sanitizer/memcheck，不动硬件
  │      Xid 48/74/92/94       → 硬件级：nvidia-smi -r 尝试 reset；查 ECC 计数走向
  │      Xid 79                → 物理级：不要重启应用！直接进第 5 步
  ├─3. 硬件证据：nvidia-smi -q 看 ECC/温度/功耗；ipmitool sel list 看供电/PCIe
  ├─4. 判定 RMA：同类 Xid 反复出现（如三个月 4 次以上）→ 联系厂家保修
  └─5. Xid 79 专项：隔离节点（Slurm drain / K8s cordon+drain）
        → nvidia-smi -r（无效则整机 reboot）→ 仍不恢复则 restart BMC
        → 恢复后确认 GPU 重新枚举，再从 checkpoint 续训
```

**Runbook B：CUDA 初始化失败（环境问题）**

```
import torch / 起训练报 CUDA 错误
  │
  ├─1. 确认硬件在：nvidia-smi 有输出吗？无 → 驱动/内核模块问题（`lsmod | grep nvidia`）
  ├─2. 确认版本链：按 4.2 的脚本打印 driver / nvcc / torch.version.cuda 三个数
  │      torch CUDA > 驱动上限 → 升级驱动或换镜像
  ├─3. 确认内核模块：dmesg 看 nvidia.ko 是否加载成功；dkms 是否因内核升级失效
  └─4. 最快解法：换 NGC / 厂商预对齐镜像（自带 driver 匹配的 CUDA/cuDNN/NCCL）
```

**Runbook C：GPU 利用率长期为 0**

```
任务在跑但 GPU 不干活
  │
  ├─1. 看是否真有进程在用卡：nvidia-smi 的 Processes 区
  ├─2. 看进程状态：ps -o pid,stat,wchan -p <pid>   → D 状态=等 IO；S 状态=等事件
  ├─3. 组合判断（3.3 四象限）：磁盘 util / 网络吞吐 谁高？
  │      磁盘高 → 数据加载瓶颈：加 num_workers/换存储格式
  │      网络高 → 通信瓶颈 → 转第 2 章 NCCL 排障
  │      都不高 → 计算没喂饱：调 batch size / 看 kernel 效率
  └─4. 结论与验证：改完复测 util + 吞吐，确认提升再固化
```

## 7. 面试题型库

1. 「`nvidia-smi` 右上角的 CUDA Version 是什么？和 `nvcc --version` 有什么区别？」→ 前者是**驱动支持的最高 Runtime 版本**，后者是**已安装 toolkit 编译器**版本；框架的 `torch.version.cuda` 是第三个数。要一致的是"框架 Runtime ≤ 驱动上限"。
2. 「driver 和 CUDA runtime 是什么关系？能不能 Runtime 比 driver 新？」→ Runtime 是 API，driver 是内核实现；**不能**，Runtime ≤ 驱动支持上限；驱动新可跑旧 Runtime，反之失败。
3. 「GPU-Util 100% 是不是说明算力用满了？」→ 不是。它只是 SM 上有 kernel 活动的时间占比，通信/拷贝/小 kernel 也会计入；要结合功耗、SM 时钟、网络吞吐判断真实瓶颈。
4. 「训练时 GPU util 低，你怎么定位原因？」→ 四象限：磁盘 util 高=等数据、网络吞吐高=等通信、都不高=没喂饱/启动开销；再进对应层定位。
5. 「Xid 79 为什么最严重？为什么不能只重启应用？」→ GPU 从 PCIe 总线掉线，物理级错误；应用重启后找不到设备，必须重启节点/BMC 重新枚举。
6. 「Xid 48 和 Xid 79 处理有什么区别？」→ 48 是双 bit ECC，`nvidia-smi -r` reset 可能清除，属硬件级；79 是掉线，必须重启节点/BMC，属物理级。
7. 「怎么判断一台机器是不是"看起来正常但已带病"？」→ 看 ECC 聚合计数增速（SBE/DBE 用 rate）、Xid 历史、`dcgmi diag` 分级诊断；ECC 单调增要关注趋势。
8. 「集群里某台 worker 的 CUDA 和其他不同，会发生什么？」→ 典型表现为 NCCL 建连 hang 或 `libcudart` 报错；统一驱动 + 容器隔离 Runtime 是解法。
9. 「DCGM 和 `nvidia-smi` 有什么区别？运维监控用哪个？」→ `nvidia-smi` 是单机 CLI；DCGM 是数据中心级监控/健康管理，配 dcgm-exporter 暴露 Prometheus 指标，是集群监控（第 39 章）的数据源。
10. 「国产卡做替代，运维上要让团队重学什么？」→ 监控工具（`npu-smi`/exporter 代替 nvidia-smi/DCGM）、集合通信（HCCL 代替 NCCL）、设备插件与资源名、错误码与诊断体系；NCCL 排障的**思路**可迁移但命令与日志不同。

## 8. 进一步阅读

- NVIDIA H100 产品页（官方规格：NVLink 900 GB/s、HBM3、PCIe Gen5）：https://www.nvidia.com/en-us/data-center/h100/
- NVIDIA Xid Errors Catalog（Xid 语义与处理动作的权威来源）：https://docs.nvidia.com/deploy/xid-errors/
- NVIDIA DCGM 官方文档（健康检查、策略、诊断）：https://docs.nvidia.com/datacenter/dcgm/
- DCGM Field Identifiers（API 字段枚举，含数值 id）：https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html
- dcgm-exporter（Prometheus 指标名与部署）：https://github.com/NVIDIA/dcgm-exporter
- NVIDIA GPU Operator（K8s 环境统一管理驱动/DCGM/device plugin）：https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/
- 仓库现有深度文档：[`../../docs/07-gpu-and-cuda.md`](../../docs/07-gpu-and-cuda.md)、[`../../docs/14-domestic-gpus.md`](../../docs/14-domestic-gpus.md)、[`../../AI-Infra-教材/06-GPU-硬件与-CUDA-DCGM.md`](../../AI-Infra-教材/06-GPU-硬件与-CUDA-DCGM.md)

---

## 来源

[^1]: NVIDIA H100 Tensor Core GPU — Product Page（NVLink 4.0 900 GB/s、HBM3 80 GB / 3.35 TB/s、FP8 1979 TFLOPS dense、TDP 700 W、PCIe Gen5 128 GB/s 等规格）：https://www.nvidia.com/en-us/data-center/h100/（访问于 2026-10）
[^2]: NVIDIA XID Errors Catalog（Xid 13/31/48/63/74/79/92/94 的含义与立即动作 RESTART_APP / WORKFLOW_XID_48 / RESTART_BM / IGNORE）：https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html
[^3]: NVIDIA CUDA Toolkit Documentation — CUDA Compatibility（driver 与 CUDA runtime 的版本关系、驱动支持的最高 CUDA 版本）：https://docs.nvidia.com/deploy/cuda-compatibility/
[^4]: NVIDIA DCGM 官方文档（GPU utilization 字段口径 = SM 活跃时间占比；dcgmi health/diag/policy 用法）：https://docs.nvidia.com/datacenter/dcgm/
[^5]: NVIDIA DCGM Field Identifiers（字段枚举与 id：`DCGM_FI_DEV_GPU_UTIL_RATIO=203`、`DCGM_FI_DEV_GPU_TEMP_CELSIUS=150`、`DCGM_FI_DEV_FB_TOTAL=250`、`DCGM_FI_DEV_FB_USED=252`、`DCGM_FI_DEV_SM_CLOCK=100`、`DCGM_FI_DEV_XID_ERROR=230`、`DCGM_FI_DEV_ECC_DBE_AGG_TOTAL=313`、`DCGM_FI_DEV_ECC_SBE_AGG_TOTAL=312`、`DCGM_FI_DEV_BOARD_POWER_WATTS=155`）与 dcgm-exporter 指标命名：https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html 、https://github.com/NVIDIA/dcgm-exporter
[^6]: 昇腾社区 CANN 官方文档（HCCL 集合通信、算子库）与 torch_npu（`.npu()` / backend `hccl` 适配）：https://www.hiascend.com/cann 、https://github.com/Ascend/torch_npu ；海光 DCU 基于 ROCm/HIP：https://www.amd.com/en/graphics/servers-solutions-rocm
[^7]: NVIDIA MIG User Guide — Supported MIG Profiles（H100 80GB：1g.10gb→7、1g.20gb→4、2g.20gb→3、3g.40gb→2、4g.40gb→1、7g.80gb→1）：https://docs.nvidia.com/datacenter/tesla/mig-user-guide/supported-mig-profiles.html

> ⚠️ **需作者确认**：§3.7 国产卡工具链（`npu-smi`、`npu-exporter`）在本仓库 `docs/14-domestic-gpus.md` 中未逐一列出，命令名按公开资料整理，请按厂商（昇腾/海光/寒武纪）当前文档核实；§3.1 中每 SM 内部的 FP32/Tensor Core 数量在 `docs/07-gpu-and-cuda.md` 中标注为"存疑"，本章只给架构概念、不给逐字段数字，以 NVIDIA Hopper Whitepaper 为准。

## 本章小结

**核心结论**（供后续章节引用）：
1. **GPU 栈是纵向分层**：硬件（SM/HBM/NVLink）→ 驱动（含 nvidia.ko、CUDA Driver API）→ 库（Runtime/cuDNN/NCCL）→ 框架。排障第一步永远是"分层定位"。
2. **版本对齐是一条单向依赖链**：框架 Runtime ≤ 驱动支持上限；集群必须统一驱动、用容器隔离 Runtime——这是 NCCL hang 与 `libcudart` 报错的头号根因。
3. **GPU-Util 是"SM 活动时间占比"，不是"算力利用率"**：它通信/拷贝/小 kernel 都会计入，判断瓶颈要看 util + 磁盘 + 网络 + 功耗的组合（四象限）。
4. **Xid 按处理动作分三级**：应用层（13/31/63）重启应用；硬件级（48/74/92/94）reset；物理级（79）必须重启节点/BMC。Xid 79 重启应用无效。
5. **DCGM 是集群监控的数据源**：`DCGM_FI_*` 是 GPU 指标的事实标准；exporter 指标名与 API 字段名不一致，写告警前先确认真实名。国产卡换的是整套运维界面（工具/通信库/插件/错误码）。

**与持久理解的呼应**：本章承载「U4：AI 平台运维的难点在异构与物理——GPU/RDMA/NCCL 的排障需要理解硬件行为」——Xid 分级、ECC 计数、util 口径，都是"读硬件说话"而非"猜软件日志"；同时是「B4：物理即现实」在算力层的落地：700W TDP、3.35 TB/s 显存带宽、双向 900 GB/s NVLink 是运维一切容量与性能判断的物理底座。本章还承载 O7（诊断 GPU 硬件故障）与 O16（解释关键机制原理及其运维含义）。

**自检清单**（对应当掌握的五件事）：
- [ ] 能画出 GPU 软件栈并说出 driver/CUDA runtime/框架三者的版本关系 → 自测：面试题 1、2、8
- [ ] 能解释 GPU-Util 的口径并给出"util 低"的四象限定位法 → 自测：面试题 3、4
- [ ] 能按处理动作把常见 Xid 分成三级，并说出 Xid 79 的正确处置 → 自测：面试题 5、6
- [ ] 能说出 DCGM 要采集的核心指标与 exporter/API 命名差异 → 自测：面试题 9
- [ ] 能说出国产卡与 NVIDIA 在运维界面上的至少三处差异 → 自测：面试题 10

**下一章预告**：本章结尾反复出现一句"转第 2 章 NCCL 排障"——因为单卡健康只是起点，真正让 GPU 集群协同起来、也最容易 hang 的是**节点内 NVLink 与节点间 RDMA 上的集合通信**。下一章进入 RDMA 与 NCCL：QP/MR/WR、RoCE 无损三件套（PFC/ECN/DCQCN）、rail-optimized 拓扑，以及 NCCL hang 的系统化排查。
