# 多租户 AI 训练沙盒项目实战

> 对应主文档 §21 综合项目

---

## 1. 项目目标

**手把手带你在 home lab / 临时云租赁的 4 节点上搭出"39 AI 生产版"集群：**
- 多 GPU 训练
- 多租户调度
- 完整可观测
- 故障演练
- 极限性能测试

**项目整体架构图**：

```mermaid
flowchart TB
    subgraph Clients["客户端"]
        CLI[CLI / SSH<br/>实验人员]
        UI[Notebook / IDE<br/>数据科学家]
        PS[PagerDuty / Slack<br/>Oncall]
    end

    subgraph K8s["K3s / K8s 控制平面"]
        API[API Server]
        SCH[Schedulers<br/>Volcano + Kueue]
        OP[Operators<br/>Kubeflow / Kserve]
    end

    subgraph ML["AI/ML 工作负载"]
        TRAINING[PyTorchJob<br/>训练任务]
        INFERENCE[KServe / vLLM<br/>推理服务]
        ETL[Argo Workflows<br/>数据 pipeline]
    end

    subgraph Runtime["运行时"]
        GPU0[GPU Node 0<br/>4×H100]
        GPU1[GPU Node 1<br/>4×H100]
        GPU2[GPU Node 2<br/>4×H100]
        GPU3[GPU Node 3<br/>4×H100]
    end

    subgraph Storage["存储"]
        LONGHORN[Longhorn / PV<br/>快存储]
        JUICE[JuiceFS / RGW<br/>共享]
        REG[Registry<br/>镜像]
    end

    subgraph Obs["可观测性"]
        PROM[Prometheus]
        GRAF[Grafana]
        DCGM[DCGM exporter]
        CHAOS[chaos-mesh]
        SLACK[Slack / Alert]
    end

    CLI --> API
    UI --> API
    PS --> GRAF

    API --> SCH
    SCH --> OP

    OP --> TRAINING
    OP --> INFERENCE
    OP --> ETL

    TRAINING --> GPU0
    TRAINING --> GPU1
    INFERENCE --> GPU2
    INFERENCE --> GPU3
    ETL --> GPU3

    TRAINING -.->|load checkpoint| LONGHORN
    INFERENCE -.->|load model| LONGHORN
    TRAINING -.->|share data| JUICE

    GPU0 --> DCGM
    GPU1 --> DCGM
    GPU2 --> DCGM
    GPU3 --> DCGM

    DCGM --> PROM
    PROM --> GRAF
    GRAF --> SLACK

    CHAOS -.->|故障注入| TRAINING
    CHAOS -.->|故障注入| INFERENCE

    style SCH fill:#fc6
    style DCGM fill:#9c6
    style CHAOS fill:#faa
```

**6 个训练场景关系图**：

```mermaid
flowchart TB
    S0[场景 0<br/>baseline<br/>单任务] --> S1[场景 1<br/>多租户<br/>并发]
    S0 --> S2[场景 2<br/>故障注入<br/>与恢复]
    S1 --> S3[场景 3<br/>网络争用<br/>模拟]
    S2 --> S3
    S1 --> S4[场景 4<br/>极限性能<br/>GPU 满载]
    S3 --> S4
    S4 --> S5[场景 5<br/>跨交换机<br/>延迟 profiling]
    S1 --> S5

    style S0 fill:#9c6
    style S1 fill:#9c6
    style S2 fill:#faa
    style S3 fill:#faa
    style S4 fill:#fc6
    style S5 fill:#fc6
```

## 2. 硬件最低配置

### 配置 A：租 Lambda（约 $1700/周）
- 4× H100（HGX 节点）
- 256GB RAM / 节点
- NDR IB 互联

### 配置 B：自建（约 ¥40000）
- 4× RTX 4090（24GB）
- 128GB RAM
- 25 GbE 或 100 GbE 互联

### 配置 C：极限省（4 台 NUC + HPC cloud）
- 1× RTX A5000 + 云上借 H100

## 3. 项目骨架

```bash
ai-infra-sandbox/
├── README.md
├── docs/
├── docker-compose.yml
├── k8s/
│   ├── volcano.yaml
│   ├── kueue.yaml
│   └── ...
├── training/
│   ├── configs/
│   └── data_prep/
├── chaos/
├── observability/
└── results/
```

## 4. Phase A：搭建基础集群

### Day 1：OS + 容器

```bash
# 用 K3s（轻量级 k8s）
curl -sfL https://get.k3s.io | sh -s - \
  --disable=traefik \
  --disable=servicelb

# 加 GPU operator
kubectl apply -f https://raw.githubusercontent.com/NVIDIA/gpu-operator/main/deployments/gpu-operator/latest.yaml
```

### Day 2：装 Volcano + Kueue + 监控

```bash
# Volcano
helm install volcano volcano-sh/volcano -n volcano-system --create-namespace

# Kueue
helm install kueue oci://registry.k8s.io/kueue/charts/kueue -n kueue-system --create-namespace

# Prometheus + Grafana
helm install kube-prometheus prometheus-community/kube-prometheus-stack -n monitoring --create-namespace

# DCGM exporter
kubectl apply -f https://raw.githubusercontent.com/NVIDIA/dcgm-exporter/main/deployments/dcgm-exporter.yaml
```

## 5. Phase B：单任务 baseline

```yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: llama3-baseline
spec:
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      restartPolicy: OnFailure
      template:
        spec:
          schedulerName: volcano
          containers:
          - name: pytorch
            image: hiyouga/llamafactory:latest
            command: ["llamafactory-cli", "train", "configs/baseline.yaml"]
            resources:
              limits:
                nvidia.com/gpu: 1
    Worker:
      replicas: 3
```

```yaml
# training/configs/baseline.yaml
model_name_or_path: meta-llama/Meta-Llama-3-8B-Instruct
template: llama3
dataset: alpaca_gpt4_en
max_samples: 50000
output_dir: /checkpoints/llama3-baseline
per_device_train_batch_size: 4
gradient_accumulation_steps: 4
num_train_epochs: 3
learning_rate: 5e-5
flash_attn: fa2
deepspeed: ds_config_zero2.json
```

观测：4 面板 Grafana dashboard。

## 6. Phase C：多租户调度

4 个团队用 Volcano gang scheduling 模拟：

```yaml
# team-a-critical: 4 GPU, high priority
# team-b-prod: 2 GPU, normal priority
# team-c-dev: 4 GPU, low priority
# team-d-demo: 2 GPU, best-effort
```

```bash
./chaos/experiments/multitenant.sh
# 启 4 个 PyTorchJob
# 看 Prometheus: queue / GPU util / IO contrib
```

## 7. Phase D：故障注入

用 chaos-mesh 故意制造：

```yaml
# 1. pod-kill（GPU 训练）
# 2. network-delay（NCCL 慢）
# 3. io-latency（data loader 慢）
# 4. cpu-stress（系统争抢）
```

测试：
- 训练任务 checkpoint 自动恢复
- Kueue 抢占行为
- AlertManager 发报
- Slurm / K8s 自愈

## 8. Phase E：网络争用

```bash
# 1. 同时跑两个 NCCL all-reduce
# 2. 跑 ib_write_bw 把 RDMA 吃满
# 3. 跑 fio 把 IO 吃满

# 观察 NCCL latency、training step time 是否成倍增长
```

## 9. Phase F：极限性能

```bash
# 单卡 GPU 满载
nvidia-smi -lgc 2520
./gpu_burn 3600

# 跨节点 NCCL test
mpirun -np 16 ./all_reduce_perf -b 8 -e 1G -g 1

# Checkpoint IO 极限
python big_ckpt_writer.py
```

## 10. 监控 / 告警

### 4 个 Grafana Dashboard

1. Cluster Overview
2. Per-Job Training
3. Per-GPU Detail
4. Network / IO

### 关键 Alert

```yaml
- alert: GPUHighTemp
  expr: DCGM_FI_DEV_GPU_TEMP > 85

- alert: TrainingJobStuck
  expr: rate(loss_dec[10m]) == 0 and on() kubeflow_job_status_active > 0

- alert: NCCLAllReduceTimeout
  expr: increase(nccl_allreduce_timeout_total[5m]) > 0
```

## 11. 完工标准

- [ ] GitHub repo 完整可跑通
- [ ] README + setup.sh
- [ ] 关键 Grafana 截图 10 张
- [ ] 5 篇博客
- [ ] 视频（可选）

## 12. 简历项目段落模板

```
主导从 0 构建支持多租户的 AI 训练平台（github.com/...）：
- 4 节点 K3s + Volcano/Kueue + DCGM/Prometheus 全栈
- 集成 LLaMA-Factory 训练框架，支持 7B QLoRA + FSDP 多卡
- 验证 6 类训练场景：baseline / 多租户 / 容错 / 网络争用 / 极限性能
- 自研 chaos-mesh 实验脚本：pod kill / network delay / IO burn / 跨交换机
- 完整可观测：4 个 Grafana dashboard + 12 条 Prometheus 告警
```

## 13. 注意事项

1. **第一周最重要**是让 baseline 跑通
2. 不要纠结某个 chart，去做下个场景
3. **保留截图**：所有 dashboard、出错、训练曲线
4. **写一份详细的 failure log**：每种故障，复盘后写明 MTTD / MTTR

## 14. 后续

- 录屏 demo
- 写 share post
- 用作面试主故事
