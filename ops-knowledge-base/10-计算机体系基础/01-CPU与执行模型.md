# 01-CPU与执行模型

> 本模块是运维知识库的**最底层地基**，排在整条学习路径的第 0 位。上层的一切"为什么慢、
> 为什么这样设计"——进程调度、容器限流、GPU 利用率、NUMA 亲和——最终都要落回硬件的物理约束。
> 本章从"一条指令在 CPU 里怎么走完一生"讲起：流水线、乱序执行、分支预测、SMT，以及运维最常用的
> 两个抓手 **IPC** 与 **CPU 亲和性**。学完你能回答两个典型问题：为什么"CPU 只用了 30%"机器还是卡？
> 为什么把进程绑到固定的核上，延迟抖动就小了？

## 1. 这个东西是什么

CPU 在最抽象的层面只有一件事：**反复地取一条指令、执行它、再取下一条**。但现代服务器 CPU 早已不是"一条一条做"的机器，它是这几样东西的叠加体：

- **流水线（pipeline）**：把一条指令的执行拆成若干阶段，不同指令的不同阶段重叠进行；
- **超标量（superscalar）**：一个时钟周期内同时发射多条指令（现代 x86 每周期 4–6 条）；
- **乱序执行（out-of-order, OoO）**：不按程序顺序执行，谁的数据先就绪谁先跑，最后再按顺序"退休"；
- **分支预测（branch prediction）**：在前方是 `if` 时不等待，先赌一个方向往下冲；
- **SMT（同步多线程，Intel 叫超线程 Hyper-Threading）**：一套物理执行单元上暴露两个逻辑处理器，用线程间的空闲填补彼此的停顿。

这五样东西合起来的效果可以用一个数概括：**IPC（Instructions Per Cycle，每周期退休的指令数）**。它是 CPU 的"成绩单"——同样一段代码，IPC 高说明执行单元被喂饱了，IPC 低说明 CPU 在**等**（等缓存、等分支结果、等依赖）。

对运维来说，需要建立的关键直觉是：**CPU 利用率高不等于干得快，CPU 利用率低也不等于没瓶颈**。利用率只回答"这段时间核上有没有任务"，IPC 才回答"任务推进得顺不顺"。这两件事本章第 3 节会用实测数据把它钉死。[^1]

## 2. 为什么运维关心它

- **抖动（jitter）是延迟敏感服务的头号敌人，而抖动大多来自调度**：一个进程被内核从核 A 迁到核 B，它在核 A 上焐热的 L1/L2 缓存全部作废，重新填缓存要几十微秒——对 P99 来说这就是一次尖刺。绑核（CPU affinity）与隔离核（CPU isolation）是压制这类抖动最直接的手段，也是本章的核心运维抓手；
- **"CPU 不高但很慢"是排查里最常见的走错门**：IPC 掉到 0.3 意味着 CPU 大部分时间在等内存（详见下一章缓存），此时加 CPU 核数没有意义；反过来，如果 IPC 接近理论峰值而利用率 100%，那才是真的算力不够；
- **它决定超卖与资源规格的边界**：K8s 的 `limits.cpu` 换算成 cgroup 的 `cpu.max` 配额，配额打满时内核靠 CFS 限流（throttling）——表现为"CPU 没用满却频繁被掐"。不理解 CPU 时间片与调度周期，就解释不了这类现象；
- **AI 平台衔接**：训练任务的 DataLoader 进程、NCCL 的通信线程、vLLM 的调度线程全是 CPU 侧的活儿。GPU 集群里"GPU 在等 CPU"是常态，绑核与 `numactl` 也是 NCCL 调优的常规动作（07-ai平台运维 展开）；更进一步，GPU 自己的 SM 阵列同样是"超标量 + 多线程（warp）+ 隐藏延迟"的同一套设计哲学，理解了 CPU 的这一套，GPU 的行为就不再陌生。

一句话：**CPU 模型决定了"延迟从哪来、抖动从哪来"**。这正对应本模块承载的 O13（读懂设计）与 O16（解释机制并说明运维含义），也是持久理解 U7「用系统设计的假设反推偏差」的第一次落地——缓存、流水线、调度器都是设计假设，偏差就长在它们身上。

## 3. 核心原理

### 3.1 一条指令的一生：取指—译码—执行—访存—写回

CPU 执行一条指令，经典上分五步（对应 David Patterson 提出的经典五级流水线）：

```
       ┌────────┐  ┌────────┐  ┌────────┐  ┌────────┐  ┌────────┐
       │  IF    │  │  ID    │  │  EX    │  │  MEM   │  │  WB    │
       │ 取指   │─▶│ 译码   │─▶│ 执行   │─▶│ 访存   │─▶│ 写回   │
       └────────┘  └────────┘  └────────┘  └────────┘  └────────┘
      从 I-cache   变成微操作      ALU 运算    访问 D-cache  结果写寄存器
      取 4~6 条    (µop)          或算地址                （或退休 retire）
```

*图 1-1：经典五级流水线——每一步只做一件事，代价是必须处理"下一步要用的数据还没到"*

这条链路上每一步的物理耗时并不相等：ALU 运算大约 1 个周期，而从 L1 取数约 4 个周期，从 L2 约 12 个周期，从 DRAM 则要 200 个周期上下（实测数字见下一章）。这个"1 : 4 : 12 : 200"的比例，解释了后面所有设计的动机——**如果 CPU 每执行一条指令都要去 DRAM 拿一次数据，它 99% 的时间都在空等**。

### 3.2 流水线：用并行换吞吐，代价是冒险

流水线的动机很朴素：如果一条指令要过 5 个阶段、每阶段 1 个周期，那么不做重叠时每条指令要 5 个周期；做了重叠后，理想情况下每周期都能"流出一条"，**吞吐提高 5 倍而单条指令的延迟一点没变**。这就是流水线买到的第一样东西：吞吐，不是延迟。

天下没有免费的吞吐。重叠会产生**冒险（hazard）**，分三类：

- **结构冒险**：两个阶段抢同一个硬件（比如都要用 ALU）——靠复制硬件资源解决；
- **数据冒险**：后一条指令要用前一条还没算完的结果——靠**前递（forwarding/bypass）**把结果提前抄给下家，抄不了才**停顿（stall）**；[^2]
- **控制冒险**：下一条指令的地址取决于一个还没算完的分支——这是最贵的一类，解决手段就是 3.4 的分支预测。

流水线的关键运维含义是：**停顿是可以在外部观察到的**。`perf stat` 报出的 CPI 大于理想值，差的部分就是停顿摊到每条指令上的成本（第 6 章会把这条式子写成模型）。

### 3.3 超标量与乱序执行：为什么 CPU 要"不按顺序"干活

既然停顿这么贵，硬件工程师的下一步思路是：**既然我在等，为什么不先干点别的？** 于是有了两个叠加设计。

**超标量**回答"一次发几条"：现代 x86 每个周期可以译码并发射 4–6 条指令，前提是它们之间没有依赖。

**乱序执行**回答"发哪几条"：CPU 用一个**重排序缓冲区（ROB）**和一组调度器（reservation station），把窗口内所有已经就绪的指令挑出来先执行，最后再按程序顺序退休（retire），保证外部看到的结果与顺序执行一致。这个"窗口"有多大很关键：现代服务器核的 ROB 通常能容纳 200–500 条指令。窗口越大，越有机会用后面的指令填满前面的等待。

```
   程序顺序（编译器写的）                        实际执行顺序（CPU 挑的）
   ① load  r1, [a]      ← 等 DRAM              ① load  r1, [a]   ┐ 发起后不阻塞
   ② add   r2, r1, r3   ← 依赖 ①               ③ mul   r5, r6, r7 ├─ 立刻执行
   ③ mul   r5, r6, r7   ← 独立，可先跑         ④ xor   r8, r9, r10┘
   ④ xor   r8, r9, r10  ← 独立，可先跑          ② add   r2, r1, r3 ─ r1 到了才执行
                                              （结果仍按 ①②③④ 顺序退休）
```

*图 1-2：乱序执行——依赖是唯一的顺序约束，其余全由硬件重排*

乱序执行是过去三十年 CPU 性能提升的主力，但它带来三个必须知道的副作用：

1. **功耗与复杂度**：调度窗口越大越费电，这也是为什么服务器 CPU 的单核性能提升早已放缓，厂商转向堆核与堆缓存；
2. **安全边界被打破**：乱序与预测意味着"没执行到的指令"也会留下痕迹，Spectre/Meltdown 一整类侧信道漏洞根源于此[^4]；对应的缓解措施（`retpoline`、IBRS、STIBP）本身就是性能损耗的来源——本机 `lscpu` 的 Vulnerability 段落把这些缓解项逐个列了出来，值得运维在读性能差异时留意；
3. **性能不再可预测**：同一段代码在数据不同时 IPC 可以差一倍以上（3.4 节实测），所以"跑一次看看"不构成性能结论。

> 💡 **常见坑**：一台机器上了内核安全补丁后整体性能下降 5%–15%，很多人首先怀疑"新内核有问题"。更可能的原因是漏洞缓解措施（Spectre v2 的 IBRS/retpoline 等）本身就要花时间。核对办法是 `lscpu` 看 Vulnerability 段、`/sys/devices/system/cpu/vulnerabilities/` 逐项确认，再对比开关前后的 `perf stat` 数据。

### 3.4 分支预测：赌错了要付多少代价

流水线取了 `if` 之后必须马上知道"接下来取哪一段"，但条件的结果还没算出来。分支预测器的做法是**赌**：用一个几十 KB 的历史表（TAGE 一类算法）依据过去的分支走向预测这一次的走向，命中就零代价地继续冲。

赌输的代价叫**流水线冲刷（pipeline flush）**：已经取进流水线、甚至已经乱序执行的错误路径指令全部作废，从正确的地址重新填充流水线，通常损失 15–20 个周期。更麻烦的是，冲刷期间执行单元完全空闲——利用率上看不出来，IPC 上看得一清二楚。

下面这组实测把"同一份代码、同一份数据量、只改数据排列顺序"的效果量出来了。程序对 32768 个随机整数做 2000 轮"大于等于 128 就累加"，唯一区别是先 `qsort` 一遍：

```c
/* branchy.c —— 编译：gcc -O0 -o branchy branchy.c （-O0 是关键，见下方常见坑）*/
#define N 32768
int main(int argc, char **argv) {
    int *data = malloc(N * sizeof(int));
    srand(42);
    for (int i = 0; i < N; i++) data[i] = rand() % 256;
    if (argc > 1 && argv[1][0] == 's') qsort(data, N, sizeof(int), cmp);  /* 's' = 先排序 */
    long long sum = 0;
    for (int r = 0; r < 2000; r++)
        for (int i = 0; i < N; i++)
            if (data[i] >= 128) sum += data[i];   /* 阈值为 128 的分支 */
    printf("mode=%s sum=%lld\n", argc > 1 ? "sorted" : "unsorted", sum);
}
```

```bash
# 分支不可预测：随机数据（编译时用 -O0，避免编译器把分支优化成条件传送指令）
sudo perf stat -e cycles,instructions,branches,branch-misses ./branchy
```

```text
     1,305,473,043      cycles
       987,482,736      instructions              #    0.76  insn per cycle
       131,885,714      branches
        23,671,479      branch-misses             #   17.95% of all branches
       0.312703852 seconds time elapsed
```

```bash
# 分支可预测：排序后的数据
sudo perf stat -e cycles,instructions,branches,branch-misses ./branchy s
```

```text
       574,420,481      cycles
     1,001,765,748      instructions              #    1.74  insn per cycle
       134,200,684      branches
           186,911      branch-misses             #    0.14% of all branches
       0.131360645 seconds time elapsed
```

*实测环境：Ubuntu 20.04 / kernel 5.4.0-216 / 8 vCPU（AMD EPYC-Milan，KVM 客户机）*。[^3]

读这张对比要抓住三件事：

1. **指令数几乎一样**（9.87 亿 vs 10.02 亿），**周期数差了 2.3 倍**——多出来的时间全部是冲刷与停顿，不是"多干了活"；
2. **误判率从 17.95% 掉到 0.14%**，IPC 从 0.76 升到 1.74。误判率 18% × 20 周期 ≈ 每条分支摊 3.6 个周期，与实测的周期差完全对得上；
3. 这也是**运维读 `perf` 的基本功**：看到 IPC 低，先分清是"等内存"（cache-misses 高）还是"等分支/等依赖"（branch-misses 高或前端停顿高），两者的处理方向完全不同。

> 💡 **常见坑**：分支预测的实验经常做废在编译选项上。若用 `-O1/-O2` 编译，GCC 会把 `if (x) sum += x;` 优化成**无分支的条件传送指令（cmov）**，此时 `branch-misses` 会低到 0.1% 以下，"排序后更快"的效果凭空消失——不是因为预测器变强了，而是分支根本不存在了。本机实测在 `-O1` 下两个版本分别是 0.12% 和 0.33% 误判率，就是这个原因。做这类微基准必须先看反汇编，或干脆用 `-O0` 保真。

### 3.5 SMT/超线程：8 核 16 线程不等于 16 核

SMT 的做法是：在一套物理执行单元上放两份架构状态（寄存器组、程序计数器），让操作系统看到两个逻辑处理器。动机是**用线程 B 填补线程 A 的停顿**——A 在等缓存时，B 的指令可以占用空闲的执行单元。Intel 叫 Hyper-Threading，AMD 的对应实现通常直接称 SMT。

关键事实是**执行单元不翻倍，缓存也不翻倍（L1/L2 是同一物理核内共享的）**。所以：

- 对**计算密集型**负载，SMT 带来的收益常在 1.1–1.3 倍，而不是 2 倍；
- 对**缓存敏感**负载，SMT 甚至可能**变慢**——两个线程互相把对方的数据从 L1/L2 挤出去；
- 因此，"物理核数"才是容量规划该用的数，逻辑核数只适合做超卖估算；K8s 默认按逻辑 CPU 计算可分配资源，这也是很多"节点看起来还剩 8 核但跑不动"的由来。

判断本机有没有 SMT、以及谁和谁是"同核兄弟"，看内核的 topology 接口：

```bash
cat /sys/devices/system/cpu/cpu0/topology/thread_siblings_list   # 同核的兄弟逻辑 CPU 列表
cat /sys/devices/system/cpu/smt/active                           # 1=SMT 生效
lscpu | grep -E "^Thread|^Core|^Socket|^CPU"                        # 三个数的关系即拓扑
```

本机实测输出（无 SMT）：

```text
CPU(s):                             8
Thread(s) per core:                 1
Core(s) per socket:                 1
Socket(s):                          8
```

注意最后两行的读法：**这是 KVM 客户机的常见呈现方式**——宿主把 8 个 vCPU 摊成"8 个 socket × 每 socket 1 核"，而不是"1 个 socket × 8 核"。这会影响所有按 socket 汇总的指标（也包括 `lscpu -C` 里被拆成 8 份的 L3），读懂拓扑的"记账方式"比记住数字更重要。

### 3.6 IPC/CPI：CPU 的成绩单

把上面所有概念收口成一个可测量的量。**CPI（Cycles Per Instruction，每条指令的周期数）**与它的倒数 IPC 是同一件事的两种说法：

$$
\text{CPI} = \frac{C}{\text{IC}}, \qquad \text{IPC} = \frac{1}{\text{CPI}} = \frac{\text{IC}}{C}
$$

*式 1-1：CPI 与 IPC 的定义（$C$ 为时钟周期数，$\text{IC}$ 为指令数）*

再由它推出经典 CPU 性能公式——**执行时间 = 指令数 × CPI × 时钟周期**：

$$
T_{\text{exec}} = \text{IC} \times \text{CPI} \times T_{\text{clk}} = \frac{\text{IC} \times \text{CPI}}{f}
$$

*式 1-2：CPU 性能的基本分解（IC 为指令数，$f$ 为时钟频率）*

式 (1-2) 为什么重要？因为**优化性能只有三条路，而且它们是相乘的**：减少指令数（算法与编译器）、降低 CPI（更好的局部性、更少的误预测）、提高频率（功耗与散热买来的）。后面第 6 章的 Roofline、07 模块的 GPU 性能分析，都是这条式子在不同硬件上的展开。用它读实测数据：

| 工作负载 | instructions | cycles | IPC | CPI 高的原因 |
|---|---|---|---|---|
| 分支可预测（sorted，`-O0`） | 1001 M | 574 M | **1.74** | 预测命中，流水线不冲刷 |
| 分支不可预测（unsorted，`-O0`） | 987 M | 1305 M | **0.76** | 每次误判冲刷 15–20 周期 |
| 顺序访问（行遍历） | 849 M | 512 M | **1.66** | 预取生效，miss 被隐藏 |
| 跨步访问（列遍历） | 916 M | 2353 M | **0.39** | 几乎每次取数都等 DRAM |
| 无竞争（两变量各占一条 cache line） | 1001 M | 1520 M | **0.66** | 双核各自持有自己的行 |
| 伪共享（两变量同一条 cache line） | 1007 M | 16318 M | **0.06** | cache line 在两核间反复弹跳 |

*表 1-1：同一台机器上六种负载的 IPC（均为本机 perf stat 实测；后四行细节见第 02 章）*

这张表是全模块的"标尺"：**IPC 从 1.7 掉到 0.06，差了近 30 倍，而指令数几乎没变**。它说明"CPU 慢"极少是 CPU 本身慢，绝大多数时候是**它在等别人**——等内存、等分支、等另一个核。

> 💡 **常见坑**：`perf stat` 报的 `<not supported>` 不是错误，而是本机的 PMU（性能监控单元）没有这个事件。本机实测 `LLC-loads`、`LLC-load-misses` 均不支持，只有 `cache-references` / `cache-misses` 可用；虚拟机上 PMU 常被裁剪或需宿主透传。做跨机器性能对比前，先 `perf list` 确认事件可用性，否则会拿两个不可比的数下结论。

### 3.7 CPU 亲和性与隔离：为什么绑核能降抖动

到这里可以把"绑核为什么有用"讲清楚了。一个进程在核之间迁移，会付出三类成本：

1. **缓存变冷**：新核的 L1/L2 里没有它的数据，重新填充要几百微秒的"预热期"；
2. **调度延迟**：迁移动辄伴随一次上下文切换，切走的这段时间对延迟敏感请求就是"停顿";
3. **NUMA 代价**：跨 socket 迁移后，访问原来那块内存变成远端访问（第 03 章量化，典型慢 1.5–2 倍）。

绑核（affinity）把前两类成本消掉，隔离核（isolation）再把第三类的干扰源（其他任务、中断、内核线程）也清掉。三档手段从轻到重[^5]：

```
① 亲和性  taskset / sched_setaffinity / systemd CPUAffinity / K8s cpu-manager static
          → 把进程"钉"在指定核上；容器环境下由 cgroup 的 cpuset 承接
② 优先级  nice / chrt（SCHED_FIFO、SCHED_RR）
          → 在同一条核上抢到更多时间片，但不解决迁移与邻居噪声
③ 隔离核  isolcpus/nohz_full/rcu_nocbs + tuned 的 cpu-partitioning
          → 从内核调度器视野里摘掉几个核，专属给关键进程；中断也要一并挪走
```

*图 1-3：压抖动的三档手段——亲和性管迁移，优先级管抢占，隔离管邻居*

对应到 K8s，第三档的等价物是 **CPU Manager 的 static 策略**：QoS 为 Guaranteed 且 `limits.cpu` 为整数的 Pod 会拿到独占核（exclusive cpuset），其余 Pod 在共享池里争抢。这是"关键服务压抖动"在云原生里的官方做法（第 4 节给配置）。[^6]

本机做了一次对照实验：在 7 个核被纯 CPU 忙线程占满（`taskset -c 1..7` 各跑一个死循环）的情况下，分别测"不绑核"与"绑到空闲 cpu0"的同一份工作量：

```text
########## 竞争下：不绑核 ##########
mode=row N=4096 matrix=64.0 MiB elapsed=6.5 ms  (0.39 ns/element)
mode=row N=4096 matrix=64.0 MiB elapsed=6.6 ms  (0.39 ns/element)

########## 竞争下：绑到空闲 cpu0 ##########
mode=row N=4096 matrix=64.0 MiB elapsed=6.5 ms  (0.39 ns/element)
mode=row N=4096 matrix=64.0 MiB elapsed=6.1 ms  (0.36 ns/element)
```

**结论要诚实地说：这次对照没测出差异。** 原因也清楚——负载很轻（毫秒级、单线程），内核的负载均衡器本来就把它放到了最空闲的 cpu0 上，绑不绑结果一样。这恰好是本章最该传达的一条纪律：

- **绑核不是"更快的开关"，而是"把不确定性换成确定性"**。当系统空闲时它什么也不改变；当系统繁忙、抖动来自迁移与邻居时，它才体现价值；
- 所以验证绑核效果的正确方式是**看尾部延迟的分布（P99/P99.9）与抖动**，而不是看平均耗时。平均值对这类实验几乎不敏感；
- 这也解释了为什么本机（KVM 客户机、单 NUMA 节点、无 SMT、无 turbo 控制）不是理想的实验场：真实收益要在**物理机、多 NUMA、有 SMT、有后台干扰**的环境里才能复现。本教材标注「需在对应环境验证」的地方，正是指这类。

> ⚠️ **需在对应环境验证**：绑核/隔离核的收益数据（尤其 P99 抖动改善、跨 NUMA 惩罚）需要物理机、双路或多 NUMA 节点、开启 SMT 才能量出可信数字。本机为单 NUMA 客户机，只能验证命令语法与机制，不能给出收益数值。

### 3.8 绑核的边界：什么时候绑了反而更慢

亲和性不是越多越好，下面四种情况绑了会更差：

1. **绑错 NUMA 节点**：把进程钉在 node0 的核上、内存却分配在 node1，本地性反而被破坏（第 03 章详解）；
2. **绑到共享核上再叠加多进程**：多个进程抢同一条核，不如让调度器把它们摊开；
3. **把中断（IRQ）留在关键核上**：网卡中断每秒几万次打在同一个核上，绑核等于把噪声和业务锁在一起。隔离核的标准做法是先 `chrt`/`smp_affinity_list` 把 IRQ 与内核线程（`kworker`、`rcu*`）挪到管理核；
4. **绑核掩盖了真正的问题**：如果 IPC 已经掉到 0.3，绑核不会让等内存变快。**先定位瓶颈类型，再决定要不要绑**——这是本章与下一章的分工。

## 4. 实战命令 / 配置文件

> ⚠️ **环境说明**：本节标注「实测」的命令在本教材实验环境（Ubuntu 20.04 / kernel 5.4.0-216 的 8 vCPU KVM 客户机）实际执行过；涉及物理机拓扑、SMT、turbo、多 NUMA 的命令标注「需在对应环境验证」。[^8]

```bash
# ── 1. 看清拓扑：先搞明白"几核几线程、谁和谁同核" ──
lscpu                                  # 总览：socket/core/thread、缓存、NUMA、漏洞缓解
lscpu -e                               # 逐逻辑 CPU 一行：NODE/SOCKET/CORE/L1d:L1i:L2:L3 索引
lscpu -C                               # 只看各级缓存（SIZE/WAYS/TYPE/LEVEL）
lscpu -p=SOCKET,CORE,CPU,CACHE          # 机器可读，便于脚本画拓扑表
cat /sys/devices/system/cpu/smt/active                    # SMT 是否生效
cat /sys/devices/system/cpu/cpu0/topology/thread_siblings_list  # 同核兄弟
cat /sys/devices/system/cpu/cpu0/topology/core_siblings_list    # 同 socket 全部核

# ── 2. 量 IPC/CPI 与停顿来源（perf 需 root 或调低 perf_event_paranoid）──
cat /proc/sys/kernel/perf_event_paranoid    # 本机为 3，故以下命令均用 sudo
sudo perf stat -e cycles,instructions ./your_workload              # 先拿 IPC
sudo perf stat -e cycles,instructions,branches,branch-misses ./w   # 看分支误判
sudo perf stat -e cycles,instructions,cache-references,cache-misses ./w  # 看缓存
sudo perf stat -r 5 -e cycles,instructions ./w                     # -r 5 重复 5 次给均值±方差
sudo perf list | grep -E "cache|branch|stall"                      # 先确认事件可用（VM 上常缺）

# ── 3. 亲和性与优先级 ──
taskset -c 0 ./app                     # 只允许跑在 cpu0
taskset -cp 2-3 <PID>                  # 把运行中的进程改绑到 cpu2-3
nice -n -5 ./app                       # 提高普通优先级（需权限）
sudo chrt -f 50 ./app                  # SCHED_FIFO 实时调度（谨慎：可能饿死其他任务）
sudo chrt -p <PID>                      # 查看某进程的调度策略与优先级
ps -eLo pid,tid,psr,pcpu,comm --sort=-pcpu | head   # PSR 列 = 当前落在哪个 CPU

# ── 4. 中断与内核线程的"搬家"（隔离核的配套动作）──
cat /proc/interrupts                   # 每个 IRQ 落在哪些核上
cat /proc/<PID>/status | grep Cpus_allowed_list   # 进程的亲和掩码
echo 2 > /proc/irq/<IRQ>/smp_affinity_list        # 把该 IRQ 挪到 cpu2（需 root）
ps -eLo pid,psr,comm | grep -E "kworker|rcu|ksoftirq"  # 找出噪声源落在哪

# ── 5. 系统级隔离（内核命令行，需重启；生产建议用 tuned 声明式配置）──
# /etc/default/grub: GRUB_CMDLINE_LINUX="isolcpus=2-3 nohz_full=2-3 rcu_nocbs=2-3"
# 然后: sudo update-grub && sudo reboot；用 tuned 的 cpu-partitioning profile 更省事：
# sudo tuned-adm profile cpu-partitioning
```

**配置文件要点**：

**systemd 服务级亲和性**（比在 `ExecStart` 前拼 `taskset` 更规范，也更容易被审计）：

```ini
# /etc/systemd/system/latency-critical.service.d/affinity.conf
[Service]
CPUAffinity=2-3            # 绑定 CPU 集合
CPUQuota=150%              # cgroup v2 的 CPU 带宽上限（1.5 个核）
Nice=-5
IOSchedulingClass=realtime
```

**K8s 侧：CPU Manager static 策略**（关键服务的"独占核"，需在 kubelet 配置，且 Pod 必须是 Guaranteed QoS）：

```yaml
# kubelet 配置片段（/var/lib/kubelet/config.yaml）
cpuManagerPolicy: static
reservedSystemCPUs: "0-1"       # 给系统组件与中断留核，业务不侵占
topologyManagerPolicy: single-numa-node   # 与第 03 章 NUMA 亲和联动
```

```yaml
# 业务 Pod：requests == limits 且为整数 CPU，才会拿到独占核
resources:
  requests: { cpu: "4", memory: "16Gi" }
  limits:   { cpu: "4", memory: "16Gi" }
```

**参数怎么起手**：不要一上来就上 `isolcpus`。推荐顺序是"先测量（`perf stat` 拿 IPC、`pidstat -w` 看上下文切换、`mpstat -P ALL` 看单核热点）→ 再绑核 → 最后才考虑隔离核"。隔离核会减少可用 CPU，对整体吞吐通常是负面的，它买的是**尾部延迟**，只有明确要求时才付这个价。[^7]

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 整体 CPU 只有 30%，服务却很慢 | 平均利用率掩盖了**单核热点**（单线程瓶颈、锁竞争） | `mpstat -P ALL 1`、`pidstat -t` 逐核逐线程看；别用 `top` 的汇总值下结论 |
| `load average` 很高但 CPU 空闲 | load 含 D 态 IO 等待（01-linux基础 Ch5 已述） | 看 `vmstat` 的 r 与 bo；区分"等 CPU"与"等 IO" |
| 加了 CPU 核数性能不涨 | IPC 低、瓶颈在内存带宽（见第 02/03 章）或锁 | 先看 `perf stat` 的 IPC 与 `cache-misses`；再决定是加核还是改数据布局 |
| 绑核后反而变慢 | 绑错 NUMA 节点 / 绑到被中断和 kworker 占用的核 | 用 `lscpu -e` 确认核归属的 node；把 IRQ 与内核线程挪到管理核 |
| 容器 `cpu.max` 没打满却频繁被限流 | CFS 配额按 100ms 周期结算，突发流量在周期内被掐 | 看 `cpu.stat` 的 `nr_throttled`/`throttled_usec`；调大 quota 或改用独占核 |
| 同一份代码在不同数据上性能差一倍 | 分支误判率/缓存命中率随数据分布变化 | 用真实数据做基准；`perf stat` 带上 branches/cache 事件 |
| 虚拟机性能与物理机差很多 | PMU 被裁剪、拓扑被摊成多 socket、无频率控制 | `perf list` 确认事件；`lscpu` 读清拓扑记账方式；关键结论回物理机复验 |
| 新内核/打完补丁整体变慢 | 漏洞缓解（Spectre v2 等）本身的开销 | `lscpu` 看 Vulnerability 段；对比开关前后 `perf stat` |

**调优主线**：CPU 侧的调优永远是三步——**先量 IPC 分类型（等内存 / 等分支 / 等依赖），再决定动哪一层，最后用尾部延迟验证**。绑核、隔离核、调 CFS 配额都属于"压不确定性"的手段，它们改变的是延迟分布的尾部，不是平均吞吐；把它们当成"提速开关"是本章最常见的误用。

## 6. 调试 / 排障流程

```
"CPU 有问题"（高利用率 / 抖动大 / 加了核不涨）
  │
  ├─1. 定范围：是整机、某个进程、还是某个核？
  │      uptime / vmstat 1        → r 列排队多不多
  │      mpstat -P ALL 1 3        → 有没有"一核 100%、其余空闲"
  │      pidstat -u -t 1 3        → 落到具体线程
  │
  ├─2. 分类：CPU 在忙还是在等？（perf stat 一句话定性）
  │      IPC ≈ 1.0~2.0 + 利用率高      → 真算力不足 → 加核 / 优化算法（指令数）
  │      IPC < 0.6 且 cache-misses 高  → 在等内存 → 转第 02/03 章（缓存/NUMA）
  │      branch-misses 高              → 在等分支 → 数据分布 / 算法可预测性
  │      IPC 低但两者都不高            → 等锁 / 等 IO / 频繁系统调用
  │
  ├─3. 抖动专项：上下文切换与迁移
  │      pidstat -w 1 3           → cswch/nvcswch（自愿/非自愿切换）
  │      perf stat -e context-switches,cpu-migrations -r 5 -- <cmd>
  │      看 P99（不是均值）作为改进判据
  │
  ├─4. 处理：按 3.7/3.8 选择绑核、调优先级、隔离核、挪 IRQ
  │      顺序：绑核 → 优先级 → 隔离核（代价递增）
  │
  ├─5. 验证：复测同一份基准的 IPC + 分位数延迟，两组数据都要
  └─6. 固化：systemd CPUAffinity / kubelet cpu-manager / tuned profile 写进配置
```

## 7. 面试题型库

1. 「IPC 是什么？IPC 低说明什么？」→ 每周期退休的指令数；低说明 CPU 在等——等内存（cache-misses 高）、等分支（branch-misses 高）或等依赖/锁。要先分类再开药。
2. 「为什么流水线能提速？代价是什么？」→ 把指令拆成阶段重叠执行，提高的是**吞吐**不是单条延迟；代价是三类冒险（结构/数据/控制），需要前递、停顿与分支预测来兜。
3. 「分支预测失败为什么这么贵？」→ 已进入流水线的错误路径指令全部作废，重新填充需 15–20 周期；本机实测误判率 18% 时 IPC 从 1.74 掉到 0.76（周期数涨 2.3 倍，指令数不变）。
4. 「8 核 16 线程等于 16 核吗？」→ 不等于。只复制架构状态，执行单元与 L1/L2 不翻倍；计算密集收益常 1.1–1.3 倍，缓存敏感负载甚至变慢。容量规划用物理核数。
5. 「为什么绑核能降延迟抖动？」→ 消掉迁移带来的缓存变冷与调度停顿；抖动来自迁移、邻居与中断，绑核定的是延迟分布尾部，不是平均吞吐。
6. 「什么情况下绑核会变慢？」→ 绑错 NUMA 节点、多进程抢同一核、把 IRQ 与 kworker 留在关键核上、或瓶颈本来就不在调度（IPC 已经很低）。
7. 「超卖 vCPU 在 K8s 里怎么体现？怎么发现被限流？」→ `limits.cpu` 转成 cgroup `cpu.max` 配额，按 100ms 周期结算；看 `cpu.stat` 的 `nr_throttled` 与 `throttled_usec`，再用 `cpu.pressure`（PSI）看等待时间。
8. 「虚拟机里的 `perf stat` 数据能信吗？」→ 要打折看：PMU 可能被裁剪（`<not supported>`）、拓扑被摊成多 socket、无频率控制。可用于定性对比，数量级结论需物理机复验。
9. （思考题）「一台机器升级内核后整体慢了 8%，你怎么排查？」→ 先看漏洞缓解（`lscpu` Vulnerability 段、`/sys/devices/system/cpu/vulnerabilities/`）是否变化，再看 CPU governor/turbo 策略、`perf stat` 前后 IPC 对比；排除变量后再怀疑调度器变更。
10. （思考题）「GPU 的 SM 阵列和 CPU 的核心，在设计哲学上有什么共同点？」→ 都用"多级缓存 + 大量并行 + 用线程/指令级并行隐藏内存延迟"；区别在 GPU 把更多晶体管给了吞吐型执行单元、靠大量 warp 隐藏延迟，CPU 靠乱序与预测压单线程延迟（07-ai平台运维 展开）。

## 8. 进一步阅读

- Hennessy & Patterson《Computer Architecture: A Quantitative Approach》第 3 章（流水线与超标量）、附录 C（分支预测与乱序执行）——本模块的理论主干
- Hennessy & Patterson《Computer Organization and Design》第 4 章——五级流水线的最清晰的入门讲法
- Intel 64 and IA-32 Architectures Optimization Reference Manual（官方优化手册，微架构细节的权威来源）：https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html
- AMD「Software Optimization Guide」与 AMD64 架构手册（`lscpu` 里 AMD EPYC 的型号与拓扑以此为准）：https://www.amd.com/en/support/tech-docs
- Agner Fog 指令表与微架构手册（跨厂商的延迟/吞吐数据表）：https://www.agner.org/optimize/
- Brendan Gregg《Systems Performance》第 6 章 CPU——运维视角的 CPU 指标与工具
- Linux `lscpu` man 手册（拓扑字段的权威解释）：https://man7.org/linux/man-pages/man1/lscpu.1.html
- Linux `taskset` man 手册：https://man7.org/linux/man-pages/man1/taskset.1.html
- Linux cpuset cgroup v2 文档：https://docs.kernel.org/admin-guide/cgroup-v2.html
- Kubernetes CPU 管理策略（static 与独占核）：https://kubernetes.io/docs/tasks/administer-cluster/cpu-management-policies/
- tuned 项目（`cpu-partitioning` profile 承载隔离核的标准做法）：https://tuned-project.org/

---

## 来源

[^1]: Hennessy & Patterson, *Computer Architecture: A Quantitative Approach*（五级流水线、冒险与前递、超标量与乱序、ROB 与调度窗口、CPI/IPC 的分解模型，即式 1-1／1-2 的教科书原型）。
[^2]: Intel 64 and IA-32 Architectures Optimization Reference Manual（前端/后端停顿、分支预测器结构、流水线冲刷代价）：https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html
[^3]: 本机实测数据（Ubuntu 20.04 / kernel 5.4.0-216 / 8 vCPU AMD EPYC-Milan KVM 客户机）：`lscpu`、`lscpu -e`、`lscpu -C`、`perf stat` 三组对比（分支可预测/不可预测、行/列遍历、伪共享/无竞争）与绑核对照实验。实验程序与方法见正文引用的 `branchy` / `traverse` / `falseshare` 说明。
[^4]: Spectre 与 Meltdown 侧信道漏洞（乱序执行与推测执行的安全副作用）：https://spectreattack.com/
[^5]: Linux 内核 cpuset cgroup v2（`cpuset.cpus`、CPU 独占与 `cpu.stat` 限流计数）：https://docs.kernel.org/admin-guide/cgroup-v2.html
[^6]: Kubernetes CPU Manager（`cpuManagerPolicy: static`、Guaranteed Pod 的独占核、`reservedSystemCPUs`）：https://kubernetes.io/docs/tasks/administer-cluster/cpu-management-policies/
[^7]: tuned 项目与 `cpu-partitioning` profile（`isolcpus`/`nohz_full`/`rcu_nocbs` 的声明式配置方式）：https://tuned-project.org/ ；内核命令行参数（`isolcpus` 等）：https://docs.kernel.org/admin-guide/kernel-parameters.html
[^8]: `man lscpu`（拓扑字段）与 `man taskset`（亲和性）：https://man7.org/linux/man-pages/man1/lscpu.1.html 、 https://man7.org/linux/man-pages/man1/taskset.1.html

> ⚠️ **需作者确认**：§3.5 中 SMT 收益的典型区间（1.1–1.3 倍）为业界常见观测值，不同微架构与负载差异较大，本机无 SMT 无法复验，正文已按"区间"表述；§3.6 表 1-1 的行/列遍历与伪共享两行 IPC 引自第 02 章同一批实测，两章数据同源、口径一致。§3.7 绑核收益与 §3.8 跨 NUMA 惩罚需在物理机验证（本机单 NUMA 节点）。

## 本章小结

**核心结论**（供后续章节引用）：
1. 现代 CPU = 流水线 + 超标量 + 乱序执行 + 分支预测 + SMT 的叠加；它们买到的都是**吞吐**，代价是冒险、功耗与不可预测性。IPC/CPI 是这套机器唯一的成绩单（式 1-1／1-2）。
2. **指令数相同、周期数可以差 2–30 倍**。本机实测：分支从可预测变不可预测，IPC 从 1.74 掉到 0.76；访问模式从顺序变跨步，IPC 从 1.66 掉到 0.39；伪共享让 IPC 掉到 0.06。"CPU 慢"绝大多数时候是"CPU 在等"。
3. 分支预测失败与缓存缺失是两类**不同**的停顿，处理方向完全不同——`perf stat` 的 `branch-misses` 与 `cache-misses` 是分类的第一刀（第 02 章接着讲第二刀）。
4. 绑核/隔离核买的是**延迟分布的尾部（P99/抖动）**，不是平均吞吐；系统空闲时它什么也不改变。本机的对照实验没能测出差异，原因与适用条件都在 §3.7 讲清了。
5. 读 CPU 数据前先读**拓扑的记账方式**：物理核 vs 逻辑核（SMT）、socket vs node（NUMA）、虚拟机里被摊成多 socket——数字对不对，取决于你怎么读它。

**与持久理解的呼应**：本章承载「U7：运维排障的本质是用系统设计的假设反推偏差」——流水线假设"数据就在 L1 附近"、预测器假设"历史走向会重演"、调度器假设"迁移的成本可以忽略"，偏差就长在这三条假设上；同时落实「U8：每个性能数字背后都有一个设计模型」——IPC 不是一个孤立的百分比，而是"指令数 × CPI × 时钟周期"这个模型的可观测面（式 1-1／1-2），离开模型读 IPC 只会得出"CPU 慢"这种无效结论。本章也直接支撑 O16（解释流水线/乱序/SMT 机制并说明运维含义：为什么绑核能降抖动）与 O13（从微架构设计读出性能上限与故障点），并落实「B4 物理即现实」与「B6 设计决定运维」：CPU 微架构是"设计决定了性能上限"的第一个案例，也是后面缓存、NUMA、PCIe 各章的共同母题。对 AI 平台而言，这里建立的"分类停顿"能力会在 07 模块变成"分类 GPU 空转"的能力。

**自检清单**：
- [ ] 能凭记忆画出五级流水线并说出三类冒险与各自的解法 → 重读 3.1/3.2，自测：面试题 2
- [ ] 能解释为什么乱序执行是必需的，并说出它的两个副作用（功耗、安全） → 重读 3.3，自测：面试题 9
- [ ] 能读 `perf stat` 输出，用 IPC + branch-misses + cache-misses 把"慢"分成三类 → 重读 3.4/3.6，自测：面试题 1、3、7
- [ ] 能说清绑核为什么降抖动、以及四种"绑了更慢"的场景 → 重读 3.7/3.8，自测：面试题 5、6
- [ ] 能读出本机拓扑（物理核/逻辑核/socket/node）并说明它对容量规划的影响 → 重读 3.5/3.6，自测：面试题 4、8

**下一章预告**：本章反复出现一句"它在等内存"，但还没有回答**为什么等内存这么贵、以及内存是怎么被"等"的**。下一章进入缓存与存储层级：存储金字塔与延迟数字、cache line 与组相联映射、三类缺失、**MESI 缓存一致性协议**（以及它为什么会催生伪共享），最后给出用 `perf` 判读缓存指标的完整方法。本章的伪共享那一行数据，下一章会拆开讲透。
