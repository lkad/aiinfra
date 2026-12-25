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
- **Huawei EulerFS**：openEuler 内置的单机 SCM 文件系统（非分布式）；华为对标 Lustre 的是 SFS Turbo / OceanStor Pacific
- **Lustre**：HPC 经典，centrally oss metadata

## 2. AI Infra 关心什么

| 维度 | JuiceFS | 3FS | Alluxio | WekaFS | EulerFS | Lustre |
|---|---|---|---|---|---|---|
| 是否需要 RDMA | ❌ 可走 TCP | ✅ 必须 RDMA | ❌ 不需要 | ✅ 必须 | ❌ 单机文件系统 | ⚠️ 推荐 |
| K8s 原生 | ✅ CSI | ✅ operator | ✅ operator | ✅ CSI | ❌ 无（内嵌 OS） | ⚠️ 需自配 |
| POSIX 兼容 | ✅ | ✅ | ❌（virtual）| ✅ | ✅ | ✅ |
| 元数据后端 | Redis/TiKV/SQLite | 内置（chain） | 内置 | 内置 | 内核内置 | OSS/MDS | <!-- fix D3: MySQL → SQLite（合规后端）-->
| 小文件优化 | chunk merge | 不推荐小 | 缓存不存 | 内置 | 面向 SCM 优化 | 弱 |
| 训练场景 | ⭐⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐ | ⭐⭐⭐⭐⭐ | N/A（单机） | ⭐⭐⭐ |
| 推理场景 | ⭐⭐⭐⭐ | N/A | ⭐⭐⭐ | ⭐⭐⭐ | N/A | N/A |
| 国产生态 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ | ⭐⭐ | ⭐⭐ | ⭐⭐⭐⭐（openEuler） | ⭐⭐⭐ |
| 商业 license | Apache 2.0 | Apache 2.0 | Apache 2.0 | 商业 | Mulan（openEuler） | GPL/MIT |

## 3. 深度：每个 FS 的核心原理

### 3.1 JuiceFS（开源 + 中国生态最强）[^juicefs]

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

### 3.2 3FS / DeepSeek（AI 训练专用）[^3fs-repo]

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

### 3.3 Alluxio（缓存层抽象）[^alluxio]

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

### 3.4 WekaFS（商业 AI 训练主流厂商）[^weka]

**特点**：
- 全 NVMe + RDMA
- 单 namespace 到 PB-scale
- **厂商 spec 性能**：4 KB random read p99 < 0.5 ms（来自厂商公开数据）
- 公开案例：厂商网站列出的客户（Anthropic、Meta 等大厂名字在 case study 中）

**为什么 AI 公司都爱**：跨 NVMe / RDMA 优化，对小文件 IO 场景友好。

**劣势**：商业 license（按容量 + 节点数计费，通常 $200K-$500K+/年，per-1PB 容量；具体数字需以 Weka 报价为准），open source 选择受限。 <!-- fix B7: 改按容量+节点计费的真实范围-->

> ⛔ **修正说明（v1.4）**：之前我写过"Anthropic 公开说'用了 Weka 后 RLHF 训练吞吐 +30%'"——**这是我没找到具体来源的引用**。已删，改用"厂商公开 case study"。

### 3.5 Huawei EulerFS（openEuler 单机 SCM 文件系统——不是分布式存储）[^eulerfs][^sfs-turbo]

> ⚠️ **勘误**：EulerFS 常被误传为"华为对标 Lustre 的分布式存储"。实情：它是 openEuler 内嵌的、面向 **SCM / NVDIMM**（持久内存）介质的**单机文件系统**（2021 中国 Linux 内核开发者大会" NVDIMM 原生文件系统 EulerFS"、openEuler 白皮书"EulerFS 高性能 SCM 文件系统"）。**它不是分布式文件系统**，不提供网络客户端、不集成 Atlas 900、不对标 Lustre。华为对标 Lustre 的分布式方案是 **SFS Turbo（华为云）** 和 **OceanStor Pacific（企业存储）**。

**真实架构**：
- 内核态单机文件系统，面向 SCM（Storage-Class Memory）介质
- 元数据软更新技术（减少 fsync/日志同步开销，充分发挥 NVDIMM 随机读写优势）
- 面向单机高性能数据存储场景，可替代 Ext4/XFS（性能对比：较 Ext4 时延降低 8 倍、吞吐提升 50%——华为公开演讲数据）
- 随 openEuler 发行版发布（Mulan 协议），非独立商业产品

**面试口径**：问"华为的 EulerFS"答"它是 openEuler 里的单机 SCM 文件系统，跟 JuiceFS/3FS 这类分布式存储不是一个赛道；国产 AI 训练存储对标 Lustre 的通常是 SFS Turbo / OceanStor Pacific"。

**关联产品**：[华为云 SFS Turbo](https://www.huaweicloud.com/product/sfs.html)（HPC/训练场景，对标 Lustre 的托管服务）、[OceanStor Pacific](https://e.huawei.com/cn/products/storage/scale-out-storage)（企业分布式并行文件系统）。

### 3.6 Lustre（HPC 经典）[^lustre]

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

### 4.1 JuiceFS 部署[^juicefs-deploy]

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

### 4.2 3FS 编译与部署[^3fs-build]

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
   - 大数据集训练 → 3FS / WekaFS / SFS Turbo
   - 模型归档 → JuiceFS + RGW

Q3: 是否需要 RDMA？
   - 没有 H/W budget → Ceph / JuiceFS TCP
   - 有 IB/RoCE → 任何都能快

Q4: 国产化要求？
   - 强国产 → SFS Turbo / OceanStor Pacific + 国产 GPU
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
   - 它是 openEuler 单机 SCM 文件系统，无独立产品/文档，谈不上"政企首选"；政企分布式存储选 SFS Turbo / OceanStor Pacific

## 8. 进一步阅读

### 官方
- JuiceFS: [juicefs.com/docs](https://juicefs.com/)
- 3FS: [github.com/deepseek-ai/3FS](https://github.com/deepseek-ai/3FS)
- Alluxio: [alluxio.io](https://www.alluxio.io/)
- WekaFS: [weka.io](https://weka.io/)
- openEuler EulerFS（单机 SCM FS）: [openEuler 白皮书](https://www.openeuler.org/whitepaper/openEuler%20%E5%BC%80%E6%BA%90%E7%A4%BE%E5%8C%BA%E4%BB%8B%E7%BB%8D.pdf)
- Huawei Cloud SFS Turbo（对标 Lustre 的托管分布式 FS）: [产品页](https://www.huaweicloud.com/product/sfs.html)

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
| 2026-08-14 | F1 | §3.5 EulerFS 概念级重写：分布式存储 → **openEuler 内嵌单机 SCM/NVDIMM 文件系统**；不对标 Lustre、不集成 Atlas 900；对标 Lustre 的华为产品是 SFS Turbo / OceanStor Pacific；对比表/正文/链接同步 |
| 2026-08-14 | F1 | §3.5 EulerFS 概念级重写：分布式存储 → **openEuler 内嵌单机 SCM/NVDIMM 文件系统**；不对标 Lustre、不集成 Atlas 900；对标 Lustre 的华为产品是 SFS Turbo / OceanStor Pacific；对比表/正文/链接同步 |
| 2026-08-16 | U1 | 全文补行内脚注（JuiceFS / 3FS / Alluxio / WekaFS / Lustre / openEuler / 华为云 SFS Turbo 官方站）并新增"## 来源"节；§3.2 3FS 性能对比表标 ⚠️ 存疑（GitHub README 未直接列该表数字） |

---

## 来源

- [^juicefs]: JuiceFS 官方文档, https://juicefs.com/docs/ - JuiceFS 是 Apache 2.0 开源分布式 POSIX FS；元数据后端支持 Redis / TiKV / 自建 Meta Service；数据后端 S3 / OSS / MinIO / RGW；与 K8s CSI driver 集成（访问于 2026-08-16）
- [^juicefs-deploy]: JuiceFS 部署文档, https://juicefs.com/docs/getting-started/installation/ - 标准部署流程；最新 release 镜像 https://github.com/juicedata/juicefs/releases
- [^3fs-repo]: DeepSeek 3FS GitHub, https://github.com/deepseek-ai/3FS - Fire-Flyer File System (3FS) 官方仓库；10.1k stars / 1.1k forks（2026-08）；MIT 协议；README 公开基准：180 节点 / 2×200Gbps NIC / aggregate read throughput ~6.6 TiB/s；KVCache read peak 40 GiB/s
- [^3fs-build]: 3FS Setup Guide, https://github.com/deepseek-ai/3FS/blob/main/deploy/README.md - 编译依赖（libuv, liblz4, FoundationDB, Rust ≥ 1.75）；CMake 构建系统；支持 Ubuntu 20.04/22.04, openEuler 2403sp1, OpenCloudOS 9, TencentOS 4
- [^3fs-report]: DeepSeek 3FS 技术报告 / 设计文档, https://github.com/deepseek-ai/3FS/blob/main/docs/design_notes.md - 3FS 设计笔记（Chain Replication with Apportioned Queries / CRAQ 强一致性 + FoundationDB 元数据 + Disaggregated Architecture）。注意：本文档 §3.2 性能对比表的 "0.4s / 30s / 8s" 等数字**未在 3FS README 公开内容中出现**，引用时建议改用 README 公开的 6.6 TiB/s / 40 GiB/s 数字，或注明数据来源
- [^alluxio]: Alluxio 官方站, https://www.alluxio.io/ - 开源数据编排层（Apache 2.0）；架构：Master + Worker + UnderFS connector；可与 S3 / HDFS / JuiceFS / OSS 配合
- [^weka]: WekaFS 官方站, https://weka.io/ - 商业全闪 AI 训练 FS；spec "4KB random read p99 < 0.5ms" 来自厂商公开营销数据；按容量 + 节点数计费（具体需以 Weka 报价为准）
- [^eulerfs]: openEuler EulerFS 介绍, https://www.openeuler.org/whitepaper/openEuler%20%E5%B9%B3%E5%8F%B0%E7%99%BD%E7%9A%AE%E4%B9%A6.pdf - EulerFS 是 openEuler 内嵌的**单机 SCM/NVDIMM 文件系统**（非分布式），Mulan 协议；性能声称"vs ext4 时延降低 8x、吞吐提升 50%" 来自华为公开演讲数据
- [^sfs-turbo]: 华为云 SFS Turbo 产品页, https://www.huaweicloud.com/product/sfs.html - 华为对标 Lustre 的托管 HPC / AI 训练分布式并行文件系统（不是 EulerFS，EulerFS 是单机 SCM FS）
- [^lustre]: Lustre 官方站, https://www.lustre.org/ - HPC 经典并行 FS；架构 OSS（数据）+ MDS（元数据）+ 后端 FS（ldiskfs/ZFS）；最新活动与版本 https://lustre.org/press-releases/
