# Ceph RADOS 写路径全栈教程

> **对应 SVG**：[打开 SVG](diagrams/22-ceph-rados-write-path.svg)
> **对应主文档**：§五 Phase 2 存储系统
> **配套知识库**：[docs/03-ceph-deep-dive.md](03-ceph-deep-dive.md)
> **学习目标**：能从白板画出 4MB 数据从 PyTorch DataLoader 写到 BlueStore disk 的完整 6 步链路，并讲清楚每一步的故障兜底

---

## 总：5 分钟理解 RADOS 写路径[^ceph-rgw]

### 1.1 一句话目标

> **让 client 写一个 4MB 对象，3 副本全部落盘且任意 1 副本丢失不丢数据，p50 ≤ 10ms，p99 ≤ 30ms。**

这个目标背后有 3 个工程难点：

| 难点 | 含义 | Ceph 的解法 |
|---|---|---|
| **一致性** | 3 副本不能各写各的 | Primary 并行复制 + 等全部 replica ack |
| **持久性** | 单 OSD 挂了不能丢数据 | PG log + BlueStore WAL 顺序写 |
| **自动恢复** | OSD down 后数据自动补齐 | MON 仲裁 + Recovery Engine |

### 1.2 一次 4MB 写入的总成本（理解延迟预算）

```
总延迟 p50 = 10 ms 拆解:
  ┌────────────────────────────────────────────────────┐
  │ librados 计算 PG + CRUSH select OSD    ~0.1 ms    │
  │ client librados 缓冲 / pool write     ~0.5 ms    │
  │ 网络 RTT client → primary             ~0.5 ms    │
  │ primary PG thread acquire + 排队     ~0.5 ms    │
  │ primary 写 BlueStore WAL (顺序)       ~5 ms     │ ← 主要耗时
  │ primary 并行复制到 2 个 replica        ~1.5 ms    │
  │ replica 写 WAL + fsync (并行)          ~3 ms     │
  │ primary commit + ack to client        ~0.5 ms    │
  └────────────────────────────────────────────────────┘
```

**关键洞察**：p50 的 80% 时间花在 **BlueStore WAL 顺序写**（HDD ~5ms，NVMe ~1ms）+ **主副本并行复制**。任何优化都要从这两个下手。

### 1.3 6 步链路全景（先看图）

```
┌────────────────────────────────────────────────────────────────┐
│ ① Client librados           计算 PG id, 选 primary OSD         │
│ ② MSGR (msgr v2)           client → primary (TCP/RDMA)         │
│ ③ Primary OSD 处理         PG thread, 写 WAL, replication       │
│ ④ Replica 并行复制        primary → 所有 replica (subop)        │
│ ⑤ Primary commit + ack     PG log 落盘, 回复 client            │
│ ⑥ MON/MGR + 恢复 + scrub   out-of-band 监控 + 自愈            │
└────────────────────────────────────────────────────────────────┘
```

> 📐 完整架构图（图片必须放 blockquote 外才能稳定渲染）：[打开 SVG](diagrams/22-ceph-rados-write-path.svg)
> <!-- fix E_render_b: 图片必须在 blockquote 外面才能稳定渲染 -->

<img src="diagrams/22-ceph-rados-write-path.svg" alt="Ceph RADOS Write Path" width="100%">

---

## 分：6 步链路详解

### 2.1 STEP 1 · Client 侧（librados）

#### librados 做了什么

```c
// 伪代码：librados 写一个 4MB 对象
int rados_write(rados_t cluster, const char *oid,
                const char *buf, size_t len) {
    // 1. 从 Cluster Map (cached) 拿 OSD map
    OSDMap *osdmap = cluster->osdmap;

    // 2. hash(oid) % pg_num → PG id (e.g., 4.1a)
    pg_t pg = calc_pg(oid, pool_id, pg_num);

    // 3. CRUSH(pg, osdmap) → OSD set (primary + replicas)
    //    acting set = [osd.12, osd.8, osd.24]
    vector<int> osds = crush_select(osdmap, pg, CRUSH_RULE);

    // 4. 选 primary (acting set 第一个)
    int primary = osds[0];  // osd.12

    // 5. write op 到 primary
    MOSDOp *op = build_op(oid, pg, buf, len);
    messenger->send(primary, op);  // async event-driven
}
```

#### 设计要点

| 组件 | 作用 | 关键参数 |
|---|---|---|
| **librados / librbd** | client SDK，提供 object/block/file API | librados 是底层，其他都基于它 |
| **Cluster Map cache** | client 缓存 OSD map，CRUSH 计算本地完成 | epoch 过期会重新拉 |
| **op pool** | librados 内置缓冲池，异步发送 | pool size = 默认 64 op |
| **CRUSH compute** | pseudo-random 选择 OSD，避免热点 | 输入: cluster map + rule + pg id |

#### 关键决策

- **客户端算 CRUSH vs 服务端算**：Ceph 选择客户端算，好处是减少 RTT 和 server 负载，代价是 epoch 必须及时同步（client 拿到过期 map 会写到已 down 的 OSD）。
- **客户端缓冲**：多个小写可以合并成 4MB stripe 对齐的大写，减少 PG log 开销。

#### 常见坑

- ❌ Cluster Map 过期：client 没及时更新 OSD map，写到已 down 的 primary → librados 收到 EAGAIN，需要 client 重试
- ❌ Buffer pool 太小：高并发时 op 排队，p99 飙升
- ❌ `rados_blacklist_op_prio` 没设：scrub / recovery 跟 client 抢 op

### 2.2 STEP 2 · MSGR 网络层

#### msgr 是什么

Ceph 自实现的 RPC 框架，不是 gRPC。每个 OSD 对之间一条长连接（基于 TCP 或 RDMA），event-driven 异步。

#### 一次写操作的"包"长什么样

```protobuf
// 伪 proto: MOSDOp
message MOSDOp {
    fixed64 client_incarnaton   // client 唯一标识
    fixed32 op_type = OP_WRITE
    object_t oid                // 对象名
    pg_t pg                      // PG id (4.1a)
    uint64_t offset              // 写偏移
    uint64_t length              // 写长度 (4MB)
    buffer_list payload          // 数据
    eversion_t version           // 期望 PG 版本（防 stale）
    uint32_t flags               // CEPH_OSD_FLAG_*
    Connection* conn_meta        // 用于 auth (cephx)
    uint32_t crc                 // 校验
}
```

#### 设计要点

| 项 | 典型值 | 选型原因 |
|---|---|---|
| 连接复用 | 每对 OSD-client 单连接 | 减少 handshake 开销 |
| TCP vs RDMA | TCP 默认；RDMA 需额外配置 | RDMA 延迟低但需 RDMA-capable NIC |
| 加密 | cephx (对称密钥，rotating master key) | 跟 SSL/TLS 性能 trade-off |
| CRC | payload 校验 | 防网络 bit flip |
| Async | 全部 event-driven (AsyncMessenger + epoll/io_uring) | 单线程撑 10K+ QPS |

#### 常见坑

- ❌ 单连接 OSD 太多：1 个 client 进程 → 几百 OSD → 几百 socket → fd 上限
- ❌ TCP_NODELAY 没设：小消息受 Nagle 影响，p99 抖动
- ❌ 跨 AZ RTT 50ms：3 副本链路 p99 直接爆 100ms+

### 2.3 STEP 3 · Primary OSD 处理

#### OSD 进程结构（一个 OSD = 一个进程）

```
OSD.osd.12 进程
├─ PG thread pool (default 2 threads/PG)
│  └─ 处理 client op
├─ RepNotifier (复制通知器)
├─ Recovery thread (后台)
├─ Scrub thread (后台)
├─ Heartbeat thread (向 MON + 邻居 OSD 报告)
└─ BlueStore / FileStore (本地存储引擎)
```

#### Primary 处理一个写 op 的步骤

```c
// 伪代码：PG thread handle_write_op
void handle_write_op(MOSDOp *op) {
    PG *pg = get_pg(op->pg);  // PG 4.1a

    // 1. acquire PG lock (per PG)
    pg->lock.lock();

    // 2. 检查 op 是否合法
    if (op->version < pg->info.version) {
        pg->lock.unlock();
        reply_stale(op);  // reject
        return;
    }

    // 3. 加到 op queue (在途 op 列表)
    pg->ops_in_progress.push_back(op);

    // 4. 写 BlueStore WAL (write-ahead log)
    //    WAL 是顺序写，对 HDD 友好 (~5ms)，NVMe (~1ms)
    bluestore->append_wal(op->payload, op->version);

    // 5. 构造副本 subop，并行转发到所有 replicas
    for (int i = 1; i < osds.size(); i++) {
        int replica = osds[i];  // 先 osd.8, 再 osd.24
        MOSDRepOp *rep_op = build_rep_op(op, replica);
        messenger->send(replica, rep_op);
    }

    // 6. 等所有 replica ack（block current op）
    pg->op_cond.wait_for_all_acks();

    // 7. 写 PG log commit (标记 op 完成)
    pg->info.last_complete = op->version;

    // 8. 应用 apply: 把对象从 WAL 写到 BlueStore main column
    //    (后台 batch async apply, 不阻塞 client)
    bluestore->queue_apply(op);

    // 9. ack to client
    messenger->send(client, MOSDOpReply{success});

    // 10. release PG lock
    pg->lock.unlock();
}
```

#### 设计要点

| 组件 | 作用 | 关键参数 |
|---|---|---|
| **PG thread pool** | 一个 PG 一个 thread 处理 op | threads_per_shard = 2 (default) |
| **op queue** | 在途 op 列表 + ack 等待 | conditional variable |
| **BlueStore WAL** | 顺序写，所有 op 先落 WAL 再 apply | size 默认 10% 容量 |
| **RepNotifier** | 追踪哪个 op 哪个 replica 已 ack | epoch 严格匹配 |

#### 关键决策

- **WAL + 后台 apply**：client 拿到 ack 后，data 不一定已写到 main data column；挂了重启从 WAL recover
- **主副本并行复制**：primary 把 subop 并行发给所有 replicas，总延迟 ≈ max(replica fsync)；不存在 "chain 串行转发" 模式，这是误解
- **PG lock per PG**：同一 PG 的 op 串行，不同 PG 并行；这是 "PG 是 RADOS 并发单位" 的核心

#### 常见坑

- ❌ PG 太多（>200 per OSD）：thread 切换开销，p99 抖
- ❌ WAL 在 HDD 上：每次 op fsync 5ms，p99 直接 50ms+
- ❌ 副本放同一故障域：同机/同 rack 全挂 = 数据丢
- ❌ `osd_op_queue_mclock` 默认配置：高负载下 PG 排队不可控

### 2.4 STEP 4 · Replica 链（最影响 p99）

#### Replica 收到 MOSDRepOp 后做什么

```c
// 伪代码：Replica handle MOSDRepOp
void handle_rep_op(MOSDRepOp *rep_op) {
    PG *pg = get_pg(rep_op->pg);

    pg->lock.lock();

    // 1. 写自己的 BlueStore WAL
    bluestore->append_wal(rep_op->payload, rep_op->version);

    // 2. fsync WAL (保证 durable)
    bluestore->fsync_wal();

    // 3. ack 回 primary
    MOSDOpReply *ack = build_ack(rep_op->version, ack_success);
    messenger->send(primary, ack);

    // 4. ack 回 primary (所有 replica 并行 ack, 无 next_replica 转发)
    MOSDOpReply *ack = build_ack(rep_op->version, ack_success);
    messenger->send(primary, ack);
    // 注意: replica 不等任何后续转发, 直接返回; primary 统一等所有 ack

    pg->lock.unlock();
}
```

#### 复制模型：Primary 并行 fan-out（没有 chain）

| 模式 | 流程 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **Parallel fan-out (Ceph 唯一模式)** | primary → 所有 replica 同时 | 总延迟 = max(replica fsync) | 最慢副本决定 p99 | 所有规模 |

Ceph 没有 "chain 串行复制" 模式：primary 用 subop 并行发给所有 replica，各自写 WAL 后并行 ack，primary 收齐后 commit。replica 之间互相不转发。

#### 设计要点

- **Subop 并行下发**：primary 同时向所有 replica 发 subop，避免串行延迟叠加
- **Replicas 独立 fsync**：每个 replica 各自 WAL fsync 后单独 ack，不依赖其他 replica
- **WAL fsync 是关键**：没 fsync 的 ack 是不安全的，宕机会丢

#### 常见坑

- ❌ WAL 没配 SSD：HDD 上 fsync 5ms，3 副本并行 = 5ms（同一慢副本）
- ❌ 副本全在同一 rack：rack down = 数据丢
- ❌ `osd_client_message_cap` 设太大：内存爆

### 2.5 STEP 5 · Commit + Ack

#### Primary 收集 ack 后 commit

```c
// Primary ack collector
void on_replica_ack(MOSDOpReply *ack) {
    PG *pg = get_pg(ack->pg);
    pg->acks_received[ack->replica_id]++;

    // 所有副本 ack 收到 → commit
    if (all_replicas_acked(ack->op_version)) {
        pg->info.last_complete = ack->op_version;
        pg->info.last_update = ack->op_version;
        pg->log.dirty.push_back(op);  // PG log

        // 触发 apply (后台)
        pg->queue_apply(op);

        // ack to client
        messenger->send(client, MOSDOpReply{success, ack->op_version});

        // 唤醒等待的 op
        pg->op_cond.notify_all();
    }
}
```

#### 设计要点

| 步骤 | 含义 | 重要性 |
|---|---|---|
| **last_complete** | PG log 标记这个 op 之前的所有 op 都已 commit | client 拿 ack 的语义保证 |
| **last_update** | 最新写入的版本号 | 用于 epoch 检查 |
| **apply** | 把 op 从 WAL 搬到 main data column | 不阻塞 client，后台 batch |
| **client ack** | 告诉 client 写入完成 | client 可以放心应用 |

#### 关键决策

- **PG log 不立即 fsync**：在 Ceph 中，PG log 也在 BlueStore WAL 里，所以 commit 意味着 WAL 写入；如果有 replica ack 了，data 不会丢
- **Apply 异步**：client 不等 apply 完成（这让 WAL 顺序写够快）

### 2.6 STEP 6 · MON / MGR / Recovery / Scrub（控制平面）

#### MON 的角色

Ceph MON 是 Paxos 仲裁的元数据服务，存 **3 张关键 map**：
- **monmap**：MON 集群拓扑
- **OSD map**：所有 OSD 状态 + CRUSH rule
- **PG map**：PG 状态（active+clean, active+replay, etc.）

OSD 心跳每 6 秒一次，连续 miss 超过 `osd_heartbeat_grace`（默认 20s，即约 3-4 次）→ MON 标记 OSD down。

#### Recovery 触发流程

```
OSD.osd.24 down
    ↓ MON: epoch++ 发布新 OSD map
    ↓ PG 4.1a 的 primary (osd.12) 收到 epoch 变化
    ↓ primary 启动 peering: 跟现存的 replicas (osd.8) 协商 PG log
    ↓ PG state: active+replay+down → active+undersized+remapped
    ↓ 持续接收 client write (degraded mode, 2 副本)
    ↓ 当 osd.24 替换 OSD 上线后: backfill 开始
    ↓ 从 osd.8 拉数据 → 新 OSD → PG state: active+clean
    ↓ 影响: backfill 期间 IO 降级 30%+
```

#### Scrub 触发

```
每日 light scrub: 对比 PG 内各副本的 object metadata (size, mtime)
每周 deep scrub: 对比每个字节的 checksum (CRC32C)
发现 mismatch: PG state: active+inconsistent+scrubbing+deep+repair
修复: 用权威副本（acting set 第一个）的数据覆盖不一致副本
```

#### 关键参数

| 参数 | 默认 | 调优建议 |
|---|---|---|
| `osd_heartbeat_grace` | 20s | 大集群可调到 30-60s |
| `osd_recovery_sleep` | 0 | 0 (无 sleep)，训练期间可设 0.1 减 IO 抢占 |
| `osd_scrub_sleep` | 0 | 同上 |
| `osd_client_message_cap` | 100 | 高并发客户端可调到 200 |
| `osd_pg_bits` | 6 | 大 PG 池可调 |

---

## 总：实战 + 故障 + 面试

### 3.1 上线前 checklist

- [ ] **CRUSH rule 验证**：`ceph osd tree` + `ceph osd crush rule dump`，确保副本跨 rack/host
- [ ] **副本数 ≥ 3**：`ceph osd pool get poolname size`，AI 训练建议 3 或 EC 4+2
- [ ] **min_size ≥ 2**：`ceph osd pool get poolname min_size`，避免脑裂时丢数据
- [ ] **WAL 在 NVMe**：`ceph daemon osd.N dump_bluestore` 看 WAL 在哪块盘
- [ ] **PG 数算对**：`pg_num = (OSD_num × 100) / replica / pool_count`（每 PG < 100 OSD）
- [ ] **scrub / recovery 限速**：训练期间 `osd_recovery_sleep = 0.1`，避免抢 IO
- [ ] **MON 5 个**（3 不够）：大集群 ≥ 5 MON，跨 rack 部署
- [ ] **cephx enabled**：生产必须开
- [ ] **msgr v2**：`ceph config dump | grep ms_cluster_mode`，默认 v2

### 3.2 排障 Runbook

#### 症状 1：客户端写入慢（p99 > 50ms）

```
Step 1: ceph daemon osd.N perf dump | grep op_latency
        → 看 apply_latency / commit_latency
Step 2: 看 WAL 是否在 HDD
        → ceph daemon osd.N dump_bluestore
        → WAL 必须在 NVMe（~1ms），HDD 上 ~5ms
Step 3: 看网络 RTT
        → ceph daemon osd.N perf dump | grep msgr
        → 看 client → primary 和 primary → replica RTT
Step 4: PG 数量是否过多
        → ceph pg dump | grep pg_state
        → 每 OSD 超过 200 PG 性能下降
Step 5: 检查是否有慢副本拖累
        → ceph osd perf 看慢 OSD
        → 跨 AZ 时检查 RTT，慢副本决定 p99
```

#### 症状 2：训练时 s3 / rbd IO hang

```
Step 1: 看 cluster 健康
        → ceph -s, ceph health detail
Step 2: 看 stuck PG
        → ceph pg dump_stuck
Step 3: 看 OSD down
        → ceph osd tree | grep down
Step 4: 看 client librados op 排队
        → rados bench --no-read --no-write  # 测基准
Step 5: 看 MON quorum
        → ceph mon stat
```

#### 症状 3：恢复速度慢 / 训练 IO 被抢

```
Step 1: 看 recovery 状态
        → ceph -s | grep recovery
Step 2: 限速
        → ceph config set osd osd_recovery_sleep 0.1
        → ceph config set osd osd_scrub_sleep 0.1
Step 3: 临时禁用 deep scrub
        → ceph osd set noscrub
        → ceph osd set nodeep-scrub
```

### 3.3 性能基准

| 场景 | 期望 | 失败排查 |
|---|---|---|
| 4MB 顺序写 (3 副本, NVMe WAL) | p50 ≤ 10ms, p99 ≤ 30ms | WAL 在 HDD / 慢副本 |
| 4MB 顺序读 (从 primary) | p50 ≤ 5ms | OSD load 高 / network RTT |
| 小写 (4KB) p99 | ≤ 2ms | client pool 配置 / batch 不够 |
| Recovery 吞吐 (per OSD) | 100-500 MB/s | recovery_sleep 太长 / disk 慢 |
| Scrub 不影响 client IO | < 10% 性能损失 | scrub 跟 client 同 priority |

### 3.4 面试押题 10 题

1. **Ceph 写一个对象，client 到落盘经历几步？**
   → 6 步：librados 算 PG → msgr 发 primary → primary 写 WAL → 并行复制 subop 到所有 replica → replica 写 WAL fsync → primary 收齐 ack commit。
2. **Ceph 副本复制是串行还是并行？**
   → 并行 fan-out。primary 同时向所有 replica 发 subop，各自 fsync 后并行 ack，primary 收齐后 commit，总延迟 ≈ max(replica fsync)。Ceph 没有 chain 串行模式。
3. **WAL 是什么？为什么必须 NVMe？**
   → Write-Ahead Log，所有 op 先写 WAL 再 apply；保证 crash 后能从 WAL 重放。NVMe 上 fsync ~1ms，HDD 上 ~5ms。
4. **PG lock 是什么？为什么 per PG？**
   → 同一 PG 的 op 必须串行（否则 PG log 乱序）；不同 PG 可以并行。per PG 锁保证一致性同时最大化并发。
5. **Cluster Map 过期会怎样？**
   → client 拿到旧 epoch 的 OSD map，CRUSH 选到已 down 的 primary → librados 返 EAGAIN → client 重试（librados 内部有 retry，但有上限）。
6. **OSD down 后 PG 怎么恢复？**
   → MON epoch++ 发布新 OSD map → primary 触发 peering → 跟现存 replicas 协商 PG log → 状态变 active+undersized+remapped → 接收 degraded 写 → backfill 完成 → active+clean。
7. **为什么 min_size 不能等于 size？**
   → min_size 是 degraded 模式下还能写入的最小副本数；size 是正常副本数。如果 min_size = size，副本 down 时写入直接失败，集群容易不可用。AI 训练常用 size=3, min_size=2。
8. **Ceph 怎么避免脑裂（split-brain）？**
   → MON 仲裁（少数服从多数）；PG log 严格 epoch 检查；如果副本之间无法 quorum，PG 进入 down 状态，写入拒绝。
9. **PG 数怎么算？**
   → 经验公式：`(OSD_num × 100) / replica_size / pool_count`。例如 100 OSD × 3 副本 ÷ 10 pool = 333 PG/per pool。每 PG 分到约 100 OSD，每 OSD 约 100 PG。
10. **Ceph 的写放大是多少？**
    → 理论 3 倍（3 副本 × 1 写）；实际 3-5 倍（含 WAL 写、PG log 写、scrub 修复、recovery 拉数据）。

### 3.5 进阶：5 步实操实验

```bash
# 1. 起一个 5 节点 Ceph cluster (用 cephadm 或 vstart)
mkdir ceph && cd ceph
curl -L https://github.com/ceph/ceph/archive/refs/tags/v18.2.0.tar.gz | tar xz
cd ceph-18.2.0
./do_cmake.sh
cd build
../src/vstart.sh -d -n 5  # 5 OSD in 5 daemons, 1 mon, 1 mgr

# 2. 创建测试 pool
ceph osd pool create testpool 32 32
ceph osd pool set testpool size 3 min_size 2

# 3. 跑写入基准
rados bench -p testpool 30 write --no-cleanup
# 期望 ~5-10ms p50

# 4. 看 PG 状态
ceph pg dump | grep testpool
ceph pg stat testpool

# 5. 模拟 OSD down
ceph osd down 0
# 看 client IO: rados bench -p testpool 10 write
# 看恢复: ceph -s (recovery active)

# 6. 恢复
ceph osd up 0
ceph -w  # 看 backfill progress
```

---

## 附录：本教程与其它文档的关系

```
总（5 分钟）     ← 本教程 §1
  ↓
分（30 分钟）    ← 本教程 §2 + docs/03-ceph-deep-dive.md §3（CRUSH）+ §5（PG 状态）
  ↓
总（10 分钟）    ← 本教程 §3 + docs/12-prometheus-monitoring.md §4.5（Ceph 指标）
```

**前置知识**：
- CRUSH 算法 → [docs/03-ceph-deep-dive.md §3.2](03-ceph-deep-dive.md)
- PG 状态机 → [docs/03-ceph-deep-dive.md §4](03-ceph-deep-dive.md)
- BlueStore 内部 → [docs/03-ceph-deep-dive.md §6](03-ceph-deep-dive.md)

**配套 SVG**：[打开 SVG](diagrams/22-ceph-rados-write-path.svg)

---

## 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | 初版 | 创建 Ceph RADOS 写路径教程（22-ceph-rados-write-path-tutorial.md），配套 SVG #22，按总-分-总结构 |
| 2026-08-14 | F1 | §写路径 Ceph 复制：chain 串行 → **primary 并行 fan-out subop**（无 chain 模式，总延迟≈max fsync）；osd_heartbeat_grace 30s → 20s（约 3-4 次 miss） |


---

## 来源

本文是教学性教程，结构化讲解 RADOS 写路径六步流程。事实性主张主要参考已验证的 Ceph 知识库文档（docs/03-ceph-deep-dive.md）和 Ceph 官方文档（docs.ceph.com）。

- [^ceph-rgw]: Ceph RGW / RADOS 官方文档, https://docs.ceph.com/en/latest/rados/ - librados / librbd / Messenger v2 / BlueStore / PG log 等核心概念（访问于 2026-08-16）
- [^bluestore]: Ceph BlueStore 文档, https://docs.ceph.com/en/latest/rados/configuration/bluestore-config-ref/ - BlueStore WAL / RocksDB / 校验和 等
- [^crush-paper]: Weil et al., "CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data" (SC 2006), https://www.ssrc.ucsc.edu/Papers/weil-sc06.pdf - CRUSH 算法原始论文（Sage Weil, UCSC）
- [^msgr-v2]: Ceph Messenger v2 协议, https://docs.ceph.com/en/latest/rados/configuration/network-config-ref/ - msgr v1/v2 区别、RDMA 支持、CephX 认证
- [^paxos]: Ceph MON 共识（基于 Paxos 变体）, https://docs.ceph.com/en/latest/rados/configuration/mon-config-ref/ - MON 仲裁、leader election、quorum
- [^tuning]: 性能调优经验值（如 1.2 节的延迟数字）属工程估算，依硬件（HDD vs NVMe）和网络条件差异显著；具体数字以实际部署 + `ceph bench` 基准为准

（其他具体技术声明如 OSD 守护、PG 副本机制、replica ack 流程等已在 03-ceph-deep-dive.md 中通过实测或官方文档逐条核实；本教程不重复展开）
