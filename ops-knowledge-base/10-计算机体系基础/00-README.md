# 10-计算机体系基础 · 模块导航

> 运维知识库的**最底层地基**（01-linux基础 之下），硬件体系结构：CPU/缓存/内存/总线/存储/性能模型。
> 排在学习路径**第 0 位**（10-计算机体系基础 → 01-linux基础 → 09-网络基础 → …）：
> 理解了硬件的物理约束，才能解释上层一切"为什么慢、为什么这样设计"。

## 📄 文档清单

| # | 文档 | 核心内容 | 状态 |
|---|---|---|---|
| 01 | [CPU 与执行模型](01-CPU与执行模型.md) | 流水线/乱序执行/分支预测/SMT/CPU 亲和、IPC | ✅ |
| 02 | [缓存与存储层级](02-缓存与存储层级.md) | L1/L2/L3、缓存行、MESI 一致性、伪共享、预取 | ✅ |
| 03 | [内存与 NUMA](03-内存与NUMA.md) | DDR/通道、NUMA 亲和、内存带宽与延迟实测、大页 | ✅ |
| 04 | [PCIe 与总线](04-PCIe与总线.md) | PCIe 版本/lane/拓扑、GPU-NIC 同域、NVLink 硬件基础 | ✅ |
| 05 | [存储介质与接口](05-存储介质与接口.md) | HDD/SSD/NVMe/SATA、IOPS/延迟、RAID、持久化语义 | ✅ |
| 06 | [性能建模与基准](06-性能建模与基准.md) | CPI/IPC、Amdahl 定律、Roofline、Little 定律、基准方法 | ✅ |

## 📌 模块定位

- **与 01-linux基础的关系**：01 是"操作系统怎么看"（软件视角：进程/文件系统/网络栈），本模块是"硬件为什么这样设计"（体系视角）——两者互为表里。
- **衔接下游**：09-网络基础（网卡/PCIe）、07-ai平台运维（GPU/NVLink/PCIe/NUMA 亲和的硬件根基）。
- **承载的目标**：O13（读设计/原理）、O16（机制原理及运维含义）；呼应 B4（物理即现实）、B6（设计决定运维）。

## 🛠️ 实操建议

- 01 → `lscpu`/`perf stat` 看 IPC、`taskset` 绑核、观察乱序与预测对性能的影响
- 02 → `lscpu -C` 看缓存、`perf stat -e cache-misses`、写伪共享对比实验
- 03 → `numactl --hardware`、`mbw`/`stream` 测带宽、`numactl --membind` 对比延迟
- 04 → `lspci -tv` 看拓扑、`lspci -vv` 看 PCIe 速率/宽度、核对 GPU-NIC 是否同 PCIe switch
- 05 → `fio` 测 IOPS/延迟、`nvme list`、`iostat -x` 看设备饱和
- 06 → 用 `perf stat` 算 CPI、手算 Amdahl、用 roofline 判断算子瓶颈

## 与 AI 平台的衔接

本模块是 AI 平台性能判断的底层标尺：为什么 GPU 要走 NVLink（PCIe 带宽限制）、为什么 NUMA 绑定影响 NCCL（跨 NUMA 走 UPI 慢一倍）、为什么 HBM 带宽决定大模型 decode 上限——这些"为什么"都在本章的物理模型里。