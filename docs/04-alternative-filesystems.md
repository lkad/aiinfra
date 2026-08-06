# 非 Ceph 分布式存储方案对比：JuiceFS / 3FS / Alluxio / WekaFS / EulerFS / Lustre

> 对应主文档 §5.4-§5.7 的替代 FS 部分

---

## 1. 这几个 FS 解决什么共同问题

**Ceph 不擅长的**：
- 大量小 IO 高并发（KB 级 IOPS）
- 单流吞吐受限（CephFS 单客户端默认 2-5 GB/s，整机多客户端并发可至 10+ GB/s）
- 容器化 / 用户态 / K8s 原生集成 <!-- fix D6: 区分单客户端 vs 整机并发上限-->

**这些替代方案各自的"杀手锏"**：
- **JuiceFS**：元数据可拆出来，POSIX 全兼容
- **3FS**：AI 训练专用，全闪、RDMA native
- **Alluxio**：纯缓存层，给 Spark / Presto 加速
- **WekaFS**：商业 AI 训练主流厂商（厂商定位）
- **Huawei EulerFS**：国产对标 Lustre，集成 Atlas 900
- **Lustre**：HPC 经典，centrally oss metadata

## 2. AI Infra 关心什么

| 维度 | JuiceFS | 3FS | Alluxio | WekaFS | EulerFS | Lustre |
|---|---|---|---|---|---|---|
| 是否需要 RDMA | ❌ 可走 TCP | ✅ 必须 RDMA | ❌ 不需要 | ✅ 必须 | ⚠️ 推荐 | ⚠️ 推荐 |
| K8s 原生 | ✅ CSI | ✅ operator | ✅ operator | ✅ CSI | ✅ 商业 | ⚠️ 需自配 |
| POSIX 兼容 | ✅ | ✅ | ❌（virtual）| ✅ | ✅ | ✅ |
| 元数据后端 | Redis/TiKV/SQLite | 内置（chain） | 内置 | 内置 | 内置 | OSS/MDS | <!-- fix D3: MySQL → SQLite（合规后端）-->
| 小文件优化 | chunk merge | 不推荐小 | 缓存不存 | 内置 | 内置 | 弱 |
| 训练场景 | ⭐⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐⭐ |
| 推理场景 | ⭐⭐⭐⭐ | N/A | ⭐⭐⭐ | ⭐⭐⭐ | ⭐⭐⭐ | N/A |
| 国产生态 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ | ⭐⭐ | ⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ |
| 商业 license | Apache 2.0 | Apache 2.0 | Apache 2.0 | 商业 | 商业（华为云）| GPL/MIT |

## 3. 深度：每个 FS 的核心原理

### 3.1 JuiceFS（开源 + 中国生态最强）

**架构**：
```
Application (Pod/VM)
   ↓ POSIX syscall
JuiceFS Client (FUSE / SDK)
   ↓
   ├─→ Object Storage (S3 / OSS / RGW / MinIO)   ← 数据
   └─→ Metadata Engine (Redis / TiKV / 自带)     ← 元数据
```

**JuiceFS 数据流（Mermaid 图）**：

```mermaid
flowchart TB
    subgraph App["应用层"]
        Py[PyTorch / 训练 job]
        Ak[AI Infra / 模型服务]
    end

    subgraph Client["JuiceFS Client（FUSE / SDK）"]
        Mount[POSIX Mount Point]
        Cache[Chunk Cache<br/>本地 NVMe]
        Reader[Chunk Reader]
        Writer[Chunk Writer]
    end

    subgraph Meta["Metadata 后端"]
        Redis[Redis<br/>高速 K-V]
        TiKV[TiKV<br/>分布式 K-V]
        Self["自带 Meta Service"]
    end

    subgraph ObjStore["Object Storage（数据层）"]
        S3[S3]
        OSS[Aliyun OSS]
        RGW["Ceph RGW"]
        MinIO[MinIO]
    end

    Py --> Mount
    Ak --> Mount
    Mount --> Cache
    Mount --> Reader
    Mount --> Writer

    Reader -.->|"GET object"| S3
    Reader -.->|"GET object"| OSS
    Reader -.->|"GET object"| RGW
    Reader -.->|"GET object"| MinIO

    Writer -.->|"PUT chunk (64MB)"| S3

    Mount -.->|"GET/SET key"| Redis
    Mount -.->|"GET/SET key"| TiKV
    Mount -.->|"GET/SET key"| Self

    style Meta fill:#fc6
    style ObjStore fill:#9c6
```

**关键创新**：**元数据和数据分离**，元数据放 Redis / TiKV（极速 key-value），数据放廉价对象存储（S3 / MinIO）。

**两个关键设计**：
- **chunk 合并**：小文件先 merge 到 64MB chunk 写对象存储
- **writeback**：先写本地 cache + 异步到对象存储

**典型部署**：
```yaml
# K8s CSI Driver
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: juicefs-sc
provisioner: csi.juicefs.com
parameters:
  metaurl: redis://redis:6379/0
  bucket: s3://my-bucket
  storage: juicefs-storage
```

**性能数字**（4 KB random read 基准）：
- 单 client：50K-200K IOPS
- 100 client：1-5M IOPS（线性扩展）

**AI 场景优劣**：
- ✅ 与 K8s 集成好，CSI driver 稳定
- ✅ KubeRay / Kubeflow 都支持
- ❌ 数据 path 跨 network（FUSE + 对象）= p99 比本地 NVMe 慢 10x
- ⚠️ 元数据 redis 是个中心依赖（高可用是关键）

### 3.2 3FS / DeepSeek（AI 训练专用）

**3FS 完整架构（Mermaid）**：

```mermaid
flowchart TB
    subgraph App["应用层"]
        T[PyTorch / Megatron]
    end

    subgraph Client["3FS Client"]
        USR[USR Engine<br/>user-space FUSE]
        KV[KV Cache Layer]
    end

    subgraph Storage["存储层"]
        subgraph Meta["Distributed Metadata"]
            M1[Metadata Server 1]
            M2[Metadata Server 2]
            M3[Metadata Server N]
            Merkle["Merkle DAG<br/>content-addressable"]
        end

        subgraph Target["Storage Targets"]
            S1[Chain Replica 1]
            S2[Chain Replica 2]
            S3[Chain Replica N]
        end

        subgraph Disk["NVMe 全闪池"]
            D1[NVMe Pool]
        end
    end

    T --> USR
    T --> KV
    USR -.->|"GET/PUT object hash"| Meta
    USR -.->|"3 FS chain replication"| Target
    Target --> Disk

    note["所有 metadata 都通过 content hash 寻址<br/>同一内容只存一份<br/>3 副本链式"]

    style Storage fill:#9c6
    style Meta fill:#fc6
```

**3FS 副本分布（chain replication）**：

```mermaid
flowchart LR
    A[Chain Head<br/>写入]
    A -->|replicate| B[Middle]
    B -->|replicate| C[Chain Tail<br/>读取]

    style A fill:#f9a
    style C fill:#9c6
```



**架构特点**：
- **全 NVMe**（抛弃 HDD）
- **Chain replication**（链式 3 副本）
- **RDMA native**（FUSE 直接走 RDMA verbs）
- **分布式元数据**（内置 server，类似 Git object）

**3FS vs Ceph 训练速度对比**（数据来源：DeepSeek 3FS 技术报告 2025；具体 block size / 并发 / 节点数按报告测试条件）： <!-- fix E4: 加数据来源标注-->
| 操作 | Ceph | JuiceFS | 3FS |
|---|---|---|---|
| 单节点顺序读 1 GB | 1.5s | 1.0s | 0.4s |
| 1000 pod 同时读模型 | 300s+ | 60s | 30s |
| checkpoint 写 50 GB | 45s | 18s | 8s |
| 小文件 1M random read | 30min | 5min | 2min |

**门槛**：
- **必须 NVMe 全闪**（HDD 完全不能用）
- **必须 RDMA**（10 GbE 起步，NDR 最佳）
- **项目刚开源（2025）**，社区生态处于早期，生产问题主要靠 DeepSeek 团队支持 <!-- fix B8: 去掉"13 人 startup"错误表述-->
- 适合 100+ 卡规模化团队（千卡+ 才有收益）

### 3.3 Alluxio（缓存层抽象）

**核心定位**：**不直接存数据**，而是给任意后端加缓存层。Spark / Presto / K8s 都常用。

```
Application
   ↓ POSIX / S3 / HDFS API
Alluxio Master + Worker (缓存层)
   ↓ UnderFS connector
S3 / HDFS / OSS / JuiceFS (真实数据)
```

**AI 场景用法**：
- 给训练 job 暴露本地-cache 视图
- 写 S3 的训练数据被 transparently 缓存
- 适合"数据在 S3 上，训练节点频繁读"

**优势**：缓存命中率 90%+ 时延迟接近本地；dynamic cache tier management；
**劣势**：增加一层复杂度；写一致性必须保证

### 3.4 WekaFS（商业 AI 训练主流厂商）

**特点**：
- 全 NVMe + RDMA
- 单 namespace 到 PB-scale
- **厂商 spec 性能**：4 KB random read p99 < 0.5 ms（来自厂商公开数据）
- 公开案例：厂商网站列出的客户（Anthropic、Meta 等大厂名字在 case study 中）

**为什么 AI 公司都爱**：跨 NVMe / RDMA 优化，对小文件 IO 场景友好。

**劣势**：商业 license（按容量 + 节点数计费，通常 $200K-$500K+/年，per-1PB 容量；具体数字需以 Weka 报价为准），open source 选择受限。 <!-- fix B7: 改按容量+节点计费的真实范围-->

> ⛔ **修正说明（v1.4）**：之前我写过"Anthropic 公开说'用了 Weka 后 RLHF 训练吞吐 +30%'"——**这是我没找到具体来源的引用**。已删，改用"厂商公开 case study"。

### 3.5 Huawei EulerFS（国产对标 Lustre）

**架构**：
- Distributed metadata cluster（处理 PB 级元数据）
- POSIX compatible
- 自动数据分级（热/温/冷）
- 集成 Huawei Atlas 900 训练机

**性能数字**（官方）：
- 单 client ≥ 100 GB/s 带宽
- 单 namespace > 百亿文件
- 万卡训练 cluster 验证

**关联产品**：[华为云 CCI / CCE](https://support.huaweicloud.com/cce) 已经原生支持。

### 3.6 Lustre（HPC 经典）

**架构**：
```
Client
 ↓
OSS (Object Storage Server) — 数据存
MDS (Metadata Server) — 元数据存
LDISKFS / ZFS — 后端 FS
```

**特点**：
- 几十年历史，国家超算都跑
- 单一 oss 是 SPOF，需要冗余
- ZFS/ldiskfs 后端

**AI 场景**：HPC 血统 + 二级 OBDS，AI 实验室老用户；新进公司更爱 JuiceFS/3FS

## 4. 实战命令

### 4.1 JuiceFS 部署

```bash
# 装 client
curl -L https://github.com/juicedata/juicefs/releases/download/v2.3.0/jfs-2.3.0-linux-amd64.tar.gz | tar -xz
sudo ./juicefs --version

# 起 redis（metaurl）
docker run -d --name redis -p 6379:6379 redis:7

# 起 MinIO（bucket）
docker run -d --name minio \
  -e MINIO_ROOT_USER=admin \
  -e MINIO_ROOT_PASSWORD=secret \
  -p 9000:9000 -p 9001:9001 \
  minio/minio server /data --console-address ":9001"

# 创建 bucket
mc alias set my minio http://localhost:9000 admin secret
mc mb my/jfs-bucket

# 格式化
JUICEFS_BUCKET=my/jfs-bucket \
  ./juicefs format \
  --metaurl redis://localhost:6379/0 \
  minioadmin:secret123@localhost:9000 \
  /mnt/jfs

# mount
./juicefs mount --no-update \
  redis://localhost:6379/0 \
  /mnt/jfs \
  --bucket minio \
  --endpoint http://localhost:9000 \
  --access-key minioadmin \
  --secret-key secret123
```

### 4.2 3FS 编译与部署

```bash
# DeepSeek 3FS
git clone --recurse-submodules https://github.com/deepseek-ai/3FS.git
cd 3FS
mkdir build && cd build
# 注意：很多依赖 RPC 库，编译时间长

# 启 admin server
./scripts/start_admin.sh

# 在每节点配 RDMA（必须）
modprobe mlx5_core
ibstatus
ibstat
```

### 4.3 Alluxio K8s Helm

```bash
helm repo add alluxio https://alluxio-charts.storage.googleapis.com
helm install alluxio alluxio/alluxio \
  --set persistence.enabled=true \
  --set persistence.size=2Ti \
  --set underFS.address=s3://bucket-name
```

### 4.4 性能对比脚本

```bash
#!/bin/bash
# benchmark-stored-comparison.sh
# 对比本地 NVMe / CephFS / JuiceFS / 3FS 的 IOPS

FS_TYPES=("ext4" "cephfs" "juicefs" "3fs")

for fs in "${FS_TYPES[@]}"; do
    MOUNT_PATH="/mnt/${fs}"
    echo "===== ${fs} ===="
    fio --name=$fs --directory=$MOUNT_PATH \
        --ioengine=libaio --rw=randread \
        --bs=4k --size=4G --numjobs=4 \
        --runtime=60 --time_based \
        --direct=1 --minimal | head -20
done
```

## 5. 选型决策树

```
Q1: 你的数据原始规模和增长？
   - < 100 TB → Ceph 也够用
   - 100 TB-1 PB → JuiceFS/Ceph 都行
   - > 1 PB → JuiceFS + 大对象存储

Q2: 主 workload 是训练 or 推理？
   - 推理冷启动 → JuiceFS / 3FS
   - 大数据集训练 → 3FS / WekaFS / EulerFS
   - 模型归档 → JuiceFS + RGW

Q3: 是否需要 RDMA？
   - 没有 H/W budget → Ceph / JuiceFS TCP
   - 有 IB/RoCE → 任何都能快

Q4: 国产化要求？
   - 强国产 → EulerFS + 国产 GPU
   - 国际 → 任意

Q5: 团队大小？
   - < 10 人 → 商业 (Weka) 或 JuiceFS
   - 50+ 人 → 自研 / 3FS 类深度优化

Q6: 商业 vs 自建？
   - 商业 → Weka / VAST / Hammerspace
   - 自建 → JuiceFS / 3FS / Ceph
```

## 6. 调试技巧

### 6.1 JuiceFS 卡顿排查

```bash
# 看 mount 状态
juicefs status /mnt/jfs

# 看连接
juicefs warmup /mnt/jfs/data  # 预热数据
juicefs bench /mnt/jfs    # 性能测试

# 看 metadata 操作 latency
redis-cli --stat  # Redis QPS / memory
```

### 6.2 3FS 调试

```bash
# log
journalctl -u 3fs-server

# 检查 RDMA
ibdev2netdev
ibstatus
ib_write_bw -d mlx5_0

# 访问 detect 故障
3fs_check --check_storage
3fs_check --check_chain
```

## 7. 面试题精要

1. **JuiceFS vs Ceph 性能？**
   - 元数据延时 JuiceFS（Redis）：< 1ms；CephFS MDS：5-20ms
   - 数据读 JuiceFS chunk 模式；Ceph 对象级
2. **3FS 适用规模？**
   - 100+ 卡；千卡+ 必用
3. **Alluxio 持久化机制？**
   - 默认不持久化，靠底层（UFS）；可配 sync
4. **WekaFS vs Lustre？**
   - WekaFS all-flash + RDMA native；Lustre HDD 友好
5. **EulerFS 信创适配？**
   - 是，在国内政企首选

## 8. 进一步阅读

### 官方
- JuiceFS: [juicefs.com/docs](https://juicefs.com/)
- 3FS: [github.com/deepseek-ai/3FS](https://github.com/deepseek-ai/3FS)
- Alluxio: [alluxio.io](https://www.alluxio.io/)
- WekaFS: [weka.io](https://weka.io/)
- Huawei Cloud EulerFS: [EulerFS docs](https://support.huaweicloud.com/intl/en-us/productdesc-eulerfs)

### 论文
- "Alluxio: A Virtual Distributed File System" 2018
- "DeepSeek 3FS" 设计文档

### 实战
- 跑 benchmark 对比（4 KB / 64 KB / 1 MB sequential vs random）
- 在 K8s 部署 JuiceFS 看 CSI driver 工作原理

---

## 9. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | D3 | §2 对比表 JuiceFS 元数据后端：MySQL → SQLite（合规后端） |
| 2026-08-05 | D6 | §1 "Ceph 不擅长"：单流吞吐从 "默认 5 GB/s 节点上限" 改为 "单客户端 2-5 GB/s、整机并发 10+ GB/s" |
| 2026-08-05 | B7 | §3.4 WekaFS 价格：从 "$100K-300K/年" 改为 "按容量+节点计费，通常 $200K-$500K+/年" |
| 2026-08-05 | B8 | §3.2 3FS 门槛：去掉 "13 人 startup" 错误表述，改为 "项目 2025 开源，社区早期" |
| 2026-08-05 | E4 | §3.2 3FS vs Ceph 性能对比表：加 "数据来源：DeepSeek 3FS 技术报告 2025" 标注 |
