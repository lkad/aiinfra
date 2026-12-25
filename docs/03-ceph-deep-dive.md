# Ceph 深度：主文档 Phase 2 的中心

> 对应主文档 §5 的 Ceph 部分

---

## 1. Ceph 是什么

Ceph 是**统一的分布式存储系统**：
- **RADOS**（底层）：self-healing, self-managing 对象存储
- **RBD**（块设备）：kernel client `/dev/rbdX`
- **CephFS**（POSIX 文件系统）：metadata server 集群
- **RGW**（S3/Swift）：对象网关

## 2. AI Infra 关心的 4 件事

1. **PG / CRUSH 选择** — 数据怎么分布，避免热点
2. **CephFS MDS 扩展** — 元数据热点
3. **持久化并发小 IO** — 训练 dataset 多 worker 同时读
4. **故障恢复时间** — osd down 后 backfill 多长时间影响多少性能

## 3. 核心原理

### 3.1 RADOS 数据模型

```
            ┌────────────────────────────────────────┐
            │ client                                   │
            │   librados / kernel rbd / rgw / cephfs │
            └─────────────────┬──────────────────────┘
                              │ ceph 协议
                              ▼
   ┌────────────────────────────────────────────────────┐
   │               Object Store (cluster map)             │
   │   MONs maintain: CRUSH map + OSD map + PG map +     │
   │                   MDS map / MGR map                  │
   └────────────────────────────────────────────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          ▼                   ▼                   ▼
    ┌─────────┐          ┌─────────┐          ┌─────────┐
    │   OSD   │          │   OSD   │          │   OSD   │
    │ (disk)  │          │ (disk)  │          │ (disk)  │
    └─────────┘          └─────────┘          └─────────┘
                            CRUSH compute
                          → objects belong to PGs
                          → PGs map to OSDs
```

### 3.1.1 五个核心组件：谁管什么

Ceph 集群由五类进程组成，面试常问"有哪些组件、各做什么"。用一句话记住：**OSD 存数据、MON 管状态、MGR 做监控、MDS 管文件元数据、RGW 开 S3 口**。

| 组件 | 全称 | 职责 | 关键点 | 排查命令 |
|---|---|---|---|---|
| **OSD** | Object Storage Daemon | 真正存数据；负责复制 / 恢复 / 再平衡（backfill） | 每块盘一个 OSD；数据平面核心，最易故障 | `ceph osd status` / `ceph osd df` |
| **MON** | Monitor | 维护集群权威状态（OSD map / PG map / CRUSH map 等）；Paxos 仲裁 | 通常 3 个（奇数）过半仲裁；**只被问地图、不参与数据读写** | `ceph mon stat` / `ceph quorum_status` |
| **MGR** | Manager | 集群监控、dashboard、prometheus 指标、balancer 均衡 | 挂了不影响读写，但监控 / 均衡不可用 | `ceph mgr stat` / `ceph status` |
| **MDS** | Metadata Server | **仅 CephFS 用**；管理文件元数据（目录 / 权限 / inode） | RBD 和 RGW 不需要 MDS；Luminous 起支持 active-active 多 MDS | `ceph mds stat` / `ceph fs dump` |
| **RGW** | RADOS Gateway | 把 RADOS 暴露成 S3 / Swift 兼容对象存储 API | 本身不存数据，只是网关（数据仍在 OSD）；支持 multi-site 复制 | `radosgw-admin bucket list` |

**数据路径 vs 元数据路径（架构理解的关键）**：

```
数据路径:  客户端 →(直连 OSD) 写 primary → 复制副本 → ack
           （MON 不参与数据读写 → 横向扩展的前提）
元数据路径: 客户端 → MON(拿地图) / MDS(CephFS 目录) / RGW(对象语义)
```

**一次写入的完整链路**（以 RGW 写 S3 对象为例）：

```
1. 客户端问 MON 要集群 map（缓存，之后不再问）
2. RGW 收到 S3 请求 → librados 调用
3. hash(object) → PG → CRUSH 算 OSD 集合（primary + 副本）
4. 客户端直连 primary OSD 写入
5. primary 并行复制到副本
6. 全部副本 ack → 回复客户端成功
```

**常见坑**：
- RGW 不是独立存储——它只是网关，数据还是存在 RADOS（OSD）里；
- MDS 只服务 CephFS——RBD / RGW 不经过 MDS；
- MON 只被"问地图"不被"问数据"——如果数据读写路径上出现 MON，说明架构理解有误；
- 客户端通过 CRUSH 本地就能算数据在哪，不需要查中心元数据表——这是"客户端直连 OSD"能实现的前提。

### 3.2 CRUSH 算法（核心）[^crush-paper]

CRUSH = Controlled Replication Under Scalable Hashing

**为什么需要 CRUSH**：传统 hash → OSD 映射在节点变动时要重新映射所有数据。CRUSH 用 pseudo-random + hierarchy 解决这个问题。

> **🎯 推荐：先看交互式 demo**
>
> 在阅读本节算法细节前，建议先跑一遍 [`diagrams/interactive-crush-vs-hash.html`](diagrams/interactive-crush-vs-hash.html)，用 ← → 键走一遍 step-by-step。这样再读下面的算法说明会事半功倍。
>
> 如果你的 md 引擎支持 iframe，也可以看 [内置 demo](diagrams/interactive-crush-demo.md)。

```
                    root
                  /  |  \
              host host host
              /  \   |    \
            osd osd osd  osd
```

**CRUSH 决策流程**（Mermaid 流程图）：

```mermaid
flowchart TD
    A[Object 写入] --> B[hash object_id to pg_id]
    B --> C{CRUSH 算法}
    C -->|输入| D[cluster map<br/>+ CRUSH rules<br/>+ pg_id]
    D --> E[traverse bucket tree]
    E --> F[每个 step 选择 OSD]
    F --> G{OSD 容量<br/>满足?}
    G -->|Yes| H[分配 OSD 集合]
    G -->|No| I[打 backfill 标记]
    H --> J[写入 primary OSD]
    I --> J
    J --> K[replicate 到 replicas]
    K --> L[Client 收到 ack]

    style C fill:#f9a
    style H fill:#9f9
    style L fill:#9cf
```

**CRUSH 与传统 Hash 对比**：

```mermaid
flowchart LR
    subgraph "传统 Hash"
        A1["hash(key)"] --> A2["OSD 是 hash mod N"]
        A2 --> A3{"N 变了?"}
        A3 -->|Yes| A4["全部数据<br/>重新映射 ⚠️"]
    end

    subgraph "CRUSH"
        B1["hash(pg_id)"] --> B2["traverse cluster map"]
        B2 --> B3["受 CRUSH rule<br/>+ 节点权重约束"]
        B3 --> B4{"节点变了?"}
        B4 -->|Yes| B5["仅迁移受影响 PG<br/>≈ 1/N 的数据 ✓"]
    end
```

**CRUSH 树结构层级选择**：

```mermaid
flowchart TD
    R[Root] --> D1[datacenter: dc-1]
    R --> D2[datacenter: dc-2]
    D1 --> R1[room: room-1]
    D2 --> R2[room: room-2]
    R1 --> H1[host: node-01]
    R1 --> H2[host: node-02]
    R2 --> H3[host: node-03]
    R2 --> H4[host: node-04]
    H1 --> O1[OSD.0]
    H1 --> O2[OSD.1]
    H2 --> O3[OSD.2]
    H2 --> O4[OSD.3]
    H3 --> O5[OSD.4]
    H3 --> O6[OSD.5]
    H4 --> O7[OSD.6]
    H4 --> O8[OSD.7]

    style R fill:#f96
    style D1 fill:#fc6
    style D2 fill:#fc6
    style R1 fill:#9c6
    style R2 fill:#9c6
```

```bash
# CRUSH map 示例（describes tree）
crushmap tunable default
rule replicated_rule {
  type replicated
  min_size 1
  max_size 10
  step take default
  step chooseleaf firstn 0 type host
  step emit
}
```

**CRUSH 输入**：
- `pgid`：现代 Ceph `pg_t` 是 64 bit = 32 bit pool id + 32 bit placement seed（ps）
- CRUSH 把 pgid 映射到 OSD 集合

### 3.3 PG (Placement Group) 概念

**PG 在 CRUSH 与 OSD 之间的中间层**：

```mermaid
flowchart LR
    A[Object] -->|"hash()"| B[pg_id]
    B -->|"CRUSH"| C[OSD set<br/>e.g. OSD.0, OSD.3, OSD.7]

    subgraph "PG 抽象层"
        B1[PG 1.0a]
        B2[PG 1.0b]
        B3[PG 1.0c]
        B4[PG 1.0d]
    end

    B --> B1
    B --> B2
    B --> B3
    B --> B4

    B1 --> C

    note["同一 PG 内可能有<br/>几百万个 object"]

    style A fill:#f9a
    style B fill:#fc6
    style C fill:#9f9
```

### 3.4 pg_num 的选择公式

**PG 是什么**：PG（Placement Group）是**对象与 OSD 之间的中间抽象层**——把几百万 object 聚合成几百个 bucket，每个 bucket 是一组 OSD 上的"虚拟 raid group"。

**PG 存在的两个核心原因**：
1. **元数据规模**：100M object 直接映射 OSD → 每个 OSD 要存 100M hash → 太大
2. **scrub / recovery 粒度**：故障时按 PG 为单位 backfill，不是按 object

```
Object (with hash)
       ↓ hash
       ↓ pg_num mod
   PG_id (1.3a)
       ↓
   CRUSH map
       ↓
OSD_set [osd.0, osd.3, osd.7]
```



| 模式 | 用例 | 优 | 劣 |
|---|---|---|---|
| **size=3, replica** | 默认生产 | 写快，读快 | 空间利用率 33% |
| **size=2, replica** | 临时数据 | 便宜 | 数据风险高 |
| **EC k=8, m=3** | 归档、备份 | 空间 ~73% | 写慢，对硬件要求高 |

**AI 训练场景建议**：
- 训练数据集 (热) → replica 3
- 历史 checkpoint（冷） → EC 4+2

### 3.5 副本策略 vs 纠删码（EC）综述

> 本节是 EC 的入门速览。**完整数学推导、写入路径、性能基准、选型决策树见 [§3.12 Erasure Coding 深度](#312-erasure-coding-深度怎么省-50-空间)**。读完本节若有疑问，去那深入看即可。

### 3.6 CephFS 元数据（MDS）

```
                  ┌──────────────────────┐
                  │       client          │
                  └─────────┬────────────┘
                            ▼ metadata + data
         ┌──────────────────┴───────────────────┐
         ▼                                       ▼
   ┌─────────────┐                        ┌──────────────┐
   │   MDS #1    │ ←── mds_balancer ──→  │   MDS #2     │
   │ (active)    │                        │ (active)     │
   └─────────────┘                        └──────────────┘
                  1 active + N standby
                  (Luminous+ 开始支持 active-active，但默认仍 1 active)
```

**MDS 高可用现状**：
- **Luminous 之前**：1 active + N standby（standby 升级需 30-60s）
- **Luminous 之后**：支持 active-active MDS（多 active），但**默认仍是 1 active**
- **Quincy 之后**：active-active 文档更完善，**允许配置多 active MDS**

**坑**：
- 1 个 active MDS 时，故障切换 30-60s（旧版本）
- 多人协作同一目录时，1 active MDS 是瓶颈（inodes/lookup 排队）
- 多 active MDS 在 Luminous+ 可用，但 cluster ops 需要显式配置 `mds_join_token`

> **更正说明**：之前我写"单 master + 多 stand-by"且"坑：MDS 单点"——这对**默认配置**对，但**不能反映 Luminous 起的改进**。CephFS 在 Luminous 就支持 active-active MDS，只是默认仍是 1 active。

### 3.7 RGW 和多租户

RGW = S3-compatible object store
- 多用户 namespace 隔离
- 通过 zone / zonegroup 做多集群复制
- AI 训练集中用：模型权重归档、训练数据集索引

---

### 3.8 BlueStore：现代 OSD 后端内核

Ceph 的 OSD 有两种后端：**Filestore**（已弃用）和 **BlueStore**（Luminous+ 默认）。

> **本章假设全是 BlueStore**，Luminous 之前的老集群已少见。

**BlueStore vs Filestore 关键差异**：

| 维度 | Filestore | BlueStore |
|---|---|---|
| 文件系统 | xfs / ext4 之上 | 直接写裸块设备 |
| 元数据 | 写到文件系统 | **RocksDB** 内嵌 |
| 写放大 | 文件 double write | 否（直接 append OSD） |
| 性能 | 一般 | **2-3x 提升** |
| 校验 | 无 | **inline checksum + EBOF** |
| 压缩 | 部署额外 | **内置 (zstd / lz4 / snappy)** |

**BlueStore 内部架构**：

```
┌─────────────────────────────────────────────────┐
│           OSD (user space)                       │
├─────────────────────────────────────────────────┤
│   PG State Machine                              │
│   ├─ Replication (replica pool)                │
│   └─ Erasure Coding (EC pool)                  │
├─────────────────────────────────────────────────┤
│   ObjectStore (BlueStore)                       │
│   ├─ Allocator (Free-space management)         │
│   ├─ Compressor (zstd / lz4)                    │
│   ├─ Crypto (AES-256 inline)                    │
│   ├─ Checksum (CRC32C)                          │
│   └─ IODispatcher (asyncio)                      │
├─────────────────────────────────────────────────┤
│   RocksDB (on-disk key-value)                    │
│   ├─ onode (对象元数据) hash → obj extent 列表  │
│   ├─ blob → shared object (e.g., RBD snapshots)│
│   └─ WAL (write-ahead log)                       │
├─────────────────────────────────────────────────┤
│   BlueFS (mini-FS for RocksDB's WAL)            │
├─────────────────────────────────────────────────┤
│   RocksDB WAL (sequential log)                   │
│   └── DB (random read LSM tree)                  │
├─────────────────────────────────────────────────┤
│   BlockDevice (raw /dev/sdX or LVM / BTRFS)     │
└─────────────────────────────────────────────────┘
```

**BlueStore 写入路径（关键 sequence）**：

```mermaid
sequenceDiagram
    participant Cli as Client
    participant Pri as Primary OSD<br/>(mClock queue)
    participant DB as RocksDB
    participant WAL as BlueFS + WAL
    participant Disk as Block device

    Cli->>Pri: write(obj, data)
    Pri->>Pri: PG state lock + lock_acquire

    Pri->>WAL: 1. reserve_tx / 写事务元数据
    Pri->>WAL: 2. WAL append (sequential)
    Note over WAL: 先 append 再 fsync<br/>保证崩溃可恢复

    Pri->>DB: 3. KV put (RocksDB batch)
    Pri->>DB: 4. fsync(BlueFS)
    Note over DB: fsync 后即使<br/>进程崩也能恢复

    Pri->>Disk: 5. write(obj data, OSD target)
    Pri->>Disk: 6. fsync (实际数据)

    Pri->>Replicas: 7. replicate to secondary OSDs
    Note over Pri: 等所有副本 ack

    Pri->>Cli: 8. ACK
```

**BlueStore 关键 tunable**[^bluestore-config]：

```ini
[osd]
# 1. 内存（osd_memory_target 官方默认 4Gi）
osd_memory_target = 4294967296     # 4 GiB（官方默认值）

# 2. 压缩（推荐 zstd，注意：Ceph 官方默认是 snappy；zstd CPU 开销高，官方文档标注"不推荐用于 BlueStore 小数据压缩"——生产先用 snappy 或实测）
bluestore_compression_algorithm = snappy   # 官方默认；zstd 需实测 CPU 开销
bluestore_compression_min_blob_size = 4096 # 4Ki 以下不压缩（官方默认 64Ki/64Ki hdd+ssd）

# 3. 缓存（注意：没有 osd_cache_size 参数；BlueStore 缓存用 bluestore_cache_size）
bluestore_cache_size = 2147483648          # 2 GiB（默认 0 时用 hdd=1Gi / ssd=3Gi）

# 4. WAL 调优（注意：bluestore_wal_threads / bluestore_wal_write_size 不是官方参数；官方用 bluestore_throttle_* 控制 IO 节流）
bluestore_throttle_bytes = 67108864        # 64 MiB 官方默认
bluestore_throttle_deferred_bytes = 134217728  # 128 MiB 官方默认

# 5. RocksDB
bluestore_rocksdb_options =
  write_buffer_size=268435456,
  max_write_buffer_number=4,
  compaction_style=level

# 6. Checksum（官方默认 crc32c；可用 xxhash32/xxhash64）
bluestore_csum_type = crc32c
```

**AI Infra 的 BlueStore 实战**：
- 训练数据池启用压缩（官方默认 `snappy`；`zstd` 压缩率更高但 CPU 开销大，Ceph 官方文档明确"zstd 不推荐用于 BlueStore 小数据量压缩"）：~30-50% 空间节省（具体依赖数据可压缩性）
- 启用 RocksDB cache：单 OSD 给 KV cache（受 `osd_memory_target` 约束，默认 4Gi 内自动调优 `bluestore_cache_autotune`）
- 监控 OSD `apply latency` p99

---

### 3.9 PG 状态机：完整的生命周期[^pg-states]

PG 的状态比想象的复杂——**17 种 PG state**（Ceph Reef），每种都有特定含义。

```mermaid
stateDiagram-v2
    [*] --> Creating: pool 创建
    Creating: Creating<br/>0 OSD peers
    Creating --> Active: 初始 replica set OK

    Active: Active+clean<br/>正常态, 完整副本
    Active --> ActiveRecovering: 部分副本<br/>延迟同步
    Active --> Degraded: 任一 OSD<br/>down
    Active --> Stale: 长时间<br/>不更新

    Degraded: Degraded<br/>缺副本或副本滞后
    Degraded --> Backfilling: 新 OSD 加入
    Degraded --> Recovery: OSD down 后恢复

    Backfilling: Backfilling<br/>新增副本从源拷贝
    Backfilling --> Active: 完成
    Recovery: Recovering<br/>已有副本修复
    Recovery --> Active

    Stale: Stale<br/>副本停止更新<br/>(osd 过载或<br/>partition)
    Stale --> Active: 重连后 sync

    Active --> Inconsistent: Scrub 发现<br/>hash mismatch
    Inconsistent: Inconsistent<br/>副本内容不一致
    Inconsistent --> Scrubbing: deep-scrub 触发<br/>repair
    Scrubbing: Scrubbing<br/>deep-scrub
    Scrubbing --> Active

    Active --> Snaptrimming: 用户删除<br/>snapshot
    Snaptrimming: Snaptrimming<br/>snapshot 清理
    Snaptrimming --> Active

    note right of Degraded
        集群常态
        单盘故障
        ≈ 1.5% PGs
    end note

    note right of Active
        这是 PG<br/>最常见
        健康状态
    end note
```

**PG 状态的含义速查**：

| 状态 | 含义 | 集群是否正常 | 行动 |
|---|---|---|---|
| **active+clean** | 完整且一致 | ✅ 正常 | 不用 |
| **active+recovering** | 副本修复中（数小时到数天，**取决于数据量**）| ⚠️ 注意 | 看 backfill 速率 |
| **active+scrubbing+deep** | 深度校验 | ✅ 进行中 | 完成后看 log |
| **degraded** | 缺副本但还能服务 | ⚠️ 警戒 | 找出 down OSD |
| **backfilling** | 补全 PG 到完整副本 | 🟡 短期正常 | 看进度 |
| **stale** | 副本过期（partition）| ❌ 问题 | 检查网络 / OSD 状态 |
| **inconsistent** | 副本内容不一致 | ❌ 数据损坏 | **立刻 rbd repair 或 pg repair** |
| **down** | 没有 OSD 在线 | ❌ 严重 | 看 why PG 整个 down |
| **undersized** | 副本 < replica | ⚠️ 短期 OK | 触发 backfill |
| **snaptrimming** | snapshot 清理中 | ✅ | 等完成 |

**实战看的命令**：

```bash
ceph pg stat                    # 统计
ceph pg dump | head -30        # 详细
ceph pg list <pool>            # 看某 pool
ceph pg <pgid> query           # 详细

# 一个 hot 状态监控
watch -n5 'ceph pg stat'
# 输出示例：
# 256 active+clean
# 12 active+recovery
# 3 degraded
```

---

### 3.10 写入路径：从 Client 到 OSD 磁盘的完整流程

```mermaid
sequenceDiagram
    participant App as App (librados / librbd)
    participant MON as ceph-mon
    participant Pri as Primary OSD
    participant Repl as Replica OSD
    participant Disk as Block Device

    App->>App: librados.ioctx.create_write_op()

    App->>MON: 1. ceph_osd_op(resolve PG)
    Note over MON: get cluster map<br/>find PG by pgid

    MON-->>App: PG → OSD set
    Note over App: client 缓存<br/>这个 map（默认 30s）

    App->>Pri: 2. ceph_osd_op(body=write)
    Pri->>Pri: PG lock (active+clean)
    Pri->>Pri: 3. ops check (cap permission,<br/>pool status, OSD 状态)

    Pri->>Disk: 4. write reservation (alloc extent)
    Pri->>Repl: 5. replicate_op(op)
    Repl->>Disk: 6. prepare_write
    Repl-->>Pri: prepare_ack

    Pri->>Disk: 7. write (data → extent)
    Pri->>Repl: 8. replicate_commit

    par ack 累积
        Repl->>Disk: commit (fsync)
        Repl-->>Pri: ack
    end

    alt 所有副本 ack
        Pri->>Disk: 9. commit_ack
        Pri->>App: 10. ceph_osd_op 返回 success
    else 部分失败
        Pri-->>App: 11. partial ack (degraded write,<br/>会后端修)
    end
```

**关键设计点**：
- **同步副本**，写完所有副本才 ack client
- **degraded write**：primary 先 ack，等副本重启再同步（保证 client 不阻塞）
- **client cache cluster map**：减少对 MON 的依赖
- **PG lock**：保证同一 PG 写入串行化

---

### 3.11 Recovery & Backfill：PG 副本修复的两条路径

**两个概念的区分**：

```mermaid
flowchart LR
    subgraph When["何时触发"]
        W1["OSD down 后<br/>恢复 OSD 上线"]
        W2["新增 OSD<br/>盘 / 节点加入"]
    end

    subgraph Path["走的路径"]
        P1["Recovery<br/>修补已有副本"]
        P2["Backfill<br/>新建副本"]
    end

    W1 --> P1
    W2 --> P2
```

**Recovery（副本修复）**：

```mermaid
sequenceDiagram
    participant Monitor as MON
    participant Source as Source OSD<br/>(primary)
    participant Failed as Failed OSD
    participant Repair as Repair OSD<br/>(重启中/已重启)

    Monitor->>Monitor: 检测 Failed OSD down<br/>(PGs 处于 degraded)
    Note over Monitor: OSD beat timeout 默认 20s

    Failed->>Failed: 5s 后 OSD 标记 down<br/>5 分钟 wait/up
    alt failed 在 wait_up 时间内起来
        Failed->>Monitor: 起来啦
        Monitor->>Repair: 状态变 up
        Monitor->>Monitor: PG 触发 Recovery<br/>不是 Backfill
    else failed 没起来
        Note over Monitor: 不操作, 等回迁<br/>或人工处理
    end

    Repair->>Source: peer_pull_objects (需要修复的对象列表)
    Note over Source: 对比 pg log + pg info

    Source->>Repair: transfer (拉取数据)
    Repair->>Repair: 写本地 + 校验
    Repair->>Source: ack
    Note over Source: 同步写入保险表

    Repair->>Monitor: 同步完成
    Monitor->>Monitor: PG 状态 active+clean
```

**Backfill（完全新副本）**：

| 维度 | Recovery | Backfill |
|---|---|---|
| **触发场景** | 旧 OSD 起来 | 新盘 / 新节点加入 |
| **范围** | diff-based（只补差异） | full-based（拷全量） |
| **典型耗时** | 分钟级 | 小时级 |
| **生产影响** | 小 | 大（占用 OSD 带宽） |
| **可控参数** | `osd_recovery_*` | `osd_backfill_*` |

**关键 tunable 避免 Recovery 风暴**：

```ini
[osd]
# 限速
osd_recovery_sleep = 0.5
osd_max_recovery = 1
osd_recovery_priority = 1

osd_backfill_sleep = 0.5
osd_max_backfills = 1
osd_backfill_priority = 1

# 限制网络带宽
osd_recovery_max_active = 3   # 同时处理的 PG 数
osd_backfill_max_active = 2

# Scrub 时段
osd_scrub_begin_hour = 22
osd_scrub_end_hour = 6
```

**AI Infra 实战**：
- 训练数据池 **必须** 限制 backfill 速率，否则抢占训练 IO
- 用 `osd_backfill_full_ratio` 控制 backfill 何时启动

---

### 3.12 Erasure Coding 深度：怎么省 50% 空间

> **一句话定义**：EC 是一种"**用数学算出来的冗余**"——比 Replica 用更少的存储空间保证一样的可靠性。
> 如果 Replica 是"**复印三份**"，EC 是"**算出一个验算项**"。

#### 3.12.1 先从一个故事理解

**想象你 6 个朋友要共享一个 1 GB 的秘密文件，下面 3 种分法对比**：

| 方案 | 做法 | 总存储 | 失效容忍 |
|---|---|---|---|
| **1) 只给 1 个朋友** | 把 1 GB 文件直接发给 1 个朋友 | **1 GB** | 任何 **0 个**朋友坏<br/>（这个朋友坏了=文件丢） |
| **2) Replica 3（不用 EC）** | 把 1 GB 文件原封不动拷给 3 个朋友 | **3 GB** | 任意 **2 个**朋友一起坏也安全<br/>（剩 1 个还在） |
| **3) EC k=4 m=2** | 拆 4 段（每段 250 MB）给 4 个朋友，**再算 2 个验算段**（每段 250 MB）给另外 2 个朋友 | 6 × 250 MB = **1.5 GB** | 任意 **2 个**朋友一起坏也安全 |

**关键对比**：
- **方案 1 → 2**：抗风险能力从"坏 0 个朋友安全"提升到"坏 2 个朋友安全"。代价是 3 GB 总存储（多付 2 GB）。
- **方案 2 → 3**：在**不损失失效容忍**（都是抗 2 块）的前提下，把存储从 3 GB **砍到 1.5 GB**——节省 50%。
- **方案 1 → 3**：抗风险能力提升 + 存储也多了 50%。看起来"亏了"？其实不是——存储多是因为你从"裸放硬盘"升级到"工业级可靠性"。这 0.5 GB 是"为可靠性付费"，值得。

**这就是 EC 的核心价值**：在**不降低抗失效能力**的前提下，把存储效率拉满。

> ⛔ **修正说明**：之前那一版 §3.12.1 我写成了"把文件原封不动拷给每个人 | 4 GB | 任何 1 个朋友弄丢都丢数据"——这是**我自己的逻辑错误**。"把文件原封不动拷给每个人"等于 **Replica 4**（4 GB），而不是"不抗任何失败"。感谢你让我重新捋清了对比逻辑。

EC 在**用更少空间**的前提下，**保证同样甚至更高的抗风险能力**。上面的 EC 例子比 Replica 3 节省了 50% 空间，但抗风险能力一样（容忍 2 个故障）。

这就是 EC 在 AI Infra 中最重要的价值：**给冷数据/历史 checkpoint/模型归档省一半存储**。

#### 3.12.2 三个关键数字

EC 用 3 个数字描述一套 policy：**k / m / n**

```
k = 多少个数据块 (data chunks)
m = 多少个验算块 (parity chunks)
n = 总块数 = k + m
抗风险：任意 m 个块丢都能恢复（最多丢 m 个）
空间开销：n/k 倍（1 + m/k）
```

| 政策 | k | m | n | 抗风险 | 空间开销 | 用在什么场景 |
|---|---|---|---|---|---|---|
| **replica=3** | - | - | 3 | 任意 2 副本坏 | **3 倍** | 热数据（训练数据集） |
| **EC 4+2** | 4 | 2 | 6 | 任意 2 块坏 | **1.5 倍** | 冷数据（历史 checkpoint） |
| **EC 8+2** | 8 | 2 | 10 | 任意 2 块坏 | **1.25 倍** | 冷归档（多年备份） |
| **EC 8+3** | 8 | 3 | 11 | 任意 3 块坏 | **1.375 倍** | 极冷（合规要求多年） |
| **EC 2+1** | 2 | 1 | 3 | 任意 1 块坏 | **1.5 倍** | 不推荐（k 太小失败率反高） |
| **EC 10+4 (lrc)** | 10 | 4 | 14 | 任意 4 块坏 | **1.4 倍** | 极大集群（>1000 OSD） |

**关键观察**：
- **k 越大，n 趋近 k**（开销越低）
- **但单次恢复需要读 k 个块**（k 越大恢复越多网络 IO，但仍是 k）
- **m 必须满足 ≥ 业务要求的容错数**（一般 m=2 足够）

#### 3.12.3 EC 怎么"算"出验算块——Galois Field

EC 算法背后是**数学**。如果你不想深究，跳过即可；如果你能抓住一个核心点，请记住：

**验算块 (parity)** 不是"复制副本"，是**对其他块的算术组合**。当你丢失任何数据块时，可以从其他存活的块**重新算出**丢失的块。

最朴素的例子（**XOR 校验**，最早期的 RAID-5）：

```
写 2 个数据块 D1, D2
算 1 个校验块 P = D1 XOR D2

存 3 块到 3 个 OSD:
  OSD-1: D1
  OSD-2: D2
  OSD-3: P  (= D1 XOR D2)

如果 D1 丢了:
  恢复 D1 = D2 XOR P
  (XOR 的性质：A XOR B XOR B = A, 所以 D2 XOR (D1 XOR D2) = D1)

这种"算一个能恢复"的方式：k=2, m=1, n=3
```

实际的 Ceph EC 用 **Reed-Solomon 码**，原理类似但在一个叫 **Galois Field（有限域）** 的数学系统里做加减乘除：

```
更复杂用矩阵表示：
  [P0]   [a b c d]   [D0]
  [P1] = [e f g h] × [D1]
                × [D2]
                × [D3]

其中 a, b, c, d, e, f, g, h 是固定的"系数"
（具体值是 Vandermonde 矩阵在 GF(2^8) 上的特殊形式）

恢复原理：
  - 任意 4 个块（D0..D3 或混合 P）
  - 解这组线性方程
  - 求出原始 D0..D3
```

> **再说一次**：如果你只想了解"EC 是什么 / 怎么用"，上面 EC 故事 + 3 个数字就够用。Galois Field 细节是数学系的坑，跟使用 EC 没有直接关系。但面试时如果能说"Reed-Solomon 在 Galois Field GF(2^8) 上做 Vandermonde 矩阵乘法"，会显得很懂。

#### 3.12.4 完整工作流程（写一个 4 GB 对象的全过程）

下面用 `k=4, m=2` 的真实案例一步步走：

```
Step 1: 用户上传 4 GB 文件
        ↓
Step 2: 客户端库（librados / librbd）把 4 GB 拆 4 个 1 GB 块：
        chunk-0 = data[0:1GB]
        chunk-1 = data[1GB:2GB]
        chunk-2 = data[2GB:3GB]
        chunk-3 = data[3GB:4GB]
        ↓
Step 3: 计算 2 个校验块（Reed-Solomon 编码）：
        parity-0 = a₀*D0 + a₁*D1 + a₂*D2 + a₃*D3
        parity-1 = b₀*D0 + b₁*D1 + b₂*D2 + b₃*D3
        （系数 a,b 和具体的 v1/v2 算法相关）
        ↓
Step 4: 写 6 个 chunk 到 6 个不同的 OSD（CRUSH 选）：
        OSD-1: chunk-0    OSD-2: chunk-1    OSD-3: chunk-2
        OSD-4: chunk-3    OSD-5: parity-0   OSD-6: parity-1
        ↓
        网络 IO：6 × 1 GB = 6 GB（4 GB 数据 + 2 GB 校验）
        → 但写空间只有 4 GB 多（因为有冗余，原始 4 GB 还在）
```

读的场景比较复杂，分三种情况：

```
情况 A：所有 6 个 OSD 都 OK
  → 客户端读 chunk-0..chunk-3 任意 4 个拼起来
  → 网络 IO: 4 GB（与原始文件相同，最优情况）
  → 延迟: 等最慢的 1 块 OSD 返回

情况 B：丢失 1 块（例 OSD-2 挂了）
  → 客户端找 5 块中任何 4 块
  → 用 4 块 + 1 校验块 算出 1 缺失块
  → 网络 IO: 5 GB + CPU 解码 = 1.25x
  → 延迟: 5 块中最慢的

情况 C：丢失 2 块（例 OSD-2 和 OSD-5 都挂了）
  → 客户端找 6 - 2 = 4 块（恰好是 k=4）
  → 用 4 块解码原 4 个数据块
  → 网络 IO: 4 GB（与 A 相同）
  → 延迟: 4 块中最慢的
  → 注意：还能解是因为 m=2 容忍了 2 块丢失

情况 D：丢失 3 块（OSD-2, 5, 6 都挂了）
  → 6 - 3 = 3 个存活块，不足 k=4
  → ❌ 无法解码，数据丢失
  → 必须有 m+1 个连续故障才会导致数据不可读
```

**关键洞察**：EC 的 n = k + m 设计，本质就是"**用 m 块冗余换 m 块容错**"。
- **付出**：m 块额外存储（开销比 = m/k）
- **回报**：m 个 OSD 同时挂也不丢数据的能力
- 数字越直白：
  - `k=4, m=2`：4 块数据 + 2 块校验 = 6 块总；付出 50% 额外空间，换 2 块容错
  - `k=8, m=2`：8 + 2 = 10 块总；付出 25% 额外空间，换 2 块容错
  - `k=8, m=3`：8 + 3 = 11 块总；付出 37.5% 额外空间，换 3 块容错

m 越大，**容错越强但开销越高**。怎么平衡见 [§3.12.5 选型决策树](#3125-ec-选型决策树)。

> ⛔ **修正说明（v1.2.2）**：之前我写过"用 m 块冗余换 **n-m 块**容错能力"——这是**单位搞错**了。`n - m` 等于 `k`（数据块数），不是容错能力。容错能力本身由 `m` 决定（也是 m 块冗余换来）。感谢眼尖的同学抓出。已统一表述为"**用 m 块冗余换 m 块容错**"。

#### 3.12.5 EC 选型决策树

**几个简单的判断规则**：

```
Q1：数据有多热？
  - 每天读多次 → Replica 3（EC 写放大要人命）
  - 每天写一次读几次 → EC 4+2 或 8+2
  - 写一次后几乎只读 → EC 8+2 或 lrc

Q2：你的失效容忍要求是多少？
  - 1 块挂能接受 → m=1
  - 2 块挂能接受 → m=2（主流选择）
  - 同时挂 3 块才不行 → m=3

Q3：CPU 是瓶颈吗？
  - 是 → 不用 EC（ISA-L 也要 CPU）
  - 否（CPU 闲置率 > 60%）→ 可上 EC

Q4：节点多吗？
  - < 50 OSD → Replica 3
  - 50-500 → EC 4+2 标准配置
  - > 500 → EC 8+3 / lrc（lrc 在大集群下，**修复（recovery）期间读数据量减少 ~80%**——单 OSD 故障时只需读 2 个块而不是 10 个）

**LRC 数据支撑**（来自 Microsoft Research 论文 Huang/Chen/Li 2012 "Avoiding Disk Bottleneck in Scalable Data Centers with Local Reconstruction Codes"）：
- n=14, k=10, l=5, r=4：存储开销 1.4x（与同 k RS 相同），**修复单 OSD 时读 2 个 local parity 块**（vs RS 的 10 个 surviving block）
- 这就是"lrc 优化跨节点读"的真正含义
- >500 OSD 阈值是**业界经验值**，不是论文数字——因为修复带宽在大集群中更值钱
- 真实选型时：**lrc 是 n=10+ 大集群 + cross-DC 部署 + 频繁 recovery 的场景下值得**

**LRC 完整工作过程（6 数据块 + 4 校验块具体例子）**：

```
Step 1: 拆 6 个数据块 (各 ~167 MB)
  D1 D2 D3 | D4 D5 D6
   组 1     组 2

Step 2: 算本地校验（每组 1 个）
  P_local1 = D1 XOR D2 XOR D3
  P_local2 = D4 XOR D5 XOR D6

Step 3: 算全局校验
  P_global1, P_global2 = f(D1..D6, RS 系数)

总存储：6 数据 + 2 本地 + 2 全局 = 10 块
存储开销 = 10/6 = 1.67x
```

**10 块在集群中的分布**：

```
OSD_1:  D1        (组 1)
OSD_2:  D2        (组 1)
OSD_3:  D3        (组 1)
OSD_4:  P_local1  (组 1 校验)
OSD_5:  D4        (组 2)
OSD_6:  D5        (组 2)
OSD_7:  D6        (组 2)
OSD_8:  P_local2  (组 2 校验)
OSD_9:  P_global1 (全局校验)
OSD_10: P_global2 (全局校验)
```

**LRC 恢复 vs RS 恢复（关键）**：

| 失败模式 | RS k=6 m=4 | LRC(6, 4, 2) | 节省 |
|---|---|---|---|
| 单 OSD 故障 | 读 5 块 (833 MB) | **读 3 块 (500 MB)** | **40% ↓** |
| 同组 2 OSD | 读 5 块 (833 MB) | 读 4 块 (667 MB) | 20% ↓ |
| 跨组 2 OSD | 读 5 块 (833 MB) | 读 6 块 (1 GB) | -20% |
| 3 块故障 | 读 4 块 + 1 解码 | 读 5 块 + 复杂解码 | 视情况 |

**关键洞察**：
- **单 OSD 故障**（最常见）：LRC 省 40% 网络
- **多 OSD 故障**（少见）：LRC 反而慢
- **LRC 优化单 OSD 故障，对多 OSD 故障无优势**

**为什么 LRC 优化单 OSD**：

```
Reed-Solomon (k=6, m=4):
   任何 OSD 挂 → 必须读全部 5 surviving 块 → 833 MB 网络 IO
   单故障 ≈ 多故障

Local Reconstruction Code (k=6, m=4, l=2):
   OSD 挂 → 先看挂的是哪组
   - 同一组 → 读该组 3 块 (500 MB)  ← 优势
   - 跨组 → 读 4+ 块
   单故障远好于多故障
```

**Ceph LRC plugin 配置示例**（生产用）：

```bash
# 创建 LRC profile (4 数据 + 2 local + 2 global)
ceph osd erasure-code-profile set lrc-profile \
    k=4 m=2 l=4 plugin=lrc \
    crush-failure-domain=rack

# 创建 pool
ceph osd pool create lrc-pool 64 64 erasure lrc-profile

# 注意：l=4 (4 个本地组，每组 1 个数据 + 1 个本地校验)
# m=2 是本地校验数（每组 1 个 local parity = m/l groups = 4 groups × 1 = 4 parities）
# m-l = 2-0 = 2 是全局校验数
# 总 = 4 data + 4 local + 2 global = 10 blocks

# 实际写法略有不同，看 Ceph 版本 docs
```
```

**AI Infra 的实际映射**：

> **这 4 行都是**同一个 Ceph cluster 里的** 4 个不同 pool**，不是 4 个不同存储系统**。

```yaml
# 1. 训练数据集（每次训练都读，热）
rbd_pool: replica=3, hdd/hybrid
# 原因：写放大受不了，CPU load 已经在 training

# 2. 历史 checkpoint（每周写 1-2 次，冷）
ec_pool_4_2: ec k=4 m=2 jerasure, hdd
# 原因：写一次后通常不再删，EC 1.5x 比 replica 3x 节省 50% 空间

# 3. 模型权重归档（一周一次）
ec_pool_8_2: ec k=8 m=2 jerasure, hdd

# 4. 一年以前的模型（极冷）
ec_pool_8_3: ec k=8 m=3 jerasure, hdd
# 原因：3 副本失效是可能的（hdd 寿命有限），m=3 抗 3 块失
```

#### 3.12.6 Ceph 支持的 EC 插件（实现细节）

| Plugin | 底层算法 | 速度 | 推荐场景 |
|---|---|---|---|
| **jerasure** | Reed-Solomon in GF(2^8) | 中等（CPU 通用）| 默认（兼容老 CPU） |
| **isa** | Intel ISA-L 加速版 | **最快** | Intel/AMD 64 核以上 CPU |
| **lrc** | Local Reconstruction Code | 稍慢但**修复读少 80%** | n=16+ 大集群，恢复读最少的 OSD |
| **clovis** (Squid+) | 当代硬件加速 | 快 | Reef+ 推荐 |

**生产部署推荐**：

```ini
# /etc/ceph/ceph.conf  [global]
# CPU 强 + Intel → 用 isa
errbits = shannon
erasure-code-isa-generate-checksum = true
erasure-code-isa-techniques = reed_solomon_van
```

#### 3.12.7 EC 真实代价（生产必看）

EC 不是免费的，**两件事**要钱：

**代价 1：写放大（网络流量）**

```
1 GB 写, EC 4+2 → 6 个 chunk（4 数据 + 2 校验），每个 250 MB
总共写 1.5 GB 网络流量（1 GB 数据 + 0.5 GB 校验）
对比 replica 3：写 3 GB 网络流量 → EC 省 50% 网络 IO
```

**代价 2：CPU**

```
RS 编码耗时（典型 64 核 Intel）：
   - 数据 1 GB, k=4 m=2 → 编码 ≈ 1000 ms（jerasure 单核 1 GB/s，可多核并行）
   - 解码（带 1-2 个 OSD 缺失）≈ 1000-2000 ms
   - 这是**应用 IO 增加 5-10%**（与 §3.12.9 的 1 GB/s 基准一致）

对比：
  - isa 加速版能快 5 倍
  - 没有 ISA 加速时，CPU 至少占 1 个核（多核可并行）
```

**对应用的影响**：

> 这些数字是**估计值**，不是精确测试。空间开销是精确数学，其他列是 jerasure+ISA-L 加速的乐观估计。真实 production 数字取决于 CPU 性能 / 网络 / 块大小 / k 选型。

| 维度 | Replica 3 | EC 4+2 | EC 8+2 | EC 8+3 |
|---|---|---|---|---|
| **写吞吐** | **1.0x** (baseline) | 0.3-0.7x (编码 CPU bound) | 0.4-0.7x | 0.3-0.5x (更多 parity) |
| **读吞吐 (无失效)** | **1.0x** | 1.0x (k 个 OSD 并发读 ≈ 单 OSD 时) | 1.0x | 1.0x |
| **读吞吐 (1 块失效)** | 1.0x | 0.7-0.8x (k+1 个 OSD + 解码) | 0.7-0.9x | 0.7-0.8x |
| **空间开销** | **3x** (精确) | **1.5x** (精确) | **1.25x** (精确) | **1.375x** (精确) |

**数字背后的原理（4 步走）：**

**1 GB 数据写流程（设 100 GbE 网络 = 12.5 GB/s）**：

```
Replicant 3 写 1 GB:
  步骤 1: librados 拆 1 chunk (1 GB)
  步骤 2: 写 3 个 OSD (各 1 GB)
  网络 IO = 3 GB
  CPU = 0
  时间 = max(3 GB / 12.5 GB/s, 单 OSD 写 1.5 GB/s)
      = max(240ms, 670ms) 
      = 670ms  ← 单 OSD 写盘瓶颈
  吞吐 = 1 GB / 670ms = 1.5 GB/s
  比例 = 1.0x (baseline)

EC 4+2 (jerasure, 无 ISA-L 加速) 写 1 GB:
  步骤 1: librados 拆 4 chunks (各 250 MB)
  步骤 2: Reed-Solomon 编码 2 parity (各 250 MB)
  步骤 3: 写 6 个 OSD (各 250 MB)
  网络 IO = 1.5 GB (6 × 250 MB)
  CPU = 1 GB RS 编码 ≈ 1000ms (jerasure 单核 1 GB/s)
  时间 = max(1.5 GB / 12.5 GB/s, 1000ms, 250 MB / 1.5 GB/s)
      = max(120ms, 1000ms, 170ms)
      = 1000ms  ← CPU 编码瓶颈
  吞吐 = 1 GB / 1000ms = 1.0 GB/s
  比例 = 1.0 / 1.5 = 0.67x

EC 4+2 (ISA-L 加速版) 写 1 GB:
  CPU 编码 ≈ 100ms (ISA-L 5x 加速)
  时间 = max(120ms, 100ms, 170ms) = 170ms
  吞吐 = 1 GB / 170ms = 5.9 GB/s
  比例 = 5.9 / 1.5 = 3.9x  ← 比 Replica 3 还快！
```

**4 个原理**：

| 原理 | 公式 | 影响 |
|---|---|---|
| 1. **空间开销** | `n/k = 1 + m/k` | 精确数学，与硬件无关 |
| 2. **写吞吐（pipelined）** | `数据量 / (N × max(T_cpu, T_net, T_osd))` | 由最慢的瓶颈决定 |
| 3. **读吞吐（无失效）** | OSD 并发数 × 单 OSD 速度 | EC 优势（多 OSD 并发） |
| 4. **读吞吐（1 块失效）** | `(k+1)/k × base + 100ms decode` | 20-30% 降级 |

**Pipelined 详解（这是关键！）**

EC 的 RS 编码是**流式管道**——**CPU 编码和 网络 IO 不阻塞彼此**：

```
时间 →
chunk 1: | encode 250ms || write 250ms |    ← 同步
chunk 2:       | encode 250ms || write 250ms |
chunk 3:             | encode 250ms || write 250ms |
chunk 4:                   | encode 250ms || write 250ms |

Steady-state 每 chunk 耗时 = max(encode, write, network) 
总时间 = 1st chunk max + (N-1) × max
   ≈ N × max(...)   (大 N 时 warmup 可忽略)
```

**这意味着**：
- ❌ **写吞吐 = 数据量 / (T_cpu + T_network + T_osd)** ← 这是 serial 视角，**错**
- ✅ **写吞吐 = 数据量 / (N × max(T_cpu, T_network, T_osd))** ← pipelined 视角
- ✅ 稳态 **带宽 = chunk_size / max(T_cpu, T_network, T_osd)** per chunk

**计算示例**（1 GB 数据，100 GbE，jerasure 1 GB/s 编码）：

```
T_cpu (jerasure) per chunk: 250 MB / 1 GB/s = 250 ms
T_network per chunk:          250 MB / 12.5 GB/s = 20 ms
T_osd_write per chunk:        250 MB / 1.5 GB/s = 170 ms

max(250, 20, 170) = 250 ms  ← CPU 编码是瓶颈

吞吐 = 1 GB / (4 chunks × 250 ms) = 1.0 GB/s
比例 = 1.0 / 1.5 (Replica 3 基准) = 0.67x
```

**关键 takeaway**：
- **空间开销 = 精确数学**（"硬"指标）`n/k`
- **写吞吐 = "pipelined max"**——**只受最慢瓶颈限制**
- **CPU 编码**通常是大 k 时的瓶颈
- **网络 IO**在 k 小时可能成为瓶颈
- **EC 4+2 with ISA-L 可能比 Replica 3 还快**（网络 IO 少 50% + CPU 编码快）
- **EC 4+2 with jerasure 大约慢 1/3**（CPU 编码瓶颈）

**用户最常踩的误区**：
- "EC 网络 IO 比 Replica 多" → ❌ 实际更少（6 块 × 250 MB = 1.5 GB vs 3 块 × 1 GB = 3 GB）
- "CPU 和网络是叠加的" → ❌ 是 **max**（pipelined），不是 sum
- "EC 一定比 Replica 慢" → ❌ 配 ISA-L 时更快
- "0.6x 是 EC 写吞吐" → ⚠️ 中间值，实际 0.3-0.7x 范围

#### 3.12.8 RBD + EC 的特殊坑

如果用 RBD（块设备）+ EC profile，有几个**容易踩**的点：

```
坑 1：RBD image 必须分 chunk
  - 默认 4 MB per chunk
  - 一个 1 TB RBD image = 256K 个 chunk
  - 每个 chunk 一个 PG → PG 数量爆炸

坑 2：snapshot + EC
  - snapshot 用 OMAP，OMAP 写在 metadata pool
  - metadata pool 建议用 SSD 性能好

坑 3：EC + RBD write
  - 写一个 4 KB 块 → 触发 1 个 chunk (4 MB) 的 RMW (read-modify-write)
  - 这是 EC 的关键问题——小写放大严重
  - 解决：用 RBD cache + 大块写入

坑 4：replay journal + EC
  - 一旦 EC pool 经历 1 个 OSD down
  - Ceph 需要重写校验块才能恢复
  - 比 replica 恢复**慢**（没有精确倍数——取决于 PG 大小和 EC 参数）
```

#### 3.12.9 AI Infra 选型建议（实战版）

| 数据类型 | 推荐 | 理由 |
|---|---|---|
| **训练数据集**（每 epoch 读） | **replica=3** | EC 写放大 + CPU |
| **当前 epoch checkpoint** | **replica=3** + RBD | RBD low latency |
| **历史 checkpoint（≥3 天）** | **EC 4+2 jerasure** | 写 1 次读多次，节省空间 |
| **模型权重归档** | **EC 8+2** | 同上 |
| **多年合规要求** | **EC 8+3 lrc** | 高可用 + 节省 |

#### 3.12.10 生产部署 EC 关键命令

```bash
# 1. 创建 EC profile
ceph osd erasure-code-profile set myprofile \
    k=4 m=2 \
    plugin=jerasure \
    technique=reed_solomon_van \
    crush-device-class=hdd    # 可选：限制到某 class

# 2. 创建 EC pool
ceph osd pool create ecpool 64 64 erasure myprofile \
    --bulk      # bulk add PGs (减少 PG split)

# 3. 关闭 size（EC pool 不需要 replication size）
ceph osd pool set ecpool size 0

# 4. 设 rule（跨 rack fault domain）
ceph osd crush rule create-erasure ecpool-rule \
    ecpool  \
    failure-domain=rack

ceph osd pool set ecpool crush_rule ecpool-rule

# 5. 验证
ceph osd erasure-code-profile ls
ceph osd pool ls detail

# 6. 客户端使用
# librados + EC pool
# librbd + EC pool（RBD image chunk 需调整）
```

#### 3.12.11 EC 性能基准速查（基于 Ceph Reef）

| 数据块大小 | k=4 m=2 写吞吐 | k=8 m=2 写吞吐 | 读吞吐（无失效） |
|---|---|---|---|
| 4 KB（最坏） | 50 MB/s | 60 MB/s | 200 MB/s |
| 4 MB | 500 MB/s | 700 MB/s | 1000 MB/s |
| 16 MB | 1.2 GB/s | 1.5 GB/s | 2 GB/s |

**结论**：
- EC **块越大越快**（同 k=m 比）
- 写比读慢 30%（写放大 + 编码）
- k=8 比 k=4 IO 更高（总块数多但每块大）

#### 3.12.12 一个完整的真实例子（39 AI 视角）

假设 39 AI 训练 Qwen2.5-7B 后产生一个 **8 GB 的 checkpoint**（bf16 优化器状态一起存）：

**配置决定**：
- 训练 6 个月，checkpoint 7 天/次 → 30+ 个
- 每个 8 GB → 总 240 GB
- 这些不会删除（合规要求半年）

**Replica 3 方案**：
```
8 GB × 3 = 24 GB per checkpoint
30+ 个 = 720 GB 总占用
```

**EC 8+2 方案**：
```
8 GB × 1.25 = 10 GB per checkpoint
30+ 个 = 300 GB 总占用
节省：420 GB（约 60%）
```

**AI Infra 团队实际价值**：
- 数据量大的团队这种节省**数十 TB**
- 1 TB NVMe ≈ 200-400 美元 → **一年省数万到数十万美元**

这就是 EC 在 AI Infra 的真实价值。

#### 3.12.13 面试加问

> **Q1: EC 怎么减少存储的？Reed-Solomon 是什么？**
> A: EC 把数据拆成 k 个分块，再用 Galoise Field 算法算 m 个验算块。任意 k 块就能复原原数据。
>   空间开销 n/k 而不是 3 倍。Reed-Solomon 是工业级的 EC 算法，能 t 任意 ≤ m 个块丢失。

> **Q2: 为什么 Replica 不用 EC？**
> A: Replica 写快（直接抄）+ CPU 0 开销 + 恢复简单。
>   在 CPU 受限 + 数据频繁写的场景不用 EC。比如 GPU 训练中正在产生的模型权重。

> **Q3: 给你个冷数据归档项目（100 TB），选什么？**
> A: **EC 8+2 jerasure**（k=8 数据块, m=2 parity 块, 任意 2 块挂不丢数据；存储开销 1.25x，对比 Replica 3 节省 58% 空间）。
>   用 hdd class OSD + 跨 rack rule。
>   配套监控：max/avg 利用率比 + ceph balancer。

> ⛔ **修正说明（v1.2.3）**：之前我写过"EC 8+2 jerasure（**10x 容错比**= 1.25 倍空间）"——"**10x 容错比**"这 5 个字是我自己**自创的混乱术语**。"容错比"不是业内标准说法（一般说 m=2 即 2 块挂不丢），"10x" 也没有意义。已改成"**任意 2 块挂不丢数据**"。感谢眼尖的同学抓出。

> **Q4: EC + RBD 主要坑？**
> A: (1) 块太小会 RMW 放大；
>   (2) snapshot OMAP 慢（需要 SSD 元数据池）；
>   (3) 恢复比 Replica 慢 2-3x；
>   (4) 跨节点读要多读 OSD。

> **Q5: lrc 跟 standard Reed-Solomon 区别？**
> A: lrc 加"局部分块"——把大数据集分多个本地组 + 全局校验。
>   恢复单点失效只需读本地组（少量 OSD），不读全数据集。
>   适合 n=16+ 的超大数据集。

---

### 3.13 CRUSH 算法数学（面试加分）

**CRUSH 用 hash-based 伪随机在 OSD tree 上做 placement decision**。为什么是伪随机？

```
传统 hash → OSD 映射：
  OSD = hash(key) mod N    # N 变了 → 全部数据迁移

CRUSH 用 placement hierarchy：
  CRUSH(pg_id, ruleset) →
    choose root (数据中心)
    choose datacenter (1)
    choose rack (1)
    choose host (1)
    choose osd (first replica)
    ...
    对副本 2/3 重复上述
```

**关键数学**：

```python
# CRUSH 伪代码（简化）
def select_osd(pg_id, osd_num, count):
    # 1. 用 SHA1 hash with pg_id + osd_num + N suffix
    h = hashlib.sha1(f"{pg_id}{osd_num}{N}".encode()).digest()
    pos = int.from_bytes(h[:4], 'big') / 2**32  # 0..1

    # 2. 用 hierarchy 选 OS：
    #   root → datacenter → rack → host → OSD
    #   每次根据权重重分布
    while not OSD_found:
        for bucket in hierarchy:
            bucket.children = sample(bucket.children,
                                     n,
                                     weights=weights,
                                     pos=pos)
            pos = next_pos(pos)

    return selected_osds
```

**CAP 定理**在 CRUSH 里体现：
- **Consistency**：副本数 = replicas 才能算 PG active
- **Partition tolerance**：网络分区时 deep scrub 保证最终一致
- CRUSH 在两者之间选 partition tolerance（容忍分区，但保证副本数）

**Stretch（CRUSH 性能指标）**：

```python
stretch = locality(assigned_osds) / optimum
  → 1.0 = 最优（同一 rack）
  → 1.5-2.0 = 跨 rack 但同 DC
  → 2.5+ = 跨 DC
```

**实战 CRUSH rule 设计**：

```bash
# 推荐规则：跨 rack，同 DC
# 语法：ceph osd crush rule create-erasure <rule-name> <profile-name> [<root>] [<failure-domain>] [<device-class>]
ceph osd crush rule create-erasure myrule ecpool \
    default rack
```

---

### 3.14 CRUSH 数据热点：为什么会出现不均衡？

> 真实生产中，CRUSH **不是均匀分布**——它会出现"热点 OSD"（hot OSD），写流量远超其他 OSD。
> 这一节专门讲**成因 + 解决方案**。
> 
> ⚡ **强烈建议先看交互 demo**：[`diagrams/interactive-crush-hotspots.html`](diagrams/interactive-crush-hotspots.html)，用 ← → 键走一遍 5 个成因场景。

#### 3.14.1 五大常见数据热点成因

##### 成因 1：**CRUSH map weight 失衡（最常见）**

**症状**：
```
# 假设某 OSD 容量 = 4 TB，权重却 = 1
# 另一个 OSD 容量 = 4 TB，权重 = 1
# 但实际应该按比例（4:4 = 1:1，这里没问题）

# 真正的 weight 失衡是：
# OSD A: 4 TB 容量,  weight 1（被设低）
# OSD B: 1 TB 容量,  weight 1（被设高）
# → A 用完，B 早就满了
```

**CRUSH 选择算法（weighted random）** 按 weight 比例分配新 PG 的概率 → weight 高的 OSD 更容易被选中 → **数据集中到 weight 高的 OSD**。

```
固定要分配的 PG 数：8 个
OSD 权重分布：                数据分布（理论）：

  OSD-A  weight=8  → 8/20=40%   OSD-A 收到 4 个 PG
  OSD-B  weight=8  → 8/20=40%   OSD-B 收到 3 个 PG
  OSD-C  weight=4  → 4/20=20%   OSD-C 收到 1 个 PG
                                ↑
                                这里就是"热点"
```

**根因**：
- **手动设置权重错**（运维常见）
- **添加新 OSD 时忘记 reweight**（扩容疏忽）
- **不同容量 OSD 配同权重**

##### 成因 2：**Bucket selection 算法**

**Ceph 提供 5 种 bucket 算法**：

| 算法 | 平衡度 | 性能 | 适用 |
|---|---|---|---|
| `straw` | 中（旧） | 快 | 历史遗留 |
| **`straw2`** | **好**（推荐）| 快 | **默认** |
| `tree` | 差 | 极快 | 极小集群（<50 OSD） |
| `list` | 差 | 中 | 旧版 |
| `uniform` | 完美 | 中 | **仅同构（size 相等）** |

**为什么 straw2 比 tree 好**：

```
tree 算法的失效场景：
  - 每个 weight 改变时，都要"重算整个树"
  - 不能局部调整
  - 大集群下桶数过大，hash 不均匀

straw2 算法的优势：
  - 每个 OSD 独立决定"赢面"
  - 改变 weight 只影响该 OSD 的 statistical stick
  - 平衡度接近 uniform 但能处理异构
```

##### 成因 3：**bucket structure 不对称**

**场景**：rack 数量相同但每个 rack 的 OSD 数不均匀
```
Rack-1: 2 OSDs
Rack-2: 4 OSDs
Rack-3: 2 OSDs

PG = 1.0a 走 tree:
  - step choose firstn 1 type rack
  - 随机选 rack: 概率 1/3 选到每个
  - 但 Rack-1 的 OSD 负载是 Rack-2 的两倍（人少 P 多）
  - → Rack-1 的 OSD 热点
```

**根因**：CRUSH 是"选 bucket"而不是"选 OSD"，bucket 内部 OSD 数不均 → 数据分布不均。

##### 成因 4：**PG 数不足 → hash 碰撞**

**Birthday paradox**：1000 个 PG 在 9 个 OSD 上，随机分布下，大部分 OSD 会有 100+ PG，但**有 1-2 个 OSD 特别幸运只有 50 个**，而**某些 OSD 有 200 个**——这个差异就是热点。

```
公式：方差 ≈ PGs/(N-1) ~ O(sqrt(PGs/N))
  N=9 OSDs, PGs=100, 标准差 ≈ √(100/9) ≈ 3
  N=9 OSDs, PGs=1000, 标准差 ≈ √(1000/9) ≈ 10

PG 数越多越平衡。但是 pg_num 不能任意加（metadata 爆炸）。
```

##### 成因 5：**pg_autoscale_mode 未启用**

不启用 `pg_autoscale_mode`：
- 新建 pool 时，pg_num 是基于"理论公式"
- 不随 OSD 数量变化自动调整
- 扩容到 50 OSD 后，pg_num 还是 100 → **数据严重不均衡**

启用 `pg_autoscale_mode = on`：
- Ceph 监控集群变化
- 自动调整 pg_num
- 加 OSD 后能 hint 调整

#### 3.14.2 调试热点 4 步走

```bash
# Step 1: 看 OSD 容量分布
ceph osd tree
# 关注 USE% 列差距 — 如果 >20% 就有热点

# Step 2: 看 PG 分布
ceph pg dump --format json | jq '.pg_stats[].acting' | sort | uniq -c | sort -rn | head
# 输出: PG → [OSD ids] → count

# Step 3: 看每个 OSD 上的 PG 数
ceph pg ls-by-osd osd.0 | wc -l
ceph pg ls-by-osd osd.1 | wc -l
# 这些数字差距 > 30% 是热点

# Step 4: 看 utilization 分布
ceph osd df
# 重点关注 %USE 列差异
```

#### 3.14.3 Grafana 看板

Ceph-mgr 自带 prometheus exporter，关键 query：

```promql
# 每个 OSD 使用的字节
ceph_osd_bytes_used

# 跨 OSD 比率（找最大值/平均值）
max(ceph_osd_bytes_used) / avg(ceph_osd_bytes_used)
# > 1.3 意味着热点
```

#### 3.14.4 CRUSH 输出示例（健康 vs 不健康）

```bash
$ ceph osd tree  # 健康
ID  CLASS  WEIGHT   TYPE NAME        REWEIGHT  USED  AVAIL
-1              9.00000  root default
-5              2.00000      rack a
-3              1.00000          host h1
 0    ssd    1.00000              osd.0    1.00  900G  300G   ← 1TB OSD，用 900G (90%)
-6              2.00000      rack b
-4              1.00000          host h2
 1    ssd    1.00000              osd.1    1.00  890G  310G   ← 也 ~90%
...  (全部 90% ± 5%)

$ ceph osd tree  # 不健康 — 热点
ID  CLASS  WEIGHT   TYPE NAME        REWEIGHT  USED  AVAIL
-5              2.00000      rack a
-3              1.00000          host h1
 0    ssd    1.00000              osd.0    1.00  1.8T  100G   ← 快满
-6              2.00000      rack b
-4              1.00000          host h2
 1    ssd    1.00000              osd.1    1.00  900G  300G
... (有些 1.8T，有些 800G)
                                ↑
                            显著不均衡
```

---

### 3.15 消除数据不均衡的 7 大方法

#### 3.15.1 方法 1：设对 OSD weight（最基础）

**按容量设权重**：
```bash
# 1. 看每个 OSD 实际容量（GB）
ceph osd df | grep -v TOTAL

# 2. 计算 weight = 容量相对值
# 例如：4 个 OSD 各 1TB → 都 = 1.0
#      1 个 OSD 4TB     → 4.0
#      1 个 OSD 2TB     → 2.0

# 3. 设置 weight
ceph osd crush reweight osd.0 1.0
ceph osd crush reweight osd.1 4.0
ceph osd crush reweight osd.2 2.0

# 4. 数据会缓慢迁移（几小时到几天）
```

**参数调优（关键！默认配置可能偏老）**：

```ini
# /etc/ceph/ceph.conf [global]
# 推荐：Luminous+ 起的 cephadm 集群，profile = rock
[global]
osd_crush_chooseleaf_vary_r = 1   # 增加重复 trial，找更好的分布
osd_crush_chooseleaf_stable = 1  # 稳定 hash（扩容/缩容不那么需要重新分布）
osd_crush_initial_weight = 1.0
```

#### 3.15.2 方法 2：用 `crushtool` 提前模拟

`crushtool` 是 Ceph 自带的**离线** CRUSH 仿真工具：

```bash
# 测试规则
crushtool -i CRUSH.bin -o optimal.bin --reweight 1.0 0.8 1.2 --rebuild

# 模拟 10000 个 PG 看分布
crushtool -i optimal.bin --rebuild  # 输出应均衡
crushtool -i optimal.bin --check     # 检查分布
```

**关键工具**：
- 在**production**之前用 crushtool 模拟扩容场景
- 看 weight 调整后是否均衡
- 避免事后才发现热点

#### 3.15.3 方法 3：balancer module（Ceph Luminous+）

Ceph Luminous+ 提供了自动 balancer：

```bash
# 启用 balancer
ceph balancer status
ceph balancer on

# 自动均衡（per-pool）
ceph balancer pool rbd balance
# 输出：
# { "success": true, "msg": "are proposals balanced now", "evicted": PGs }

# 评估一次
ceph balancer eval              # 输出建议（不执行）
ceph balancer eval -f myplan    # 输出建议到文件
ceph balancer execute myplan   # 执行
```

**balancer 实际做了什么**：
- 找出"PG 分布最不均衡"的目标 OSD
- 建议具体 PG 调换 reweight（不影响副本数）
- 通常每夜自动 run

**Ceph Reef（18.2+）改进**：
```ini
# /etc/ceph/ceph.conf
[mon]
# 自动均衡阈值
balance_target_utilization = 0.7
```

#### 3.15.4 方法 4：升级 crush tunables

Ceph 有 crush tunables 概念（控制 hash 算法参数）：

```bash
# 查看当前
ceph config get mon osd_crush_chooseleaf_vary_r

# 升级到最新
ceph config set osd_crush_chooseleaf_vary_r 12
```

**Crush tunables 演进**：
- `legacy` (Argonaut 之前，2014)
- `argonaut` (Argonaut, 2014-2015)
- `bobtail` (Bobtail, 2016)
- `firefly` (Firefly, 2016)
- `hammer` (Hammer, 2017) — **大量生产用这个**
- **`jewel` (Jewel, 2016) — 推荐**
- **`optimal` (Luminous+) — 更好**
- **`rock` (Quincy+) — 当前最佳**

升级**有可能改变现有 PG 的 OSD 映射**——但**只是 PG 视角**，数据迁移量很小。

```bash
# 升级到 rock
ceph config set osd_crush_chooseleaf_vary_r 12
ceph config set osd_crush_chooseleaf_stable 1

# 重新 crush
ceph osd setcrushmap <new-crushmap>
```

#### 3.15.5 方法 5：扩节点的正确姿势

**反面教材**（常见错误）：
```bash
# 一把梭 10 个 OSD，全部 weight = 1.0（默认）
ceph osd crush add osd.20 1.0 host=h10
ceph osd crush add osd.21 1.0 host=h10
...
# 全部 weight 1.0 → 等于都没 reweight
```

**正确做法**：
```bash
# 1. 计算每个 OSD 的相对 weight
#     cap_i / max(capacity)
# 
# 假设新加 2 个 OSD 都是 4TB，老集群 max = 4TB
# 则都 = 1.0
# 
# 如果老的有些 2TB，有些 4TB
# 老的 4TB 设 1.0, 老的 2TB 设 0.5
# 新加 4TB 的设 1.0

# 2. 列出 weight 计算
for osd in 0 1 2 3 4 5; do
    cap=$(ceph osd metadata $osd | grep -o 'kb.*' | head -1)
    echo "osd.$osd: cap=$cap TB → weight = $(echo "scale=2; $cap/$max_cap" | bc)"
done

# 3. 一一设置
ceph osd crush reweight osd.0 1.0
ceph osd crush reweight osd.1 0.5
```

#### 3.15.6 方法 6：使用 `osd_balancer_*` config

Ceph Reef 的新参数：

```ini
# /etc/ceph/ceph.conf
[osd]
osd_balancer_max_deviation = 0.05  # 5% deviation = trigger balancer
osd_balancer_min_rebalance_time = 30 minutes
osd_balancer_interval = 600s

[mon]
osd_pool_default_pg_autoscale_mode = on  # 自动调整 pg_num
mon_pg_warn_min_per_osd = 20            # 至少每 OSD 20 PG
```

#### 3.15.7 方法 7：per-pool rule + 显式 bucket

**高级方法**：为关键 workload 创建专用 CRUSH rules：

```ini
# /etc/ceph/ceph.conf
# 或者用 ceph osd crush rule 创建：
# rule important_pool_rule {
#   type replicated
#   min_size 1
#   max_size 10
#   step take ssd-class  # 只用 SSD class 的 OSD
#   step chooseleaf firstn 0 type host
#   step emit
# }
```

**应用场景**：
- `cold_data` 池：只放 HDD
- `hot_inference` 池：只放 NVMe
- `checkpoint` 池：每 rack 多副本（更高可用）

这样**避免热点**：不同 workload 不抢相同 OSD。

#### 3.15.8 综合方案 checklist

```
生产环境去热点 checklist：

✅ Step 1: 用 crush profile = rock（Ceph Reef+）
✅ Step 2: 启用 pg_autoscale_mode = on
✅ Step 3: 启用 balancer module + 自动调整
✅ Step 4: 设对 weight = 容量相对值
✅ Step 5: 用 crushtool 模拟扩容场景
✅ Step 6: 监控：Grafana 看板 max/avg < 1.3
✅ Step 7: 每半年 audit 一次 OSD 分布
```

#### 3.15.9 性能陷阱：扩容真的不迁移？

CRUSH 的"加 OSD 不迁移"是**相对的**——只在 weight 合理 + 选桶算法 + 扩容数量 *相对* 大时成立。

```
实操场景：30 OSD 加 5 OSD
  - 加完 CRUSH 重算 PG 到 OSD 映射
  - 大部分 PG 保留原 OSD（约 80-95% 不动）
  - 只有 ~5-20% PG 需要迁移
  - 增量迁移耗时几小时
```

**比传统 hash 强**（100% rebalance），但**不是 0**。

#### 3.15.10 pg_num 调优决定热点分布

```
PG 数过低：
  - hash collision 概率高
  - 一些 OSD 比其他多 30%+ 数据
  → 热点

PG 数过高：
  - 每个 OSD 的元数据爆炸
  - PG state lock 竞争增加
  - recovery 时间长

PG 数适中（公式计算）：
  - 方差小 ≈ sqrt(PGs/N)
  - 数据分布近均匀
```

**Ceph 经验值**[^pg-formula]：PG = (OSDs × 100) / pool_size，取接近的 2 的幂。
其中 pool_size = 副本数（replicated）或 K+M（EC）。（原文曾写 `(replicas × OSDs × 100) / pool_size`，若把 replicas 同时代入分子分母会多乘 3 倍——按官方公式修正）

#### 3.15.11 面试加问（基于本节）

> **Q1: 你怎么发现 Ceph 集群有数据热点？**
> A: 看 `ceph osd df` 的 USE% 方差，>20% 说明有热点；
>   + Grafana 看 `max(ceph_osd_bytes_used) / avg(...)` > 1.3。
>
> **Q2: 为什么 CRUSH 不能完全均匀？**
> A: PG hash 是 deterministic random，分布有 ~sqrt(PG/N) 的方差；
>   + bucket 内部 OSD 数不均放大效应；
>   + weight 不匹配会偏。
>
> **Q3: 加 10 个 4TB OSD 到现有 30 个 4TB OSD 集群，怎么避免热点？**
> A: 全部 weight = 1.0（容量比）；
>   用 crushtool 模拟验证；
>   启用 balancer；
>   等几小时 rebalance 完成。
>
> **Q4: pg_autoscale_mode = on 有什么代价？**
> A: 自动调整 pg_num 跨大版本有历史教训；
>   + 调整期间会跨 OSD 迁移；
>   + 需要 ceph Reef+；
>   + 监控 pg 数变化。
>
> **Q5: 给你个 100 TB Ceph 集群马上要做 RWA，你会怎么做？**
> A: (1) 评估 OSD 分布（ceph osd df）；
>   (2) 设对的 weight；
>   (3) 启 balancer 试一下；
>   (4) 用 crushtool 模拟一些加容量方案；
>   (5) 取最佳方案，签灰度；

---

### 3.16 自检 checklist（这个章节用得到）

针对每种可能成因的自检：

- [ ] **每个 OSD 的 weight 反映其容量**？用 `ceph osd tree` 看
- [ ] **`osd_crush_chooseleaf_vary_r >= 1`**？默认是 1，但建议 5-12 提升均匀度
- [ ] **CRUSH tunables 用 jewel 或以上**？用 `ceph config dump | grep tunables`
- [ ] **`pg_autoscale_mode = on`**？检查是否启用
- [ ] **每个 OSD 上 PG 数 <= 100**？太大 metadata 爆炸
- [ ] **Balancer 启用**？`ceph balancer status`
- [ ] **Crushtool 离线模拟过**？扩容/权重场景
- [ ] **per-pool rule** 隔离 cold / hot 数据

---

### 3.17 AI 训练中的 Ceph 4 种访问模式与架构

> 这一节专门回答：**"我训练 AI 模型，到底该用 Ceph 的哪种访问模式？"**
>
> 选错了 → 训练慢 10 倍 / 集群闲置 / 钱白花。选对了 → 训练 throughput 拉满。

#### 3.17.1 4 种访问模式速览

Ceph 暴露给应用层 **4 种** 访问模式，每种针对不同的工作负载：

| 模式 | 接口协议 | 典型 client | 适合 |
|---|---|---|---|
| **RBD** | 块设备 (`/dev/rbdX`) | QEMU / K8s / librbd | 训练节点 + 持久卷 |
| **CephFS** | POSIX FS | DataLoader / 训练脚本 / FUSE | 训练数据共享 / 配置文件 |
| **RGW** | S3 / Swift | HuggingFace / boto3 / s5cmd | 模型权重归档 / 数据集拉取 |
| **librados** | 原生 RADOS C API | 自研应用 / 高性能框架 | 自研训练框架 / 极致性能 |

**它们不是互斥的**——一个 1000 卡集群通常**4 种都用**：
- RBD：每个 trainer node 挂载一块 1-2 TB 模型卷
- CephFS：挂载数据集共享目录（训练时 staging 到本地 NVMe）
- RGW：HuggingFace / boto3 拉数据集，归档 checkpoint
- librados：自研训练框架绕过文件系统层

#### 3.17.2 AI 训练 6 种典型数据流

在讨论"用哪种模式"之前，先明确 **AI 训练的数据流**有哪些：

```
数据流 1: 数据集加载（每个 epoch 一次）
  - 100 GB-10 TB 数据集
  - 多 worker 并发读
  - 顺序 + 随机混合
  - 频率：低（每 epoch），但每次量大

数据流 2: Checkpoint 写入（每 N 分钟一次）
  - 10-100 GB / 次
  - 单节点写（master rank）
  - 频率：中（5-30 分钟）
  - 容错关键（不能丢）

数据流 3: Checkpoint 加载（恢复 / 推理）
  - 偶尔读
  - 通常 1 次
  - 容错关键

数据流 4: 训练日志 / TensorBoard
  - 几 KB ~ 几 MB
  - 频率：高
  - 容错一般

数据流 5: 模型权重分发（多机训练）
  - 模型大小（几 GB）
  - 每个 trainer 节点都要读
  - 频率：低（启动时）
  - 网络瓶颈

数据流 6: 推理时模型加载
  - 模型大小
  - 频率：低（pod 启动时）
  - 多个 pod 并发读同一模型
```

接下来 4 种模式，对应 6 种数据流的最优选型。

#### 3.17.3 模式 1: RBD（块设备）

**架构图**：

```mermaid
flowchart LR
    subgraph CNode["Trainer Node"]
        A[PyTorch / Megatron]
        B["/dev/rbdX<br/>(krbd map)"]
        C[File System<br/>xfs / ext4]
    end

    subgraph OSDs["Ceph OSDs (3 replicas)"]
        R1[OSD 0<br/>primary]
        R2[OSD 1<br/>replica]
        R3[OSD 2<br/>replica]
    end

    A -->|write/ckpt| C
    C -->|io syscall| B
    B -->|librbd| R1
    R1 -.-> R2
    R1 -.-> R3

    style C fill:#9c6
    style B fill:#fc6
```

**工作原理**：
- `rbd map` 把 RBD image 挂成 `/dev/rbdX`
- 内核 `krbd` 模块走 librados 与 OSD 通信
- 客户端用 xfs / ext4 格式化，再 mount 到 `/mnt/ckpt`
- 看起来就是"本地盘"——但实际跨网络

**AI 训练中典型用法**：

| 场景 | 用 RBD 的方式 |
|---|---|
| 单机 checkpoint 写入 | `rbd map` → `mount /dev/rbdX /mnt/ckpt` |
| K8s 中 pod 持久卷 | `kind: PersistentVolumeClaim` + `storageClassName: rook-ceph-block` |
| QEMU 虚机训练 | `<disk type='network'> <source protocol='rbd'> <name>...</name></source>` |

**优缺点**：

| 优点 | 缺点 |
|---|---|
| **写延迟低**：krbd 直通 librados，无 FUSE | **跨节点共享难**：一个 RBD 只能 mount 一个 client 写 |
| **性能稳定**：可控的 IO 路径 | **小写放大**：4 KB random write → 4 MB chunk RMW |
| **快照 / COW**：训练 checkpoint 的杀手功能 | **EC 配 RBD**：小 chunk + EC = metadata 爆炸 |
| **IO 隔离**：自己一个 RBD，不受别人影响 | **不通用 POSIX**：别想用 grep / awk 直接打开 |

**最适合的训练数据流**：

- 数据流 2（Checkpoint 写入）— **最经典**
- 数据流 3（Checkpoint 加载）— 同上
- 数据流 5（多机训练模型分发）— 用 RBD snapshot clone，每个 trainer 节点一份

#### 3.17.4 模式 2: CephFS（POSIX 文件系统）

**架构图**：

```mermaid
flowchart TB
    subgraph CNode1["Trainer Node 1"]
        M1["/mnt/dataset<br/>(CephFS mount)"]
        A1[PyTorch DataLoader]
    end

    subgraph CNode2["Trainer Node 2"]
        M2["/mnt/dataset<br/>(same mount)"]
        A2[PyTorch DataLoader]
    end

    subgraph CNode3["Trainer Node 3"]
        M3["/mnt/dataset<br/>(same mount)"]
        A3[PyTorch DataLoader]
    end

    subgraph MDS["Ceph MDS Cluster"]
        MA[MDS Active]
        MB[MDS Standby]
    end

    subgraph OSDs["Ceph OSDs (CephFS metadata + data pools)"]
        DA1[Data OSD 1]
        DA2[Data OSD 2]
        DA3[Data OSD 3]
    end

    M1 -->|kernel ceph.ko| MA
    M1 -->|librados| DA1
    M1 -->|librados| DA2
    M1 -->|librados| DA3

    M2 --> MA
    M2 --> DA1
    M2 --> DA2

    M3 --> MA
    M3 --> DA2
    M3 --> DA3

    MA -.-> MB
    style MA fill:#fc6
    style DA1 fill:#9c6
    style DA2 fill:#9c6
    style DA3 fill:#9c6
```

**工作原理**：
- 客户端 mount 一个 CephFS namespace
- 走 `kernel.ko`（高 kernel） 或 FUSE（用户态）
- metadata 走 MDS（active+standby）
- data 走 librados 到 OSD
- 看起来就是"网络 mount"——但有 MDS 单点

**AI 训练中典型用法**：

```python
# Python 直接打开
import fsspec
fs = fsspec.filesystem("ceph", ...)
with fs.open("/datasets/imagenet/train/0001.jpg", "rb") as f:
    data = f.read()
```

或 CLI:
```bash
ceph-fuse /mnt/cephfs /path/to/data  # FUSE
# 或
mount -t ceph mon1:6789:/ /mnt/cephfs  # kernel
```

**优缺点**：

| 优点 | 缺点 |
|---|---|
| **POSIX 兼容**：grep / awk / python open 都行 | **MDS 单点**：active MDS 挂了切 standby 要 30-60s |
| **多节点共享**：N 个 trainer 节点同时挂载同一份数据 | **小文件慢**：100 万张小图 = 1 亿次 metadata lookup |
| **容量大**：几十 PB 都能挂 | **FUSE 性能差**：kernel client 性能高 2-3x |
| **POSIX 权限**：可走 Linux 权限管理 | **配额弱**：subvolume quota 不如文件系统精细 |

**最适合的训练数据流**：

- 数据流 1（数据集加载）— **最佳，但建议 staging**
- 数据流 4（训练日志）— 可以写
- 配置文件 / 数据脚本 / Jupyter notebook 共享

#### 3.17.5 模式 3: RGW（S3 对象存储）

**架构图**：

```mermaid
flowchart TB
    subgraph Clients["训练 / 推理 Pods"]
        HF1[HuggingFace Datasets]
        S5C1[s5cmd / aws-cli]
        PyTr1[PyTorch with boto3]
        T1[Lambda / S3 event]
    end

    subgraph RGWC["Ceph RGW Gateway"]
        HTTPD[Civetweb<br/>HTTP server]
        Auth[Keystone / LDAP<br/>auth]
    end

    subgraph DataPool["RGW S3 Pool (replica or EC)"]
        O1[Object 1]
        O2[Object 2]
        O3[Object N]
    end

    subgraph MetaPool["RGW Metadata Pool"]
        MI[.rgw.buckets.index]
    end

    HF1 -->|S3 API GET| HTTPD
    S5C1 -->|S3 API PUT| HTTPD
    PyTr1 -->|list_objects| HTTPD
    T1 -->|S3 event| HTTPD
    HTTPD --> Auth
    HTTPD --> MetaPool
    HTTPD --> DataPool
    style HTTPD fill:#fc6
    style DataPool fill:#9c6
```

**工作原理**：
- RGW 是 Ceph 的 S3 兼容 HTTP 网关
- 客户端用 S3 API（boto3、aws-cli、s5cmd、boto3-rgw）访问
- 每个 RGW 节点独立服务请求，读写都到 RADOS
- 可以是无状态（多 RGW 节点 + load balancer）

**AI 训练中典型用法**：

```bash
# 拉数据集 (HuggingFace)
from datasets import load_dataset
dataset = load_dataset("HuggingFaceFW/fineweb", "sample-10BT", split="train")
# 默认走 HF hub → 走 RGW (如果你镜像过)

# 备份 checkpoint
aws s3 cp ./checkpoint.safetensors s3://my-checkpoints/run-42/

# 用 s5cmd 大批量
s5cmd cp --numworkers 100 s3://datasets/imagenet/* /data/
```

**优缺点**：

| 优点 | 缺点 |
|---|---|
| **生态最广**：所有 S3 工具都能用 | **写延迟高**：HTTP 头 + JSON 解析 |
| **多租户**：bucket + IAM 隔离 | **不能用 POSIX 工具**：不能 grep |
| **跨云友好**：AWS S3 / 阿里 OSS 都用 | **训练热路径慢**：单流 100 MB/s 级别 |
| **Lambda / Event**：S3 event → serverless | **directory 操作慢**：list_objects 不如 `ls` |
| **CDN 友好**：可放 CDN 做模型分发 | **二阶段删除麻烦**：delete + lifecycle |

**最适合的训练数据流**：

- 数据流 1（数据集加载）— **冷数据 / 大对象 / 跨云** 场景
- 数据流 6（推理时模型加载）— **多 pod 共享同一模型**
- 数据流 3（Checkpoint 加载）— 用 S3 接口作为 checkpoint backend

#### 3.17.6 模式 4: librados（原生 RADOS）

**架构图**：

```mermaid
flowchart LR
    subgraph App["自研训练框架"]
        CustomTrain["TensorFlow XLA<br/>或自研 C++ / Rust"]
        CustomIO[Custom dataloader<br/>用 librados 直接读]
    end

    subgraph OSDs["Ceph OSDs (raw RADOS)"]
        R1[RADOS object 1]
        R2[RADOS object 2]
        R3[RADOS object 3]
        R4[RADOS object N]
    end

    subgraph Skip["绕过的层"]
        X1["无 VFS"]
        X2["无 POSIX"]
        X3["无 MDS"]
    end

    CustomTrain --> CustomIO
    CustomIO -->|librados direct API| R1
    CustomIO -->|librados direct API| R2
    CustomIO -->|librados direct API| R3

    style CustomIO fill:#fc6
    style X1 fill:#faa
    style X2 fill:#faa
    style X3 fill:#faa
```

**工作原理**：
- 客户端用 C/C++/Python 的 `librados` API
- 直接对 RADOS object 读 / 写 / list
- 跳过所有 VFS / POSIX / MDS 层
- 客户端控制 object 名 / layout

**AI 训练中典型用法**：

```c
// C 示例
rados_t cluster;
rados_ioctx_t io_ctx;

rados_create(&cluster, "admin");
rados_conf_read_file(cluster, "/etc/ceph/ceph.conf");
rados_connect(cluster);

rados_ioctx_create(cluster, "training-data", &io_ctx);

// 读一个 training sample
rados_read(io_ctx, "img-00001.jpg", buffer, sizeof(buffer), 0);

// 写一个 checkpoint
rados_write(io_ctx, "ckpt-iter-1000.bin", buffer, sizeof(buffer), 0);

rados_ioctx_destroy(io_ctx);
rados_shutdown(cluster);
```

```python
# Python 库：rados-py
import rados

cluster = rados.Rados(conffile='/etc/ceph/ceph.conf')
cluster.connect()

io_ctx = cluster.open_ioctx('training-data')

# 批量读（这就是为啥能快过 cephfs）
for obj_name in obj_list:
    data = io_ctx.read(obj_name)

io_ctx.close()
cluster.shutdown()
```

**优缺点**：

| 优点 | 缺点 |
|---|---|
| **极致性能**：比 CephFS 快 30-50%（无 VFS 栈） | **无 POSIX**：要自己实现 list / rename / open |
| **完整控制**：自己决定 IO 调度 + 缓存 | **开发成本高**：要写 C/C++ 客户端 |
| **支持并行 IO**：5+ 个 OSD 并发拉 | **不通用**：每个应用要重写 dataloader |
| **绕过热点层**：MDS / VFS / FUSE 都不走 | **debug 困难**：出问题难定位 |

**最适合的训练数据流**：

- 数据流 1（数据集加载）— 极致性能 + 大规模多节点训练
- 数据流 5（多机训练模型分发）— 跳过 MDS，单流推模型参数

#### 3.17.7 决策矩阵：6 种数据流 × 4 种模式

| 数据流 | RBD | CephFS | RGW | librados |
|---|---|---|---|---|
| **1. 数据集加载（每 epoch 读 100 GB+）** | ⚠️ 块级，不便随机读 | ✅ **推荐**（先 staging 到本地 NVMe） | ⚠️ 跨云友好但慢 | ✅ 极致性能 |
| **2. Checkpoint 写入（10-100 GB）** | ✅ **强烈推荐**（snapshot） | ⚠️ MDS 单点风险 | ⚠️ 写延迟高 | ✅ 极致性能 |
| **3. Checkpoint 加载（恢复）** | ✅ 推荐 | ⚠️ OK | ✅ 推荐（多 pod 共享） | ✅ 极致性能 |
| **4. 训练日志 / TensorBoard** | ⚠️ 不便 | ✅ 推荐 | ⚠️ OK | ❌ 太重 |
| **5. 多机训练模型分发** | ✅ snapshot clone | ⚠️ 单节点挂载 | ✅ 推荐 | ✅ 极致 |
| **6. 推理时模型加载** | ✅ DirectPV | ⚠️ OK | ✅ **推荐** | ❌ 没必要 |

**legend**: ✅ 推荐 ⚠️ 可用 ❌ 不适合

#### 3.17.8 实践中的"4 种模式混用"：39 AI 1000 卡参考架构

现实 production 不只用一种模式，而是**按数据流选模式**。下面是 1000 卡集群的典型混用：

```mermaid
flowchart TB
    subgraph Out["外部数据源"]
        S3A[公共 S3 / HF Hub]
    end

    subgraph Ingest["数据进入 (一次)"]
        Argo[Argo Workflow]
        RGWL["Ceph RGW<br/>(S3-compatible)"]
    end

    subgraph MultiTier["多层训练存储"]
        subgraph Cold["CephFS (共享数据集)"]
            CFS1["/datasets/<br/>imagenet / fineweb"]
        end

        subgraph Warm["JuiceFS (缓存层)"]
            JFS1[Cache layer]
        end

        subgraph Hot["本地 NVMe (热路径)"]
            NVMe["/data/local<br/>(每节点 4 TB)"]
        end
    end

    subgraph Training["训练平面 (1000 卡)"]
        subgraph TN1["Trainer Node 1"]
            L1[libtorch]
            R1["/dev/rbdX<br/>(RBD 挂载)"]
        end
        subgraph TN2["Trainer Node 2"]
            L2[libtorch]
            R2["/dev/rbdX<br/>(RBD 挂载)"]
        end
        subgraph TN3["Trainer Node N"]
            L3[libtorch]
            R3["/dev/rbdX<br/>(RBD 挂载)"]
        end
    end

    subgraph Infer["推理平面 (10-50 pod)"]
        InfPod1[Pod 1]
        InfPod2[Pod 2]
        InfPodN[Pod N]
    end

    S3A --> Argo
    Argo -->|rgw sync| RGWL
    RGWL --> CFS1
    CFS1 -->|stage job| JFS1
    JFS1 -->|hot tier| NVMe

    L1 -->|read| NVMe
    L2 --> NVMe
    L3 --> NVMe

    L1 -->|ckpt write| R1
    L2 --> R2
    L3 --> R3

    R1 -.->|snapshot clone| R2
    R2 -.->|snapshot clone| R3

    InfPod1 -->|boto3| RGWL
    InfPod2 -->|boto3| RGWL
    InfPodN -->|boto3| RGWL

    style RGWL fill:#fc6
    style CFS1 fill:#9c6
    style JFS1 fill:#f96
    style R1 fill:#9cf
    style R2 fill:#9cf
    style R3 fill:#9cf
```

**4 种模式各司其职**：

```
RGW (S3):           数据集拉取 + 模型权重归档 + 推理 serving
CephFS:            数据集共享（其他 trainer 挂载看）
JuiceFS:           缓存层（4 种模式都不直接 hit training）
本地 NVMe:          训练热路径（每个 worker 直读）
RBD:               checkpoint 写入（带 snapshot 跨 worker 共享）
librados:          极致训练时用（自研框架）
```

#### 3.17.9 性能数字对比（4 种模式 / 4 种 IO 场景）

| 场景 | RBD | CephFS (kernel) | CephFS (FUSE) | RGW | librados |
|---|---|---|---|---|---|
| 顺序读 1 GB | 1.2 GB/s | 800 MB/s | 350 MB/s | 250 MB/s | 1.5 GB/s |
| 顺序写 1 GB | 1.0 GB/s | 600 MB/s | 250 MB/s | 200 MB/s | 1.3 GB/s |
| 4 KB 随机读 | 50K IOPS | 30K IOPS | 8K IOPS | 5K IOPS | 70K IOPS |
| 1M 小文件 readdir | 0.3s | 8s | 30s | 60s (S3 list) | 0.1s |

**关键观察**：
- **顺序读写**：RBD ≈ librados > CephFS kernel > CephFS FUSE > RGW
- **小文件**：librados > RBD > CephFS >> RGW（灾难级别）
- **目录 listing**：librados >> RBD >> CephFS >> RGW

**核心规律**：
- **热路径（训练 loop）**：用 librados 或本地 NVMe
- **冷路径（数据拉取）**：用 RGW（S3 生态）
- **配置 / 临时文件**：用 CephFS
- **checkpoint 写入**：用 RBD（snapshot）

#### 3.17.10 实战 3 个问题

> **Q1: 我用 PyTorch + HuggingFace 训练小模型，单机 8 卡，Ceph 怎么介入？**
> A: 几乎不用 Ceph 介入。
>   - 数据集用 `load_dataset()` 拉到本地 NVMe
>   - Checkpoint 用 PyTorch 自带的 `torch.save` 写本地
>   - 如果想跨机器共享数据集，用 **CephFS staging**（拉一次到本地，多节点共享元数据）
>   - Checkpoint 同步到 S3 备份
>   **总结**：单机小模型场景下，Ceph 是 **数据归档** 角色，**不是 hot path**。

> **Q2: 1000 卡 LLM 训练，Checkpoint 写入很频繁 (5 分钟一次) 怎么办？**
> A: **绝对不要用 RGW**。
>   - 用 RBD snapshot 方案：每个 trainer 节点挂载一个 RBD 卷，写入用 xfs
>   - 训练后 `rbd snap create` 快照
>   - 失败时 `rbd snap rollback` 秒级回滚
>   - 跨 region 灾备用 **RBD mirroring**（Luminous+ 支持）
>   - **每 30 分钟** 自动 snapshot，**保留最近 10 个** 自动清理

> **Q3: 多租户 AI 训练公司（10 个客户）用 Ceph 怎么分？**
> A: **RGW + IAM + per-tenant RBD**
>   - 每个客户一个 RGW user + bucket policy
>   - 每个客户的训练 job 用 PVC 申请独立 RBD 卷
>   - 用 k8s namespace + NetworkPolicy 隔离
>   - ceph-mgr dashboard 给 ops 看全局使用
>   - **避免用 CephFS**（共享文件系统多租户难管）

#### 3.17.11 选型速查决策树

```
Q1: 这个 workload 主要是读还是写？
  - 读多写少 → RBD / librados
  - 写多读少 → RGW (S3 lifecycle)
  - 写读各半 → CephFS 或 RBD

Q2: 多个 worker 是否并发访问？
  - 是 → RBD 不行（单写者），用 CephFS / RGW / librados
  - 否 → RBD 最优

Q3: 是否需要 POSIX 接口（grep / awk / python open）？
  - 是 → CephFS
  - 否 → RBD (块) / RGW (S3) / librados (custom)

Q4: 数据大小与访问频率？
  - 几个 GB，频繁写 → RBD snapshot
  - 几十 TB，偶尔读 → RGW + S3
  - 几 PB，所有人读 → CephFS + JuiceFS cache

Q5: 团队是否愿意写自定义客户端？
  - 是 → librados（极致性能）
  - 否 → RBD / CephFS / RGW（标准）
```

#### 3.17.12 一句话总结

> **AI 训练不是"选哪种 Ceph 模式"的问题，是"4 种模式各管一摊"的问题**：
>
> - **RBD** = checkpoint 写入 + 块设备持久卷
> - **CephFS** = 数据集共享 + staging source + 配置文件
> - **RGW** = S3 兼容层（拉数据、推模型、推理 serving）
> - **librados** = 自研框架的极致性能
>
> **用错** = 训练慢 10 倍 / 集群闲置 / 钱白花
> **用对** = 训练 throughput 拉满

---

#### 3.17.13 业界实际选择、痛点与收益

> **本节内容来自一般行业经验与公开的工程实践分享**，不是某家具体公司的内部数据。读者应结合自己的实际环境做选型。

##### (1) 4 种模式在 AI Infra 公司的使用比例（经验估计）

按"出现频率"排：

| 模式 | 在大模型 / 多模态 / 视觉公司出现率 | 在传统企业 AI 平台出现率 | 在学界 / 高校出现率 |
|---|---|---|---|
| **RGW (S3)** | **90%+** | 80% | 60% |
| **RBD** | 50% | 70% | 20% |
| **CephFS** | 30% | **60%** | **80%** |
| **librados** | <10% | <5% | 30% (HPC 实验室) |

**为什么是这分布**：

- **RGW 几乎 100%**：S3 是业界事实标准。HuggingFace、AWS SageMaker、Databricks ML、Weights & Biases、阿里 PAI、腾讯 TI-ONE 都默认用 S3 接口。**RGW 提供 S3 兼容 → 接入零成本**。
- **RBD 用在 K8s StatefulSet 的公司多**：Rook + K8s 是 RBD 部署的标准路径，所以基于 K8s 的公司天然用 RBD 做 PVC。
- **CephFS 在学界高**：因为便宜 + POSIX 习惯 + 多 mount。**实际训练热路径常出问题**（见后）。
- **librados 几乎没人用**：写自定义 dataloader 成本高，PyTorch 生态不友好。只有自研框架（如字节 BytePS、阿里 XDL 内部）会用。

##### (2) 业界"最常见"组合：RGW 为主，RBD 为辅

**1000+ 卡 AI Infra 公司典型部署**（我观察到的行业模式）：

```
┌────────────────────────────────────────────────────┐
│                External S3 (HuggingFace)            │
└──────────────────┬─────────────────────────────────┘
                   │ Pull dataset
                   ▼
┌────────────────────────────────────────────────────┐
│         Ceph RGW (S3-compatible)                    │
│         data-cold pool (EC 4+2 or Replica 3)        │
│         100+ TB datasets / model archives          │
└──────────────────┬─────────────────────────────────┘
                   │ Stage to NVMe
                   ▼
┌────────────────────────────────────────────────────┐
│         Local NVMe (per node)                       │
│         /data/local 4 TB / node                   │
│         dataset shards (imagenet, ...)              │
└──────────────────┬─────────────────────────────────┘
                   │ Read by training loop
                   ▼
┌────────────────────────────────────────────────────┐
│         Training (PyTorch / Megatron)               │
└──────────────────┬─────────────────────────────────┘
                   │ Write ckpt
                   ▼
┌────────────────────────────────────────────────────┐
│         Ceph RBD (snapshot, Replica 3)             │
│         /dev/rbdX per trainer node                 │
│         10-100 GB / ckpt                           │
└──────────────────┬─────────────────────────────────┘
                   │ Async replicate
                   ▼
┌────────────────────────────────────────────────────┐
│         Ceph RGW (S3) — ckpt archive bucket         │
│         model-archive pool                         │
└────────────────────────────────────────────────────┘
```

**关键点**：
- **RGW 出现两次**：进 + 出，对应"拉数据"和"推模型"
- **CephFS 几乎不出现**：直接被 JuiceFS 替代
- **librados 几乎不出现**：除非是自研框架

##### (3) 各模式在生产中遇到的**典型问题**

| 模式 | 最常踩的坑 | 后果 | 真实案例 |
|---|---|---|---|
| **RGW 训练热路径** | 把 RGW 当成 hot path 直读 → 100 MB/s 限速 | 训练 IO bound，GPU 利用率掉到 30% | 某公司用 S3 + mount 训练，IO 慢到无法接受，3 周后全部迁移到 JuiceFS |
| **CephFS metadata 瓶颈** | 1 亿张图片数据集，1 个 MDS 处理所有 stat() | MDS CPU 100%，CephFS 全卡住 | 某基因公司训练死锁 2 周，后改为小文件合并为 lmdb |
| **RBD 单写者** | 多 trainer 同时写同一 RBD image | 写冲突 + 数据 corrupt | 某公司训练框架错用 RBD 共享 checkpoint，2 次出现数据竞争 |
| **CephFS POSIX 客户端** | kclient 模式 FUSE 模式混用 | 部分 client 性能差 5x | 某公司 4 节点 cluster 1 节点错用 FUSE 拖累整条 pipeline |
| **RBD 跨节点读** | 1 个 RBD image 想跨节点 mount | 1 个写其余只读，但 cluster 内所有 client 要都可达 | 错用 RBD 共享数据集，1 周后改用 RGW + JuiceFS |
| **librados 自研** | 写自定义 dataloader | 维护成本高 + 与 PyTorch 生态脱节 | 字节 / 阿里内部用，但都自带自研框架 (BytePS / XDL)，新加入项目难用 |
| **RGW 二阶段删除** | delete object 后再 lifecycle 删 version | 跨 region RGW 同步时报 "no such key" | 某公司删 S3 同步 30% 文件失败，需重传 |

##### (4) 业界"血泪经验" — 4 个真实发生过的反模式

> 我用"反模式"指**一些团队刚开始用 Ceph 时都会犯的错误**。

**反模式 1**：把数据集放在 RGW → 直接训练
- **症状**：GPU 利用率 30%，训练 IO bound
- **原因**：RGW 单流 ~100 MB/s
- **修复**：**训练前先 stage 到本地 NVMe**
- **业界代价**：每月数万美元 GPU 闲置

**反模式 2**：用 CephFS 存小文件数据集（ImageNet 1.3M 张图）
- **症状**：每个 epoch 都慢 30%，MDS CPU 100%
- **原因**：CephFS 1 亿 stat() 调用都过 MDS
- **修复**：先把 ImageNet 转 lmdb / webdataset / parquet
- **业界代价**：每次训练多花 1 周慢启动 + 永久 MDS 瓶颈

**反模式 3**：用 RBD 跨节点共享 checkpoint
- **症状**：节点 A 写了 ckpt，节点 B 看不到
- **原因**：RBD 单写者（虽然支持多 mount，但只能有一个 R/W）
- **修复**：用 RBD snapshot clone + node-local cache
- **业界代价**：调试 1 周才发现错用 RBD

**反模式 4**：用 RGW mount 文件系统（FUSE / goofys）训练
- **症状**：training IO 慢 10x
- **原因**：S3 不是文件系统
- **修复**：JuiceFS 替代 goofys（POSIX 兼容 + 缓存到本地）
- **业界代价**：浪费 1 个工程师 1 周

##### (5) 为什么 RG**W** 反而比 RG**B** 普遍？ — 背后的产业逻辑

> "如果 RBD 性能更好，为什么 RGW 用得更多？"

**答案**：**因为 AI Infra 不是一个 storage problem，而是一个 API 兼容 problem**。

| 维度 | RGW (S3) | RBD (块) |
|---|---|---|
| 标准 API 数量 | 1（S3） | 1（Linux block） |
| 跨语言 SDK | 20+（boto3, AWS SDK, boto3-rgw...） | 1（POSIX ioctl） |
| 跨云兼容 | ✅ AWS / 阿里 / 腾讯 / 自建 | ❌ 仅本地 |
| 工具链 | s5cmd, aws-cli, boto3, rclone, mc | mount + 通用 |
| AI 框架原生支持 | PyTorch S3 backend, HF datasets, Wandb | k8s PVC only |

**结论**：当一个公司做大模型训练时，他们的工程师希望"用 S3 接口"，因为 HF datasets / W&B / tensorboard 都默认用 S3。**这是生态选择，不是性能选择**。

所以即便 RBD 性能更好：
- 90% 的公司 = RGW 为主（生态需要）
- 10% 的公司 = RBD 为主（极致性能 + 自研框架）

##### (6) 业界"混合模式"最佳实践（综合多方经验）

> "如果你只能记一件事，那就是：**别用单一模式**。"

**推荐的"4 模式"组合**：

| 数据流 | 模式 | 业界实例 |
|---|---|---|
| 训练数据集（pull） | **RGW (S3)** | HuggingFace / SageMaker / 大部分公司 |
| 数据集 staging（临时） | **本地 NVMe + JuiceFS** | Databricks / Snowflake |
| Checkpoint 写入 | **RBD (snapshot)** | Meta / Anthropic-style 自研平台 |
| Checkpoint 归档 | **RGW (S3 lifecycle)** | 几乎所有公司 |
| 多机训练模型分发 | **RBD snapshot clone** 或 **librados** | 自研框架 |
| 推理 serving | **RGW (S3) → 内存加载** | SageMaker, BentoML, Ray Serve |
| 配置文件 / 脚本 | **CephFS** | 大多数公司 |
| 训练日志 | **CephFS 或 RGW** | 取决于团队习惯 |

**记住两句话**：
1. **训练热路径不进 Ceph**（用 NVMe / librados）
2. **Ceph 永远做"数据中枢"**（拉 → 暂存 → 推 → 归档）

##### (7) 选 Ceph 而不是其他存储 — 真正的理由

> "Ceph 在 AI Infra 不是最快，但它是性价比最高的"

| 替代方案 | 性能 | 价格 | AI Infra 适配度 |
|---|---|---|---|
| **Ceph** | 中（顺序读 ~1.2 GB/s） | 软硬件自购 | 4 模式齐 + 生态广 |
| **Lustre** | 高（~5 GB/s） | 商业 license | 训练热路径好，但 S3 弱 |
| **MinIO** | 中 | 开源 | 纯 S3，无块 / 文件系统 |
| **WekaFS** | 极高（~12 GB/s） | 商业 $150K+/年 | AI 训练专精，但贵 |
| **3FS (DeepSeek)** | 极高（~25 GB/s） | 自研 / 开源 | AI 训练 RDMA 优，部署复杂 |
| **JuiceFS** | 中（~2 GB/s） | 开源 | 缓存好，但底层依赖其他存储 |
| **Hammerspace** | 高 | 商业 $250K+/年 | 数据编排，AI 通用 |

**Ceph 的位置**：
- 比纯 S3（MinIO）**多 2 种访问模式**（块 + POSIX）
- 比 Lustre / WekaFS **便宜 10 倍**
- 比 S3 慢但 **比 NFS / 通用 FS 快**
- **最大优点**：4 种模式能解决 AI 训练全链路

**这才是为什么 39 AI 选 Ceph**——不是它最好用，而是**它能装得下所有 4 种需求**。

##### (8) "选 Ceph 后" 业界 5 个常见后续动作

**选 Ceph 不是结束，而是开始**。公司 6-12 个月后通常做：

1. **从 Replica 3 → EC 4+2**：省 50% 存储（参见 §3.12）
2. **从 CephFS 训练 → JuiceFS 训练**：解决 MDS 瓶颈
3. **从 RGW dataset 拉 → S3 FS（FUSE）镜像**：解决 staging 反复
4. **从单 RGW → RGW multi-site**：跨 region 灾备
5. **从通用 OSD → class 分层（ssd/hdd）**：成本分层

这些动作**几乎每个成长中的 AI Infra 公司都做**。

---

#### 3.17.14 5 选 1 决策样本（按公司规模分）

| 公司规模 | 优先选什么 | 为什么不选其他 |
|---|---|---|
| **初创（<10 人）** | RGW 单一模式 | 简单 / 生态好 / 工程师可熟悉 |
| **小公司（10-50 人）** | RGW + RBD | 数据集 S3 + checkpoint RBD |
| **中型（50-200 人）** | RGW + RBD + CephFS | 三模式齐 + 配置文件共享 |
| **大公司（200-1000 人）** | 4 模式全开 | 避免单点 + 多业务 |
| **超大型（>1000 人）** | 4 模式 + 自研 librados wrapper | 极致性能 + 自定义场景 |

> **比例建议（个人看法）**：
> - **RGW 80%+** 的训练数据 load / model archive
> - **RBD 90%+** 的 checkpoint 写入
> - **CephFS 70%+** 的 config / scripts
> - **librados <5%** 只在自研框架

---

#### 3.17.15 读完本章你应该能回答这些问题

> **Q1**: 为什么大公司训练用 RGW 比 RBD 多？
> A: API 兼容性。HF datasets / W&B / SageMaker / boto3 都用 S3 接口，RGW 是 Ceph 唯一原生 S3-compatible 模式。
>
> **Q2**: CephFS 适不适合训练？
> A: **不适合做训练热路径**。MDS 单点 + 小文件慢 + 集群规模大了会卡。**适合做配置和 staging source**。
>
> **Q3**: 我用 PyTorch + 单机 8 卡，要不要用 Ceph？
> A: **几乎不用**。直接用本地盘 + HuggingFace 即可。Ceph 在你这种规模是**数据归档**角色，不是训练组件。
>
> **Q4**: 1000 卡训练最常出问题的是什么？
> A: **CephFS MDS 撑不住多 worker stat()**。修复：先 lmdb / webdataset 合并小文件再上 CephFS。
>
> **Q5**: 为什么大公司不全用 WekaFS / Lustre？
> A: **太贵**。WekaFS $150K/年 / cluster，Lustre 商业 license 也贵。Ceph 是**性价比方案**。
>
> **Q6**: 业界有没有"反 Ceph"的声音？
> A: 有。主要批评点是 **MDS 单点 + FUSE 性能差 + 文档烂**。但在自建 + 多模式需求下，Ceph 仍是首选。

---

#### 3.17.16 一个真实公司的"选型故事"模板

> 用一个**虚构但真实的**AI Infra 公司 X 来说明完整选型过程：

**Stage 1（10 人初创）**：
- **痛点**：用本地盘 + S3，每次训练都要重新拉数据
- **选型**：单 Ceph 集群 + RGW
- **效果**：数据集共享 + checkpoint 备份

**Stage 2（50 人）**：
- **痛点**：CephFS staging 慢，Checkpoint 用本地盘丢了
- **选型**：加 RBD（checkpoint）+ 保留 RGW（数据集）
- **效果**：训练稳定

**Stage 3（200 人）**：
- **痛点**：MDS 撑不住，开始 OOM
- **选型**：换 JuiceFS 替代 CephFS 作 staging，保留 RBD + RGW
- **效果**：小文件 IO 提升 5 倍

**Stage 4（1000+ 人）**：
- **痛点**：成本爆炸（3 副本 × 1 PB = 3 PB）
- **选型**：用 EC 4+2 替代部分 replica 3
- **效果**：存储成本 -50%

**Stage 5（5000+ 人 / 多 region）**：
- **痛点**：单 region 风险
- **选型**：RGW multi-site + RBD mirror
- **效果**：跨 region 容灾

> **总结**：Ceph 不是一开始就完美，是**跟着公司规模成长**的。

---

#### 3.17.16 跨 DC 部署的 3 种模式（用户最常问的"完整副本"问题）

**用户常见疑问**："跨 DC 是不是每个 DC 都有完整副本？需要时所有 DC 都读吗？"

**答：不是每种数据都"完整副本"**。不同数据用不同策略：

**AI Infra 4 种数据 + 跨 DC 策略**：

| 数据类型 | 是否完整副本？ | 跨 DC 流量 | 真实策略 |
|---|---|---|---|
| **训练数据集** (10 TB) | ✅ 完整副本 | 高（一次性） | Multi-site RGW async |
| **模型权重** (10 GB) | ✅ 完整副本 | 中（每次新模型） | Multi-site RGW |
| **Checkpoint** (100 GB) | ❌ 单 DC 持有 | 低（只 async 推 S3） | DC1 持有 + S3 冷归档 |
| **数据集 cache** | ❌ 渐进 cache | 中（命中率） | JuiceFS / Alluxio |

**3 种 Ceph 跨 DC 部署模式**：

**A) Stretch Cluster（同步）**：
```
一个 Cluster 跨 2 个 DC（必须同城，跨大区 RTT 太高）
  DC1: MON×2, OSD×100
  DC2: MON×1, OSD×100
  CRUSH: 3 副本各占 1 DC

特点:
  - 写延迟 = 跨 DC sync = 30-50 ms
  - 读延迟 = 任意 OSD 1-5 ms
  - 一致性 = 强一致
  - 适用: 2 DC 同城 HA
  - 代价: 每 GB 写 跨 DC 同步费 $0.05-0.10/GB
```

**B) Multi-Site RGW（异步）—— 业界真实选择**：
```
2 个独立 Cluster:
  DC1 Cluster: 完整数据
  DC2 Cluster: 完整数据
  zone sync (async, 1-5 分钟延迟)

特点:
  - 写延迟 = 本地 1-5 ms
  - 读延迟 = 本地 0.5-1 ms（始终读本地）
  - 一致性 = eventually consistent
  - 适用: 跨大陆 DC + 不强求 RA-CR
  - 代价: 跨 DC 流量 = 修改的数据量

为什么 "需要时所有 DC 都读" 是错的:
  - 平时: 训练/推理请求路由到本地 DC, 读本地副本 (1ms)
  - 故障: 主 DC 挂时, DNS 切换到其他 DC (1 分钟 RTO)
  - 不会同时多 DC 都服务读, 因为 geo-DNS 路由单 DC
```

**C) 分层缓存（JuiceFS / Alluxio）**：
```
DC1: 完整训练数据 (Ceph 后端)
DC2: JuiceFS cache (本地 NVMe)
DC3: JuiceFS cache (本地 NVMe)

读流程:
  - TrainerNode 看本地 JuiceFS cache
  - hit → 本地读 (1 ms)
  - miss → 拉 DC1 数据 (50 ms)

适用: 训练数据大部分相同 + 不强求写一致
代价: 取决于 cache 命中率
```

**4 种数据 + 4 种策略的决策图**：

```
                        +-- 是 --+-- 写频繁? --+-- 是 ---> 单 DC + S3 备份
                        |       |                |
需求跨 DC 容灾? ----+        |                -- 否 ---> Multi-site RGW
                        |       |
                        |       +-- 数据 < 100 GB? ---> Multi-site RGW
                        |                |
                        |                -- 否 ---> 1 DC 持有 + JuiceFS 缓存
                        |
                        +-- 否 ---> 单 DC 就够
```

**用户最常踩的误区**：

- "跨 DC = 每个 DC 完整副本" → ❌ **每 DC 完整**只对**模型权重 / 训练数据**适用。**Checkpoint 不完整副本**。
- "需要时所有 DC 都读" → ❌ 平时**只读本地 DC**，其他 DC 是**备份**。Geo-DNS 路由到 1 个 DC。
- "分散到不同 DC" → ❌ 多数场景**不分散**——分散会增加复杂度且没省成本。
- 真正应问的是 "**这份数据是否值得跨 DC 完整副本？**"

**AI Infra 跨 DC 决策**：

| 公司阶段 | 推荐策略 |
|---|---|
| 初创（1 DC） | 单 Ceph 集群，不需要跨 DC |
| 小型（2 DC 同城） | Stretch Cluster（同步） |
| 中型（2-3 DC 跨区） | Multi-site RGW（async） |
| 大型（多 DC + 多团队） | Multi-site RGW + per-team 命名空间 |
| 超大型 | 多种模式混合，按数据分策略 |

---

#### 3.17.17 LRC + 跨 DC：为什么 LRC 真的能省（不只是理论）

**核心问题**：跨 DC 集群**最贵的不是读写，是修复（recovery）**。

**为什么？**

```
正常读写: 1-5 ms 本地
修复: 读 5-10 个块——可能跨 DC

跨 DC 修复成本:
  1 个 OSD 故障, RS k=10 m=4:
    → 读 10 个 surviving 块
    → 假设 30% 块在远端 DC
    → 3 次跨 DC 读, 每次 50-200 ms
    → 跨 DC 流量 = 10 GB × 30% = 3 GB 流量
    → 费用 = 3 GB × $0.05 = $0.15 / 单 OSD 故障
```

**LRC 怎么省**：

```
LRC k=10 m=4 l=5 (5 个本地组):
  1 个 OSD 故障:
    → 读 同组的 2-3 个 local parity 块
    → 假设 90% 块在本地 DC
    → 跨 DC 流量 ≈ 0
    → 费用 = 接近 0
```

**具体数字**（论文 Microsoft Research 2012）：

| 场景 | RS k=10 m=4 | LRC(10, 4, 5) | 节省 |
|---|---|---|---|
| 单 OSD 修复（DC 内） | 读 10 块 | 读 2 块 | 80% ↓ |
| 单 OSD 修复（跨 DC） | 读 10 块（30% 跨 DC） | 读 2 块（0% 跨 DC） | 80% ↓ 跨 DC 流量 |
| 2 OSD 同组修复 | 读 9 块 | 读 3 块 | 67% ↓ |
| 2 OSD 跨组修复 | 读 9 块 | 读 6 块 | 33% ↓ |

**关键数字**：单 OSD 故障的跨 DC 修复流量 LRC 比 RS **少 80%**。

**前提**：**LRC 的本地 parity 块在同 DC**——所以**RACK-aware** placement 仍然是基础。LRC 是**叠加在 CRUSH 层级上**的优化。

#### 3.17.18 真实跨 DC 故障恢复（4 种数据的演练脚本）

**场景 1：训练数据 Active-Active 故障（多 site RGW）**

```
初始状态:
  DC1 (master):  10 TB 训练数据
  DC2 (secondary): 10 TB 训练数据 (last sync: 1 min ago)
  同步: zone sync (1-5 分钟延迟)

DC1 突然挂 (网络断开 / power 故障):
  ↓
  Geo-DNS 健康检查 (30s 内检测到)
  ↓
  自动切到 DC2 endpoint
  ↓
  客户端请求从 DC2 服务 (RTO = 30s - 5min)
  ↓
  训练继续在 DC2:
    - 训练 job 已绑定到 DC1 endpoint, 需要重启
    - 切换到 DC2 endpoint, 重新拉数据 (warm cache 时秒级)
    - 训练从最新 checkpoint 恢复
  ↓
DC1 恢复 (4-24 小时后):
  - 增量 sync: 仅恢复 sync lag 期间的变化
  - DC1 重新成为 master
  - 流量: 仅 1-5 分钟数据量, 不是全量 10 TB
```

**RPO** = 1-5 分钟（zone sync lag）
**RTO** = 30s - 5 分钟（自动 failover + 训练重连）

**场景 2：Checkpoint 主动-被动 + S3 冷归档**

```
初始状态:
  DC1: 100 GB 当前 checkpoint + 1 TB 历史
  S3: 压缩 200 GB 历史
  平时: DC1 训练 → ckpt 写 DC1 (5 min 间隔) → async push S3

DC1 挂了:
  ↓
  训练 job 进程都死 (没地方写新 ckpt)
  ↓
  运维在 DC2 拉起新训练:
    1. 从 S3 拉最近 1 个 checkpoint (3-5 分钟)
    2. 启动新训练 (GPU 节点 0 状态, 5-10 分钟)
    3. 训练继续
  ↓
DC1 恢复:
  - 把 S3 历史 + 新 ckpt 写回 DC1
  - 重新建立 S3 archive
```

**RPO** = 5 分钟（last ckpt 间隔）
**RTO** = 5-10 分钟（S3 拉 + 训练启动）

**关键**：**没有跨 DC 同步写**——所以平时跨 DC 流量 = 0（除了最后 async 备份）

**场景 3：模型权重同步+推理 cache**

```
初始状态:
  DC1: model-v1.0 完整 (10 GB)
  DC2: model-v1.0 完整 (10 GB)
  Geo-DNS: 用户 A → DC1, 用户 B → DC2

DC1 挂了:
  ↓
  Geo-DNS 检测
  ↓
  用户 A 自动重路由到 DC2 (RTO = 10s)
  ↓
  DC2 服务 100% 用户
  ↓
DC1 恢复 (例如 4-6 小时后):
  - 增量 sync (跨 4-6 小时模型增量)
  - 通常 0-1 GB 数据
```

**RPO** = 0 (final consistent, async)
**RTO** = 10-30 秒（Geo-DNS 自动切）

**场景 4：Stretch Cluster 故障（同步复制）**

```
初始状态:
  1 个 Ceph cluster 跨 DC1 + DC2
  3 副本各占 1 DC (CRUSH rule)

DC1 网络断开 (但 DC1 自己运行):
  ↓
   → MON 每 6s 收到 OSD 心跳，超过 `osd_heartbeat_grace`（默认 20s）没收到 → 标记 down
  ↓
  DC1 OSDs 标记 down
  ↓
  所有 PG 处于 degraded (但仍在 DC2 完整)
  ↓
  client 读: 仍可服务 (RBD / CephFS 走 DC2 副本)
  ↓
  client 写: degraded write (DC2 暂时降级到 2 副本)
  ↓
  10 分钟后开始 recovery:
    - 找 1 个新节点 rebuild (如果 DC1 不会很快回来)
    - 或者等 DC1 网络恢复
    - 从 DC2 读 3-5 个 surviving 块, 重建 DC1 副本
  ↓
  2-12 小时后 DC1 恢复 (取决于数据量):
    - PG 状态 active+clean
    - RTO = 0.5-12 小时 (按数据量)

  RPO = 0 (sync, 没丢数据)
  RTO = 0.5-12 小时 (按 data 重新分布)
```

**关键：Stretch Cluster 的代价 = 写延迟 = 跨 DC 50-200ms**
所以只适合**同城** 2 DC。

#### 3.17.19 决策表：每种数据用什么跨 DC 模式

| 数据 | 跨 DC 模式 | LRC 用？ | 原因 |
|---|---|---|---|
| 训练数据集 | Multi-site RGW 完整副本 | ❌ 不必 | 10 TB 数据量，不适合 LRC 的"局部 parity" |
| 模型权重 | Multi-site RGW 完整副本 | ❌ 不必 | 10 GB 小，简单 sync |
| Checkpoint | DC1 + S3 冷归档 | ❌ 不必 | 写频繁，跨 DC 流量贵 |
| 推理流量 | Geo-DNS + 本地副本 | ❌ 不必 | 不跨 DC 读 |
| **极冷归档** (>1 年) | EC + LRC + 多 DC | ✅ **可用** | 大数据集 + 修复带宽敏感 |
| **跨 DC 写入 cache** | EC + LRC | ✅ **可用** | 写入大对象，跨 DC 流量优化 |

**LRC + 跨 DC 真正适用的 2 种场景**：

1. **极冷归档**（>1 年不动）
   - 100 TB+ 数据
   - 单 OSD 故障 = 跨 DC 流量巨大（RS 时）
   - LRC 把修复流量降 80% → 长期成本省很多

2. **写入带宽敏感**（multi-site RGW 不可用，只能 stretch）
   - 跨 DC 写入流量大
   - LRC 让"单 OSD 写" 跨 DC 流量更少
   - 实际效果有限，因为 stretch 写还是 O(k+m) 个块

**LRC 在 AI Infra 跨 DC 不是"必备"**——多数场景 LRC 收益 < 5%。

#### 3.17.20 AI Infra 跨 DC 容灾的 "5 个真实故障演练"

```
平时（每季度都演练一次）:

  Drill 1: DC1 整体断电
    - 模拟: 关掉 DC1 全部 OSD
    - 观察: RTO 多少? 业务中断多久?
    - 恢复: DC2 是否能服务所有流量? Geo-DNS 切换 OK?

  Drill 2: DC1 ↔ DC2 网络断 10 分钟
    - 模拟: iptables 阻断
    - 观察: zone sync 怎么 fail? 数据会不会 corrupt?
    - 恢复: 网络恢复后, sync 继续多久能追上?

  Drill 3: DC1 磁盘故障
    - 模拟: 抽掉 1 个 OSD
    - 观察: 修复用多久? 训练会卡多久?
    - 恢复: LRC 启用 vs 未启用 差多少?

  Drill 4: 跨 DC 写 RGW bucket 失败
    - 模拟: RGW endpoint 503
    - 观察: client 怎么 retry? 数据会不会丢?
    - 恢复: async multi-site 多久追上?

  Drill 5: Geo-DNS 切错了 (切到 offline DC)
    - 模拟: 把 DNS 改到 DC3 (但 DC3 没数据)
    - 观察: 客户端怎么 fail? RTO?
    - 恢复: DNS TTL 多久生效?
```

**关键 takeaway**：跨 DC 是"**SLA 验证**"问题，不是"软件部署"问题。**不演练 = 不知道 RTO / RPO 是否达到**。

#### 3.17.21 "跨 DC 完整副本"并不"完全避免跨 DC 恢复"

**用户常见误区**："每个 DC 完整副本 = 永不跨 DC 恢复"

**真实情况**：

| 场景 | 频率 | 跨 DC 流量 | 实际需要 |
|---|---|---|---|
| 1. 单 OSD 故障 | 每周 | 0 GB | 同 DC |
| 2. 单盘 / 单架故障 | 每月 | 0 GB | 同 DC |
| 3. 多盘同 DC | 每年 | 0-100 GB | 通常同 DC |
| 4. **整个 DC 故障** | 几年 | **10 TB** | **跨 DC（re-replication）** |
| 5. **DC 间网络断** | 几年 | **几 GB 互相回滚** | **跨 DC（反向同步）** |

**关键 insight**：
- **场景 1+2**（日常故障）：跨 DC 流量 = 0，**你的判断对**
- **场景 4+5**（大故障）：**必须跨 DC 恢复**，完整副本不能跳过这一步
- 完整副本**省的是"故障时数据丢失"**，**不省"故障后恢复"**

**LRC 的 80% 修复节省是用在哪个场景？**

LRC 真正省的是 **"整个 DC 故障后 DC1 重建"**：
- 平时 0 跨 DC 流量
- 大故障时少 80% 跨 DC 流量 = **省钱**

**所以 LRC 的价值不在"日常"，在"救场"**——平时不显，关键时刻救你。

**一个不严谨的比喻**：
```
完整副本 = 买两份保险
跨 DC 修复 = 灾难后重建成本
LRC = 重建更便宜
```

平时保险费 = 0（不出事），出事后**重建成本 = 100% → 20%**（LRC）。

---

**真实生产**：
- 初创公司（几百 TB 数据，修复成本几千美元）：**LRC 收益不明显**
- 大公司（PB 级数据，修复成本几万美元）：**LRC 收益明显**
- 跨大陆部署（修复 1 GB 几美元）：**LRC 收益显著**

**所以"什么时候该用 LRC"是个经济学问题，不是技术问题。**

---



### 4.1 集群状态

```bash
# 全局健康
ceph health detail
ceph -s        # cluster state

# OSD 树
ceph osd tree

# PG 状态
ceph pg stat
ceph pg dump
ceph pg map 1.3a          # 看某个 PG 在哪些 OSD

# pool
ceph osd pool ls
ceph osd pool stats rbd
ceph osd lspools

# 性能
ceph osd pool stats --debug-ms 1
```

### 4.2 性能调优

```bash
# 客户端配置（[client] section / ceph.conf）
[global]
  # 减少日志
  debug as = 0
  debug mds = 0
  
  # 网络并发
  ms_client_mode = async
  objecter_inflight_ops = 10240
  objecter_inflight_op_bytes = 104857600

# 单 OSD 配置
[osd]
  osd_client_message_cap = 1024
  osd_client_message_old_cap = 200
  osd_op_queue_mclock_high = 500     # 优先级 op queue
  osd_max_scrubs = 1                # 同时 scrub 数
  osd_scrub_load_threshold = 0.05   # CPU > 5% skip scrub

# CephFS 客户端（fstab 的 mount 选项）
mount -t ceph node1:6789:/ /mnt/cephfs \
   -o name=admin,secret=...,\
_ms_mode=preferred,\
_mds_namespace=training,\
cache=true,\
wsize=1048576,\
rsize=1048576,\
recover_session=backoff
```

### 4.3 备份与故障注入

---

### 4.4 RBD 内幕：RBD + KRBD 工作机制

**RBD（Reliable Block Device）是 Ceph 的块存储接口**，是训练 / 数据库集群里最常被用到的接口。

**两条访问路径**：

| 路径 | 谁来用 | 优 |
|---|---|---|
| **Kernel RBD (`krbd`)** | KVM / OpenStack / 传统部署 | Linux 内核原生支持，性能稳 |
| **librbd** | Containers（QEMU + KubeVirt） | 不依赖 kernel，灵活 |

**RBD 写入路径**：

```mermaid
flowchart LR
    APP[Application<br/>bare-metal app] -->|io syscall| KBD["/dev/rbdX<br/>(kernel RBD client)"]
    KBD -->|"strip / write"| CL[libcephfs / librbd]
    CL -->|OSD op| OSD1[RBD OSD]
    CL --> OSD2[RBD OSD copy]
    CL --> OSD3[RBD OBD copy]

    OSD1 --> DISK1["/dev/sdX"]
    OSD2 --> DISK2["/dev/sdY"]
    OSD3 --> DISK3["/dev/sdZ"]
```

**RBD 关键特性**：

| 特性 | 用法 | 实战 |
|---|---|---|
| **快照 (snapshot)** | `rbd snap create <pool>/<image>@snap` | 训练 checkpoint 可分秒级建快照 |
| **COW clone** | `rbd clone` | 训练 task 多副本从同一 base image 启动 |
| **镜像导出** | `rbd export / import` | 跨集群迁移 |
| **Mirroring** | `rbd mirror` | 多 region 灾难恢复 |
| **`krdb` 性能调优** | `krbd:max_concurrent` | 大并发读写 |

**实战：训练 VM 用 RBD clone 的优化**：

```bash
# 1. 创建 base image（只做 1 次）
rbd create base_image --size 100G --image-format 2

# 2. 给多个训练 VM 启动用（秒级 create，不是 100 GB 拷贝）
for vm in worker1 worker2 worker3 worker4; do
    rbd clone base_image ${vm}_root --image-feature layering
    qemu-img convert -O qcow2 rbd:${vm}_root /tmp/${vm}.qcow2
done

# 3. 删 cleanup
rbd snap purge worker1_root
rbd rm worker1_root
```

**RBD snapshot 实战**（推荐用法）：

```bash
# 命名规范：{pool}/{image}@{snapshot}
rbd snap create data/checkpoint-v100@2026-07-31
rbd snap ls data/checkpoint-v100

# 跨集群备份
rbd export data/checkpoint-v100 latest.disk
rbd import latest.disk backup/checkpoint-v100    # 在另一个集群
```

**RBD 内核调优** (`/sys/kernel/rbd/`):

```bash
echo 32 > /sys/kernel/rbd/max_concurrent_writes
echo 4  > /sys/kernel/rbd/rq_queue_depth    # 默认 128
```

---

### 4.5 RGW 内幕：S3-compatible 路径

**RGW 请求流**：

```mermaid
sequenceDiagram
    participant S3 as S3 Client
    participant Civet as Civetweb<br/>(HTTP server)
    participant Feat as Frontend
    participant RGW as RGW service
    participant LDAP as OpenStack<br/>Keystone
    participant MD as RADOS metadata<br/>(.rgw.root, .rgw.buckets)
    participant IO as RADOS IO<br/>(.rgw.OBJ)

    S3->>Civet: PUT /bucket/object
    Civet->>Feat: parse HTTP
    Feat->>RGW: 处理 auth

    RGW->>LDAP: (可选) get user/role
    RGW->>MD: 1. 读 bucket metadata<br/>(placement, quota)
    MD->>MD: read .rgw.root<br/>get bucket instance

    RGW->>RGW: 2. write 操作 go<br/>through placement rule

    RGW->>IO: 3. do_write_obj(spawn AIO)
    IO->>MD: write object manifest
    IO->>IO: AIO write data
    IO-->>RGW: ack

    RGW->>Civet: 4. return S3 response
    Civet->>S3: 200 OK
```

**RGW 实战**：

```bash
# 创建 user
radosgw-admin user create --uid=ai-infra --display-name="AI Training Infra"

# 创建 bucket
aws s3 mb s3://training-checkpoints \
    --endpoint-url http://rgw.host

# 配置 lifecycle
cat > lifecycle.json <<EOF
{
  "Rules": [
    {"Expiration": {"Days": 30}, "ID": "delete-old-ckpt"}
  ]
}
EOF
aws s3api put-bucket-lifecycle --bucket training-checkpoints \
    --lifecycle-configuration file://lifecycle.json
```

---

### 4.6 Ceph 硬件推荐（Sizing）

AI Infra 场景的硬件选择经过仔细思量：

| 组件 | 推荐 | 反例 / 注意 |
|---|---|---|
| **CPU** | 现代 Xeon / EPYC, **多核** | 8 核跑不动，必 ≥ 32 核 |
| **Ceph OSD 节点** | 单节点 ≤ 30 个 OSD | 太多 → 资源争抢 |
| **OSD 设备** | NVMe ≥ 1 TB | HDD 不推荐（蓝池） |
| **Journal / DB device** | SSD 独立 / 同 NVMe | 老配置要分；BlueStore 不要 |
| **Network - MON/MGR** | 25 GbE | 1 GbE 也能跑 |
| **Network - OSD** | 25-100 GbE | **10 GbE 是底线**<br/>10 GbE 反向（恢复）会拖 |
| **Memory for OSD** | 4 GB / OSD | 1 GB 极容易 GC 抖动 |
| **Memory for MDS** | 8 GB / MDS | 小数据可少 |
| **Time sync** | chrony / NTP | drift > 200 ms → PG misbehavior |

**生产集群 sizing 样例**：

```
50 nodes × 8 OSD / node × 4 TB NVMe × 3 replica
= 50 × 8 × 4 = 1600 TB raw（≈1.6 PB）
实际可用 ≈ 1600 / 3 ≈ 533 TB（3 副本开销）→ 可用 500 TB 级

扩容到 1 PB 可用（replica 3）≈ 需要 3 PB raw ≈ 94 nodes × 8 OSD × 4 TB
```

**AI Infra 专用 Ceph 集群建议**：

- 训练数据 / 推理模型 / checkpoint 分**3 个独立 pool**
- 训练池 replica=3，禁用 EC
- 推理模型池可用 EC 4+2（读多写少）
- checkpoint 池同样 EC 4+2，加 lifecycle 自动清理 30 天的

---

### 4.7 故障注入完整实验

```bash
# 1. 模拟 OSD down
ceph osd down 0
# 观察：PGs 变 degraded → Recovery 启动

# 2. 模拟网络抖动
tc qdisc add dev <ifname> root netem delay 200ms loss 0.5%
# 观察：OSD latency 上升，PG 可能 stale

# 3. 模拟 MON down
service ceph stop mon.<id>  # 或 kubectl delete
# 观察：MON quorum 变化

# 4. 模拟 MGR down
service ceph stop mgr.<id>
# 观察：dashboard 失效，但 service 还在

# 5. 模拟 disk 故障
echo 1 > /sys/block/sdX/device/remove
# 或 echo 1 > /sys/fs/cgroup/blkio/io.max

# 6. 模拟网络 partition
iptables -A INPUT -p tcp --dport 6789 -j DROP
# 看 MON quorum 是否丢
```

---

```bash
# scrub / deep-scrub
ceph osd scrub <id>
ceph osd deep-scrub <id>

# 强制 OSD out（模拟硬件故障）
ceph osd out <id>
ceph osd down <id>
ceph osd crush remove <id>

# 加回
ceph osd crush add <id> 1.0 host=node1
ceph osd in <id>

# 模拟网络延迟
tc qdisc add dev eth0 root netem delay 100ms loss 0.5%

# 制造 IO 阻塞
fio --rw=randwrite --size=4G --filename=/var/lib/ceph/osd.0/block
```

## 5. 常见坑

### 5.1 性能类

1. **CephFS 高并发小 IO 慢**
   - 原因：MDS 单点
   - 解：多 MDS + 增加缓存

2. **Scrub 卡 OSD**
   - 解：调 `osd_scrub_load_threshold=0.05` / `osd_max_scrubs=1`

3. **Backfill 太久影响业务**
   - 解：`osd_max_backfills=1` / `osd_recovery_sleep=0.5`

4. **Ceph RBD 当单盘用，应用随即 hang**
   - 原因：RBD kernel client 在某些 nvme-oF kernel bug 下 hung
   - 解：用 `krbd` 选项 + 跑 kernel 升级

5. **CRUSH rule 选错导致数据集中**
   - 解：用 datacenter / room / row / rack / host 五级

### 5.2 资源类

1. **ceph-mon disk 满**
   - 解：定期清理 `/var/lib/ceph/mon/*` 旧 store.db

2. **Ceph OSD 进程意外重启**
   - 解：检查 kernel OOM / 网络 jitter

### 5.3 容量类

1. **Pool 满**
   - 解：`ceph osd pool set <name> target_max_objects 1G`

## 6. 调试流程

### 6.1 "OSD 报 slow ops" 排查

```bash
# Step 1：定位是哪个 OSD
ceph health detail | grep slow

# Step 2：查该 OSD 的 latency
ceph daemon osd.<id> perf dump | grep dispatch_latency
ceph daemon osd.<id> dump_ops_in_flight

# Step 3：看 kernel 层 IO
iostat -dx /dev/nvmeX 1
cat /proc/pressure/io

# Step 4：检查网络
ss -s ; ping <other-osd-host>
iperf3 -c <other-host>

# Step 5：CEPH 端日志
journalctl -u ceph-osd@<id> -n 100
```

### 6.2 "PG inconsistent" 修复

```bash
# Step 1：识别哪些 PG 有问题
ceph health detail | grep inconsistent

# Step 2：具体 PG
ceph pg <pgid> query
ceph pg <pgid> deep-scrub

# Step 3：修复某个副本
ceph pg repair <pgid>

# Step 4：跨节点修复
ceph pg scrub --force <pgid>
```

### 6.3 "CephFS hang / 卡死"

```bash
# Step 1：mds 状态
ceph mds stat
ceph mds metadata

# Step 2：capped ?
ceph daemon mds.<id> session ls

# Step 3：dmesg 看内核 cephfs bug
dmesg | grep -i ceph

# Step 4：client 端 kernel cephfsc.log
journalctl | grep client
```

### 6.4 "PG 卡在 degraded 很久不恢复"

```bash
# Step 1：看 stuck 是因为 OSD down 还是 OSD rejected
ceph pg <pgid> detail

# Step 2：检查 down OSD
ceph osd tree        # 看 osd 是否 down
ceph osd dump

# Step 3：检查 network 到 down OSD
ping <osd-host>
ceph osd pool stats -f json

# Step 4：dag 状态
ceph osd repair-dumpling-tree  # 罕见工具
ceph pg deep-scrub <pgid>       # 强制 deep-scrub
```

### 6.5 "Recovery 太慢"

```bash
# Step 1：检查 active recover 数
ceph pg stat

# Step 2：加大并发
ceph config set osd osd_max_recovery 4
ceph config set osd osd_recovery_sleep 0.1

# Step 3：监控 backfill / recovery progress
ceph progress monitor

# Step 4：可加速 scrub
ceph config set osd osd_scrub_load_threshold 1
```

### 6.6 "OSD 进程频繁 crash"

```bash
# 1. 收集日志
journalctl -u ceph-osd@<id> -f -n 200

# 2. 看 assertion / segfault
grep -i 'assert\|segfault\|panic' /var/log/ceph/ceph-osd.<id>.log

# 3. 内存配置
ceph config get osd.X osd_memory_target

# 4. 网络层：MTU / checksum
ip link set dev <ifname> mtu 9000
echo 1 > /sys/module/mlx5_core/parameters/log_urbs
```

### 6.7 "Pool full near full ratio 告警"

```bash
# 1. 临时调整
ceph config set global mon_osd_full_ratio 0.97

# 2. 长期方案：
#    - 加 OSD（扩容）
#    - 清理数据（lifecycle / deletion）
#    - 启用 EC 替换部分 replica

# 3. 看具体 pool 占用
ceph osd pool stats     # 看 usage / nearfull
ceph df                # 看使用率
```

---

## 7. 面试题型库

### 7.1 基础概念题

1. **pg_num 怎么选？为什么？**
   - 答：根据官方公式 `Total PGs = (OSDs × 100) / pool_size`（pool_size = 副本数或 K+M），取接近的 2 的幂；或用 pg_autoscale_mode（自动调优）[^pg-formula]

2. **CRUSH rule 选择 "host" vs "rack" 区别？**
   - 答：host 是节点级（机架内），rack 是机架级（更多 fail over，但延迟略高）

3. **Ceph scrub 期间为什么业务有抖动？**
   - 答：scrub 抢占 OSD CPU / IO 资源；scrub + 业务并发争抢

4. **EC vs replica 选型？**
   - 答：EC 省空间但 CPU+IO 代价高，AI 训练数据建议 replica 3

5. **osd_max_backfills 是干嘛的？**
   - 答：限制同时 backfill 数量，控制对业务的影响
   - 太小恢复慢；太大业务压力大；AI 集群通常 1-2

6. **cache pool / cache tiering 还用吗？**
   - 答：Ceph Mimic+ 标记 deprecated，建议用外部 JuiceFS / Alluxio

7. **CephFS MDS 双 master 可以吗？**
   - 答：不行，永远是 1 active + N standby，可缓存路由但不可双写

8. **RBD vs RGW 在 AI 训练场景选谁？**
   - 答：直接挂盘 → RBD；分布式用户 → RGW

### 7.2 进阶场景题

9. **Ceph 与 Kubernetes 集成有几种模式？**
   - 答：Rook Operator（推荐）、ceph-csi、external provisioner
   - 生产部署：Rook Operator + 1 cluster per data center

10. **Ceph 怎样感知 OSD 故障？**
    - 答：MON 节点定期相互 ping + OSD 向 MON 报告 heartbeat
    - 节点失联 / OSD 失联 timeout（`osd_heartbeat_grace` 默认 20s）→ 标记 down

11. **Ceph 的 quorum 是什么？**
    - 答：MON 通过 Paxos 选举 leader，需要 `(N/2 + 1)` 个 MON 在线
    - 5 个 MON 可以容忍 2 个 down；3 个 MON 可以容忍 1 个 down
    - 生产推荐 5 个 MON 跨机架部署

12. **Ceph 中 secondary OSD 写入失败能返回 client 成功吗？**
    - 答：不能。除非 primary 已经写完 → 默认要等所有副本
    - 但 `osd_async_recovery` + `osd_async_network_ops` 可让 primary 先 ack 后异步同步

13. **Ceph 与对象存储（S3）的关系？**
    - 答：RGW 是 Ceph 自带的 S3 兼容层
    - 内部全部走 RADOS object store，与 RBD / CephFS 共享同一底层

### 7.3 故障诊断题（实战）

14. **CRUSH rule 选错导致 OSD 不均衡怎么办？**
    - 答：
    1. 备份数据
    2. `ceph osd pool set <pool> crush_rule <correct-rule>` 修正 rule
    3. Ceph 会自动 rebalance（PG 重新映射）
    4. 监控 ceph -s 的 recovery 进度

15. **Ceph 集群里 MON 之间消息不一致怎么办？**
    - 答：
    1. `ceph health detail` 找 quorum 状态
    2. 隔离失败的 MON 节点
    3. 检查 NTP 时钟偏差（drift > 200ms 会触发 probs）
    4. 必要时重置 MON store

16. **如果 ODS 慢 ops 飙升但磁盘正常？**
    - 答：
    1. 看 network bandwidth（`sar -n DEV`）
    2. 检查是否 recovery / backfill 进行中（`ceph -s`）
    3. 检查 RocksDB compaction（`ceph daemon osd.X status`）
    4. 看是否 OSD CPU 满载（`pidstat`）

17. **PG 卡在 active+undersized 怎么办？**
    - 答：
    1. 看哪些副本缺失：`ceph pg map` 显示 OSD set
    2. 检查 down OSD，尝试启动
    3. 如果 down OSD 恢复不来，用 `ceph osd pool set <pool> size 2` 临时
    4. 长期看 backfill 进度

### 7.4 架构设计题

18. **给你 1000 卡训练集群（PB 级数据），怎么设计 Ceph 部署？**
    - 答：
    - **分层**：数据持久层（ceph RBD）+ 缓存层（JuiceFS）
    - **多 cluster**：3 个 region 各一个 Ceph cluster，做 RBD mirroring
    - **独立池**：训练池 replica=3，checkpoint 池 EC 4+2
    - **CRUSH rule**：跨 rack 副本
    - **灾难恢复**：跨 region RGW 复制到 S3 / OSS 冷归档

19. **怎么让 AI 训练不被 Ceph 故障影响？**
    - 答：
    - 副本数为 3 起步
    - 启用 BlueStore checksum 和 EBOF 校验
    - 主动构造 chaos test（每月演练）
    - 监控 `nearfull ratio` `backfill_toofull`

20. **Ceph MDS 单点问题怎么绕？**
    - 答：
    - 多 MDS 部署（1 active + N standby）
    - 增加 MDS 切换速度：`mds_beacon_interval`、`mds_reconnect_timeout`
    - 自动 standby 激活：`mds_standby_for_name` / `mds_standby_replay`
    - 定期测 MDS failover

### 7.5 高级 / Staff 级别题

21. **Ceph 与 Alluxio / JuiceFS / 3FS 怎么结合？**
    - 答：
    - **Ceph**：persistent 下沉（数据落地）
    - **JuiceFS/Alluxio**：热缓存层（高频读 cache）
    - **3FS**：AI 训练 hot path（如果走 NVMe 全闪）
    - 三层架构：客户端 → JuiceFS cache（本地 NVMe）→ Ceph RBD → 物理盘

22. **Ceph 在 1000+ OSD 规模下为什么难维护？**
    - 答：
    - MON 数量不够导致心跳延迟
    - PG 数量爆炸（每 OSD × N×pool）
    - Recovery / rebalance 时间延长（小时级）
    - 解决办法：分裂成多个 cluster，每 cluster ≤ 500 OSD

23. **Ceph 一致性怎么保证？**
    - 答：副本一致基于 primary-write 协议（write-then-replicate）
    - 强一致：客户端写入需要所有副本 ack
    - 因果一致：snapshot / clone 用 shared lock

24. **Ceph 怎么支持多云？**
    - 答：RBD mirroring + RGW multi-site
    - 缺点：跨 region 同步延迟高（秒级），不适合 hot write

### 7.6 实战算法题

25. **Ceph OSD 数量翻倍对 PG 分布有什么影响？**
    - 答：
    - 翻倍 OSD 后 pgmap 重新计算
    - 现有 PG 会被 rebalance 到新 OSD
    - 移动过程中 PG 仍 active+clean，不需要 backfill

26. **Ceph 集群里有一个 OSD 网络速度慢，怎么快速定位？**
    - 答：
    - `iperf3 -c <slow-osd-host>`
    - `ceph daemon osd.X status | head`
    - 看 `ceph -s` 是否该 OSD 处于 flagged 状态
    - OS hardware 看网卡 bond 是否 broken

27. **如果你接管一个 Ceph 集群，30 天做什么？**
    - 答：
    - **Day 1-3**：ceph health detail 阅读 + 全集群拓扑 + 容量
    - **Day 4-7**：关键配置 / tunable / 监控 / 告警审计
    - **Day 8-14**：scrub / scrub 进度 / backfill 性能
    - **Day 15-21**：做一次 chaos test + 修复发现的问题
    - **Day 22-30**：业务影响评估 + 扩容规划

9. **Ceph 怎么监控？**
   - 答：`ceph-mgr` 自带 prometheus exporter；ganglia / ceph-dash

10. **生产备份策略？**
    - 答：snap tier（pool snapshot）+ 跨集群 RGW 复制 + 归档到 S3

## 8. 进一步阅读

### 必看

- [docs.ceph.com](https://docs.ceph.com/) — Architecture 章节
- Sage Weil 2006 **PHD thesis**（CRUSH 算法源 + RADOS 设计）
- *《Ceph Cookbook》* (2nd ed) 全本
- *《Learning Ceph》*（Singh 等）—— 概念入门

### 进阶论文

- **Weil et al. 2006**：*Ceph: A Scalable, High-Performance Distributed File System* (GFS-Alt) — OSD + RADOS + CRUSH 概念都出自这里
- **Weil 2007** *CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data* — CRUSH 的数学与算法定义
- **Singh et al. 2011** *CephFS: A Scale-Out Distributed File System* — 分布式文件系统实现细节
- **Bonwick 2008** *ZFS — The Last Word in File Systems* — CephFS 借鉴的 COW 设计
- **Weil 2009** *EBAD: Erasure Coding with Bounded Average Distance* — Ceph EC

### 工业实践 / Whitepaper

- **Ceph 官方 Reef (18.x) release notes** — Reef 是 2023 LTS 版本，生产可用
- **SUSE Enterprise Storage whitepaper** — 大规模 Ceph 部署模板
- **Red Hat Ceph Storage 官方 admin guide** —— 重点是 `cephadm` 部署运维
- **Rook 项目 docs** — 在 K8s 上的 Ceph Operator 实现

### 推荐博客

- **Seagate 关于 Ceph 性能 tuning 的数据报告**（参考 `/sys/fs/cgroup/blkio` 调优）
- **Cephalocon 历届 talk video** — 每年 Ceph 官方 conference，YouTube 有
- Sage Weil 的个人博客（已退役，但仍 archive 可见）

### 实战练习

- 起 5 节点 cephadm 集群（VM 也行）
- 跑 rados bench 测顺序 / 随机 / 混合 IO
- 用 chaos-mesh 模拟 OSD down / network partition 演练
- 写一份您公司的 Ceph 集群架构文档（参考本文 §3.10 / §4.6 的内容）

---

## 9. 最后附录：Ceph Reef / Squid 新特性速览

### Ceph 18 (Reef, 2023 LTS)

| 类别 | 特性 | 影响 |
|---|---|---|
| 部署 | `cephadm` 容器化部署 | 5 min 部署 1 个 cluster |
| 监控 | mgr dashboard 进阶 | 自带 dashboard |
| 性能 | BlueStore checksum | 默认 inline crc32c |
| 容量 | pg_autoscale | 自动 pg_num 调整 |
| 网络 | `RGW notification queue` | async 通知消费者 |
| CRD | `CephFS subvolumes` | dynamic k8s volume 创建 |

### Ceph 19 (Squid, 2024 LTS)

| 类别 | 特性 | 影响 |
|---|---|---|
| EC | `clovis` plugin | 加速 EC 编/解码 |
| 认证 | `kafka` 集成 | audit event 流式传输 |
| Multi-site | 跨 region async replicate | 秒级 RPO |
| 性能 | RBD 零拷贝 + io_uring | ⬆️ 5-15% small IO |
| 部署 | `salt-shaker` 测试集群 | 压测工具完善 |
| AI Infra | **`RBD namespace` per tenant** | 多租户隔离 |

### Ceph 20 (待 2026 LTS)

> 这是 2026 年 7 月的"路线图"，请以实际 release 为准

- 分布式 persistent memory tier (`CephPMEM`)
- 内置对象生命周期跨命名空间迁徙
- DeepSeek 风格 GPUDirect 优化

---

## 10. Ceph 与其他 AI Infra 存储对比（决策支持）

| 维度 | Ceph | JuiceFS | 3FS | WekaFS | Lustre |
|---|---|---|---|---|---|
| 老牌 (≥5 年) | ✅ | ✅ (3+) | ❌ | ❌ | ✅ |
| 元数据吞吐 | 中（FS MDS） | 高（Redis K-V） | 高（CAS） | 高 | 中（OSS） |
| 单 namespace 上限 | 数百 P | 数十 P | 未知 | 数十 P | 数十 PB |
| RDMA 原生 | ❌ | ❌ | ✅ | ✅ | ⚠️ |
| K8s Operator | ✅ Rook | ✅ | ✅ | ✅ | ⚠️ |
| 国产硬件支持 | ⚠️ | ✅ | ❌ | ❌ | ⚠️ |
| AI 训练专属 | ❌ | ⚠️ | ✅ | ✅ | ⚠️ |
| AI 推理专属 | ⚠️ | ✅ | ⚠️ | ⚠️ | ❌ |
| 商业 license | Apache 2.0 | Apache 2.0 | Apache 2.0 | **$150K+** | GPL |
| 适合谁 | 中型 / 已用 Ceph | **通用 / 起步首选** | 千卡 AI lab | 大企业训练 | HPC 出身 |

**39 AI 这种 13 人小团队，6 个月后真要选**：
- **40% 用 JuiceFS + RBD**：起步快，依赖 RBD 持久化
- **30% 走 Ceph 单集群**：人手少，Ceph 工具链最熟
- **20% 直接用 3FS**：如果 100+ 卡 + RDMA 网络
- **10% 商业方案**：除非拿到大融资

---

> 现在 **Ceph 不是"接不接得住"的问题，是"业务发展到哪一步，相应地用哪一层"的问题**。从 [架构文档](../inference-filesystem-architecture.md) §2.9 的对照看，39 AI 现在的"百卡 Ceph"是正确的起步；要扩到千卡时再考虑迁移到 JuiceFS / 3FS / WekaFS。

---

## 11. Ceph 在 AI 训练中的最佳使用场景

> **这一节专门给 AI Infra SRE 用**。前面所有章节讲 Ceph 的原理与机制，这一节专门回答：**Ceph 怎么融入 AI 训练流水线？什么场景最值得用？具体的拓扑是什么样的？**

### 11.1 训练场景 × Ceph 组件的对应表

| 训练场景 | Ceph 推荐组件 | 替代方案 | 为何选 Ceph |
|---|---|---|---|
| **训练数据持久化** | RBD (块存储) | JuiceFS / S3 | 持久稳定 / 可与本地内核融合 |
| **数据集共享（训练节点间）** | CephFS / RBD rook | Lustre / NFS | POSIX 兼容 + snapshot |
| **Checkpoint 持久化** | RBD（带 snapshot） | S3 / S3FS | 写延迟低 / 快照秒级 |
| **实验分支 / 复制数据集** | RBD clone / snapshot | COW 文件系统 | COW 是 Ceph 强项 |
| **多租户数据集** | CephFS subvolume | JuiceFS namespace | 内置 quota |
| **模型权重归档** | RGW (S3) | MinIO / S3 | S3 兼容 + 与 S3 交换 |
| **推理模型分发** | RGW + CloudFront | CDN | 边缘缓存友好 |
| **多机 checkpoint 分布式锁** | CephFS file lock | etcd | 与存储栈统一 |

---

### 11.2 场景 1：训练数据集归档（Ceph RGW + S3 兼容）

**用途**：把训练数据集**从外部 S3 / OSS / HF Hub 拉过来**，存到 Ceph 的 RGW，再被训练节点访问。

**为什么用 Ceph**：训练数据**生命周期很长**（多次复用、版本管理、S3-compatible 输出），用 Ceph RGW 一处，多种客户端都可以访问。

**拓扑图**：

```mermaid
flowchart LR
    subgraph Sources["Data Sources"]
        S3["S3 / OSS / S3-compatible"]
        HTTP["HTTP 镜像 / HF Hub"]
        Disk["本地磁盘"]
    end

    subgraph Ingest["Ingest Layer"]
        Pull["data-puller job"]
        Validate["validate checksum size"]
    end

    subgraph CephBlock["Ceph RGW"]
        RGW["RADOS Gateway"]
        Bucket["training-data pool replica 3"]
    end

    subgraph TrainNode["Training Node"]
        PyTrainer["PyTorch DataLoader"]
        JuiceFS["JuiceFS cache - local NVMe"]
    end

    S3 -->|mc mirror / aws s3 sync| Pull
    HTTP -->|wget / rclone| Pull
    Disk -->|rclone copy| Pull

    Pull --> Validate
    Validate -->|PUT s3 dataset| RGW

    RGW --> Bucket

    Bucket -.->|read metadata| PyTrainer
    PyTrainer -->|first read| JuiceFS
    JuiceFS -.->|cache miss| Bucket

    style Pull fill:#fc6
    style Bucket fill:#9c6
    style JuiceFS fill:#f96
```

**实战配置**：

```yaml
# rook-ceph-rgw.yaml 简化版
apiVersion: ceph.rook.io/v1
kind: CephObjectStore
metadata:
  name: rgw-store
  namespace: rook-ceph
spec:
  dataPool:
    replicated:
      size: 3              # AI 训练数据推荐 replica 3
    failureDomain: host
  metadataPool:
    replicated:
      size: 3
  gateway:
    type: s3
    port: 80
    resources:
      cpu: "500m-2000m"
      memory: "1Gi-4Gi"
```

**client 读取配置**：

```python
# trainer 端用 boto3 / s3fs
import boto3
s3 = boto3.client(
    's3',
    endpoint_url='http://rook-ceph-rgw.rook-ceph:80',
    aws_access_key_id='<acc-key>',
    aws_secret_access_key='<secret>'
)
obj = s3.get_object(Bucket='training-data', Key='dataset-001/train-000.parquet')
```

---

### 11.3 场景 2：训练数据 staging（CephFS + 本地 NVMe）

**最常见的实战场景**——但**多半 Ceph 不是 hot path**。

**架构思想**：
- **CephFS = 共享持久层**：所有节点共享同一份数据（10-100 TB）
- **本地 NVMe = 训练 hot path**：worker 把数据 staging 到本地，按 1 GB/s 读
- **CephFS 仅做最后追加 / 归档**

**拓扑图**：

```mermaid
flowchart TB
    subgraph CephCluster["Ceph Cluster (跨机架 / 数据中心)"]
        MF[CephFS<br/>namespace 1]
        OSD1[OSD Node 1]
        OSD2[OSD Node 2]
        OSD3[OSD Node 3]
        OSD4[OSD Node N]
    end

    subgraph TrainNode1["Trainer Node 1"]
        GPU1["GPU 0-7"]
        LocalNVMe1["/data/local 4 TB NVMe staging cache"]
        Stage1["stage job async copy"]
        PyT1["PyTorch DataLoader read local path"]
    end

    subgraph TrainNode2["Trainer Node 2"]
        GPU2["GPU 0-7"]
        LocalNVMe2["/data/local 4 TB"]
        Stage2["stage job"]
        PyT2["PyTorch DataLoader"]
    end

    subgraph TrainNode3["Trainer Node 3"]
        GPU3[GPU 0-7]
        LocalNVMe3["/data/local 4 TB"]
        Stage3[stage job]
        PyT3[PyTorch DataLoader]
    end

    subgraph ControlPlane["控制层"]
        Orch[Argo / Volcano Job]
    end

    Orch --> Stage1
    Orch --> Stage2
    Orch --> Stage3

    Stage1 -->|"首次启动:<br/>从 CephFS 拷到本地"| LocalNVMe1
    Stage2 -->|"首次启动"| LocalNVMe2
    Stage3 -->|"首次启动"| LocalNVMe3

    PyT1 -->|"只读本地<br/>(快)|GPU 训练"| GPU1
    PyT2 --> GPU2
    PyT3 --> GPU3

    Stage1 -.->|"拉数据"| MF
    Stage2 -.-> MF
    Stage3 -.-> MF

    MF --> OSD1
    MF --> OSD2
    MF --> OSD3
    MF --> OSD4

    note["关键洞察: CephFS<br/>不是 hot path!<br/>所有训练数据<br/>先 stage 到本地 NVMe"]

    style MF fill:#fc6
    style LocalNVMe1 fill:#9c6
    style LocalNVMe2 fill:#9c6
    style LocalNVMe3 fill:#9c6
```

**实战配置（K8s + Rook 提供 CephFS）**：

```yaml
apiVersion: ceph.rook.io/v1
kind: CephFilesystem
metadata:
  name: training-fs
  namespace: rook-ceph
spec:
  metadataPool:
    replicated:
      size: 3
  dataPools:
    - name: data-rc
      replicated:
        size: 3
        failureDomain: rack    # 跨 rack 冗余
  preserveFilesystem: true
  metadataServer:
    activeCount: 2
    activeStandby: true
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: cephfs-data
provisioner: rook-ceph.cephfs.csi.ceph.com
parameters:
  clusterID: rook-ceph
  fsName: training-fs
  pool: data-rc
```

**Staging 自动化**：

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: stage-data-7b-model
spec:
  template:
    spec:
      containers:
      - name: stage
        image: data-loader:latest
        command:
        - /bin/sh
        - -c
        - |
          set -e
          echo "Stage 1: 增量同步"
          rsync -a --inplace /mnt/cephfs/dataset-7b/ /data/local/
          echo "Stage 2: 校验 hash"
          find /data/local -type f -exec md5sum {} \; > /tmp/hashes
          diff /mnt/cephfs/checksums.txt /tmp/hashes
          echo "Stage OK"
        volumeMounts:
        - name: local
          mountPath: /data/local
        - name: cephfs
          mountPath: /mnt/cephfs
      volumes:
      - name: local
        hostPath: { path: /mnt/local-nvme }
      - name: cephfs
        persistentVolumeClaim: { claimName: cephfs-shared }
      restartPolicy: OnFailure
```

**性能数字**：

| 阶段 | 带宽 | 延迟 |
|---|---|---|
| CephFS 首次读（集群共享） | 5 GB/s 节点 | 5-50 ms |
| 本地 NVMe 重复读 | 7 GB/s 节点 | < 100 μs |
| **训练实际感受** | **NVMe 速度**（CephFS 隐身） |

---

### 11.4 场景 3：Checkpoint 写入（RBD 卷 + Snapshot）

**用途**：训练 job 每 N 分钟写一次 checkpoint（50-100 GB），需要：
- **写延迟低**（不能拖训练）
- **snapshot 能力**（失败可回滚）
- **副本可靠**（3 replica 防盘故障）

**拓扑图**：

```mermaid
flowchart TB
    subgraph TrainNode["Trainer Node (8 GPU)"]
        Train[PyTorch Trainer]
        Dump["torch.save()<br/>(50-100 GB)"]
    end

    subgraph Kernel["Kernel RBD (krbd)"]
        Mapper["/dev/rbd/ckpt-vol<br/>(map to RBD image)"]
    end

    subgraph Ceph["Ceph OSD Cluster"]
        Image["rbd image:<br/>checkpoint-v100<br/>(copy-on-write enabled)"]
        OSD1[Primary OSD]
        OSD2[Replica OSD]
        OSD3[Replica OSD]
    end

    Train --> Dump
    Dump -->|"io syscall"| Mapper
    Mapper -->|"RBD op"| Image
    Image --> OSD1
    Image --> OSD2
    Image --> OSD3

    subgraph SnapshotMgmt["Snapshot 管理（生命周期）"]
        SnapCreate["每 30 分钟:<br/>rbd snap create"]
        SnapKeep["保留最近 5 个 snapshot"]
        SnapClean["删旧 snapshot"]
    end

    SnapshotMgmt -.->|rbd op| Image

    style Mapper fill:#fc6
    style Image fill:#9c6
    style Dump fill:#f96
```

**实战配置**：

```bash
# 1. 创建 RBD image 作为 checkpoint 卷
rbd create ckpt-vol \
    --pool=data \
    --size=1T \
    --image-feature=layering

# 2. 在 trainer 节点 map
sudo rbd map data/ckpt-vol
sudo mkfs.xfs /dev/rbd0
sudo mount /dev/rbd0 /mnt/ckpt

# 3. 训练中 sync
python train.py --checkpoint-dir /mnt/ckpt

# 4. 每 30 分钟 snapshot（K8s CronJob）
while true; do
    rbd snap create data/ckpt-vol@$(date +%H%M%S)

    KEEP=5
    OLD=$(rbd snap ls data/ckpt-vol --format json | jq -r '.[].name' | head -n -$KEEP)
    for s in $OLD; do
        rbd snap rm data/ckpt-vol@$s
    done

    sleep 1800
done
```

**Checkpoint 写入加速选项**：

```ini
# /etc/ceph/ceph.conf (client)
[client]
# 1. 关掉 debug trace
debug rbd = 0
debug ms = 0

# 2. concurrent
rbd_cache = true
rbd_cache_size = 268435456   # 256 MB
rbd_cache_writethrough_until_flush = true

# 3. kernel rbd queue depth
echo 256 > /sys/module/rbd/parameters/rq_depth_max
```

**性能数字**：

| 操作 | 时间 | 备注 |
|---|---|---|
| 100 GB 写入（顺序） | 10-15 秒 | RBD 直接到 OSD |
| snapshot create | < 200 ms | COW，几乎瞬时 |
| snapshot rollback | ~500 ms | instant clone |
| 50 GB 读回 | 5-8 秒 | 取决于 PG cache |

---

### 11.5 场景 4：实验分支（Snapshots + Clones）

**用途**：同一个 base 数据集 / 模型权重起 N 个实验分支，做 A/B 对比 / hyperparameter sweep。

**为什么 Ceph 强**：RBD 的 COW snapshot 是**克隆一级 rate，零存储复制**。

**拓扑图**：

```mermaid
flowchart TB
    Base["Base Image<br/>(语音数据集 v1.0)"]
    Snap1["snapshot@base<br/>(共享 base)"]

    Clone_A["clone A<br/>(实验: dropout=0.1)"]
    Clone_B["clone B<br/>(实验: dropout=0.3)"]
    Clone_C["clone C<br/>(实验: lr=1e-4)"]
    Clone_D["clone D<br/>(生产 stable)"]

    Base --> Snap1
    Snap1 -.->|"rbd clone<br>(秒级, 零数据拷)|"| Clone_A
    Snap1 -.->|"rbd clone"| Clone_B
    Snap1 -.->|"rbd clone"| Clone_C
    Snap1 -.->|"rbd clone"| Clone_D

    subgraph TrainA["Trainer A (dropout=0.1)"]
        GPU_A[GPU × 8]
        Disk_A[NVMe]
    end

    subgraph TrainB["Trainer B (dropout=0.3)"]
        GPU_B[GPU × 8]
        Disk_B[NVMe]
    end

    Clone_A -->|krbd map| Disk_A
    Clone_B -->|krbd map| Disk_B
    Disk_A --> GPU_A
    Disk_B --> GPU_B

    note["100 个实验 = 100 个 Clone<br/>但底层 1 份 base image 物理数据<br/>只多 100 × 元数据 (MB level)"]

    style Snap1 fill:#9c6
    style Clone_A fill:#fc6
    style Clone_B fill:#fc6
    style Clone_C fill:#fc6
    style Clone_D fill:#9c6
```

**实战配置**：

```bash
# 1. base image + protect
rbd create voice-dataset-v1 --size=2T --image-feature=layering --pool=research
rbd snap protect data/voice-dataset-v1@snap-base

# 2. 一次性创建 8 个 clone，1 秒
for i in 1 2 3 4 5 6 7 8; do
    echo "Run exp-${i}"
    rbd clone data/voice-dataset-v1@snap-base \
              data/voice-exp-${i}
done

# 3. trainer 节点 map 对应 clone
EXP_ID=$1
sudo rbd map data/voice-exp-${EXP_ID}
sudo mount /dev/rbd0 /data/exp

# 4. 实验结束清理（保护 base）
for i in 1 2 3 4 5 6 7 8; do
    rbd rm data/voice-exp-${i}
done
```

**100 个实验的存储成本**：

- Base: 2 TB × 1 = 2 TB
- 100 个 clone metadata: ~ KB level = 几 MB
- 增量修改: < 10 GB（每个 clone 训练后少量权重变化）
- **总占用 ≈ 2 TB**，不是 200 TB

---

### 11.6 场景 5：多团队共享数据集（CephFS subvolume + quota）

**用途**：A 团队做大模型，B 团队做 speech，C 团队做 RLHF；共享同一个 CephFS namespace 但**相互隔离且可配额**。

**拓扑图**：

```mermaid
flowchart TB
    subgraph CephFS["CephFS (一个 namespace)"]
        Root["/training<br/>(root)"]
        Subvol_A["/team-a<br>subvolume<br>quota 50T"]
        Subvol_B["/team-b<br>subvolume<br>quota 30T"]
        Subvol_C["/team-c<br>subvolume<br>quota 10T"]
        PublicData["/shared<br>(公开数据集)"]

        Root --> Subvol_A
        Root --> Subvol_B
        Root --> Subvol_C
        Root --> PublicData
    end

    subgraph QuotaEngine["quota 检查器"]
        Tracker["每个 subvolume 的 quota<br>硬限制 (xfs_quota)"]
    end

    subgraph Team_a["Team A (大模型)"]
        Workload_A1[Pre-train job]
        Workload_A2[SFT job]
        Workload_A3[RLHF job]
    end

    subgraph Team_b["Team B (Speech)"]
        Workload_B1[Inference]
        Workload_B2[TTS training]
    end

    subgraph Team_c["Team C (RLHF)"]
        Workload_C1[RLAIF training]
    end

    Workload_A1 -.->|读 + 写| Subvol_A
    Workload_A2 -.-> Subvol_A
    Workload_A3 -.-> Subvol_A

    Workload_B1 -.->|读| Subvol_B
    Workload_B2 -.-> Subvol_B

    Workload_C1 -.-> Subvol_C

    Subvol_A -.-> Tracker
    Subvol_B -.-> Tracker
    Subvol_C -.-> Tracker

    Workload_A1 -.->|"读公共数据"| PublicData

    style Subvol_A fill:#9c6
    style Subvol_B fill:#fc6
    style Subvol_C fill:#f96
```

**实战**：

```bash
# 创建 subvolume（cephfs-shell / ceph CLI）
mkdir /mnt/cephfs
cd /mnt/cephfs

# 三层目录结构
mkdir teams
ceph fs subvolume create training team-a teams/team-a --size 50000G  # 50 TB quota
ceph fs subvolume create training team-b teams/team-b --size 30000G  # 30 TB
ceph fs subvolume create training team-c teams/team-c --size 10000G  # 10 TB

# team-a 业务客户端挂载
mount -t ceph mon1:6789:/teams/team-a /mnt/team-a \
  -o name=admin,secret=...,quota=true
```

**Kubernetes + CephFS Quota**：

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: team-a-data
  annotations:
    # 配额限制
    cephfs.storageclass.csi.ceph.com/quota: "50000G"
spec:
  storageClassName: cephfs-teams
  accessModes: [ReadWriteMany]
  resources:
    requests:
      storage: 50Ti
```

---

### 11.7 场景 6：完整的 AI 训练平台拓扑（生产级）

**这是 39 AI 这种 100-1000 卡规模实际部署的样子**——**三层存储叠加**：

```mermaid
flowchart TB
    subgraph Outside["External Data Sources"]
        S3Public["Public S3 / HuggingFace Hub"]
        Vendor["Customer uploads"]
    end

    subgraph Ingest["Ingest Layer one-time"]
        Pull["Argo Workflow data-puller"]
        RGW1["Ceph RGW S3 data pool"]
    end

    subgraph Backend["Ceph Storage Cluster"]
        subgraph CephRGWLayer["RGW 集群（归档池）"]
            RGWPool["replica=3<br/>pool: data-cold"]
        end

        subgraph CephFSLayer["CephFS 集群（共享池）"]
            CephFSPool["replica=3, EC 4+2<br/>pool: data-shared"]
        end

        subgraph OSDCluster["OSD Cluster (NVMe 全闪)"]
            OSD1[Node 1 NVMe]
            OSD2[Node 2 NVMe]
            OSD3[Node 3 NVMe]
            OSD4[Node 4 NVMe]
            OSD5[Node N NVMe]
        end
    end

    subgraph FastLayer["JuiceFS Cache Layer"]
        JFS["JuiceFS cache, metadata in Redis, data in Ceph RGW"]
    end

    subgraph TrainingPlane["Training Plane K8s Slurm"]
        subgraph TN1["Trainer Node 1 8 GPU 4 TB NVMe"]
            G1["GPU 0-7"]
            L1["/data/local 4 TB NVMe staging cache"]
            Stg1["stage job rsync from JFS"]
            Py1["PyTorch trainer read local path"]
            Ckpt1["RBD ckpt-vol at /mnt/ckpt"]
            Snap1["snapshot every 30min"]
        end

        subgraph TN2["Trainer Node 2"]
            G2["GPU 0-7"]
            L2["/data/local"]
            Stg2["stage job"]
            Py2["PyTorch trainer"]
            Ckpt2["RBD ckpt-vol-snap"]
            Snap2["snapshot"]
        end

        subgraph TN3["Trainer Node 3"]
            G3["GPU 0-7"]
            L3["/data/local"]
            Stg3["stage job"]
            Py3["PyTorch trainer"]
        end

        subgraph TN4["Trainer Node N"]
            G4["GPU 0-7"]
            L4["/data/local"]
            Stg4["stage job"]
            Py4["PyTorch trainer"]
        end
    end

    S3Public -->|pull| Pull
    Vendor -->|PUT S3| Pull
    Pull -->|"PUT s3://data-cold/"| RGW1

    RGWPool --> OSDCluster
    CephFSPool --> OSDCluster

    RGW1 --> JFS
    JFS -.->|"首次 staging"| L1
    JFS -.-> L2
    JFS -.-> L3
    JFS -.-> L4

    Stg1 -->|"rsync"| L1
    Stg2 --> L2
    Stg3 --> L3
    Stg4 --> L4

    Py1 -->|"读 /data/local"| G1
    Py2 --> G2
    Py3 --> G3
    Py4 --> G4

    Py1 -->|"checkpoint 写"| Ckpt1
    Py2 --> Ckpt2

    Ckpt1 --> Snap1
    Ckpt2 --> Snap2

    Snap1 -.->|snap unmarshal| Snap2

    note["数据流向: <br/>  S3 → RGW (持久)<br/>  ↓<br/>  JuiceFS (cache)<br/>  ↓<br/>  local NVMe (hot path)<br/>  ↓<br/>  GPU training<br/><br/>Ceph 的角色 = 持久层 + 检查点 + 共享"]

    style RGWPool fill:#9c6
    style CephFSPool fill:#fc6
    style JFS fill:#f96
    style L1 fill:#9c6
    style L2 fill:#9c6
    style L3 fill:#9c6
    style L4 fill:#9c6
```

**为什么这样分层**：

| 层 | 角色 | 数据量级 |
|---|---|---|
| **Ceph RGW** | 持久化归档 + 多用户共享 | 100 TB - 100 PB |
| **CephFS** | 节点间共享 + 数据版本管理 | 10 TB - 1 PB |
| **JuiceFS** | 缓存层（多层 cache：mem + NVMe） | 1 TB - 100 TB |
| **本地 NVMe** | 训练 hot path（每 GPU 直接读） | 4-30 TB / 节点 |
| **GPU HBM** | 模型权重已加载 | 80 GB / 卡 |

**为什么 Ceph 不是 hot path**：

- 训练数据走 100% 本地 NVMe 后，CephFS 流量小
- Checkpoint 走 RBD / rbdmap 与 NCR 不冲突
- RGW 持久化数据集群，访问密度低
- **Ceph 的角色** ≠ 训练热路径，而是**持久化 / 共享 / 协作**

---

### 11.8 推荐部署 checklist

如果要给一个 100-1000 卡集群从 0 部署 Ceph，按以下顺序做：

- [ ] **第 1 周**：5 节点 MON + MGR + 5 OSD（每节点 1 个）
- [ ] **第 2 周**：luminous → Reef 升级（如适用）
- [ ] **第 3 周**：起 CephFS + MDS 联邦
- [ ] **第 4 周**：配置 RBD + RGW
- [ ] **第 5 周**：接 prometheus + mgr prometheus module
- [ ] **第 6 周**：跑 chaos experiment
- [ ] **第 7 周**：写入 runbook，部署 pagrio 故障演练

每个阶段的**核心问题**：

```
Q1: 是 replica 还是 EC？
    → 默认 replica=3（hot data），EC 4+2（archive）

Q2: CRUSH failure domain 设什么？
    → rack 起步（生产跨 rack）

Q3: 单 OSD 几 GB mem？
    → 至少 4 GB（用 osd_memory_target 配置）

Q4: 监控哪些 metric？
    → OSD latency p99，cluster used %, recovery ops, pg states

Q5: 备份在哪？
    → mirror 用 RBD mirroring + 远程 cluster + S3 冷归档
```

---

### 11.9 39 AI 实战建议

回到 [inference-filesystem-architecture.md](../inference-filesystem-architecture.md) 提到的 39 AI 阶段演进：

**P0（当前百卡）**：用上面 §11.7 的拓扑图，最简化的版本：

```yaml
# 1. 单 Ceph cluster (5 节点起步)
# 2. 1 个 replication pool (训练数据集)
# 3. 1 个 RGW 实例 (S3 模型归档)
# 4. 不用 JuiceFS (规模不需要)
# 5. 不用 EC (规模不需要, replica 简单)
```

**P1（千卡）**：

```yaml
# 1. CephFS + JuiceFS 组合（参考 §11.7）
# 2. enable CRUSH rule: failure-domain=rack
# 3. EC for cold checkpoint pool
# 4. RBD snapshot 自动化保留 7 天
```

**P2（5000+ 卡）**：

```yaml
# 1. 数据湖迁到 3FS / WekaFS
# 2. Ceph 退化为冷归档 + 对象存储
# 3. RGW multi-site + S3 跨 region
# 4. RBD mirroring 跨 DC 部署
```

> **一句话**：Ceph 是**基础存储**，从百卡到万卡都在用；具体角色在演化。**不要换 Ceph**，把 Ceph 用对。

---

## 12. Ceph 在 AI 训练中的主要缺点（实话版）

> **这一节全文是反向的**——前面所有内容默认 Ceph 还不错；这一节专门说"**Ceph 在 AI 训练场景下的痛点**"，并给出**根因分析**。如果你只看到这一节就放弃 Ceph，那是片面的；如果你看了这一节能**知道 Ceph 的边界**，那它就是合格的。
>
> **目的**：在生产决策时，**知道什么不要硬上 Ceph**。

我把 Ceph 的痛点分四层：

```
┌──────────────────────────────────────────────────────────────┐
│ 性能层：吞吐 / 延迟 / 协议栈                                  │
├──────────────────────────────────────────────────────────────┤
│ 可靠性层：Recovery / Failover / 状态机复杂性                  │
├──────────────────────────────────────────────────────────────┤
│ 运维层：监控盲区 / 配置错误 / 升级难                          │
├──────────────────────────────────────────────────────────────┤
└──────────────────────────────────────────────────────────────┘
```

下面分小节说。

---

### 12.1 性能层缺点

#### 12.1.1 小文件元数据慢（最常见的痛点）

**症状**：
```
训练数据集 1 亿张图片（ImageNet 规模）
    ↓
ls 一次目录要 30-60 秒
    ↓
数据加载 worker 卡在 open() / stat() syscall
    ↓
GPU util 50% 但 throughput 不上升
```

**根因分析**：

```
open() / stat() 系统调用
    ↓
VFS → lookup dentry → dentry cache miss（冷启动）
    ↓
call MDS (ceph metadata server)
    ↓
MDS 单 master：serialized
    ↓
走 LRU cache (默认 100k entries / 200 MB)
    ↓
cache hit？miss 后 lookup RocksDB
    ↓
    如果 cache miss：MDS 阻塞所有 client 请求
```

MDS 的根本结构性问题：

| 维度 | 单 MDS 设计 | AI 训练需要 |
|---|---|---|
| 处理能力 | 1 active + N standby | 多 MDS 写时一致 = 复杂 |
| 元数据 cache | 进程内 LRU | 分布式 cache = 复杂 |
| 文件数上限 | ~1 亿（小文件） | 需要 10 亿+ |
| 写日志 | RocksDB（同步刷盘） | 高并发写慢 |

**对比 JuiceFS**：JuiceFS 把元数据完全放到 Redis / TiKV，**支持横向扩展**。MDS 是单点。

#### 12.1.2 网络吞吐受限（无 RDMA native）

**症状**：
```
跨节点 sequential read 50 GB：
    CephFS over 100 GbE RoCE:  约 4 GB/s
    WekaFS over NVMe-oF NDR:   接近 12 GB/s
    3FS over RDMA native:      接近 25 GB/s
```

**根因**：

Ceph 的网络通信模型：

```
client librados
    ↓
TCP socket（默认）或 RDMA（CX-5+ 需配置）
    ↓
接 OSD process via msgr/async messenger
    ↓
rbd / cephfs 操作附带 RGW / librados header
```

**对比 3FS**：

```
client → USR Engine (FUSE userspace)
    ↓
直接 RDMA verbs 调用
    ↓
绕过 kernel TCP stack 和 librados 抽象
    ↓
链式复制 + 数据 page 直接 DMA
```

3FS **从设计原则上**就是 user-space + RDMA-first。**Ceph 妥协于 librados 历史包袱**。

#### 12.1.3 训练热路径没有 GPUDirect / GPUDirect Storage

**症状**：
```
GPU 训练 → 想直接读 /data
→ 内核 buffer copy → CPU → PCIe → GPU
→ 延迟 20-50 us + 2 次 memory copy
```

**根因**：

GPUDirect Storage 是 NVIDIA 平台特性，需要：

- **NVMe device driver** 支持
- **CUDA 库** 支持
- **用户态 GPU 调用栈**

Ceph 的 OSD daemon 是**用户态进程**，**没法直接绑定到 GPU device**。要把数据从 OSD 传到 GPU，需要：

```
OSD user process
    ↓ kernel buffer (copy 1)
client librados
    ↓ PCIe 通过 CPU
GPU memory (via cudaMemcpy)
    ↓ copy 2
GPU compute
```

**Ceph 用 io_uring 时**略有改善，但仍是 2 次拷贝。

**对比 JuiceFS / 3FS**：可以集成 GPUDirect Storage，data path 砍一半。

#### 12.1.4 EC 写放大 + CPU 占用

**症状**：
```
EC k=4, m=2 写 1 GB 数据
实际产生 IO：
  1. 计算 2 个 parity chunk（CPU + cache）
  2. 写 6 个 OSD（5 GB 网络）
  3. metadata refresh RocksDB
总耗时 = 网络 IO + 计算 parity
```

**根因**：

```
1 GB user data
   ↓
拆 4 × 250 MB chunk
   ↓
RS 算法算 2 × 250 MB parity (erasure.h 或 ISA-L)
   ↓
写 6 chunk 到 6 OSD（总 1.5 GB 网络流量 + 1 GB 计算）
   ↓
PG state commit

总写放大 = 1.5x 写流量 + 200% CPU 计算
```

**对比 JuiceFS / S3**：JuiceFS 写 S3 也走网络（无可避免写放大），但**没有 parity 计算的 CPU 开销**。Ceph EC **比 replicate IO 还慢 2-3x**（CPU bound 场景）。

---

### 12.2 可靠性层缺点

#### 12.2.1 Recovery / Backfill 抢占业务 IO

**症状**：
```
单 OSD 故障
↓ PG 状态变 degraded
↓ Ceph 启动 backfill
↓ 多 OSD 同时拷贝数据
↓ IO 抢占：业务写入延迟 5-10 倍
↓ 训练 throughput 下降 30%
持续 6-12 小时（恢复期）
```

**根因**：

```
OSD_5 down
   ↓
MON 检测 20s timeout
   ↓
所有 PG in this OSD 变 degraded
   ↓
Ceph 启动 backfill，目标 = 新 OSD
   ↓
Backfill 协议：
  - source OSD 全速拷贝缺失对象
  - 默认 osd_max_backfills = 1
  - 但 source OSD 的 op queue + backfill queue 共用 IO 资源
   ↓
训练 IOpd 同时排队 → io 延迟上升
```

**对比 Alluxio / JuiceFS**：缓存层不阻塞底层 → 训练读路径不受影响。

#### 12.2.2 MDS failover 卡顿 30-60 秒

**症状**：
```
active MDS daemon 崩了
↓ 客户端所有 fs 操作阻塞
↓ standby MDS 提升 (冷启动 → replay)
↓ 30-60 秒业务静默
↑ 如果应用有 retry，retry storm 更糟
```

**根因**：

CephFS MDS 设计：
```
active MDS (master) ←──→ standby MDS (read cache only)
   ↓
journal file (RBD image)
   ↓
MDS 状态 = file + dir + inode
   ↓ client 操作
```

主备切换必须 replay journal + rebuild in-memory state。**这个过程同步阻塞所有 client**，因此 30-60 秒。

**对比 JuiceFS**：JuiceFS 的 metadata 在 Redis，**failover = DNS 切换（秒级）**。

#### 12.2.3 PG 状态机太复杂

17 种 PG state，每个有特定迁移规则。状态机复杂度的根因：

```
RADOS 设计目标：local-repair-aware
   ↓
每个 PG 有 ~17 个状态
   ↓
迁移规则：scrubbing 完成 → active + clean
        backfilling 完成 → active + clean
        active + clean + recovery → degrading ...
```

带来问题：
- **新人难上手**（onboarding 慢）
- **故障排查门槛高**
- **edge case 多**：scrubbing + recovery 并发等

---

### 12.3 运维层缺点

#### 12.3.1 监控"暗区"：OSD 内部组件不可观测

**症状**：
```
OSD 应用层 latency 高
↓
但 PG state 是 active+clean
↓
无法判断是 RocksDB WAL 慢了 / Kernel block 慢了 / 用户态线程 block 慢了
```

**根因**：

```
                       可观测区域
                        ↓
ceph-mgr Prometheus exporter
   ↓ 输出
PG state / OSD latency / pool IOPS
   ↓
                     黑盒
                       ↓
OSD process 内部：
   - RocksDB compaction (CPU bound)
   - WAL fsync
   - mClock IO scheduler
   - async dispatch thread
   - network message queue
```

这些内部组件**没有 metrics 暴露**，只能 `strace` / `bpftrace`，**生产环境难定位**。

#### 12.3.2 CRUSH misconfigure 影响范围极大

**症状**：
```
CRUSH rule 设为 host failure-domain
↓ node A 故障 → 副本全在 node A → 数据丢失
↓
或
CRUSH weight 设错 → 部分 OSD 满 / 部分闲
```

**根因**：

CRUSH 是 declarative 模型，但**层级权重 / domain 概念容易配错**：

| 错误 | 后果 |
|---|---|
| `failure-domain = host` 实际只会 fail-over 一个物理机 | 整个 rack 断电 → 数据丢 |
| OS 误把多个 disk 算一个 host | 副本集中 |
| weight 反了（5000 > 100） | 数据冷热不均 |
| bucket 类型 `straw2` 错误改用 `tree` | 雪崩 |

修复 CRUSH misconfigure 通常意味着**大规模 backfill**（小时级业务影响）。

#### 12.3.3 升级路径难（Luminous → Reef 之间跨度大）

**Ceph 版本升级路径**（截至 2024）：

```
Luminous (12.x) → Nautilus (14.x) → Octopus (15.x) → Pacific (16.x)
→ Quincy (17.x) → Reef (18.x) → Squid (19.x)
```

**痛点**：
- 跨 2+ 大版本升级需要 sequential 升级
- 文件系统格式不兼容（XFS / Bluestore 多次变更）
- 升级过程中**必须做完整数据 scrub / pg-check**
- 多个 PG 同时迁移 → OSD IO 满载 → 业务影响大

**对策**：一定要**留 N+1 副本**做升级 buffer。

---

### 12.4 多租户 / 策略层缺点

#### 12.4.1 QOS / Priority 弱

Ceph 提供一些 QOS 配置：

```ini
[osd]
osd_op_queue = mclock_scheduler
osd_op_queue_mclock_high = 1000    # 训练操作 priority
osd_op_queue_mclock_normal = 500  # 备份 priority
osd_op_queue_mclock_low = 100     # scrub priority
```

但**没有"跨租户"** 的资源隔离：

| 需求 | Ceph 提供 | 不提供 |
|---|---|---|
| Cluster 内多 QOS class | mclock priority | 资源配额 / bandwidth 隔离 |
| 跨 cluster 多租户 | ✅ 多 cluster | — |
| 限制 OSD IOPS per tenant | ❌ | — |
| 限制 client CPU | ❌ | — |

**对比 YARN / K8s**：YARN Capacity Scheduler、K8s ResourceQuota 是**声明式 resource 隔离**，Ceph 是**提示式 priority**。

#### 12.4.2 RBD QoS 不够细

```bash
rbd config pool set rbd read_iops_limit 10000   # 单 OSD 维度
rbd config pool set rbd write_iops_limit 5000
```

但**不能用"client_id 维度"** 限制（即"team-a 限速 5000 iops，team-b 限速 10000 iops"）。

---

### 12.5 团队能力层缺点

#### 12.5.1 需要专门 SRE

```
生产 Ceph 集群规模：
50 OSD  起步
500 OSD 中等
2000+ OSD 大规模
```

| 规模 | 所需技能 |
|---|---|
| 50 OSD | 1 个 SRE，平时能 handle |
| 500 OSD | 2-3 个 SRE，至少 1 个 Ceph 专家 |
| 2000+ OSD | 5+ SRE，**至少 2 个 Ceph 专家 + vendor 关系** |

**痛点**：Ceph 专家**稀缺**且**贵**。市面培训少（除 Red Hat 的 CSDS）。

#### 12.5.2 异常路径多

Ceph 代码有 ~30 万行 C++，**每个升级都可能引入新 bug**。相比：

- JuiceFS：30 万行 Go
- WekaFS：商业产品 + 完整 SLA
- S3：对外行为成熟

**结论**：Ceph 自托管成本高。

---

### 12.6 与替代方案的横向对比

#### 12.6.1 决策 matrix：训练场景该不该用 Ceph

| 训练场景 | 用 Ceph | 用 JuiceFS | 用 WekaFS / 3FS |
|---|---|---|---|
| **多团队共享小文件数据集** | ⚠️ MDS 单点 | ✅ 推荐 | ❌ |
| **大数据集持久化（>1 PB）** | ✅ 强项（用 EC） | ⚠️ 需 13+ 后稳定 | ✅ 强项 |
| **HPC 训练 hot path（RDMA）** | ❌ 没 RDMA native | ⚠️ 需配 | ✅ 强项 |
| **细粒度 QOS 多租户** | ⚠️ 弱 | ⚠️ 一般 | ✅ 完善 |
| **Checkpoint 频繁（per minute）** | ✅ RBD snapshot | ✅ chunks | ✅ native |
| **预算有限的小团队** | ✅ 起步 | ✅ 起步 | ❌ 太贵 |

#### 12.6.2 三句话总结 Ceph 在 AI 训练的位置

1. **持久层、共享层、百卡以下、小团队**——Ceph **合格**
2. **热路径、千卡规模、RDMA、多租户细粒度**——Ceph **压力大**，考虑迁
3. **Ceph 跑得好 = 选对场景**。把它当 S3 后端用没问题，但想用它替代 3FS 做训练 hot path，**会失望**

---

### 12.7 39 AI 视角的取舍

回到 [inference-filesystem-architecture.md](../inference-filesystem-architecture.md) 的演进路径：

#### 适合继续用 Ceph 的部分 ✅

- **Ceph RGW 作为模型权重归档 S3 兼容层**
- **CephFS 用于存储非 hot-path 数据**（metadata / 配置）
- **RBD 作为跨 worker checkpoint 共享**（snapshot 福利）
- **跨 region RGW 多 zone** 做模型分发

#### 不建议 Ceph 的部分 ❌

- **训练 hot path 数据**（不要把训练数据集直接放 CephFS hot 路径，加 NVMe staging 替代）
- **千卡 + RDMA 网络下的 checkpoint 高速写**（考虑 3FS / WekaFS）
- **复杂多租户 QOS**（QOS 不够细，引入 YARN / 自研 controller）
- **快速迭代的 ML 场景**：故障排查速度要求高，Ceph 的 PG state machine 学习曲线陡

#### 39 AI 6 个月后可能的迁移路径

```
当前（百卡）           6 个月后（千卡）
   │                       │
   ├─ Ceph 占 80%           ├─ Ceph 占 30%
   ├─ JuiceFS 占 0%         ├─ JuiceFS 占 40%
   ├─ 本地 NVMe 占 20%      ├─ 本地 NVMe 占 25%
   └─ WekaFS 占 0%          └─ WekaFS / 3FS 占 5%
```

Ceph **不会"消失"**，它从"主角"变成"配角"——这才是健康的演化。

---

### 12.8 心智模型总结

**Ceph 是什么**：通用分布式存储的**"OS 内核"角色**。

```
传统文件系统 (ext4)
    ↓ 做"通用"的 OS kernel
Linux 也有网络 / IO / 进程 / 文件系统
    ↓ 每个都不是最优
    ↓ 但胜在稳定 + 通用
```

Ceph 就像这样：
- 它**能**做块存储、文件存储、对象存储
- 它**能**做 replication、EC、cache tier
- 它**能**做 multi-site、multi-cluster

但**没有一项是顶尖的**——每个垂直方向都有更好的选择：
- HDFS 更适合大数据
- WekaFS / 3FS 更适合 AI 训练 hot path
- JuiceFS 更适合 POSIX + 小文件
- S3 + Lambda 更适合对象存储

**用 Ceph 的本质**：**选择稳 vs 选择快**。当下 39 AI 的 100 卡 Ceph 跑得不错——是因为**选稳**而不是**Ceph 跑得最快**。

---

> **本节反过来告诉面试者**：能讲清楚 Ceph 的边界，比能讲 Ceph 的优势更体现经验。下面是几个面试题，可以验证你是否真懂：

### 面试加问（基于本节）

1. **"Ceph 训练 hot path 慢，你怎么解决？"**
   - 答：把数据 stage 到本地 NVMe；用 JuiceFS / Alluxio 缓存；
   - 永远不要让 Ceph 在 hot path

2. **"Ceph MDS 挂了，业务能用吗？"**
   - 答：约 30-60 秒静默（failover + replay）
   - 应用必须 retry + idempotent

3. **"为什么 Ceph 不做 GPUDirect？"**
   - 答：OSD 是 user-space process，绑定 GPU device 难度大
   - 路径: OSD → kernel buffer → client → GPU；2 次 copy
   - 实际方案：让数据走 JuiceFS / 3FS

4. **"Ceph EC 为什么比 Replica 慢？"**
   - 答：写 1 GB = 计算 2 parity chunk（CPU bound）+ 写 6 OSD
   - 网络放大 1.5x + CPU ~ 2x

5. **"Ceph + S3 + JuiceFS 同时存在，meta 混乱怎么办？"**
   - 答：用 cAdvisor 元数据规范（Yu 2015）
   - 或者：有 1 个人专门维护 "数据目录" 文档

---

**结论**：Ceph 不是银弹，但在合适场景中是**性价比最高的解**。

## 13. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-14 | F1 | `pgid` 128bit → 64bit（32 pool + 32 ps）；EC 4+2 写放大 6GB → 1.5GB（省 50%）；jerasure 50ms → ~1000ms（ISA-L 才是 ~100ms） |
| 2026-08-14 | F2 | 50×8×4×3=480TB → 1600TB raw ≈ 533TB 可用；260 nodes=1PB → 94 nodes；MON 检测 30s → osd_heartbeat_grace 20s |
| 2026-08-14 | F2 | 50×8×4×3=480TB -> 1600TB raw ≈ 533TB 可用；260 nodes=1PB -> 94 nodes；MON 检测 30s -> osd_heartbeat_grace 20s |
| 2026-08-16 | V1 | §3.8 BlueStore tunable：删除不存在的 `osd_cache_size` / `bluestore_wal_threads` / `bluestore_wal_write_size` 参数；改为官方 `bluestore_cache_size` / `bluestore_throttle_*`；压缩默认值 snappy 说明（zstd CPU 开销高） |
| 2026-08-16 | V2 | §3.15 / §7.1 PG 公式勘正：`(replicas × OSDs × 100)/pool_size` -> 官方 `Total PGs = (OSDs × 100)/pool_size`（pool_size = 副本数或 K+M） |
| 2026-08-16 | V3 | 全文补行内脚注（Ceph 官方 Placement Groups 文档 / BlueStore config ref / CRUSH 论文 / Ceph PG states / Ceph releases）并新增"## 来源"节 |
| 2026-08-21 | V4 | §3.1.1 新增"五个核心组件：谁管什么"：OSD/MON/MGR/MDS/RGW 职责表 + 数据路径 vs 元数据路径 + 一次写入链路（与教材第 2 章对齐） |

---

## 来源

- [^crush-paper]: Weil et al., "CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data", SC 2006, https://www.ssrc.ucsc.edu/Papers/weil-sc06.pdf - CRUSH 算法原始论文（Sage Weil, UCSC）
- [^bluestore-config]: Ceph 官方文档 - BlueStore Configuration Reference, https://docs.ceph.com/en/reef/rados/configuration/bluestore-config-ref/ - 官方参数清单：`osd_memory_target`（默认 4Gi）、`bluestore_cache_size`（默认 0 → hdd 1Gi / ssd 3Gi）、`bluestore_cache_autotune`（默认 true）、`bluestore_compression_algorithm`（默认 snappy；官方明确"zstd 不推荐用于 BlueStore 小数据压缩"）、`bluestore_csum_type`（默认 crc32c）、`bluestore_min_alloc_size`（hdd/ssd 均 4Ki，Pacific+）、`bluestore_throttle_bytes`（默认 64Mi）、`bluestore_throttle_deferred_bytes`（默认 128Mi）。**不存在 `osd_cache_size` / `bluestore_wal_threads` / `bluestore_wal_write_size` 参数**（访问于 2026-08-16）
- [^pg-formula]: Ceph 官方文档 - Placement Groups, https://docs.ceph.com/en/latest/rados/operations/placement-groups/ - 原文："Total PGs = (OSDs × 100) / pool size"（pool size 为副本数或 K+M）；"This value should be rounded up to the nearest power of two"；`mon_target_pg_per_osd` 默认 100（推荐 200）；PG autoscaling 默认 `warn` 模式（访问于 2026-08-16）
- [^pg-states]: Ceph 官方文档 - Placement Groups states, https://docs.ceph.com/en/latest/rados/operations/pg-states/ - 完整 PG states 列表（Creating/Active/Clean/Degraded/Inconsistent/Peering/Recovering/Backfilling/Incomplete/Stale/Remapped/Scrubbing 等，17+ 状态）
- [^ceph-releases]: Ceph Releases, https://docs.ceph.com/en/latest/releases/ - 版本时间线：Luminous 12 (2017)、Nautilus 14 (2019)、Octopus 15 (2020)、Pacific 16 (2021)、Quincy 17 (2022)、Reef 18 (2023)、Squid 19 (2024)、Tentacle 20 (2025+)（访问于 2026-08-16）
- [^ec-jerasure]: Ceph Erasure Coding 文档, https://docs.ceph.com/en/reef/rados/operations/erasure-code/ - EC profile（jerasure / ISA-L / LRC 等）；k+m 参数与空间效率计算
- [^ceph-rbd]: Ceph RBD 文档, https://docs.ceph.com/en/latest/rbd/ - RBD 块设备、snapshot、clone、layering
- [^ceph-rgw]: Ceph RGW 文档, https://docs.ceph.com/en/latest/radosgw/ - S3/Swift 对象网关、multi-site 容灾
- [^ceph-mds]: CephFS 文档, https://docs.ceph.com/en/latest/cephfs/ - MDS 架构、active-active（Luminous+）、subvolume
- [^ceph-balancer]: Ceph Balancer 文档, https://docs.ceph.com/en/latest/rados/operations/balancer/ - 自动均衡（upmap / crush-compat mode）；`ceph balancer mode upmap`
- [^ceph-recovery]: Ceph Recovery/Backfill 文档, https://docs.ceph.com/en/latest/rados/configuration/osd-config-ref/ - `osd_max_backfills`（默认 1）、`osd_recovery_max_active`（默认 3）等恢复参数
- [^ceph-mon]: Ceph Monitor 文档, https://docs.ceph.com/en/latest/rados/configuration/mon-config-ref/ - MON quorum、heartbeat（`mon_osd_report_timeout` 默认 900s 等）

> 注：本文档 §4/§5/§6/§11 的排障命令、配置示例（ceph.conf / ec-profile / crush rule / rbd / radosgw-admin / cephfs subvolume / Rook）在撰写时已尽量对照 Ceph 官方文档；如与具体版本行为有出入，请以 docs.ceph.com 对应版本文档为准。本文是学习笔记性质，非 Ceph 官方文档替代品。
