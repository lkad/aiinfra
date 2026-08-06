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
         │  132 SM × 4 sub-cores     │  SM = Streaming Multiprocessor
         │  Tensor Cores: 4th gen    │  每 SM 含：
         │  SFU / Load-Store Units  │   - 64 INT32 + 64 FP32
         └────────────────────────────┘      - 32 Tensor Core
                          │                  - 64 KB SRAM
                          ▼
         ┌────────────────────────────┐
         │  PCIe Gen 5 (32 GT/s)     │  CPU 连接 <!-- fix A2: 旧 ASCII 图写的 Gen 4 与新 Mermaid 图 Gen 5 不一致，统一为 Gen 5-->
         └────────────────────────────┘
                          │
                          ▼
         ┌────────────────────────────┐
         │  NVLink (for HGX)         │  H100: 18 links × 50 GB/s
         │  900 GB/s inter-card     │
         └────────────────────────────┘
```

**GPU 架构图（Mermaid 更直观版本）**：

```mermaid
flowchart TB
    subgraph HBM["HBM Memory"]
        M["80 GB（H100）/ 96GB（H200）<br/>3.35 TB/s（H100）"] <!-- fix B1: H100 = 80GB（不是 96GB），96GB 是 H200，192GB 是 B100/B200-->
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
        NV[NVLink 4.0<br/>18 links × 50 GB/s<br/>共 900 GB/s/卡] <!-- fix A1: NVLink 5.0 → 4.0（H100 是 4.0）-->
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
    B200["B200<br/>FP4 / FP6 等<br/>~4500 TFLOPS FP8 dense<br/>~9000 TFLOPS FP4 dense"] <!-- fix B3+B4: A100 标 dense；B200 拆 FP8/FP4 两个数字-->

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

```promql
# GPU 利用率 (%)
DCGM_FI_DEV_GPU_UTIL

# 显存使用 (MB)
DCGM_FI_DEV_FB_USED

# 显存总量
DCGM_FI_DEV_FB_FREE + DCGM_FI_DEV_FB_USED

# 温度 (°C)
DCGM_FI_DEV_GPU_TEMP

# 功耗 (W)
DCGM_FI_DEV_POWER_USAGE

# SM 时钟 (MHz)
DCGM_FI_DEV_SM_CLOCK

# PCIe 收发 (KB/s)
DCGM_FI_DEV_PCIE_TX_BYTES / DCGM_FI_DEV_PCIE_RX_BYTES

# Xid 错误
DCGM_FI_DEV_XID_ERRORS

# ECC 错误
DCGM_FI_DEV_ECC_DBE_AGG / DCGM_FI_DEV_ECC_SBE_AGG
```

### 3.6 常见 Xid 错误

| Xid | 含义 | 影响 |
|---|---|---|
| 13 | Graphics Engine Hang | 应用重置 |
| 31 | GPU memory page fault | 罕见 |
| 48 | Double Bit ECC | **GPU 需重置** |
| 63 | ECC page retirement | 显存损坏，需替换 |
| 74 | NVLink error | 部分卡掉队 |
| 79 | GPU has fallen off the bus | **物理级错误**，需 reboot node |
| 92 | High single-bit ECC | 看是否达 retirement 阈值 |
| 94 | Contained ECC error | 已经被 contained |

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
   - 答：1 张 H100 切成最多 7 个 1g.10gb instance（profile 决定；2g.20gb 出 3 个，3g.40gb 出 2 个，4g.40gb + 3g.40gb 组合可到 7 个），各跑独立进程；适合多租户硬隔离 <!-- fix E2: 注明"7 个"仅限 1g.10gb profile，其他 profile 数量不同-->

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
