# 混沌工程 / Runbook / 故障演练实践

> 对应主文档 §八 Phase 5 故障实战部分

---

## 1. 什么是混沌工程

Netflix 首倡：通过对生产系统**主动制造故障**，验证：
- 监控系统能否在故障时报警
- 业务能否 graceful degrade
- 故障复盘是否有效

**对 AI Infra**：训练 / 推理是最怕故障的工作负载，**一次 NCCL hang = 几百 GPU 小时浪费**。所以主动注入故障、定期演练至关重要。

## 2. AI Infra 关心

- 训练 job 能否 graceful fail + checkpoint 恢复
- 推理 pod 能否 pod eviction 后快速重建
- 故障注入下 Prometheus 告警是否生效
- 集群能否处理多故障并发

## 3. 主流工具

| 工具 | 适用 | 力度 |
|---|---|---|
| **chaos-mesh** | K8s 原生，完整 | 高 |
| **LitmusChaos** | K8s 原生，社区大 | 高 |
| **Pumba** | 容器级别（stop / network） | 中 |
| **Kube Monkey** | Netflix 风格 random kill | 中 |
| **stress-ng** | 系统级（CPU / mem / IO） | 低 |
| **fio** | 存储级 IO 烧机 | 低 |
| **tc / netem** | 网络故障（delay / loss） | 中 |

## 4. chaos-mesh 实战

### 4.1 安装

```bash
# 装 helm
helm repo add chaos-mesh https://charts.chaos-mesh.org[^chaos-mesh]
helm install chaos-mesh chaos-mesh/chaos-mesh \
  -n chaos-mesh --create-namespace \
  --set chaosDaemon.runtime=containerd \
  --set chaosDaemon.socketPath=/run/containerd/containerd.sock
```

### 4.2 PodChaos（kill / restart）

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: PodChaos
metadata:
  name: pod-kill-training
spec:
  action: pod-kill
  mode: one
  selector:
    namespaces:
      - team-a
    labelSelectors:
      workload: trainer
  duration: "30s"
  scheduler:
    cron: "@every 1m"   # 每分钟杀一个
```

### 4.3 NetworkChaos

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: NetworkChaos
metadata:
  name: network-delay
spec:
  action: delay         # delay / loss / duplicate / reorder / corrupt
  mode: one
  selector:
    namespaces:
      - team-a
  delay:
    latency: "200ms"
    correlation: "75"
    jitter: "50ms"
  duration: "5m"
```

### 4.4 IOChaos

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: IOChaos
metadata:
  name: io-burn
spec:
  action: latency    # latency / fault / attrOverride / mistake
  mode: all
  selector:
    namespaces:
      - team-a
  delay:
    latency: "100ms"
  volumePath: /var/lib/storage
  path: /var/lib/storage/data
  duration: "3m"
```

### 4.5 StressChaos

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: StressChaos
metadata:
  name: cpu-stress
spec:
  mode: one
  selector:
    namespaces:
      - team-a
    labelSelectors:
      tier: worker
  stressors:
    cpu:
      workers: 4
      load: 80    # %
    memory:
      workers: 2
      size: "4Gi"
  duration: "10m"
```

### 4.6 实验编排（Workflow）

```yaml
# chaos-mesh v2.x 推荐用 Schedule + 多个 Chaos 对象组合编排 <!-- fix E5: chaos-mesh v2.x Workflow API 已重构（templateType → type），推荐 Schedule 编排-->
# 下面是 v1alpha1 Workflow 的简版示例（v2.x 已重构，entry/templateType API 改为 type: Serial/Parallel）
apiVersion: chaos-mesh.org/v1alpha1
kind: Workflow
metadata:
  name: ai-infra-drill-1
spec:
  entry: nccl-failure
  templates:
  - name: nccl-failure
    type: Serial        # v1alpha1 用 templateType；v2.x 改名为 type
    duration: "5m"
    children:
    - network-delay-then-pod-kill

  - name: network-delay-then-pod-kill
    type: Serial
    children:
    - observe

  - name: observe
    type: Serial
    duration: "3m"   # 留 3 分钟观察
```

## 5. LitmusChaos 实战

### 5.1 安装

> ⚠️ **存疑**：原文 `kubectl apply -f https://litmuschaos.io/charts/chaos-operator-v2.13.0.yaml` 路径未在官方文档（docs.litmuschaos.io / litmuschaos.io 根域）确认可访问；LitmusChaos 官方推荐方式为 **Helm 安装**（https://docs.litmuschaos.io/docs/getting-started/installation/）[^litmuschaos-install]，如：

```bash
# 官方主推 Helm
helm repo add litmuschaos https://litmuschaos.github.io/chaos-charts
helm install chaos litmuschaos/litmus --namespace=litmus --create-namespace
```

离线/单文件安装请按官方文档说明（建议在执行前到 https://docs.litmuschaos.io/ 查最新版本号）。

### 5.2 实验样本

- **pod-delete**
- **container-kill**
- **pod-network-loss**
- **disk-pressure**
- **node-cpu-hog**
- **node-memory-hog**

```yaml
apiVersion: litmuschaos.io/v1alpha1
kind: ChaosEngine
metadata:
  name: engine-nginx
spec:
  engineState: active
  appType: nonstate
  chaosServiceAccount: litmus-admin
  experiments:
  - name: pod-delete
    spec:
      components:
        env:
        - name: TOTAL_CHAOS_DURATION
          value: "30"
        - name: CHAOS_INTERVAL
          value: "10"
        - name: FORCE
          value: "60"
```

## 6. Failure Mode Library（AI Infra 必测）

**故障注入决策树**：

```mermaid
flowchart TD
    A[AI Infra 故障演练<br/>开始] --> B{故障类型?}

    B -->|网络| C1[延迟]
    B -->|网络| C2[丢包]
    B -->|网络| C3[断开]
    B -->|GPU| C4[Pod Kill]
    B -->|GPU| C5[驱动挂起]
    B -->|存储| C6[IO 延迟]
    B -->|存储| C7[OSD Down]
    B -->|进程| C8[NCCL 崩溃]

    C1 --> D1[chaos-mesh<br/>NetworkChaos<br/>delay 200ms]
    C2 --> D2[NetworkChaos<br/>loss 5%]
    C3 --> D3[直接关 ib port<br/>或 NetworkChaos partition]
    C4 --> D4[PodChaos<br/>pod-kill]
    C5 --> D5[GPU 驱动雷杀<br/>nvidia-smi 错位]
    C6 --> D6[IOChaos<br/>latency 100ms]
    C7 --> D7[手动 ceph osd down]
    C8 --> D8[kill training process]

    D1 --> E[验证告警<br/>系统]
    D2 --> E
    D3 --> E
    D4 --> E
    D5 --> E
    D6 --> E
    D7 --> E
    D8 --> E

    E --> F{自动恢复?}
    F -->|是| G[✅ pass]
    F -->|否| H[复盘 + 修复]

    style A fill:#fc6
    style D1 fill:#faa
    style D2 fill:#faa
    style D3 fill:#faa
    style D4 fill:#faa
    style D5 fill:#faa
    style D6 fill:#faa
    style D7 fill:#faa
    style D8 fill:#faa
    style G fill:#9f9
    style H fill:#f96
```

**故障类型 vs 注入工具对照表**：

```mermaid
flowchart LR
    subgraph Net["网络层"]
        N1["NetworkChaos<br/>delay/loss/duplicate"]
        N2["tc netem<br/>系统命令"]
        N3["ip link set down<br/>手工关 port"]
    end

    subgraph GPU["GPU 层"]
        G1["PodChaos<br/>pod-kill"]
        G2["GPU stress<br/>lock clock + heavy kernel"]
        G3["注入 Xid 79<br/>nvidia-smi -r 反复"]
    end

    subgraph Store["存储层"]
        S1["IOChaos<br/>latency"]
        S2["fio burn<br/>磁盘烧机"]
        S3["手动 ceph osd down<br/>或 Longhorn"]
    end

    subgraph App["应用层"]
        A1["kill training<br/>process"]
        A2["用 bcc 阻塞<br/>syscall"]
        A3["故意 NaN<br/>数据有 bad line"]
    end

    style N1 fill:#faa
    style N2 fill:#faa
    style N3 fill:#faa
    style G1 fill:#faa
    style G2 fill:#faa
    style G3 fill:#faa
    style S1 fill:#faa
    style S2 fill:#faa
    style S3 fill:#faa
    style A1 fill:#faa
    style A2 fill:#faa
    style A3 fill:#faa
```

**Training Job Graceful Failure 流程图**：

```mermaid
sequenceDiagram
    participant T as Training Process
    participant CKPT as Checkpoint Manager
    participant D as Detection<br/>(DCGM / NCCL events)
    participant M as K8s / Kueue
    participant ONC as Oncall

    T->>D: GPU Xid 79 / NCCL hang
    D->>D: 检测到异常信号
    D->>T: 发 SIGTERM<br/>(graceful shutdown)

    T->>CKPT: 写最后一个 checkpoint
    T->>T: 清理 ranks
    T-->>D: 退出

    D->>M: 触发 pod 驱逐
    M->>M: K8s reschedule<br/>或 Kueue 重新排队

    alt 通过 checkpoint 恢复
        M->>T: 拉起新的 training
        T->>CKPT: 加载最近 checkpoint
        T->>T: 续训
    else 不可恢复
        M->>ONC: alert 到 oncall
        ONC->>M: 人工介入
    end

    rect rgb(255, 240, 240)
        Note over T,ONC: oncall 期间收集信息 / 复盘
    end
```



| 故障模式 | 工具 | 验证点 |
|---|---|---|
| **NCCL hang** | chaos-mesh `NetworkChaos: 5% loss` | Kueue/Volcano 工作流重试 |
| **GPU 重启** | chaos-mesh `PodChaos: pod-kill` | checkpoint 恢复 |
| **Node fail** | chaos-mesh `StressChaos: cpu` | K8s reschedule |
| **Storage 慢 IO** | chaos-mesh `IOChaos: latency` | data loader fallback |
| **OOM** | chaos-mesh `StressChaos: memory` | eviction + 重启 |
| **Network split** | chaos-mesh `NetworkChaos: packet loss 100%` | gang-scheduling 重试 |
| **Image pull fail** | chaos-mesh `PodChaos: kill` long enough | 触发 pull 失败兜底 |
| **Disk full** | chaos-mesh hostPath manipulation | mount 失败 fallback |
| **Ceph OSD down** | chaos-mesh `IOChaos` to OSD host | 数据可用 |
| **交换机断** | 关 IB 端口 (`ip link down` from server) | dual-rail 切换 |

## 7. 数据备份 / 恢复

### 7.1 模型权重备份

```bash
# 训练期每 N 分钟 snapshot
rsync -avz /checkpoints/latest/ \
    backup-host:/backup/checkpoints/

# 上 S3
aws s3 sync /checkpoints/ s3://ai-checkpoints/$(date +%Y%m%d)/
```

### 7.2 训练状态恢复

```python
# PyTorch
checkpoint = {
    'model': model.state_dict(),
    'optimizer': optimizer.state_dict(),
    'epoch': epoch,
    'scaler': scaler.state_dict(),
}
torch.save(checkpoint, '/checkpoints/latest.ckpt')
# 恢复
ckpt = torch.load('/checkpoints/latest.ckpt')
model.load_state_dict(ckpt['model'])
```

### 7.3 存储快照

```bash
# LVM snapshot（db）
lvcreate --size 1G --snapshot --name db-snap /dev/vg0/db

# ZFS snapshot
zfs snapshot pool/data@backup-$(date +%Y%m%d)

# Ceph RBD snapshot
rbd snap create <pool>/<image>@backup

# JuiceFS volume 级拷贝
juicefs rmr /mnt/jfs/data/.snap 2>/dev/null
juicefs snapshot <volume-name> <snapshot-name>   # Meta 服务 API；CLI 不一定可用
```

> ⚠️ **存疑**：JuiceFS CLI 在不同版本下 snapshot 子命令的可用性不同，**`juicefs snapshot /src /dst` 不一定是标准用法**——JuiceFS 推荐使用 `juicefs` 客户端执行元数据操作（`juicefs meta snapshot`），或直接调用 JuiceFS Meta/Redis 服务 API。生产执行前请按 JuiceFS 版本文档（https://juicefs.com/docs/）核对当前命令。

## 8. Runbook 模板

```markdown
# Runbook: [故障标题]

**症状**:
- 系统 / 监控出现 XX 报警
- 业务表现：XXX

**P0 影响范围**:
- 用户数 / 业务量
- 估算金额损失

## 1. 检测（< 2 min）

列出：
- 哪个 alert firing
- 对应 dashboard URL
- 测试命令验证影响

## 2. 隔离（< 5 min）

按步骤：
- cordon 哪个 node
- evict 哪个 pod
- 切换到 backup

## 3. 定位（< 30 min）

可能原因 + 验证步骤：
- 假设 1：某服务 hang → `kubectl describe pod`
- 假设 2：网络 partition → `ping / nc` 同 pod
- 假设 3：存储 hung → `ceph health`

## 4. 缓解（< 1 hour）

短期绕开：
- manual restart service
- 切到 standby cluster

## 5. 修复（> 1 hour，需要 code change）

- 文件：哪段 code
- PR：链接

## 6. 复盘

- 时间线
- 监控覆盖
- 沟通错漏
- TODO
```

### Runbook 示例：NCCL AllReduce Timeout

```markdown
## Runbook: NCCL AllReduce Timeout (CRITICAL)

### 症状
- 训练卡住 > 5 分钟，无 step 输出
- AlertManager firing `NCCLAllReduceTimeout`
- 业务：客户 X 的训练中断

### 1. 检测（< 1 min）
- 看 NCCL_DEBUG_FILE（默认 `/tmp/nccl*.log`）
- 看 promql `nccl_allreduce_p99`

### 2. 隔离（< 5 min）
- `kubectl cordon <some-node>` 
- 驱逐 kube-system 上的 pod
- Kueue 重调度受影响的 PyTorchJob

### 3. 定位
常见原因：
1. IB 端口 down → `ibstat`
2. NCCL 进程没启动 → `ss -tin | head`
3. 网络卡 → `ping / nc <other-node>`
4. PyTorch 内部错误 → `kubectl logs`

### 4. 缓解
- kill job，`kubectl delete pytorchjob X --now`
- 触发自愈重跑（Kueue preemption）
- 用 checkpoint resume

### 5. 修复
排查完再合并代码上线
```

## 9. 故障演练 SOP

### 9.1 月度演练清单

```yaml
月度:
  - 一周: 网络故障（IB 端口 down + RoCE loss）
  - 二周: GPU 故障（pod-kill + cold start）
  - 三周: 存储故障（IO delay + OSD down）
  - 四周: 集群故障（K3s down + etcd loss）

季度:
  - GPU 集群级别演练（驱逐 25% 节点）
  - 全集群网络 split-brain
  - 整个 region offline（跨 region 演练）
```

### 9.2 关键做法

1. **每个演练前**：PagerDuty / IM 中 mirror state
2. **演练中**：所有改动 trigger changelog
3. **演练后**：24h 内写复盘报告
4. **复盘报告格式**：timeline / 影响 / MTTD / MTTR / 改进项

## 10. 面试题型库

1. **chaos-mesh 和 LitmusChaos 选？**
   - 答：复杂实验（组合）chaos-mesh；CRD 模式 LitmusChaos

2. **演练频率？**
   - 答：生产环境周/月度，新功能上线必经演练

3. **怎么确认监控报警真的会 fire？**
   - 答：故障注入后必须触发；alert 演练（parkour / alertmanager 静默期清理）

4. **Runbook 与 Slack 频道与 oncall 关系？**
   - 答：Runbook 集中；Slack #oncall 实时；oncall 7×24

5. **GPU 故障怎么演练？**
   - 答：非生产 cluster 演练 + 模拟 Xid 79

6. **NCCL hung 怎么定位？**
   - 答：NCCL_DEBUG=INFO + IB diag + topology 看

7. **Ceph OSD 故障演练怎么做？**
   - 答：`ceph osd down X`，观察 backfill 时间

8. **故障复盘的关键是什么？**
   - 答：timeline（detect / triage / mitigate / fix）+ MTTD/MTTR + 改进 TODO

9. **哪些故障不该演练？**
   - 答：不可能 graceful degrade 的（磁盘 corruption、节点级 bug）

10. **怎么定演练成功？**
    - 答：detected within X min + service degraded gracefully + no business impact

## 11. 进一步阅读

### 必读
- *《Chaos Engineering》*（Casey Rosenthal）Netflix 团队
- [Chaos Engineering Manifesto](https://principlesofchaos.org/)[^chaos-manifesto]

### 实战
- [chaos-mesh docs](https://chaos-mesh.org/)
- [LitmusChaos docs](https://docs.litmuschaos.io/)
- Google SRE Book 第 22 章 "Reliable Product Launches with End-to-End Testing"

### 论文
- "Chaos Engineering" (IEEE Software, 2016)
- "Netflix Auto Scaling on the AWS Cloud" (Netflix Tech Blog)

---

## 12. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | E5 | §4.6 Workflow YAML：加注释说明 chaos-mesh v2.x Workflow API 已重构（`templateType` → `type`），推荐用 Schedule + 多 Chaos 对象组合；YAML 示例同步更新为 `type: Serial` |
| 2026-08-14 | F1 | §4 IOChaos `action` 合法值修正：read/write/readwrite → latency/fault/attrOverride/mistake |
| 2026-08-14 | F2 | §4.7 Mermaid 时序图：`end rect` → `end`（Mermaid lint 修复） |
| 2026-08-14 | F2 | §4.7 Mermaid 时序图：`end rect` → `end`（Mermaid lint 修复） |
| 2026-08-16 | N1 | §5.1 LitmusChaos 安装路径标 ⚠️ 存疑；改写为官方主推 Helm 安装 |
| 2026-08-16 | N2 | §7.3 JuiceFS snapshot 标 ⚠️ 存疑；不同版本 CLI 命令差异显著 |
| 2026-08-16 | N3 | 全文补行内脚注（Chaos Mesh 官方文档 / Chaos Engineering Manifesto）并新增"## 来源"节 |

---

## 来源

[^chaos-mesh]: Chaos Mesh 官方文档, https://www.chaos-mesh.org/docs/ - 原文："Chaos Mesh is an open source cloud-native Chaos Engineering platform... Chaos Mesh is built on Kubernetes CRD... incubating project hosted by CNCF"；当前文档版本 2.8.4（访问于 2026-08-16）
[^litmuschaos-install]: LitmusChaos 官方文档, https://docs.litmuschaos.io/docs/getting-started/installation/ - 官方主推 Helm 安装方式（具体 URL/版本请以官方文档为准，原文 `https://litmuschaos.io/charts/chaos-operator-v2.13.0.yaml` 未在 2026-08 期间可访问）
[^chaos-manifesto]: Chaos Engineering Manifesto, https://principlesofchaos.org/ - Casey Rosenthal 等撰写，是混沌工程领域的奠基性文件（访问于 2026-08-16；本会话尝试抓取时连接不稳定）
[^netflix-asg]: Netflix Tech Blog, https://netflixtechblog.com/ - "Netflix Auto Scaling on the AWS Cloud"（在博客合集内，搜索标题）—— 持续交付/混沌工程背景参考
