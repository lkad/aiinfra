# 错误勘正记录 · Volcano 拓扑感知 + KServe 推理（2026-08-14）

> **本文件用途**：记录互动教学过程中，导师（AI）给出的**错误/失真表述**及勘正。防止复习时被带偏。
> **对应会话**：Phase 4 K8s GPU 调度（Volcano 拓扑感知、KServe 推理）。
> **触发原因**：学员（SRE）对"Volcano 能感知显卡拓扑调度"的回答直觉"不通"，要求复核，遂发现并整理如下。

---

## 0. 勘正原则（后续一直遵守）

| 证据等级 | 标注 | 含义 |
|---|---|---|
| ✅ | 仓库文档为证 | `docs/` 里有原文，可放心背 |
| ⚠️ | 标准知识（非仓库） | 行业通用，面试可提，但仓库没写 |
| ❌ | 编造/失真 | **不要记，本表记录的全部是这类** |

> 教训：讲到具体 YAML 字段、拓扑结构、机制细节时，**必须先回仓库核对**，不能凭印象填充。

---

## 1. 勘正表（全部已确认错误）

| # | 类别 | 错误表述（当时说的） | 正确说法 | 证据 |
|---|---|---|---|---|
| 1 | **事实错误** | HGX H100 拓扑是部分互联，GPU0-GPU4 为"2 跳" | H100 HGX 8 卡是 **NVSwitch 全互联（full-mesh）**，任意两两 **1 跳** | `docs/21` L198："8 GPU 全互联，每卡 18 NVLink lane = 900 GB/s"；`docs/06` L308："NVSwitch × 4（每颗连 G0-G7）" |
| 2 | **凭空编造** | PodGroup YAML 写 `plugins: topology: nodeTopologyPolicy: MostAllocated` | Volcano 插件是**服务端 scheduler 配置**，PodGroup 只写 `minMember / minAvailable / queue / priorityClassName`；`nodeTopologyPolicy` 不是真实字段 | `docs/10` L82-93 PodGroup 原文 |
| 3 | **过度发挥** | Volcano 会"自动发现"GPU/NVLink 拓扑 | Volcano 拓扑感知边界 = **NP（NUMA/节点内）/ rack / zone 级**；NVLink 邻接需 nodeSelector / DRA / scheduler extender 扩展 | `docs/10` L24："Topology-aware: NP / rack / zone"；L168 plugins 表只有 `topology`（拓扑感知） |
| 4 | **误导性归纳** | "Volcano 能感知显卡拓扑调度"回答得过满 | 准确版：**Volcano 有 topology plugin，覆盖 NP/rack/zone；但不支持 NVLink 跳数级自动感知，需扩展** | `docs/10` L347：Kueue vs Volcano 对比，Topology 列 Volcano=完整插件、Kueue=弱 |
| 5 | **推理方向**（Q4） | 对"流量均衡/功耗"框架的引导偏差 + 校准被截断 | LLM 推理 1 服务独占 1 卡的**真正理由 = KV cache 独占 HBM + HBM 带宽 contention（尾延迟）**；流量均衡在 LB 层做；分散功耗**更高**不是更低；低 QPS 小模型才用 MIG/ModelMesh 共享 | `docs/08` vLLM 章节：KV cache 独占 HBM；`docs/11` §7 KServe 架构 |

---

## 2. 关键事实钉死（勘正后的正确版本）

### 2.1 HGX H100 节点内拓扑（背这个）

```
        ┌────────────────────────────────────┐
        │            NVSwitch × 4             │  ← 4 个 switch 芯片内部互联
        │  NSW0 ─ NSW1 ─ NSW2 ─ NSW3          │
        └─┬────────┬────────┬────────┬───────┘
      NV1│      NV1│      NV1│      NV1│
   GPU0/1   GPU2/3   GPU4/5   GPU6/7
        (每颗 NVSwitch 连 2 GPU)

8 卡任意两两 = 1 跳 (NVLink) → 全互联, 无 2 跳路径
```

- **推论修正**：8 卡 DDP 排同一节点的核心理由 = **避免跨节点走 PCIe→IB 中转**（400G IB ~1-2μs / 64 GB/s vs 节点内 0.3μs / 900 GB/s），而不是"选中 NVLink 邻居卡"（节点内全是邻居）。

### 2.2 Volcano 正确配置写法

```yaml
# ✅ PodGroup（仓库原文 + 联网核实后的字段集）
apiVersion: scheduling.volcano.sh/v1beta1
kind: PodGroup
metadata:
  name: my-job
spec:
  minMember: 8
  minResources:          # 可选，资源量 gang
  queue: default
  priorityClassName: high-priority
```

- ⚠️ `minAvailable` 是 **VolcanoJob** 的字段，不是 PodGroup 的；PodGroup 真实字段 = `minMember / minResources / queue / priorityClassName`（volcano github #3123 佐证）。
- 拓扑/调度插件（gang / priority / proportion / drf / topology / capacity / preempt）在 **scheduler 服务端配置**启用，**不在 PodGroup 里写**；公平份额插件旧名 `fairshare`，已更名 `proportion`。

### 2.3 Volcano 拓扑感知的精确边界

| 层 | 机制 | 是否自动 |
|---|---|---|
| NP / NUMA | device plugin + numa plugin | ✅ 自动 |
| Rack | node label `rack=x` + topology plugin | ✅ 靠打标 |
| Zone | `topology.kubernetes.io/zone` | ✅ 自动 |
| **NVLink 邻接跳数** | nodeSelector / DRA / extender | ❌ **不自动**，需扩展 |

---

## 3. 面试一句话版（勘正后的标准答案）

> **"Volcano 的 topology plugin 是真实的，覆盖 NP / rack / zone 级拓扑感知；但它是节点/机架维度的，不是 GPU 间 NVLink 邻接跳数维度。后者要靠 device plugin 暴露 + nodeSelector，或 DRA / scheduler extender。Kueue 没有 topology plugin，只做配额准入。"**

> **"LLM 推理默认 1 服务独占 1 卡，核心理由是 KV cache 占 HBM + HBM 带宽 contention 导致尾延迟——不是流量均衡（在 LB 层做），也不是功耗（分散功耗更高）。低 QPS 小模型可用 MIG / ModelMesh 共享。"**

---

## 4. 学习方法教训（写给自己）

1. **事实类内容先核对仓库**，再开口——YAML 字段、拓扑连线、数字，全部要能指到 `docs/` 行号。
2. 讲机制时区分 **"仓库支持的" / "行业标准" / "推测"** 三档，避免把推测当事实。
3. 学员的"不通/不全面"反馈 = 信号，立刻回查，不要嘴硬。

---

## 5. 全仓库文件事实勘误（2026-08-14 联网核查批次）

> **触发**：学员要求"目录下文件都搜索，联网判断错误并修正"。
> **方法**：派 5 个并行 agent 抽取全部 docs 的**可验证事实**（数字/命令/字段/版本），再逐条联网/内部交叉核对。只改**高置信**项；证据分 ✅⚠️❌ 三级。
> **原则**：宁可标注"待核实"也不乱改；发现"抽取器误报"的（KServe canary、sbatch --checkpoint、nvidia-smi -r、MIG 7 实例）一律**不改**。

### 5.1 已修正清单

| # | 文件 | 错误 | 修正为 | 证据 |
|---|---|---|---|---|
| 1 | `docs/10` | Volcano "CNCF Graduated (2023)" | **Incubating**（2022.03 晋升） | CNCF 官网 |
| 2 | `docs/10` | Kueue "SIG K8s Incubating" | kubernetes-sigs 项目（**非 CNCF**） | kueue 官网 |
| 3 | `docs/10` | ClusterQueue 扁平 `resources:[{name,nominalQuota}]` + `spec.priority` | 嵌套 `resourceGroups→flavors→resources`；priority 在 WorkloadPriorityClass | kueue v1beta1 API |
| 4 | `docs/10` | 独立 Cohort CRD（`members/fairSharing`） | v1beta1 **无 Cohort CRD**，`spec.cohort` 字符串同名即池 | kueue API |
| 5 | `docs/10` | PodGroup 写 `minAvailable`、`spec.timeout` | minMember/minResources/queue/priorityClassName；timeout 是 VolcanoJob policy | volcano #3123 |
| 6 | `docs/10` | 插件 `fairshare` | `proportion`（旧名 fairshare） | volcano 文档 |
| 7 | `docs/24` | 同上 ClusterQueue/Cohort/priority | 同上 | kueue API |
| 8 | `docs/22` | **"Ceph 默认 chain 串行复制"（全书贯穿）** | Ceph 是 **primary 并行 fan-out subop**，无 chain 模式；总延迟=max(fsync) | Ceph 架构文档/IBM |
| 9 | `docs/22` | `osd_heartbeat_grace` 默认 30s；"5 次 miss=30s" | 默认 **20s**（约 3-4 次 miss） | Ceph 配置默认值 |
| 10 | `docs/03` | `pgid` 128 bit（5+32+91） | 现代 `pg_t` = **64 bit**（32 pool + 32 ps） | Ceph pg.h |
| 11 | `docs/03` | EC 4+2 写放大 "6 GB" | 1 GB 数据 → 6 chunk 共 **1.5 GB**（对比 replica 3 GB，省 50%） | EC 数学 |
| 12 | `docs/03` | jerasure 编码 "≈50ms"（与 §3.12.9 的 1GB/s=1000ms 矛盾） | 对齐为 **~1000ms**（ISA-L 5x 才是 ~100ms） | 内部一致性 |
| 13 | `docs/03` | 50×8×4×3=480 TB；"260 nodes=1PB" | =1600 TB raw ≈ **533 TB 可用**；1PB 可用≈94 nodes | 算术 |
| 14 | `docs/03` | "30s 内 MON 检测到" | 默认 `osd_heartbeat_grace` 20s | Ceph 默认值 |
| 15 | `docs/21` | "每 leaf 4×400G = 800G"；"节点 8 卡下行 800G" | **4×400G=1600G**（与 2×ConnectX-7 对齐） | 算术 |
| 16 | `docs/21` | "QM8700 32-port" | **40-port** HDR200G | NVIDIA 官网 |
| 17 | `docs/12` | alert 状态机有 "Active" | Prometheus 只有 **Inactive/Pending/Firing**；Resolved 是通知 | Prometheus 文档 |
| 18 | `docs/12` | `ceph_osd_op_per_sec`/`ceph_pool_bytes_written` | `ceph_osd_op_w/r`、`ceph_osd_op_w_out_bytes`、`ceph_pool_write_bytes_total`、`ceph_osd_apply_latency_seconds` | ceph_exporter METRICS |
| 19 | `docs/02` | raw_tracepoint "6.x 起" | **4.17+** | Linux 内核 |
| 20 | `docs/02` | `sched_wakeup args[3]` 当时间、`psi_monitor` | 改 sched_wakeup 的 comm/pid/target_cpu | tracepoint 签名 |
| 21 | `docs/02` | `__submit_bio arg1`、`bio_end_io` | `submit_bio`/`submit_bio_noacct` 的 `bi_iter.bi_size` | 内核签名 |
| 22 | `docs/02` | `filemap_get_pages` arg0=file、`sys_enter_openat args[2]` 当文件名 | 真实：filemap_get_pages(folio,file,mapping)、openat args->filename | 内核签名 |
| 23 | `docs/02` | `mlx5_mlx5_cq_event`（编造符号）、`net_dev_xmit args->name` | `mlx5_cq_complete`、`args->dev->name` | 真实符号 |
| 24 | `docs/02` | `kmalloc arg1` 当 size | `args->bytes_req` | tracepoint |
| 25 | `docs/13` | IOChaos `action: read/write/readwrite` | 合法值 `latency/fault/attrOverride/mistake` | chaos-mesh API |
| 26 | `docs/01` | `setra 8192` = 8MB | **8192×512B = 4MB** | setra 单位=扇区 |
| 27 | `docs/09` | "默认 FCFS" | 默认 `priority/multifactor` + `sched/backfill`；Preempt 需显式配置 | Slurm 文档 |
| 28 | `docs/09` | `sinfo --gres=gpu:h100:1`（sinfo 无 --gres） | `sinfo -o "%n %G"` / `squeue -o "%i %G"` | sinfo manpage |
| 29 | `docs/08` | `--enable-chunked-prefill 1` / `--enable-prefix-caching 1`（布尔 flag 带值） | 布尔 flag **不取值** | vLLM CLI |
| 30 | `docs/06` | `nccl_profile`（编造工具） | `nsys profile -t cuda,nccl`；NCCL Inspector 插件 | NVIDIA 官方 |
| 31 | `docs/07` | MIG "4g.40gb+3g.40gb 组合可到 7 个" | 4g.40gb 只出 1 个；7 个是 **1g.10gb** profile | MIG profile 表 |

### 5.2 核实后确认正确（抽取器误报，勿改）

| 项 | 结论 |
|---|---|
| `docs/11` KServe `canaryTrafficPercent` | v1beta1 合法，**正确** |
| `docs/09` `sbatch --checkpoint` | 真实存在（需 blcrm/xlch checkpoint 插件），**不算错** |
| `docs/13` `nvidia-smi -r` | 真实（`--gpu-reset`），**正确** |
| `docs/11` H100 MIG 1g.10gb = 7 实例 | 实测确认，**正确** |

### 5.3 待核实 / 低置信（未改，面试慎用）

- `docs/14` LingQu Bus "PCIe Switch + 100G RoCE"（L91）vs "Photonic interconnect"（L145）**自相矛盾**，公开资料不足 → 标注待核实。
- `docs/14` HCCS "900 GB/s"（公开数据是 ~392 GB/s 量级），无权威来源 → ⚠️ 标注待核实。
- `docs/10` GitHub star 数（~4k/~1.6k）是量级参考，会漂移。
- `docs/22` PG 公式 `(OSD×100)/replica/pool_count` 是近似经验式，非常规官方公式 → ⚠️。

### 5.4 下次批量核查清单

- [ ] docs/05 的 DCQCN alpha-gamma 术语、ECN Kmin/Kmax 具体值（100KB/200KB）是否普适
- [ ] docs/14 国产卡带宽数据（需华为官方公开材料）
- [ ] docs/16/23 剩余数字类 claim
- [ ] `inference-filesystem-architecture.md` + `jd.md` + 主 study plan 的事实复核

## 6. 第二轮勘误（2026-08-14 晚 · 全部知识点来源核查）

> **触发**：学员要求"重新来，核对文档里面的**每个知识点**是不是有真实来源，确保正确"。
> **方法**：5 个并行 agent 抽取未审计 docs（01/02/04/05/11/14/15/16/23）的 ~350 条可验证 claim → 逐条联网核对 → 只改高置信，低置信标注"待核实"。**新增发现**：全部失效外链逐一 curl 验证。

### 6.1 概念级错误（重要）

| # | 文件 | 错误 | 修正为 | 证据 |
|---|---|---|---|---|
| 1 | `docs/04` §3.5 + 全篇 | **EulerFS 描述为分布式存储**（对标 Lustre、集成 Atlas 900、万卡部署） | **openEuler 内嵌单机 SCM/NVDIMM 文件系统**；对标 Lustre 的华为产品是 SFS Turbo / OceanStor Pacific | CLK 2021 大会、openEuler 白皮书 |
| 2 | `docs/14` §10.1 | 同样 EulerFS 错误（"万卡集群部署、单 client 100GB/s"） | 同上；那是 SFS Turbo 宣传口径 | 同上 |
| 3 | `docs/14` §9.2 | "LingQu (灵衢) = 升级版 HCCS" | LingQu 是**超节点级**互联协议（LingQu 630 总线 + LQC 缓存一致性），与 HCCS（片间）层级不同 | 华为 A3 架构公开材料 |
| 4 | `docs/14` §5 | MTT **C256 当单卡产品**写进产品表 | C256 是 **256 卡超节点**（WAIC 2026 发布），非单卡；从单卡表移除 | WAIC 2026 发布 |
| 5 | `docs/14` §1 | "炎燧 200/300"（无权威来源） | 云燧 T20/T21/i20 | 燧原官网 |

### 6.2 数字/规格错误（重要）

| # | 文件 | 错误 | 修正为 | 证据 |
|---|---|---|---|---|
| 6 | `docs/14` §2.1 | 910C "HBM2e 64 GB" | **96 GB**（腾讯云口径；另有 128GB 分析口径），官方未公开 | 腾讯云/AI 分析 |
| 7 | `docs/14` §2.1/9.1 | HCCS "900 GB/s" | 官方未公开；第三方 ~400 GB/s 双向；**勿与 NVLink 900 混用** | 公开拆解 |
| 8 | `docs/14` §2.1 | "PCIe 4.0 ×16（910B）" | 拆解资料称 910B 为 **Gen5**，官方未公开 → 标注待核实 | 拆解资料 |
| 9 | `docs/14` §2.2 | SuperPoD "~24TB HBM2e"（=64GB×384） | **~36-48TB**（按单卡 96-128GB） | 算术 |
| 10 | `docs/14` §2.2 | SuperPoD "6 个 Rack" / "4 个 L2 池"（自相矛盾） | 官方 **12 计算柜 + 4 总线柜、48 节点** | 华为 A3 发布 |
| 11 | `docs/14` §2.2 | "910C 性能 ≈ H100 60-85%" | 第三方 **60-80%**（官方未公开对标） | 公开评测 |

### 6.3 失效链接（curl 验证 404 → 修正）

| # | 文件 | 原链接 | 修正为 |
|---|---|---|---|
| 12 | `docs/06` | `github.com/NVIDIA/nccl/tree/master/ext-profiler/inspector` | `…/tree/master/plugins/profiler/inspector` |
| 13 | `docs/09` | `github.com/SlinkyOrg/soperator` | `github.com/nebius/soperator` |
| 14 | `docs/01` | `brendangregg.com` (http) | `https://brendangregg.com`（http 403/重定向） |

（另：`support.huaweicloud.com/cce`、`intl/en-us/productdesc-eulerfs` 两个华为云链接 curl 不可达，因内容已改标待核实 → 不硬修。）

### 6.4 事实性错误（中低危）

| # | 文件 | 错误 | 修正为 | 证据 |
|---|---|---|---|---|
| 15 | `docs/11` | Ascend NPU 链接 `Ascend/sigs-pytorch-k8s`（编造） | `gitee.com/ascend/mind-cluster` + `openFuyao/npu-operator` | 实际仓库 |
| 16 | `docs/11` | time-slicing ConfigMap schema 错（嵌套/字段名错） | 官方：`version: v1` + `sharing: timeSlicing: {resourceName, duration}` | NVIDIA docs |
| 17 | `docs/11` | MIG ConfigMap schema 错（多余嵌套） | 官方：`version: v1` + `mig: devices: {0: {giProfiles}}` | NVIDIA docs |
| 18 | `docs/15` | `kubeflow_job_status_active`（编造指标） | `kube_job_status_active`（loss_dec 需应用自暴露） | kube-state-metrics |
| 19 | `docs/15` | `nccl_allreduce_timeout_total`（编造指标） | `nccl_bus_bandwidth_gbs_total`（NCCL Inspector） | NCCL 文档 |
| 20 | `docs/15` | gpu-operator URL `main` 分支 | `deployments` 分支 | repo 结构 |
| 21 | `docs/15` | dcgm-exporter URL `main/deployments` | `master` 根目录 | repo 结构 |
| 22 | `docs/05` | DCQCN 降速公式错误 | `R_target = R_current × (1 − α/2)` | DCQCN SIGCOMM'16 |
| 23 | `docs/05` | PFC 触发与 ECN Kmin/Kmax 混为一谈 | PFC 靠 **xoff 阈值**触发；ECN 靠 Kmin/Kmax | IEEE 802.1Qbb/DCQCN |
| 24 | `docs/05` | 编造论文 "Lossless Ethernet with PFC and ECN (IEEE 2019)" | DCQCN（SIGCOMM 2016）真实论文 | 真实引用 |
| 25 | `docs/05` | rail 图 "500GB/s / 200GB/s"（编造数字） | 400G HDR = **50 GB/s**/port | NVIDIA HDR |
| 26 | `docs/01` | `radix_tree_root page_tree`（旧） | `struct xarray i_pages`（4.20+） | Linux 内核 |
| 27 | `docs/01` | `i_count` 无版本区分 | 4.11 起 `i_count_ref`(refcount_t)，5.1 起 `i_ref` | 内核历史 |
| 28 | `docs/01` | dirty_ratio 默认 20 | 5.10+ 默认 **30** | 内核 |
| 29 | `docs/01` | cgroup v2 可限流网络 | v2 无 net_cls/net_prio，网络限流走 eBPF/QoS | cgroup v2 文档 |
| 30 | `docs/01` | RDMA "三个主要 verb" 表述 | 按 verbs 分类（控制/数据/异步）修正 | RDMA 规范 |
| 31 | `docs/01` | Systems Performance 章节引用错 | 修正为正确章节 | 书目录 |
| 32 | `docs/02` | `__kmalloc` arg1 当 size | `args->bytes_req`（同 §5.1#24 口径统一） | tracepoint |
| 33 | `docs/02` | Systems Performance 章节引用错 | 修正 | 书目录 |
| 34 | `docs/16` | arXiv 1911.02122 标为 "Zero Inefficiency" | 正确标题 **ZeRO: Memory Optimizations Toward Training Trillion Parameter Models** | arXiv |
| 35 | `docs/23` | `--enable-chunked-prefill 1` / `--enable-prefix-caching 1`（残留 3 处） | 布尔 flag 不取值（与 §5.1#29 统一） | vLLM CLI |
| 36 | `docs/23` | `prefix_hash = hash(prompt_tokens[:100])`（伪代码与真实实现不符） | 按 block（16 tokens）逐块 hash | vLLM 源码 |
| 37 | `docs/23` | "KV cache 利用率 30%→90%" | 论文口径：传统方式**浪费 60-80%**，PagedAttention 接近 100% 分配 | vLLM 论文 |
| 38 | `docs/23` | "fp8 8× 显存提升" | KV cache 显存**减半**、同卡并发翻倍 | fp8 KV 量化 |
| 39 | `docs/23` | `stream=false` "吞吐掉 50%" / `stream=true` "高 3-5×" | 去掉，改为"response 缓冲差异"，两者吞吐同量级 | vLLM 实测 |
| 40 | `docs/23` | 表格 "每 block 128KB/256KB" 未写层级 | 每**层** 128/256KB（整模型 32 层 4/8MB） | 计算 |
| 41 | `docs/23` | "HBM 80% 用作 KV"（`--gpu-memory-utilization 0.92`） | 0.92×HBM − 权重 = KV 总量，**占比不固定** | vLLM 文档 |
| 42 | `docs/05` | 带宽单位 "GB/s" vs "Gbps" 混用 | 统一为 GB/s（注明 400G=50GB/s） | 单位换算 |

### 6.5 本轮待核实（未改，面试慎用）

- `docs/14` LingQu Bus 具体形态（全光 vs 光电融合）→ 已统一为官方口径"全光/光电融合"，细节待公开材料。
- `docs/14` H3C S12500G-**EF** 具体型号未证实 → 已标"待证实"。
- `docs/05` DCQCN α/γ 默认值（α=1/1024、γ=1/128 是论文默认）与 ECN Kmin/Kmax 具体部署值是否普适 → 下一批。
- `docs/04` JuiceFS / 3FS / WekaFS 性能表数字 → 下一批逐个核。
- `docs/01` io_uring 性能对比数字 → 下一批。

### 6.6 Mermaid 图修复（lint 全绿，85/85）

> **发现**：之前勘误把 `<!-- fix XX -->` 注释写进了 mermaid 代码块内部（语法破坏），且 jsdom 未安装导致 lint 一直"limited DOM"没抓到。

| # | 文件 | 问题 | 修复 |
|---|---|---|---|
| 43 | `docs/06` | label 内嵌方括号 `[Rank 0<br/>[a]]` 解析失败 ×4 图 | label 加引号 `["Rank 0<br/>[a]"]` |
| 44 | `docs/07` `docs/08` `docs/14` | mermaid 块内 `<!-- fix -->` HTML 注释 | 注释移出代码块 |
| 45 | `docs/08` | sequenceDiagram 里用 `style S4 fill:#9f9`（不合法） | 删除 |
| 46 | `docs/09` | `srun (interactive)` 括号未引号包裹；块内注释 | 引号包裹 |
| 47 | `docs/13` | `end rect` 应为 `end` | 修正 |
| 48 | `docs/14` | `NPUs --R0` 无空格边语法失败 | `NPUs --- R0` |

**教训**：以后在 mermaid 块内只写 mermaid 语法；勘误注释一律放代码块外。`cd docs/scripts && npm install jsdom && node lint-mermaid.mjs ../../docs/*.md` 作为提交前必跑。
