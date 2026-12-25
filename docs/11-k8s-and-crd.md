# K8s / Operator / CRD 在 AI Infra 中的使用

> 对应主文档 §四 Phase 4 的 K8s 部分

---

## 1. CRD + Operator 模式

- **CRD**（Custom Resource Definition）：K8s 自身的"扩展点"
- **Operator** = CRD + Controller = "把你的领域知识转成 K8s API"
- 典范：Ceph / Prometheus / Volcano / Spark 都用

## 2. AI Infra 关心

- **自研调度器**：gang scheduling / priority / multi-tenancy
- **GPU 资源管理**：device plugin / time-slicing / MIG
- **Kubeflow Training**：PyTorchJob / MPIJob
- **Kserve**：模型 serving CRD

## 3. CRD 编写实战

### 3.1 简单 CRD 例子

```yaml
# gpu_pool-crd.yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gpuschedules.ai-infra.example.com
spec:
  group: ai-infra.example.com
  scope: Namespaced
  names:
    plural: gpuschedules
    singular: gpuschedule
    kind: GPUSchedule
    shortNames:
    - gsched
  versions:
    - name: v1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                workloadType:
                  type: string
                  enum: [training, inference]
                gpuRequest:
                  type: integer
                priority:
                  type: string
                  enum: [critical, production, dev]
                topologyPolicy:
                  type: string
                  enum: [spread, binpack]
```

### 3.2 CRD 实例

```yaml
apiVersion: ai-infra.example.com/v1
kind: GPUSchedule
metadata:
  name: my-training-job
  namespace: team-a
spec:
  workloadType: training
  gpuRequest: 4
  priority: critical
  topologyPolicy: spread
```

## 4. 自研 Operator 用 kubebuilder

### 4.1 装 cubebuilder

```bash
# 下载 kubebuilder
curl -L -o kubebuilder https://go.kubebuilder.io/dl/latest/linux/amd64
chmod +x kubebuilder
mv kubebuilder /usr/local/bin/
```

### 4.2 初始化

```bash
mkdir gpusched-operator && cd gpusched-operator
go mod init gpusched-operator
kubebuilder init --domain ai-infra.example.com
kubebuilder create api --group ai-infra --version v1 --kind GPUSchedule
```

### 4.3 写 controller（Go）

```go
// controllers/gpuschedule_controller.go
func (r *GPUScheduleReconciler) Reconcile(
    ctx context.Context,
    req ctrl.Request,
) (ctrl.Result, error) {
    var schedule aiinfrv1.GPUSchedule
    if err := r.Get(ctx, req.NamespacedName, &schedule); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 1. 转成 PodGroup (Volcano) 或 Workload (Kueue)
    // 2. 创建对应资源
    // 3. Watch status，回写

    podSet := corev1.PodSpec{
        Containers: []corev1.Container{
            {Name: "train", Image: schedule.Spec.Image},
        },
    }

    if schedule.Spec.WorkloadType == "training" {
        pg := &volcanov1beta1.PodGroup{
            ObjectMeta: metav1.ObjectMeta{
                Name: req.Name,
                Namespace: req.Namespace,
            },
            Spec: volcanov1beta1.PodGroupSpec{
                MinMember: int32(schedule.Spec.GpuRequest),
                Queue: schedule.Spec.Priority,
            },
        }
        return ctrl.Result{}, r.Create(ctx, pg)
    }
    // ... inference case
    return ctrl.Result{}, nil
}
```

### 4.4 部署

```bash
make install    # 装 CRD
make deploy IMG=my-op:latest    # 部署 controller
```

## 5. Kubeflow Training Operator

> **注**：Kubeflow Training Operator 已演进为 **Kubeflow Trainer**（github.com/kubeflow/trainer，2025.07 发布 v2.0），新 API 是 `TrainJob` + `TrainingRuntime`[^kubeflow-trainer]。下文的 PyTorchJob / MPIJob 属 **Training Operator V1（legacy）**，社区在 `release-1.9` 分支维护、提供迁移文档；存量集群仍大量在用，面试常问。

### 5.1 PyTorchJob

```yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: pytorch-train
spec:
  runPolicy:
    cleanPodPolicy: None
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      template:
        spec:
          containers:
          - name: pytorch
            image: pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime
            command: ["python", "-m", "torch.distributed.run"]
            args: ["train.py", "--backend", "nccl"]
            resources:
              limits:
                nvidia.com/gpu: 1
    Worker:
      replicas: 7
      template:
        # same
```

### 5.2 MPIJob

```yaml
apiVersion: kubeflow.org/v1
kind: MPIJob
metadata:
  name: horovod-train
spec:
  mpiReplicaSpecs:
    Launcher:
      replicas: 1
      template:
        spec:
          containers:
          - name: horovod
            image: horovod/horovod:0.27.0
    Worker:
      replicas: 7
      template:
        spec:
          containers:
          - name: horovod
            image: horovod/horovod:0.27.0
            resources:
              limits:
                nvidia.com/gpu: 1
```

### 5.3 K8s PodSet 中集成 Volcano

PyTorchJob 配合 volcano 通过 schedulerName:

```yaml
template:
  spec:
    schedulerName: volcano
    # Volcano scheduler-plugin 自动给 PodGroup
```

### 5.4 排查 PyTorchJob

```bash
kubectl get pytorchjob -A
kubectl describe pytorchjob <name>
kubectl logs -l training.kubeflow.org/job-name=<name>

# Master 不起？
kubectl logs -l training.kubeflow.org/replica-type=master
```

## 6. Device Plugin 实战

### 6.1 NVIDIA GPU Operator

```bash
helm install gpu-operator nvidia/gpu-operator \
  -n gpu-operator --create-namespace
```

自动部署：
- nvidia-driver
- nvidia-container-toolkit
- nvidia-device-plugin
- DCGM
- MIG manager

### 6.2 Time-Slicing 配置

允许 1 张卡被多个 pod 共享（如 A100 4 个用户）[^gpu-operator-ts]

> 注：Time-Slicing 是**软件级共享**（同一 GPU 设备暴露为多个 `nvidia.com/gpu` 副本，无隔离保证）；NVIDIA 官方文档明确它不提供内存/故障隔离，适合推理/测试，不建议用于生产训练。

```bash
kubectl edit configmap time-slicing-config -n gpu-operator
```

```yaml
# GPU Operator 官方 time-slicing schema（clusterpolicies.nvidia.com/v1）
apiVersion: nvidia.com/v1
kind: ClusterPolicy
metadata:
  name: gpu-cluster-policy
spec:
  devicePlugin:
    config:
      name: time-slicing-config
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: time-slicing-config
  namespace: gpu-operator
data:
  time-slicing: |-
    version: v1
    sharing:
      timeSlicing:
        resources:
          - name: nvidia.com/gpu
            replicas: 4    # 每卡切 4 份
```

### 6.3 MIG 配置（H100）

```yaml
# GPU Operator 官方 MIG 配置 schema
apiVersion: v1
kind: ConfigMap
metadata:
  name: mig-config
  namespace: gpu-operator
data:
  mig-patched: |-
    version: v1
    mig:
      devices:
        - product: "nvidia-h100-80gb"
          migs:
            - profile: "1g.10gb"
              count: 7    # 7 个 MIG instance（1g.10gb profile 下 H100 最多切 7 个） <!-- fix E2: 注明 profile 限制-->
```

### 6.4 国产 NPU 适配（昇腾）

```bash
# Huawei Ascend Device Plugin（华为官方 MindX DL 仓库）
# 官方来源：gitee.com/ascend/mind-cluster（MindX DL 集群调度组件）
# NPU Operator（openFuyao 社区）：https://github.com/openFuyao/npu-operator
# 安装方式：下载 device-plugin-910-v{version}.yaml（配合 Volcano 用 device-plugin-volcano 版本）后 kubectl apply
kubectl apply -f device-plugin-910-v5.0.RC3.yaml

# Pod 用法
spec:
  containers:
  - name: train
    resources:
      limits:
        huawei.com/Ascend910: 1
```

## 7. Kserve 模型 serving

> **注**：KServe 于 2025.11 成为 **CNCF Incubating 项目**[^kserve-cncf]。

### 7.0 Kserve 完整 serving 架构

```mermaid
flowchart TB
    subgraph Client["Client"]
        User[User App<br/>REST / gRPC]
    end

    subgraph Edge["Edge / Ingress"]
        IS[Istio<br/>Ingress Gateway<br/>canary routing]
    end

    subgraph KServe["KServe Controller 层"]
        ISvc[InferenceService CRD]
        Pred[Predictor]
        Traf[Traffic Management<br/>canary %]
    end

    subgraph Runtime["Model Serving Runtime"]
        subgraph Old["canary (10%)"]
            OldPod[Pod v1.0<br/>vLLM 0.6]
        end
        subgraph New["主 (90%)"]
            NewPod[Pod v2.0<br/>vLLM 0.7]
        end
    end

    subgraph Server["底下的模型服务器"]
        VLLM1[vLLM]
        Triton[Triton]
        TRT[TensorRT-LLM]
    end

    subgraph Metrics["可观测性"]
        PROM2[Prom<br/>TTFT / QPS / p99]
    end

    User -->|HTTPS| IS
    IS -->|istio route| ISvc
    ISvc --> Traf
    Traf --> OldPod
    Traf --> NewPod

    OldPod --> VLLM1
    NewPod --> TRT

    VLLM1 --> PROM2
    TRT --> PROM2

    note1["注意: canary 是流量分层<br/>金丝雀先把流量逐步增加"]
```

### 7.1 InferenceService CRD

> ⚠️ **存疑**：下例 `predictor.model.runtime: vllm` 与 `storage.path` 字段为示意写法；KServe 官方示例用 `storageUri: "hf://..."` 且 vLLM 推理在 0.20 用专用 `LLMInferenceService`（`serving.kserve.io/v1alpha1`，生成式 AI 专用）或 `modelFormat: name: vllm` 配 `runtime` 指向已注册 ServingRuntime[^kserve-docs]。`canaryTrafficPercent` 字段真实存在[^kserve-crd]。

```yaml
apiVersion: serving.kserve.io/v1beta1
kind: InferenceService
metadata:
  name: qwen-7b
  namespace: ai-prod
spec:
  predictor:
    minReplicas: 2
    maxReplicas: 8
    model:
      modelFormat:
        name: vllm
      runtime: vllm
      protocolVersion: v2
      storage:
        path: s3://models/qwen2.5-7b
  canaryTrafficPercent: 10    # 金丝雀发布
```

### 7.2 AutoScaler 配置（HPA / KEDA）

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: qwen-7b-scaler
spec:
  scaleTargetRef:
    name: qwen-7b-predictor
  pollingInterval: 5
  cooldownPeriod: 30
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus:9090
      metricName: http_requests_per_second
      threshold: '100'
      query: sum(rate(http_requests_total{pod=~"qwen-7b.*"}[1m]))
```

### 7.3 ModelMesh（多模型共享 GPU）[^modelmesh]

> **注**：ModelMesh 现为 KServe 子项目 `kserve/modelmesh`；注意 KServe 0.15+ 起 ModelMesh 与标准 KServe runtime 正在融合（`ServingRuntime` 支持多模型装载）。

**核心区别**（不是"能不能多模型"，是**运行时与模型的关系**）：

```
普通 KServe：  InferenceService = 运行时 + 模型绑死（1:1），每个 Pod 只跑一个模型
ModelMesh：    ServingRuntime（运行时）与 InferenceService（模型）分离
               多个模型 → 装载进同一个 ServingRuntime 的 Pod
记忆：普通模式"环境跟模型结婚"；ModelMesh"环境跟模型离婚、模型共享一个环境"
```

**ServingRuntime CRD**（描述"一个 Pod 长什么样"，可装多个模型）：

```yaml
apiVersion: serving.kserve.io/v1alpha1
kind: ServingRuntime
metadata:
  name: vllm-runtime
spec:
  containers:
  - name: vllm
    image: vllm/vllm-openai:latest
    resources:
      limits:
        nvidia.com/gpu: 1
```

**为什么这样设计**：小模型加载开销远大于推理开销（1GB 模型加载 5s vs 推理 20ms），各占一卡则 90% 时间闲置 → 共享让卡利用率上去。

**独占 vs MIG vs ModelMesh 决策表**：

| 方案 | 隔离粒度 | 适用 | 代价 |
|---|---|---|---|
| 独占 1 卡 | 最强（GPU 归一个服务） | 大模型、高 QPS、延迟敏感 | 卡利用率低 |
| MIG（硬件切分） | 硬隔离：显存/算力/带宽物理切块 | 中模型、需要硬隔离保证 | 显存碎片、profile 限制 |
| ModelMesh（软件共享） | 软共享：一个进程管多个模型 | **低 QPS 小模型**（<10 QPS、<7B） | 无硬隔离，一个模型 OOM 影响同 Pod |

**决策一句话**：模型大或 QPS 高 → 独占；中等且要隔离 → MIG；小模型低 QPS → ModelMesh。ModelMesh 省"模型常驻显存"，MIG 省"整卡浪费"，独占买"延迟稳定"。

**ModelMesh 的坑**：
- 模型冷启动：新模型第一次进 Pod 要加载，TTFT 高 → 预加载 / 保活 / 副本策略缓解
- 无硬隔离：一个模型 OOM → 整个 Pod 重启，同 Pod 其他模型全挂
- 调度是"模型级"：ModelMesh 自己决定模型放哪，与 K8s 的 GPU 调度（Volcano）是两层

### 7.4 面试押题 5 连（KServe 章）

### 8.1 高频 K8s 命令

```bash
# 资源
kubectl top node
kubectl top pod

# 事件
kubectl get events --sort-by=.metadata.creationTimestamp | tail

# Logs
kubectl logs -f <pod> --tail=100
kubectl logs <pod> --previous

# 排错
kubectl describe pod <name>
kubectl exec -it <name> -- bash
kubectl debug node <node-name> -it --image=ubuntu
```

### 8.2 关键 namespace

```
kube-system       # 集群组件
gpu-operator      # GPU operator
volcano-system    # Volcano
kueue-system      # Kueue
monitoring        # Prometheus / Grafana
default           # 默认用户 workload
```

## 9. 常见坑

### 9.1 Pod stuck Pending
- 检查 resource requests / limits
- 检查 nodeSelector / affinity
- 检查 taints

### 9.2 ImagePullBackoff
- 私有 registry 配 ImagePullSecrets
- 镜像标签 vs digest

### 9.3 GPU 0 / 0 available
- 配错了 device plugin
- 检查 `kubectl describe node` 看 Allocatable

### 9.4 Pod stuck Terminating
- finalizers 挂住
- liveness probe 没起
- 杀：`kubectl delete pod --force --grace-period=0`

## 10. 调试 Runbook

### Runbook：Job 起不来

```
Step 1：describe pod 看 reason
Step 2：资源不足？调大节点
Step 3：镜像错误？pull 一遍
Step 4：schedulerName 错？改 default
Step 5：queue 满？看 Kueue/Volcano
```

## 11. 面试题型库

1. **CRD 是什么？**
   - 答：K8s 自定义资源类型；Operator 模式基础

2. **Operator 工作原理？**
   - 答：CRD + controller + watch loop (Reconcile)

3. **PyTorchJob 生命周期？**
   - 答：created → job-controller 拉起 pods → master 启动 → workers 加入 → 训练结束 cleanup

4. **Time-slicing 适合？**
   - 答：推理共享卡；不适合训练（卡共享会拖慢 GPU util）

5. **MIG vs Time-slicing？**
   - 答：MIG 硬隔离；Time-slicing 时间片共享

6. **PyTorchJob vs MPIJob？**
   - 答：PyTorchJob 用 native DDP；MPIJob 用 Horovod / OpenMPI

7. **Kserve vs Triton？**
   - 答：Kserve 是 K8s CRD；Triton 是 NVIDIA 模型 server

8. **device plugin 干什么？**
   - 答：K8s 资源扩展点（如 GPU），registration + scheduling

9. **怎么扩展 K8s API？**
   - 答：CRD + controller

10. **什么是 admission webhook？**
    - 答：K8s API 调用的拦截器，validate/mutate；Kueue 用它

## 12. 进一步阅读

- *《Kubernetes Operators》*（O'Reilly）
- [kubebuilder book](https://book.kubebuilder.io/)
- [controller-runtime](https://github.com/kubernetes-sigs/controller-runtime)
- [NVIDIA GPU Operator docs](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/)
- [Kubeflow Training Operator](https://github.com/kubeflow/training-operator)
- [Kserve](https://kserve.github.io/website/)

---

## 13. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | E2 | §6.3 MIG 配置：注释注明 "7 个 MIG instance 仅限 1g.10gb profile；H100 其他 profile 数量不同" |
| 2026-08-14 | F1 | §6.4 Ascend NPU 链接：编造 `Ascend/sigs-pytorch-k8s` → gitee.com/ascend/mind-cluster + openFuyao/npu-operator |
| 2026-08-14 | F2 | §6.2/6.3 time-slicing 与 MIG ConfigMap schema → 官方格式（`version: v1` + `sharing: timeSlicing:` / `mig: devices:`，去多余嵌套） |
| 2026-08-14 | F3 | 新增 §7.3 ModelMesh（ServingRuntime/独占vs MIG vs ModelMesh 决策表/冷启动坑）+ §7.4 面试押题 5 连 |
| 2026-08-16 | L1 | §5 标题下加注：Training Operator 已演进为 Kubeflow Trainer（v2.0，TrainJob API）；PyTorchJob/MPIJob 为 V1 legacy（release-1.9 分支维护） |
| 2026-08-16 | L2 | §7 KServe 加注：2025.11 成为 CNCF Incubating 项目 |
| 2026-08-16 | L3 | §7.1 InferenceService 示例字段（runtime/storage.path）标 ⚠️ 存疑；官方示例为 storageUri + LLMInferenceService |
| 2026-08-16 | L4 | §6.2 Time-Slicing 补"软件级共享、无隔离保证"官方口径；全文补行内脚注并新增"## 来源"节 |

---

## 来源

[^kubeflow-trainer]: Kubeflow Trainer GitHub, https://github.com/kubeflow/trainer - 原文："Kubeflow Trainer v2.0 has been officially released"（2025/07）；"If you are using Kubeflow Training Operator V1, please refer to this migration document... Kubeflow Community will maintain the Training Operator V1 source code at the release-1.9 branch"（访问于 2026-08-16）；本仓库文档 §5 的 PyTorchJob/MPIJob YAML 属 V1 API（kubeflow.org/v1）
[^kserve-cncf]: KServe 官网横幅, https://kserve.github.io/website/ - 原文："KServe has joined CNCF!"，链接 CNCF 博客 https://www.cncf.io/blog/2025/11/11/kserve-becomes-a-cncf-incubating-project/ （访问于 2026-08-16）
[^kserve-docs]: KServe 官网首页示例, https://kserve.github.io/website/ - 原文 InferenceService 示例：`apiVersion: "serving.kserve.io/v1beta1" ... predictor.model.modelFormat.name: huggingface ... storageUri: "hf://meta-llama/Llama-3.1-8B-Instruct"`；生成式推理文档 `/website/docs/model-serving/generative-inference/llmisvc/llmisvc-overview`（访问于 2026-08-16）
[^kserve-crd]: KServe CRD API Reference, https://kserve.github.io/website/docs/reference/crd-api - InferenceService v1beta1 spec 含 `canaryTrafficPercent` 字段（访问于 2026-08-16）
[^gpu-operator-ts]: NVIDIA GPU Operator - Time-Slicing Guide, https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html - Time-slicing ConfigMap 格式 `version: v1 / sharing.timeSlicing.resources[]`；官方说明 time-slicing 不提供隔离（访问于 2026-08-16）
[^modelmesh]: KServe ModelMesh, https://github.com/kserve/modelmesh - ServingRuntime CRD（`serving.kserve.io/v1alpha1`）与多模型共享设计（访问于 2026-08-16）


