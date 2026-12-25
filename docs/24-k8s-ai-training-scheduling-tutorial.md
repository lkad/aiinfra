# K8s AI 训练调度全栈教程

> **对应 SVG**：[打开 SVG](diagrams/24-k8s-ai-training-scheduling.svg)
> **对应主文档**：§七 Phase 4 调度与编排
> **配套知识库**：[docs/10-volcano-kueue.md](10-volcano-kueue.md), [docs/11-k8s-and-crd.md](11-k8s-and-crd.md)
> **学习目标**：能从白板画出 1 个 PyTorchJob 从 `kubectl apply` 到 pods running 的 5 步完整链路，并讲清楚 gang scheduling / MIG / topology spread 的工程意义

---

## 总：5 分钟理解 K8s AI 调度

### 1.1 一句话目标

> **让 8 卡分布式训练 job 在 K8s 上"要么全部起来，要么全部不跑"，并保证多租户公平、GPU 资源不超卖。**

这个目标背后有 3 个核心难点：

| 难点 | 默认 K8s scheduler 的问题 | AI Infra 的解法 |
|---|---|---|
| **Gang 调度** | 静态调度，pod 1/2 起来后等同伴 → NCCL hang | Volcano gang scheduling，整组原子分配 |
| **多租户公平** | 无 quota，单租户占满 GPU | Kueue ClusterQueue + Cohort 配额 |
| **GPU 共享** | 1 pod 1 卡，浪费 GPU | MIG 硬隔离 / Time-Slicing 时间片 |

### 1.2 一个 PyTorchJob 的总时间预算

```
submit → running 全链路 p50 = 1-3 分钟:
  ┌────────────────────────────────────────────────────┐
  │ kubectl apply → API server                    0.5s │
  │ Kueue admission webhook (配额检查)          0.5s  │
  │ Workload Admitted → 触发 Volcano         0.5s   │
  │ Volcano 调度 (gang + topology + drf)      5-30s │
  │ Image pull (首次)                          30-60s │ ← 主要耗时
  │ Init container + NCCL init                 10-20s │
  │ Master ready + workers join                10-30s │
  └────────────────────────────────────────────────────┘
```

**关键洞察**：
- **Gang 失败 = NCCL hang 30+ 分钟**（pod 1 起来但 8 卡没齐，等同伴无限等）
- **Image pull 是大头**（30-60s），生产应该用 image cache / pre-pull
- **Volcano gang 必须配 minMember + schedulerName**，否则跟默认 K8s scheduler 行为一样

### 1.3 5 步链路全景

```
┌────────────────────────────────────────────────────────────┐
│ ① 用户提交          kubectl apply -f pytorchjob.yaml      │
│ ② Kueue admission   配额闸门 (ClusterQueue + Cohort)      │
│ ③ Volcano gang      整组原子分配 (PodGroup + minMember)    │
│ ④ Device Plugin     GPU 资源暴露 (MIG / Time-Slicing)      │
│ ⑤ Topology + 调度   NUMA / NVLink / IB 对齐 + preempt    │
└────────────────────────────────────────────────────────────┘
```

> 📐 完整架构图（图片必须放 blockquote 外）：[打开 SVG](diagrams/24-k8s-ai-training-scheduling.svg)
> <!-- fix E_render_b: 图片必须在 blockquote 外面 -->

<img src="diagrams/24-k8s-ai-training-scheduling.svg" alt="K8s AI Training Scheduling" width="100%">

---

## 分：5 步链路详解

### 2.1 STEP 1 · 多租户提交

#### 用户视角的 PyTorchJob

```yaml
# pytorchjob.yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: llama3-train
  namespace: team-a
  labels:
    kueue.x-k8s.io/queue-name: team-a-local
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
          schedulerName: volcano
          containers:
          - name: pytorch
            image: pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime
            resources:
              limits:
                nvidia.com/gpu: 1
    Worker:
      replicas: 7
      # same
```

```bash
kubectl apply -f pytorchjob.yaml
```

#### K8s API Server 接收后做了什么

```
1. 认证: ServiceAccount / kubeconfig 验证用户身份
2. 授权: RBAC 检查 team-a namespace 权限
3. 准入控制 (Admission Webhooks):
   - MutatingWebhook: Kueue 加 kueue.x-k8s.io/queue-name label
   - ValidatingWebhook: 校验 spec 合规 (PyTorchJob CRD schema)
4. 持久化: etcd 存储 PyTorchJob 对象
5. Watcher 通知:
   - Kubeflow Training Operator 看到 PyTorchJob → 创建 Pods
   - Kueue Controller 看到 Workload (自动同步) → 配额检查
```

#### 设计要点

| 组件 | 作用 | 关键配置 |
|---|---|---|
| **PyTorchJob** | Kubeflow CRD，定义 Master + Worker 拓扑 | replicas + restartPolicy |
| **schedulerName: volcano** | 关键！让 Volcano scheduler 处理 | 否则走默认 scheduler |
| **priorityClassName: high** | Volcano 抢占低优先级 job | K8s PriorityClass 系统 |
| **kueue queue label** | Kueue 自动加，告诉 Kueue 进哪个队列 | mutating webhook |
| **Namespace** | 租户隔离 (RBAC + NetworkPolicy + Quota) | per team namespace |

#### 常见坑

- ❌ 忘加 `schedulerName: volcano`：pod 走默认 K8s scheduler → NCCL hang 30+ 分钟
- ❌ Master/Worker 不等 replicas：1 Master + 7 Worker 凑不齐 gang
- ❌ **image 太大 + 无 cache**：首次 pull 30-60s，生产用 P2P 镜像分发
- ❌ namespace 配错：pod 跑错租户 quota

### 2.2 STEP 2 · Kueue Admission（配额闸门）

#### Kueue 的两阶段流程

```python
# 伪代码: kueue/controllers/core/workload_controller.go
class WorkloadReconciler:
    def reconcile(self, workload):
        # 1. 查 LocalQueue → ClusterQueue
        local_queue = self.get_local_queue(workload.queue_name)
        cluster_queue = self.get_cluster_queue(local_queue.cluster_queue_name)

        # 2. 配额检查 (admission)
        if self.can_admit(workload, cluster_queue):
            # 配额够 → admit
            workload.status.conditions = [
                {"type": "Admitted", "status": "True"}
            ]
            # 触发同步底层 Job (PyTorchJob 等)
            self.admit_workload(workload)
        else:
            # 配额不够 → Pending (wait)
            workload.status.conditions = [
                {"type": "Admitted", "status": "False", "reason": "InsufficientQuota"}
            ]

    def can_admit(self, workload, cq):
        # 关键算法: cohort 公平调度
        workload_flavor_usage = self.calculate_usage(workload)
        for flavor in cq.resources:
            used = self.get_used(cq, flavor)
            if used + workload_flavor_usage > cq.nominal_quota:
                # quota 满了 → 抢占低优 workload 或排队
                return False
        return True
```

#### ClusterQueue + Cohort 配额模型

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: team-a
spec:
  cohort: prod                # 共享 cohort: 跨 CQ 公平
  queueingStrategy: StrictFIFO
  resourceGroups:
    - coveredResources: [nvidia.com/gpu]
      flavors:
        - name: default
          resources:
            - name: nvidia.com/gpu
              nominalQuota: 32     # nominalQuota: 32 GPU
```

> v1beta1 无独立 Cohort CRD，cohort 只是 ClusterQueue 上的字符串字段，同名即同池。
> 优先级用 WorkloadPriorityClass 声明，不写在 ClusterQueue 上。

#### 关键决策

| 策略 | 适用 |
|---|---|
| **nominalQuota** | 本 CQ 名义配额；cohort 内可借额度受 borrowingLimit/总配额限制 |
| **cohort + fairSharing** | 多 CQ 共享池，按 weight 分配 |
| **priority + preempt** | 高优抢占低优 |
| **queueingStrategy StrictFIFO** | 默认 FCFS |
| **queueingStrategy BestEffortFIFO** | dev/test 用 |

#### 常见坑

- ❌ **不设 cohort**：多 CQ 各自孤立，资源浪费
- ❌ **nominalQuota 设太大**：多租户互抢 GPU，无公平可言
- ❌ **priority 不分**：高优 / 低优 同优先级 → 抢占失效
- ❌ **BestEffortFIFO 用于生产**：队列无限增长，OOM 风险

### 2.3 STEP 3 · Volcano Gang Scheduling

#### 为什么默认 K8s scheduler 不够

```
默认 K8s scheduler (静态调度):
  Pod-1: Pending → Running       (节点有 GPU, 先起)
  Pod-2: Pending → Running       (节点有 GPU, 先起)
  Pod-3: Pending                (等 GPU)
  Pod-4: Pending                (等 GPU)

  Pod-1 / Pod-2 启动 NCCL:
    nccl_init() → 等待 7 个 peer → hang 30+ 分钟
```

**痛点**：NCCL AllReduce 是 collective op，pod 1/2 起来后等待其他 peer join，但 3/4 还在 Pending。Pod 1/2 看起来 running，实际是僵尸。

#### Volcano 的解法（PodGroup）

```yaml
apiVersion: scheduling.volcano.sh/v1beta1
kind: PodGroup
metadata:
  name: llama3-train
spec:
  minMember: 8                    # 必须 8 个 pod 同时可调度
  queue: default
  priorityClassName: high
  # 注: minAvailable 是 VolcanoJob 字段, PodGroup 用 minMember
```

**Volcano 调度逻辑**：

```python
# 伪代码: volcano/pkg/scheduler/plugins/gang/gang.go
class GangPlugin:
    def on_schedule_cycle_end(self, pods_to_schedule):
        # 检查 PodGroup 中所有 pod 是否都能调度
        for pg in pod_groups:
            schedulable_pods = []
            for pod in pg.pods:
                if self.can_fit(pod, available_nodes):
                    schedulable_pods.append(pod)

            # 关键: minMember 个 pod 必须能同时调度
            if len(schedulable_pods) >= pg.min_member:
                # ✓ 全部 bind
                self.bind_all(schedulable_pods)
            else:
                # ✗ 全部 Pending (等更多节点)
                self.skip_podgroup(pg)
```

#### Volcano scheduler plugins (链路顺序)

```
volcano scheduler plugins chain:
  1. gang         ← 检查 minMember
  2. priority     ← 排序高优
  3. drf          ← Dominant Resource Fairness (跨 tenant 公平)
  4. capacity     ← Queue 配额
  5. preempt      ← 高优抢占低优
  6. topology     ← NUMA / rack / zone 对齐
  7. (后置) sla      ← SLO 感知
  8. (后置) nodeorder ← 节点打分
```

#### 设计要点

| 项 | 典型值 | 选型原因 |
|---|---|---|
| **minMember** | = 总 pod 数 (如 8) | 必须全部能调度才起 |
| **priorityClassName** | high / normal / low | 抢占链基础 |
| **queue** | default (Volcano Queue) | 队列隔离 |
| **schedulerName** | volcano | 关键！必须显式指定 |

#### 常见坑

- ❌ **minMember < 总 pod 数**：剩余 pod 单跑，可能 hang 或抢资源不一致
- ❌ **忘设 schedulerName: volcano**：pod 走默认 K8s scheduler
- ❌ **priorityClass 没建**：抢占不生效
- ❌ **preemptMode 用 Suspend**（不是 Requeue）：状态保留，释放节点；Requeue 重新排队更稳

### 2.4 STEP 4 · Device Plugin + MIG / Time-Slicing

#### NVIDIA GPU Operator 一键装齐

```bash
helm install gpu-operator nvidia/gpu-operator \
  -n gpu-operator --create-namespace
```

自动部署：
- **nvidia-driver**：所有节点的 NVIDIA driver + CUDA
- **nvidia-container-toolkit**：container 访问 GPU 设备
- **nvidia-device-plugin**：kubelet 知道 GPU 资源
- **DCGM**：GPU 监控 exporter
- **MIG manager**：H100/A100 MIG 切分管理
- **GFD** (GPU Feature Discovery)：根据 GPU 卡型加 node label

#### 3 种 GPU 共享模式对比

| 模式 | 实现 | 资源 | 性能损失 | 适用 |
|---|---|---|---|---|
| **Full GPU** | 1 pod = 1 卡 | `nvidia.com/gpu: 1` | 0% | 训练 / 高优推理 |
| **Time-Slicing** | 1 卡分 N 个 "逻辑 GPU"，时间片轮转 | `nvidia.com/gpu: 1` × N | 上下文切换 5-10% | 推理 / 实验 / dev |
| **MIG** | 1 张 H100 切 7 个 instance (1g.10gb profile)，硬隔离 | `nvidia.com/gpu: 1` × 7 | 0% (硬隔离) | 多租户硬隔离 / 推理 |

#### Time-Slicing 配置

```yaml
# ConfigMap: time-slicing-config
version: "1.0"
sharing:
  - resources:
      name: nvidia.com/gpu
    replicas: 4    # 1 张卡切 4 份
```

```bash
kubectl edit configmap time-slicing-config -n gpu-operator
```

#### MIG 配置

```yaml
version: "1.0"
mig:
  - version: "1.0"
    devices:
      - product: "nvidia-h100-80gb"
        migs:
          - profile: "1g.10gb"   # 7 个 instance
            count: 7
          # - profile: "2g.20gb"   # 3 个 instance (1g 用满后)
          # - profile: "3g.40gb"   # 2 个 instance
```

```bash
# 手动切 MIG
nvidia-smi -mig 1
nvidia-smi mig -cgi 0-6 -C   # 创建 7 个 1g.10gb
```

#### 国产 NPU 适配

```yaml
apiVersion: v1
kind: Pod
spec:
  containers:
  - name: train
    image: swr.cn-north-4.myhuaweicloud.com/ascendhub/pytorch:23.05
    resources:
      limits:
        huawei.com/Ascend910: 1   # 华为 NPU
        # 或 cambricon.com/mlu370: 1   # 寒武纪
        # 或 hygon.com/dcu: 1         # 海光 DCU
```

#### 关键决策

- **训练 → Full GPU**：性能最优
- **推理低优 → Time-Slicing**：成本最优（接受 5-10% 性能损失）
- **多租户硬隔离 → MIG**：绝对隔离（适合金融/医疗）
- **国产 NPU**：单独 device plugin（华为/寒武纪/海光 各自实现）

#### 常见坑

- ❌ **Time-Slicing 用于训练**：性能抖 + 上下文切换 + NCCL 不稳
- ❌ **MIG profile 选错**：1g.10gb 是 7 个，2g.20gb 是 3 个
- ❌ **device plugin 装漏**：pod 起来后看不到 GPU
- ❌ **国产 NPU device plugin 装错版本**：跟 driver 不匹配 → OOM

### 2.5 STEP 5 · Topology-Aware + 抢占

#### 为什么需要拓扑感知

```
训练 8 卡 H100 pod 调度到节点:
  ❌ 错: pod 散在 4 个 zone (跨 zone RTT = 50 μs)
  ✅ 对: pod 全在同 zone (intra-zone RTT = 5 μs)

性能差异: 10×
```

#### 关键 topology 配置

```yaml
# pod.spec
spec:
  # 1. schedulerName (必)
  schedulerName: volcano

  # 2. priorityClassName (决定抢占链)
  priorityClassName: high

  # 3. nodeAffinity (zone / rack)
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
        - matchExpressions:
          - key: topology.kubernetes.io/zone
            operator: In
            values: [us-east-1a]

  # 4. podAntiAffinity (训练 pod 散开, 不要同节点)
  podAntiAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
    - weight: 100
      podAffinityTerm:
        labelSelector:
          matchLabels:
            training.kubeflow.org/job-name: llama3-train
        topologyKey: kubernetes.io/hostname

  # 5. topologySpreadConstraint (跨 zone 散开)
  topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway

  # 6. NUMA 绑定 (高性能训练)
  resources:
    requests:
      cpu: 8
      memory: 64Gi
    limits:
      cpu: 8
      memory: 64Gi
      nvidia.com/gpu: 1
```

#### 抢占链 (Preemption)

```
高优 PodGroup 提交:
  ↓ Volcano 检查资源: 配额够? → 不够
  ↓ 检查可抢占低优 PodGroup? → 有
  ↓ PreemptMode = Requeue:
     - 低优 pod 收到 SIGTERM (graceful shutdown)
     - 训练 pod 写 checkpoint (~30-60s)
     - 低优 pod 退出, 释放 GPU
  ↓ 高优 PodGroup 获得资源, 调度上
  ↓ 低优 PodGroup 重新排队 (Requeue)
```

#### 关键决策

| 配置 | 选型 |
|---|---|
| **priorityClassName** | 至少 3 档: high (生产) / normal (普通) / low (dev) |
| **PreemptMode** | Requeue (推荐) vs Suspend (保留 pod 状态) |
| **schedulerName** | 必须 = volcano |
| **nodeAffinity** | 必须: 强制 zone / rack |
| **topologySpread** | 必须: 跨 zone 散开 (避免单 zone 故障) |
| **NUMA binding** | 高性能训练必: pod 绑 NUMA node |

#### 常见坑

- ❌ **priorityClass 没建**：抢占失效
- ❌ **nodeAffinity 太严**：永远 Pending
- ❌ **topologySpreadConstraint 太严**：副本数 > zone 数 → Pending
- ❌ **NUMA 不绑**：CPU-GPU 跨 socket，延迟 +30%
- ❌ **preemptMode 用 Suspend**：状态保留占内存，不如 Requeue

---

## 总：实战 + 故障 + 面试

### 3.1 上线前 checklist

- [ ] **Volcano scheduler 装好**：`kubectl get pod -n volcano-system`
- [ ] **Kueue 装好**：`kubectl get pod -n kueue-system`
- [ ] **GPU Operator 装好**：`kubectl get pod -n gpu-operator`
- [ ] **priorityClass 建立**：high / normal / low 三档
- [ ] **ClusterQueue + Cohort 配置**：每个 team 一个 CQ，共享 cohort
- [ ] **PyTorchJob spec 加 `schedulerName: volcano`**：必加
- [ ] **PodGroup minMember = 总 pod 数**：不能漏
- [ ] **device plugin 健康**：`kubectl describe node | grep Allocatable`
- [ ] **NUMA 拓扑确认**：`nodeAffinity + podAntiAffinity`
- [ ] **镜像预热**：避免首次 pull 30-60s
- [ ] **监控就绪**：Prometheus + DCGM exporter

### 3.2 排障 Runbook

#### 症状 1：PyTorchJob 卡 Pending 不起

```
Step 1: 看 PyTorchJob 状态
        → kubectl describe pytorchjob <name>
        → 看 Conditions / ReplicaStatuses
Step 2: 看 PodGroup 状态
        → kubectl get podgroup <name> -o yaml
        → 看 status.phase (Pending / Running)
Step 3: 看 Kueue Workload
        → kubectl get workload -A
        → 看 Admitted 状态
Step 4: 看 Volcano queue
        → kubectl get queue -o yaml
Step 5: 常见原因:
        - Kueue quota 满 → 等或加配额
        - Volcano 资源不足 → 等节点释放
        - 优先级不够 → 抢占链触发
        - 镜像 pull 慢 → pre-pull
```

#### 症状 2：训练跑起来但 NCCL hang

```
Step 1: 确认 schedulerName = volcano
        → kubectl get pod <name> -o json | jq .spec.schedulerName
Step 2: 确认 PodGroup minMember 正确
        → kubectl get podgroup -o yaml | grep minMember
Step 3: 看 Pod 是否全在同 zone
        → kubectl get pod <name> -o wide
Step 4: 看 IB / NVLink 是否都通
        → ibstatus, nvidia-smi topo -m
Step 5: 修复:
        - 加 schedulerName: volcano
        - 调整 minMember
        - 加 nodeAffinity
```

#### 症状 3：高优任务长时间等不到资源

```
Step 1: 看优先级链
        → kubectl get priorityclass
Step 2: 看低优 pod 是否真的能 preempt
        → kubectl get podgroup -A
        → 看 priorityClassName
Step 3: 看 preempt 是否触发
        → kubectl logs -n volcano-system volcano-scheduler | grep preempt
Step 4: 修复:
        - 检查 priorityClass value (高优 > 低优)
        - 检查 preempt policy 配置
        - 检查 PodGroup 配 priorityClassName
```

### 3.3 性能基准

| 基准 | 期望 | 失败排查 |
|---|---|---|
| submit → admitted | ≤ 5s | Kueue admission 慢 / quota 满 |
| admitted → bind | ≤ 30s | Volcano scheduler 慢 / 资源紧 |
| bind → running | ≤ 60s | image pull 慢 (首次 30-60s) |
| gang 起齐 | ≤ 30s (8 pod 同步) | minMember 错 / topology 太严 |
| 抢占触发延迟 | ≤ 60s (含 checkpoint) | low priority 任务不释放 |

### 3.4 面试押题 10 题

1. **为什么训练 job 需要 gang scheduling？**
   → NCCL AllReduce 是 collective op，所有 pod 必须同时存在才能通信。默认 K8s scheduler 静态调度，pod 1/2 起来后等同伴，NCCL hang 30+ 分钟。Volcano gang 保证要么全部起要么全部不起。
2. **Kueue 和 Volcano 的区别？**
   → Kueue: 上游配额闸门，CRD 模式只增不改；控制准入，不改 scheduler。Volcano: 替换 K8s scheduler，加 gang / drf / topology 等插件。生产组合: Kueue + Volcano。
3. **MIG vs Time-Slicing？**
   → MIG: 硬隔离，1 张卡切 7 个独立 instance（1g.10gb profile），性能 0 损失。Time-Slicing: 时间片共享，1 卡分 4 份，性能 5-10% 损失。MIG 适合多租户硬隔离，Time-Slicing 适合推理共享。
4. **Topology spread 怎么配？**
   → `topologySpreadConstraints: maxSkew=1, topologyKey=topology.kubernetes.io/zone`。让 PodGroup 内 pod 跨 zone 散开，避免单 zone 故障。
5. **PriorityClass 怎么建？**
   → `kubectl apply -f - <<EOF apiVersion: scheduling.k8s.io/v1 kind: PriorityClass metadata: name: high value: 1000000 globalDefault: false`。value 越大越优先。
6. **Requeue vs Suspend 抢占模式？**
   → Requeue: 抢占后低优 pod 删除，重新排队（推荐）。Suspend: 低优 pod 暂停，状态保留（占内存）。AI 训练必须 Requeue。
7. **CUDA_VISIBLE_DEVICES 跟 device plugin 关系？**
   → device plugin 注入 `NVIDIA_VISIBLE_DEVICES=all`（default），CUDA 看到所有卡。pod 用 `nvidia.com/gpu: N` 申请资源，device plugin 限制 pod 看到的卡编号。
8. **国产 GPU 怎么接入 K8s？**
   → 各厂家有自己的 device plugin：华为 Ascend NPU Operator、寒武纪 NeuWare、海光 DCU。yaml 里用各自 resource name（`huawei.com/Ascend910` 等）。
9. **怎么防止 1 个租户占满所有 GPU？**
   → Kueue ClusterQueue nominalQuota + Namespace ResourceQuota + RBAC 三层防护。任一层被破都还有兜底。
10. **PyTorchJob 和裸 Pod 哪个好？**
    → PyTorchJob: Kubeflow Training Operator 管 master/worker 生命周期 + restartPolicy + tensorboard。裸 Pod: 全手写，无 restart。建议用 PyTorchJob（生产）/ 裸 Pod（debug）。

### 3.5 进阶：5 步实操实验

```bash
# 1. 装 Volcano + Kueue + GPU Operator
helm install volcano volcano-sh/volcano -n volcano-system --create-namespace
helm install kueue oci://registry.k8s.io/kueue/charts/kueue -n kueue-system --create-namespace
helm install gpu-operator nvidia/gpu-operator -n gpu-operator --create-namespace

# 2. 建 priority class + ClusterQueue + Cohort
kubectl apply -f priorityclass.yaml
kubectl apply -f clusterqueue.yaml
kubectl apply -f cohort.yaml

# 3. 提交一个 PyTorchJob (4 卡)
kubectl apply -f pytorchjob.yaml
# 看 Kueue admit + Volcano schedule + Pod 起齐

# 4. 看 Volcano gang 是否触发
kubectl logs -n volcano-system volcano-controller | grep -i gang
kubectl get podgroup -o yaml

# 5. 模拟抢占: 提交高优 + 低优
# 低优先抢到资源
# 高优提交 → 触发 preempt → 低优 graceful shutdown
kubectl apply -f high-priority-job.yaml
kubectl logs -n volcano-system volcano-scheduler | grep preempt
```

---

## 附录：本教程与其它文档的关系

```
总（5 分钟）     ← 本教程 §1
  ↓
分（30 分钟）    ← 本教程 §2 + docs/10-volcano-kueue.md §3-§4 + docs/11-k8s-and-crd.md §5-§6
  ↓
总（10 分钟）    ← 本教程 §3 + docs/12-prometheus-monitoring.md §4.4
```

**前置知识**：
- Volcano 详解 → [docs/10-volcano-kueue.md §3](10-volcano-kueue.md)
- Kueue 详解 → [docs/10-volcano-kueue.md §4](10-volcano-kueue.md)
- K8s Operator 模式 → [docs/11-k8s-and-crd.md §4](11-k8s-and-crd.md)
- GPU device plugin → [docs/11-k8s-and-crd.md §6](11-k8s-and-crd.md)

**配套 SVG**：[打开 SVG](diagrams/24-k8s-ai-training-scheduling.svg)

---

## 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | 初版 | 创建 K8s AI 训练调度全栈教程（24-k8s-ai-training-scheduling-tutorial.md），配套 SVG #24，按总-分-总结构 |
| 2026-08-14 | F1 | Kueue 部分：ClusterQueue 嵌套 schema、无 Cohort CRD、priority 在 WorkloadPriorityClass（同 docs/10） |


---

## 来源

本教程是对 docs/10-volcano-kueue.md / docs/11-k8s-and-crd.md / docs/09-slurm-basics.md（均已通过主线程事实核查 + 来源标注）的"总-分-总"结构化讲解。核心事实引用（已在 10/11/09 中验证）：

- [^volcano-cncf]: CNCF Volcano 项目页, https://www.cncf.io/projects/volcano/ - 原文："Volcano was accepted to CNCF on April 9, 2020 and moved to the Incubating maturity level on March 21, 2022"; 5.9k stars / 1.5k forks（2026-08）; 文档 https://volcano.sh/
- [^kueue-cncf]: Kueue GitHub README, https://github.com/kubernetes-sigs/kueue - Kueue 是 CNCF Kubernetes sub-project（kubernetes-sigs）; 2.9k stars; API: v1beta2; 文档 https://kueue.sigs.k8s.io/
- [^kubeflow-trainer]: Kubeflow Trainer GitHub, https://github.com/kubeflow/trainer - "Kubeflow Trainer v2.0 has been officially released" (2025-07); 新 API: `TrainJob` + `TrainingRuntime`; 旧 PyTorchJob/MPIJob 属 V1 legacy（在 `release-1.9` 分支维护）
- [^topology]: K8s Device Plugins, https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/ - extended resource 注册机制; `huawei.com/Ascend910` / `nvidia.com/gpu` 等通过 device plugin 暴露
- [^gang-scheduling]: Volcano Gang Scheduling 插件, https://volcano.sh/zh/docs/KeyFeatures/UnifiedScheduling/ - PodGroup CRD (`scheduling.volcano.sh/v1beta1`) + `minMember` 字段; 避免资源不足时部分 pod 启动后 NCCL hang

(教程中的性能数字如 5/8 节点 AllReduce 带宽等属经验值; 详细技术声明在 09/10/11 知识库中已逐条标注来源。)
