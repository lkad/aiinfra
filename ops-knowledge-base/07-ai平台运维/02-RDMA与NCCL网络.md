# 02-RDMA与NCCL网络

> 上一章我们让单张 GPU 健康、版本对齐——但训练从来不是"一张卡在算"。N 张卡每步都要把梯度
> 加起来（AllReduce），这个"加起来"跑在节点内的 NVLink 与节点间的 RDMA 网络上。这一章讲三层：
> **RDMA 协议**（IB/RoCE）、让 RoCE 不丢包的**无损网络**（PFC/ECN/DCQCN），以及真正驱动流量的
> **集合通信库 NCCL**。一句话主线：**跨节点训练的性能天花板，不是 GPU 算力，而是网络能不能
> 把集合通信的流量无损、满带宽地喂过去**——而 RoCE 的无损是"配出来的"，配错就 p99 爆炸。

## 1. 这个东西是什么

"RDMA 与 NCCL 网络"是 AI 集群的**数据搬运层**，由三个相互依赖的部分组成：

- **RDMA（Remote Direct Memory Access，远程直接内存访问）**：一种让网卡直接读写远端内存（甚至 GPU 显存）的传输机制，绕过 CPU 与内核。它有三种实现：IB（专用网络）、RoCE（跑在以太网上）、iWARP（跑在 TCP 上）；
- **无损网络（lossless）**：RoCE 跑在"允许丢包"的以太网上，而 RDMA 假设"无丢包"，所以必须用 **PFC + ECN + DCQCN** 三件套把以太网改造成事实上的无损网。这是运维最容易配错、也最需要懂原理的一层；
- **NCCL（NVIDIA Collective Communication Library）**：分布式训练实际调用的集合通信库，把 AllReduce/AllGather/AllToAll 这些"多对多"操作，自动映射到 NVLink（节点内）与 IB/RoCE（节点间）上。

三者的关系：**NCCL 决定"搬什么、怎么搬"（算法），RDMA 决定"用什么车搬"（协议），无损网络决定"路会不会堵、堵了会不会丢货"（拥塞控制）**。本章按这个顺序展开。第 09-网络基础 讲的是 TCP/IP 这台"普通公路"，本章是它的高性能延伸——同样有带宽、延迟、丢包三个指标，只是"丢包"在这里是生死问题。[^1]

## 2. 为什么运维关心它

- **NCCL hang 是 AI 平台 on-call 的第一烦恼**：训练任务卡住不报错、GPU 空转、日志没有异常——这类工单约 80% 根因在网络层，不是 NCCL 代码。不会系统化排查，就只能反复重启碰运气；
- **RoCE 的 p99 爆炸往往是一次配置失误**：PFC 阈值、ECN 阈值、headroom 没标定好，会让训练延迟从几微秒飙到几百微秒（100 倍），而链路状态看起来"一切正常"；
- **网络决定训练能扩展到多少卡**：第 35 章说 NVLink 双向 900 GB/s（单向 450 GB/s）让节点内不是瓶颈；一旦跨节点，带宽从 450 GB/s 单向掉到每端口 50 GB/s 量级——**scaling efficiency 掉下来的那部分，多半掉在这里**；
- **它是"物理即现实"的最硬一层**：PFC watchdog 超时、光纤 symbol error、MTU 不一致，这些物理细节直接决定训练跑不跑得动（B4）；
- **AI 平台衔接**：第 3 章（Ch37）的 gang scheduling 之所以必须"整组起"，根因就是 NCCL 要求所有 rank 同时就绪；第 6 章（Ch40）的训练卡死综合排障，主战场在本章。

一句话：**GPU 集群运维的"高价值技能"，一半在 GPU（第 35 章），一半在网络（本章）**。这也是持久理解 U4「异构与物理」的第二块拼图。[^2]

## 3. 核心原理

### 3.1 RDMA 为什么快：四项技术与三个抽象

普通 TCP 收数据要走"网卡 → 内核协议栈 → 用户缓冲区"，CPU 全程参与、还要做一次 memcpy。RDMA 让网卡直接 DMA 远端内存，靠的是四项相辅相成的技术：[^1]

1. **内核旁路（Kernel Bypass）**：收发数据不经过系统调用，应用直接操作网卡队列，省掉陷入内核的开销；
2. **零拷贝（Zero Copy）**：数据从应用缓冲区（或 GPU 显存）直接由网卡 DMA 搬走，中间不做 memcpy；
3. **CPU 卸载（Offload）**：分段、校验和、可靠传输的重传与 ACK 全部由网卡硬件完成，CPU 几乎不参与；
4. **DMA**：网卡直接读写远端物理内存；配合 GPUDirect 时，数据能"一块 GPU 显存 → 网卡 → 另一块 GPU 显存"全程不经 CPU 内存中转。

```
TCP 收数据：  网卡 → 内核协议栈 → memcpy → 用户 buffer   （CPU 全程参与 + 两段拷贝）
RDMA 收数据： 网卡 ──DMA──▶ 远端内存（或 GPU 显存）       （CPU 几乎不参与 + 零拷贝）
```

*图 2-1：TCP 与 RDMA 的数据通路对比*

**效果**：同机架 RDMA 延迟可到 1–4 μs，TCP 是几十微秒起步；CPU 占用从"全程参与"降到"几乎为 0"。这就是 AI 集群跨节点必须用 RDMA 的原因——NCCL 每秒要搬几百 GB 梯度，用 TCP 会先把 CPU 打满。

**三个核心抽象**（读懂它们，才能看懂 `ibstat`/`ibv_devinfo` 的输出与排障日志）：

- **QP（Queue Pair，队列对）**：一对硬件队列（Send Queue + Receive Queue）。应用往队列里投递工作请求，网卡从队列取出执行。QP 的状态机 `RESET → INIT → RTR → RTS`——**只有到 RTS 才能真正收发数据**，hang 在 RTR 是建连失败的典型信号；
- **MR（Memory Region，内存区域）**：要通信的内存必须先注册成 MR（`ibv_reg_mr`），网卡才能 DMA 它。注册产出两个键：`lkey`（本地用）与 `rkey`（远端用）——RDMA 写/读远端内存必须带对端的 rkey；
- **WR（Work Request，工作请求）**：一次具体动作，opcode 决定做什么。最关键的区别是**双向 vs 单向**：
  - `IBV_WR_SEND`（SEND/RECV）：像传统消息传递，接收端必须预先投递 RECV，双方都参与（two-sided）；
  - `IBV_WR_RDMA_WRITE` / `IBV_WR_RDMA_READ`：直接读写对端已注册内存，**接收端 CPU 完全不知道**（one-sided）——这是性能最高的路径，NCCL 用它搬数据。

```
应用 ──post_send(WQE)──▶ Send Queue ┐
                                     ├─ QP（Queue Pair）
应用 ◀──poll_cq(CQE)─── Receive Queue┘
        │
        └─ WR 引用的内存必须先注册成 MR（拿到 lkey/rkey），网卡才能 DMA
```

*图 2-2：QP / MR / WR 三个抽象——应用投递请求，网卡执行，MR 是"DMA 的合法地址"*

### 3.2 三种实现：IB、RoCE v2、iWARP

| 实现 | 网络 | 封装 | 特点 | AI 场景 |
|---|---|---|---|---|
| **IB（InfiniBand）** | 专用 IB 交换机 | IB 原生帧 | 最高性能、**自带无损**、需子网管理器（SM） | 旗舰集群 |
| **RoCE v2** | 普通以太网 | UDP/IP（端口 4791） | 成本低、**需自建无损**（PFC/ECN）、可跨 L3 路由 | 主流 |
| **iWARP** | 普通 TCP 网络 | TCP/IP | 可跨公网、性能最差 | 几乎不用 |

*表 2-1：RDMA 三种实现*

**IB 的关键设计是"子网管理器（SM）"**：IB 的转发路由由 SM 统一计算下发，不像以太网逐跳学习。因此 IB 端口若停在 `INIT`/`ARMED` 状态，首先要查的就是"SM 在不在跑"——这是 IB 独有的运维点。

**RoCE v2 的关键是"可路由"**：它把 RDMA 的 GRH 嵌进 UDP 载荷（目的端口 4791），因此能在标准 IP 网络上路由（RoCE v1 只能同 L2 子网）。代价是：**以太网允许丢包，RDMA 假设无丢包**——这个矛盾必须用下一节的三件套解决。

**代际与带宽**（以端口线速记，换算要除以 8）：当前主流 **NDR 400 Gb/s（≈50 GB/s/端口）**，H100 节点普遍配 ConnectX-7 NDR 400G；新一代 **XDR 800 Gb/s（≈100 GB/s）**。[^3]

> ⚠️ **需作者确认**：本仓库 [`../../docs/05-rdma-and-roce.md`](../../docs/05-rdma-and-roce.md) 的"来源"注记写"NVIDIA 官方宣布 InfiniBand XDR 800 Gb/s（NDR 为 400Gb/s）"，与 [`../../AI-Infra-教材/04-RDMA-与无损网络.md`](../../AI-Infra-教材/04-RDMA-与无损网络.md) 的"HDR 400 / NDR 800 / XDR 1600 Gb/s"矛盾。本章采用前者（与 ConnectX-7 NDR 400G 的拓扑图一致），建议全仓库统一口径。运营上更可靠的做法是**直接读链路实际协商速率**（`ibstat` 的 `Rate`、`ib_write_bw` 的实测值），不依赖代际名称。

### 3.3 无损三件套：PFC / ECN / DCQCN

这是本章最核心、也最容易配错的部分。用一个交通类比先建立直觉：[^1]

- **PFC** 像"硬闸门"：车道快堵死了，直接拦住上游车流，绝不丢包；
- **ECN** 像"预警系统"：路口开始堵，提前给来车打标记让它减速，避免真的堵死；
- **DCQCN** 是"收到标记后怎么减速、何时恢复"的量化算法。

三者是**协同**关系，不是二选一：**ECN 先软降速减少拥塞，PFC 兜底防丢包**。

#### PFC（Priority Flow Control，IEEE 802.1Qbb）——链路层刹车

PFC 的机制：以太网有 8 个优先级（802.1p），PFC 对**每个优先级独立**暂停。交换机某优先级的接收队列水位达到 `xoff`（暂停阈值）时，向**上游**发 PAUSE 帧；上游暂停该优先级发送，把数据积压在本地 `headroom` 缓冲；水位降到 `xon` 以下再发恢复帧。

```
发送端 ──突发流量──▶ 交换机端口 buffer
                        │ 水位 ≥ xoff
                        ▼
                 ◀── PAUSE 帧（暂停该优先级）── 上游把数据积压在 headroom
                        │ 水位 ≤ xon
                        ▼
                 ◀── 恢复帧（继续发）

风险：① 队头阻塞（HOL）——暂停一个优先级会影响共享该端口的其他优先级
      ② PFC 风暴——PAUSE 帧在交换机间死循环，全网静默死锁
防御：PFC watchdog——某优先级长时间 paused（如 >100ms）就告警/强制恢复
```

*图 2-3：PFC 的 xon/xoff 触发与两类风险*

**两个必须记住的风险**：**队头阻塞**（一个优先级的拥塞把同端口其他优先级也堵住——所以生产上通常只给 RoCE 流量开 PFC，别全开）；**PFC 风暴**（PAUSE 帧环路，表现为"整个集群卡死但没报错"）。防御手段是 **PFC watchdog**（超时检测 + 告警，交换机侧如 `priority-flow-control watchdog timeout 100`）。

#### ECN（Explicit Congestion Notification）——交换机标记，不丢包

PFC 会队头阻塞，所以更好的做法是让发送端**主动减速**。ECN 的流程：发送端把包标为 `ECT`（支持 ECN）→ 交换机 buffer 超过 `Kmin` 时把包的 CE 位置 1（**打标记，不丢包**）→ 接收端收到 CE 包后回一个 **CNP** → 发送端收到 CNP 后降速。

阈值经验值：`Kmin ≈ 100 KB`、`Kmax ≈ 200 KB`（**典型值，非标准**，必须按交换机 buffer 与流量模型实测标定）。

#### DCQCN——ECN 的端到端算法

ECN 只定义"打标记"，真正决定"降多少、何时恢复"的是 DCQCN（SIGCOMM 2015，微软）。它有三个角色：**RP（发送端 NIC，降速）、NP（接收端 NIC，转 CNP）、CP（交换机，打标记）**。[^4]

```
发送端(RP) ──RoCE 数据──▶ 交换机(CP) ──▶ 接收端(NP)
    ▲                        │ buffer ≥ Kmin：打 ECN 标记（不丢包）
    └────── CNP（拥塞通知）──┘
    │ 收到 CNP：R ← R × (1 − α/2)，持续拥塞则 α ← α + Δα（Δα = 1/1024）
    └ β 时间内无 CNP：按固定步长缓慢恢复速率（避免振荡）
```

*图 2-4：DCQCN 反馈环——RP 按 α 量化降速、按 β 定时器恢复*

> 💡 **常见坑**：PFC 和 ECN 阈值必须**协同**。只开 PFC 不开 ECN → 拥塞时直接队头阻塞；只开 ECN 不开 PFC → 极端拥塞丢包、RDMA 重传雪崩。ECN 设得太激进来回降速浪费带宽，设得太保守则 PFC 先触发。

### 3.4 拓扑：fat-tree 与 rail-optimized

**Fat-tree** 是 AI 集群的通用骨架（spine 层 + leaf 层，leaf 接计算节点）。但训练流量有个特性：**8 卡节点里，每张卡的网卡通常固定接到同一台 leaf**——于是有了 **rail-optimized（轨道优化）**：把"每台节点的第 i 张卡"编成一条 rail，同 rail 的卡接同一组 leaf，卡间通信在 rail 内一跳直达；跨 rail 才经 spine 转一跳。

```
Fat-tree（两层）                          Rail-optimized（训练专用）
    ┌──────┐  ┌──────┐                    Node0  Node1  ...  Node7
    │Spine1│  │Spine2│                    卡0 ── 卡0 ── ... ── 卡0   ← rail0（同一 Leaf，直达）
    └──┬───┘  └───┬──┘                    卡1 ── 卡1 ── ... ── 卡1   ← rail1
   ┌───┴────┬────┴───┐                    ...
   │Leaf1   │Leaf2   │                    rail 内：400G 端口 ≈ 50 GB/s，直达
   └──┬─────┴────┬───┘                    跨 rail：经 Spine 转 1 跳（多一次排队）
    Node1      Node2
```

*图 2-5：fat-tree 与 rail-optimized——同 rail 卡同 leaf，NCCL 会优先在同 rail 内配对*

**为什么运维要懂 topology**：`nvidia-smi topo -m` 看的是节点内（NVLink/PCIe），而 rail 设计决定了**跨节点通信的路径代价**——NCCL 会优先把通信对放在同 rail 以减少跨 spine 跳数。当集群扩展到大几百卡、spine 变成瓶颈时，还会引入 **Dragonfly+** 等拓扑（用组间直连的 global link 替代集中式 spine）。这些在 [`../../docs/05-rdma-and-roce.md`](../../docs/05-rdma-and-roce.md) 有完整图示。

### 3.5 NCCL 集合通信：Ring/Tree 与 algbw/busbw

NCCL 负责把"多对多"的数据交换做快。训练最核心的是 **AllReduce**（每卡算完梯度后求和再分发回每卡）。集合操作的语义（第 09-网络基础 与 GPU 无关，这里只列最常用的）：

| 操作 | 每 rank 输入 | 每 rank 输出 | 典型用途 |
|---|---|---|---|
| **AllReduce** | 自己的数据 | 所有数据的和 | DP 训练梯度同步 |
| **AllGather** | 自己的数据 | 所有人的数据 | TP 激活/权重收集 |
| **ReduceScatter** | 自己的数据 | 和的一部分 | AllReduce 的第一阶段 |
| **AllToAll** | 自己的多份 | 每人收所有 rank 的一份 | MoE 专家路由 |

*表 2-2：NCCL 常用集合操作*

**Ring AllReduce（带宽最优，训练主力）**：把 N 张卡串成环，分两阶段——`Reduce-Scatter`（N-1 步，每步 reduce 1/N 数据）+ `AllGather`（N-1 步，每步传播 1/N 结果）。每 rank 总传输量：

$$
\text{每 rank 传输量} = \frac{2(N-1)}{N} \times \text{size}
$$

当 N 很大时 $\frac{2(N-1)}{N} \to 2$——**每个 rank 只搬约自己数据的 2 倍**，这是"带宽最优"（对比朴素做法 rank 0 要收 N 份、发 N 份）。时间公式：

$$
T = 2(N-1)\alpha + \frac{2(N-1)}{N} \cdot \frac{\text{size}}{\beta}
$$

其中 $\alpha$ 是每步延迟、$\beta$ 是带宽。**Ring 延迟随 N 线性增长；Tree 延迟对数增长（$\log_2 N$）但根节点是热点、带宽利用差**。经验法则：小消息（<1 KB）用 Tree，大消息（>1 MB）用 Ring；NCCL 默认按拓扑与消息大小自动选（`NCCL_ALGO` 未设置时为 auto）。[^5]

```
Ring AllReduce（N 卡，两阶段各 N-1 步）
  阶段一 Reduce-Scatter              阶段二 AllGather
  R0→R1→R2→…→R(N-1)→R0              R0→R1→R2→…→R(N-1)→R0
  每步 reduce 1/N 数据               每步传播 1/N 结果
  ⇒ 每 rank 总传输 = 2(N-1)/N × size（N 大时 ≈ 2×，带宽最优）
```

*图 2-6：Ring AllReduce 两阶段——带宽最优的解释*

**algbw 与 busbw（看懂 nccl-tests 输出的钥匙）**：
- **algbw**（算法带宽）= size / time；
- **busbw**（总线带宽）= algbw × 修正系数，AllReduce 的修正系数是 $2(N-1)/N$。

**为什么需要 busbw**：AllReduce 完成一次，硬件实际搬了 $2(N-1)/N$ 份数据，而 algbw 只按"一份 size / 时间"算，N 越大 algbw 越显得慢。busbw 把实际搬运量算进去，才能跟硬件峰值（如 NVLink 900 GB/s）公平对比。例：8 卡 algbw = 400 GB/s → busbw = 400 × 2×7/8 = 700 GB/s，对比 NVLink 双向 900 GB/s 利用率约 78%，说明接近硬件上限。[^6]

**NCCL 选 transport 的优先级**：`NVLink > PCIe P2P > IB/RoCE RC > IB UC > TCP`。也就是说，节点内优先走 NVLink/P2P，节点间走 IB/RoCE 的 RC（可靠连接），最后才回退到 TCP（性能灾难）。**排障时看到 NCCL 回退到 TCP，基本可以确定是网络或配置问题。**

### 3.6 前沿：UCCL——集合通信的下一个竞品（2025-2026）

**UCCL（Unified Collective Communication Layer）** 是 UC Berkeley/UC Davis 主导的开源集合通信库（Apache-2.0，`github.com/uccl-project/uccl`），正在成为 NCCL/RCCL 的实质竞争者，值得 AI Infra 运维关注。[^8]

**为什么要换掉 NCCL（动机）**：
- 传统方案是"每 GPU 厂商 × 每 NIC 厂商"都要移植一遍（O(m×n) 的组合工作量）；
- UCCL 用 **CPU 代理（proxy）+ libibverbs 标准接口**把通信做成"便携中间层"，架构上把移植量降到 O(m)——GPU 内核只需改一次，NIC 侧靠各家都支持的 ibverbs 即可；[^8]

```
GPU(NVIDIA/AMD/…) ──> CPU proxy（libibverbs）──> 任意 RDMA NIC（CX7 RoCE / Thor-2 / Pollara AI）
        左侧只跟自家内核通信（O(m)）       右侧用标准 ibverbs（一次移植处处可用）
```

**实测性能（UCCL-EP，OSDI'26，专家并行 EP 场景）**：[^8]
- vLLM 推理：EP dispatch/combine 相比 DeepEP **快最多 2.3×**（AWS EFA）；
- SGLang 推理吞吐：EP=32 相比 NCCL **快约 40%**（32×H200）；
- vLLM 的 TPOT 相比 NCCL 最多**降 25%**；
- Megatron-LM 训练：128 张 AMD GPU 上比 RCCL **吞吐提升最多 45%**；
- 可直接替换 DeepEP 应用（MoE 训练/推理场景）。

**对运维的提示**：
- UCCL 仍是 RDMA 传输（走 `libibverbs`），**无损网络、拓扑、PFC/ECN 等故障排查方法与 NCCL 相同**；
- 新厂商网卡（Broadcom Thor-2、AMD Pollara AI）在高负载下可能有 **CQE error 12（Transport Retry Counter Exceeded）**——需调流控参数（`UCCL_IB_MAX_INFLIGHT_BYTES`/`UCCL_IB_MAX_INFLIGHT_NORMAL`），与 NCCL 的 `NCCL_BUFFSIZE` 同类问题；
- 混合集群（NVIDIA+AMD）或多 NIC 厂商环境，UCCL 的"一次移植处处可用"是选型加分项。

### 3.7 NCCL over RoCE 的配置落点

NCCL 的行为由环境变量控制，运维最常碰的几类：

```bash
# ── 让 NCCL 用对网卡（多 HCA 环境最常配错）──
NCCL_IB_DISABLE=0            # 0 = 允许用 IB/RoCE（默认）
NCCL_IB_HCA=mlx5_0:1         # 明确指定 HCA 名 + port 号（不带下标可能误选全部设备）
NCCL_NET_GDR_LEVEL=4         # GPUDirect RDMA 生效级别（4 = 启用 GDR Copy 兜底）
NCCL_IB_TC=106               # RoCE 流量映射到哪个 priority（需与交换机 PFC/ECN 配置一致）

# ── 调试（排障必开，但生产别常开——日志量大）──
NCCL_DEBUG=INFO              # 打印 transport 选择、ring/tree 构建、每步进度
NCCL_DEBUG_SUBSYS=ALL        # 细分：INIT / NET / ENV / GRAPH / COLL ...
NCCL_DEBUG_FILE=/tmp/nccl-%h-%p.log   # %h=主机名 %p=PID，多 rank 分开存，便于定位卡在哪个 rank

# ── 稳定性兜底 ──
NCCL_ASYNC_ERROR_HANDLING=1  # 异步错误处理（避免某个 rank 挂掉后全体无限等）
NCCL_BUFFSIZE=4194304        # 通信缓冲，官方默认 4 MiB
```

*表 2-3：NCCL 关键环境变量（完整清单见 [NCCL 官方 env 文档](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html)）*

**两个最关键的运维动作**：① **明确指定 HCA**（`NCCL_IB_HCA=mlx5_0:1`）——多网卡机器上，NCCL 自动选择可能选错，这是"带宽只有预期 30%"的高频原因；② **调 transport 与 priority 对齐交换机**（`NCCL_IB_TC` 必须与交换机 PFC/ECN 配置的 priority 一致，否则无损策略形同虚设）。

## 4. 实战命令 / 配置文件

> ⚠️ **环境说明**：本章命令需要在有 RDMA 网卡（IB/RoCE）的 GPU 节点上执行，本教材实验环境不具备该条件，**均未实测，需在集群环境验证**。命令名与输出格式随 OFED/Mellanox 版本略有差异，以当前硬件文档为准。[^7]

```bash
# ── 1. 设备发现与链路状态（排障第一步）──
ibstat                        # 每个 IB/RoCE 端口的 State / Physical state / Rate
ibv_devinfo                   # 设备能力详情（固件、GID、支持的 verb）
iblinkinfo                    # 全 fabric 链路拓扑与速率（需 SM 可达）
ibdev2netdev                  # 网卡设备名 ↔ 内核网络接口映射（确认 ib0 对应 mlx5_0）
cat /sys/class/infiniband/mlx5_0/ports/1/state     # 端口状态：4=ACTIVE, 1=DOWN, 2=INIT...
cat /sys/class/infiniband/mlx5_0/ports/1/rate      # 协商速率（标称值）

# ── 2. 无损网络：PFC/ECN 计数器（核心判据）──
ethtool -S mlx5_0 | grep -iE "pause|pfc|prio[0-9]_pause"    # 网卡侧 PFC pause 计数
mlxlink -d /dev/mst/mt4119_pciconf0 -p 1 --show_counters    # NVIDIA 链路诊断（部分文档写作 mlnxlink）
cma_roce_mode -d mlx5_0 -p 1 -m 2            # 查看/设置 RoCE 模式（2 = RoCE v2，1 = v1）
cma_set_udp_port -d mlx5_0 -p 1 -port 4791   # RoCE v2 的 UDP 端口（默认 4791）
# 判读：pause 计数短暂出现正常；持续增长 = 拥塞控制失效、PFC 硬扛 → 转查 ECN 阈值

# ── 3. 性能基线：区分"网络层慢"还是"软件层慢"──
ib_write_bw -d mlx5_0              # RDMA 写带宽（硬件能力基线）
ib_write_bw -d mlx5_0 --report_gbits   # 以 Gb/s 报告
ib_write_lat -d mlx5_0             # RDMA 写延迟
ib_send_bw  -d mlx5_0              # SEND/RECV 带宽
# 基线预期（经验值，随硬件不同）：同交换机 RoCE 延迟 ~2–4 μs、IB ~1–3 μs；
#   跨 spine +1–3 μs（IB）/+2–5 μs（RoCE）。若 NCCL 的 busbw 远低于 ib_write_bw，问题在软件层。

# ── 4. NCCL 自检：先跑 nccl-tests 再跑训练 ──
git clone https://github.com/NVIDIA/nccl-tests.git && cd nccl-tests
make MPI=1 CUDA_HOME=/usr/local/cuda NCCL_HOME=/usr/local/nccl
# 单机多卡（验证 NVLink）
mpirun -np 8 ./build/all_reduce_perf -b 8 -e 8G -f 2 -g 1
# 多机多卡（验证 RDMA 网络；node1:8 表示该节点 8 个 rank）
mpirun -np 32 -H node1:8,node2:8,node3:8,node4:8 ./build/all_reduce_perf -b 8 -e 8G -f 2 -g 1
# 输出列：size / time / algbw / busbw / #wrong
#   algbw = size/time；busbw = algbw × 2(N-1)/N（AllReduce）
#   #wrong 非 0 是严重信号（结果错误）；busbw 应接近链路峰值的 70-85%

# ── 5. 训练场景：带调试信息起一次 NCCL ──
NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=INIT,NET,ENV \
  python -m torch.distributed.run --nproc_per_node=8 --nnodes=2 \
    --node_rank=0 --master_addr=10.0.0.1 --master_port=29500 train.py 2>&1 \
  | grep -E "NCCL INFO (NET|Channel|Bootstrap)"
# 关键输出："NCCL INFO NET/IB : Using [0]mlx5_0:1/RoCE" → 确认选了期望的网卡与协议
```

**配置文件要点**：交换机侧 PFC/ECN 配置因厂商而异（H3C/华为/Cisco/NVIDIA），核心是"给 RoCE 流量分配一个 priority，在该 priority 上同时配 PFC 与 ECN"。主机侧 RoCE 模式用 `cma_roce_mode`、UDP 端口用 `cma_set_udp_port`，`NCCL_IB_TC` 必须与交换机 priority 对齐。**交换机配置是本章唯一无法在命令里"看全"的部分——它必须和网络团队一起对账。**

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| NCCL 训练 hang、日志停在某 rank | 物理链路 down / rank 进程死了 / RoCE 无损配置错 | 按第 6 节 Runbook（先网络后软件）；加 `NCCL_ASYNC_ERROR_HANDLING=1` |
| AllReduce 带宽只有预期 30% | NCCL 选错网卡，或回退到 UC/TCP | `NCCL_DEBUG_SUBSYS=ENV` 看选择；`NCCL_IB_HCA=mlx5_0:1` 明确指定 |
| 延迟从几 μs 飙到几百 μs | PFC 持续 pause（队头阻塞），ECN 没拦住 | `ethtool -S` 看 pause 是否持续增长；调低 ECN Kmin/Kmax |
| 集群整体"卡死但没报错" | PFC 风暴（PAUSE 帧环路） | 开 PFC watchdog；查配置环路/headroom 是否过小 |
| IB 端口停在 INIT/ARMED | 子网管理器（SM）没起或主备未选举 | `systemctl status opensm`；启用 standby SM |
| `ib_write_bw` 报 size 错误 | 全链路 MTU 不一致（节点/交换机） | 统一 MTU（如 4096 byte frame） |
| RDMA 建连失败 | RoCE v2 的 UDP 4791 被防火墙拦截 | 放行 UDP 4791 |
| NCCL 初始化慢、每步排队数秒 | socket 线程/连接数不足（大集群） | 参照官方默认调 `NCCL_NSOCKS_PERTHREAD` / `NCCL_SOCKET_NTHREADS` |
| 训练能跑但 scaling 上不去 | rail/拓扑不对齐、跨 spine 跳数多 | 查 rail 布线；用 `NCCL_DEBUG=INFO` 看 ring 构建的通信对 |
| 少数节点带宽异常低 | 单条链路 symbol error / 光模块劣化 | `ibstat`/counters 查 `symbol_error`、`link_downed`；换线/换模块 |

**调优主线（顺序不能乱）**：**先证明"网络是瓶颈"，再动网络参数**。顺序是：`ib_write_bw` 量硬件基线 → `nccl-tests` 量 NCCL 实测 → 对比。若 ib_write_bw 达标而 NCCL 低 → 软件层（网卡选择/NCCL 配置/拓扑）；若 ib_write_bw 本身就低 → 网络层（链路/PFC/ECN/MTU）。**跳过基线直接调 NCCL 参数，等于没有参照系。**

## 6. 调试 / 排障流程

**Runbook A：NCCL AllReduce Timeout（训练 hang）**

```
训练卡住，NCCL AllReduce 不返回
  │
  ├─1. 定位卡住的 rank：NCCL_DEBUG=INFO ＋ NCCL_DEBUG_FILE，看哪个 rank 的日志停在最后一行
  ├─2. 物理层（先查这个！约 80% 根因在此）：
  │      ssh 到该 rank 节点 → ibstat 看 State 是否 Active → ibdev2netdev 确认网卡↔接口映射
  ├─3. 无损配置：
  │      ethtool -S / mlxlink 看 PFC pause 是否持续增长；查 ECN 阈值是否合理
  ├─4. transport 选择：
  │      NCCL_DEBUG_SUBSYS=ENV 看是否回退到 TCP/socket（回退=网络问题）
  ├─5. 一致性：
  │      全集群对比 OFED 驱动版本（ofed_info -s）、MTU、NCCL 版本是否一致
  └─6. 结论：修链路/调 PFC-ECN/指定 HCA/统一版本；复跑 nccl-tests 验证
```

**Runbook B：NCCL 带宽异常低（能跑但慢）**

```
AllReduce busbw 远低于预期
  │
  ├─1. 先立基线：对同样链路跑 ib_write_bw —— 硬件上限是多少？
  │      ib_write_bw 也低 → 问题在网络层（链路/PFC/ECN/MTU）→ 转 Runbook A 步骤 2-3
  │      ib_write_bw 达标 → 问题在软件层 → 继续
  ├─2. 看 NCCL 选了什么：NCCL_DEBUG_SUBSYS=ENV（HCA？协议？是否回退 TCP？）
  ├─3. 看算法/拓扑：NCCL_DEBUG=INFO 看 ring/tree 构建；跨 rail 是否过多
  ├─4. 看 CPU：是否在 socket 通信上耗 CPU（回退 TCP 的信号）
  └─5. 结论：指定 HCA/对齐 TC/修拓扑/调 socket 参数；复测 busbw
```

**Runbook C：RoCE 跨交换机延迟高**

```
同 leaf 延迟正常、跨 spine 延迟异常（如 +20 μs）
  │
  ├─1. 测同交换机 baseline：ib_write_lat（期望 RoCE ~2–4 μs）
  ├─2. 测跨交换机：比较差值（期望 +2–5 μs）
  ├─3. 超预期 → 查：ECMP 是否把多流哈希到同一路径、spine 是否拥塞、PFC 是否在硬扛
  └─4. 处置：调 ECMP entropy（5-tuple）、调 ECN 阈值、查是否单端口过载
```

## 7. 面试题型库

1. 「RDMA 为什么比 TCP 快？靠哪几项技术？」→ 内核旁路（无 syscall）、零拷贝（无 memcpy）、CPU 卸载（校验/重传交给网卡）、DMA 直读远端内存；延迟从几十 μs 降到 1–4 μs，CPU 占用近 0。
2. 「QP / MR / WR 各是什么？QP 状态机怎么走？」→ QP 是一对硬件队列（SQ/RQ）；MR 是注册后可供 DMA 的内存（lkey/rkey）；WR 是一次请求；QP 状态 `RESET→INIT→RTR→RTS`，到 RTS 才能收发。
3. 「SEND/RECV 和 RDMA READ/WRITE 有什么区别？」→ 前者 two-sided（接收端必须投 RECV），后者 one-sided（直接读写对端已注册内存，接收端 CPU 无感）；后者性能最高，NCCL 用它搬数据。
4. 「RoCE v1 和 v2 有什么区别？为什么 v2 是主流？」→ v1 只在 L2 子网内，v2 用 UDP/IP 封装（端口 4791）可跨 L3 路由；RoCE v2 才能建现代数据中心规模的网络。
5. 「RoCE 为什么必须无损？丢了包会怎样？」→ RDMA 协议假设无丢包，丢包触发重传、且没有 TCP 那样自适应的拥塞窗口，吞吐会雪崩式下跌（经验值可掉到 10%）。
6. 「PFC 和 ECN 分别解决什么？为什么不能只配一个？」→ PFC 是链路层硬刹车（防丢包但会队头阻塞/风暴），ECN 是端到端软降速（不阻塞其他流）；只配 PFC 会队头阻塞，只配 ECN 极端拥塞会丢包。
7. 「DCQCN 的降速和恢复规则？」→ 收到 CNP：$R \leftarrow R(1-\alpha/2)$，持续拥塞则 $\alpha \leftarrow \alpha+\Delta\alpha$（Δα=1/1024）；β 时间无 CNP 则按步长缓慢恢复（量化+定时，区别于 TCP 的 AIMD）。
8. 「Ring 和 Tree AllReduce 怎么选？为什么 Ring 带宽最优？」→ Ring 延迟 O(N)、带宽最优（每 rank 传约 2 倍数据）；Tree 延迟 O(log N) 但根节点是热点；小消息 Tree、大消息 Ring，NCCL 默认自动选。
9. 「algbw 和 busbw 有什么区别？」→ algbw=size/time（算法视角）；busbw=algbw×2(N-1)/N（AllReduce），把"实际搬运约 2 倍数据"算进去，不同 N 下才可与硬件峰值公平对比。
10. 「NCCL hang 你怎么排查？为什么先查网络？」→ 定位 rank（DEBUG_FILE）→ ibstat 查链路 → PFC/ECN 计数 → transport 是否回退 → 版本/MTU 一致性；约 80% 根因在网络层，代码问题占比低。

## 8. 进一步阅读

- NVIDIA NCCL User Guide（环境变量与拓扑）：https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
- nccl-tests（含 PERFORMANCE.md 的 algbw/busbw 定义）：https://github.com/NVIDIA/nccl-tests
- NVIDIA/Mellanox RDMA 与 RoCE 配置文档（PFC/ECN/DCQCN、cma_roce_mode）：https://docs.nvidia.com/networking/
- perftest（ib_write_bw / ib_write_lat）：https://github.com/linux-rdma/perftest
- DCQCN 原论文：Zhu et al., "Congestion Control for Large-Scale RDMA Deployments", SIGCOMM 2015：https://dl.acm.org/doi/10.1145/2785956.2787484
- IEEE 802.1Qbb（PFC 标准）：https://1.ieee802.org/802-1bb/
- 仓库现有深度文档：[`../../docs/05-rdma-and-roce.md`](../../docs/05-rdma-and-roce.md)、[`../../docs/06-nccl-and-collectives.md`](../../docs/06-nccl-and-collectives.md)、[`../../AI-Infra-教材/04-RDMA-与无损网络.md`](../../AI-Infra-教材/04-RDMA-与无损网络.md)、[`../../AI-Infra-教材/05-NCCL-与集合通信.md`](../../AI-Infra-教材/05-NCCL-与集合通信.md)

---

## 来源

[^1]: 本仓库深度文档 [`../../AI-Infra-教材/04-RDMA-与无损网络.md`](../../AI-Infra-教材/04-RDMA-与无损网络.md)：RDMA 四项技术、QP/MR/WR、IB/RoCE/iWARP、PFC/ECN/DCQCN 三件套与实战"三看"；[`../../docs/05-rdma-and-roce.md`](../../docs/05-rdma-and-roce.md)：verbs、transport、拓扑、perftest 命令。
[^2]: 教材设计文档 [`../00-教材设计.md`](../00-教材设计.md)：U4（异构与物理）、B4（物理即现实）、O8（NCCL 排障）。
[^3]: NVIDIA InfiniBand 官方（NDR 400 Gb/s、XDR 800 Gb/s 代际）：https://www.nvidia.com/en-us/networking/ ；本仓库 [`../../docs/05-rdma-and-roce.md`](../../docs/05-rdma-and-roce.md) 来源注记明确"NDR 为 400Gb/s，XDR 翻倍"。
[^4]: Zhu et al., "Congestion Control for Large-Scale RDMA Deployments", SIGCOMM 2015（DCQCN 的 RP/NP/CP 三角色与 α/β 规则）：https://dl.acm.org/doi/10.1145/2785956.2787484
[^5]: NCCL 官方文档 — Environment Variables（`NCCL_ALGO` 默认 unset 时按拓扑自动选择；`NCCL_IB_HCA` / `NCCL_NET_GDR_LEVEL` / `NCCL_DEBUG_FILE` 等）：https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
[^6]: nccl-tests PERFORMANCE.md（busbw 公式：AllReduce `B = algbw × 2×(n-1)/n`）：https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md ；Ring AllReduce 时间公式参考 Patarasuk & Yuan 2009 与仓库 [`../../docs/06-nccl-and-collectives.md`](../../docs/06-nccl-and-collectives.md)。
[^7]: perftest（`ib_write_bw` / `ib_write_lat`）与 rdma-core：https://github.com/linux-rdma/perftest 、https://github.com/linux-rdma/rdma-core ；NVIDIA RoCE 配置与 `cma_roce_mode` / `cma_set_udp_port`：https://docs.nvidia.com/networking/display/rdmawarenessv17linux/

> ⚠️ **需作者确认**：§3.2 的 IB 代际名称与数值全仓库口径不一（见正文提示框），本章按"NDR 400 Gb/s / XDR 800 Gb/s"统一；§3.6 `NCCL_ASYNC_ERROR_HANDLING` / `NCCL_IB_TC` 的取值随 NCCL 版本演进，请以所用版本官方 env 文档为准；§3.4 的 RoCE 同/跨交换机延迟基线（IB 1–3 μs、RoCE 2–4 μs、跨 spine +2–5 μs）为经验值，需按实际硬件标定。

## 本章小结

**核心结论**（供后续章节引用）：
1. **RDMA 快在内核旁路 + 零拷贝 + CPU 卸载 + DMA**；QP/MR/WR 是三个核心抽象，QP 必须到 RTS 才能收发，MR 的 rkey 是远端访问的凭据。
2. **RoCE v2 跑在以太网上（UDP 4791、可路由），代价是必须自建无损**；IB 自带无损但需子网管理器（SM）。
3. **无损三件套协同**：PFC 是链路层硬刹车（防丢包但会队头阻塞/风暴），ECN 是交换机打标记软降速，DCQCN 是端到端 α/β 算法；阈值（xoff/xon/headroom、Kmin/Kmax）必须按实际 buffer 标定。
4. **集合通信的数学决定网络需求**：Ring AllReduce 每 rank 传 $2(N-1)/N$ 倍数据（带宽最优，N 大时≈2×）；busbw = algbw × 2(N-1)/N，是能与 NVLink/链路峰值对比的指标。
5. **NCCL hang 排查"先网络后软件"**：定位 rank → `ibstat` 查链路 → PFC/ECN 计数 → transport 是否回退 TCP → 版本/MTU 一致性；约 80% 根因在网络层。

**与持久理解的呼应**：本章承载「U4：AI 平台运维的难点在异构与物理——GPU/RDMA/NCCL 的排障需要理解硬件行为」——PFC 阈值、QP 状态机、rail 拓扑，都是"物理层事实决定软件层表现"的铁证；同时承接「B4：物理即现实」：集合通信的算法需求是数学给定的，物理链路决定能否喂饱它，运维的全部价值在于把这两者对上。本章承载 O8（定位 NCCL 故障根因）与 O16（解释关键机制原理及其运维含义）。

**自检清单**（对应当掌握的五件事）：
- [ ] 能说出 RDMA 四项技术与 QP/MR/WR 的作用，并解释 one-sided vs two-sided → 自测：面试题 1、2、3
- [ ] 能解释 RoCE 为何必须无损，以及 PFC/ECN/DCQCN 各自的角色与风险 → 自测：面试题 5、6、7
- [ ] 能读懂 `ibstat` / `ib_write_bw` / nccl-tests 输出并立基线 → 自测：面试题 10
- [ ] 能解释 Ring 为什么带宽最优、busbw 为什么随 N 变化 → 自测：面试题 8、9
- [ ] 能按"先网络后软件"走一遍 NCCL hang 排查 → 自测：面试题 10

**下一章预告**：网络再好，也需要有人决定"哪些节点、什么时候、用多少张卡跑哪个任务"——而多节点训练任务的调度必须"整组起"，否则第 3.5 节讲的 AllReduce 会永远等不到同伴。下一章进入分布式训练平台：Slurm 的作业生命周期、Volcano 的 gang scheduling、Kueue 的多租户配额，以及训练任务失败（NCCL hang/节点掉线/checkpoint 恢复）的运维处理。

[^8]: UCCL 官方仓库（Apache-2.0）：https://github.com/uccl-project/uccl ；UCCL-EP 论文（OSDI'26，arXiv:2512.19849）与实测数据：https://uccl-project.github.io/posts/uccl-ep-full/ ；FastAGI 线下 Meetup（硅谷，2025/08）介绍：https://fastagi.substack.com/p/meetup-uccl-agent-lmcache-and-gpt
