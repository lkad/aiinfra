# Volcano + Kueue 调度深度

> 对应主文档 §15 的调度框架全景部分

---

## 1. 双框架介绍

### 1.1 Volcano

CNCF **Graduated project** (2023)。K8s 原生 batch scheduling system。
**核心能力**：Gang scheduling / Fair-share / Queue hierarchy / Topology-aware

### 1.2 Kueue

SIG K8s Incubating。K8s 原生 **轻量级** job queueing system。
**核心能力**：ClusterQueue / Workload / ResourceFlavor / 配额管理

## 2. AI Infra 关心什么

- **多租户公平**：如何 A 团队 60% / B 团队 30% / C 团队 10% 分配
- **Gang scheduling**：4 卡训练 = 4 卡原子分配（不要分两次）
- **Priority + Preemption**：高优先级客户抢占低优先级
- **Topology-aware**：NP / rack / zone 拓扑感知

## 3. Volcano 核心

### 3.1 Gang Scheduling 时序图

**传统 static scheduling 失败场景**：

```mermaid
sequenceDiagram
    participant U as 用户
    participant K as K8s scheduler
    participant N1 as Node 1
    participant N2 as Node 2
    participant N3 as Node 3
    participant N4 as Node 4

    U->>K: 提交 job 要 4 pod
    K->>N1: pod 1 起
    K->>N2: pod 2 起

    Note over K: 集群只够 3 副本

    K-->>N1: ✗ pod 3 Pending (资源不足)
    K-->>N2: ✗ pod 4 Pending

    Note over N1,N2: pod 1, pod 2 起但 hang<br/>等待同伴
    Note over N1,N2: **资源浪费 + 训练 stall**
```

**Volcano gang scheduling 修复**：

```mermaid
sequenceDiagram
    participant U as 用户
    participant V as Volcano
    participant N1 as Node 1
    participant N2 as Node 2
    participant N3 as Node 3
    participant N4 as Node 4

    U->>V: 提交 PodGroup {minMember: 4}
    V->>V: 检查能否分配 4 个<br/>全部节点同时满足？

    alt 集群资源够
        V->>N1: reserve + bind pod 1
        V->>N2: reserve + bind pod 2
        V->>N3: reserve + bind pod 3
        V->>N4: reserve + bind pod 4
        Note over N1,N4: 全部 pod 同步起<br/>训练可开始 ✓
    else 集群资源不够 4
        V-->>U: 不分配任何 pod<br/>PodGroup remains Pending
        Note over V: 等其他 job 完成<br/>资源够了再 gang 起来
    end
```

### 3.2 核心 CRD

```yaml
# PodGroup（启动条件）
apiVersion: scheduling.volcano.sh/v1beta1
kind: PodGroup
metadata:
  name: my-job
spec:
  minMember: 8          # gang 最小 8 副本
  minAvailable: 8
  queue: default        # Queue 名
  priorityClassName: high-priority
```

**PodGroup 工作原理**：

```mermaid
stateDiagram-v2
    [*] --> Pending: 用户提交
    Pending: Pending 状态<br/>等待资源够 minMember
    Pending --> Running: 资源够 + gang 起齐
    Running: Running
    Running --> Completed: 所有 pod 完成
    Running --> Failed: 任一 pod 失败<br/>(exceed retries)
    Completed --> [*]
    Failed --> [*]

    Pending --> Failed: 排队超时<br/>(spec.timeout)

    note right of Running
        一旦 Running 状态
        即使中途某 pod crash
        Volcano 视 job 失败
    end note
```

### 3.3 Queue + Resource

```yaml
apiVersion: scheduling.volcano.sh/v1beta1
kind: Queue
metadata:
  name: default
spec:
  weight: 1
  reclaimable: false
  capability:
    cpu: "100"
    memory: "1000Gi"
    nvidia.com/gpu: "32"
```

**Queue 层级与公平分配**：

```mermaid
flowchart TB
    Q1[Queue: production<br/>weight=2]
    Q2[Queue: dev<br/>weight=1]
    Q3[Queue: best-effort<br/>weight=1]

    Q1 --> S1["Training Job A (4 GPU)"]
    Q1 --> S2["Inference Job B (2 GPU)"]

    Q2 --> S3["Training Job C (2 GPU)"]
    Q2 --> S4["Experiment Job D (1 GPU)"]

    Q3 --> S5["Demo Job E (1 GPU)"]

    RG[Resource Pool<br/>Total: 8 GPU]
    Q1 -. capacity share .-> RG
    Q2 -. capacity share .-> RG
    Q3 -. capacity share .-> RG

    note["weight 比例 = 2:1:1<br/>production 优先"]

    style Q1 fill:#9f9
    style RG fill:#fc6
```

### 3.4 核心 scheduler plugins

| Plugin | 作用 |
|---|---|
| **gang** | PodGroup 整组起 |
| **priority** | 多类优先级 |
| **fairshare** | 公平份额 |
| **drf** | Dominant Resource Fairness |
| **topology** | 拓扑感知 |
| **capacity** | 容量调度 |
| **preempt** | 抢占策略 |

### 3.4 部署

```bash
helm repo add volcano-sh https://volcano-sh.github.io/helm-charts
helm install volcano volcano-sh/volcano \
    -n volcano-system --create-namespace \
    --set custom.admissionQueue=default
```

### 3.5 集成 PyTorchJob

Volcano 与 Kubeflow Training Operator 天然集成：

```yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: train-job
spec:
  runPolicy:
    schedulingPolicy:
      queue: default
      priorityClassName: high
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      template:
        spec:
          schedulerName: volcano    # 用 volcano
          ...
```

### 3.6 Volcano 适用 NPU 国产卡

```yaml
apiVersion: v1
kind: Pod
metadata:
  annotations:
    volcano.sh/npu-gpu: "1"     # 申请 1 NPU
spec:
  schedulerName: volcano
  containers:
  - name: train
    resources:
      limits:
        huawei.com/Ascend910: 1
```

## 4. Kueue 核心

### 4.0 Kueue Workload 生命周期（时序图）

```mermaid
stateDiagram-v2
    [*] --> Pending: 用户提交 Workload
    Pending: Pending 状态<br/>配额不足等 suspend
    Pending --> Admitted: 配额满足<br/>admission webhook

    Admitted: Admitted<br/>(同步创建 Kueue Job 到 K8s)
    Admitted --> Running: pods 实际启动
    Running: Running
    Running --> Finished: workload 完成
    Running --> Evicted: 配额被回收<br/>(preempt)
    Evicted --> Pending: 重新排队

    Finished --> [*]
    note right of Evicted
        Kueue 在 Preemption 发生时
        会同步发 Eviction API
        pods 收到 graceful shutdown
    end note
```

**Kueue admission 流程**：

```mermaid
sequenceDiagram
    participant U as 用户
    participant WH as K8s API<br/>Admission
    participant QC as Kueue Controller
    participant K as Default Scheduler

    U->>WH: 提交 Job
    WH->>WH: mutating webhook<br/>如果 Job 不带<br/>kueue.x-k8s.io/queue-name
    WH-->>U: 自动加 label

    U->>QC: 创建 Workload
    QC->>QC: 查 LocalQueue

    alt 配额够
        QC->>QC: 标记 Workload = Admitted
        QC->>K: Workload 同步成 K8s Job
        K->>K: 启动 pods
    else 配额不够
        QC->>QC: Workload = Pending
        Note over QC: 等配额有空出<br/>(其他 job 完成 / preempt)
        QC->>QC: 再次 evaluate
    end
```

### 4.1 核心 CRD

#### ClusterQueue

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-a
spec:
  namespaceSelector: {}
  resources:
    - name: cpu
      nominalQuota: 64
    - name: nvidia.com/gpu
      nominalQuota: 8
  queueingStrategy: StrictFIFO
  priority: 100
```

#### LocalQueue

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: LocalQueue
metadata:
  name: local-queue
  namespace: team-a
spec:
  clusterQueue: team-a
```

#### Workload

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: Workload
metadata:
  name: training-job
  namespace: team-a
spec:
  podSets:
    - name: workers
      replicas: 4
      template:
        spec:
          containers:
          - name: train
            resources:
              requests:
                nvidia.com/gpu: 1
```

### 4.2 Cohort（多租户共享池）

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: Cohort
metadata:
  name: prod-cohort
spec:
  members:
    - team-a
    - team-b
  fairSharing:
    weight: 100
```

### 4.3 Kueue vs Volcano 核心差异

| 维度 | Volcano | Kueue |
|---|---|---|
| **侵入性** | 替换 scheduler | 只增 CRD |
| **Gang scheduling** | 内置 | 通过 Workload podSets |
| **Topology** | 完整插件 | 弱 |
| **多租户** | Queue hierarchy | ClusterQueue + Cohort |
| **Preemption** | 强 | Workload eviction |
| **学习曲线** | 中 | 平（CRD first）|
| **GitHub star** | ~3.6k | ~1.8k |
| **CNCF** | Graduated | Incubating |

## 5. 与 K8s core scheduler 集成

### 5.1 用 Volcano 替换 default scheduler

```yaml
apiVersion: kubescheduler.config.k8s.io/v1beta3
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
```

`kubectl get pod -o json | jq .spec.schedulerName` 看是否用 Volcano

### 5.2 Kueue 不需要替换 scheduler

Kueue 通过 admission webhook 拦截 Workload 资源。

## 6. 多租户实战配置

### 6.1 完整 Yaml 示例

```yaml
# 团队 A、B、C 三租户 + 公平份额
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ResourceFlavor
metadata:
  name: h100
spec:
  nodeLabels:
    - key: gpu
      value: h100
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-a-critical
spec:
  cohort: prod
  namespaceSelector: {}
  resources:
    - { name: nvidia.com/gpu, nominalQuota: 8 }
  priority: 100
  queueingStrategy: StrictFIFO
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-b-prod
spec:
  cohort: prod
  resources:
    - { name: nvidia.com/gpu, nominalQuota: 4 }
  priority: 50
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-c-dev
spec:
  cohort: experimental
  resources:
    - { name: nvidia.com/gpu, nominalQuota: 8 }
  priority: 10
  queueingStrategy: BestEffortFIFO
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: Cohort
metadata:
  name: prod
spec:
  members: [team-a-critical, team-b-prod]
  fairSharing:
    weight: 100
```

### 6.2 用户提交

```bash
# 团队 A
kubectl apply -f training-job-a.yaml
# 自动套 team-a-critical
```

## 7. 实战命令

```bash
# Volcano
kubectl get podgroups -n team-a
kubectl get queues
kubectl describe queue default

# Kueue
kubectl get clusterqueues
kubectl get localqueues -A
kubectl get workloads -A

# Workload 状态
kubectl describe workload <name>
```

## 8. 常见坑

### 8.1 Gang scheduling 起不来
- **症状**：4 卡 PodGroup，2 卡起就 Pending
- **解**：检查 `minMember`，scheduler plugin 启用

### 8.2 Kueue Workload 卡 Pending
- **解**：`kubectl describe workload`，看 quota 是否满

### 8.3 抢占不工作
- **解**：确认 PriorityClass 创建 + ClusterQueue 有优先级

### 8.4 国产 NPU 调度不到
- **解**：device plugin 必须装好；Annotations `volcano.sh/npu-gpu:1`

## 9. 调试 Runbook

### Runbook：作业 Pending

```
Step 1：scontrol / kubectl 看 reason
Step 2：是否资源配额满
Step 3：拓扑约束是否过紧
Step 4：NPU / GPU device plugin 健康？
Step 5：scheduler plugin 是否装好
```

## 10. 面试题型库

1. **Gang scheduling 为什么需要？**
   - 答：4 卡训练 job 必须 4 卡一次起，否则 NCCL hang

2. **Volcano vs Kueue 选？**
   - 答：复杂调度 / 国产硬件用 Volcano；简单 K8s 队列用 Kueue

3. **fair share 怎么算？**
   - 答：基于历史 usage 比例

4. **怎么给团队分资源？**
   - 答：每个团队一个 ClusterQueue + nominalQuota

5. **Priority 用哪种机制？**
   - 答：K8s PriorityClass + ClusterQueue.priority

6. **Preemption 触发条件？**
   - 答：低优先级 + Pending + 高优先级有足够名义份额

7. **Kueue Workload 怎么被驱逐？**
   - 答：Admission + preempt。低优先级 Pod evicted。

8. **Queue 链式？**
   - 答：Volcano 多层；Kueue 通过 cohort

9. **怎么让 Volcano 排错？**
   - 答：`kubectl describe pod` + `kubectl logs -n volcano-system`

10. **国产硬件用 Volcano 或 Kueue？**
    - 答：Volcano（社区 plugin 完善）

## 11. 进一步阅读

- [Volcano 官方](https://volcano.sh/)
- [Kueue 官方](https://kueue.sigs.k8s.io/)
- [K8s batch scheduling CNCF blog](https://www.cncf.io/blog/)
- *《Kubernetes Patterns》* 第 28 章
