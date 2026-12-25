# Linux VFS 与 IO 栈深度

> 对应主文档 §4 (Phase 1) 的核心内容

---

## 1. 这个东西是什么

Linux 文件系统抽象层（VFS, Virtual File System）是所有文件系统实现的"基类"，把 ext4 / xfs / btrfs / CephFS / NFS / FUSE 等统一成一套 API。所有用户态的文件操作（open / read / write / mmap / fcntl）最终都会经过 VFS。

## 2. 为什么 AI Infra 关心它

- **AI 训练 dataset 加载** = 大量文件并发读，性能瓶颈常在 VFS 层
- **ckpt 写入** = 大块顺序写，触发 page cache 与 dirty page 行为
- **mmap 用于 inference 权重加载** = page cache 控制直接决定 GPU feed 速度
- **CephFS / NFS** 这种网络 FS，VFS 缓存会掩盖 IO 真实情况

## 3. 核心原理

### 3.1 VFS 五层结构

```
┌──────────────────────────────────────────────────────────┐
│ 用户态 syscall：open/read/write/mmap/sendfile/splice      │
├──────────────────────────────────────────────────────────┤
│ VFS 层：struct file, struct inode, struct dentry         │
│   - file = 进程级打开文件描述符                          │
│   - inode = 文件元数据（size / permission / block list）│
│   - dentry = 目录项缓存（加快 path lookup）             │
├──────────────────────────────────────────────────────────┤
│ Page Cache（统一缓冲）：4KB 一个 page                    │
│   - 第一个读触发 page fault → 从 disk 读                  │
│   - 第二次以后命中 page cache                            │
│   - dirty page → 后台 writeback                          │
├──────────────────────────────────────────────────────────┤
│ File-system specific layer：ext4/xfs/btrfs               │
│   - 自己的 inode / extent / btree                        │
│   - 自带 journal（写顺序保证）                            │
├──────────────────────────────────────────────────────────┤
│ Block Layer：bio / request / IO queue (bfq / mq-deadline)│
│   - bio：一次 IO 请求                                      │
│   - request：合并 / 排序 / 调度                            │
├──────────────────────────────────────────────────────────┤
│ Device Driver：NVMe / SATA / Ceph-RBD / network FS        │
└──────────────────────────────────────────────────────────┘
```

**VFS 抽象 - Mermaid 直视图**：

```mermaid
flowchart TB
    SYSCALL["用户态 syscall<br/>open/read/write/mmap/sendfile/splice"]

    subgraph VFS["VFS 层（统一抽象）"]
        File["struct file<br/>file descriptor"]
        Inode["struct inode<br/>元数据"]
        Dentry["struct dentry<br/>路径缓存"]
    end

    subgraph PC["Page Cache 层（统一缓冲）"]
        Page["page cache<br/>4KB 一 page"]
        Dirty["dirty page<br/>后台 writeback"]
    end

    subgraph FSS["File-system Specific Layer"]
        F1[ext4]
        F2[xfs]
        F3[btrfs]
        F4[FUSE / NFS]
    end

    subgraph Block["Block Layer"]
        BIO["bio<br/>通用 IO unit"]
        Req["request queue<br/>IO 调度"]
    end

    subgraph Dev["Device Driver"]
        D1[NVMe]
        D2[SATA]
        D3[Ceph-RBD]
        D4[网络 FS]
    end

    SYSCALL --> File
    File --> Inode
    Inode --> Dentry
    Inode --> Page

    Page --> Dirty

    F1 -.-> Page
    F2 -.-> Page
    F3 -.-> Page
    F4 -.-> Page

    F1 --> BIO
    F2 --> BIO
    F3 --> BIO
    F4 --> BIO

    BIO --> Req
    Req --> D1
    Req --> D2
    Req --> D3
    Req --> D4

    style VFS fill:#fc6
    style PC fill:#9c6
    style Block fill:#f96
```

**Page Cache 读流程（Mermaid sequence）**：

```mermaid
sequenceDiagram
    participant App as 进程
    participant VFS as VFS
    participant PC as Page Cache
    participant Bio as Block Layer
    participant Dev as Disk

    App->>VFS: read() 系统调用
    VFS->>VFS: file → inode → address_space

    VFS->>PC: 在 page cache 找这个 page

    alt 命中 page cache
        PC-->>VFS: 找到 page, 标记 up-to-date
        VFS-->>App: memcpy 到用户 buffer
    else 未命中
        VFS->>Bio: submit bio (标记 missing)
        Bio->>Dev: IO 调度, 排队
        Dev->>Dev: NVMe 硬件读
        Dev-->>Bio: 收到 interrupt
        Bio-->>VFS: 填入 page, 标记 dirty/up-to-date
        VFS-->>App: memcpy 到用户 buffer
    end

    note over App,Dev: 关键: 第二次读命中 page cache<br/>fio 跨多 run 比单 run 快 100x
```

**Page Cache 写流程**：

```mermaid
sequenceDiagram
    participant App as 进程
    participant VFS as VFS
    participant PC as Page Cache
    participant WB as writeback 线程
    participant Dev as Disk

    App->>VFS: write()
    VFS->>PC: memcpy 到 page cache<br/>(先标 dirty)
    VFS-->>App: 立即返回（write-back）

    par 异步 writeback
        WB->>PC: 标记 dirty ratio 超过阈值
        PC->>Dev: 实际写盘
        Dev-->>PC: ack
    end

    alt 显式 sync
        App->>VFS: fsync()
        VFS->>Dev: 强制 sync<br/>(标 page clean)
        Dev-->>VFS: ack
        VFS-->>App: 写穿完成
    end

    note over App,Dev: write() 后台 writeback<br/>fsync() 强制同步<br/>(关键 SLO 用 fsync)
```

### 3.2 关键数据结构[^kernel-vfs]

```c
// VFS 核心结构
struct file {
    const struct file_operations *f_op;
    struct inode *f_inode;
    loff_t f_pos;  // 当前读写位置
};

struct inode {
    const struct inode_operations *i_op;
    struct super_block *i_sb;
    unsigned long i_ino;  // inode number
    refcount_t i_ref;    // 引用计数（4.11: i_count→i_count_ref(refcount_t)；5.1: 改名 i_ref） <!-- fix C7: 加内核版本迁移说明 -->
    struct address_space *i_mapping;  // page cache
};

struct address_space {
    struct inode *host;
    struct xarray i_pages;  // 4KB page 集合（4.20 起由 radix tree 迁移为 xarray） <!-- fix C8 -->
    spinlock_t tree_lock;
};

// BIO 是 block layer 通用 IO 结构
struct bio {
    sector_t bi_sector;     // 起始扇区
    unsigned int bi_size;   // 总字节数
    struct bio_vec *bi_io_vec;  // scatter-gather
};
```

### 3.3 page cache 工作流程[^page-cache]

**Read 流程**：
```
1. 用户 read() 系统调用
2. VFS 检查 file -> inode -> address_space
3. page cache 中 hit？YES → memcpy 到用户 buffer，return
4. NO → page fault → submit bio 到 block layer
5. block layer 调度 → NVMe 驱动 → 硬件读
6. 数据填入 page，标记 up-to-date
7. 再次 memcpy 到用户 buffer
8. 后续 read 命中 page cache
```

**Write 流程**：
```
1. write() 系统调用
2. memcpy 到 page cache 的 page
3. 标记 page 为 dirty
4. 立即 return（写穿？大部分 FS 不是）
5. 后台 writeback 线程定期 flush 到 disk
6. fsync() 强制同步
```

**关键 tunable**：
- `/proc/sys/vm/dirty_ratio` = 30（<5.10 默认 20；5.10+ 默认 30。脏页占此比例时 block 所有写） <!-- fix C5: 版本差异-->
- `/proc/sys/vm/dirty_background_ratio` = 10（10% 时开始后台 writeback）
- `dirty_expire_centisecs` = 3000（30 秒旧数据自动写回）

### 3.4 各 FS 选型对比（AI 场景）

| FS | 文件大小 | 并发小文件 | 优势 | 劣势 |
|---|---|---|---|---|
| **ext4** | 中等 | 中等 | 通用、稳定 | 无内建快照 |
| **xfs** | 大 | 中等 | 高吞吐，适合大文件 | 文件删除慢 |
| **btrfs** | 中等 | 好 | CoW + snapshot | 复杂，不稳定 |
| **tmpfs** | 全内存 | 极好 | 飞快 | 容量受内存限制 |
| **CephFS** | 中等 | 中等（受 MDS 限制）| 分布、共享 | 网络依赖 |
| **FUSE (JuiceFS)** | 中等 | 好 | 用户态灵活 | page cache 不走 |
| **NFS v4.2** | 中等 | 中等 | 跨主机通用 | 单点 server |

## 4. 实战命令 / 配置文件

### 4.1 看 VFS / page cache 状态

```bash
# 全局 page cache
cat /proc/meminfo
# 关键字段：
#   Buffers:           0    （已废弃）
#   Cached:        50000    ← page cache
#   SwapCached:        0
#   Dirty:           100    ← 待 writeback
#   Writeback:         0    ← 正在 writeback

# 按 inode 看
cat /proc/sys/vm/vfs_cache_pressure
# 默认 100。调到 50 = 更多 cache 留存
# 调大 = VFS cache 优先释放（适合 db）

# dirty writeback 调优
echo 5 > /proc/sys/vm/dirty_ratio
echo 1 > /proc/sys/vm/dirty_background_ratio
```

### 4.2 fio 测试 page cache 行为

```bash
fio --name=test --rw=randread \
    --size=1G --bs=4k --numjobs=4 \
    --runtime=60 --time_based \
    --filename=/mnt/ceph/test.bin \
    --ioengine=libaio

# 注释：
#  - 第一次跑：所有 IO 实际走 disk
#  - 第二次跑：page cache 全 hit，IOPS 100x+
#  - 想跳过 cache：echo 3 > /proc/sys/vm/drop_caches
```

### 4.3 io_uring / libaio 对比

```c
// io_uring example（最小可用）
#include <liburing.h>

int main() {
    struct io_uring ring;
    io_uring_queue_init(64, &ring, 0);

    struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
    io_uring_prep_read(sqe, fd, buf, 4096, 0);
    io_uring_submit(&ring);

    struct io_uring_cqe *cqe;
    io_uring_wait_cqe(&ring, &cqe);
    // cqe->res 是实际读的字节
    io_uring_cqe_seen(&ring, cqe);
}
```

**io_uring vs libaio 4KB 随机读性能对比**（典型 4KB random read IOPS）[^io-uring]：

| 引擎 | SSD | NVMe | RDMA-NVMe |
|---|---|---|---|
| sync | 50K | 200K | 300K |
| libaio | 100K | 500K | 800K |
| io_uring | 150K | 700K | 1.2M |

> ⚠️ 以上为**量级参考**（NVMe 4K 随机读实测普遍 700K-1M IOPS），具体值随盘型号/队列深度/CPU 变化；io_uring 相对 libaio 的提升幅度也因 workload 而异（论文典型 30-100%+，非固定 300-500%）。

**为什么 io_uring 快**：
- 系统调用减半（submit + reap 用一个 `io_uring_enter`）
- SQE/CQ 在共享内存，省去 user/kernel 切换
- 支持 linked ops（read with auto-write）
- SQPOLL 模式下 **0 系统调用**

### 4.4 mmap 性能模式[^mmap]

```c
// mmap 加载大文件做 inference
int fd = open(model_path, O_RDONLY);
struct stat st;
fstat(fd, &st);
void *addr = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);

// 现在 addr 是文件映射，访问触发 page fault
// 与 read() 区别：
//   read() = 数据从 page cache 复制到用户 buffer
//   mmap() = page cache 直接作为应用 buffer
// mmap 优势：少一次 memcpy
// mmap 劣势：page fault 不可控（容易触发大量 minor fault）
```

**mmap 在 AI 训练中**：
- 适合：训练数据集固定 / 不变更
- 不适合：checkpoint 反复写回（mmap 写不可控）

## 5. 常见坑 / 性能调优

### 5.1 五大常见坑

1. **page cache 不释放**：
   - 现象：训练完后内存不回收
   - 解决：`vm.drop_caches = 3` 或 `vfs_cache_pressure=200`

2. **writeback 暴雷**：
   - 现象：checkpoint 大文件写入时，IO hang 几十秒
   - 解决：调 `dirty_background_ratio` 更激进（5% 而非 10%）；用 `fadvise(FADV_DONTNEED)` 告诉内核 page 不再需要

3. **mmap + 大文件 + 多进程**：
   - 现象：page cache 抖动
   - 解决：考虑用 O_DIRECT + 异步 IO

4. **FUSE 与 page cache**：
   - 现象：JuiceFS / CephFS 用户态 FS，第一次 IO 比预期慢 10x
   - 解决：FUSE 自己实现 cache（如 JuiceFS 的 chunk cache）；确认 kernel 里 `fuse: writeback_cache=0` 已设

5. **ext4 大量小目录**：
   - 现象：训练数据有几百万图片，ls / 找文件慢
   - 解决：ext4 用 `dir_index`（默认开）；考虑 reiserfs / RocksDB-backed FS

### 5.2 调优 checklist

```bash
# 1. 调 dirty page
sysctl -w vm.dirty_ratio=10
sysctl -w vm.dirty_background_ratio=5
sysctl -w vm.dirty_expire_centisecs=500
sysctl -w vm.dirty_writeback_centisecs=100

# 2. VFS cache pressure
sysctl -w vm.vfs_cache_pressure=50

# 3. read-ahead
blockdev --setra 8192 /dev/nvme0n1  # 8192 × 512B sector = 4 MB read-ahead

# 4. 队列调度器（NVMe）
echo none > /sys/block/nvme0n1/queue/scheduler  # NVMe 不需要 scheduler

# 5. 线程池
sysctl -w kernel.sched_migration_cost_ns=5000000
```

## 6. 调试 / 排障流程

### 6.1 "IO 慢"的 5 步排查

```
Step 1：fio 基准
  → /dev/sda 跑 fio，看原始磁盘 IOPS[^fio]
  → 对比 fio 输出 vs 应用实际 IOPS → 判断是否硬件瓶颈

Step 2：page cache 检查
  → /proc/meminfo 看 Cached 是否持续增长
  → 应用是否新页太多

Step 3：dentry / inode cache
  → cat /proc/sys/fs/dentry-state
  → cat /proc/sys/fs/file-nr

Step 4：bio / request 队列
  → cat /sys/block/nvme0n1/queue/nr_requests
  → dstat 看 await 高低

Step 5：tracepoint
  → perf trace -e 'block:*' -p <pid>   # 看具体 io 调用链
```

### 6.2 必背命令

```bash
# 看 cache 占用
free -h
/proc/meminfo

# fio 多场景基准
fio --rw=randread --bs=4k --size=1G --runtime=30
fio --rw=seqwrite --bs=1M --size=10G
fio --rw=randrw --bs=4k --rwmixread=70

# block 设备队列
iostat -dx 1
iotop

# 跟踪 IO 系统调用
strace -e trace=read,write,fsync -p <pid>
perf trace -e 'syscalls:sys_enter_read*' -p <pid>
```

## 7. 面试题型库

> 对应主文档 §4.6（Phase 1 押题 10 题）

1. **page cache 和 buffer cache 区别？现在 Linux 还分得开吗？**
   - 答：buffer cache 早期是给 block device（disk 缓冲），page cache 是给文件。Linux 2.4 起合并成 page cache（一个 page 可能既是 file page 又是 buffer page）。`/proc/meminfo` 的 Buffers 现在是裸 block 设备的 cache（如 dmcrypt / 裸盘）。

2. **mmap 的优劣？什么场景不适合 mmap？**
   - 优势：少一次 memcpy、能与子进程共享
   - 劣势：page fault 不可控；文件大小不可超过 address space
   - 不适合：高频修改的大文件（建议 write+fsync）

3. **io_uring 跟 libaio 在 4KB 随机读上谁快？为什么？**
   - io_uring（相对 libaio 典型 30-100%+ 加速），共享内存 SQE + 单次 syscall

4. **NUMA 跨节点访问内存有什么惩罚？怎么测？**
   - 通常 30-100% delay 惩罚；用 `numactl` / `lat_mem_rd` 实测

5. **epoll 怎么用？为什么比 select 高效？LT vs ET 模式？**
   - select 受 1024 fd 限制；epoll 用 callback 注册
   - LT (level-triggered) 默认；ET (edge-triggered) 必须读到 EAGAIN

6. **hugepage 在什么场景有显著收益？怎么配？**
   - 数据库 / VM / DPDK / 应用显式 mmap
   - `sysctl -w vm.nr_hugepages=N`

7. **Linux 怎么找到某个进程卡在哪个 syscall？**
   - `cat /proc/<pid>/syscall`（返回 syscall 号 + args）
   - `strace -p <pid>`
   - `perf record -e 'syscalls:sys_enter_*' -p <pid>`

8. **cgroup v1 vs v2 对网络带宽的限制区别？**
   - v1：net_cls + tc（间接）
   - v2：无内置网络带宽 cgroup 控制器；靠 eBPF（cgroup/skb 或 tc）或 CNI 实现限速

9. **RDMA 主要 verb：send / recv / read / write，分别对应什么场景？**
   - send/recv：双向，连接 buffer
   - read/write：单向，远端内存直接读写（one-sided）

10. **如果一个 4KB random read 突然变慢 100 倍，你怎么定位？**
    - 第一步：fio 跑同位置，看硬件还是 OS
    - 第二步：检查 page cache 命中率（drop_caches 试试）
    - 第三步：bpftrace tracepoint: block_rq_issue / block_rq_complete 看延迟

## 8. 进一步阅读

### 必读
- Robert Love, *《Linux Kernel Development》* 第 12 章 "虚拟文件系统"
- Brendan Gregg, *《Systems Performance》* 第 2 版 第 9 章 "File Systems"
- Jonathan Corbet, *《Linux Device Drivers》* 第 15 章

### 论文 / 文档
- Andrea Arcangeli, "mmap / page cache" 相关内核邮件/讨论（非正式论文，参考 kernelnewbies 文章）
- Linux kernel documentation: Documentation/filesystems/

### 在线工具
- Brendan Gregg's [Linux Performance](https://www.brendangregg.com/linuxperf.html) 录像
- [kernelnewbies.org](https://kernelnewbies.org/)

---

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | C7 | §3.2 `atomic_t i_count` 加内核版本迁移注释（4.11 改名 i_ref，5.x+ 改 refcount_t） |
| 2026-08-14 | F1 | §3.2 页缓存结构：`radix_tree_root page_tree` → `struct xarray i_pages`（4.20+ 起）；`i_count` 版本史补全（4.11 起 i_count_ref/refcount_t、5.1 起 i_ref） |
| 2026-08-14 | F2 | §4.2 `dirty_ratio` 默认 20 → 30（5.10+ 起）；cgroup v2 网络限速表述修正（v2 无 net_cls/net_prio，网络 QoS 走 eBPF） |
| 2026-08-14 | F3 | §4.3 io_uring 性能表加"量级参考"标注（非精确值）；面试题 io_uring 加速 300-500% → 30-100%+ |
| 2026-08-14 | F4 | RDMA verbs 表述修正；Systems Performance 章节引用修正；brendangregg 链接 http → https |
| 2026-08-14 | F4 | RDMA verbs 表述修正；Systems Performance 章节引用修正；brendangregg 链接 http -> https |
| 2026-08-16 | S1 | 全文补行内脚注（kernel.org VFS 文档 / page cache 文档 / io_uring 官方仓库 / mmap(2) man page / fio 官方）并新增"## 来源"节 |

---

## 来源

- [^kernel-vfs]: Linux Kernel Documentation - The Linux Virtual File System, https://docs.kernel.org/filesystems/vfs.html - VFS 核心数据结构 `struct file / struct inode / struct dentry / struct super_block / struct address_space`；`xarray` 在 4.20+ 替换 `radix_tree`（commit 'lib/radix-tree.c: use xarray'）（访问于 2026-08-16）
- [^page-cache]: Linux Kernel - Page Cache 文档, https://docs.kernel.org/admin-guide/mm-concepts.html - "The Page Cache" 章节；page cache 与 buffer cache 在 2.4 内核合并；`vm.dirty_ratio` 默认值随内核版本变化（5.10+ 默认 30）
- [^io-uring]: io_uring 官方文档, https://github.com/axboe/liburing - Jens Axboe 开发的 Linux 5.1+ 内核异步 IO 框架；共享内存 SQE/CQ 减少 syscall；io_uring vs libaio 性能差异随 workload/硬件不同（30-100%+ 仅为论文典型区间，非固定值）
- [^mmap]: mmap(2) man page, https://www.man7.org/linux/man-pages/man2/mmap.2.html - POSIX mmap 接口；mmap 的优势（少一次 memcpy）和劣势（page fault 不可控、文件大小受 address space 限制）
- [^fio]: fio 官方文档, https://fio.readthedocs.io/ - Flexible I/O Tester；`fio --rw=randread --bs=4k --size=1G` 是衡量磁盘 IOPS 的标准基线测试
- [^systems-perf]: Brendan Gregg, *Systems Performance* (2nd ed., 2020) - 第 9 章 "File Systems" 详细讨论 VFS / page cache / IO stack 性能分析
- [^kernel-newbies]: kernelnewbies.org - Linux 内核变更的非正式 changelog；各版本新特性（4.11 refcount、4.20 xarray、5.1 io_uring、5.10+ dirty_ratio=30）的社区记录
