# RDMA / RoCE / PFC / ECN 深度

> 对应主文档 §6 的 RDMA + §18 网络层基础

---

## 0. 包内部细节（深度可视化）

> 下面的 3 张图把"一个包穿过交换机"、"包长什么样"、"ECMP 怎么分流"画出来，是面试手绘白板的高频考点。

### 0.1 单交换机 Packet Pipeline

> 📐 图示：[打开 SVG](diagrams/26-switch-packet-pipeline.svg)

<img src="diagrams/26-switch-packet-pipeline.svg" alt="单交换机 Packet Pipeline" width="100%">

### 0.2 RoCEv2 包头 9 层结构

> 📐 图示：[打开 SVG](diagrams/27-rocev2-packet-header.svg)

<img src="diagrams/27-rocev2-packet-header.svg" alt="RoCEv2 包头 9 层结构" width="100%">

### 0.3 ECMP 5-Tuple Hash 计算

> 📐 图示：[打开 SVG](diagrams/28-ecmp-hash-computation.svg)

<img src="diagrams/28-ecmp-hash-computation.svg" alt="ECMP 5-Tuple Hash 计算" width="100%">

### 0.4 系统级数据流 · 瓶颈识别（宏观）

> 📐 图示：[打开 SVG](diagrams/29-data-flow-system-view.svg)
>
> 这张图是**找瓶颈用的 dashboard**：全 64 GPU 拓扑 + 单流追踪 + 3 种流量场景 + 3 个瓶颈量化。

<img src="diagrams/29-data-flow-system-view.svg" alt="AI 集群数据流系统级宏观视图（找瓶颈）" width="100%">

### 0.5 替代拓扑：Dragonfly+（解决 Spine 瓶颈）

> 📐 图示：[打开 SVG](diagrams/30-dragonfly-vs-fattree.svg)
>
> 当集群扩到 500+ GPU，spine 真的撑不住时，用 Dragonfly+ 的"全球链路"替代集中式 spine。

<img src="diagrams/30-dragonfly-vs-fattree.svg" alt="Fat-Tree vs Dragonfly+：当 Spine 成为瓶颈" width="100%">

### 0.6 Dragonfly+ 完整拓扑（4 组 × 4 leaf = 16 leaf / 256 GPU）

> 📐 图示：[打开 SVG](diagrams/31-dragonfly-full-topology.svg)
>
> 4 个 Group（每个 Group 4 个 leaf），组内全互联，组间通过 global link 直连。包含 3 种典型流量场景路径（intra-group / cross-group direct / cross-group VLB）。

<img src="diagrams/31-dragonfly-full-topology.svg" alt="Dragonfly+ 完整拓扑 + 3 种流量场景" width="100%">

### 0.7 决策矩阵 · 6 维度对比（成本 / 配置 / 监控 / 恢复 / 性能 / 生态）

> 📐 图示：[打开 SVG](diagrams/32-topology-decision-matrix.svg)
>
> 不是二选一。每行 1 个维度，给出量化数字 + 实操建议。

<img src="diagrams/32-topology-decision-matrix.svg" alt="Fat-Tree vs Dragonfly+ 6 维度决策矩阵" width="100%">

### 0.8 Blueprint 风格版（工程蓝图版，firesworks-tech-graph · Style 3）

> 同样的内容用 Blueprint 风格重画：深色背景 + 网格 + cyan 配色 + 等宽字体 + 工程标题块。适合正式文档 / 演示文稿 / 打印。
>
> 生成工具：`@yizhiyanhua-ai/fireworks-tech-graph` (Style 3: Blueprint)

#### ① Rail-Optimized Fat-Tree（Blueprint 版）

> 📐 图示：[打开 SVG](diagrams/33-fattree-rail-blueprint.svg)

<img src="diagrams/33-fattree-rail-blueprint.svg" alt="Rail-Optimized Fat-Tree (Blueprint)" width="100%">

#### ② Data Flow System View + 瓶颈分析（Blueprint 版）

> 📐 图示：[打开 SVG](diagrams/34-dataflow-blueprint.svg)

<img src="diagrams/34-dataflow-blueprint.svg" alt="Data Flow System View (Blueprint)" width="100%">

#### ③ Dragonfly+ 完整拓扑（Blueprint 版）

> 📐 图示：[打开 SVG](diagrams/35-dragonfly-blueprint.svg)
>
> 关键：每组都跟**其他 3 组全连**（6 group pairs × 4 links = 24 global links），不是"相邻"才连。
>
> 端口分配：每个 leaf 用 3 个 port 分别连 B/C/D 各 1 个 leaf。

<img src="diagrams/35-dragonfly-blueprint.svg" alt="Dragonfly+ Full Topology (Blueprint)" width="100%">

---

## 1. RDMA 三种实现方式

### 1.1 InfiniBand (IB)
- **专用网络**：专用网卡 + 专用交换机
- **最高带宽**：XDR 800 Gbps（2025+）[^ib-xdr]
- **优势**：offload 全 NIC，CPU 占用极低
- **劣势**：贵，专用

### 1.2 RoCE (RDMA over Converged Ethernet)
- 在标准以太网上跑 RDMA
- **RoCE v1**：L2 封装（Ethernet 帧头），不能跨路由（同 L2 子网）
- **RoCE v2 / RRoCE**：UDP/IP 封装，可路由（RRoCE = Routable RoCE，是 IBTA 给 RoCE v2 的官方别名） <!-- fix E1: 注明 RRoCE 是 RoCE v2 别名-->
- **核心需求**：**lossless 链路**（PFC + ECN）

### 1.3 iWARP
- 在 TCP/IP 上跑 RDMA
- 性能最差，但可走标准 TCP 网络跨公网
- AI 几乎不用

## 2. Why AI Infra 关心

- **NCCL AllReduce over IB/RoCE** 是训练 IO 的基础
- AI 集群非 RDMA 不可（GPT-N 训练基本都依赖）
- **RoCE 部署最容易出问题**：PFC 误配置 → p99 爆炸

## 3. 核心原理

### 3.1 RDMA Verbs（教学简化 4 种数据 + 2 个 atomic；实际 libibverbs opcode 更多） <!-- fix C2: 补充更多 opcode-->

```c
// IB Verbs 核心 API（C libibverbs）
struct ibv_context *ctx = ibv_open_device(device_id);

// 创建 QP（Queue Pair = send + receive queue）
struct ibv_qp *qp = ibv_create_qp(pd, qp_init_attr);

// 注册内存区域（MR = Memory Region）
struct ibv_mr *mr = ibv_reg_mr(pd, buffer, size,
                               IBV_ACCESS_LOCAL_WRITE |
                               IBV_ACCESS_REMOTE_WRITE |
                               IBV_ACCESS_REMOTE_READ);

enum ibv_wr_opcode {
    IBV_WR_SEND,                  // send（需要在远端 recv 配对）
    IBV_WR_RDMA_WRITE,            // 远端内存直接写
    IBV_WR_RDMA_READ,             // 远端内存直接读
    IBV_WR_ATOMIC_CMP_AND_SWP,    // 原子比较并交换
    IBV_WR_ATOMIC_FETCH_AND_ADD,  // 原子取并加
    IBV_WR_LOCAL_INV,             // 本地 MR 失效（不算数据传输 verb）
};

// verb 工作队列提交 wr
struct ibv_send_wr wr = {
    .opcode = IBV_WR_RDMA_WRITE,
    .wr.rdma.remote_addr = remote_buf,
    .wr.rdma.rkey = remote_mr->rkey,
    .sg_list = &sge,
    .num_sge = 1,
};
ibv_post_send(qp, &wr, &bad_wr);
```

### 3.2 transport 类型

| transport | 适用 | 性能 | 复杂性 |
|---|---|---|---|
| **RC** (Reliable Connection) | 主流，最稳 | 最佳 | 中 |
| **UC** (Unreliable Connection) | 少用 | 中 | 低 |
| **UD** (Unreliable Datagram) | 多对多场景（multicast / OOB）| 差 | 低 |

### 3.3 RoCE lossless 三件套

#### A. **PFC (Priority Flow Control)**[^pfc-ieee]

8 个 priority class，每个可独立 pause。

**PFC 工作原理（状态机）**：

```mermaid
stateDiagram-v2
    [*] --> Normal_Traffic
    Normal_Traffic: 正常转发<br/>buffer < Kmin
    Normal_Traffic --> Buffer_Building: 突发流量<br/>buffer > Kmin
    Buffer_Building: buffer 累积<br/>等待阈值
    Buffer_Building --> PAUSE_Sent: buffer > xoff 阈值<br/>触发 PFC（独立于 ECN 的 Kmin/Kmax）
    PAUSE_Sent: 发送 PAUSE 帧<br/>上游链路
    PAUSE_Sent --> Upstream_Holding: 上游收到<br/>buffer 不再涨
    Upstream_Holding --> Normal_Traffic: 上游 buffer<br/>下降到 Kmin
    Upstream_Holding --> PFC_Watchdog: 超时未恢复<br/>watchdog 介入

    note right of PAUSE_Sent
        注意：pause 是 hop-by-hop
        上游会停整个 priority class
    end note

    note right of PFC_Watchdog
        防止 PFC storm
        超时停掉，告警
    end note
```

**PFC 队头阻塞（HOL blocking）问题**：

```mermaid
flowchart LR
    P1[Priority 3<br/>训练 NCCL<br/>AI 高优] -->|共享 port| S1[Switch Port]
    P2[Priority 4<br/>推理流量<br/>❌ 被 pause] -->|共享 port| S1
    P3[Priority 5<br/>存储流量<br/>❌ 被 pause] -->|共享 port| S1

    S1 -.突发拥塞触发 PFC priority 3.-> S1

    style P2 fill:#faa
    style P3 fill:#faa
    style P1 fill:#9f9
```

**部署示例**（以 H3C 交换机为例）：
```bash
system-view
interface Ten-GigabitEthernet1/0/1
 priority-flow-control 3 enable
 priority-flow-control watchdog enable
 priority-flow-control watchdog timeout 100
```

**关键参数**：
- `headroom`：预留 buffer（防 PFC storm）
- `pause-threshold`：buffer 达到这个比例触发 pause

#### B. **ECN (Explicit Congestion Notification)**

不丢包，标记：

**ECN 完整流程（sequence diagram）**：

```mermaid
sequenceDiagram
    participant Sender as 发送端 NIC
    participant Switch as 交换机
    participant Receiver as 接收端 NIC
    participant RP as 发送端的 RP

    Sender->>Switch: 1. 发送 RoCE 数据包
    Note over Switch: 2. buffer 涨到 Kmin 阈值
    Switch-->>Sender: 3. 在 IP 头标记 ECN bit<br/>(NOT drop, just mark)
    Switch->>Receiver: 4. 数据包转交
    Receiver->>Sender: 5. 构造 CNP 包<br/>(Congestion Notification Packet)
    Sender->>RP: 6. NIC 触发
    RP->>RP: 7. alpha 量化降速<br/>(PI 控制器简化模型)
    Note over RP: 8. 经过 alpha/beta 计时器<br/>逐步恢复速率

    rect rgb(220, 240, 255)
        Note over Sender,RP: 这是 DCQCN 算法的反馈环
    end
```

**ECN buffer threshold 关系**：

```mermaid
block-beta
    columns 5
    block:scale["Switch Buffer 状态"]
        columns 3
        idle["空闲\n<K_min"]
        warning["警告\nK_min → K_max"]
        congested["拥塞\n≥K_max\n触发 ECN"]
    end
```

**部署参数**（经验值，需按交换机 buffer 实测标定）：
```
ECN 阈值: Kmin ~100 KB、Kmax ~200 KB（典型，非标准）
PFC 阈值: xoff/xon（由交换机队列 buffer 决定，独立于 ECN 阈值）
buffer_drain_rate: 按实际队列排空速率配置（单位应为 Gb/s 量级）
```

#### C. **DCQCN (Data Center Quantized CN)**[^dcqcn-paper]

ECN 的实际端到端算法：
- **Reaction point (RP)**：发送端 NIC，收到 CNP → 用近似 PI 控制器（实际是 alpha-gamma 量化 + 速率恢复 timer，论文里常被简化叫 PI）降速 <!-- fix E3: DCQCN 实际是 alpha-gamma，非严格 PI-->
- **Notification point (NP)**：接收端 NIC，ECN 包转 CNP
- **Congestion point (CP)**：交换机

**DCQCN 速率控制时序**：

```mermaid
sequenceDiagram
    participant App as 应用
    participant RP as 发送端 NIC
    participant CP as 交换机 (CP)
    participant NP as 接收端 NIC

    App->>RP: 正常速率 R_current
    CP->>NP: ECN 标记
    NP->>RP: CNP 包
    Note over RP: 收到 CNP<br/>R_target = R_current × (1 - α/2)<br/>α 为量化步长（DCQCN 论文公式）
    RP->>App: 速率骤减

    Note over RP: 等待 β 时间<br/>β timer

    alt 仍收到 CNP
        RP->>RP: 再次降速<br/>α 递增（α ← α + Δα, Δα=1/1024）<br/>R_target = R_current × (1 - α/2)
    else β 时间到无 CNP
        Note over RP: 恢复尝试
        RP->>RP: 速率增加<br/>R_current += 速率步长
    end

    Note over App,RP: 速率控制核心: alpha 量化降速 +<br/>beta 计时器恢复（近似 PI 控制器）
```

**DCQCN 三个角色拓扑**：

```mermaid
flowchart LR
    subgraph "Send Node"
        App[App<br/>NCCL send]
        RP["RP<br/>(Reaction Point)<br/>发送端 NIC<br/>PI controller"]
    end

    subgraph "Switch"
        CP["CP<br/>(Congestion Point)<br/>= 出端口 buffer"]
    end

    subgraph "Recv Node"
        NP["NP<br/>(Notification Point)<br/>接收端 NIC"]
        Buffer[接收缓冲]
    end

    App --> RP
    RP ==>|RoCE| CP
    CP --> Buffer
    Buffer --> NP
    NP -.->|CNP 包| RP

    style RP fill:#f96
    style CP fill:#fc6
    style NP fill:#9c6
```

**部署 CNP 接收需要硬件支持**（ConnectX-5+）。

### 3.4 关键网络拓扑

#### Fat-tree（AI 集群首选）

```
       Spine
      /  |  \
     /   |   \
    /    |    \
   Leaf  Leaf  Leaf
   |   \ | /  |  \
   N    N    N   N   ← compute nodes
```

**Fat-tree 三层结构（Mermaid 详细）**：

```mermaid
flowchart TB
    subgraph Core["Spine 层（核心层）"]
        C1[Spine Switch 1<br/>100/200/400GE]
        C2[Spine Switch 2<br/>100/200/400GE]
        C3[Spine Switch N<br/>...]
    end

    subgraph Leaf["Leaf 层（接入层）"]
        L1[Leaf Switch 1]
        L2[Leaf Switch 2]
        L3[Leaf Switch 3]
        L4[Leaf Switch N]
    end

    subgraph Compute["Compute Nodes（计算节点）"]
        N1[Node 1<br/>8× H100]
        N2[Node 2]
        N3[Node 3]
        N4[Node 4]
        N5[Node 5]
        N6[Node 6]
    end

    C1 === L1
    C1 === L2
    C1 === L3
    C1 === L4
    C2 === L1
    C2 === L2
    C2 === L3
    C2 === L4

    L1 --- N1
    L1 --- N2
    L2 --- N3
    L2 --- N4
    L3 --- N5
    L3 --- N6

    style C1 fill:#f96
    style C2 fill:#f96
    style L1 fill:#9c6
    style L2 fill:#9c6
    style L3 fill:#9c6
    style L4 fill:#9c6
```

**Rail-optimized（AI 训练专用 fat-tree 优化）**：

> 📐 **详细架构图（SVG）** — 64-GPU HGX H100 集群，2 spine × 4 leaf，8 节点 rail-aligned。
> <!-- fix E_render_b: 图片必须在 blockquote 外面才能稳定渲染；
     GitHub / VSCode 对 blockquote 里的 ![]() 支持不一致 -->

<img src="diagrams/12-rail-optimized-fat-tree.svg" alt="Rail-Optimized Fat-Tree · 64-GPU AI Cluster" width="100%">

简化版（Mermaid，仅做概念示意）：

```mermaid
flowchart LR
    Note["同一台机架内的 N 张卡<br/>走 Intra-rail（最快）"]
    N1[Compute Node 1<br/>卡 0,1,2,3,4,5,6,7]
    N2[Compute Node 2<br/>卡 0,1,2,3,4,5,6,7]
    N3[Compute Node 3<br/>卡 0,1,2,3,4,5,6,7]
    N4[Compute Node 4<br/>卡 0,1,2,3,4,5,6,7]

    N1 -->|"卡 0 → N2 卡 0<br/>同 rail 400G NDR<br/>= 50 GB/s"| N2
    N1 -->|"卡 0 → N3 卡 1<br/>跨 rail 走上层<br/>spine 转 1 跳"| N3
    N2 -->|"卡 0 → N3 卡 0<br/>同 rail"| N3

    style N1 fill:#9f9
    style N2 fill:#9f9
    style N3 fill:#f96
    style N4 fill:#fc6
```

#### Dragonfly+（最新大规模）[^dragonfly]

```
Group 1                       Group 2
  ↕ ↕ ↕  ─link─   ─link─   ↕ ↕ ↕
N  N  N                    N  N  N
```

**Dragonfly+ 完整图示**：

```mermaid
flowchart TB
    subgraph G1["Group 1 (e.g. 8 racks × 32 nodes)"]
        G1N1[Node]
        G1N2[Node]
        G1N3[Node]
        G1N4[Node]
    end

    subgraph G2["Group 2"]
        G2N1[Node]
        G2N2[Node]
        G2N3[Node]
        G2N4[Node]
    end

    subgraph G3["Group 3"]
        G3N1[Node]
        G3N2[Node]
        G3N3[Node]
    end

    G1N1 <-.->|local link| G1N2
    G1N1 <-.->|local link| G1N3
    G1N2 <-.->|local link| G1N4
    G2N1 <-.->|local link| G2N2
    G3N1 <-.->|local link| G3N2

    G1N1 ==>|global link| G2N1
    G1N2 ==>|global link| G3N1
    G2N2 ==>|global link| G3N2

    style G1N1 fill:#9f9
    style G2N1 fill:#9f9
    style G3N1 fill:#9f9
```

成本 / 带宽 trade-off 优于 fat-tree。

**RDMA 完整协议栈对照（横向比较）**：

```mermaid
flowchart TB
    subgraph IB["InfiniBand (IB)"]
        IB1[应用层 Verbs]
        IB2[IB Transport]
        IB3[专用 IB 网络]
        IB1 --> IB2 --> IB3
    end

    subgraph RoCE["RoCE v2"]
        RC1[应用层 Verbs]
        RC2[RDMA over Ethernet<br/>UDP/IP 封装]
        RC3[标准 Ethernet<br/>+ Lossless 配置 PFC/ECN]
        RC1 --> RC2 --> RC3
    end

    subgraph iWARP["iWARP"]
        IW1[应用层 Verbs]
        IW2[iWARP<br/>基于 TCP]
        IW3[标准 Ethernet<br/>可跨公网]
        IW1 --> IW2 --> IW3
    end

    style IB1 fill:#9f9
    style RC1 fill:#fc6
    style IW1 fill:#f96
```

## 4. 实战命令

### 4.1 设备发现与诊断

```bash
# 看 IB 设备
ibstat                # 一台机器的所有 IB 端口信息
ibv_devinfo            # 详细设备能力
iblinkinfo             # 全 fabric 网络拓扑

# 看端口状态
cat /sys/class/infiniband/mlx5_0/ports/1/state
cat /sys/class/infiniband/mlx5_0/ports/1/rate
cat /sys/class/infiniband/mlx5_0/ports/1/counters/*

# 端口 counter（含 PFC / ECN）
mlx5_port_counters -d /dev/infiniband/uverbs0 -p 1
```

### 4.2 性能基准

```bash
# perftest 工具集（RDMA 黄金标准）
# 1. IB send / receive latency
ib_send_bw -d mlx5_0 -x 0
# 2. IB write latency / bandwidth
ib_write_bw -d mlx5_0 -x 0
# 3. IB read latency / bandwidth
ib_read_bw -d mlx5_0 -x 0
# 4. IB atomic
ib_atomic_bw -d mlx5_0 -x 0

# 默认报 GB/s；--report_gbits 出 Gbps
ib_send_bw -d mlx5_0 --report_gbits
```

### 4.3 RoCE 模式切换（CX4/CX5）

```bash
# 默认 RoCE v2（IP-based）
cma_roce_mode -d mlx5_0 -p 1 -m 2

# 强行 RoCE v1（如果上层不支持 UDP）
cma_roce_mode -d mlx5_0 -p 1 -m 1

# 设置 RoCE UDP port（默认 4791）[^roce-udp]
cma_set_udp_port -d mlx5_0 -p 1 -port 4791
```

### 4.4 NCCL over IB/RoCE

```bash
# NCCL 配置环境变量
export NCCL_IB_DISABLE=0                # 用 IB
export NCCL_IB_HCA=mlx5                 # 用 mlx5
export NCCL_NET_GDR_LEVEL=4            # 0=关闭; 1=auto; 4=GDR Copy 兜底; ≥5 视为与 4 等价或回退 <!-- fix D1: GDR_LEVEL=5 不规范，改 4 并加各 level 含义-->
export NCCL_DEBUG=INFO                   # 调试
export NCCL_DEBUG_SUBSYS=ALL

# 查看 NCCL 选的路径
NCCL_DEBUG=INFO python my_train.py 2>&1 | grep "NCCL INFO NET/IB"
# 输出类似：
# NCCL INFO NET/IB : Using [0]mlx5_0:1/RoCE [1]mlx5_1:1/RoCE
#   ↪ 意为 NCCL 选了 mlx5_0 和 mlx5_1 端口 1
```

### 4.5 故障诊断

```bash
# 1. IB 端口错误统计
cat /sys/class/infiniband/mlx5_0/ports/1/counters/err_excess_buffer_overrun_errors
cat /sys/class/infiniband/mlx5_0/ports/1/counters/link_downed
cat /sys/class/infiniband/mlx5_0/ports/1/counters/symbol_error

# 2. PFC / ECN 计数
mlxlink -d /dev/mst/mt4119_pciconf0 -p 1 --show_counters

# 3. 抓 RDMA 包
tcpdump -i ib0 -w /tmp/ib.pcap
ibdump -d mlx5_0 -i 1 -w /tmp/ibstream.pcap

# 4. Kernel 端日志
dmesg | grep mlx5
journalctl -u opensm | tail  # 子网管理器
```

## 5. 常见坑

### 5.1 PFC 配置错误
- **症状**：网络整体 ping 变慢或丢包
- **解**：verifier with `mlxlink --show_counters` 看 PFC pause frames 数量

### 5.2 Subnet Manager 选举失败
- **症状**：IB 端口停在 `INIT` 或 `ARMED`
- **解**：master SM 没起；启用 standby `opensm` 或 `opensmd`
- 检查：`ibstat` → 看 state 列

### 5.3 MTU 不匹配
- **症状**：fio / ib_write_bw 报 size 错误
- **解**：所有节点 + 交换机 MTU 一致（如 4096 byte frame）

### 5.4 MLNX OFED driver 与 kernel 不匹配
- **解**：用 MLNX `mlnx_ofed` 配合对应 kernel 版本

### 5.5 NCCL 反复选错网卡
- **解**：用 `NCCL_IB_HCA=mlx5_0:1`（HCA 名:port 号），明确指定 HCA + port <!-- fix D2: `mlx5:1` → `mlx5_0:1`，避免歧义-->
  注：`mlx5` 不带下标 + port 时默认选全部 mlx5 设备的所有 port，多 HCA 场景可能误选

## 6. 调试 Runbook

### Runbook：NCCL AllReduce Timeout

```
Step 1：观察
  → NCCL_DEBUG=INFO 看 hang 位置
  → Netdump 看 QP state

Step 2：物理层
  → ibstat 看 link state（4 倍速 = port up）
  → 看 cable 是否松动（symbol error count 增加）

Step 3：lossless 配置
  → PFC 是否双端开启
  → ECN Kmin / Kmax 是否合理
  → 交换机 buffer 是否够大（headroom）

Step 4：业务流量
  → bpftrace tracepoint: net:net_dev_xmit 看实际发送
  → ss -tin 查 TCP 是否重传（不影响 RoCE 但周边场景需要）

Step 5：OS 层
  → /proc/net/snmp 看丢包计数
  → perf record -e 'mlx5:*' -g
```

### Runbook：RDMA 跨交换机 latency 高

```
Step 1：测同交换机 baseline
  → 两节点同 leaf switch
  → ib_write_bw 测 latency
  → 期望 ~1-3 μs（IB）/ ~2-4 μs（RoCE v2，含 PFC/ECN jitter） <!-- fix D4: 分 IB vs RoCE 重新标定 baseline-->

Step 2：测跨交换机
  → 两个节点不同 leaf，spine 在中间
  → 比较 latency
  → 期望 +1-3 μs 跨 spine hop（IB cut-through；RoCE store-and-forward 通常 +2-5 μs）

Step 3：超过预期 → 检查
  → ECMP 路由哈希是否一致（不同流 hash 到不同路径）
  → 拥塞（spine 上多 leaf 同时打）
  → PFC storm（buffer 耗尽）

Step 4：fix
  → ECMP hash 加 entropy（5-tuple）
  → 调 ECN threshold
```

## 7. 面试题型库

1. **RDMA vs TCP 区别？**
   - 答：CPU 占用（RDMA 0%；TCP 10-30%）；延迟（us vs tens of us）

2. **RoCE v1 vs v2？**
   - 答：v1 只 L2，v2 L3 UDP 封装可路由

3. **RoCE 为什么必须 lossless？**
   - 答：IB 协议栈假设无丢包，丢包触发 retransmit 导致 perf 雪崩

4. **PFC 队头阻塞？**
   - 答：port 暂停一个流，其它流也被卡

5. **DCQCN 流程？**
   - 答：ECN 标记 → CNP 反馈 → sender alpha 量化降速（近似 PI 控制器）+ beta timer 恢复

6. **ECN Kmin 设置？**
   - 经验值：100 KB - 1 MB（按 buffer 大小决定）

7. **NVLink vs IB 在 NCCL 中的优先级？**
   - 答：NVLink > PCIe > IB > TCP（自动选）

8. **IB 端口 active 但无转发？**
   - 检查 subnet manager 是否在运行

9. **为什么 collective operation 性能与 message size 有关？**
   - 答：小 message latency bound；大 message bandwidth bound

10. **跨数据中心 RDMA？**
    - 答：困难，RoCE 必须 lossless 跨 WAN 几乎不可能；iWARP 慢

## 8. 进一步阅读

### 必看
- *《RDMA Aware Programming User Manual》*（Mellanox 官方）
- RDMAmojo.net 系列 tutorial
- *《High Performance Networking in Data Centers》* SIGCOMM papers

### 论文
- "Revisiting Network Support for RDMA" (SIGCOMM 2018)
- "HPCC: High Precision Congestion Control" (SIGCOMM 2019)
- "Lossless Ethernet with PFC and ECN" → 该标题无对应 IEEE 论文；真实论文是 "Congestion Control for Large-Scale RDMA Deployments"（DCQCN, SIGCOMM 2016）

### 实战
- Mellanox OFED 自带 perftest（ib_*_bw / ib_*_lat）
- bpftrace 工具与 IB

---

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | C2 | §3.1 RDMA Verbs 标题：补 `IBV_WR_ATOMIC_FETCH_AND_ADD`；总数从 "5 种" 改为 "4 数据 + 2 atomic，共 6 opcode" |
| 2026-08-05 | D1 | §4.4 NCCL 配置：`NCCL_NET_GDR_LEVEL=5` → `=4`，加各 level 取值含义注释 |
| 2026-08-05 | D2 | §5.5 排错：`NCCL_IB_HCA=mlx5:1` → `mlx5_0:1`，加多 HCA 场景说明 |
| 2026-08-05 | D4 | §6 Runbook 同交换机 baseline：`2-5 μs` 拆分为 IB `1-3 μs` / RoCE `2-4 μs` |
| 2026-08-05 | E1 | §1.2 RoCE 描述：明确 RRoCE = RoCE v2 的 IBTA 官方别名 |
| 2026-08-05 | E3 | §3.3 DCQCN："PI 控制器" 修正为 "alpha 量化降速 + beta 计时器恢复（近似 PI 控制器）"；时序图 + 面试题库同步 |
| 2026-08-05 | +S26-28 | §0 加 3 张深度可视化 SVG：单交换机 pipeline（11 阶段）/ RoCEv2 包头 9 层 / ECMP 5-tuple hash 计算 |
| 2026-08-05 | +S29 | §0.4 加系统级宏观 dashboard：64 GPU 全拓扑 + 单流追踪 + 3 场景对比 + 3 个瓶颈量化（Spine 上行 / Leaf 端口 / PCIe 总线） |
| 2026-08-05 | +S30-32 | §0.5-0.7 加 Dragonfly+ 拓扑：对比图 + 完整 4 组×4 leaf 拓扑 + 6 维度决策矩阵（成本/配置/监控/恢复/性能/生态） |
| 2026-08-05 | +S35-fix | §0.8 SVG #35 拓扑修正：每组跟其他 3 组 ALL connect（6 group pairs × 4 = 24 global links，之前漏 10 条 A↔D + B↔C） |
| 2026-08-14 | F1 | §3.3 DCQCN：降速公式统一 `R_target = R_current × (1-α/2)`；二次降速改为"α 递增（Δα=1/1024）"而非 ×(1-α)；PFC 触发与 ECN Kmin/Kmax 分离（xoff 阈值）；部署参数标注经验值 |
| 2026-08-14 | F2 | §3.2 rail 图编造数字 500/200GB/s → 400G HDR = 50 GB/s；编造论文 "Lossless Ethernet with PFC and ECN" → 真实 DCQCN（SIGCOMM 2016） |
| 2026-08-14 | F2 | §3.2 rail 图编造数字 500/200GB/s -> 400G HDR = 50 GB/s；编造论文 "Lossless Ethernet with PFC and ECN" -> 真实 DCQCN（SIGCOMM 2016） |
| 2026-08-16 | W1 | 全文补行内脚注（NVIDIA IB XDR / IEEE 802.1Qbb PFC / DCQCN 论文 / Dragonfly 论文 / RoCE v2 UDP port / rdma-core 头文件）并新增"## 来源"节 |
| 2026-10-08 | F3 | §3.2 rail 图与文末注 "400G HDR" 修正为 "400G NDR"（HDR=200G/NDR=400G/XDR=800G）；同步修正 AI-Infra-教材/04 的 HDR 400/NDR 800/XDR 1600 错误口径 |

---

## 来源

- [^ib-xdr]: NVIDIA 官方宣布 InfiniBand XDR 800 Gb/s（2025 推出）, https://www.nvidia.com/en-us/networking/ - 原文：XDR = 800Gb/s 新一代 InfiniBand（NDR 为 400Gb/s，XDR 翻倍）；ConnectX-9 网卡配套（访问于 2026-08-16）
- [^pfc-ieee]: IEEE 802.1Qbb Priority-based Flow Control, https://1.ieee802.org/802-1bb/ - PFC 标准；8 个 priority class（802.1p 的 8 个 VLAN 优先级），每个可独立 pause；hop-by-hop 机制
- [^dcqcn-paper]: Zhu et al., "Congestion Control for Large-Scale RDMA Deployments", SIGCOMM 2015, https://dl.acm.org/doi/10.1145/2785956.2787484 - DCQCN 原论文（微软 Azure）；RP/NP/CP 三角色；alpha 量化降速 + beta timer 恢复（访问于 2026-08-16）
- [^dragonfly]: Kim et al., "Technology-Driven, Highly-Scalable Dragonfly Topology", ISCA 2008, https://ieeexplore.ieee.org/document/4556712 - Dragonfly 拓扑原论文；Dragonfly+ 是其变体（增加 per-router global 端口），被 NVIDIA/Meta 用于 500+ GPU 集群
- [^roce-udp]: RoCE v2 使用 UDP 端口 4791（IANA 分配）, https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.txt - IANA 服务端口表；RoCE v2 通过 UDP/IP 封装实现跨 L2 路由
- [^rdma-core]: rdma-core 头文件, https://github.com/linux-rdma/rdma-core - libibverbs 官方仓库；`ibv_wr_opcode` 枚举（IBV_WR_SEND / RDMA_WRITE / RDMA_READ / ATOMIC_CMP_AND_SWP / ATOMIC_FETCH_AND_ADD / LOCAL_INV 等）
- [^kernel-rdma]: Linux Kernel Infiniband 文档, https://docs.kernel.org/infiniband/ - 内核 RDMA 子系统文档；QP 状态机（RESET -> INIT -> RTR -> RTS）、verbs 语义
- [^roce-mlnx]: NVIDIA (Mellanox) RoCE 配置文档, https://docs.nvidia.com/networking/display/rdmawarenessv17linux/ - RoCE 部署指南；`cma_set_udp_port` / `mlxconfig` 等工具；PFC/ECN/DCQCN 在 NVIDIA 交换机上的配置
- [^perftest]: perftest 工具（ib_write_bw 等）, https://github.com/linux-rdma/perftest - RDMA 带宽/延迟基准测试工具集

> 注：本文档 §4/§5/§6 中的命令行（ibstat / ib_write_bw / mlxconfig / mlnx_qos / cma_set_udp_port 等）和性能数字（HDR 200G = 25 GB/s、NDR 400G = 50 GB/s、XDR 800G = 100 GB/s 等）在撰写时已尽量对照 NVIDIA/Mellanox 官方文档；不同 OFED 版本 / 交换机型号的配置命令可能有差异，生产前请以当前硬件文档为准。
