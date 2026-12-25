# AI Infra 面试故事模板

> 用途: 把 docs/13-chaos-and-failure.md（runbook）和 docs/15-multitenant-training-project.md（沙盒项目）转成简历可用的故事模板。
>
> 重要: 这些是模板/占位符,不是现成故事。你必须填入真实数字/公司/时间。绝不能虚构你没做过的事。

## 故事化的 5 步公式 (STAR + 数字)

```
S (Situation) - 业务上下文, 什么痛点
T (Task) - 你要解决什么
A (Action) - 你做了什么技术选择 (1-2 个关键决定)
R (Result) - 量化结果 (前后对比)
L (Lesson) - 你学到了什么 / 如何影响后续
```

最关键的 1 步是 R (数字) - 没有数字的故事没有说服力。

---

## 故事模板 1: 故障案例 (必准备 3 个)

### 模板 1A: NCCL 集合通信 hang

```
【Situation】
公司 [公司名] 在 [年/月] 开始训练 [模型名] (约 [B] 亿参数),
跨 [N] 节点 / [M] 卡集群, 遇到 NCCL AllReduce hang,
训练在 [T] 小时后卡住, 整体停摆。

【Task】
作为 AI Infra 负责人, 我需要:
1. 找出 hang 的根因 (不是 NCCL 代码本身)
2. 快速恢复训练
3. 避免后续再发

【Action】
按 docs/13-chaos-and-failure.md §3 NCCL 排查思路:
- 启 NCCL_DEBUG=INFO, 看到 hang 在某 rank
- ibstat 看对应节点的 RDMA 卡 link 状态
- 发现 [某个机架] 的 [某个端口] link down
- 检查交换机 fan-out 配置
- 发现 [NCCL_DEBUG_SUBSYS=ALL] 时显示 [PFC storm]
- 修复: 关闭某一台交换机的 ECN storm / 换了一根光纤
- 重新拉起训练, [2] 小时内恢复

【Result】
- 故障停摆时长: [X] 小时 (之前类似故障约 [Y] 小时)
- 业务影响: [L] 万元训练资源浪费
- 建立 NCCL 监控 [H] 项指标 (DCGM + Prometheus + alert)

【Lesson】
NCCL 看似软件问题, 80% 是网络层。这件事后我建立了
"NCCL hang 先查网络再查软件" 的 SOP 流程。
```

### 模板 1B: Ceph 存储故障

```
【Situation】
[公司名] [集群规模] 卡集群, 用 Ceph 存训练数据集。
[年/月] 某次训练在 epoch [N] 突然卡住, 业务部门紧急 call。
checkpoint 写入失败, 错误信息含 "OSD down"。

【Task】
我需要在 [T] 分钟内恢复训练 (业务在等), 同时不丢数据。

【Action】
按 docs/03-ceph-deep-dive.md §6 调试流程:
- ceph -s 看 cluster health
- ceph health detail 找 PG 状态
- 找到 stuck PG 涉及 [N] 个 OSDs
- 排查发现 [1] 个 host 的 kernel panic 触发 OSD down
- 临时降低 PG num, 启用恢复
- 同时让运维 team 修 host 硬件
- host 上线后 PG 慢慢恢复

【Result】
- 业务影响: [X] 小时中断
- 后续优化:
  - 加 PG stuck 告警 ([阈值] 分钟)
  - 加 OSD host 监控
  - 引入 OSD reweight-by-utilization 自动化

【Lesson】
Ceph 自愈能力强, 但告警窗口决定 RTO。
这件事后我建了 [T] 分钟 PG stuck 告警。
```

### 模板 1C: GPU 故障

```
【Situation】
[公司名] [集群规模] 卡集群, [年/月] 训练中某 worker 突然报
Xid 79 (GPU has fallen off the bus), 整个训练 job 停摆。
业务部门紧急 call, 损失 [L] 万元。

【Task】
作为 oncall AI Infra, 我需要:
1. 快速恢复训练
2. 找出根因 (driver? hardware? thermal?)
3. 加监控防再发

【Action】
按 docs/07-gpu-and-cuda.md §3.6 + docs/13-chaos-and-failure.md §3.3:
- nvidia-smi 确认 Xid 79 报在哪台
- ipmitool 看 host 健康: temperature / fan / power
- 发现 [原因: GPU 温度过高触发降频 / PCIe link 错误 / 驱动 bug]
- 临时: drain 那台 host, 训练在其他 node 重启
- 长期: [更换 GPU / 加固 driver / 调整机房空调]
- 训练 [T] 小时后恢复

【Result】
- 故障时长: [X] 小时
- 优化: 加 GPU 温度/功耗告警, [及时下线]
- 加 GPU 替换 SOP: [检测到 Xid 79 自动 cordon + drain]
- 训练吞吐: [前后对比, e.g. 99.5% → 99.9% 可用性]

【Lesson】
GPU 故障是物理的, 但流程是工程的。
这件事后我建了"Xid 79 自动故障处理"playbook。
```

---

## 故事模板 2: 0→1 建设经验 (讲一次扩张)

### 模板 2: 0→100 卡扩张故事

```
【Situation】
[公司名] 在 [年/月] 还是 4 卡 dev box, 训练小模型。
业务增长后, [年/月+6 个月] 需要扩到 100 卡训练 [模型名]。
没有现成集群, 没有 K8s 经验, 没有现成存储方案。
需要 [T] 周内搞定。

【Task】
作为 AI Infra 负责人, 我需要:
1. 选 GPU / 选存储 / 选调度 (3 个核心决定)
2. 设计可扩展架构
3. 在 [T] 周内跑通第一次训练

【Action】
按 docs/15-multitenant-training-project.md + docs/04-alternative-filesystems.md + docs/11-k8s-and-crd.md:

# 1. 选 GPU 型号
- 选 H100 / A100 / 国产卡 的判断
- 决策依据: 价格 / 性能 / 软件栈兼容 / 供应链
- (我选了 [具体型号], 因为 [理由])

# 2. 选存储
- 评估 Ceph vs JuiceFS vs Lustre vs WekaFS
- 按 docs/04 表对比
- (我选 Ceph, 因为 [理由: 4 mode / 便宜 / 团队熟])

# 3. 选调度
- 评估 Slurm vs Volcano vs Kueue
- (我选 Slurm, 因为 [理由: 训练 workload / 团队熟])

# 4. 实施
- 硬件: 买了 [N] 台 H100 节点, 拉 RDMA 交换
- 软件: 装 K8s + Volcano + Ceph
- 监控: 装 Prometheus + Grafana

# 5. 跑通
- 第一次训练: [T1] 失败, 因为 [X]
- 修: [改了 Y]
- 第二次训练: [T2] 小时成功

【Result】
- 集群规模: 4 卡 → 100 卡 (25 倍扩张)
- 训练吞吐: [L1] → [L2] token/sec
- 训练时长: 从 [T1] 天 → [T2] 天
- 业务影响: 支持了 [新模型] 上线
- 后续 6 个月: 又扩到 [N2] 卡, 复用了同一套架构

【Lesson】
0→1 建设最难的不是技术, 是"在未知中做决定"。
我建立了"选型决策 checklist"供后续团队参考。
```

---

## 故事模板 3: 性能优化 (讲一个具体数字变化)

### 模板 3A: GPU 利用率从 30% 提到 80%

```
【Situation】
[公司名] [集群规模] 卡集群, GPU 利用率长期低于 30%。
业务反映训练慢, 资源浪费。 月度 GPU 费用 [$$$] 美元。

【Task】
找出利用率低的原因, 在 [T] 周内提升到 70%+。

【Action】
按 docs/13-chaos-and-failure.md §6 故障演练 + docs/07-gpu-and-cuda.md GPU 监控:
- DCGM 暴露的关键指标
- 看 GPU util / mem util / power / temp
- 发现 [原因: IO 瓶颈 / NCCL 慢 / 数据加载慢 / CPU 瓶颈]
- 具体优化:
  - [数据加载: 改用 lmdb / WebDataset]
  - [IO: 改用 RBD + 本地 NVMe staging]
  - [NCCL: 启 NCCL_IB_HCA / NCCL_SOCKET_IFNAME]
  - [CPU: 启 CPU affinity, 关 hyper-threading]

【Result】
- GPU 利用率: 30% → 75%
- 训练吞吐: [L1] → [L2] sample/sec
- 月度 GPU 成本: 节省 [$$$] 美元 (在不变训练时间下)
- 集群容量: 等效扩了 2x (因为旧 30% 利用率相当于只有 30 台有效)

【Lesson】
"GPU 利用率"是 AI Infra 的核心指标。
不要看 GPU 总数, 看 "有效 GPU 小时"。
```

### 模板 3B: 数据加载从 8 小时到 30 分钟

```
【Situation】
[公司名] 训练 [模型名] 需要 ImageNet (1.3M 张图)。
每 epoch 数据加载 [T] 小时 (主要是 [T1] GB 数据集从 CephFS 拉)。
训练 100 epoch = 数据加载占总时间 [X]%。
业务希望缩短到 [T2] 分钟/epoch。

【Task】
作为 AI Infra 负责人, 我需要设计一个"快 + 便宜"的数据 pipeline。

【Action】
按 docs/04-alternative-filesystems.md §3.2 + docs/13-chaos-and-failure.md §6 优化思路:
- 旧方案: 直接用 CephFS 读小文件
  - 痛点: MDS 撑不住 1M+ 文件 stat() 调用
- 新方案: 多层缓存
  - 数据加载时: lmdb / WebDataset / parquet
  - 第一层: 每节点本地 NVMe (4-8 TB)
  - 第二层: JuiceFS cache
  - 第三层: CephFS 永久存储

实施:
- 写了一个 stage job, 训练前把数据预热到 NVMe
- 改用 WebDataset 格式 (单文件包含多张图)
- 训练时用 DataLoader 多 worker

【Result】
- 数据加载: [T1] 小时/epoch → [T2] 分钟/epoch
- MDS 压力: 100% → 30%
- GPU 利用率: 60% → 85% (因为不再 IO 等)
- 训练总时间: 缩短 [X]%

【Lesson】
"数据集 IO"是训练 pipeline 的隐藏瓶颈。
数据加载在 worker pool 中常被低估, 实际是 [20-40]% 总时间。
```

---

## 故事模板 4: 选型决策 (讲一个 trade-off)

### 模板 4: 选 Ceph vs Lustre vs JuiceFS 的决策故事

```
【Situation】
[公司名] 在 [年/月] 要给 100 卡集群选存储方案。
预算 [$$$] 美元, 时间 [T] 月。
候选: Ceph / Lustre / JuiceFS / WekaFS / 3FS / MinIO。

【Task】
我需要在 [X] 周内做出可辩护的选型决定, 后续 2 年不返工。

【Action】
按 docs/04-alternative-filesystems.md §1 评估 + docs/03-ceph-deep-dive.md 原理:
- 整理需求:
  - 训练数据集 [Y] TB
  - 模型权重 [Z] GB
  - Checkpoint 写频率: 每 [N] 分钟
  - 容量: 5 年后预估 [N5] PB
- 按 docs/04 §1 维度对比:
  - 4 mode 需求 (RBD / CephFS / RGW / librados)
  - 成本 (TCO 5 年)
  - 运维复杂度
  - AI 生态兼容
- 选 [X] 的具体理由 (用 docs/04 的维度表):
  - 优势: [4 mode 齐 / S3 兼容 / 团队熟]
  - 牺牲: [性能不如 Lustre / 文档烂]
  - 评估结论: [在 [X] 规模 + [Y] 团队, 这个 trade-off 合理]

【Result】
- 决策: 选 [X], 原因: [Y]
- 5 年 TCO: [$$$] 美元
- 后续 [T] 年内 复盘:
  - 决策正确: [X] (Y)
  - 决策错误: [Z] (W)
  - 复盘: [学到什么]

【Lesson】
选型决策的"4 mode"框架 (按数据温度 / 容错 / 性能 / 成本) 适用。
不是"哪个最好", 是"哪个最适合" [具体场景]。
```

---

## 故事模板 5: 跨 DC 容灾 (讲一次大故障)

### 模板 5: DC 整体故障恢复

```
【Situation】
[公司名] 在 [年/月] 整个 DC1 突然断电 [T] 小时。
业务: 训练任务 (30+ 个) + 推理服务 (100+ QPS) 全部停摆。
跨 DC 方案: Multi-site RGW (DC1 完整 + DC2 完整)。

【Task】
作为 AI Infra 负责人, 我需要:
1. 在 30 分钟内恢复核心业务
2. 不丢数据
3. 复盘: 这次恢复学到了什么

【Action】
按 docs/03-ceph-deep-dive.md §11（最佳使用场景，含多站点配置）跨 DC 容灾 5 演练:
- 0-5 分钟:
  - Geo-DNS 自动检测 DC1 健康
  - 切到 DC2 endpoint
  - 推理服务自动 failover
- 5-30 分钟:
  - 训练任务需手动重启 (stateful job, 无法自动迁移)
  - 团队协调: 哪些训练可中断, 哪些不能
  - 我负责: 拉起新训练集群, 加载最近 ckpt
- 30 分钟-2 小时:
  - 训练集群基础可用
  - 部分业务恢复
- 2-24 小时:
  - DC1 恢复
  - zone sync 增量同步 (10 TB 流量, 1-2 小时)
  - DC1 重新成为 master
  - 流量切回

【Result】
- 业务影响: [X] 分钟核心业务停摆 (自动 failover)
- 训练任务: [T] 小时恢复 (checkpoint 拉起)
- 数据丢失: 0 (multi-site async 复制 1-5 分钟 lag)
- 后续整改:
  - 训练 checkpoint 改 RBD + local NVMe (避免 S3 异步拉取延迟)
  - Geo-DNS TTL 缩短到 30 秒
  - 演练频率: 季度 → 月度

【Lesson】
"演练过的故障和没演练过的故障是完全不同的故障"。
这件事后我们从季度演练改为月度。
```

---

## 6 个写故事的关键提示

### 1. **故事的真实度比完美度重要**

- 面试官更想看**你怎么处理问题**而不是**问题本身多精彩**
- 真实的"小坑"比"虚构的大灾难"更可信

### 2. **数字必须能验证**

- "提升 30% 性能" → 必须能说明**怎么测的**
- "节省 50% 成本" → 必须能说明**怎么算的**
- 模糊数字 = 红牌

### 3. **不要只说 "我做了 X"**

- 说"我**选择**了 X, 因为 Y" → 体现**判断**
- 说"我**协调**了 [团队] 实施 X" → 体现**leadership**

### 4. **失败比成功更有价值**

- 5 个小失败 + 1 个大成功 = 故事丰富度
- 完全没失败 = 听起来像编的

### 5. **公司名要诚实地写**

- 大厂: 直接写
- 初创: 写名字 + 一句" [N] 人的 AI 基础设施"
- 保密项目: "某 AI 公司, 因保密协议不能说名字" + 描述业务

### 6. **STAR 不能太短也不能太长**

- 每个故事 5-8 分钟讲完
- 短: "30 秒 / 1 分钟 / 3 分钟" 三段式
- 长: 直接说"我准备一个详细版, 需要的话可以再聊"

---

## 简历 vs 文档的"故事化"映射

| 文档章节 | 简历可转的故事 | 备注 |
|---|---|---|
| docs/13-chaos-and-failure.md §3 NCCL 排查 runbook | 故事模板 1A | 最常被问 |
| docs/13-chaos-and-failure.md §4 Xid 79 排查 | 故事模板 1C | GPU 故障标准 |
| docs/13-chaos-and-failure.md §5 Recovery 太慢 | 故事模板 1B (Ceph 故障) | 存储故障 |
| docs/15-multitenant-training-project.md 沙盒项目 | 故事模板 2 (0→1 建设) | 简历主线 |
| docs/12-prometheus-monitoring.md Prometheus 配置 | 故事模板 3A (利用率优化) | 性能优化 |
| docs/04-alternative-filesystems.md §1 选型对比 | 故事模板 4 (选型决策) | 体现判断 |
| docs/03-ceph-deep-dive.md §11 跨 DC 5 演练 | 故事模板 5 (容灾) | 大故障故事 |
| docs/15-multitenant-training-project.md 多租户 demo | 故事模板 2 变种 (团队规模扩) | 进阶版 |

---

## 写作模板总结

| 部分 | 字数 | 时间 |
|---|---|---|
| **3 个故障案例** | 每个 80-120 字 | 5-8 分钟/个 |
| **1 个 0→1 建设** | 150-200 字 | 8-10 分钟 |
| **1 个性能优化** | 100-150 字 | 5-8 分钟 |
| **1 个选型决策** | 100-150 字 | 5-8 分钟 |
| **可选: 1 个容灾** | 100-150 字 | 5-8 分钟 |

**总: 3-5 个故事, 共 30-50 分钟讲完**

---

## 反派自审 checklist

写完每个故事后, 反问自己:

- [ ] 数字有**前后对比**吗? (不只说"X", 说"从 A 到 B")
- [ ] 数字能**被验证**吗? (面试官可能追问怎么测的)
- [ ] **没有"我一个人完成 X"**? (除非确实是)
- [ ] 失败比成功更具体? (失败有症状 + 原因 + 修复)
- [ ] **技术选择有理由**? (不是"我们用了 Ceph" 而是"我们选 Ceph 因为 Y")
- [ ] 时间是真实的? (不写"我们 1 周搞定 100 卡集群" 这种)
- [ ] **不涉及公司机密**? (产品名 / 客户名 / 收入数字)

---

## 给你的下一步建议

1. **从 docs/13-chaos-and-failure.md runbook 选 3 个最像你经历过的故障** — 改写 3 个故事
2. **从 docs/15-multitenant-training-project.md 沙盒项目** — 改写 1 个 0→1 故事
3. **从 docs/04-alternative-filesystems.md 选型** — 改写 1 个选型故事
4. **背每个故事 5 分钟** — 朋友/家人听一遍, 问"听不懂哪里"再改

要不要我**对每个模板**再展开 1-2 个具体行业例子?或者直接**写 1-2 个完整的故事示例**(我可以提供某个典型公司类型的虚构案例, 但你需要替换成你的真实公司/数字)?

或者就以**这套模板 + 你的真实经历**直接收工?


---

## 来源

本文档是**模板/占位符**集合，不含可外部验证的具体事实主张。文中提及的具体技术文档路径已按 docs/ 实际文件名修正（原先 `docs/13-chas-and-failure.md` 等 typo 已统一为 `docs/13-chaos-and-failure.md`、`docs/15-multitenant-training-project.md`、`docs/04-alternative-filesystems.md`、`docs/11-k8s-and-crd.md` 等）；doc 03-ceph 章节映射中，原 "§11.18 跨 DC" 应理解为 **§11 "Ceph 在 AI 训练中的最佳使用场景"** 章节下讨论的多站点容灾部分（实际 doc 03 中"跨 DC / 多站点"内容分布在 §10 决策对比、§11 最佳使用场景、§12 主要缺点等段落中，无独立 §11.18 子节）。

- [^path-13]: `/mnt/aiinfra/docs/13-chaos-and-failure.md`（访问于 2026-08-16）
- [^path-15]: `/mnt/aiinfra/docs/15-multitenant-training-project.md`
- [^path-04]: `/mnt/aiinfra/docs/04-alternative-filesystems.md`
- [^path-11]: `/mnt/aiinfra/docs/11-k8s-and-crd.md`
- [^path-12]: `/mnt/aiinfra/docs/12-prometheus-monitoring.md`
- [^path-03]: `/mnt/aiinfra/docs/03-ceph-deep-dive.md`（含 §10/§11/§12 与跨 DC 相关内容）
