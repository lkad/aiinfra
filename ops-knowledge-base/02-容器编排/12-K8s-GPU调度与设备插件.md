# 12-K8s GPU 调度与设备插件

> GPU 在 K8s 里不是"更大的 CPU"：它是**整数分配、不可压缩、不可超卖**的扩展资源。理解这条差异，才能解释为什么"节点明明有空卡，Pod 却一直 Pending"，以及为什么多卡训练任务需要 gang scheduling。

## 本章学习目标

读完本章，你应该能：

1. 说清 Device Plugin 的注册 / 上报 / 分配三段流程，以及 `nvidia.com/gpu` 这个资源名是怎么出现的。
2. 正确声明 GPU 资源（只写 limits、limits 必须等于 requests、整数分配），并解释常见的 Pending 原因。
3. 区分 time-slicing、MIG、MPS 三种共享方式的隔离边界与适用场景。
4. 说清 GPU 拓扑（NUMA/NVLink）与 gang scheduling 在 K8s 里怎么落地。

## 1. 为什么 GPU 是"扩展资源"

K8s 内置的 CPU/内存是**可压缩/可超卖**资源：CPU 按 millicore 切分，内存可以 limits 大于 requests。GPU 走的是另一套机制——**扩展资源（Extended Resource）**：

- 资源名由厂商定义，如 `nvidia.com/gpu`、`amd.com/gpu`、华为 `huawei.com/Ascend910`；[^1]
- **只能写在 `limits` 里**：可以只写 limits（K8s 自动把 limit 当作 request），也可以同时写 requests，但两者**必须相等**；不能只写 requests；[^2]
- **必须是整数**，不能写 `0.5` 张卡（要共享见第 5 节）；
- **不可超卖**：节点有 8 张卡，最多同时分配给 8 个"1 卡"的 Pod；
- 调度器只看"剩余数量"，不看显存、算力、卡型——这些要靠 label/亲和性补充。

```yaml
resources:
  limits:
    nvidia.com/gpu: 1   # 只写 limits 就够了；写 requests 必须同为 1
```

## 2. Device Plugin：GPU 是怎么被 K8s "看见"的

kubelet 本身不认识 GPU，它通过 **Device Plugin** 这个 gRPC 插件框架对接厂商实现。[^3]

```mermaid
sequenceDiagram
    participant P as nvidia-device-plugin（DaemonSet）
    participant K as kubelet
    participant A as kube-apiserver
    P->>K: 1. 在 /var/lib/kubelet/device-plugins/ 下起 unix socket
    P->>K: 2. Register（资源名 nvidia.com/gpu + 插件版本）
    K->>P: 3. GetDevicePluginOptions（问支持哪些可选调用）
    K->>P: 4. ListAndWatch（长连接，上报设备列表与健康状态）
    K->>A: 5. 更新 Node 的 capacity/allocatable
    Note over K: 6. 有 Pod 请求 nvidia.com/gpu 时
    K->>P: 7. Allocate（返回要挂载的设备节点 /dev/nvidiaX 与 env）
    K->>K: 8. 创建容器，注入设备
```

要点：

- 注册走宿主机路径 `/var/lib/kubelet/device-plugins/kubelet.sock`；[^3]
- `ListAndWatch` 是**长连接**：设备掉线/不健康时，插件通过它通知 kubelet，节点可分配数量随之变化；[^3]
- `Allocate` 返回的是"怎么把设备给容器"（设备文件、环境变量、挂载），真正创建容器仍由 kubelet 调 CRI 完成；
- 可选接口 `GetPreferredAllocation`（拓扑优选）与 `PreStartContainer`（每次启动前重置设备），插件不实现也能工作；[^3]
- 插件通常以 DaemonSet 跑在每个 GPU 节点上，必须能访问宿主机的设备与 kubelet socket。

## 3. GPU Operator：把这一套装起来

裸装要自己搞定驱动、container toolkit、device plugin、监控、标签，版本还容易错配。**NVIDIA GPU Operator** 用 Operator 模式把这些组件统一管起来：[^4]

| 组件 | 作用 |
|---|---|
| NVIDIA Driver | 节点驱动（可容器化安装，也可用预装驱动） |
| NVIDIA Container Toolkit | 让 containerd/CRI-O 能把 GPU 挂进容器 |
| NVIDIA Kubernetes Device Plugin | 上报 `nvidia.com/gpu`，执行分配 |
| GPU Feature Discovery (GFD) | 给节点打 GPU 型号、显存、MIG 等 label |
| DCGM Exporter | 暴露 GPU 指标给 Prometheus |
| MIG Manager | 按配置切分/还原 MIG 实例 |
| Operator Validator | 安装后自检（驱动、插件、DCGM 是否就绪） |
| Driver Manager | 管理驱动容器生命周期与升级 |

```bash
# 看 Operator 整体状态
kubectl get clusterpolicies.nvidia.com
kubectl -n gpu-operator get pods

# 节点是否已上报 GPU 资源
kubectl describe node <gpu-node> | grep -A2 'nvidia.com/gpu'
# Capacity: nvidia.com/gpu: 8 / Allocatable: nvidia.com/gpu: 8

# GPU 型号等标签（GFD 打的）
kubectl get node <gpu-node> -o jsonpath='{.metadata.labels}' | tr ',' '\n' | grep nvidia
```

## 4. 调度一个 GPU Pod：声明、污点、卡型

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: gpu-test
spec:
  tolerations:
    - key: nvidia.com/gpu        # GPU 节点常带此污点，避免非 GPU 负载占用
      operator: Exists
      effect: NoSchedule
  nodeSelector:
    nvidia.com/gpu.product: NVIDIA-H100-80GB-HBM3   # 按卡型选节点（GFD 标签）
  containers:
    - name: cuda
      image: nvcr.io/nvidia/cuda:12.4.0-base-ubuntu22.04
      resources:
        limits:
          nvidia.com/gpu: 1
```

**Pod 一直 Pending 的常见原因**（按出现频率排）：

| 事件信息 | 原因 | 处理 |
|---|---|---|
| `Insufficient nvidia.com/gpu` | 卡已被占满 / 请求数量写错 | `kubectl describe node` 看 Allocated |
| 没有任何调度事件 | device plugin 没就绪，节点没上报资源 | 查 `kubectl -n gpu-operator get pods`、插件日志 |
| `node(s) had untolerated taint {nvidia.com/gpu}` | 没加 toleration | 按上面的写法加 toleration |
| `node(s) didn't match Pod's node affinity` | 卡型 label 写错 | `kubectl get node --show-labels` 核对 |
| 请求 `0.5` 卡被拒绝 | GPU 只接受整数 | 改用 time-slicing 或 MIG |
| MIG 节点上报的是 `nvidia.com/mig-1g.10gb` | 资源名没对上 | 按实际 MIG profile 的资源名请求 |

## 5. 共享 GPU：time-slicing / MIG / MPS

| 方式 | 隔离级别 | 显存隔离 | 故障隔离 | 典型用途 |
|---|---|---|---|---|
| **独占** | GPU 级 | 有 | 有 | 训练、延迟敏感推理 |
| **time-slicing** | 时间片轮转 | **无** | **无** | 开发机、低负载推理、共享给多人 |
| **MIG** | 硬件分区 | 有 | 有 | 多租户推理、按规格售卖小卡 |
| **MPS** | 进程级并行 | 无（需自行限制） | 无 | 同一节点多小进程（K8s 支持有限） |

**time-slicing**：给同一张卡声明"逻辑副本数"，device plugin 把 `nvidia.com/gpu` 的数量放大，多个 Pod 分时复用同一张卡。[^5]

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: time-slicing-config
  namespace: gpu-operator
data:
  any: |-
    version: v1
    sharing:
      timeSlicing:
        resources:
          - name: nvidia.com/gpu
            replicas: 4
```

三个必须知道的边界：

1. **没有显存与故障隔离**：一个 Pod 显存打爆，同卡其他 Pod 一起受影响；[^5]
2. **多要副本不等于多拿算力**：请求 2 个副本不会得到 2 倍 GPU 时间；[^5]
3. 改了 ConfigMap **不会自动生效**，需要重启 device plugin DaemonSet；且开启 time-slicing 后 DCGM Exporter 无法把指标关联到具体容器。[^5]

**MIG**：把一张卡按硬件切分成若干固定规格实例（如 `1g.10gb`），有显存与故障隔离；[^6] K8s 里以不同资源名暴露（`nvidia.com/mig-1g.10gb`），调度时按资源名请求。切分由 MIG Manager 按配置完成，切换 profile 会影响整卡，需停机窗口。

**MPS**：多进程共享同一 GPU 上下文，减少上下文切换开销，但**没有显存隔离**，一个进程 OOM 会影响其他进程；K8s 侧没有原生资源模型，通常靠节点级配置 + 单 Pod 多进程。

## 6. 拓扑与 gang：多卡任务的两个前提

**拓扑**：GPU 之间的 NVLink/PCIe 连接、以及 GPU 与网卡/CPU 的 NUMA 归属，决定多卡训练的实际带宽。K8s 侧有两层手段：

- **NFD/GFD 打标签**：把卡型、MIG 规格、NUMA 等信息写成节点 label，用 `nodeSelector`/亲和性把 Pod 放到对的节点；[^1]
- **Topology Manager**：kubelet 组件，按策略对齐同一 Pod 内 CPU/设备/内存的 NUMA 归属，策略有 `none`、`best-effort`、`restricted`、`single-numa-node`，作用域分 `container` 与 `pod`。[^7]

**gang scheduling**（整组一起上、否则都不上）：

- **上游原生**：v1.35 引入 alpha 的 gang scheduling，v1.37 进入 Beta（默认关闭），通过 `scheduling.k8s.io/v1beta1` 的 PodGroup（`minCount`）表达"至少几台同时可调度"；[^8]
- **生产常用**：Volcano 的 PodGroup + `minMember`、Kueue 的队列配额与 borrowing，细节见[Volcano 与 Kueue](/deep-dive/volcano-kueue)；
- 没有 gang 时，8 卡任务可能"4 个 Pod 起来了、4 个 Pending"，占着卡等资源，形成死锁。[^9]

**DRA（Dynamic Resource Allocation）**：从 v1.35 起 Stable 的新资源模型，用 DeviceClass / ResourceClaim 描述"我要什么设备、带什么属性"，比扩展资源更灵活，也是 GPU 厂商新驱动的方向。[^10] 现阶段仍然大量使用 device plugin，两者会长期共存。

## 7. 常见坑

| 现象 | 原因 | 处理 |
|---|---|---|
| Pod 拿了卡但 `nvidia-smi` 报错 | 没装 container toolkit / 驱动版本不匹配 | 查 Operator validator、`nvidia-ctk` 配置 |
| 同一张卡被重复分配 | 手工改过 device plugin 或 time-slicing 配置 | 回到 Operator 管理，别手动改 socket |
| 多卡任务只起一半 | 没有 gang 调度 | Volcano/Kueue 或原生 PodGroup |
| 训练跨 NUMA 掉性能 | 没配 Topology Manager | 设 `single-numa-node` + `pod` scope |
| MIG 切换后 Pod 起不来 | 资源名还是整卡名 | 按新 profile 的资源名改请求 |
| time-slicing 下监控对不上容器 | DCGM Exporter 不支持 | 用 GPU UUID 级指标，接受粒度损失 |

## 8. 排障命令

```bash
# 资源与分配
kubectl describe node <node> | sed -n '/Capacity/,/Allocatable/p'
kubectl describe node <node> | grep -A10 'Allocated resources'

# device plugin 日志（看是否注册成功、设备数量）
kubectl -n gpu-operator logs ds/nvidia-device-plugin-daemonset --tail=100

# Operator 自检
kubectl -n gpu-operator logs ds/nvidia-operator-validator --tail=50

# 节点上的真实设备（排除 K8s 层干扰）
nvidia-smi -L
nvidia-smi topo -m

# 容器内是否真的拿到卡
kubectl exec -it <pod> -- nvidia-smi
```

## 9. 面试题型库

1. 「GPU 为什么只能写在 limits 里？」→ 扩展资源不支持超卖，requests 与 limits 必须一致；只写 limits 时 K8s 自动用它作为 request。
2. 「Device Plugin 的三个核心 RPC 是什么？」→ Register、ListAndWatch、Allocate；另有可选的 GetPreferredAllocation、PreStartContainer。
3. 「time-slicing 和 MIG 的本质区别？」→ time-slicing 是时间片复用，无显存/故障隔离；MIG 是硬件分区，有隔离。
4. 「8 卡任务为什么会死锁？怎么解？」→ 默认逐 Pod 调度导致部分就绪；用 gang scheduling（Volcano PodGroup / Kueue / 原生 PodGroup）。
5. 「DRA 和 device plugin 的关系？」→ DRA 是更通用的设备分配模型（DeviceClass/ResourceClaim），v1.35 起 Stable；device plugin 仍是当前 GPU 的主流接入方式。
6. 「怎么保证多卡训练不跨 NUMA？」→ Topology Manager `single-numa-node` + pod scope，配合 NFD 标签与节点亲和。

## 10. 进一步阅读

- Kubernetes: Schedule GPUs — https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/
- Kubernetes: Device Plugins — https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/
- Kubernetes: Topology Manager — https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/
- NVIDIA GPU Operator 文档 — https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/
- NVIDIA Time-Slicing — https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html

## 来源

[^1]: Kubernetes — Schedule GPUs（扩展资源 `nvidia.com/gpu`、NFD 自动发现并打标签）：https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/
[^2]: 同上，原文规定 GPU 只能写在 `limits`；只写 limits 时 limit 作为 request；同时写则两者必须相等；不能只写 requests。
[^3]: Kubernetes — Device Plugins（Register / ListAndWatch / Allocate / GetPreferredAllocation / PreStartContainer；注册 socket 为 `/var/lib/kubelet/device-plugins/kubelet.sock`）：https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/
[^4]: NVIDIA GPU Operator — About（驱动、device plugin、container toolkit、GFD、DCGM 监控等组件）：https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/overview.html
[^5]: NVIDIA GPU Operator — Time-Slicing GPUs（replicas 配置；无内存/故障隔离；多副本不按比例分配算力；DCGM Exporter 不支持按容器关联指标；ConfigMap 变更需重启 device plugin）：https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html
[^6]: NVIDIA GPU Operator — Time-Slicing 对比 MIG（MIG 在硬件层提供显存与故障隔离）：https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html ；MIG 管理与配置（MIG Manager、profile 配置）：https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html
[^7]: Kubernetes — Control Topology Management Policies（`none`/`best-effort`/`restricted`/`single-numa-node`；container 与 pod 两种 scope）：https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/
[^8]: Kubernetes — Gang Scheduling 与 PodGroup API（v1.35 alpha、v1.37 Beta 且默认关闭；`scheduling.k8s.io/v1beta1`，`minCount`）：https://kubernetes.io/docs/concepts/scheduling-eviction/gang-scheduling/
[^9]: Kubernetes — PodGroup Scheduling（逐 Pod 调度会导致多工作负载死锁的说明）：https://kubernetes.io/docs/concepts/scheduling-eviction/podgroup-scheduling/
[^10]: Kubernetes — Dynamic Resource Allocation（Feature state: Stable since v1.35；DeviceClass / ResourceClaim / ResourceClaimTemplate）：https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/
