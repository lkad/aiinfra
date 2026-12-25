# 03-内存与NUMA

> 上一章讲完了"离 CPU 最近的缓存"，本章往外推到 DRAM——也就是运维每天在 `free -h` 里看的那块东西。
> 主线是三个"为什么"：为什么内存带宽一代代翻倍、而延迟几十年几乎没降？为什么把进程绑在 CPU 上还不够、
> 还得管"内存挂在哪颗 CPU 后面"？为什么数据库和大模型推理都在乎大页（HugePages）？
> 这一章之后，"`numactl` 绑核绑内存" 就不再是一句咒语，而是可以推导出来的动作。

## 1. 这个东西是什么

**DRAM（动态随机存取存储器）**是主存[^1]，它的基本单元是一个电容加一个晶体管：电容存电荷表示 0/1，晶体管负责读写。用"电容"意味着两件事——**密度可以做得极高**（同样面积容量是 SRAM 的几十倍），**但电荷会漏**，必须定期刷新（refresh），且读出需要"先激活一整行再取一列"的物理过程。这两件事决定了内存的行为特征：**容量便宜、带宽可观、但延迟降不下来**。

**内存通道（channel）**是 CPU 内存控制器到内存条的独立数据通路。多通道并行是现代内存带宽的主要来源。

**NUMA（Non-Uniform Memory Access，非统一内存访问）**指一种内存架构：CPU 被分成若干节点（node），每个节点的内存物理上挂在自己的内存控制器后面，**访问本地内存快、访问别的节点的内存慢**。与之相对的 **UMA（统一内存访问）**是所有 CPU 访问所有内存等距——今天的多路服务器几乎全是 NUMA，单路机器则是"只有一个节点的 NUMA"。（第 02 章的 **图 2-3** 给出了 CPU↔L1↔L2↔L3↔本地/远端 DRAM 的完整结构图，建议对照阅读。）

**TLB（Translation Lookaside Buffer）**是地址翻译的缓存，**大页（HugePage）**是为 TLB 量身定做的机制。**ECC（Error Correcting Code）**是内存错码校验与纠正，是硬件"把话说清楚"的通道。

## 2. 为什么运维关心它

- **它是"加核不涨"的第二个原因**：上一章是缓存，这一章是带宽。本机实测：单线程内存带宽 16.8 GB/s，**8 个线程一起做也只有 22.0 GB/s——1.3 倍，而不是 8 倍**。内存带宽是共享资源，会先饱和；
- **跨 NUMA 访问是"看不见的两倍慢"**：同一份代码、同一份数据量，仅仅因为进程与内存落在了不同的 socket 上，延迟就可能翻倍。这类问题在监控上看不出任何异常（CPU 不高、内存不缺），只能靠 NUMA 视角发现；
- **AI 平台的头号性能变量之一**：NCCL 的共享内存段、GPU pinned memory、网卡 DMA 缓冲都要"靠哪颗 CPU 近"，跨 NUMA 的集合通信会明显变慢。`nvidia-smi topo -m` 输出里的 `SYS` 就是 NUMA 警告信号（07-ai平台运维 展开）；
- **`numactl` 是少数"一改就见效"的运维动作**：它属于"配置正确性"而不是"调优",配错了就是系统性损失；
- **ECC 报错需要有分级直觉**：单 bit 错误（SBE/CE）常见且可容忍，双 bit（DBE/UE）不可容忍。看不懂 `dmesg` 里的 MCE/EDAC 日志，就会把"内存已经开始坏了"当成"玄学抽风"。

一句话：**缓存的假设是"数据就在附近"，内存的假设是"所有内存一样近"**。NUMA 打破的就是后面这个假设。

## 3. 核心原理

### 3.1 DRAM 与 DDR：为什么带宽一代代涨、延迟几乎不降

在钻进 DDR 代际细节之前，先把**内存放在整个存储层级里的位置**固定下来——这张结构图（与第 02 章 图 2-2 同源）是本章所有讨论的坐标系：**内存不是孤立的，它上面是缓存、下面是持久存储，左右还分 NUMA 节点**。

```mermaid
flowchart TB
    subgraph CORE0["Core 0（每核私有）"]
        REG0["寄存器 ~1KB · 0.3ns"]
        L1a["L1 32KiB · 1.3ns"]
        L2a["L2 512KiB · 5.1ns"]
    end
    subgraph CORE1["Core 1（每核私有）"]
        REG1["寄存器"]
        L1b["L1 32KiB · 1.3ns"]
        L2b["L2 512KiB · 5.1ns"]
    end
    L3["L3 32MiB · 14ns（同 socket 多核共享）"]
    IMC["内存控制器（IMC）<br/>+ NUMA 路由"]
    subgraph NUMA0["NUMA Node 0"]
        DRAM0["本地 DRAM · ~100ns（本章主体）"]
    end
    subgraph NUMA1["NUMA Node 1"]
        DRAM1["远端 DRAM · ~150ns+（跨 socket）"]
    end

    REG0 --> L1a --> L2a --> L3
    REG1 --> L1b --> L2b --> L3
    L3 --> IMC
    IMC -->|"本地访问（同 node）"| DRAM0
    IMC -.->|"远端访问（跨 node，慢 1.5~2x）"| DRAM1

    style L1a fill:#c8e6c9
    style L2a fill:#dcedc8
    style L3 fill:#fff9c4
    style DRAM0 fill:#ffccbc
    style DRAM1 fill:#ffab91
```

*图 3-1：CPU 存储层级结构（本章聚焦"内存控制器 + DRAM"这一段）——越往下越共享，L3 之后才分本地/远端 DRAM*

由这张图可以得到本章的两条主线：**横向看**是 DRAM 自身的代际演进与带宽/延迟特征（§3.1–3.4），**纵向看**是"本地 vs 远端"的 NUMA 分化（§3.5–3.7）。

先看 DDR 代际。DDR 的名字里的数字是**传输率**（MT/s，早期俗称 MHz），每一代靠提高传输率与内部预取位宽把带宽推上去：

| 代际 | 典型传输率 | 单通道带宽 | 主要提升手段 | 典型空载延迟 |
|---|---|---|---|---|
| DDR3 | 1600 MT/s | 12.8 GB/s | 8n 预取 | ~70 ns |
| DDR4 | 3200 MT/s | 25.6 GB/s | 16n 预取、bank group | ~80 ns |
| DDR5 | 4800–5600 MT/s | 38.4–44.8 GB/s | 32n 预取、片上 ECC、双子通道 | ~85–100 ns |

*表 3-1：DDR 代际对比（带宽按 64-bit 通道折算；延迟为公开实测的典型量级，随平台与负载变化，需按具体机器复测）*

读这张表要抓的是一个**反差**：带宽一代翻一倍，延迟三代没怎么动，甚至因为容量与刷新开销上升而略涨。原因在 3.1 开头说过的那句"要先把一整行激活再取一列"——**这个物理过程的时间由硅工艺与电容特性决定，不随传输率改善**。这就是所谓"**延迟墙（latency wall）**"：DRAM 延迟几十年基本停在 60–100 ns。

由此推出本章最重要的设计推论：**内存性能优化的正确方向几乎永远是"提高并行度"或"提高局部性"，而不是"等延迟变快"**。第 06 章会把这句话写成 Roofline 模型。

### 3.2 通道与位宽：带宽怎么算、为什么插错插槽就减半

内存带宽不是"内存条上写的数字"，它由三个因子乘出来：

$$
\text{BW}_{\text{mem}} = R \times W_{\text{ch}} \times N_{\text{ch}}
$$

*式 3-1：内存带宽的分解（$R$ 为传输率，$W_{\text{ch}}$ 为每通道位宽折算的字节数，$N_{\text{ch}}$ 为通道数）*

以常见配置为例：DDR4-3200 的单通道位宽是 64 bit = 8 B，所以单通道带宽 = 3200 × 8 = **25.6 GB/s**；一台双通道台式机是 **51.2 GB/s**；一台 8 通道的服务器是 **204.8 GB/s**；换 DDR5-4800 的 12 通道平台则是 **460.8 GB/s**。

式 (3-1) 有三个运维含义，每一个都对应一类真实故障：

1. **少插一条内存条 → 带宽可能直接减半**：双通道平台只插一条，通道数从 2 变 1，带宽砍半，而容量只减半——很多"扩容后反而变慢"的工单就是这么来的；
2. **DIMM 插错槽位（没插到配对的通道）** → 同样只跑单通道，BIOS 里能看到"Channel Interleaving: Disabled"（需在对应环境用 `dmidecode` 核对，本机为 KVM 客户机、只报一块虚拟 DIMM，无通道信息）；
3. **通道是共享资源**：多核一起跑内存密集任务时，大家分的是同一份带宽，于是出现下面的现象。

### 3.3 实测内存带宽与延迟：为什么加线程只涨 1.3 倍

先看**带宽**。下面是 STREAM 风格的 triad（`z[i] = x[i] + s*y[i]`，每次迭代读 2 个数组写 1 个数组）在同一台机器上的实测，数组大小与线程数两组扫描：

```c
/* bandwidth.c —— 编译：gcc -O2 -pthread -o bandwidth bandwidth.c */
/* 用法：./bandwidth [元素个数] [线程数]，默认 33.5M 元素（128 MiB/数组）× 10 轮 */
static float *X, *Y, *Z;      /* 分配与初始化都在计时之外（否则会把 page fault 算进去）*/
for (long i = 0; i < N; i++) { X[i] = 1.0f; Y[i] = 2.0f; Z[i] = 0.0f; }
double t0 = now_ms();
/* 每个线程负责 [start, end) 一段，各自循环 reps 轮 */
for (long r = 0; r < REPS; r++)
    for (long i = start; i < end; i++)
        Z[i] = X[i] + 3.0f * Y[i];
double t1 = now_ms();
double bytes = 3.0 * N * sizeof(float) * REPS;     /* 读 X、读 Y、写 Z */
printf("threads=%ld bandwidth=%.2f GB/s\n", TCOUNT, bytes / (t1 - t0) / 1e6);
```

```bash
./bandwidth 33554432 1     # 128 MiB/数组（远超 32 MiB L3，落在 DRAM）
./bandwidth 33554432 2
./bandwidth 33554432 4
./bandwidth 33554432 8
./bandwidth 2097152  1     # 8 MiB/数组（三个数组合计 24 MiB，装得进 L3）
```

```text
N=33554432 (128 MiB/array) threads=1  bandwidth=16.83 GB/s
N=33554432 (128 MiB/array) threads=2  bandwidth=21.09 GB/s
N=33554432 (128 MiB/array) threads=4  bandwidth=22.58 GB/s
N=33554432 (128 MiB/array) threads=8  bandwidth=22.02 GB/s
N=2097152  (  8 MiB/array) threads=1  bandwidth=19.98 GB/s   ← 工作集装得进 L3
```

*实测环境：Ubuntu 20.04 / 8 vCPU AMD EPYC-Milan（KVM 客户机），分配与初始化在计时之外；测量时系统空闲（`load average ≈ 0.1`）*。[^2]

三个必须读出来的结论：

1. **线程数 1→8 只换来 1.3 倍带宽（16.83 → 22.02 GB/s），而不是 8 倍**。8 个线程各自都很快，但合起来的**总量**卡在 22 GB/s 附近——原因不是核不够，而是**带宽这道墙先到了**：所有核共享同一条内存通路。这就是"内存密集型程序加到 8 核只快 1 倍多"这类问题的物理根因；
2. **工作集从 128 MiB 缩到 8 MiB（装进 L3），单线程带宽只从 16.83 升到 19.98 GB/s（1.19 倍）**。这个提升比教科书上"L3 应该是 DRAM 的几倍"要小得多，原因是本机是虚拟化环境（地址翻译走嵌套页表、L3 由宿主共享），**这一项需在物理机上复验**；方向仍然是对的：**缓存的带宽也是带宽**，这就是上一章"分块（tiling）能提速"的思路；
3. **带宽可以靠并行度换，延迟不能**。下面这组指针追逐（同上章方法）说明延迟是"串行"的量：

```bash
./latency 16384        # 16 KiB  → L1
./latency 268435456    # 256 MiB → DRAM
```

```text
working_set=16 KiB   ns/access=1.28
working_set=256 MiB  ns/access=131.69
```

**延迟差 100 倍，且无法靠加线程改变**——因为指针追逐的每一步都依赖上一步。这就是"延迟与带宽是两个不同问题"的实证：带宽可以堆并行，延迟只能靠局部性（把数据搬到近处）或隐藏（让别的线程/别的 warps 顶上）。

> 💡 **一次真实事故（本教材的）**：上面这组带宽数字一开始不是这样的。第一次测量时，机器上还跑着 7 个 CPU 忙线程（上一章做"绑核 vs 不绑核"对照实验的残留负载没清干净），同一命令测出的是**单线程 9.07 GB/s、8 线程 20.17 GB/s**——看起来"加线程能翻倍"，而且会让"L3 vs DRAM"的对比虚高成 2 倍。清空负载后重测，才得到上面的 16.83 / 22.02 GB/s。**同一批数据里混进两种环境，结论就会自相矛盾**。这条教训在第 06 章会被写成基准纪律的第一条：**先记录环境，再记录数字**。

> 💡 **常见坑**：把"带宽数字"当成内存条规格去外推。本机是 KVM 客户机，宿主的内存通道、NUMA 拓扑、同宿主邻居都不可见，实测 22 GB/s 只是**这个虚拟机能拿到的**带宽，绝不能反推物理机的内存配置。做容量规划必须用目标硬件上的实测值，并注明取样环境。

### 3.4 TLB 与大页：为什么数据库和推理引擎都开 HugePages

地址翻译的链条是"虚拟地址 → 页表 → 物理地址"，而页表本身在内存里，**每访问一次数据都可能多访问几次内存**。TLB 就是用来缓存"最近用过的翻译结果"的，它容量很小（L1 dTLB 通常几十项，L2 TLB 一两千项），于是能覆盖的地址空间很有限：

$$
R_{\text{TLB}} = S_{\text{page}} \times N_{\text{TLB}}
$$

*式 3-2：TLB 覆盖范围（$R_{\text{TLB}}$ 为可覆盖的地址空间，$S_{\text{page}}$ 为页大小，$N_{\text{TLB}}$ 为 TLB 条目数）——页越大，同样条目数覆盖的地址空间越大*

算一下就明白大页的意义：4 KiB 页 × 1536 项 ≈ **6 MiB**——对今天动辄几十 GB 的工作集来说，TLB 几乎"必然会 miss"；换成 2 MiB 大页，同样条目数覆盖 **3 GiB**，miss 概率下降三个数量级。

大页在 Linux 上有两条路径[^4]，运维必须分清：

| 路径 | 机制 | 特点 | 适用 |
|---|---|---|---|
| **THP（透明大页）** | 内核自动把 2 MiB 大页拼出来，应用无感 | 三档开关 `always`/`madvise`/`never`；`khugepaged` 后台合并会带来**偶发延迟毛刺** | 通用服务；延迟敏感场景用 `madvise` 只对显式申请的区间生效 |
| **hugetlbfs（显式大页）** | 启动时预留固定数量的大页（可 1 GiB），应用 `mmap` 申请 | 预分配、不会被换出、TLB 覆盖最优；**但预留的内存别人用不了** | 数据库（Oracle/PostgreSQL）、DPDK、GPU pinned memory、大模型推理 |

本机实测的默认状态：

```text
$ cat /sys/kernel/mm/transparent_hugepage/enabled
always [madvise] never            # 当前生效的是 madvise
$ cat /sys/kernel/mm/transparent_hugepage/defrag
always defer defer+madvise [madvise] never
$ grep -i huge /proc/meminfo
AnonHugePages:         0 kB
HugePages_Total:       0
Hugepagesize:        2048 kB
HugePages_Total: 0        ← 没有预留任何显式大页
```

**怎么选**：默认留 `madvise` 是当前多数发行版与上游内核的平衡选择（`always` 对内存碎片与延迟毛刺不友好，`never` 则放弃了 THP 带来的 TLB 收益）。真正延迟敏感的服务（数据库、推理引擎）走**显式大页**：`vm.nr_hugepages` 预留 + 应用侧显式申请，代价是要提前规划内存，且部分应用要求"预留量必须够，否则启动失败"。

> 💡 **常见坑**：把 THP 从 `always` 改成 `never` 之后吞吐下降、又改回 `always` 之后出现偶发 P99 尖刺——这不是"这两个值都不好"，而是**它们买的东西不同**：`always` 用"后台合并（compaction）偶尔卡一下"换"平均 TLB 命中率高"。正确做法是**先量化**：用 `perf stat -e dTLB-load-misses` 看 TLB 是否真的是瓶颈（虚拟机上这类事件常不可用），有收益再上显式大页，而不是在全局开关之间反复横跳。

### 3.5 NUMA 为什么诞生

把时间轴拉出来，NUMA 的出现是必然的：

```
 ① 早期 / FSB 前端总线时代（UMA）
     ┌───────┐   ┌───────┐        所有 CPU 挂在同一条共享总线上，
     │ CPU0  │   │ CPU1  │        访问内存"等距"，但因为总线是共享介质，
     └───┬───┘   └───┬───┘        CPU 数量一多就抢带宽 → 扩展性差
         └───┬───────┘
        ┌────┴─────┐
        │  内存控制器 │ ← 在北桥里，所有 CPU 共用
        └──────────┘

 ② 内存控制器搬进 CPU + 点对点互联（NUMA）
     ┌──────────────┐   UPI / Infinity Fabric   ┌──────────────┐
     │ CPU0 + 内存控 │ ◀───────────────────────▶ │ CPU1 + 内存控 │
     │  DRAM(本地)  │    （跨节点互连，非共享总线）│  DRAM(本地)  │
     └──────────────┘                            └──────────────┘
        本地访问：快、带宽独占          远端访问：慢、还要占用互连带宽
```

*图 3-2：从 UMA 到 NUMA——内存控制器下沉到 CPU 换来扩展性，代价是"近端/远端"之分*

上图给的是"历史演进"，下面这张给的是"**双路服务器的静态物理结构**"（与第 02 章 图 2-3 同源）——把它和 图 3-2 对照看，历史与结构就闭环了：

```mermaid
flowchart LR
    subgraph SOCK0["Socket 0 = NUMA Node 0"]
        C0["CPU 0<br/>（含本地 L3）"]
        M0["内存控制器 0"]
        D0["DIMM 组 0"]
        C0 --- M0 --- D0
    end
    subgraph SOCK1["Socket 1 = NUMA Node 1"]
        C1["CPU 1<br/>（含本地 L3）"]
        M1["内存控制器 1"]
        D1["DIMM 组 1"]
        C1 --- M1 --- D1
    end
    C0 <-->|"UPI / Infinity Fabric<br/>（跨节点互连，慢 1.5~2x）"| C1

    style D0 fill:#c8e6c9
    style D1 fill:#ffccbc
```

*图 3-3：NUMA 物理结构——每个 socket 与其直连内存构成一个节点；CPU0 访问 D0 是本地（~100ns），访问 D1 要过 socket 间互连（~150ns+）*

**NUMA 买到的是扩展性**：每个 CPU 有自己的内存控制器，本地带宽独享，不再抢共享总线，所以核数可以一路堆上去。**付出的代价是"距离"**：访问别的节点内存要穿过互连（Intel 的 UPI、AMD 的 Infinity Fabric），延迟更高、且占用互连带宽（互连带宽是机内最稀缺的资源之一）。

距离在系统里被量化成一个矩阵（本机是单节点，所以只有本地一项）：

```text
$ numactl --hardware
available: 1 nodes (0)
node 0 cpus: 0 1 2 3 4 5 6 7
node 0 size: 12218 MB
node 0 free: 2636 MB
node distances:
node   0
  0:  10
```

**距离 10 = 本地，21 = 远端**是双路服务器上的典型值[^6]（数值本身是相对值，不是纳秒）。把"距离 21"翻译成性能：跨 NUMA 的内存访问延迟通常比本地高 **1.4–2 倍**，且因为占用互连，带宽往往只有本地的一半上下。这些数字**需在对应环境（双路物理机）验证**——本机单节点，无法量出。

> 💡 **常见坑**：NUMA 的坑几乎全部是"沉默的"。程序不会报错、CPU 利用率不异常、内存也够，只是慢。而且**弹性云上同一份代码可能时快时慢**——因为宿主机的 vCPU 与内存落在哪个 socket 由宿主决定，客户机看不见。所以"跨 NUMA 性能问题"在云上是**不可诊断**的，只能靠"选同一 NUMA 节点的实例规格"来规避（第 4 节给核对手法）。

### 3.6 NUMA 的运维抓手：numactl 与 numastat

NUMA 调优的动作很少，但要做得对：

**第一步：看清拓扑。**[^3] `numactl --hardware`（本机输出见 3.5）给出节点数、每个节点包含哪些 CPU、内存大小、距离矩阵。`lscpu` 的 `NUMA nodeN CPU(s)` 行给出同样的信息。

**第二步：选择策略。** Linux 的内存分配策略有四种（`numactl --show` 可看当前默认）：

| 策略 | 行为 | 什么时候用 |
|---|---|---|
| **default（local）** | 谁用到就分在谁本地 | 默认；单线程/单进程正确性最好 |
| **bind（membind）** | 只在指定节点分配，不够就失败 | 明确知道数据归属、要严格本地化（数据库、GPU 服务） |
| **preferred** | 优先指定节点，不够再退到别的节点 | 想要本地性但不想因内存不足失败 |
| **interleave** | 按页轮流分配到多个节点 | **内存带宽敏感型**负载：用并行换带宽（相当于把式 3-1 的通道数人为变多） |

**第三步：把 CPU 与内存绑在一起。** 这是最容易漏的一步——**只绑 CPU 不绑内存是半成品**[^7]：

```bash
numactl --cpunodebind=0 --membind=0 ./app     # CPU 与内存都锁在 node0（推荐写法）
numactl --physcpubind=0-7 --membind=0 ./app   # 精确到逻辑 CPU + 内存节点
numactl --interleave=all ./stream            # 带宽优先：内存跨节点轮流分配
numactl --show                               # 查看当前进程的策略与亲和
```

**第四步：用 numastat 验证，而不是靠猜。** `numastat` 的输出语义是运维必须记住的：

```text
$ cat /sys/devices/system/node/node0/numastat      # 本机实测（单节点）
numa_hit          54538661985
numa_miss                    0
numa_foreign                 0
interleave_hit           65005
local_node        54538661985
other_node                   0
numa_balancing_*  ← 无此行：本机 kernel.numa_balancing = 0（自动均衡关闭）
```

| 计数器 | 含义 | 怎么读 |
|---|---|---|
| `numa_hit` | 分配在"本进程允许的节点"上的次数 | 越大越好，是分母 |
| `numa_miss` | 本进程想分在自己的节点、结果被分到别处 | **>0 就要查**：节点内存不足或策略冲突 |
| `numa_foreign` | 本节点把内存分给了别的节点的进程 | 与 miss 成对出现 |
| `local_node` / `other_node` | 访问落在本地/远端的页数 | **`other_node` 占比高 = 跨 NUMA 访问多**，这是核心指标 |

本机因为只有一个节点，`numa_hit` 等于 `local_node`、`other_node` 为 0，属于"不可能出问题"的情形。在双路机器上，你要盯的是 **`other_node` 与 `numa_miss` 是否显著大于 0**。

**第五步：关注自动均衡（Auto NUMA Balancing）。** 内核可以按页扫描并迁移"放错位置"的内存页（`kernel.numa_balancing=1`）。它的好处是"零配置也能变好"，代价是**扫描与迁移会带来 CPU 开销和延迟毛刺**。本机 `numa_balancing=0`（关闭）；延迟敏感 + 已经手工绑定的服务通常选择关掉它。

> ⚠️ **需在对应环境验证**：本节 `numactl --hardware`、`numastat` 的输出为上文本机（单节点 KVM 客户机）实测，只能验证命令语法与读数方法。**跨 NUMA 的延迟/带宽惩罚、"绑核不绑内存"的实际危害、Auto NUMA 的毛刺，必须在双路（或多路）物理机上复测**，本机不具备条件。

### 3.7 ECC 与内存错误：怎么分级、怎么处理

内存会出错：宇宙射线、电压波动、颗粒老化都会让某个 bit 翻转。**ECC（Error Correcting Code）**用额外的校验位做两件事[^5]：

- **纠正单 bit 错误（SBE，Single-Bit Error，也叫 CE / Correctable Error）**：硬件自动修好，程序无感，但会**计数**；
- **检出（部分纠正）双 bit 错误（DBE，Double-Bit Error，也叫 UE / Uncorrectable Error）**：纠正不了，通常导致进程被杀死或系统崩溃。

运维的处理逻辑与 07 模块的 Xid 分级同构——**按动作分级，而不是按数字大小**：

| 级别 | 现象 | 动作 |
|---|---|---|
| 单 bit 偶发 | ECC CE 计数缓慢增长 | 记录、观察趋势；**不需要立刻换内存** |
| 单 bit 高频 | CE 计数快速增长，或出现行重映射（row remap） | 标记该 DIMM 为"待替换"，安排计划内维护 |
| 双 bit | UE/DBE，日志出现 `Machine Check`、进程异常退出、节点宕机 | **立即隔离节点**，换内存后再上线；不要带病跑业务 |

证据从哪里来（都需要 root/物理机）：

```bash
dmesg -T | grep -iE "edac|machine check|mce|corrected|uncorrected"   # 内核侧一手日志
journalctl -k | grep -iE "edac|mce"                                  # 持久化后的内核日志
cat /sys/devices/system/edac/mc/mc*/ce_count /sys/devices/system/edac/mc/mc*/ue_count   # EDAC 计数
# 需要工具时（本机未安装，需在对应环境验证）：
#   apt install edac-util rasdaemon     → edac-util -v / ras-mc-ctl --summary
#   mcelog（老平台）/ rasdaemon（新平台，配合 systemd）
```

> ⚠️ **需在对应环境验证**：本机 `/sys/devices/system/edac/mc/` 下没有内存控制器条目（KVM 客户机不透传 EDAC），`dmesg` 中也没有 MCE/EDAC 记录，因此**无法实测 ECC 计数与 MCE 日志**。上表与命令按内核 RAS 子系统（`Documentation/admin-guide/RAS/`）与 `edac-util`/`rasdaemon` 官方用法整理。另注意：`dmidecode -t memory` 在本机报告 `Error Correction Type: Multi-bit ECC`，但那是虚拟机呈现的虚拟 DIMM 信息，不能作为物理内存是否启用 ECC 的依据。

## 4. 实战命令 / 配置文件

> ⚠️ **环境说明**：本节命令在本教材实验环境（Ubuntu 20.04 / kernel 5.4.0-216，单 NUMA 节点 KVM 客户机）实测语法与输出；跨 NUMA、ECC、DIMM 通道相关项标注「需在对应环境验证」。

```bash
# ── 1. 看清内存拓扑（先看，再动手）──
numactl --hardware                 # 节点数/每节点 CPU/大小/距离矩阵（本机实测输出见 §3.5）
numactl --show                     # 当前进程的策略与亲和
lscpu | grep -i numa               # NUMA node(s) 与各节点 CPU 列表
ls /sys/devices/system/node/       # node0/、possible、online
cat /sys/devices/system/node/node0/distance          # 距离（本机：10）
cat /sys/devices/system/node/node0/cpulist           # 本节点 CPU（本机：0-7）
sudo dmidecode -t memory | grep -E "Locator|Size|Speed|Error Correction"  # 物理 DIMM/通道（物理机）

# ── 2. 绑定与策略（只绑 CPU 不绑内存 = 半成品）──
numactl --cpunodebind=0 --membind=0 ./app      # 推荐：CPU+内存同节点
numactl --physcpubind=0-7 --membind=0 ./app    # 精确到逻辑 CPU
numactl --interleave=all ./bandwidth 33554432 8  # 带宽优先：跨节点轮流分配
numactl --preferred=0 ./app                    # 优先 node0，不够时允许溢出
numactl --membind=0 -- ./app                   # 内存不足时直接失败（严格本地化）

# ── 3. 验证：不要靠感觉，看计数器 ──
numastat                                        # 全系统/NUMA 命中统计
cat /sys/devices/system/node/node*/numastat     # 逐节点原始计数（本机实测见 §3.6）
watch -n1 'grep -E "numa_(hit|miss|foreign)|local_node|other_node" /sys/devices/system/node/node0/numastat'
sysctl kernel.numa_balancing                    # 本机 = 0（关闭自动均衡）
# sudo sysctl -w kernel.numa_balancing=0        # 延迟敏感服务可考虑关闭（需评估）

# ── 4. 实测带宽与延迟（容量规划/瓶颈判定的输入）──
./bandwidth 33554432 1       # 单线程 DRAM 带宽（本机 16.83 GB/s）
./bandwidth 8388608 1        # 缩小工作集到落进 L3（本机 19.98 GB/s @8 MiB/数组）
./latency 16384              # L1 延迟（本机 1.28 ns）
./latency 268435456          # DRAM 延迟（本机 131.7 ns）
# 标准工具（本机未安装，需在对应环境验证，命令为官方用法）：
#   STREAM（最通用）:  https://www.cs.virginia.edu/stream/
#   mbw（轻量）:       https://github.com/raas/mbw
#   lmbench lat_mem_rd（延迟阶梯曲线）: http://lmbench.sourceforge.net/

# ── 5. 大页 ──
cat /sys/kernel/mm/transparent_hugepage/enabled    # 本机：always [madvise] never
cat /sys/kernel/mm/transparent_hugepage/defrag     # 本机：... [madvise] ...
grep -i huge /proc/meminfo                          # HugePages_Total / Hugepagesize
# 临时改（重启失效）：
#   echo madvise | sudo tee /sys/kernel/mm/transparent_hugepage/enabled
# 显式大页（持久化写 /etc/sysctl.d/99-hugepages.conf）：
#   vm.nr_hugepages = 16384        # 16384 × 2 MiB = 32 GiB 预留
#   vm.nr_overcommit_hugepages = 0 # 不超额
# 挂载 hugetlbfs 并给应用使用：
#   mount -t hugetlbfs none /dev/hugepages -o pagesize=2M

# ── 6. ECC / 内存错误取证（需物理机 + root）──
dmesg -T | grep -iE "edac|mce|machine check|corrected|uncorrected"
cat /sys/devices/system/edac/mc/mc*/ce_count /sys/devices/system/edac/mc/mc*/ue_count
# edac-util -v            # 汇总每个内存控制器的 CE/UE（需安装 edac-utils）
# ras-mc-ctl --summary    # rasdaemon 提供的汇总视图（推荐在新平台上使用）
```

**配置文件要点**：

```conf
# /etc/sysctl.d/99-memory.conf —— 大页与 NUMA 的持久化设置
vm.nr_hugepages = 16384          # 显式大页预留（按应用需求算，宁缺勿滥）
vm.nr_overcommit_hugepages = 0   # 不超额分配
vm.swappiness = 10               # 服务器少用 swap（01-linux基础 Ch1）
kernel.numa_balancing = 0        # 已经手工绑定的延迟敏感服务建议关闭
```

```ini
# systemd 服务级 NUMA/大页（比在 ExecStart 里拼 numactl 更易审计）
[Service]
NUMAPolicy=bind            # 与 NUMAMask 配套
NUMAMask=0
LimitMEMLOCK=infinity      # 大页与 RDMA/GPU pinned memory 常需要解除锁内存限制
```

**K8s 侧**：`topologyManagerPolicy: single-numa-node`（配合 kubelet 的 CPU Manager static 策略，见第 01 章）让 Pod 的 CPU 与设备（GPU/NIC）**落在同一个 NUMA 节点**[^8]——这是 AI 平台"避免跨 NUMA 通信"的官方做法。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 只绑了 CPU、性能没改善甚至更差 | 内存仍在别的节点，本地性被破坏 | `numactl --cpunodebind=N --membind=N`，两者一起绑 |
| 内存够用，但 `numa_miss` 持续增长 | 指定节点的内存不足（被别的进程占了） | `numastat` 逐节点看用量；改 `preferred` 或扩大节点内存 |
| `other_node` 占比很高 | 大量跨节点访问：进程漂移、内存先分配后绑定 | 先绑定再启动进程（不要在运行中才绑）；用 `membind` 固定 |
| 扩容内存后反而变慢 | 新 DIMM 插错槽位 → 通道数减少/降速 | `dmidecode -t memory` 核对每个通道的 DIMM 与 Configured Speed |
| 吞吐正常但 P99 偶发尖刺 | THP 后台合并（`khugepaged`）/ Auto NUMA 迁移 | 改 THP 为 `madvise`；延迟敏感服务关 `numa_balancing`；用显式大页 |
| 数据库/推理服务启动报"大页不足" | 显式大页是**硬预留**，不够就失败 | 提前按峰值需求 `vm.nr_hugepages`；启动前用 `/proc/meminfo` 核对 |
| 大页开了但没效果 | 工作集本身很小（TLB 本来就不缺），或应用没真正用大页 | 先量 TLB miss（`perf stat -e dTLB-load-misses`），有收益再上 |
| `dmesg` 出现 ECC UE / Machine Check | 双 bit 错误，内存或控制器故障 | 立即隔离节点、换内存；记录 DIMM 槽位便于 RMA |
| 加线程到内存密集任务上无提升 | 带宽已饱和（本机 1 线程 16.8 GB/s、8 线程仅 22.0 GB/s） | 提高局部性（分块）、减少数据搬运、或改用 `interleave` 摊带宽 |

**调优主线**：内存侧的调优优先级是 **① 把 CPU 与内存绑到同一节点（正确性）→ ② 提高局部性/分块（减少搬运）→ ③ 视 TLB 情况开大页 → ④ 带宽敏感型才考虑 interleave**。绝大多数"NUMA 性能问题"其实是第 ① 步没做——而它不属于调优，属于配置正确性。

## 6. 调试 / 排障流程

```
"内存相关：慢 / 抖动 / 疑似跨节点"
  │
  ├─1. 确认是不是内存问题（先用上一章的两把刀）
  │      perf stat：IPC 低 + cache-misses 高 → 继续；否则转 CPU/IO 方向
  │      带宽对比：实测带宽是否已接近本机上限？接近 → 带宽饱和（对策不同）
  │
  ├─2. 确认拓扑：几节点、哪些 CPU、数据在哪
  │      numactl --hardware / lscpu | grep -i numa
  │      numactl --show（进程策略）＋ Cpus_allowed_list（亲和）
  │
  ├─3. 看访问落点（NUMA 专项，最关键）
  │      numastat / /sys/devices/system/node/node*/numastat
  │        other_node 或 numa_miss 显著 > 0  → 存在跨节点访问，进入第 4 步
  │        两者都 ~0                          → 不是 NUMA 问题，回到第 1 步
  │
  ├─4. 定因：是"没绑"还是"绑不住"
  │      进程从没绑定         → 用 numactl/systemd NUMAPolicy/容器 cpuset 重新绑定启动
  │      绑了但内存不足       → numastat 看节点余量；改 preferred 或扩容
  │      设备与内存在不同节点 → GPU/NIC 归属核对：nvidia-smi topo -m（AI 场景）
  │
  ├─5. TLB/大页专项（延迟尖刺、大工作集）
  │      工作集 ≫ TLB 覆盖（式 3-2）→ 考虑 THP(madvise) 或显式大页
  │      P99 尖刺且与负载无关 → 查 khugepaged/compaction 与 numa_balancing
  │
  ├─6. 硬件健康专项（崩溃、随机进程被杀）
  │      dmesg -T | grep -iE "edac|mce|machine check"
  │      CE 快涨 → 计划维护；UE → 立即隔离 + 换件
  └─7. 验证：同一基准绑定前/后各跑一组，对比 ns/元素、带宽、P99（三个数都要）
```

## 7. 面试题型库

1. 「为什么内存带宽一代翻倍、延迟几乎不变？」→ 带宽靠提高传输率与预取位宽，是"并行的量"；延迟受 DRAM 行激活/读出与电容物理特性限制，是"串行的量"，撞在延迟墙上（DDR3 至今约 70–100 ns 量级）。
2. 「内存带宽怎么算？」→ 式 (3-1)：传输率 × 通道位宽 × 通道数。DDR4-3200 单通道 = 3200×8 = 25.6 GB/s；8 通道 = 204.8 GB/s。
3. 「为什么加了 8 个线程，内存密集程序只快 1.3 倍？」→ 带宽是共享资源，先饱和。本机实测单线程 16.83 GB/s、8 线程 22.02 GB/s。
4. 「NUMA 为什么诞生？」→ 内存控制器下沉到 CPU：本地带宽独享、扩展性变好；代价是出现"远端访问"（延迟 1.4–2 倍、占用互连带宽）。
5. 「只绑 CPU 不绑内存会怎样？」→ 半成品：CPU 在 node0、内存可能分在 node1，本地性被破坏，可能比不绑更差。正确写法 `numactl --cpunodebind=N --membind=N`。
6. 「`numastat` 里哪些数最该看？」→ `other_node` 占比与 `numa_miss` 是否为 0；前者说明跨节点访问多，后者说明策略冲突或节点内存不足。
7. 「大页解决什么问题？怎么选 THP 还是显式大页？」→ 解决 TLB 覆盖不足（式 3-2：4 KiB×1536 ≈ 6 MiB vs 2 MiB×1536 ≈ 3 GiB）。THP 免配置但有合并毛刺，适合通用服务用 `madvise`；显式大页硬预留、延迟最稳，适合数据库/DPDK/GPU pinned memory。
8. 「ECC 的 CE 和 UE 分别怎么处理？」→ CE（单 bit）记数、看趋势，不急着换；UE（双 bit）会杀进程/宕机，立即隔离节点换内存。证据在 dmesg 的 EDAC/MCE 与 `/sys/devices/system/edac/`。
9. 「为什么云上很难诊断跨 NUMA 性能问题？」→ 客户机看不到宿主拓扑，vCPU 与内存由宿主放置，同一规格不同实例的性能可能不同。规避办法是选"绑同一 NUMA 节点"的实例规格，而不是在客户机里调。
10. （思考题·AI 平台）「NCCL 集合通信为什么会受 NUMA 影响？」→ 通信要走共享内存/网卡 DMA，缓冲区落在远端节点时，延迟与带宽都劣化；`nvidia-smi topo -m` 中的 `SYS` 就是跨 NUMA/PCIe 的标记，正解是让 GPU、NIC、内存在同一 NUMA 节点（第 04 章与 07 模块展开）。

## 8. 进一步阅读

- Hennessy & Patterson《Computer Architecture: A Quantitative Approach》第 2 章（DRAM 组织与行缓冲）、第 5 章（多处理器与 NUMA）
- Ulrich Drepper《What Every Programmer Should Know About Memory》第 7 节（NUMA 与内存策略、带宽实测方法）：https://people.freebsd.org/~lstewart/articles/cpumemory.pdf
- Linux 内核 NUMA 内存策略文档（`numactl` 的四种策略与行为，权威口径）：https://docs.kernel.org/admin-guide/mm/numa_memory_policy.html
- Linux 透明大页（THP）文档（`always`/`madvise`/`never`、`khugepaged`、defrag 三档）：https://docs.kernel.org/admin-guide/mm/transhuge.html
- Linux hugetlbfs 显式大页文档：https://docs.kernel.org/admin-guide/mm/hugetlbpage.html
- Linux 内核 RAS 文档（EDAC、MCE 与错误分级）：https://docs.kernel.org/admin-guide/RAS/index.html 、 https://docs.kernel.org/driver-api/edac.html
- `man numactl`（`--membind` / `--interleave` / `--physcpubind` 语义）：https://man7.org/linux/man-pages/man8/numactl.8.html
- STREAM 基准（内存带宽的标准测法）：https://www.cs.virginia.edu/stream/ ；mbw（轻量替代）：https://github.com/raas/mbw ；numactl/numastat 源码仓库：https://github.com/numactl/numactl
- rasdaemon（新平台上的 RAS 事件采集，替代老旧的 mcelog）：https://github.com/mchehab/rasdaemon
- Kubernetes 拓扑管理（`single-numa-node` 策略）：https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/

---

## 来源

[^1]: Hennessy & Patterson, *Computer Architecture: A Quantitative Approach*（DRAM 组织结构、行缓冲与激活、多处理器内存层级与 NUMA 的动机）。
[^2]: 本机实测数据（Ubuntu 20.04 / kernel 5.4.0-216 / 8 vCPU AMD EPYC-Milan KVM 客户机，单 NUMA 节点）：`numactl --hardware`、`numactl --show`、`/sys/devices/system/node/node0/{distance,cpulist,numastat}`、`/proc/meminfo`（大页）、`/sys/kernel/mm/transparent_hugepage/{enabled,defrag}`、`kernel.numa_balancing`、`dmidecode -t memory`、带宽与延迟基准（`bandwidth` / `latency`）。所有跨 NUMA、ECC、DIMM 通道结论均已标注「需在对应环境验证」。
[^3]: Linux 内核 NUMA 内存策略（`default`/`bind`/`interleave`/`preferred` 四种策略、`numa_hit`/`numa_miss`/`numa_foreign`/`local_node`/`other_node` 计数器语义）：https://docs.kernel.org/admin-guide/mm/numa_memory_policy.html
[^4]: Linux 透明大页（THP 三档开关、`khugepaged` 合并与 defrag 策略、延迟毛刺的来源）：https://docs.kernel.org/admin-guide/mm/transhuge.html ；显式大页 hugetlbfs：https://docs.kernel.org/admin-guide/mm/hugetlbpage.html
[^5]: Linux 内核 RAS 子系统（EDAC 的 `ce_count`/`ue_count`、MCE 与 `Machine Check` 日志、错误分级思路）：https://docs.kernel.org/admin-guide/RAS/index.html 、 https://docs.kernel.org/driver-api/edac.html
[^6]: AMD EPYC 与 Intel Xeon 的 NUMA/内存通道拓扑与距离矩阵取值以厂商平台文档为准：https://www.amd.com/en/support/tech-docs 、 https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html
[^7]: `man numactl`（策略与绑定参数的权威语义）：https://man7.org/linux/man-pages/man8/numactl.8.html
[^8]: Kubernetes Topology Manager（`single-numa-node`：让 Pod 的 CPU 与设备落在同一 NUMA 节点）：https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/

> ⚠️ **需作者确认**：§3.1 表 3-1 的 DDR 延迟区间（DDR3 ~70 ns / DDR4 ~80 ns / DDR5 85–100 ns）为公开实测的典型量级，不同平台、频率、是否启用片上 ECC 差异较大，正文已提示"按具体机器复测"；§3.5 "跨 NUMA 延迟高 1.4–2 倍、带宽约半"为双路平台的常见观测区间，需在目标硬件上复验；§3.4 的 TLB 条目数（L1 dTLB 数十项、L2 TLB 一两千项）随微架构变化，正文按数量级表述；§3.3 的"L3 相对 DRAM 仅 1.19 倍"为虚拟化环境下的偏小观测，物理机上通常显著更高，**该结论需在物理机复验后再定稿**。

## 本章小结

**核心结论**（供后续章节引用）：
1. **内存的两条曲线完全不同**：带宽随代际翻倍（靠并行），延迟几十年停在 60–100 ns（受 DRAM 物理过程限制）。所以内存优化的方向是**提高并行度或局部性**，而不是等延迟变快。
2. **带宽 = 传输率 × 通道位宽 × 通道数**（式 3-1）。本机实测单线程 16.83 GB/s、8 线程 22.02 GB/s——**加线程只换到 1.3 倍**，因为带宽是共享资源会先饱和；工作集缩到 L3 后单线程升到 19.98 GB/s（本机仅 1.19 倍，虚拟化环境下偏小，需物理机复验），方向仍证明"缓存也是带宽"。
3. **NUMA 是扩展性的代价**：内存控制器下沉到 CPU，本地快、远端慢（延迟 1.4–2 倍）。运维抓手是"**CPU 与内存一起绑**"（`--cpunodebind` + `--membind`），验证靠 `other_node` / `numa_miss` 两个计数器，而不是靠感觉。
4. **大页是为 TLB 覆盖量身定做的**（式 3-2：4 KiB 页只能覆盖约 6 MiB）：THP 免配置但有合并毛刺，显式大页稳定但要硬预留。**先量 TLB miss，再决定开不开**。
5. **ECC 按动作分级**：CE 记数看趋势、UE 立即隔离换件。证据在 `dmesg` 的 EDAC/MCE 与 `/sys/devices/system/edac/`。这一分级逻辑与 07 模块的 Xid 三级处理同构——**硬件的错误码永远按"该做什么"来分类**。

**与持久理解的呼应**：本章把「B4 物理即现实」推到了最硬的一层——DRAM 的物理特性（电容、行激活）直接决定了"延迟墙"这个不可协商的边界；同时落实「U7：用系统设计的假设反推偏差」——内存两侧的设计假设分别是"数据都在同一颗 CPU 后面"（NUMA 打破了它）与"地址翻译成本可忽略"（TLB 覆盖不足时打破了它），偏差就表现为 `other_node` 高与 TLB miss 多。也落实「U8：每个性能数字背后都有一个设计模型」：`numastat` 的 `other_node` 之所以是核心指标，是因为它对应"跨节点访问"这个设计事实，而不是一个孤立的百分比。本章也直接支撑 O16（解释 NUMA/大页机制并说明运维含义）与 O13（从拓扑读出瓶颈），并为 07 模块的 NCCL/GPU 亲和埋下"内存挂在谁后面"这条主线。

**自检清单**：
- [ ] 能用式 (3-1) 手算 DDR4-3200 单通道与 8 通道带宽 → 重读 3.2，自测：面试题 2
- [ ] 能解释"为什么加 8 线程只快 1.3 倍"，并说明缓存与带宽的关系 → 重读 3.3，自测：面试题 3
- [ ] 能写出 CPU+内存一起绑定的命令，并解释为什么只绑 CPU 是半成品 → 重读 3.6/4，自测：面试题 5、6
- [ ] 能算出 4 KiB 与 2 MiB 页各自的 TLB 覆盖范围，并说明 THP 与显式大页的取舍 → 重读 3.4，自测：面试题 7
- [ ] 能说出 ECC 的 CE/UE 分级动作与取证命令 → 重读 3.7，自测：面试题 8

**下一章预告**：到这里，"CPU—缓存—内存"这一条本地主线讲完了。但服务器上最贵的那些部件——**GPU、网卡、NVMe 盘——并不挂在内存总线上，而是挂在 PCIe 上**。下一章进入 PCIe 与总线：代际与每 lane 带宽怎么算、`lspci` 怎么读出"协商到的速率与宽度"、为什么 GPU 与网卡必须落在同一个 PCIe 域（GPUDirect 的前提），以及"为什么 NVIDIA 干脆另造了一条总线 NVLink"。本章的"跨 NUMA 慢一倍"，下一章会变成"跨 PCIe switch 慢更多"。
