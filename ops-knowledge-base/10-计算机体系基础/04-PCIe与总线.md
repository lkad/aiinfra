# 04-PCIe与总线

> 前两章说的都是"CPU 内部"的故事。但服务器上最贵的三个部件——**GPU、网卡、NVMe 盘——都不在 CPU
> 内部**，它们挂在 PCIe 上。这一章回答：PCIe 的带宽到底怎么算（为什么不是内存条上那个数字）、
> `lspci` 里哪两个字段能立刻看出"这块卡被降速了"、为什么 GPU 与网卡必须在**同一个 PCIe 域**
> （这是 GPUDirect / NCCL 能走直线的前提），以及为什么 NVIDIA 干脆绕开 PCIe 自造了一条总线 NVLink。
> 这一章是 07-ai平台运维 的硬件前传。

## 1. 这个东西是什么

**总线（bus）**是连接 CPU 与外围设备的通路。历史上它是**共享介质**（所有设备挂在同一条线上，谁说话谁占线），今天的 **PCIe（Peripheral Component Interconnect Express）**已经彻底变了形态：它是一张**点对点交换网络**——每个设备独享一条链路，链路之间通过 **switch** 转发，数据被打成**包**传输。

**PCIe 代际（Gen1–Gen6）**[^1]决定每条链路的**速率**；**lane（通道）**决定链路的**宽度**，写成 "x16"、"x8"、"x4" 就是 16 条、8 条、4 条并行 lane。带宽 = 速率 × 宽度，两个因子都会变化，所以"标称 x16 的卡实际只跑 x8"是性能问题里最常见的形态之一。

**NVLink** 是 NVIDIA 自研的 GPU 间直连总线，不经过 PCIe，专门给 GPU 之间搬数据。

## 2. 为什么运维关心它

- **它决定 GPU 的"喂料"上限**：一张 H100 的 HBM 带宽是 3.35 TB/s，而 PCIe Gen5 x16 单向只有 63 GB/s——**差了 50 倍以上**。所以"从主机内存搬到显存"永远是瓶颈，这解释了大量 AI 运维现象：为什么要把数据提前异步搬进显存、为什么 `cudaMemcpy` 慢会拖垮整个 epoch；
- **"降速降宽"是沉默的性能故障**：一块卡插到了错误的槽位（电气上 x16、实际 x4），系统不报错、`nvidia-smi` 也正常，只是慢。**只有 `lspci -vv` 或 `nvidia-smi -q` 里的 Link 字段能看出来**；
- **GPU 与网卡是否"同域"决定 RDMA 能不能直接走**：GPUDirect RDMA 让网卡把数据直接写进显存、绕过 CPU 和主机内存。它要求 GPU 和 NIC 在**同一个 PCIe 域**（同一 switch 下、ACS 被正确配置）。这是 AI 集群拓扑设计的第一原则，也是 09-网络基础「GPU 集群网络专题」反复出现的前提；
- **它是"硬件故障"与"软件故障"的分界证据**：Xid 79（GPU has fallen off the bus）本质就是 PCIe 链路掉了（07 模块 Ch35）；`dmesg` 里的 PCIe AER 错误、链路重训（link retrain）是比任何应用日志都硬的一手证据；
- **它不平坦**：跨 root complex、跨 socket 的 PCIe 路径与"同一 switch 下"的路径，延迟与带宽差异明显（同一台机器上不同槽位性能不同），这也是 K8s 拓扑管理要管 PCIe 亲和的原因。

一句话：**PCIe 是"算力世界里的公路网"**——算力（CPU/GPU）不缺，缺的是把数据运过去的车道。这一章要建立的能力是"看懂这条公路有几车道、有没有被限宽、以及两个收费站之间是不是直连"。

## 3. 核心原理

### 3.1 总线是什么：从"共享会议室"到"点对点高速公路"

理解 PCIe 的设计动机，要对比它取代的东西：

```
 ① 共享总线（PCI / 老式 FSB）——"会议室"
    CPU ──┬──── 同一条并行总线，所有设备共享 ────┬─ 网卡
          │   同一时刻只有一个设备能说话          ├─ 显卡
          └───────────────────────────────────┴─ 存储
    问题：设备一多就抢带宽；并行线宽越大越难提高频率；无法全双工

 ② PCIe 点对点交换——"高速公路网"
    CPU ─(root complex)─ PCIe 链路 ─┬─ Switch ─┬─ GPU0
                                    │          └─ NIC0
                                    └─ 链路 ─── GPU1
    每条链路独占带宽、全双工（收发独立）、以包传输、靠 switch 组网
```

*图 4-1：从共享总线到点对点交换——PCIe 的关键改变是"带宽变独占、方向变全双工"*

这个转变带来三个必须记住的性质：

1. **"全双工"是 PCIe 的普遍能力**，所以带宽数字必须说清方向：**每 lane 单向**、**x16 单向**、**x16 双向**是三个不同的数（厂商宣传常用双向，运维需要的是单向）；
2. **PCIe 是包交换网络**，走的层次是 事务层（TLP，承载读写请求）→ 数据链路层（DLLP，做 CRC 与重传、信用量流控）→ 物理层（电气编码）。因为要组包、校验、可能重传，**有效带宽永远低于原始线速**；
3. **"读"比"写"贵**：写是 posted（发了不等回执），读是 split-transaction（要等完成包回来）。所以 P2P 拷贝的方向、大小与流水线化程度都会显著影响吞吐。

### 3.2 PCIe 代际与每 lane 带宽：编码效率怎么算

每 lane 的有效带宽由速率与**编码效率**共同决定：

$$
\text{BW}_{\text{lane}} = \frac{R \times E}{8}
$$

*式 4-1：PCIe 每 lane 单向有效带宽（$R$ 为传输率 GT/s，$E$ 为编码效率，除以 8 换算为字节）*

编码效率是这条式子里最容易被忽略、也最能体现"为什么代数越高差距越大"的一项：

- **Gen1 / Gen2 用 8b/10b 编码**：每 10 bit 里只有 8 bit 是数据，效率 **80%**（剩下 2 bit 用于直流平衡与时钟恢复）；
- **Gen3 / Gen4 / Gen5 改用 128b/130b**：效率 **98.5%**，几乎无损；
- **Gen6 用 PAM4（一个符号传 2 bit）加 FLIT 分帧与轻量 FEC**：效率计算方式又变了，属于另一套体系。

把式 (4-1) 代进去，得到运维要背的那张表：

| 代际 | 传输率 | 编码 | 每 lane 单向 | x16 单向 | x16 双向 | 同期典型设备 |
|---|---|---|---|---|---|---|
| Gen1 | 2.5 GT/s | 8b/10b | ~0.25 GB/s | ~4 GB/s | ~8 GB/s | 早期千兆网卡 |
| Gen2 | 5 GT/s | 8b/10b | ~0.5 GB/s | ~8 GB/s | ~16 GB/s | 万兆网卡、SATA 卡 |
| Gen3 | 8 GT/s | 128b/130b | ~0.985 GB/s | ~15.8 GB/s | ~31.5 GB/s | 100G 网卡、NVMe |
| Gen4 | 16 GT/s | 128b/130b | ~1.97 GB/s | ~31.5 GB/s | ~63 GB/s | 200G 网卡、Gen4 NVMe |
| Gen5 | 32 GT/s | 128b/130b | ~3.94 GB/s | ~63 GB/s | ~126 GB/s | 400G 网卡、H100 主机接口 |
| Gen6 | 64 GT/s | PAM4 + FLIT/FEC | ~7.6 GB/s | ~121 GB/s | ~242 GB/s | 900G 级网卡 / 新一代 GPU |

*表 4-1：PCIe 代际带宽（单向/双向、每 lane 与 x16；Gen6 含 FEC 开销，以 PCI-SIG 规范为准）*

**怎么用这张表**[^2]：一台机器上"能不能让 8 张 H100 都被喂饱"这类问题，答案就藏在这里。此外，**这解释了为什么直连 GPU 的"主机接口带宽"会成为瓶颈**——H100 SXM 的 NVLink 是 900 GB/s（双向；单向 450 GB/s），而它的 PCIe Gen5 x16 只有 126 GB/s（双向）：**凡是走 PCIe 的路径，就是整个数据通路上最窄的一节**。

### 3.3 lane 数与速率协商：为什么"插错槽位"就减半

PCIe 设备与上游端口会**协商**出一组双方都支持的参数：速率（Gen）与宽度（lane 数）。协商结果是"两边取小值"：

```
 设备能力（max）           上游端口能力          实际协商（current）
   Gen5 x16          +      Gen4 x16        →      Gen4 x16      ← 受端口限制
   Gen5 x16          +      Gen5  x8        →      Gen5 x8       ← 受槽位电气限制
   Gen4 x8           +      Gen4 x16        →      Gen4 x8       ← 受设备限制
```

*图 4-2：PCIe 链路的"水桶效应"——最终速率与宽度都由较弱的一方决定*

宽度受什么限制？**槽位的电气布线**。主板上常见的物理槽位长度与实际电气宽度并不一致（"物理 x16、电气 x8/x4"是常态，尤其在多卡主板上，因为 CPU 提供的 lane 总数有限）；另外 **riser 卡、M.2 转接、背板**也可能把 x16 拆成 x4+x4+x4+x4（bifurcation）。于是就有了"把卡插到了能插进去、但不是最优的那个槽位"这类问题。

运维的处理办法很朴素：**别背槽位图，直接读协商结果**。

```bash
# 一个设备一行，直接看 current vs max（需物理机；本机无 PCIe capability，见 §4）
for d in /sys/bus/pci/devices/*/; do
  printf "%s  cur=%s/%s  max=%s/%s\n" "$(basename $d)" \
    "$(cat $d/current_link_speed 2>/dev/null)" "$(cat $d/current_link_width 2>/dev/null)" \
    "$(cat $d/max_link_speed 2>/dev/null)" "$(cat $d/max_link_width 2>/dev/null)"
done
```

`current` 与 `max` 不相等就是"被降速/降宽"。[^7]GPU 场景还有更顺手的官方命令：`nvidia-smi -q | grep -A3 -i "Link"` 会给出 `PCIe Generation` 与 `Link Width` 的当前值与最大值——**这是 GPU 到货验收与故障复盘的必查项**。

### 3.4 PCIe 拓扑：root complex、switch、endpoint

PCIe 拓扑像一张小网络，四种角色：

```
                ┌──────────────────────────────────────────────┐
                │              CPU（含 root complex）           │
                │   ┌──────────────┐      ┌──────────────┐     │
                │   │ Root Port A  │      │ Root Port B  │     │
                │   └──────┬───────┘      └──────┬───────┘     │
                └──────────┼────────────────────┼──────────────┘
                           │                    │
                    ┌──────┴──────┐             │
                    │ PCIe Switch │             │
                    └──┬───────┬──┘             │
                  ┌────┘       └────┐           │
              ┌───┴───┐      ┌─────┴──┐    ┌────┴────┐
              │ GPU 0 │      │ NIC 0  │    │ GPU 1   │
              │endpoint│     │endpoint│    │endpoint │
              └───────┘      └────────┘    └─────────┘
              └──── 同一 PCIe 域（同 switch）────┘   └─ 另一个域 ─┘
```

*图 4-3：PCIe 拓扑——GPU0 与 NIC0 同域（可 P2P 直连），GPU1 在另一个域（要跨 root port 绕行）*

四个角色的职责：

| 角色 | 职责 | 运维含义 |
|---|---|---|
| **Root Complex（RC）** | CPU 侧的 PCIe 根，负责地址空间映射与请求发起 | 每个 RC 背后是一颗 CPU 的 PCIe lane 资源；跨 RC 就是跨 socket，代价更高 |
| **Root Port** | RC 下游的一个"出口" | 挂在同一个 root port 下的设备天然同域 |
| **Switch** | 扩展"车道数"，多条上游/下游链路 | **同 switch 下的设备能 P2P**；跨 switch 需要上游 switch 支持转发 |
| **Endpoint** | 具体设备（GPU/NIC/NVMe） | 每个设备有一个 **BDF 地址**（`domain:bus:device.function`） |

**BDF 地址**是 PCIe 世界的门牌号，也是运维定位问题的坐标：`0000:41:00.0` 中的 `0000` 是域、`41` 是总线、`00` 是设备、`0` 是功能号。一块多功能卡（比如 GPU 的音频功能）会有 `.0` 和 `.1` 两个功能；`lspci` 输出的第一列就是 BDF。

### 3.5 为什么 GPU 与网卡必须"同域"：P2P 与 GPUDirect 的前提

这是本章对 AI 平台最重要的铺垫。先看清数据要走的两种路径：

```
 ① 不同域（最坏情况）：数据绕道主机内存，CPU 与内存带宽都是瓶颈
    GPU0 ──PCIe──▶ Root Port A ──PCIe──▶ Root Port B ──PCIe──▶ NIC0
             还要经由主机内存做中转（甚至要 CPU/驱动参与拷贝）

 ② 同域 + P2P（GPUDirect 目标）：数据在 switch 内部直转，不碰 CPU 与主机内存
    GPU0 ──PCIe──▶ Switch ──PCIe──▶ NIC0        （单跳，DMA 直达显存）
```

*图 4-4：同域与不同域的差别——P2P 让数据"在交换机里拐个弯"，而不是"绕一趟 CPU"*

**GPUDirect RDMA**[^4] 就是路径 ②：网卡直接对显存发起 DMA（读写），CPU 只负责"开门"（注册内存、建连接），数据搬运全由硬件完成。它依赖三个条件：

1. **GPU 与 NIC 在同一 PCIe 域**（或至少路径上的 switch 支持并允许 P2P 转发）；
2. **ACS（Access Control Services）被正确配置**：ACS 是 PCIe 的隔离机制（防止一个设备偷看另一个设备的流量，虚拟化下默认常开）。**ACS 开启会阻断 P2P**，需要在 BIOS/内核参数里关闭或设置为 redirect。这是 AI 集群上线时最常见的"P2P 悄悄不工作"的原因；
3. **IOMMU 允许 P2P 映射**（`iommu=pt`、ACS 覆盖等），否则 DMA 重映射会拦住设备间访问。

**运维的核对手法**有两条，都值得记住：

- `nvidia-smi topo -m`：输出矩阵里 `NV*` 表示走 NVLink（数字是跳数）、`PIX` 表示同一 PCIe switch 下（P2P 最佳）、`PXB` 表示经过多个 switch、**`SYS` 表示要跨 NUMA/root complex（最差）**。看到 `SYS` 就该警惕；
- **实测优于推断**：跑一次 `nccl-tests` 或 `ib_write_bw`（配合 `--use_cuda`），如果带宽远低于预期，回来查拓扑与 ACS。

> 💡 **常见坑**：`nvidia-smi topo -m` 显示 `PIX`（同 switch）**不等于** P2P 一定可用——ACS 与 IOMMU 仍可能把它拦掉。反过来，拓扑矩阵是在"理想情况下"的推断，`P2P` 的实际可用性要用带宽实测（`p2pBandwidthLatencyTest` 或 nccl-tests）确认。**拓扑看路径，带宽证实能力**，两者缺一不可。

### 3.6 从 PCIe 到 NVLink：为什么 NVIDIA 另造一条总线

现在可以正面回答"为什么 GPU 不走 PCIe、而要造 NVLink"了。把差距摆出来：

| 维度 | PCIe Gen5 x16 | NVLink 4.0（H100，单卡） | 差距 |
|---|---|---|---|
| 双向带宽 | ~126 GB/s | **900 GB/s**（18 link × **50 GB/s 双向**） | ~7 倍 |
| 单向带宽 | ~64 GB/s | **450 GB/s** | ~7 倍 |
| 路径 | 经 root complex / switch，可能跨 NUMA | GPU 之间直连（配 NVSwitch 可全互联） | 单跳 vs 多跳 |
| 设计目标 | 通用外设互联（要兼容硬盘、网卡、USB…） | 只服务 GPU 间大块数据搬运 | 专用 vs 通用 |
| 协议开销 | 包协议 + 信用量流控 + 可能的 IOMMU 翻译 | 为高带宽低延迟优化，可做更细粒度同步 | — |

*表 4-2：PCIe Gen5 x16 与 NVLink 4.0 的对比（NVLink 数字取自 NVIDIA H100 规格）*[^3]

**为什么通用总线注定追不上专用总线？** 三个层面的原因，每一条都是"设计决定了上限"的实例：

1. **设计目标不同**：PCIe 要兼容"热插拔、任意设备、多种电源管理、虚拟化隔离"，每一条都是开销。ACS、IOMMU、AER 这些机制对网卡和硬盘是必要的，对"7×24 拼命同步梯度的 GPU 之间"是纯负担；
2. **物理距离与拓扑不同**：PCIe 要走主板走线、经过 switch 层级、可能跨 socket；NVLink 是短距离高密度链路 + NVSwitch，跳数与延迟都更低；
3. **协议要匹配负载**：GPU 之间的负载是**大块、方向密集、需要细粒度同步**（AllReduce 的 ring/tree 通信），可以为此专门优化；PCIe 必须照顾"一个 4 KB 随机读"。

所以 NVLink 不是"更快的 PCIe"，而是**另一条设计路线**——就像"专用的高铁"与"通用公路"。反过来，这也解释了为什么 **NCCL 会优先选择 NVLink、其次 PCIe P2P、最次才走主机内存中转**：它是在按拓扑选最宽的那条路。

> 💡 **常见坑**：把 AI 服务器当成"PCIe 大机器"来规划。一台 8 卡 H100 节点里，卡间通信走 NVLink/NVSwitch（双向 900 GB/s），而**出节点**要走网卡——网卡的 PCIe 侧带宽（400G ≈ 50 GB/s）与 NVLink 差一个数量级。所以"节点内不是瓶颈、节点间才是"是 AI 网络的常态，扩容时该先算清哪一段最窄（09-网络基础「GPU 集群网络专题」有完整的拓扑演进）。

### 3.7 PCIe 的其余运维面：省电、错误与虚拟化

三个日常会碰到、但各自只在特定场景咬人的特性：

**① ASPM（Active State Power Management）——省电与延迟的权衡。** PCIe 链路空闲时可以把 lane 置入低功耗状态（L0s/L1/L2），有流量再唤醒。省电对机房有意义，但**唤醒有延迟**，对延迟敏感的网卡/RDMA 场景常被建议关闭或降到较浅的档位（`pcie_aspm=off` 或 BIOS 设置）。这也是"同一个型号的网卡在不同机器上延迟不同"的原因之一。

**② AER（Advanced Error Reporting）——链路层面的错误证据。**[^6] PCIe 有分层错误报告：**可纠正错误**（correctable，链路自动重训/重传，会打日志但不影响功能）与**不可纠正错误**（uncorrectable fatal/non-fatal）。运维要认识的关键词是 `AER`、`link down`、`link retrain`、`Bad TLP/DLLP`：`dmesg` 里出现这些，说明问题在物理层（槽位、riser、线缆、供电），而不是驱动或应用。**Xid 79 的"GPU 掉出总线"就是这一类**——先修物理层，重启应用没有意义（07 模块 Ch35）。

**③ SR-IOV 与直通（passthrough）——虚拟化下的 PCIe。** SR-IOV 让一块物理设备（网卡/GPU）表现为多个虚拟功能（VF）分给不同虚拟机/容器，能达到接近原生的性能；GPU 直通（VFIO）是把整块卡交给一个虚拟机。两者都要处理 IOMMU 分组、ACS 与 P2P 的关系——**虚拟化层越厚，P2P 越容易被拦住**，这也是"虚拟机上 NCCL 性能不如物理机"的一部分原因。

## 4. 实战命令 / 配置文件

> ⚠️ **环境说明**：本教材实验环境是 QEMU/KVM 客户机（440FX 传统 PCI 桥，设备为 virtio）。**它不呈现 PCIe capability**，因此 `LnkCap`/`LnkSta`、`/sys/.../current_link_speed`、`dmidecode -t slot` 在本机均无输出——这些项**必须在物理机上验证**。本节把"实机可验证的部分"与"物理机项"分开标注。[^5]

```bash
# ── 1. 看清设备与拓扑（实机可验证）──
lspci                        # 设备列表（第一列就是 BDF：domain:bus:device.function）
lspci -nn                    # 带厂商:设备 ID（用于精确识别型号）
lspci -tv                    # 拓扑树：能看出谁挂在同一个 root port / switch 下 ← 最重要
lspci -v                     # 详细信息（含 IRQ、内存窗口、内核驱动）
lspci -vv                    # 全量：含能力列表（PCIe capability 在物理机上才有）
lspci -vv -s 41:00.0         # 指定 BDF 看单设备
lspci -d 10de: -nn           # 只看 NVIDIA 设备（10de 是 NVIDIA 的厂商 ID）
lspci -d 15b3: -nn           # 只看 Mellanox 网卡
sudo dmidecode -t slot       # 物理槽位清单（物理机才有；本机输出为空）

# ── 2. 判断"有没有被降速/降宽"（物理机；GPU 场景用 nvidia-smi 更快）──
sudo lspci -vv -s 41:00.0 | grep -A 3 -i "LnkCap\|LnkSta"
#   LnkCap: Port #0, Speed 32GT/s, Width x16, ASPM L1, Exit Latency ...   ← 设备/端口能力
#   LnkSta: Speed 32GT/s (ok), Width x16 (ok)                             ← 实际协商结果
#   → LnkSta 低于 LnkCap 就是降速/降宽，去查槽位电气宽度、riser、BIOS bifurcation
for d in /sys/bus/pci/devices/*/; do
  printf "%s cur=%s/%s max=%s/%s\n" "$(basename $d)" \
    "$(cat $d/current_link_speed 2>/dev/null)" "$(cat $d/current_link_width 2>/dev/null)" \
    "$(cat $d/max_link_speed 2>/dev/null)" "$(cat $d/max_link_width 2>/dev/null)"
done
nvidia-smi -q | grep -A 4 -i "Link"          # GPU 的 PCIe Generation / Link Width（当前 vs 最大）

# ── 3. 核对 GPU–NIC 是否同域（AI 平台必做）──
nvidia-smi topo -m                # NV*/PIX/PXB/SYS 矩阵：PIX 同 switch、SYS 跨 NUMA/RC
# 实测 P2P 与带宽（需 GPU + CUDA 工具，需在对应环境验证）：
#   ./p2pBandwidthLatencyTest       # CUDA samples：验证 P2P 是否真的可用
#   ./build/all_reduce_perf -b 8G -e 8G -f 2 -g 8   # nccl-tests：端到端验证
# 查看 ACS（P2P 的拦路虎；需 root，物理机）：
#   sudo lspci -vvv | grep -i acs
#   sudo dmesg | grep -i "ACS.*disabled\|acs_override"

# ── 4. 链路错误取证 ──
dmesg -T | grep -iE "aer|pcie|link (down|retrain)|Bad TLP|Bad DLLP|Corrected error"
journalctl -k | grep -iE "aer|pcieport"
cat /sys/bus/pci/devices/*/aer_dev_correctable 2>/dev/null   # 可纠正错误计数（物理机）
cat /sys/bus/pci/devices/*/aer_dev_fatal 2>/dev/null          # 致命错误计数（物理机）
# 典型输出：BadTLP 3 / BadDLLP 1 / Timeout 0 —— 非零即为物理层/链路问题的证据

# ── 5. 省电与（可选）关掉 ASPM ──
lspci -vv | grep -i "ASPM"                      # 看当前 ASPM 协商档位
# 内核参数关闭（延迟敏感场景）: GRUB_CMDLINE_LINUX="pcie_aspm=off" → update-grub → reboot
cat /sys/module/pcie_aspm/parameters/policy     # default / performance / powersave
```

**BDF 与拓扑怎么落到工作文档里**：把 `lspci -tv` 的树 + 每块卡的 LnkSta + `nvidia-smi topo -m` 矩阵一起存档，形成这台机器的"PCIe 布线图"。这一张图能回答的运维问题包括：8 张卡分别在哪个 root port 下、哪些卡与哪块网卡同 switch（能走 GPUDirect）、哪块卡插在了 x8 槽位上。**AI 集群的到货验收，这张图比 CPU 型号重要得多。**

**BIOS / 厂商侧的常见开关**（需在对应环境按厂商文档核对）：Above 4G Decoding（多卡大显存映射必需）、PCIe Bifurcation（拆宽）、ACS Override、SR-IOV、ASPM 档位、以及"Numa mode"（UMA/NUMA 切换，会同时影响第 03 章的内存视图）。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| GPU 训练吞吐低于预期，卡本身正常 | 卡跑在 x8 或上一代速率 | `lspci -vv` 看 `LnkSta` vs `LnkCap`；`nvidia-smi -q` 看 PCIe Link；换槽位/查 riser |
| 多卡机器上部分卡明显更慢 | 槽位电气宽度不同（物理 x16、电气 x8/x4） | 对照主板手册的电气表，或直接读 `current_link_width` |
| GPUDirect 不生效、RDMA 带宽只有一半 | GPU 与 NIC 不同域，或 ACS 拦住了 P2P | `nvidia-smi topo -m` 看是否 `PIX/PXB`；查 ACS/IOMMU；必要时调整槽位或 BIOS |
| 链路随机报错、设备掉线 | AER：链路重训/物理层问题（线缆、riser、供电、接触） | `dmesg` 查 AER/link down；重插/换槽/换 riser；先修物理层再谈软件 |
| 同一型号网卡在不同机器延迟不同 | ASPM 档位不同导致唤醒延迟 | 对比 `lspci -vv` 的 ASPM；延迟敏感场景关 ASPM 或设 performance |
| 虚拟机上 P2P/NCCL 性能远差于物理机 | IOMMU + ACS 分组拦住 P2P；VF 数量限制 | 核对 IOMMU 分组与 ACS；关键通信密集型任务优先物理机 |
| 加了 GPU 后系统起不来/显存只认到一部分 | Above 4G Decoding 未开、MMIO 地址空间不足 | BIOS 打开 Above 4G Decoding；核对 MMIO 窗口 |
| 换了机器/加了卡后拓扑变了 | 槽位与 CPU 的 PCIe lane 分配由主板固定 | 重新出图（`lspci -tv` + `topo -m`），不要沿用旧记录 |

**调优主线**：PCIe 侧几乎没有"调"，只有**"配对"**——把设备放在正确的槽位上（宽度、速率、同域），把 BIOS 开关打开（Above 4G、Bifurcation、ACS 策略），剩下的交给拓扑。**PCIe 优化的核心动作是"核对"，而不是"调节"**：一张正确的布线图，比任何参数都值钱。用户空间可调的只有 ASPM 与（通过厂商工具设置的）某些性能档位。

## 6. 调试 / 排障流程

```
"GPU/网卡/NVMe 性能不对，或者设备掉了"
  │
  ├─1. 设备在不在？（最基础的一步）
  │      lspci -nn | grep -i nvidia / mellanox / non-volatile
  │      不在 → 查 BIOS（Above 4G、插槽使能）、供电、物理接触；dmesg 看枚举失败
  │
  ├─2. 链路参数对不对？"降速降宽"专项
  │      lspci -vv -s <BDF> | grep -A3 "LnkCap\|LnkSta"
  │      LnkSta < LnkCap → 槽位/riser/BIOS bifurcation；换槽位复验
  │      GPU 用 nvidia-smi -q | grep -A4 -i Link 交叉确认
  │
  ├─3. 拓扑对不对？"同域"专项（AI 场景关键）
  │      lspci -tv：看设备挂在哪个 root port / switch 下
  │      nvidia-smi topo -m：NV*/PIX/PXB/SYS 矩阵
  │        SYS  → 跨 NUMA/RC，检查是否插错 socket 侧
  │        PIX 但 P2P 不工作 → 查 ACS / IOMMU / BIOS
  │      实测验证：p2pBandwidthLatencyTest / nccl-tests / ib_write_bw
  │
  ├─4. 链路错误专项（掉线、随机报错、性能抖动）
  │      dmesg -T | grep -iE "aer|link down|link retrain|Bad TLP"
  │      aer_dev_correctable / aer_dev_fatal 计数是否增长
  │      有错误 → 物理层：重插、换槽、换 riser/线缆、查供电与散热
  │
  ├─5. 延迟专项（RDMA/存储延迟偏高）
  │      lspci -vv | grep ASPM → 档位是否过深；对比关掉前后的延迟
  │
  └─6. 固化：把 BDF → 槽位 → root port/switch → NUMA 节点 记录成文档，
         纳入到货验收清单；变更后重新出图
```

## 7. 面试题型库

1. 「PCIe Gen5 x16 的单向带宽是多少？怎么算？」→ 式 (4-1)：32 GT/s × 128/130 ÷ 8 ≈ 3.94 GB/s/lane，×16 ≈ 63 GB/s 单向（双向约 126 GB/s）。
2. 「为什么 Gen3 开始带宽提升更"干净"？」→ 编码从 8b/10b（80% 效率）换成 128b/130b（98.5%），同样的传输率提升带来更多有效带宽。
3. 「一块 x16 的卡实际只跑 x8，怎么发现、怎么修？」→ `lspci -vv` 看 `LnkSta` vs `LnkCap`（或 `nvidia-smi -q` 的 Link 字段）；原因是槽位电气宽度/riser/BIOS bifurcation，换到正确的槽位。
4. 「什么是 root complex 和 PCIe switch？为什么它们决定性能？」→ RC 是 CPU 侧的 PCIe 根，switch 用来扩展下游链路；**同 switch 下的设备可以 P2P 直连**，跨 RC 要绕行且可能跨 NUMA，延迟与带宽都更差。
5. 「GPUDirect RDMA 需要什么前提？」→ GPU 与 NIC 在同一 PCIe 域（同 switch）＋ ACS 关闭/redirect ＋ IOMMU 允许 P2P；还要用带宽实测确认（`p2pBandwidthLatencyTest`/nccl-tests），因为拓扑显示 `PIX` 不代表 P2P 一定可用。
6. 「NVIDIA 为什么要造 NVLink？」→ PCIe 是为通用外设设计的（兼容性/隔离/电源管理带来开销），且要经 switch/RC 绕行；GPU 间是大块、方向密集、需细粒度同步的负载。NVLink 4.0 单卡双向 900 GB/s（单向 450 GB/s），约是 PCIe Gen5 x16（单向 126 GB/s）的 3.6 倍（按双向 252 GB/s 算则是 3.6 倍）。
7. 「NCCL 选路径的顺序是什么？」→ 优先 NVLink，其次 PCIe P2P，最次走主机内存中转——它按"最宽的那条路"选，这也是拓扑为什么要画。
8. 「`dmesg` 里出现 AER / link down 说明什么？」→ PCIe 物理层问题（槽位、riser、线缆、供电、接触）。Xid 79（GPU 掉出总线）属于这一类：先修物理层，重启应用无效。
9. 「ASPM 为什么会让延迟变高？」→ 空闲时链路进低功耗态，唤醒有额外延迟；延迟敏感的网卡/RDMA 场景常关闭或改 performance 档。
10. （思考题·AI 平台）「一台 8 卡节点上，为什么"节点内不是瓶颈、节点间才是"？」→ 卡间走 NVLink（双向 900 GB/s 级），出节点只能走网卡，而网卡的 PCIe 侧带宽（400G ≈ 50 GB/s 单向）与 NVLink 差一个数量级；所以扩容要先算清最窄的那一段。

## 8. 进一步阅读

- PCI-SIG 官方规范入口（PCIe Base Specification，Gen1–Gen6 的传输率/编码/FLIT 定义）：https://pcisig.com/specifications
- NVIDIA H100 产品页（NVLink 4.0 900 GB/s、PCIe Gen5 主机接口、HBM3 3.35 TB/s）：https://www.nvidia.com/en-us/data-center/h100/
- NVIDIA NVLink 官方介绍（各代带宽：3.0 600 GB/s、4.0 900 GB/s、5.0 1800 GB/s）：https://www.nvidia.com/en-us/data-center/nvlink/
- NVIDIA GPUDirect RDMA 文档（P2P DMA 的前提与限制）：https://docs.nvidia.com/cuda/gpudirect-rdma/index.html
- NVIDIA《GPUDirect Technology》白皮书系列（含 storage 与 P2P 的拓扑要求）
- `man lspci` / `man setpci`：https://man7.org/linux/man-pages/man8/lspci.8.html
- Linux 内核 PCI 文档（AER、ASPM、`pcie_aspm` 参数）：https://docs.kernel.org/PCI/ ；内核命令行参数：https://docs.kernel.org/admin-guide/kernel-parameters.html
- 仓库现有深度文档与专题：[`../../docs/25-pcie-nvlink-topology.md`](../../docs/25-pcie-nvlink-topology.md)（如存在）、[`../09-网络基础/专题-GPU集群网络百卡到万卡.md`](../09-网络基础/专题-GPU集群网络百卡到万卡.md)、[`../07-ai平台运维/01-GPU硬件与驱动.md`](../07-ai平台运维/01-GPU硬件与驱动.md)

---

## 来源

[^1]: PCI-SIG PCI Express Base Specification（Gen1–Gen6 的传输率与编码：8b/10b、128b/130b、Gen6 的 PAM4 + FLIT/FEC；每 lane 有效带宽即式 4-1 的原始出处）：https://pcisig.com/specifications（站点对自动化访问返回 403，属正常反爬，读者浏览器可直接打开）
[^2]: NVIDIA H100 Tensor Core GPU 产品页（NVLink 4.0 900 GB/s = 18 link × 50 GB/s、PCIe Gen5 主机接口、HBM3 80 GB / 3.35 TB/s）：https://www.nvidia.com/en-us/data-center/h100/
[^3]: NVIDIA NVLink 官方介绍（NVLink 3.0/4.0/5.0 带宽）：https://www.nvidia.com/en-us/data-center/nvlink/
[^4]: NVIDIA GPUDirect RDMA 文档（P2P DMA 的软件栈与前置条件：设备同域、ACS/IOMMU 配置）：https://docs.nvidia.com/cuda/gpudirect-rdma/index.html
[^5]: 本机实测（Ubuntu 20.04 / kernel 5.4.0-216 / QEMU-KVM 440FX 客户机）：`lspci`、`lspci -nn`、`lspci -tv`、`lspci -v`、`dmidecode -t slot`（空输出——虚拟机无 SMBIOS 槽位信息）。**本机不呈现 PCIe capability，`LnkCap`/`LnkSta`/`current_link_speed`/`aer_dev_*` 均无法实测，相关命令与判读标注为「需在对应环境验证」。**
[^6]: Linux 内核 PCI 子系统文档（AER 可纠正/不可纠正错误、ASPM 策略、`pcie_aspm` 内核参数）：https://docs.kernel.org/PCI/ 、 https://docs.kernel.org/admin-guide/kernel-parameters.html
[^7]: `lspci -vv` 的 `LnkCap`/`LnkSta`、`nvidia-smi topo -m` 的 `NV*/PIX/PXB/SYS` 图例语义见 `man lspci` 与 NVIDIA 官方文档：https://man7.org/linux/man-pages/man8/lspci.8.html 、 https://docs.nvidia.com/deploy/nvidia-smi/

> ⚠️ **需作者确认**：§3.2 表 4-1 的 Gen6 行（PAM4 + FLIT 的净有效带宽 ~7.6 GB/s/lane）与 x16 双向 ~242 GB/s 取自公开资料，不同来源对 FEC 开销的计法略有差异，**请以 PCI-SIG PCIe 6.0 规范为准**；§3.5 的"ACS 阻断 P2P"结论依赖具体 BIOS/平台的 ACS 默认值与 `pcie_acs_override` 支持，正文已提示"需按厂商文档核对"；§3.7 关于 ASPM 对 RDMA 延迟影响的量化需在目标网卡与平台上实测。

## 本章小结

**核心结论**（供后续章节引用）：
1. **PCIe 是点对点包交换网络，不是共享总线**：每链路独占带宽、全双工，因此带宽必须说清方向（**每 lane 单向 / x16 单向 / x16 双向**是三个不同的数）。
2. **每 lane 带宽 = 传输率 × 编码效率 ÷ 8**（式 4-1）。Gen1/2 是 8b/10b（80%），Gen3–5 是 128b/130b（98.5%）。Gen5 x16 ≈ 63 GB/s 单向 / 126 GB/s 双向。
3. **实际链路速率与宽度由"两边取小"协商决定**（水桶效应）。发现"降速降宽"的办法就是看 `LnkSta` vs `LnkCap`（或 `nvidia-smi -q` 的 Link 字段）；原因是槽位电气宽度、riser、BIOS bifurcation。
4. **拓扑决定数据走哪条路**：同 switch 下的 GPU 与 NIC 可 P2P 直连（GPUDirect RDMA 的前提），跨 root complex 就得绕行、甚至跨 NUMA。**ACS 与 IOMMU 是 P2P 的常见拦路虎**，且"拓扑显示同域"不等于"P2P 一定可用"——要用带宽实测证实。
5. **PCIe 的物理上限决定了 NVLink 的存在**：H100 的 NVLink 4.0 单卡双向 900 GB/s（单向 450 GB/s）约是 PCIe Gen5 x16（双向 126 GB/s、单向 64 GB/s）的 7 倍（双向对双向）。**PCIe 为通用外设设计，NVLink 为 GPU 间大块搬运设计**——这是"设计目标决定性能上限"的教科书案例，也是 07 模块所有 GPU 通信结论的物理根。

**与持久理解的呼应**：本章把「B4 物理即现实」写成了一张带宽表——63 GB/s 与 900 GB/s 之间的差距不是调参能补的，它决定了 AI 平台的架构约束（节点内用 NVLink、节点间用 RDMA）；同时落实「B6 设计决定运维」：**PCIe 的存在方式（需要核对槽位、ACS、拓扑）是它"通用总线"这个设计选择的直接后果**，而这些核对动作最终会变成 AI 集群的到货验收清单。也落实「U7：用系统设计的假设反推偏差」——"设备之间可以随便互相访问"与"总线是共享的、带宽随便用"这两条假设，一旦碰上 ACS、跨 root complex、共享 switch，偏差就变成"P2P 悄悄不工作"与"带宽只有预期的一半"；落实「U8：每个性能数字背后都有一个设计模型」——"链路带宽"必须由式 (4-1) 的速率 × 宽度 × 编码效率才能算出来，直接抄标称值必然算错。本章承载 O13（从 PCIe 拓扑读出瓶颈与故障点、指出设计权衡）与 O16（解释 P2P/GPUDirect/NVLink 机制及其运维含义），并为「U4：AI 平台运维的难点在异构与物理」提供硬件基础，为 07-ai平台运维 的 GPU 拓扑分析、NCCL 路径选择铺好全部前提。

**自检清单**：
- [ ] 能用式 (4-1) 手算 Gen3/Gen4/Gen5 的每 lane 与 x16 单向带宽 → 重读 3.2，自测：面试题 1、2
- [ ] 能说出"降速降宽"的两种成因与一条核对命令 → 重读 3.3，自测：面试题 3
- [ ] 能画出 root complex / root port / switch / endpoint 的关系，并解释"同域"为什么值钱 → 重读 3.4/3.5，自测：面试题 4、5
- [ ] 能说出 GPUDirect RDMA 的三个前提，并指出"拓扑 ≠ 能力" → 重读 3.5，自测：面试题 5、7
- [ ] 能解释"为什么 NVIDIA 造 NVLink"，并给出 PCIe 与 NVLink 的带宽量级对比 → 重读 3.6，自测：面试题 6、10

**下一章预告**：算力和搬运都讲完了，还差"**数据放在哪**"——PCIe 上挂的不只有 GPU 和网卡，还有持久化存储。下一章进入存储介质与接口：HDD 的寻道与旋转延迟为什么让它天生不适合随机 IO、SSD 的页/块与写放大怎么会把寿命吃掉、NVMe 相比 SATA 到底快在哪里、RAID 级别的写惩罚、以及 fio/iostat 该怎么读。这一章也是全模块里唯一"运维能直接向业务交付数字"的一章。
