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

允许 1 张卡被多个 pod 共享（如 A100 4 个用户）

```bash
kubectl edit configmap time-slicing-config -n gpu-operator
```

```yaml
version: "1.0"
sharing:
  - resources:
      name: nvidia.com/gpu
    replicas: 4    # 切 4 份
```

### 6.3 MIG 配置（H100）

```yaml
version: "1.0"
mig:
  - version: "1.0"
    devices:
      - product: "nvidia-h100-80gb"
        migs:
          - profile: "1g.10gb"
            count: 7    # 7 个 MIG instance（1g.10gb profile 下 H100 最多切 7 个） <!-- fix E2: 注明 profile 限制-->
```

### 6.4 国产 NPU 适配（昇腾）

```bash
# Huawei NPU Operator
kubectl apply -f https://raw.githubusercontent.com/Ascend/sigs-pytorch-k8s/main/deployer/npu_operator.yaml

# Pod 用法
spec:
  containers:
  - name: train
    resources:
      limits:
        huawei.com/Ascend910: 1
```

## 7. Kserve 模型 serving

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

## 8. K8s 内 POD PodInternals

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
