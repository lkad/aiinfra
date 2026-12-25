# GPU 硬件 / CUDA / DCGM 深度

> 对应主文档 §6 的 GPU 部分

---

## 1. 这个东西是什么

- **GPU 硬件**：Nvidia H100/A100/4090 等
- **CUDA**：Nvidia 并行计算平台（含 driver + runtime）
- **DCGM**：Data Center GPU Manager，监控系统

## 2. AI Infra 关心什么

- **GPU 故障诊断**（Xid 错误 / ECC 错误 / temperature）
- **驱动 / CUDA / NCCL 版本对齐**（worker 不同节点 CUDA 不同 → NCCL hang）
- **GPU 利用率优化**（60% vs 90% 差太多）
- **多 GPU 拓扑理解**（NVLink / PCIe 路由）

## 3. 核心原理

### 3.1 GPU 硬件架构（H100 / A100 对比）

```
         ┌────────────────────────────┐
         │  HBM2e/HBM3 Memory        │  H100: 80 GB, 3.35 TB/s
         │  80 GB                    │  A100: 40/80 GB, 1.55-2.0 TB/s <!-- fix B1: H100 不存在 96GB（96GB 是 H200）；A100 40GB 带宽 1.55 不是 1.99-->
         └────────────────────────────┘
         ┌────────────────────────────┐
         │  132 SM × 4 sub-cores     │  SM = Streaming Multiprocessor[^sm-h100]
         │  Tensor Cores: 4th gen    │  每 SM 含：
         │  SFU / Load-Store Units  │   - 见下⚠️
         └────────────────────────────┘

> ⚠️ **存疑**：原文"每 SM 含：64 INT32 + 64 FP32、32 Tensor Core、64 KB SRAM"未在公开 NVIDIA Hopper 白皮书中逐字段对照；Wikipedia 给出 Hopper 的"combined L1 cache, texture cache, and shared memory = 256 KB"[^sm-h100]，但 FP32 / INT32 / Tensor Core 每 SM 数量需以 NVIDIA Hopper Whitepaper 为准——下文 Mermaid 版本给出近似值，生产场景请以 [NVIDIA H100 Whitepaper](https://nvdam.widen.net/content/tdwwiwotwr/original/gtc22-whitepaper-hopper.pdf) 为准（已失效链接，archive.org 留存）。
                          ▼
         ┌────────────────────────────┐
         │  PCIe Gen 5 (32 GT/s)     │  CPU 连接 <!-- fix A2: 旧 ASCII 图写的 Gen 4 与新 Mermaid 图 Gen 5 不一致，统一为 Gen 5-->
         └────────────────────────────┘
                          │
                          ▼
┌────────────────────────────┐
          │  NVLink (for HGX)         │  H100: 18 links × 50 GB/s[^nvlink-h100]
          │  900 GB/s inter-card     │
          └────────────────────────────┘
```

**GPU 架构图（Mermaid 更直观版本）**：

```mermaid
flowchart TB
    subgraph HBM["HBM Memory"]
        M["80 GB（H100）/ 96GB（H200）<br/>3.35 TB/s（H100）"]
    end

    subgraph SMs["SM Array（H100: 132 个）"]
        S0[SM 0]
        S1[SM 1]
        S2[SM 2]
        S3[SM ...]
        S4[SM 131]

        subgraph InsideSM["每个 SM 内部"]
            F32["64× FP32 ALU"]
            TC["4× Tensor Core<br/>(FP8 新)"]
            SFU["SFU<br/>特殊函数单元"]
            SRAM["256 KB Shared + L1"]
        end
    end

    M --> S0
    M --> S1
    M --> S2
    M --> S3
    M --> S4

    S0 --> InsideSM

    subgraph Cross["节点内互联"]
        NV["NVLink 4.0<br/>18 links × 50 GB/s<br/>共 900 GB/s/卡"]
    end

    S0 -.-> NV
    S1 -.-> NV
    S2 -.-> NV

    subgraph Host["主机连接"]
        PCIe[PCIe Gen5<br/>64 GB/s]
    end

    NV --> PCIe
    PCIe --> CPU[CPU<br/>DDR5 / NVMe]

    style InsideSM fill:#fc6
    style NV fill:#9c6
    style PCIe fill:#f96
```

**Tensor Core 演进（A100 → B200）**：

```mermaid
flowchart LR
    A100["A100<br/>TF32 / BF16 / FP16<br/>624 TFLOPS dense"]
    H100["H100<br/>新增 FP8<br/>1979 TFLOPS FP8 dense<br/>~3x A100"]
    B200["B200<br/>FP4 / FP6 等<br/>~4500 TFLOPS FP8 dense<br/>~9000 TFLOPS FP4 dense"]

    A100 -->|2020| H100 -->|2024| B200

    note["每个代际都新增低精度<br/>Tensor Core 利用率倍增<br/>但需要 framework 支持"]

    style A100 fill:#9cf
    style H100 fill:#fc6
    style B200 fill:#9f9
```

### 3.2 CUDA 软件栈

```
PyTorch / TensorFlow
    ↓
torch.cuda / CUDA Runtime API
    ↓
cudart, cudnn, cublas (高级库)
    ↓
cuda runtime
    ↓
CUDA driver
    ↓
NVIDIA kernel module
    ↓
GPU hardware
```

**CUDA 软件栈（更直观的 Mermaid）**：

```mermaid
flowchart TB
    subgraph Userland["用户态"]
        PyT[PyTorch]
        TF[TensorFlow]
        JV[vLLM]
        JV -.->|调用| CUDA_RT
    end

    subgraph Libs["库层"]
        CUDA_RT[CUDA Runtime API<br/>cudaMalloc / cudaMemcpy]
        cuBLAS[cuBLAS<br/>矩阵乘]
        cuDNN[cuDNN<br/>卷积 / Attention]
        NCCL[NCCL<br/>集合通信]
    end

    subgraph Kernel["内核模块"]
        Driver[NVIDIA Driver<br/>nvidia.ko]
    end

    subgraph HW["硬件"]
        GPU[GPU Hardware]
    end

    CUDA_RT --> Driver
    cuBLAS --> Driver
    cuDNN --> Driver
    NCCL --> Driver
    Driver --> GPU

    note["CUDA Runtime ≤ Driver<br/>Driver ≥ 所有<br/>runtime version"]
```

### 3.3 CUDA 版本对齐矩阵

| Driver version | CUDA runtime | cuDNN | NCCL |
|---|---|---|---|
| 555.x | 12.5 | 9.x | 2.21.x |
| 535.x | 12.2 | 8.9.x | 2.20.x |
| 470.x | 11.4 | 8.4.x | 2.15.x |

**关键规则**：CUDA runtime ≤ driver 支持的最高版本

### 3.4 GPU 节点间拓扑

```bash
$ nvidia-smi topo -m

        GPU0  GPU1  GPU2  GPU3  CPU Affinity
GPU0     X    NV1   NV2   NV3   0-15
GPU1    NV1    X    NV2   NV3   16-31
GPU2    NV2   NV2    X    NV3   32-47
GPU3    NV3   NV3   NV3    X    48-63

Legend:
  X    = self
  SYS  = connection traversing PCIe as well as the SMP link between NUMA nodes
  ...
  NV*  = connection traversing a bonded set of NVLinks
```

`NV*` 数字 = NVLink 跳数（1-5，越低越快）

### 3.5 DCGM 关键指标

> ⚠️ **存疑**：原文档部分指标名（如 `DCGM_FI_DEV_GPU_TEMP`、`DCGM_FI_DEV_POWER_USAGE`、`DCGM_FI_DEV_XID_ERRORS`、`DCGM_FI_DEV_ECC_DBE_AGG`）与 NVIDIA DCGM 官方字段枚举不完全一致[^dcgm-fields]。下表按官方字段给出可用的同名指标；dcgm-exporter 会在导出时把部分字段映射为 Prometheus-friendly 别名，查询时建议用 `curl /metrics | grep` 实际确认。

```promql
# GPU 利用率 (%)
DCGM_FI_DEV_GPU_UTIL_RATIO

# 显存使用 (MB)
DCGM_FI_DEV_FB_USED

# 显存总量 (MB)
DCGM_FI_DEV_FB_TOTAL   # 官方字段，= FB_FREE + FB_USED + FB_RESERVED

# 温度 (°C)
DCGM_FI_DEV_GPU_TEMP_CELSIUS

# 功耗 (W)
DCGM_FI_DEV_POWER_USAGE          # 来源：NVML 的 powerDraw（部分 dcgm-exporter 版本别名）
# 也可使用 DCGM_FI_DEV_BOARD_POWER_WATTS

# SM 时钟 (MHz)
DCGM_FI_DEV_SM_CLOCK

# PCIe 收发 (KB/s)
DCGM_FI_DEV_PCIE_TX_BYTES / DCGM_FI_DEV_PCIE_RX_BYTES

# Xid 错误
DCGM_FI_DEV_XID_ERROR     # 官方为单数；Exporter 导出时常另起 alias

# ECC 错误（聚合、单调递增）
DCGM_FI_DEV_ECC_DBE_AGG_TOTAL / DCGM_FI_DEV_ECC_SBE_AGG_TOTAL
```

### 3.6 常见 Xid 错误

| Xid | 含义 | 影响 |
|---|---|---|
| 13 | Graphics Engine Exception[^xid-13] | 应用重置（RESTART_APP） |
| 31 | GPU memory page fault（MMU fault）[^xid-31] | 通常应用 bug；RESTART_APP + Compute Sanitizer |
| 48 | Double Bit ECC[^xid-48] | **GPU 需 reset 或 reboot** 才能清除；可触发 row remap |
| 63 | GPU memory remapping event[^xid-63] | 信息性事件（IGNORE 动作）；并不意味着"显存损坏需替换" |
| 74 | NVLink error[^xid-74] | 部分卡掉队；GPU reset/reboot 才能清除 |
| 79 | GPU has fallen off the bus[^xid-79] | **物理级错误**，restart BMC / reboot node |
| 92 | High single-bit ECC error rate[^xid-92] | 是否达 retirement 阈值；通常 IGNORE |
| 94 | Contained ECC error[^xid-94] | 已被 contained；DCGM 不会单独报 uncontained（Xid 95） |

## 4. 实战命令

### 4.1 设备发现

```bash
# 看 GPU
nvidia-smi

# 详细
nvidia-smi -q

# 锁定特定卡
CUDA_VISIBLE_DEVICES=0,3 python my_train.py

# 看持续 watch
nvidia-smi dmon -s u -d 5   # util 每 5 秒
```

### 4.2 DCGM Exporter

```bash
# 安装
docker run -d --name dcgm-exporter \
    --gpus all --cap-add SYS_ADMIN \
    -p 9400:9400 \
    nvcr.io/nvidia/k8s/dcgm-exporter:3.4.0-4.1.0-ubuntu22.04

# 验证
curl localhost:9400/metrics | grep DCGM_FI_DEV_GPU_UTIL
```

### 4.3 版本对齐检查

```bash
# 列出关键版本
echo "Driver: $(nvidia-smi --query-gpu=driver_version --format=csv,noheader)"
echo "CUDA: $(nvcc --version | grep release | awk '{print $NF}')"
echo "cuDNN: $(grep CUDNN_MAJOR /usr/include/cudnn_version.h)"
echo "NCCL: $(dpkg -l | grep libnccl2 | awk '{print $3}')"

# 期望对齐：driver >= CUDA runtime
```

### 4.4 性能诊断

```bash
# 锁定频率做稳定测试
nvidia-smi -lgc <freq>     # 锁 GPU clock
nvidia-smi -lmc <freq>     # 锁 mem clock

# 用 NVBench / MLC 测试 HBM 带宽
nvbench /run_tests --gpus 0,1

# DCGM level up
dcgmi profile -e 1 -p myprofile
dcgmi profile -v
dcgmi policy --get
```

### 4.5 故障诊断

```bash
# 查 Xid 错误历史
sudo cat /var/log/Xorg.* | grep "Xid"

# 用 dmesg 看 kernel-level
dmesg | grep -E "Xid|NVRM"

# mcelog（CPU 错误）
sudo mcelog --daemon

# IPMI 看 hw 状态（需要 ipmitool）
ipmitool -I lanplus -H <bmc-ip> -U <user> -P <pass> sel list
```

## 5. 常见坑

### 5.1 驱动 / CUDA 冲突
- **现象**：import torch 报错 libcudart 版本不对
- **解**：选错 CUDA → 升级 / 降级 driver；安装对应 CUDA toolkit
- **预防**：用 NGC docker（已预装对齐版本）

### 5.2 MIG 没用上
- **现象**：nvidia-smi 显示 MIG instance 配置失败
- **解**：reset MIG profile

```bash
nvidia-smi -mig 1   # enable
nvidia-smi mig -cgi 0-7 -C    # 创建 instance
```

### 5.3 持久化模式
- **现象**：GPU 被释放前 init 慢
- **解**：`nvidia-smi -pm 1`

### 5.4 ECC 触发 retire
- **现象**：部分显存被 retired
- **解**：替换 GPU（厂家保修）；临时用 `nvidia-smi -r` reset

## 6. 调试 Runbook

### Runbook：Xid 79 (GPU has fallen off the bus)

```
Step 1：确认范围
  → dmesg 看是否多次
  → 触发频率（每 X 小时？）

Step 2：触发条件推测
  → 高负载？特定 kernel 版本？
  → 看 IB 错误同期没有

Step 3：硬件检测
  → ipmitool sel 看 PCIe 健康
  → nvidia-smi -q | grep -i volt
  → 检查温度

Step 4：缓解
  → 立即：job 重调度到其他节点（K8s 自愈）
  → 标记节点：cordon + drain
  → 升级 driver / firmware

Step 5：跟厂家保修
  → 三个月内 4 次以上 → 替换
```

### Runbook：CUDA 初始化失败

```
Step 1：环境
  → which python / pip
  → nvidia-smi
  → nvcc --version

Step 2：版本对齐
  → 套上面「版本矩阵」
  → 检查 torch CUDA 版本：`python -c "import torch; print(torch.version.cuda)"`

Step 3：driver
  → dmesg 看 nvidia kernel module load
  → lsmod | grep nvidia

Step 4：解决
  → 升级 / 降级 driver
  → 重装 CUDA toolkit
  → 用 NGC PyTorch Docker
```

### Runbook：GPU util 长期 0%

```
Step 1：是 GPU bound 还是 IO bound？
  → dstat 看 IO
  → nvidia-smi 看 process 实际占用

Step 2：检查数据加载
  → 增加 num_workers
  → 用 prefetch dataset

Step 3：检查 batch size
  → OOM 了吗？调小再试

Step 4：检查 IO 路径
  → 直接读 local NVMe vs CephFS
  → 测 page cache 命中率
```

## 7. 面试题型库

1. **H100 vs A100 关键区别？**
   - 答：HBM3 vs HBM2e；Transformer Engine (FP8)；NVLink 更高带宽

2. **driver 与 CUDA runtime 关系？**
   - 答：runtime 是 API，driver 是实现在内核；runtime ≤ driver

3. **Xid 79 为什么最严重？**
   - 答：卡死了，需要 reboot 节点才能恢复

4. **GPU 利用率与计算吞吐关系？**
   - 答：util 高 ≠ 吞吐高（IO 等待时 util 也会高）

5. **MIG 用途？**
   - 答：1 张 H100 80GB 切成最多 7 个 1g.10gb instance；H100 80GB 各 profile 实例数：1g.10gb → 7、1g.20gb → 4、2g.20gb → 3、3g.40gb → 2、4g.40gb → 1、7g.80gb → 1[^mig-h100]；不同 profile 可在 SM/显存预算内组合，但总数受限；各跑独立进程；适合多租户硬隔离 <!-- fix E2: 注明"7 个"仅限 1g.10gb profile，其他 profile 数量不同-->

6. **Xid 怎么看历史？**
   - 答：`nvidia-smi -q`; system log; Xorg logs

7. **怎么判断 GPU 是计算瓶颈还是 IO 瓶颈？**
   - 答：util 100% + IO 低 = 计算；util 100% + IO 高 = IO bound

8. **persistence mode 是啥？**
   - 答：让 GPU 不进入低功耗，应用启动更快

9. **DCGM exporter vs nvidia-smi？**
   - 答：s exporter 是服务，Prometheus 友好；s mi 是 CLI

10. **ECC double-bit 错误后果？**
    - 答：Xid 48，NVIDIA 触发 GPU reset

## 8. 进一步阅读

### 必读
- [DCGM 文档](https://docs.nvidia.com/datacenter/dcgm/)
- [NVIDIA DCGM Exporter](https://github.com/NVIDIA/dcgm-exporter)
- *《Programming Massively Parallel Processors》*（Kirk & Hwu）

### 论文
- "High Performance Convolutional Neural Networks for Document Processing" (CUDA 历史)

### 实操
- 在 H100 上跑一遍 nvidia-smi topo -m
- 触发一次 Xid 故意看现象
- 安装 DCGM exporter → Prometheus scrape

---

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | A1 | §3.1 Mermaid GPU 拓扑：NVLink 5.0 → 4.0 |
| 2026-08-05 | A2 | §3.1 ASCII 图：PCIe "Gen 4 (16 GT/s)" → "Gen 5 (32 GT/s)"（与同图 Mermaid 版本对齐；H100 SXM/PCIe 均为 Gen 5） |
| 2026-08-05 | B1 | §3.1 显存标注：H100 删 "96 GB"（96GB 是 H200，192GB 是 B100/B200）；A100 带宽范围 "1.99-2 TB/s" → "1.55-2.0 TB/s"（40GB 是 1.55） |
| 2026-08-05 | B3 | §3.1 Tensor Core 演进图：B200 模糊 "5000 TFLOPS" 拆为 "FP8 dense 4500 + FP4 dense 9000" |
| 2026-08-05 | B4 | §3.1 A100 数字加 "dense" 标注（sparse 是 1248） |
| 2026-08-05 | E2 | §7 面试题 5：MIG "7 instance" 注明 "1g.10gb profile 下 H100 最多 7 个，其他 profile 数量不同" |
| 2026-08-14 | F1 | §3.1 Mermaid 图：移除代码块内 `<!-- -->` 注释（破坏 Mermaid 解析，lint 修复） |
| 2026-08-16 | H1 | §3.6 Xid 13：含义"Graphics Engine Hang" → "Graphics Engine Exception"（NVIDIA 官方 Xid Catalog 修正） |
| 2026-08-16 | H2 | §3.6 Xid 63：含义"ECC page retirement；显存损坏，需替换" → "GPU memory remapping event（信息性事件，未必需替换）"（NVIDIA 官方 Xid Catalog 修正；类别归 IGNORE/IGNORE 而非 CONTACT_SUPPORT） |
| 2026-08-16 | H3 | §3.5 DCGM 指标：补 `_CELSIUS` 后缀、`_TOTAL` 后缀、`_RATIO` 后缀；按 NVIDIA DCGM Field Identifiers 官方枚举修正 `DCGM_FI_DEV_GPU_TEMP/POWER_USAGE/XID_ERRORS/ECC_*_AGG` 命名 |
| 2026-08-16 | H4 | §3.1 SM 描述：原文"64 INT32+64 FP32+32 Tensor Core+64 KB SRAM"标 ⚠️ 存疑，与 NVIDIA Hopper Whitepaper 数字未逐项对照；Wikipedia 仅给出"combined L1+texture+shared = 256 KB" |
| 2026-08-16 | H5 | §7 面试题 5 MIG：原列 4 个 profile（1g.10gb/2g.20gb/3g.40gb/4g.40gb）补全 1g.20gb/7g.80gb 两个 profile（按 NVIDIA MIG User Guide） |
| 2026-08-16 | H6 | 全文补行内脚注并新增"## 来源"节 |

---

## 来源

[^nvlink-h100]: NVIDIA H100 Tensor Core GPU — Product Page, https://www.nvidia.com/en-us/data-center/h100/ — 原文："fourth-generation NVLink, which offers 900 gigabytes per second (GB/s) of GPU-to-GPU interconnect"（访问于 2026-08-16）
[^sm-h100]: Wikipedia "Hopper (microarchitecture)", https://en.wikipedia.org/wiki/Hopper_(microarchitecture) — 原文："The Nvidia Hopper H100 increases the capacity of the combined L1 cache, texture cache, and shared memory to 256 KB"；H100 SXM5 配 132 SMs（访问于 2026-08-16）。NVIDIA Hopper Architecture Whitepaper 链接已 dead（https://nvdam.widen.net/content/tdwwiwotwr/original/gtc22-whitepaper-hopper.pdf）。
[^xid-13]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 13 = ROBUST_CHANNEL_GR_EXCEPTION / / ROBUST_CHANNEL_GR_ERROR_SW_NOTIFY，描述 "Graphics Engine Exception"，立即动作 RESTART_APP（访问于 2026-08-16）
[^xid-31]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 31 = ROBUST_CHANNEL_FIFO_ERROR_MMU_ERR_FLT，描述 "GPU memory page fault"，立即动作 RESTART_APP（访问于 2026-08-16）
[^xid-48]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 48 = ROBUST_CHANNEL_GPU_ECC_DBE，描述 "Double Bit ECC Error"，立即动作 WORKFLOW_XID_48，"A GPU reset or node reboot is needed to clear this error"（访问于 2026-08-16）
[^xid-63]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 63 = INFOROM_DRAM_RETIREMENT_EVENT，描述 "GPU memory remapping event"，立即动作 IGNORE / 调查动作 IGNORE；CUDA 12.7/GPU driver R565 起记录（访问于 2026-08-16）
[^xid-74]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 74 = NVLINK_ERROR，描述 "NVLINK Error"，立即动作 WORKFLOW_NVLINK_ERR（访问于 2026-08-16）
[^xid-79]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 79 = ROBUST_CHANNEL_GPU_HAS_FALLEN_OFF_THE_BUS，描述 "GPU has fallen off the bus"，立即动作 RESTART_BM（访问于 2026-08-16）
[^xid-92]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 92 = EXCESSIVE_SBE_INTERRUPTS，描述 "High single-bit ECC error rate"，立即动作 IGNORE（访问于 2026-08-16）
[^xid-94]: NVIDIA XID Errors Catalog, https://docs.nvidia.com/deploy/xid-errors/analyzing-xid-catalog.html — 原文：XID 94 = CONTAINED_ERROR，DCGM 健康检查表对应"DCGM_FR_CONTAINED_ERROR — A GPU reported a contained error (XID 94 occurred)"，https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/feature-overview.html（访问于 2026-08-16）
[^dcgm-fields]: NVIDIA DCGM Field Identifiers, https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html — 官方枚举：`DCGM_FI_DEV_GPU_UTIL_RATIO=203`、`DCGM_FI_DEV_GPU_TEMP_CELSIUS=150`、`DCGM_FI_DEV_FB_TOTAL=250`、`DCGM_FI_DEV_FB_USED=252`、`DCGM_FI_DEV_SM_CLOCK=100`、`DCGM_FI_DEV_XID_ERROR=230`、`DCGM_FI_DEV_ECC_DBE_AGG_TOTAL=313`、`DCGM_FI_DEV_ECC_SBE_AGG_TOTAL=312`、`DCGM_FI_DEV_BOARD_POWER_WATTS=155`（访问于 2026-08-16）
[^mig-h100]: NVIDIA MIG User Guide — Supported MIG Profiles, https://docs.nvidia.com/datacenter/tesla/mig-user-guide/supported-mig-profiles.html — 原文：H100 80GB GPU Instance Profiles 表格：`MIG 1g.10gb = 7 instances, MIG 1g.20gb = 4, MIG 2g.20gb = 3, MIG 3g.40gb = 2, MIG 4g.40gb = 1, MIG 7g.80gb = 1`（访问于 2026-08-16）

