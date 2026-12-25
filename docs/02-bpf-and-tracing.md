# BPF 与 Linux Tracing 工具链

> 对应主文档 §4 的 Phase 1 调试工具篇

---

## 1. 这个东西是什么

**BPF (Berkeley Packet Filter)** — Linux 内核的 mini-VM + sandbox，可以在不重启内核的情况下**在任意内核函数**插桩、读取 CPU / 内存 / IO 任意数据。eBPF (extended BPF) 是 2014+ 升级版，能做的事远超包过滤。

**Tracing 工具** 是 BPF 的"用户态抓手"，生产场景常用的有：
- **bpftrace** — 高级 DSL 写探针
- **perf** — kernel-level 性能采样
- **strace** — 用户态 syscall 跟踪
- **ftrace** — 内核函数跟踪

## 2. 为什么 AI Infra 关心它

AI Infra 工程师要排查的"卡 / 慢 / 内存泄漏"问题 80% 都涉及：**内核与应用的边界**。BPF 系列工具是生产环境**不重启不停业务**直接定位问题的关键。

**典型场景**：
- "GPU utilization 高但 throughput 低" → bpftrace traceoff bio/网络延迟
- "NCCL 慢但 NVLink 没报错" → bpftrace traceoff NCCL 路径
- "OOM but no log" → trace kmem_cache_alloc / page_alloc
- "RDMA packet loss" → bpftrace traceoff specific QP event

## 3. 核心原理

### 3.1 BPF 整体架构[^bpf-docs]

```
┌─────────────────────────────────────────────────────────┐
│ 用户态：bpftrace / bcc / perf                            │
│   - 写 BPF 程序                                          │
│   - 接收 trace 数据                                       │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼ syscall
┌─────────────────────────────────────────────────────────┐
│ Kernel BPF 子系统                                         │
│   - verifier：验证程序安全性（不死循环 / 不越权读写）       │
│   - JIT：编译为 native code                              │
│   - maps：内核-用户态共享数据结构                          │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼ attach 到
┌─────────────────────────────────────────────────────────┐
│ Hook 点：                                                 │
│   - kprobe / kretprobe（任意内核函数入口/返回）             │
│   - uprobe / uretprobe（用户态函数）                       │
│   - tracepoint（静态固定点，最稳定）                       │
│   - software event（cpu / syscall counter / page fault）  │
│   - XDP（网卡驱动层）                                     │
│   - LSM（安全）                                           │
└─────────────────────────────────────────────────────────┘
```

**BPF 数据流（Mermaid 更直观）**：

```mermaid
flowchart TB
    subgraph Userland["用户态"]
        BT["bpftrace / bcc / perf<br/>写 BPF 程序"]
        Read["读取 maps 数据<br/>(printf / histogram)"]
    end

    subgraph KP["Kernel BPF 系统"]
        Verifier[Verifier<br/>静态分析安全性<br/>不死循环 / 不越权]
        JIT[JIT Compiler<br/>编译为 native code]
        Maps["BPF Maps<br/>hash / array / ringbuf"]
        Helper["helper functions<br/>(bpf_trace_printk etc)"]
    end

    subgraph Hooks["Hook Points"]
        KProbe[kprobe / kretprobe<br/>任意内核函数]
        UProbe[uprobe / uretprobe<br/>任意用户函数]
        TP[tracepoint<br/>静态固定点，最稳定]
        XDP[XDP<br/>网卡驱动层]
    end

    BT -->|"bpf() syscall"| Verifier
    Verifier -->|"通过"| JIT
    JIT -->|"attached"| Hooks

    Hooks -.->|"事件触发"| KProbe
    KProbe -.->|"读取数据"| Maps
    UProbe -.-> Maps
    TP -.-> Maps

    Maps -.->|"event output"| Helper
    Helper -.->|"perf ring"| Read

    BT -.->|"config"| Helper

    style Verifier fill:#faa
    style JIT fill:#fc6
    style Maps fill:#9c6
```

**BPF 程序生命周期（时序图）**：

```mermaid
sequenceDiagram
    participant User as 用户 (bpftrace)
    participant Sys as Kernel BPF syscall
    participant V as Verifier
    participant J as JIT
    participant H as Hook point
    participant E as Event target

    User->>Sys: bpf(BPF_PROG_LOAD, ...)<br/>+ BPF bytecode
    Sys->>V: 校验程序
    alt 验证失败
        V-->>User: 返回 -1<br/>err message
    else 验证通过
        V->>J: 编译
        J->>H: attach
        Note over H: 程序已激活

        loop 事件循环
            E->>H: 触发 hook
            H->>H: 调用 BPF program
            H->>User: 输出 trace 数据
        end

        User->>Sys: bpf BPF_LINK_UPDATE<br/>或 detach
        Sys->>H: 解除 attach
    end
```

**不同 hook 点的选择**：

```mermaid
flowchart TD
    A[需要观测什么?] --> B{Hook 类型选择}

    B -->|静态事件| C[tracepoint<br/>stable · light]
    B -->|动态追踪内核| D[kprobe]
    B -->|用户态函数| E[uprobe]
    B -->|网卡驱动层| F[XDP]
    B -->|硬件性能| G[perf_event / hardware counter]

    C -->|"稳定性 ★★★★★"| C1[推荐首选]
    D -->|"稳定性 ★★★<br/>有性能损耗"| D1[避免 hot path]
    E --> E1[适合应用层<br/>e.g. Python]
    F --> F1[适合网络观测]
    G --> G1[cache miss 等<br/>PMU event]

    style C1 fill:#9f9
    style D1 fill:#fc6
```

### 3.2 Hook 点选择优先级

| Hook | 何时用 | 稳定性 | 数据丰富度 |
|---|---|---|---|
| **tracepoint** | 大部分场景，**首选** | ★★★★★ | ★★★ |
| **kprobe** | tracepoint 没有时 | ★★★ | ★★★★★ |
| **uprobes** | 用户态函数 | ★★★ | ★★★★★ |
| **perf_event** | 硬件 counter | ★★★★★ | 硬件 PMU 决定 |
| **raw_tracepoint** | Linux 4.17+ 更轻量（跳过 tracepoint 宏） | ★★★★★ | ★★★★★ |

### 3.3 BPF Maps

```c
// 用户定义数据结构，内核和用户态共享
struct bpf_map_def __attribute__((deprecated)) {
    unsigned int type;
    unsigned int key_size;
    unsigned int value_size;
    unsigned int max_entries;
};

// 常用 map type
BPF_MAP_TYPE_HASH        // hash table
BPF_MAP_TYPE_ARRAY       // 数组
BPF_MAP_TYPE_PERF_EVENT_ARRAY  // 推到用户态
BPF_MAP_TYPE_RINGBUF     // 大数据流（Linux 5.8+）
```

## 4. 实战命令

### 4.1 bpftrace 基础（一行命令）[^bpftrace]

```bash
# 装
sudo apt install bpftrace  # Ubuntu
sudo dnf install bpftrace  # RHEL

# 看当前 kprobe 数
sudo bpftrace -l | wc -l

# 探测 CPU cycle
sudo bpftrace -e 'kprobe:do_sys_open { @[comm] = count(); }'

# 看 page fault
sudo bpftrace -e 'kprobe:handle_mm_fault { @[comm] = count(); }'

# 看 read 系统调用 latency
sudo bpftrace -e '
kprobe:do_sys_open /comm == "python"/ {
  @start[tid] = nsecs;
}
kretprobe:do_sys_open /comm == "python"/ {
  $delta = nsecs - @start[tid];
  @us[@comm] = hist($delta);
}
'
```

### 4.2 诊断 IO stall 模式

```bash
# 看被唤醒的任务（sched_wakeup 参数: comm, pid, prio, success, target_cpu）
sudo bpftrace -e '
tracepoint:sched:sched_wakeup {
  printf("%s (pid %d) woken on cpu %d\n", args->comm, args->pid, args->target_cpu);
}
'

# 看 IO 路径
sudo bpftrace -e '
kprobe:submit_bio {
  @start[tid] = nsecs;
  @size[tid] = arg0->bi_iter.bi_size;   # bio 大小
}
kprobe:submit_bio_noacct {
  @start[tid] = nsecs;
  @size[tid] = arg0->bi_iter.bi_size;
}
'
```

### 4.3 perf 全场景[^perf]

```bash
# 系统级 CPU 火焰图（默认 10 秒）
sudo perf record -F 99 -a -g -- sleep 30
sudo perf script > out.perf
git clone https://github.com/brendangregg/FlameGraph
./FlameGraph/flamegraph.pl <out.perf > flame.svg

# 锁定进程
sudo perf record -F 99 -p $(pidof python) -g -- sleep 30

# 锁竞争
sudo perf record -e 'lock:*' -a -g -- sleep 10
sudo perf script > lock.perf

# 硬件 PMU（cache miss）
sudo perf stat -e cache-misses,cache-references,instructions,cycles -p <pid>

# 软中断 / 硬中断
sudo perf stat -e 'irq:*' -a
```

### 4.4 strace

```bash
# 单进程 syscall 跟踪
strace -p <pid>

# 过滤 read / write / fsync
strace -e trace=read,write,fsync,openat -p <pid>

# 跑过的 syscall 摘要
strace -c -p <pid>

# 子进程
strace -f -e trace=network -p <pid>   # socket / send / recv
```

### 4.5 /proc / /sys 关键文件

```bash
# 进程内存
cat /proc/<pid>/status | grep -E 'VmSize|VmRSS|VmSwap'
cat /proc/<pid>/io        # 累计 IO 字节数
cat /proc/<pid>/syscall   # 当前阻塞在哪个 syscall

# 文件句柄
ls -la /proc/<pid>/fd/
ls /proc/<pid>/maps       # 进程的内存映射（MMIO 也在这）

# 中断负载
cat /proc/interrupts | sort -k2 -n -r | head
cat /proc/softirqs
```

## 5. 常见坑 / 性能陷阱

### 5.1 BPF 程序的 5 大踩坑

1. **Verifier 拒绝**：BPF 程序跑循环 / 数组越界 → verifier 拒载
   - 解决：用 bounded loop（`for (i = 0; i < CONST; i++)`）
   - 5.18+ 支持 global function 内 mutable

2. **采样数据传到用户态丢失**：perf event / ring buffer 默认 4-16 MB，bumps 太快被截
   - 解决：增加 perf buffer，调高 sampling，减小事件聚合

3. **kprobe 命中 hot path** → 性能损失 30-50%
   - 解决：用 tracepoint；生产环境慎用动态 kprobe

4. **debug 着 dump 过多 logs** → 让被跟踪的进程变慢
   - 解决：bpftrace 内用 hist / avg 聚合，不是 printf

5. **冷启动 attach 失败**：`/sys/kernel/debug/tracing/trace_pipe: Operation not permitted`
   - 解决：`mount -t tracefs tracefs /sys/kernel/tracing`（需要 CAP_SYS_ADMIN）

### 5.2 5 个性能调优关键点

- **/sys/kernel/debug/kprobes**：跟踪 fn 名变化
- **tracepoint 的 stable**：用 `trace-cmd list -e | grep ^sched` 看可用
- **BCC vs bpftrace**：BCC 适合 production heavy，小程序 bpftrace 更方便
- **bpftool gen skeleton**：把 BCC 编译进可执行文件，更稳
- **perf version**：内核 < 5.8 有 bug，必须确保 5.10+

## 6. 调试流程 / Runbook

### 6.1 "AI 模型加载慢"标准调试

```
# 看是哪个文件在 page fault（filemap_get_pages 签名: folio, file, mapping）
sudo bpftrace -e '
kprobe:filemap_get_pages {
  $file = (struct file *)arg1;
  printf("file=%s start\n", $file->f_path.dentry->d_name.name);
}
'

$ sudo bpftrace -e '
tracepoint:syscalls:sys_enter_openat /comm == "python" || comm == "pytorch"/ {
  printf("file=%s\n", str(args->filename));
}
'
# 看 python / pytorch 进程在 open 哪些文件
```

### 6.2 "NCCL all-reduce 慢"调试

```bash
# 1. NCCL 内部日志
NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=ALL

# 2. 抓 mlx5 CQ event（真实符号: mlx5_cq_complete）
sudo bpftrace -e '
kprobe:mlx5_cq_complete {
  @count["cq_event"]++;
}

tracepoint:net:net_dev_xmit {
  $dev = args->dev;
  @bytes[$dev->name] = sum(args->len);
}
'

# 3. IB port counters
cat /sys/class/infiniband/mlx5_0/ports/1/counters/*
```

### 6.3 "Memory leak" 排查

```bash
# 看 RSS 累计趋势
while true; do
  grep VmRSS /proc/<pid>/status
  sleep 5
done

# trace alloc / free 配对（kmalloc args: call_site, ptr, bytes_req, bytes_alloc, gfp_flags）
sudo bpftrace -e '
tracepoint:kmem:kmalloc /comm == "python"/ {
  @bytes[comm] += args->bytes_req;
}
tracepoint:kmem:kfree /comm == "python"/ {
  @frees[comm]++;
}
'

# 看是谁创建的临时 buffer
sudo bpftrace -e '
kprobe:__kmalloc /comm == "python"/ {
  @bytes_hist = hist(args[0]);   # __kmalloc(size, gfp): arg0=size
}
'
```

## 7. 面试题型库

> 对应主文档 §4.6 的部分题

1. **生产环境能不能装 bcc / bpftrace？**
   - 答：能，但需要内核 ≥ 4.4 和 CAP_SYS_ADMIN。一些 selinux profile 可能要 audit_session
2. **怎么判断是 GPU 等数据还是计算被 chop？**
   - 答：DCGM 看到 GPU util 80%+ 是计算；NCCL events 多 → 通信等；page fault 多 → 等 IO
3. **怎么不重启解决 IO hang？**
   - 答：bpftrace 抓 block_rq_complete 延迟，对比同时间点的应用调用栈
4. **perf 火焰图能看到什么？**
   - 答：实际 hot path 函数 + 调用占比，能定位"unexpected cost"
5. **eBPF 和传统 LKM 的区别？**
   - 答：eBPF 不重启内核、热插拔、有 verifier 保证不 crash；LKM 一个 bug = panic

## 8. 进一步阅读

### 工具下载
- [bpftrace](https://github.com/iovisor/bpftrace)
- [BCC](https://github.com/iovisor/bcc)
- [perf wiki](https://perf.wiki.kernel.org/)

### 必看
- Brendan Gregg, *《BPF Performance Tools》*（tracing 主题核心书）
- Brendan Gregg, *《Systems Performance》* 第 2 版 第 8 章 "Memory" / 第 9 章 "File Systems"（含 tracing 章节索引）

### 实操
- 跑 [bpftrace one-liners tutorial](https://github.com/iovisor/bpftrace/blob/master/docs/tutorial_one_liners.md)

### 高阶
- 内核 BPF 文档：[docs.kernel.org/bpf](https://docs.kernel.org/bpf/)
- Linux kernel source: `tools/lib/bpf/` 自带 docs

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-14 | F1 | tracepoint 签名修正：sched_wakeup args、submit_bio args->bi_iter.bi_size、filemap_get_pages(folio,file,mapping)、openat args->filename、mlx5_cq_complete（详见 error-corrections §5.1#19-24） |
| 2026-08-14 | F2 | `__kmalloc` arg1 → arg0/args->bytes_req；Systems Performance 章节引用修正 |
| 2026-08-14 | F2 | `__kmalloc` arg1 -> arg0/args->bytes_req；Systems Performance 章节引用修正 |
| 2026-08-16 | T1 | 全文补行内脚注（kernel BPF 文档 / bpftrace GitHub / perf wiki / Brendan Gregg 著作）并新增"## 来源"节 |

---

## 来源

- [^bpf-docs]: Linux Kernel BPF 文档, https://docs.kernel.org/bpf/ - 官方 BPF 子系统文档：program types（kprobe/uprobe/tracepoint/XDP/LSM 等）、map types（hash/array/ringbuf/perf_event_array）、helper functions、verifier 规则；ringbuf 在 Linux 5.8+（commit 4d4dd9e）
- [^bpftrace]: bpftrace GitHub, https://github.com/iovisor/bpftrace - Brendan Gregg 等人开发的高级 BPF DSL；one-liner 教程 https://github.com/iovisor/bpftrace/blob/master/docs/tutorial_one_liners.md
- [^perf]: perf(1) man page / perf wiki, https://perf.wiki.kernel.org/ - Linux 性能分析工具；`perf record` / `perf stat` / `perf script` 等；Brendan Gregg FlameGraph https://github.com/brendangregg/FlameGraph
- [^bcc]: BCC (BPF Compiler Collection) GitHub, https://github.com/iovisor/bcc - bpftrace 的"前辈"（更接近完整程序、适合 production 部署）
- [^bpf-perf-tools]: Brendan Gregg, *BPF Performance Tools* (Addison-Wesley, 2019) - 1100+ 页专著；BPF 跟踪主题的核心参考书
- [^systems-perf]: Brendan Gregg, *Systems Performance* (2nd ed., 2020) - 第 5 章 "Applications" / 第 6 章 "CPUs" / 第 8 章 "Memory" / 第 9 章 "File Systems" / 第 12 章 "Tracing" 涵盖整套性能分析方法论
- [^kernel-bpf-api]: Linux kernel 源码 `tools/lib/bpf/` - BPF 库 + CO-RE（Compile Once, Run Everywhere）机制；libbpf 是 BCC/bpftrace 底层依赖
- [^kernel-tracing]: Linux Kernel - tracing subsystem 文档, https://docs.kernel.org/trace/index.html - tracepoint / ftrace / kprobe / perf_event 顶层说明

（其他技术声明如 `submit_bio(args->bi_iter.bi_size)`（5.x+ 改用 bio_iter）、`__kmalloc(arg0, size)` 签名、`filemap_get_pages(folio, file, mapping)`（5.18+ folio 化）等均已在 F1/F2 修订项中标注：跨内核版本 API 差异显著，调用前请用 `bpftrace -l` 查实际签名）
