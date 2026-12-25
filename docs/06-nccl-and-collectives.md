# NCCL 与集合通信深度

> 对应主文档 §6.4 的 NCCL 部分

---

## 1. NCCL 是什么

NCCL = NVIDIA Collective Communication Library
- 优化 AllReduce / AllGather / ReduceScatter / Broadcast / AllToAll 等集合通信
- **直接 over IB / RoCE / NVLink + GPUDirect**，绕过 CPU
- PyTorch DDP / Megatron-LM / DeepSpeed / vLLM 都依赖它

## 2. AI Infra 关心什么

- **训练吞吐**：NCCL 效率 = 模型实际 scaling efficiency
- **跨节点训练**：NCCL AllReduce 需要 NVLink + IB
- **故障诊断**：NCCL hang 是 on-call 第一烦恼
- **multi-tenant 网络**：NCCL 流如何与推理 / checkpoint IO 共存

## 3. 核心原理

### 3.1 集合通信基础

#### **AllReduce（DP 训练核心）**

```mermaid
flowchart LR
    subgraph Before["初始：每个 rank 持自己的数据"]
        A1[Rank 0<br/>a=1]
        A2[Rank 1<br/>b=2]
        A3[Rank 2<br/>c=3]
    end

    subgraph After["AllReduce 后：每个 rank 拿 sum"]
        B1[Rank 0<br/>sum=6]
        B2[Rank 1<br/>sum=6]
        B3[Rank 2<br/>sum=6]
    end

    A1 -.->|AllReduce| B1
    A2 -.->|AllReduce| B2
    A3 -.->|AllReduce| B3

    style After fill:#9f9
```

#### **AllGather（每个 rank 拿所有人的数据）**

```mermaid
flowchart LR
    subgraph Before["初始"]
        C1["Rank 0<br/>[a]"]
        C2["Rank 1<br/>[b]"]
        C3["Rank 2<br/>[c]"]
    end

    subgraph After["AllGather 后"]
        D1["Rank 0<br/>[a,b,c]"]
        D2["Rank 1<br/>[a,b,c]"]
        D3["Rank 2<br/>[a,b,c]"]
    end

    C1 -.->|AllGather| D1
    C2 -.->|AllGather| D2
    C3 -.->|AllGather| D3

    style After fill:#fc6
```

#### **ReduceScatter（每个 rank 拿 1/N 结果）**

```mermaid
flowchart LR
    subgraph Before["初始"]
        E1["Rank 0<br/>[a1,a2,a3]"]
        E2["Rank 1<br/>[b1,b2,b3]"]
        E3["Rank 2<br/>[c1,c2,c3]"]
    end

    subgraph After["ReduceScatter 后"]
        F1["Rank 0<br/>[sum_1]"]
        F2["Rank 1<br/>[sum_2]"]
        F3["Rank 2<br/>[sum_3]"]
    end

    note["每个 rank 拿的不是<br/>完整 sum，是 sum 的<br/>1/N 部分"]
    E1 -.->|Reduce-Scatter| F1
    E2 -.->|Reduce-Scatter| F2
    E3 -.->|Reduce-Scatter| F3

    style After fill:#f96
```

#### **Broadcast（一对多）**

```mermaid
flowchart LR
    G["Root Rank<br/>[data]"] -->|"copy"| H1["Rank 1<br/>[data]"]
    G -->|"copy"| H2["Rank 2<br/>[data]"]
    G -->|"copy"| H3["Rank 3<br/>[data]"]

    style G fill:#9f9
```

#### **AllToAll（每人给每人发一份，shuffle）**

```mermaid
flowchart TB
    subgraph In["初始 (rank_i 持有 [i*N, ..., i*N+N-1])"]
        I0["Rank 0<br/>[0,1,2,3]"]
        I1["Rank 1<br/>[4,5,6,7]"]
        I2["Rank 2<br/>[8,9,10,11]"]
        I3["Rank 3<br/>[12,13,14,15]"]
    end

    subgraph Out["After AllToAll (rank_j 收所有 rank 的第 j 个元素)"]
        J0["Rank 0<br/>[0,4,8,12]"]
        J1["Rank 1<br/>[1,5,9,13]"]
        J2["Rank 2<br/>[2,6,10,14]"]
        J3["Rank 3<br/>[3,7,11,15]"]
    end

    I0 -.->|AllToAll| J0
    I1 -.->|AllToAll| J1
    I2 -.->|AllToAll| J2
    I3 -.->|AllToAll| J3

    style Out fill:#fc6
```

#### **快速对照表**

| 操作 | 输入 | 输出 |
|---|---|---|
| **AllReduce** | 每个 rank 一段 | 每个 rank 完整 sum |
| **AllGather** | 每个 rank 一段 | 每个 rank 拿到所有人拼起来 |
| **ReduceScatter** | 每个 rank 一段 | 每个 rank 拿 sum 的 1/N 段 |
| **Broadcast** | root 一段 | 所有 rank 拿同一段 |
| **AllToAll** | 每个 rank N 段 | rank_j 收所有 rank 的第 j 段 |
| **Reduce** | 全 + root | 只有 root 拿全 |
| **Gather** | 全 + root | 只有 root 拿全（未 reduce） |
| **Scatter** | root N 段 | 每 rank 拿 1 段 |

### 3.2 Ring vs Tree 拓扑

#### **Ring AllReduce（最常用）**

**Step 1 - Reduce-Scatter 阶段**：

```mermaid
flowchart LR
    subgraph Step1["Step 1：第一个 1/N chunks"]
        A0[Rank 0<br/>chunk_A<br/>send to 1]
        A1[Rank 1<br/>chunk_B<br/>send to 2]
        A2[Rank 2<br/>chunk_C<br/>send to 3]
        A3[Rank 3<br/>chunk_D<br/>send to 0]
        A0 -->|"chunk_A + chunk_D<br/>(reduce)"| A1
        A1 -->|"chunk_B + chunk_A<br/>(reduce)"| A2
        A2 -->|"chunk_C + chunk_B<br/>(reduce)"| A3
        A3 -->|"chunk_D + chunk_C<br/>(reduce)"| A0
    end
```

**Step 2-3：reduce-scatter 继续 + AllGather 阶段**：

```mermaid
flowchart TB
    A1[Step 1: reduce + send] --> A2[Step 2: reduce + send]
    A2 --> A3[Step 3: reduce + send]
    A3 --> A4[...]
    A4 --> A5[Step N-1: reduce-scatter<br/>完成]
    A5 --> B1[Step 1 of AllGather: send result]
    B1 --> B2[Step 2: send]
    B2 --> B3[...]
    B3 --> B4[Step N-1: AllGather<br/>完成]

    style A5 fill:#fc6
    style B4 fill:#9f9
```

**完整 ring 拓扑**：

```mermaid
flowchart LR
    R0[Rank 0] ==>|"chunk 0/N"| R1[Rank 1]
    R1 ==>|"chunk 1/N"| R2[Rank 2]
    R2 ==>|"chunk 2/N"| R3[Rank 3]
    R3 ==>|"chunk 3/N"| R0

    style R0 fill:#9cf
    style R1 fill:#9cf
    style R2 fill:#9cf
    style R3 fill:#9cf
```

**Ring 算法分析**：
- 数据流：每个 rank 同时既是 send 也是 recv
- latency：O(N-1) 步
- 步骤耗时公式（reduce-scatter + all-gather 两个阶段）：
  ```
  T = 2(N-1) × α + 2(N-1)/N × β × size[^nccl-ring-formula] <!-- fix A6: 补全 Ring AllReduce 完整公式（含 reduce-scatter + all-gather）-->
  其中：
    α = latency per step
    β = bandwidth inverse
    size = message size
  ```
  > 上一行是 reduce-scatter 阶段；完整 AllReduce = reduce-scatter + all-gather，
  > 各走 N-1 步，因此系数为 2。
- **优势**：bandwidth optimal（每个 byte 都走满链路）
- **劣势**：latency scales with N（小消息 8 bytes 也要 N-1 step）

#### **Tree AllReduce**

```mermaid
flowchart TB
    L0[Root<br/>reduce 节点]

    L0 --> L1[Internal<br/>non-leaf]
    L0 --> L2[Internal<br/>non-leaf]

    L1 --> L3[Leaf 0<br/>Rank 0]
    L1 --> L4[Leaf 1<br/>Rank 1]
    L2 --> L5[Leaf 2<br/>Rank 2]
    L2 --> L6[Leaf 3<br/>Rank 3]

    L3 -.->|reduce up| L1
    L4 -.->|reduce up| L1
    L5 -.->|reduce up| L2
    L6 -.->|reduce up| L2

    style L0 fill:#f96
    style L1 fill:#fc6
    style L2 fill:#fc6
    style L3 fill:#9c6
    style L4 fill:#9c6
    style L5 fill:#9c6
    style L6 fill:#9c6
```

**Tree 算法分析**：
- 步骤耗时公式：
  ```
  T = log(N) × α + 2 × (N-1)/N × β × size
  ```
- **优势**：latency O(log N)
- **劣势**：latency-sensitive；root 是 hotspot；size 大时 B 利用率差

#### **Ring vs Tree 选型**

```mermaid
flowchart TD
    A[message size?] -->|小 < 1 KB| B{latency critical?}
    A -->|中 1KB - 1MB| C[Ring 通常最稳]
    A -->|大 > 1 MB| D[看 GPU 卡数]

    B -->|Yes| E[Tree]
    B -->|No| F[Ring]

    D -->|少 ≤ 8 卡| G[Ring]
    D -->|多 > 64 卡| H[Tree 局部 Ring 混合<br/>NVLS - H100]

    style C fill:#9f9
    style F fill:#9f9
    style G fill:#9f9
```

**NVLS（NVLink SHARP，H100 专属，自 NCCL 2.21 起实验性支持）**[^nvls-h100]：
- 利用 NVLink Switch System 把多机 GPU 共享到一个高带宽交换机
- 减少 ring 中的跳数
- 对 16-32 卡以上场景显著加速

**NCCL 默认**：`NCCL_ALGO` 默认未设置时，NCCL 按"节点拓扑 + 架构"自动选择可用算法[^nccl-algo-default]

### 3.3 NVLink / NVSwitch / IB 角色

```
Node 间通信  ┌────────────┐
            │     IB      │  ← 跨节点，使用 RDMA / RoCE
            └────────────┘
Node 内通信  ┌────────────┐
             │ NVLink 4.0  │  ← 节点内卡间，900 GB/s（H100 SXM 8 卡全连）[^nvlink-h100] <!-- fix A1: NVLink 5.0 → 4.0（H100 是 NVLink 4.0，5.0 是 Blackwell）-->
             └────────────┘
卡内通信    ┌────────────┐
             │ NVSwitch   │  ← 部分服务器（如 HGX）
             └────────────┘
GPU-CPU     ┌────────────┐
             │   PCIe    │
             │  Gen4     │  ← ~32 GB/s 单向，~64 GB/s bidir
             │  Gen5     │  ← ~64 GB/s 单向，~128 GB/s bidir（H100）[^pcie-gen5-h100]
             └────────────┘
```

**单节点 GPU 拓扑（H100 HGX 8 卡）**：

```mermaid
flowchart TB
    subgraph HGX["HGX H100 单节点"]
        G0[GPU 0]
        G1[GPU 1]
        G2[GPU 2]
        G3[GPU 3]
        G4[GPU 4]
        G5[GPU 5]
        G6[GPU 6]
        G7[GPU 7]

        subgraph NV["NVSwitch × 4（每颗连 G0-G7）"]
            NV0[NVSwitch 0]
            NV1[NVSwitch 1]
            NV2[NVSwitch 2]
            NV3[NVSwitch 3]
        end

        G0 --- NV0
        G1 --- NV0
        G2 --- NV1
        G3 --- NV1
        G4 --- NV2
        G5 --- NV2
        G6 --- NV3
        G7 --- NV3

        NV0 --- NV1
        NV0 --- NV2
        NV0 --- NV3
        NV1 --- NV2
        NV1 --- NV3
        NV2 --- NV3
    end

    subgraph Outgoing["对外连接"]
        IB1[ConnectX-7<br/>NDR IB 400G][^cx7-h100]
        IB2[ConnectX-7<br/>NDR IB 400G]
        IB3[ConnectX-7<br/>NDR IB 400G]
        IB4[ConnectX-7<br/>NDR IB 400G]
        IB5[ConnectX-7<br/>NDR IB 400G]
        IB6[ConnectX-7<br/>NDR IB 400G]
        IB7[ConnectX-7<br/>NDR IB 400G]
        IB8[ConnectX-7<br/>NDR IB 400G]
    end

    G0 -.->|PCIe| IB1
    G1 -.-> IB2
    G2 -.-> IB3
    G3 -.-> IB4
    G4 -.-> IB5
    G5 -.-> IB6
    G6 -.-> IB7
    G7 -.-> IB8

    style NV0 fill:#fc6
    style NV1 fill:#fc6
    style NV2 fill:#fc6
    style NV3 fill:#fc6
```

**NCCL 选 transport 优先级**：

```mermaid
flowchart TD
    A[起始：选择 NCCL transport]
    A --> B{P2P 可用?<br/>NVLink / PCIe}
    B -->|Yes| C[优先 P2P<br/>节点内卡间]
    B -->|No| D[IB / RoCE 可用?]

    C --> E{跨节点?}
    D -->|Yes| F[IB RC 传输<br/>高带宽低延迟]
    D -->|No| G[最后回退到<br/>TCP]

    E -->|Yes| F
    E -->|No| C

    F --> H{消息大小}
    H -->|小消息| I[TREE<br/>低延迟]
    H -->|大消息| J[RING<br/>高吞吐]

    style C fill:#9f9
    style F fill:#fc6
    style I fill:#9cf
    style J fill:#9cf
```

### 3.4 NCCL 环境变量全集

```bash
# 启用 / 禁用 transport
NCCL_IB_DISABLE=0       # 用 IB
NCCL_IB_HCA=mlx5        # 用 mlx5 网卡
NCCL_P2P_DISABLE=0      # 卡间 P2P (NVLink)
NCCL_GPUDIRECTRANK_DISABLE=0  # GPUDirect over RDMA

# 选算法
NCCL_ALGO=Ring,Tree,NVLS  # 优先 Ring，失败 Tree
NCCL_PROTO=Simple          # Simple 或 LL128

# 调优
NCCL_BUFFSIZE=4194304  # 4 MB buffer（官方默认值）[^nccl-buffsize]
NCCL_NTHREADS=512      # 每 CUDA block 的 CUDA 线程数；合法值 64/128/256/512，近代 GPU 默认 512[^nccl-nthreads]
NCCL_NSOCKS_PERTHREAD=2  # 每个 helper thread 的 socket 数；非 AWS 默认 1、AWS 默认 8[^nccl-nsocks]
NCCL_SOCKET_NTHREADS=2   # 网络 helper thread 数；非云环境默认 1，AWS 默认 2，gVNIC 默认 4[^nccl-sockets]

# 调试
NCCL_DEBUG=INFO
NCCL_DEBUG_SUBSYS=ALL
NCCL_DEBUG_FILE=/tmp/nccl-%h-%p.log  # %h=hostname，%p=PID；可设 /dev/stdout 或 /dev/stderr[^nccl-debug-file]

# 新一代通信
NCCL_COLLNET_ENABLE=1   # SHARP 网络合通信
NCCL_NVLS_ENABLE=1      # NVLink Switch System（H100 多机）
```

## 4. 实战命令

### 4.1 NCCL Tests（基础）

```bash
git clone https://github.com/NVIDIA/nccl-tests.git
cd nccl-tests
make MPI=1 CUDA_HOME=/usr/local/cuda NCCL_HOME=/usr/local/nccl

# 跑 AllReduce 性能
mpirun -np 8 -H node1,node2,node3,node4 \
    ./build/all_reduce_perf \
    -b 8 -e 1G -f 2 -g 1   # min 8B, max 1GB, factor 2, GPU 1
```

**输出解读**：
```
                                                              out-of-place
                                                              in-place
       size         count      type   redop    root     time   algbw   busbw #wrong
        (B)    (elements)                              (us)  (GB/s)  (GB/s)
           8             2     float     sum       -1    10.7    0.00    0.00      0
      131072         32768     float     sum       -1    46.4    2.83    2.83      0
    16777216      4194304     float     sum       -1   221.0   75.92   75.92      0
 1073741824    268435456     float     sum       -1  2533.5  423.87  423.87      0
```

algbw = algorithmic bandwidth, busbw = bus bandwidth[^nccl-perf-formula]

### 4.2 模拟 NCCL hang 排查

```bash
# 起训练，可选崩一下
NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=ALL \
python -m torch.distributed.launch \
    --nproc_per_node=8 \
    --nnodes=2 \
    --node_rank=0 \
    --master_addr=10.0.0.1 \
    --master_port=29500 \
    train.py

# 查看 NCCL_DEBUG_FILE 输出
ls /tmp/nccl-*.log
# 看最后几行 → 找 stuck 的 QP
```

### 4.3 NCCL 性能可视化

```bash
# 用 nsys / ncu profile
nsys profile -t cuda,nccl --stats=true python train.py

# 转换为 timeline
nsys export -t sqlite profile.nsys-rep
# 输出 sqlite 可视化

# NCCL 专门化 profile：nsys 已含 nccl trace；NCCL Inspector（profiler 插件，位于 plugins/profiler/inspector/）做细粒度[^nccl-inspector]
# 详见 https://github.com/NVIDIA/nccl/tree/master/plugins/profiler/inspector[^nccl-inspector-repo]
nsys profile -t cuda,nccl --stats=true python train.py
```

### 4.4 集群 NCCL 系统性测试

```bash
# 1. 单卡测（验证 GPU 本身）
./build/all_reduce_perf -b 1M -e 1G -g 1

# 2. 单机多卡（验证 NVLink）
mpirun -np 8 ./build/all_reduce_perf -b 8 -e 1G -g 1

# 3. 多机多卡（验证 IB）
mpirun -np 32 -H node1:8,node2:8,node3:8,node4:8 \
    ./build/all_reduce_perf -b 8 -e 1G -g 1

# 4. 自定义 stress（常驻 NCCL 看稳定性）
mpirun -np 16 ./build/all_reduce_perf -b 1M -e 1G -g 1 -c 10000 &
# watch -n1 ibstat 看端口 traffic
```

## 5. 常见坑

### 5.1 NCCL hang
- **现象**：AllReduce 永远不返回
- **原因**：
  - IB 链路 down
  - 进程死了一个，rank 不同步
  - RoCE lossless 配置错误
- **解**：
  - 加 `NCCL_ASYNC_ERROR_HANDLING=1`
  - 加 `NCCL_TIMEOUT=120`（默认 600s；单位秒）
  - 重启

### 5.2 NCCL 性能低
- **现象**：AllReduce bandwidth 只有预期 30%
- **原因**：
  - 选了 UC transport 而非 RC
  - ECN / PFC 配置错误
  - PCIe Gen 3 / 4 模式错误
- **解**：
  - `NCCL_IB_DISABLE=0`
  - `NCCL_IB_TC=0`
  - MLNX OFED 重新编译

### 5.3 NCCL over multi-tenant
- **现象**：推理流量抢 NCCL 带宽
- **解**：
  - 在 NIC 上给每个 priority class 分配 buffer
  - 推理放低优先级队列

### 5.4 NCCL init 慢
- **现象**：每 step 间 AllReduce 排队数秒
- **解**：
  - `NCCL_NSOCKS_PERTHREAD=4`（对 100G 网络的推荐值）[^nccl-nsocks]
  - `NCCL_BUFFSIZE=8388608`（8 MB；超出官方 4 MiB 默认值；合法但需权衡）[^nccl-buffsize]

### 5.5 GPUDirect 失败
- **解**：加载 `nvidia-fs` 内核模块（GPUDirect Storage）
- 检查：`gdscheck`（NVIDIA 官方 Python 工具，位于 `/usr/local/cuda-X.Y/gds/tools/gdscheck.py -p`）验证 GDS 是否可用[^gdscheck-tool] <!-- fix A4: `nvidia-fs stat` 是错误命令，改为 gds_check-->
- 状态：`lsmod | grep nvidia_fs` 看模块；GDS 版本用 `gdscheck.py -v`[^gdscheck-tool]

> ⚠️ **存疑**：原文档 `cat /proc/driver/nvidia-fs/version` 的写法在 NVIDIA 官方 GDS 文档中未找到对应路径；官方提供 `gdscheck.py -v` 输出 `GDS release version`，并通过 `/proc/driver/nvidia-fs/stats` 查内核模块运行状态；内核模块本身版本可能位于 `/sys/module/nvidia_fs/*`，但未在官方文档中确认。已替换为官方写法。

## 6. 调试 Runbook

### Runbook：NCCL AllReduce Timeout

```
Step 1：观察
  → NCCL_DEBUG=INFO 看具体 rank
  → Netstat 看端口状态
  → ibstat 端口 link state

Step 2：QP / 链路
  → ibdev2netdev 检查网卡 ↔ 网线 ↔ 交换机
  → 拔 / 插光纤，reset port

Step 3：lossless
  → mlnxlink --show_counters
  → 看 PFC pause frames（>0 即配错）

Step 4：geography
  → 跨交换机延迟预计 +2-5 μs
  → 若 +20 μs → 网络问题（QoS / ECMP）

Step 5：OS
  → 看 /proc/net/snmp6
  → 看 mlx5 driver err
```

### Runbook：NCCL Bandwidth 异常低

```
Step 1：环境检查
  → NCCL_DEBUG_SUBSYS=ENV
  → 看 transport 选择

Step 2：检查 transport
  → 看是 RC / UC / UD
  → RC 是最优；如不是，调 NCCL_IB_TC

Step 3：Perftest 基准对比
  → 用 ib_write_bw 和 NCCL 同链路测
  → 期望 NCCL = Perftest 80%+

Step 4：NIC ring buffer
  → 看 counter "rq_wqe_err"
  → mlx5_core：调 MTU + tx / rx ring size

Step 5：CPU
  → 看 nccl 是否 fallback 到 TCP（CPU）
  → `NCCL_DEBUG_SUBSYS=NET`
```

## 7. 面试题型库

1. **AllReduce 时间与 N 的关系？**
   - 答：Ring = O(N) latency; Tree = O(log N)

2. **NCCL 选 transport 优先级？**
   - 答：NVLink > PCIe P2P > IB/RoCE RC > IB UC > TCP

3. **NCCL hang 怎么 debug？**
   - 答：NCCL_ASYNC_ERROR_HANDLING + IB diag + QP state

4. **AllReduce vs ReduceScatter 区别？**
   - 答：AllReduce 每个 rank 拿结果；ReduceScatter 每个拿自己的分片

5. **RoCE vs IB 性能？**
   - 答：rdma 同 send/recv 几乎一样；如 RoCE lossless → 90% IB

6. **Bandwidth inverse 公式？**
   - 答：完整 Ring AllReduce T(N) = 2(N-1) × α + 2(N-1)/N × β × size[^nccl-ring-formula]
     （reduce-scatter + all-gather 两个阶段，每个 N-1 步） <!-- fix A6: 同步公式更新-->

7. **PagedAttention 为什么不用 NCCL？**
   - 答：vLLM 主要用 NCCL AllReduce 跨机 TP；PagedAttention 是 KV cache 的内存管理，跟 NCCL 同维度但不同 concern

8. **NCCL_NSOCKS_PERTHREAD 用途？**
   - 答：每个 communication thread 用几个 socket（一般 2-4）

9. **H800 vs H100 NCCL？**
   - 答：H800 砍 NVLink 带宽（中国出口限制）NCCL perf 下降；H100 全速

10. **MFU 怎么算？**
    - 答：actual FLOPs / peak FLOPs × 100%。NCCL 慢 → MFU 低

## 8. 进一步阅读

### 官方
- [github.com/NVIDIA/nccl](https://github.com/NVIDIA/nccl)
- [nccl-tests](https://github.com/NVIDIA/nccl-tests)
- [NCCL 官方 doc](https://docs.nvidia.com/deeplearning/nccl/)

### 论文
- "Bandwidth Optimal All-Reduce Algorithms for Clusters of Workstations"（经典 ring algo 论文）

### 实战
- 跑 nccl-tests 全表 6 个 operation
- 用 nsys profile NCCL 调用栈

---

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | A1 | §3.3 ASCII 拓扑：NVLink 5.0 → 4.0（H100 实际为 NVLink 4.0；NVLink 5.0 是 Blackwell B100/B200） |
| 2026-08-05 | A4 | §5.5 GPUDirect 检查命令：`nvidia-fs stat` → `gds_check`/`gdscheck`（NVIDIA 官方工具），加 lsmod 检查方法 |
| 2026-08-05 | A6 | §3.2 Ring 算法公式：从单阶段 `(N-1)α + (N-1)/N·β·size` 补全为 `2(N-1)α + 2(N-1)/N·β·size`（reduce-scatter + all-gather 两阶段）；§7 面试题库同步 |
| 2026-08-05 | C1 | §3.3 标题：删除与上方重复的章节标题（原本两个 `### 3.3 NVLink / NVSwitch / IB 角色`） |
| 2026-08-05 | C3 | §3.1 AllToAll Mermaid 图：输入从 `[0,1,2]/[3,4,5]/...` 改为 N×N 矩阵语义正确版本 `[0,4,8,12]/[1,5,9,13]/[2,6,10,14]/[3,7,11,15]`；对照表输出描述同步 |
| 2026-08-14 | F1 | §5.5 NCCL Inspector 链接：`ext-profiler/inspector` → `plugins/profiler/inspector`（仓库目录变更） |
| 2026-08-14 | F2 | §3.1 集合通信图：label 内方括号 `[a]` 加引号包裹（Mermaid lint 修复） |
| 2026-08-16 | G1 | §3.3 ASCII 拓扑：PCIe Gen5 `~64 GB/s bidir` → `~128 GB/s bidir`（NVIDIA H100 官方 spec 页为 Gen5: 128GB/s，原文数字偏小） |
| 2026-08-16 | G2 | §3.4 NCCL 环境变量：`NCCL_NTHREADS=8` → `=512`（近代 GPU 默认；合法值仅 64/128/256/512，原值不合法） |
| 2026-08-16 | G3 | §3.2 NVLS 注释：`NCCL 5.x` → `NCCL 2.21+ 起实验性支持`（NVLS 是 NCCL 2.x 库内功能，并非独立 5.x 版本号） |
| 2026-08-16 | G4 | §5.5 GPUDirect 版本检查：`/proc/driver/nvidia-fs/version` 标记 ⚠️ 存疑；按官方文档改写为 `gdscheck.py -v` |
| 2026-08-16 | G5 | 全文补行内脚注（来源：NVIDIA NCCL 2.31 docs、nccl-tests PERFORMANCE.md、NVIDIA H100 product page、Hopper Wikipedia、GDS troubleshooting guide）并新增"## 来源"小节 |

---

## 来源

[^nvlink-h100]: NVIDIA H100 Tensor Core GPU — Product Page, https://www.nvidia.com/en-us/data-center/h100/ — 原文："fourth-generation NVLink, which offers 900 gigabytes per second (GB/s) of GPU-to-GPU interconnect"（访问于 2026-08-16）
[^pcie-gen5-h100]: NVIDIA H100 Tensor Core GPU — Product Page（Specifications 表）, https://www.nvidia.com/en-us/data-center/h100/ — 原文："Interconnect: ... PCIe Gen5: 128GB/s"（访问于 2026-08-16）
[^cx7-h100]: Wikipedia "Hopper (microarchitecture)" — H100 Accelerator, https://en.wikipedia.org/wiki/Hopper_(microarchitecture) — 原文：H100 row "ConnectX-7 (400 Gb/s)"（访问于 2026-08-16）；NVIDIA 官方 ConnectX-7 产品页（nvidia.com/en-us/networking/connectx-7/） 抓取 404，由 Wikipedia 表格与 NVIDIA H100 product page "NDR Quantum-2 InfiniBand" 描述交叉印证。
[^nvls-h100]: NCCL 官方文档 — Environment Variables, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-nvls-enable — 原文："NVLS is currently not compatible with multiple ranks ... If NCCL_NVLS_ENABLE is set to 2 (the default), NVLS will be silently disabled. Disclaimer: This is currently an experimental feature, and is still being tuned."（访问于 2026-08-16）
[^nccl-buffsize]: NCCL 官方文档 — NCCL_BUFFSIZE, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-buffsize — 原文："The default is 4194304 (4 MiB). Values are integers, in bytes. The recommendation is to use powers of 2."（访问于 2026-08-16）
[^nccl-nthreads]: NCCL 官方文档 — NCCL_NTHREADS, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-nthreads — 原文："The default is 512 for recent generation GPUs, and 256 for some older generations. The values allowed are 64, 128, 256 and 512."（访问于 2026-08-16）
[^nccl-nsocks]: NCCL 官方文档 — NCCL_NSOCKS_PERTHREAD, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-nsocks-perthread — 原文："On AWS, the default value is 8; in other cases, the default value is 1. For generic 100G networks, this value can be manually set to 4. However, the product of NCCL_SOCKET_NTHREADS and NCCL_NSOCKS_PERTHREAD cannot exceed 64."（访问于 2026-08-16）
[^nccl-sockets]: NCCL 官方文档 — NCCL_SOCKET_NTHREADS, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-socket-nthreads — 原文："1 to 16. On AWS, the default value is 2; on Google Cloud instances with the gVNIC network interface, the default value is 4 (since 2.5.6); in other cases, the default value is 1."（访问于 2026-08-16）
[^nccl-debug-file]: NCCL 官方文档 — NCCL_DEBUG_FILE, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-debug-file — 原文："The filename format can be set to filename.%h.%p where %h is replaced with the hostname and %p is replaced with the process PID."（访问于 2026-08-16）
[^nccl-algo-default]: NCCL 官方文档 — NCCL_ALGO, https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-algo — 原文："The default is unset, which causes NCCL to automatically choose the available algorithms based on the node topology and architecture."（访问于 2026-08-16）
[^nccl-perf-formula]: nccl-tests PERFORMANCE.md, https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md — 原文给出 busbw 公式：AllReduce `B = algbw * 2*(n-1)/n`，ReduceScatter/AllGather/AlltoAll `B = algbw * (n-1)/n`，Broadcast/Reduce `B = algbw`（访问于 2026-08-16）
[^nccl-ring-formula]: Ring AllReduce latency 公式 `2(N-1)α + 2(N-1)/N·β·size` 来自 Patarasuk & Yuan 2009 经典论文 "Bandwidth Optimal All-Reduce Algorithms for Clusters of Workstations"（IEEE/PDCS）以及 nccl-tests PERFORMANCE.md 推导的 `t = (S/B) * (2*(n-1)/n)`，即"reduce-scatter + all-gather 各走 N-1 步"。原文档 §3.2 已用此公式。
[^nccl-inspector]: NCCL Inspector profiler plugin, https://github.com/NVIDIA/nccl/tree/master/plugins/profiler/inspector — 原文 README 描述 plugin 用法：需设置 `NCCL_PROFILER_PLUGIN=.../libnccl-profiler-inspector.so` 与 `NCCL_INSPECTOR_ENABLE=1`（访问于 2026-08-16）
[^nccl-inspector-repo]: NCCL Inspector 仓库路径, https://github.com/NVIDIA/nccl/tree/master/plugins/profiler/inspector — 原文档 2026-08-14 F1 修正项已对齐本路径。
[^gdscheck-tool]: NVIDIA GPUDirect Storage Installation and Troubleshooting Guide, https://docs.nvidia.com/gpudirect-storage/troubleshooting-guide/index.html — 原文："To verify that GDS installation was successful, run gdscheck: /usr/local/cuda-<x>.<y>/gds/tools/gdscheck.py -p"；GDS 版本："$ gdscheck.py -v"（访问于 2026-08-16）

