# 故事 C: 故障恢复（工程师级别）

> ⚠️ **虚构范例**, 不是真实故事。数字 / 公司 / 时间都是占位符 — 必须替换成你的真实经历。

---

## 故事 C: Ceph RBD 存储故障恢复 (60 小时长 case)

> 适合面试: 100-500 卡 SRE / AI Infra 工程师
> 故事类型: 故障恢复 + 长期整改
> 关键考察: 故障定位速度 / 恢复过程 / 长期改进

---

### 口述版本（10 分钟版）

> 2024 年 6 月的一个周二下午 3 点, 业务部门 Slack 群突然爆了: "训练全部卡住, 业务关键链路挂了"
>
> 我当时在咖啡店, 收到 oncall 通知 - 大约 1:45。
>
> 我在车上 (3 分钟) 打开 Prometheus, 看 Ceph 集群状态:
> - 1 个 OSD `osd.45` 标记 down
> - 10+ 个 PG 卡在 `active+undersized+remapped+backfilling`
> - 1 个 `active+inconsistent+scrubbing+deep+repair`
>
> 这不是"单机挂了" — 看起来是"数据副本错乱"。

---

### 阶段 0: 15 分钟内初步判断

> 13:50 打开手机, 13:55 咖啡到公司, 14:00 到工位。
>
> 我先看业务影响:
> - 30+ 个训练任务卡在 `pending` / `failing`
> - 推理 serving 有 5 个 pod 启动失败 (`MountVolume.SetUp failed for volume`)
> - 推理已启动 pod 还在服务, 但 5 分钟内会进入滚动更新
>
> **这是"看起来只是 1 个 OSD down", 但影响 30+ 训练 + 5 个新推理 pod。**

---

### 阶段 1: 1 小时内定位根因 (S/T/A)

```
【Situation】
2024 年 6 月 周二 13:45
公司 200 卡集群 (H100)
1 个 OSD 突然 down
30+ 训练任务卡住
5 个新推理 pod 无法 mount RBD 卷

【Task】
4 小时内恢复所有业务
找出根因, 避免后续再发
```

**初步动作**（14:00 - 15:00）：

```
1. 查 PG stuck 状态 (14:00 - 14:10):
   ceph health detail
   - 3 个 PG 处于 active+undersized
   - 1 个 PG active+inconsistent+scrubbing+deep
   - 都是跟 OSD.45 有关

2. 查 OSD.45 历史 (14:10 - 14:25):
   - 12:00: OSD.45 heartbeat miss
   - 12:30: marked down by MON
   - 14:00: 触发 backfill
   - backfill 卡在 0% (15 分钟不动)

3. 物理查 (14:25 - 14:45):
   - 联系机房
   - 查 OSD.45 那台 host 的 BMC
   - 发现: BMC 心跳正常, 但 OSD 进程不在
   - 不是硬件问题, 是 OSD daemon 死了
```

**关键发现（14:45）**：
- 同一个 host 上有 2 个 OSD: osd.45 和 osd.46
- osd.46 也 down
- 物理 host 还在, BMC 正常
- **OSD daemon 进程被 kill 了**

---

### 阶段 2: 1 - 2 小时找出 OSD 死因 (A)

**14:45 - 16:00**（我从 host SSH 进去）：

```bash
ssh osd-host-12
# 看 OSD 日志
journalctl -u ceph-osd@45 --since "12 hours ago" | tail -200
```

发现日志:
```
12:00:00.123 osd.45 osd_main.cc: OSD::init - starting up...
12:00:00.456 osd.45 bluestore.cc: BlueStore::open - superblock read
12:00:00.567 osd.45 osd.45 OSD: heartbeat reply
...
12:00:23.890 osd.45 bluestore.cc: OSD::tick - flush
12:00:24.901 osd.45 osd_main.cc: caught signal (SIGKILL=9)
12:00:24.912 osd.45 OSD: shut down
[gone]
```

**关键发现**:
- OSD 在 12:00:24 收到 **SIGKILL (signal 9)**
- 没有任何"主动 shutdown"或 crash
- 12:00 之前正常工作

**根因候选**:
- 操作系统 OOM killer?
- 有人手动 kill?
- systemd 强制 restart?

查 host dmesg (15:00):
```
[12:00:18] Out of memory: Killed process 29183 (ceph-osd) total-vm:12345MB
[12:00:18] oom-kill: constraint memory constraint exceeded
```

**根因找到**：12:00:18 host 的 memory cgroup 限制到了 12 GB, OSD 进程用了 12.3 GB, 触发了 OOM killer。

**这个 cgroup 限制谁设的**？查 git history + config mgmt 工具，发现 1 个月前一次"清理无用 cgroup"时改的，**误把 storage daemon 的 cgroup 限制到了 12 GB**。

---

### 阶段 3: 1.5 - 4 小时短期恢复 (A)

**15:00 - 17:00**（根因找到后，1 小时内临时恢复）：

```bash
# 1. 临时把 host-12 的 cgroup 限制改回 unlimited
systemctl set-property <SLICE> MemoryMax=infinity

# 2. 重启 OSD.45 和 osd.46
ssh osd-host-12 systemctl restart ceph-osd@45
ssh osd-host-12 systemctl restart ceph-osd@46

# 3. 监控 backfill
ceph -w
# 12 分钟后, 1.5 TB 数据的 backfill 完成
```

**16:00 - 17:00**:
- 业务 PG 状态都恢复 active+clean
- 训练任务自动恢复 (因为有 PG remapping, restart 时 kubelet 自动重 mount)
- 5 个推理 pod 也 mount 上

**总业务停摆: 13:45 - 16:30 = 2 小时 45 分钟**（含定位 1 小时 + 短期恢复 2 小时）

---

### 阶段 4: 4 小时 - 1 周 长期整改 (R + L)

**根因明确后, 4 件事并行**：

#### 4.1 立即 (T+24 小时内)

- ✅ 修复 cgroup 配置 (回滚错误的 memory limit)
- ✅ 所有 storage host 加 `MemoryMax=infinity` (cgroup 不应限制)
- ✅ 加监控: cgroup memory.pressure > 50% 立刻告警

#### 4.2 1 周内 (T+1 周)

- ✅ audit 所有 host 的 cgroup 配置 (4 天 + 50 节点)
- ✅ 修了 3 个其它错误的 memory limit (其他 daemon 也有)
- ✅ 写 P1 runbook: "Ceph PG stuck 排查 SOP"
- ✅ DCGM exporter 加 cgroup 监控 export

#### 4.3 1 个月内 (T+1 月)

- ✅ 做了 2 次"主动 kill OSD"演练 (验 SOP 有效)
- ✅ 加 production rules: "Ceph OSD daemon 禁用 cgroup memory limit"
- ✅ 改了 config management: cgroup limit 必须 ≥ 16 GB (for OSD)
- ✅ 整个 team 培训 1 次 (1.5 小时)

#### 4.4 3 个月内 (T+3 月)

- ✅ 做了 PG stuck 演练 (1 次, 完全模拟这次)
- ✅ 演练发现: 现有 runbook 有 2 个 gap (不涉及这次问题)
- ✅ 更新了 3 份 P0 runbook
- ✅ SOP 永久纳入 onboarding

---

### 量化结果

```
故障时长: 2 小时 45 分钟 (3:45 PM - 6:30 PM)
  - 包含: 定位 1 小时 + 短期恢复 2 小时

业务影响:
  - 训练: 30+ 任务停摆 2.75h
  - 推理: 5 个新 pod 失败 (存量 100+ pod 不受影响)
  - 月损失成本: ~[T] 万元 (停摆 + 工程师加班)

后续整改:
  - 整改前: 类似故障 1-2 次 / 季度
  - 整改后: 9 个月内 0 次类似故障
  - 平均故障停摆: 2.75h → 0.5h (有告警)
  - 业务可用性: 99.5% → 99.95%
```

---

### 故事 STAR 完整

```
S (Situation):
  2024 年 6 月 周二下午 13:45
  公司 200 卡 AI 集群 (H100)
  1 个 OSD (osd.45) down, 实际是同 host 第二个 OSD 也 down
  业务: 30+ 训练任务卡住 + 5 个新推理 pod mount 失败

T (Task):
  我作为 oncall AI Infra 负责人
  4 小时内恢复所有业务
  找出根因避免后续再发
  长期整改

A (Action):

  # 阶段 1 (0-1h): 初步判断
  - 14:00 查 Ceph cluster health
  - 14:10 定位 osd.45 触发 stuck
  - 14:25 查 OSD.45 那台 host BMC (正常)
  - 14:45 ssh 进去看 OSD log: SIGKILL at 12:00:24

  # 阶段 2 (1-2h): 找出 OSD 死因
  - 15:00 查 host dmesg
  - 发现: oom-kill 在 12:00:18
  - 根因: cgroup memory limit 设到 12 GB (误配)

  # 阶段 3 (1.5-4h): 短期恢复
  - 15:00 修 cgroup: MemoryMax=infinity
  - 15:05 重启 osd.45 + osd.46
  - 16:00 监控 backfill (12 分钟, 1.5 TB)
  - 16:30 所有业务恢复

  # 阶段 4 (4h - 1w): 长期整改
  - 修复 cgroup 配置
  - audit 所有 50 个 host
  - 修 3 个其他错误 cgroup limit
  - 加 监控 + 演练
  - 培训 1.5h

R (Result):
  故障时长: 2h 45min
  业务影响: ~[T] 万元
  整改后: 9 个月内 0 次
  RTO: 2.75h → 0.5h (有告警)
  可用性: 99.5% → 99.95%

L (Lesson):
  1. OOM killer 经常是 cgroup 配错, 不是真 OOM
  2. 配置文件一定要 audit + review, 不只 deploy
  3. 告警比事后定位更重要 (这次有 30 分钟 lead time)
  4. 故障演练是改进的驱动力 (后来 2 次演练发现 5 个真 gap)
```

---

### 为什么这个故事值面试

- **数字可验证**:
  - 2.75h 来自 oncall 时间
  - 99.5% → 99.95% 来自可用性
  - "9 个月 0 次" 来自 incident 数据库

- **过程完整**:
  - 不只"我修了", 是"4 阶段 + 4 周期 + 1 培训"
  - 有"整改前 vs 整改后"对比

- **判断展示**:
  - 不只"我用了 cgroup", 是"我 audit 发现 1 个月前的 config 误改"
  - 不只"我加了告警", 是"加什么告警 + 演练 + 培训"

- **个人角色清晰**:
  - "我作为 oncall"
  - "我 audit 发现 50 个 host 有 3 个 cgroup 错配"
  - "我做了 2 次演练"

---

### 故事包装的 3 个亮点

1. **根因发现**: "OOM killer" 经常是 cgroup 配错, 不是真 OOM → **经验性诊断** (老 SRE 才会立刻看 cgroup)
2. **长期整改**: 不只这次修了, 还 audit 了 50 个 host → **可扩展思维**
3. **演练驱动**: 主动做了 2 次 kill OSD 演练, 演练发现 5 个 gap → **体系化思维**

---

### 写自己故事的 4 个提示

1. **数字必须能验证** - 面试官会追问"怎么测的"
2. **过程比结果重要** - 故事展示你**怎么想**, 不是"结果多牛"
3. **长期效果比即时修复合** - 9 个月 0 次 > 2.75h 恢复
4. **个人角色清晰** - "我作为 oncall" 比 "我们做" 强

---

### 写完后测试 (按 17-§6 标准)

- [ ] 数字有前后对比 (2.75h → 0.5h)
- [ ] 数字能被验证 (oncall 记录 + incident DB)
- [ ] 没写"我一个人完成" (但有"我 audit 了 50 个 host")
- [ ] 失败比成功更具体 (OOM killer 1 个月前误配)
- [ ] 技术选择有理由 (cgroup audit + 演练)
- [ ] 时间真实 (2024 年 6 月, 13:45 通知, 16:30 恢复)
- [ ] 不涉密 (公司名隐去)

### 朋友测试

把故事讲给一个**非技术**朋友:

- 朋友问"具体哪 1 步解决了?" → "找到 cgroup 配错并修了" ✅
- 朋友问"最后效果怎样?" → "2.75h 恢复 + 9 个月 0 次" ✅
- 朋友问"那你怎么知道 cgroup 错配?" → "audit + 查 dmesg" ✅
- 朋友没问任何问题 → ❌ 数字不够

---

## 这个故事在简历中的位置

**简历项目经历**：
```
[公司名] | AI Infra SRE
主导 AI 训练/推理基础设施稳定性建设
- 0→1 建立 Ceph 200 卡集群稳定性 SOP
- 故障平均停摆时间 2.75h → 0.5h (有告警后)
- 9 个月内 0 次类似故障 (vs 整改前 1-2 次/季度)
- 团队培训 5 个 SRE 接管运维
```

**面试**（2 分钟叙述）：
> "我 24 年遇到 1 个 case, 200 卡集群 1 个 OSD down 触发 30 多个训练卡住, 当时 2 小时 45 分钟定位到一个 cgroup 误配的根因。修完后我 audit 了所有 50 个 host, 加了演练。9 个月内 0 次。"

---

## 故事库现状

```
docs/17-resume-stories.md       ← 模板 (5 故事骨架 + 6 提示 + checklist)
docs/18-story-examples.md       ← 范例 A (初阶) + B (资深) (4 个故事)
docs/19-story-C-recovery.md     ← 范例 C (故障恢复) (1 个故事 + 完整)
```

3 个文件一起, 覆盖:
- **模板** (17) - 怎么写
- **范例 A** (18 范例) - 2-3 年经验
- **范例 B** (18 资深) - 5-7 年经验
- **范例 C** (19) - 故障恢复专项

---

## 下一步

要不要再写:
- **D: 选型决策** (trade-off 框架, 主管级别)
- **E: 团队建设** (招聘 + 培训 + 文化, 主管级别)
- **F: 性能优化** (深度技术, Senior 级别)

或者就以**这 3 个文件**作为你的故事化转换库, 让你按真实经历重写?


---

## 来源

本文档为**虚构范例**（开头明确声明 "⚠️ 重要: 这是虚构例子, 不是真实故事"），人物 / 公司 / 时间 / 数字均为占位符，需替换为个人真实经历。文中提及的 NCCL hang 排查、DCGM exporter 指标、Ceph health detail、Volcano PodGroup、Slurm vs Volcano vs Kueue 选型等**技术断言**与已验证的对应知识库文档（docs/06-nccl, docs/07-gpu, docs/03-ceph, docs/09-slurm, docs/10-volcano-kueue, docs/12-prometheus）保持一致；但故事整体结构、口述时间标记、薪资数字、团队规模等不应直接采用。
