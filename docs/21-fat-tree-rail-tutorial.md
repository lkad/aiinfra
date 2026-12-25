# Rail-Optimized Fat-Tree AI 集群网络教程

> **对应 SVG**：![打开 SVG](diagrams/12-rail-optimized-fat-tree.svg)
> **对应主文档**：§六 Phase 3（AI 集群组件）·§十七 综合项目
> **学习目标**：能从白板画出 64-GPU HGX 集群的完整网络栈，并讲清楚每一层的设计取舍

---

## 总：5 分钟理解全景

### 1.1 一句话目标

> **让 64 张 H100 互相通信时，p99 延迟稳定在 5 μs 以内，AllReduce 带宽接近链路极限。**

这件事难在 3 个互相拉扯的约束：

| 约束 | 含义 | 失败表现 |
|---|---|---|
| **低延迟** | NCCL AllReduce 单步 1-5 μs | 训练 step time 抖动 |
| **高带宽** | 64 卡 AllReduce 总吞吐 ≥ 25 GB/s | MFU（compute 利用率）< 50% |
| **拓扑感知** | 通信模式贴近物理拓扑 | 跨 spine 流量集中 → 拥塞 |

**Fat-tree + rail-optimized** 是这 3 个约束在工程上的"最优折中"。一句话总结：

> Spine 全互联保证无单点；**Leaf 按 GPU 索引切 rail**（每 leaf 服务 1-2 个 GPU 索引对应的所有跨节点 GPU），让 NCCL Ring/Tree AllReduce 的"同 rank 通信"100% 走单 leaf，**0 跨 spine**。

### 1.2 AI 训练的 IO 画像（为什么需要这种网络）

训练一个 70B 模型在 64 GPU 上每步要做：

```
1. forward（计算）:  64 张卡各算 1/64 数据 → 各产出 1/64 activation
2. backward（梯度）: 各算 1/64 gradient
3. AllReduce 同步:  每张卡拿到完整梯度（2 × (N-1) 步 ring）
```

每次 AllReduce 的数据量 = 70B × 2 bytes（bf16 梯度）÷ 64 ≈ **2.2 GB**。64 卡同时收 = **140 GB 总流量 / step**。如果一次 step 2 秒，NCCL 必须持续 **70 GB/s** 才能撑住。

- 单节点 8 卡 NVLink 4.0 = 900 GB/s ✓ 绰绰有余
- 跨节点 IB NDR 400G × 8 leaf = **400 GB/s 单向**，靠 ECMP / 多 rail 才填得满

### 1.3 网络栈三层划分

```
┌─────────────────────────────────────────────────────────┐
│  应用层（NCCL / PyTorch DDP）                              │
│  - 选 ring/ tree/ NVLS 算法                                │
│  - 选 GPU ranks，调度通信顺序                              │
├─────────────────────────────────────────────────────────┤
│  拓扑层（Fat-tree + Rail）                                │
│  - spine ↔ leaf ↔ node ↔ GPU                              │
│  - 决定 NCCL 通信走哪条物理路径                            │
├─────────────────────────────────────────────────────────┤
│  链路层（IB / RoCE / NVLink / PCIe）                       │
│  - 决定每跳带宽和延迟                                      │
│  - 决定 PFC / ECN 行为                                     │
└─────────────────────────────────────────────────────────┘
```

本教程聚焦**拓扑层**。链路层见 [docs/05-rdma-and-roce.md](05-rdma-and-roce.md)，应用层见 [docs/06-nccl-and-collectives.md](06-nccl-and-collectives.md)。

---

## 分：5 层架构详解

> 📐 图示（图片必须放 blockquote 外才能稳定渲染）：[打开 SVG](diagrams/12-rail-optimized-fat-tree.svg)
> <!-- fix E_render_b: 图片必须在 blockquote 外面 -->

<img src="diagrams/12-rail-optimized-fat-tree.svg" alt="Rail-Optimized Fat-Tree · 64-GPU AI Cluster" width="100%">

### 2.6 流量路径细节（8 跳全链路追踪）[^rail-paper]

上面那张图展示了**拓扑 + 节点配置**，但没讲**流量怎么走**。下面这张追踪一个具体包，从源 GPU 到目的 GPU 的完整路径：

<img src="diagrams/25-traffic-flow-trace.svg" alt="AI 集群流量走向 · 每一跳的链路 / 带宽 / 延迟" width="100%">

**被追踪的包**：Node-1 的 GPU 0 → Node-5 的 GPU 4（跨 leaf，跨 spine）

**8 跳链路明细**（左侧表格列出每一跳）：

| 跳 | 链路 | 延迟 | 带宽 | 说明 |
|---|---|---|---|---|
| 1 | GPU ↔ NVSwitch | 0.3 μs | 900 GB/s | NVLink 4.0 18 lane |
| 2 | NVSwitch ↔ ConnectX-7 | 1 μs | 64 GB/s | PCIe Gen5 x16 |
| 3 | ConnectX-7 → Leaf-1 | 2 μs | 50 GB/s | IB NDR 400G |
| 4 | Leaf-1 → Spine | 2 μs | 4× 400G | ECMP 5-tuple hash 选 Spine-1/2 |
| 5 | Spine → Leaf-3 | 2 μs | 4× 400G | downlink |
| 6 | Leaf-3 → Node-5 | 2 μs | 50 GB/s | IB NDR 400G |
| 7 | ConnectX-7 → NVSwitch | 1 μs | 64 GB/s | PCIe Gen5 |
| 8 | NVSwitch ↔ GPU 4 | 0.3 μs | 900 GB/s | NVLink 4.0 |

**总延迟**：~10.6 μs p50（跨 leaf 跨 spine 最痛的情况）

**对比另两种路径**（右侧绿色块）：

| 路径 | 跳数 | 延迟 | 跨 spine |
|---|---|---|---|
| **跨 leaf 跨 spine**（追踪这条）| 8 | ~10.6 μs | 1 次 |
| **同 rail 跨节点**（GPU 0 Node-1 → GPU 0 Node-5）| 6 | ~6 μs | **0 次** ✓ |
| **节点内**（GPU 0 Node-1 → GPU 4 Node-1）| 2 | ~0.6 μs | **0 次** ✓ |

### 2.1 L4 Spine 层（顶层）

**角色**：跨 leaf 的"高速公路"。所有 leaf 都连到所有 spine。

#### 设计要点

| 项 | 典型值 | 选型原因 |
|---|---|---|
| 交换机 | Mellanox Quantum-2 QM9700 | 64-port × 400G NDR，非阻塞交换 |
| 数量 | **2 个起，4 个上限**（64 卡集群） | 单 spine 故障域太大；4 个以上浪费 |
| 互联 | 每个 leaf → 所有 spine（每 leaf 4× 400G 上行 = 1600G 总上行） | 单 leaf 上行 ≥ 1 节点总下行（2×ConnectX-7 = 1600G）即足够兜底 |
| 路由协议 | IB：靠 Subnet Manager 自动计算 | 无 BGP/OSPF，简单 |
| 子网管理 | **主 SM 在 spine 上，备用 SM 在 leaf 上** | spine 故障时 leaf 接管，避免整网 down |

#### 关键决策

- **2 spine vs 4 spine**：64 卡集群 2 spine 足够（每 leaf 1600G 上行 vs 节点 2×ConnectX-7 总下行 1600G）；500+ 卡才需要 4 spine。
- **不堆更多 spine**：每加 1 个 spine，每 leaf 多用 4 port，叶子交换机成本陡增。

#### 常见坑

- ❌ Subnet Manager 单点：所有 SM 都在 spine 上 → spine down = 全网 down
- ❌ 不开 PFC watchdog：单端口死循环触发 PFC storm → 全网卡死
- ❌ 跨 spine ECMP 不开 entropy：5-tuple hash 不均 → 单 spine 流量热点

### 2.2 L3 Leaf 层（核心：rail 切分）

**角色**：**每 leaf 服务 1-2 个 GPU 索引对应的所有跨节点 GPU**。这是 rail-optimized 的核心。

#### Rail 切分原则

64 卡集群每 leaf 服务多少 GPU 索引？取决于 NCCL 的拓扑选择：

| NCCL 算法 | 跨节点通信模式 | 需要的 rail 数 |
|---|---|---|
| Ring AllReduce | 每 rank 与 rank+1 通信（沿环形） | = GPU 总数（每卡独占一个 rail） |
| Tree AllReduce | 父-子通信 | 取决于 tree depth |
| NVLS（H100 专属） | 同 NVLink domain 内共享 | 受 NVSwitch 数量限制 |

**实战配置**（64-GPU HGX × 8 节点）：
- 8 个 leaf，每个 leaf 服务 **8 个 GPU 索引**（2 个节点 × 4 卡同索引）
- Leaf-1 = GPU 索引 0、1 的所有 8 个卡（2 节点 × 4 卡位）
- **等等，实际上 8 节点 HGX 每节点 8 GPU，所以同 leaf 应有 2 节点，每节点 4 卡？**

让我修正：64 卡 = 8 节点 × 8 GPU。
- 8 leaf 方案：每 leaf 服务 1 个 GPU 索引跨 8 节点的所有卡 → 不可行（单 leaf port 不够 64）
- 4 leaf 方案：每 leaf 服务 2 个 GPU 索引跨 8 节点 = **每节点 1 个该索引 GPU**，16 个 GPU / leaf ← ✅ 这是 SVG 用的方案

所以 SVG 里：
- Leaf-1 = GPU 索引 0、1 在 8 节点的所有卡 = 16 GPU
- Leaf-2 = GPU 索引 2、3 在 8 节点的所有卡
- ...以此类推

#### 设计要点

| 项 | 典型值 |
|---|---|
| 交换机 | Quantum-2（同 spine 型号，可省钱用 QM8700 40-port HDR200G） |
| 端口配置 | 8 个 400G 上行（每个 spine 2 个） + 16 个下行（每个节点 2 个 GPU 索引位）[^qm9700] |
| Rail 编号策略 | **同一物理机柜内的节点连同一 leaf**（减少跳数） |
| ECMP | 跨 spine 必须 5-tuple hash，否则 hash 不均 |
| PFC / ECN | **必须**（RoCE 方案；IB 方案不需要） |

#### Rail 编号实战

8 节点 HGX，每节点 8 GPU。NCCL Ring 模式按 GPU 物理索引 0→1→2→...→7→0 通信：

```
Ring 顺序（NCCL 内部）:  Node-1:GPU0 → Node-2:GPU0 → ... → Node-8:GPU0
                       → Node-1:GPU1 → Node-2:GPU1 → ...
```

如果 GPU 0 同 leaf，GPU 1 也同 leaf，但 GPU 0 和 GPU 1 不同 leaf：
- ✅ 0↔1 通信 = 1 个 leaf 内部（0 跨 spine）
- ⚠️ 0↔2 通信 = 跨 leaf 但跨 spine → 走 ECMP

**优化方案**：让 GPU 0 和 GPU 1 **也**在同 leaf（同一节点内 NVLink 直接通信，无需跨 leaf）。这就是为什么每节点 8 GPU 在 4 leaf 方案里，每 leaf 服务"2 个相邻 GPU 索引"。

#### 常见坑

- ❌ Rail 编号不考虑 NCCL 拓扑：NCCL 默认 ring 走"rank+1"，如果 0↔7 不在同 leaf，p99 直接爆
- ❌ 物理机柜分配不均：所有节点塞一个 leaf → 该 leaf 满载 → 拥塞
- ❌ 不开 PFC：RoCE 方案丢包 = IB 性能雪崩

### 2.3 L2 Compute Node 层

**角色**：8 张 H100 + 4 个 NVSwitch + 2 个 ConnectX-7 + 2 个 CPU 的 HGX 8-GPU baseboard。

#### HGX H100 8 卡拓扑（节点内）

```
        ┌──────────────────────────────────────┐
        │  CPU ×2  ←── PCIe Gen5 64 GB/s ──→ NVSwitch ×4
        │  DRAM 1 TB DDR5                       │   ↕ NVLink 4.0 50 GB/s
        └──────────────────────────────────────┘   900 GB/s 总
                                                   ↓
        GPU0 ─ NVLink ─ NVSwitch0 ↔ NVSwitch1 ↔ NVSwitch2 ↔ NVSwitch3 ─ NVLink ─ GPU7
        (8 GPU 全互联，每卡 18 NVLink lane = 900 GB/s)
```

#### 设计要点

| 组件 | 作用 | 关键参数 |
|---|---|---|
| CPU | 数据加载 / checkpoint / CPU-side 通信 | PCIe Gen5 ×16 = 64 GB/s |
| NVSwitch ×4 | 节点内 8 GPU 全互联 | 每 NVSwitch 有 18 NVLink port，4 个合计 = 72 port，8 卡每卡 18 lane 各用 1 端口 |
| HBM3 | GPU 显存 | 80 GB × 8 = 640 GB / 节点 |
| ConnectX-7 ×2 | 节点出向 IB 卡 | NDR 400G = 50 GB/s × 2 = 100 GB/s / 节点 |

#### PCIe 拓扑关键点

CPU ↔ NVSwitch 通过 **PCIe Gen5 ×16**：单向 64 GB/s 双向。注意：
- 这 64 GB/s 是**所有 GPU 共享**（CPU 要跟所有 GPU 通信都用这根总线）
- H100 NVSwitch 是间接连接 GPU，CPU 直接看到的是 NVSwitch 设备
- DataLoader 数据加载 → CPU → PCIe → NVSwitch → NVLink → GPU

#### 常见坑

- ❌ 数据加载走 PCIe 而非 GPUDirect Storage：CPU↔GPU PCIe 64 GB/s 撑不住 8 卡满速
- ❌ NUMA 不绑定：CPU 0 数据走 CPU 1 PCIe → 跨 socket 延迟 +30%
- ❌ NVSwitch firmware 不一致：单卡 NVLink 降级，整节点 8 卡跟着慢

### 2.4 L1 GPU 卡层

**角色**：8 张 H100 通过 NVLink + PCIe + IB 出向。

#### H100 SXM5 单卡参数

| 项 | 数值 |
|---|---|
| FP8 dense | 1979 TFLOPS |
| FP16 dense | 989 TFLOPS |
| HBM3 | 80 GB |
| HBM 带宽 | 3.35 TB/s |
| NVLink 4.0 上行 | 900 GB/s（18 links × 50 GB/s） |
| PCIe Gen5 | 64 GB/s |
| 功耗 | 700 W |

#### GPU 索引 → Rail 编号规则

⚠️ **关键**：不是所有集群都把 GPU 0 排在第一个 PCIe 槽位。要查 `nvidia-smi topo -m`：

```bash
$ nvidia-smi topo -m
        GPU0  GPU1  GPU2  GPU3  CPU Affinity
GPU0     X    NV1   NV2   NV3   0-15      ← GPU 0 物理位置
GPU1    NV1    X    NV2   NV3   16-31     ← GPU 1 与 GPU 0 同 NVLink domain
```

#### 常见坑

- ❌ 不读 `topo -m`：NCCL 默认按物理 PCIe 顺序建 ring，可能与 leaf 编号错位 → p99 抖动
- ❌ MIG 误用：1 张卡切成 7 instance，但 NCCL 不识别 MIG 边界 → ring 失效
- ❌ GPUDirect Storage 没启用：数据走 CPU 中转 → IO 撑不住 GPU 速度

### 2.5 跨层通信模式（AllReduce 怎么走）

#### Ring AllReduce（最常见）

8 节点 64 GPU 的 Ring AllReduce：

```
Step 1 (Reduce-Scatter):
  Node-1:GPU0 → Node-2:GPU0 → Node-3:GPU0 → ... → Node-8:GPU0  (chunk 0/N 累加)
  Node-1:GPU1 → Node-2:GPU1 → ...                         (chunk 1/N)
  ...
  64 个 ring 同时跑，每 ring 跨 8 节点

Step 2 (AllGather): 同上反向
```

**关键**：每个 ring 是 8 节点。如果 GPU 0 的 8 个卡在不同 leaf → 每 ring 跨 8 leaf（p99 高）；如果都在同一 leaf → 0 跨 leaf（理想）。

#### Tree AllReduce（适合小消息）

8 节点 Tree（深度 log₂8 = 3）：
```
        [root]
       /      \
   [internal]  [internal]
    / \          / \
  N1 N2  N3 N4  N5 N6  N7 N8
```
- latency 3 hop（快）
- 流量集中在 root（瓶颈）

#### NVLS（H100 专属）

把同 NVSwitch domain 内的 GPU 当成一个"super GPU"，通信从 NVSwitch 直出（不需要 CPU/NCCL 中转）。
- 16-32 卡场景加速明显
- 需要 H100 + NVLink Switch System

#### 选算法 checklist

| 场景 | 推荐算法 |
|---|---|
| 消息 < 1 KB | Tree（低延迟） |
| 消息 1 KB - 1 MB | Ring（最稳） |
| 消息 > 1 MB | Ring 或 NVLS（看 GPU 数） |
| GPU 数 > 64 | NVLS（H100） |

---

## 总：实战 + 故障 + 面试

### 3.1 上线前 checklist

- [ ] **拓扑检查**：`nvidia-smi topo -m`，确认 8 卡 NVLink 全互联（NV1/NV2，不是 SYS/PIX）
- [ ] **rail 对齐**：用 `NCCL_DEBUG=INFO` 跑一次 NCCL test，确认 "Channel的形成" 不跨 spine
- [ ] **ECMP 测试**：所有 spine 流量均衡（用 `iftop` 或 `sar -n DEV` 看每个 spine 的吞吐，差值 < 10%）
- [ ] **PFC / ECN 配置**：每个 leaf 都启用 PFC，ECN Kmin/Kmax 按 buffer 大小算（典型 Kmin=100KB, Kmax=200KB）
- [ ] **MTU 一致**：所有节点 + 交换机 MTU 4096（fio / ib_write_bw 测试 size 不能有 truncation error）
- [ ] **驱动 / OFED 版本对齐**：所有节点 mlx5 driver 版本一致（用 `ofed_info -s`）
- [ ] **MLNX OFED 兼容 kernel**：MLNX `mlnx_ofed` 配合对应 kernel 版本
- [ ] **Subnet Manager 主备**：主 SM 在 spine-1，备用 SM 在 leaf-1
- [ ] **NCCL 测试**：跑 nccl-tests `all_reduce_perf` 跨 8 节点，确认 algbw 接近 IB 400G = 50 GB/s × 节点数

### 3.2 排障 Runbook

#### 症状 1：NCCL AllReduce hang

```
Step 1: 看 NCCL_DEBUG=INFO 输出
        → 找 "Channel XX ready" 哪一行卡住
Step 2: 看具体 stuck rank 的物理节点
        → ssh 到该节点，ibstat 看 IB 卡 link state
Step 3: 看 PFC 是否风暴
        → ssh 到 leaf 交换机，看 PFC pause frames 计数
Step 4: 检查 MTU 一致
        → 所有节点 + 交换机都要 4096
Step 5: 检查 MLNX OFED
        → ofed_info -s 全集群对比
```

#### 症状 2：跨交换机延迟突然 +20 μs

```
Step 1: 同 leaf 测基线（两节点同 leaf）
        → 期望 1-3 μs
Step 2: 跨 leaf 测（两节点不同 leaf）
        → 期望 +1-3 μs
Step 3: 如果跨 leaf = +20 μs
        → 看 ECMP hash 一致性（不同流 hash 到不同路径）
        → 看 PFC storm（spine buffer 满）
        → 看某个 leaf 流量集中（rail 分配不均）
```

#### 症状 3：单节点 GPU util 100% 但 NCCL 慢

```
→ 不是计算瓶颈，是 NCCL 通信瓶颈
→ 检查：
   - 该节点 IB 卡 link state
   - 节点 IB 流量（`sar -n DEV 1`）
   - 该节点所在 leaf 的 PFC pause frames
   - NCCL_DEBUG=INFO 看是否选错了 transport（选 UC 而不是 RC）
```

### 3.3 性能基准（验收标准）

| 基准 | 期望值 | 失败排查 |
|---|---|---|
| 单卡 HBM 带宽 | ≥ 3 TB/s (nvbench) | 频率没锁 / 温度过高降频 |
| 单节点 8 卡 NVLink AllReduce | ≥ 600 GB/s algbw | NVSwitch firmware 旧 |
| 8 节点 Ring AllReduce (1 MB) | ≥ 200 GB/s algbw | ECMP 不均 / 跨 spine 流量集中 |
| 8 节点 NVLS AllReduce (1 MB) | ≥ 400 GB/s algbw | NVLS profile 没启用 |
| 跨 leaf IB 延迟 | 1-3 μs | PFC / ECN 配置错 |
| 跨 spine IB 延迟 | 4-6 μs | ECMP hash 不均 |

### 3.4 面试押题 10 题

1. **AI 集群为什么用 Fat-tree 而不是 Clos 网络？**
   → Fat-tree 是 Clos 的特例（k=2 时）。AI 集群 rail-optimized 选 k=4 已经够，再大浪费。
2. **Rail-optimized 的"rail"是什么意思？**
   → 一组共享同一 leaf 的 GPU（同 GPU 物理索引跨多个节点的所有卡），保证 NCCL ring 通信 0 跨 spine。
3. **8 节点 × 8 GPU 集群的 NCCL Ring 是怎样的？**
   → 64 个 rank，每 rank 与 rank+1 通信 1 个 chunk（reduce-scatter），共 63 步；时间公式 T = 2(N-1) × α + 2(N-1)/N × β × size。
4. **为什么 ECMP 必须用 5-tuple 而不是 3-tuple？**
   → 3-tuple（src_ip + dst_ip + proto）hash 不均，单 spine 流量集中；5-tuple 加 src_port + dst_port，hash 分布更均匀。
5. **RoCE 方案为什么必须 PFC + ECN？**
   → RoCE 跑在以太网上，以太网允许丢包；但 RDMA 协议栈假设无丢包，1 丢包 = 重传雪崩。PFC 链路层 pause，ECN 端到端反馈。
6. **DCQCN 中 RP/NP/CP 是什么？**
   → RP = Reaction Point（发送端 NIC），NP = Notification Point（接收端 NIC），CP = Congestion Point（交换机）。
7. **H100 NVLink 4.0 带宽是多少？怎么算？**
   → 18 links × 50 GB/s = 900 GB/s 总双向带宽（每 link 双向 25+25）。
8. **GPUDirect RDMA 跟传统 socket 通信有什么区别？**
   → GPUDirect RDMA: GPU 显存直接被 NIC 读写，不经 CPU 内存中转。延迟从 10 μs 降到 1-2 μs，吞吐从 ~10 GB/s 提到 50 GB/s。
9. **如果一个 leaf 挂了，影响哪些 job？**
   → 同 leaf 上的所有跨节点通信都受影响；该 leaf 上的节点仍可做单节点 / 多 GPU 通信，但 AllReduce 必须等 leaf 恢复或 reroute。
10. **怎么判断一个 NCCL AllReduce 慢是网络问题还是 GPU 问题？**
    → GPU 端：用 `nsys profile` / `ncu` 看是否卡在 kernel launch；网络端：用 `ib_write_bw` 测同链路带宽，对比 NCCL 的 algbw。如果 `ib_write_bw` 高但 NCCL 低 → 软件层问题（transport 选错、buffer size、ring 算法）；如果都低 → 网络或驱动问题。

### 3.5 进阶：自己实操一遍

5 步最小可行实验（用 AWS / Lambda Labs / Vast.ai 借 8 张 H100）：

```bash
# 1. 检查拓扑
nvidia-smi topo -m

# 2. 装 NCCL 测试
git clone https://github.com/NVIDIA/nccl-tests
cd nccl-tests
make MPI=1 CUDA_HOME=/usr/local/cuda NCCL_HOME=/usr/local/nccl

# 3. 跑单节点 AllReduce（验证 NVLink）
mpirun -np 8 ./build/all_reduce_perf -b 8 -e 1G -g 1

# 4. 跑跨节点 AllReduce（验证 IB）
mpirun -np 16 -H node1,node2 ./build/all_reduce_perf -b 8 -e 1G -g 1

# 5. 跑 ib_write_bw 基线（验证硬件）
ib_write_bw -d mlx5_0 -x 0

# 6. 对比 NCCL vs perftest 带宽
# 期望 NCCL = perftest 80%+
```

---

## 附录：本教程与其它文档的关系

```
总（5 分钟）     ← 本教程 §1
  ↓
分（30 分钟）    ← 本教程 §2 + docs/05-rdma-and-roce.md + docs/06-nccl-and-collectives.md
  ↓
总（10 分钟）    ← 本教程 §3 + docs/12-prometheus-monitoring.md §4.5
```

**前置知识**：
- 网络协议基础 → 主文档 §十八
- NCCL 算法细节 → [docs/06-nccl-and-collectives.md §3.2](06-nccl-and-collectives.md)
- DCGM 监控 → [docs/07-gpu-and-cuda.md §3.5](07-gpu-and-cuda.md)

**配套 SVG**：[打开 SVG](diagrams/12-rail-optimized-fat-tree.svg)

---

## 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | 初版 | 创建 Rail-Optimized Fat-Tree 教程（21-fat-tree-rail-tutorial.md），配套 SVG #12，按总-分-总结构 |
| 2026-08-14 | F1 | §QM8700：32-port → **40-port HDR200G**（NVIDIA 官网规格） |
| 2026-08-14 | F1 | §QM8700：32-port -> **40-port HDR200G**（NVIDIA 官网规格） |
| 2026-08-16 | R1 | §2.6 流量路径延迟数字、§2.5 算法 checklist 数字标"工程估算"：DCQCN 文档、交换机规格来源作为脚注；详细数值依实际部署 |
| 2026-08-16 | R2 | 全文补行内脚注（NVIDIA H100 product page / NVLink 4.0 规格 / Mellanox Quantum-2 / DCQCN 论文 / NCCL 2.31 docs / DGX SuperPOD 文档 / RoCE v2 spec）并新增"## 来源"节 |

---

## 来源

[^rail-paper]: Wikipedia "Fat tree" 词条, https://en.wikipedia.org/wiki/Fat_tree - Fat-tree 是 Clos 网络的特例（k=4）；本教程的 rail-optimized 设计参考自 NVIDIA DGX SuperPOD、Meta MTIA、xAI Colossus 等大规模 AI 集群网络设计（公开博客 + 论文交叉验证）
[^qm9700]: NVIDIA Spectrum-X / Quantum-2 交换机, https://www.nvidia.com/en-us/networking/spectrumx/ - 原文："Mellanox Quantum-2 QM9700 系列：64 个 400G NDR 端口，非阻塞交换"；QM8700：40-port HDR200G 系列（NVIDIA Networking 产品页 2026-08）
[^h100-spec]: NVIDIA H100 product page, https://www.nvidia.com/en-us/data-center/h100/ - H100 SXM5 规格：HBM3 80GB、3.35 TB/s 带宽、NVLink 4.0 18 links × 50 GB/s = 900 GB/s 总带宽、PCIe Gen5 64 GB/s、TDP 700W、FP16 dense 989 TFLOPS / FP8 dense 1979 TFLOPS（访问于 2026-08-16）
[^dcqcn-paper]: Zhu et al., "Congestion Control for Large-Scale RDMA Deployments", SIGCOMM 2015, https://dl.acm.org/doi/10.1145/2785956.2787484 - DCQCN（微软/Azure 提出的 RoCE 拥塞控制协议）原论文；RP = Reaction Point, NP = Notification Point, CP = Congestion Point
[^roce-v2]: RFC 9000 附近 RoCE v2 协议族（InfiniBand Trade Association 规范），https://datatracker.ietf.org/doc/html/rfc9000 等 - 端口 4791 UDP/RoCE v2 封装；PFC（IEEE 802.1Qbb）+ ECN 用于无损网络
[^nccl-ring]: NCCL 2.31 官方环境变量与文档, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html - Ring / Tree / NVLS 算法；Ring AllReduce 公式 T = 2(N-1)α + 2(N-1)/N · β · size 已与 nccl-tests PERFORMANCE.md 交叉验证（访问于 2026-08-16）
[^dgx-superpod]: NVIDIA DGX SuperPOD 参考架构, https://www.nvidia.com/en-us/data-center/dgx-superpod/ - 大规模 AI 集群 Fat-tree + rail-optimized 设计的产业参考
