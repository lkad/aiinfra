# Prometheus 监控 + 告警 + Grafana 深度

> 对应主文档 §四 Phase 4 监控部分

---

## 1. 三个核心组件

| 组件 | 作用 |
|---|---|
| **Prometheus** | 时间序列数据库 + 抓取服务 |
| **AlertManager** | 告警去重 / 路由 |
| **Grafana** | 可视化（dashboard）|

## 2. AI Infra 关心

- **多维 metrics**：GPU + 训练 + 业务 混合查
- **p99 报警**：SLO-aware alerting
- **Recording rules**：高频 path 预聚合
- **AlertManager 路由**：按团队 / 严重程度 / 时间

## 3. 核心架构

```
Exporter / Application
   ↓ /metrics endpoint (Prometheus format)
Prometheus (拉取 + 存储)
   ↓ Evaluation (PromQL)
Trigger rules → AlertManager
   ↓ routing / silence
Email / Slack / PagerDuty / Webhook
```

**Prometheus 完整数据流**：

```mermaid
flowchart LR
    subgraph Source["数据源"]
        E1[DCGM Exporter<br/>:9400]
        E2[Node Exporter<br/>:9100]
        E3[Kubelet<br/>/metrics]
        E4[App 业务 metric<br/>:8000/metrics]
        E5[Ceph mgr<br/>prometheus module]
    end

    subgraph Prom["Prometheus Server"]
        S[Scrape<br/>15s interval]
        TS[TSDB<br/>时间序列存储]
        R[Rule Engine<br/>PromQL eval]
    end

    subgraph Alert["告警链路"]
        AM[AlertManager<br/>路由/抑制/去重]
        R1[Email]
        R2[Slack]
        R3[PagerDuty]
        R4[Webhook]
    end

    subgraph Vis["可视化"]
        G[Grafana Dashboard]
    end

    E1 -. /metrics .-> S
    E2 -. /metrics .-> S
    E3 -. /metrics .-> S
    E4 -. /metrics .-> S
    E5 -. /metrics .-> S

    S --> TS
    TS --> R
    R -->|firing alerts| AM

    AM --> R1
    AM --> R2
    AM --> R3
    AM --> R4

    TS --> G
    AM --> G

    style S fill:#9c6
    style AM fill:#faa
    style R2 fill:#fc6
```

**告警生命周期**[^prom-alert-states]：

```mermaid
stateDiagram-v2
    [*] --> Inactive
    Inactive: Inactive<br/>规则不满足
    Inactive --> Pending: 第一次满足条件
    Pending: Pending<br/>for: 5m 计时
    Pending --> Firing: for 时间到
    note right of Firing
        Firing: 持续满足条件
        才发 AlertManager
    end note

    Firing: Firing<br/>AlertManager 收到

    Pending --> Inactive: 中途不再满足
    Firing --> Inactive: 条件消失
    Firing --> Resolved: 恢复后自动发 resolved
    Resolved --> [*]

    note left of Firing
        AlertManager 会按 routing tree
        决定发给谁
        inhibit_rules 可抑制
    end note
```

**Recording rule 与 Alert rule 关系**：

```mermaid
flowchart TB
    subgraph HotPath["高频 hot path（每 15s 一次）"]
        EP["Exporter<br/>(DCGM / node_exporter)"]
    end

    subgraph PreAgg["预聚合（Recording Rules，30s 一次）"]
        R1["record: cluster_gpu_util_avg<br/>expr: avg(...)"]
        R2["record: nccl_allreduce_p99<br/>expr: histogram_quantile(...)"]
    end

    subgraph Query["Query Path"]
        GF[Grafana 查询] --> PR[Pre-aggregated records]
        GF -.->|也可以查原始| Raw["raw metrics<br/>(response 慢)"]
    end

    subgraph Alert["Alert Rules（基于 record 或 raw）"]
        AR1["GPUHighTemp > 85<br/>(每 30s eval)"]
        AR2["NCCLAllReduceTimeout<br/>(每 30s eval)"]
    end

    EP --> R1
    EP --> R2

    R1 --> GF
    R2 --> GF

    R1 --> AR1
    R2 --> AR2
```

## 4. 实战配置

### 4.1 prometheus.yml 基础

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

rule_files:
  - "alerts/*.yaml"

scrape_configs:
  # K8s 自身
  - job_name: 'kubernetes-pods'
    kubernetes_sd_configs:
      - role: pod

  # Prometheus Operator (CRD 模式)
  - job_name: 'prometheus-self'
    static_configs:
      - targets: ['localhost:9090']

  # GPU
  - job_name: 'dcgm-exporter'
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          - gpu-operator
      - role: service

  # NCCL events
  - job_name: 'nccl-exporter'
    static_configs:
      - targets: ['nccl-exporter:9400']
```

### 4.2 核心 AI Infra 指标
#### GPU 指标[^dcgm-exporter-metrics]

> 注：以下为 **dcgm-exporter 导出指标名**（Prometheus 指标名与 DCGM API 字段枚举名略有差异，如 API 侧 `DCGM_FI_DEV_GPU_UTIL_RATIO` / `DCGM_FI_DEV_GPU_TEMP_CELSIUS` 在 exporter 侧常映射为 `DCGM_FI_DEV_GPU_UTIL` / `DCGM_FI_DEV_GPU_TEMP`）。

```
DCGM_FI_DEV_GPU_UTIL       利用率 (%)
DCGM_FI_DEV_GPU_TEMP       温度 (°C)
DCGM_FI_DEV_POWER_USAGE    功耗 (W)
DCGM_FI_DEV_FB_USED        显存已用 (MB)
DCGM_FI_DEV_FB_FREE        显存空闲
DCGM_FI_DEV_PCIE_TX_BYTES  PCIe TX KB/s
DCGM_FI_DEV_PCIE_RX_BYTES  PCIe RX KB/s
DCGM_FI_DEV_MEM_CLOCK
DCGM_FI_DEV_SM_CLOCK <!-- fix A3: `DCGM_FI_DEV_GPU_MEM_CLOCK`/`DCGM_FI_DEV_GPU_SM_CLOCK` 名字错误，MEM/SM_CLOCK 不带 GPU_ 前缀-->
DCGM_FI_DEV_ECC_DBE_AGG    Double-bit ECC（致命）
DCGM_FI_DEV_XID_ERRORS
```

#### 网络指标
```
node_network_receive_bytes_total
node_network_transmit_bytes_total
node_network_mtu_bytes
mlx5_port_rp_cnp_received       # IB/RoCE congestion
mlx5_port_phy_link_down_events
ib_ext_port_info_state           # IB 端口状态
```
#### 存储（Ceph）[^ceph-mgr-metrics]

```
ceph_osd_op_w                 # OSD 写 ops 计数（rate → 写 IOPS）
ceph_osd_op_r                 # OSD 读 ops 计数（rate → 读 IOPS）
ceph_osd_op_w_out_bytes       # 写吞吐（rate → B/s）
ceph_osd_op_r_out_bytes       # 读吞吐
ceph_pool_write_bytes_total   # pool 写字节
ceph_pool_objects_total       # pool 对象数
ceph_osd_apply_latency_seconds # mgr prometheus 模块的直方图
ceph_cluster_used_bytes       # 集群用量
```

#### 业务/AI
```
training_loss
training_step_time_seconds
training_throughput_tokens_per_sec
checkpoint_write_seconds          # 直方图
nccl_allreduce_duration_seconds
nccl_allreduce_timeout_count
kubeflow_job_status_active
```

### 4.3 PromQL 实战

```promql
# 单卡平均利用率
avg(DCGM_FI_DEV_GPU_UTIL{GPU="0"})

# 全集群 GPU 数量
count(DCGM_FI_DEV_GPU_UTIL)

# p99 latency 直方图
histogram_quantile(0.99,
  sum(rate(training_step_time_seconds_bucket[5m])) by (le)
)

# 高峰期 GC 时间占比
sum(rate(go_gc_duration_seconds_sum[5m])) by (instance) /
sum(rate(go_gc_duration_seconds_count[5m])) by (instance) > 0.1

# GPU 集群卡数（labels）
count(count(DCGM_FI_DEV_GPU_UTIL) by (instance))

# IB 错误率
rate(mlx5_port_errors_total[5m]) > 0
```

### 4.4 Recording rules（关键）

```yaml
groups:
- name: ai-infra-recording
  interval: 30s
  rules:
  - record: cluster_gpu_total_count
    expr: count(DCGM_FI_DEV_GPU_UTIL)

  - record: cluster_gpu_util_avg
    expr: avg(DCGM_FI_DEV_GPU_UTIL)

  - record: cluster_gpu_temp_max
    expr: max(DCGM_FI_DEV_GPU_TEMP)

  - record: cluster_nccl_allreduce_p99
    expr: histogram_quantile(0.99,
        sum(rate(nccl_allreduce_duration_seconds_bucket[5m])) by (le))

  - record: cluster_checkpoint_write_p99
    expr: histogram_quantile(0.99,
        sum(rate(checkpoint_write_seconds_bucket[5m])) by (le))
```

### 4.5 Alert rules

```yaml
groups:
- name: ai-infra-alerts
  rules:
  - alert: GPUHighTemp
    expr: DCGM_FI_DEV_GPU_TEMP > 85
    for: 5m
    labels:
      severity: warning
      team: infra
    annotations:
      summary: "GPU {{ $labels.instance }} 过热"
      description: "温度 {{ $value }}°C"

  - alert: GPUDoubleBitError
    expr: increase(DCGM_FI_DEV_ECC_DBE_AGG[5m]) > 0
    for: 0m
    labels:
      severity: critical
    annotations:
      summary: "GPU 双 bit ECC 错误"

  - alert: TrainingJobStuck
    expr: |
      rate(loss_decl[10m]) == 0
      and kubeflow_job_status_active > 0
    for: 30m
    labels:
      severity: critical

  - alert: NCCLAllReduceTimeout
    expr: increase(nccl_allreduce_timeout_total[5m]) > 0
    for: 0m
    labels:
      severity: critical

  - alert: RDMAPacketDrop
    expr: rate(mlx5_port_errors_total[5m]) > 10
    for: 2m
    labels:
      severity: warning

  - alert: StorageScrubImpact
    expr: avg_over_time(ceph_osd_apply_latency_ms[10m]) > 100
    for: 15m
    labels:
      severity: warning

  - alert: GPUUtilSustainedLow
    expr: avg_over_time(DCGM_FI_DEV_GPU_UTIL[30m]) < 20
    for: 30m
    labels:
      severity: info
    annotations:
      summary: "GPU 利用率持续低"
```

### 4.6 AlertManager 路由

```yaml
global:
  resolve_timeout: 5m

route:
  receiver: 'pagerduty'
  group_by: ['alertname', 'severity']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
  - matchers:
      - severity = 'critical'
    receiver: 'oncall-pager'
    repeat_interval: 1h
  - matchers:
      - team = 'ml-eng'
    receiver: 'ml-eng-slack'

receivers:
- name: 'oncall-pager'
  pagerduty_configs:
    - service_key: <key>

- name: 'ml-eng-slack'
  slack_configs:
    - api_url: 'https://hooks.slack.com/services/...'
      channel: '#ml-ops'
      title: '{{ .GroupLabels.alertname }}'
      text: '{{ .CommonAnnotations.summary }}'

- name: 'pagerduty'
  pagerduty_configs:
    - service_key: <key>
```

### 4.7 Grafana 面板

#### 必备面板 1：Cluster 总览

- Cluster GPU count + utilization heatmap
- GPU temperature heatmap
- Top talkers（流量 / IO）
- Active training job count

#### 必备面板 2：Per-Job

- Training loss + step time (line)
- GPU util per pod (bar)
- Throughput (token/sec)
- Checkpoint write time

#### 必备面板 3：Per-GPU 详细

- SM clock / memory clock 实时
- PCIe / NVLink 拓扑 traffic
- 错误 counter 计数

#### 必备面板 4：网络

- IB / RoCE port traffic
- PFC pause frames
- ECN marks
- NCCL collectives latency

#### 必备面板 5：Storage

- Ceph OSD latency p50 / p99
- PGs in error / unfound
- Pool IOPS

## 5. 实战命令

### 5.1 Prometheus 操作

```bash
# PromQL 在线
promtool query instant 'up{job="dcgm-exporter"}'
promtool query range '...' --start=... --end=...

# 检查 config 语法
promtool check config prometheus.yml

# 检查 alert 规则
promtool check rules alerts.yaml

# 单元测试
promtool test rules tests.yaml
```

### 5.2 AlertManager 操作

```bash
amtool config show
amtool config routes test --config.file=... "$FILE_WITH_ALERT"
amtool silence add --alertmanager.url=... --start="2025-01-01 00:00" --duration="2h" <matchers>
amtool silence list
```

### 5.3 Grafana 操作

```bash
# 备份 dashboard
curl -X GET "https://grafana/api/dashboards/uid/<id>" -u admin:admin

# 通过 API 导入
curl -X POST -H "Content-Type: application/json" \
    -d @dashboard.json \
    "https://grafana/api/dashboards/db"
```

## 6. 常见坑

### 6.1 Prometheus OOM
- 原因：series 数过多 / scrape frequency 太频繁
- 解：调整 scrape_interval 到 30s；用 Mimir / Thanos 替代

### 6.2 数据丢失
- 原因：retention 短 / WAL 满
- 解：设 `--storage.tsdb.retention.time=30d`

### 6.3 Alert firing 一直不恢复
- 原因：record rules / sticky alert
- 解：`amtool silence` or `keep_firing_for` 调小

### 6.4 High cardinality 爆炸
- 原因：用错 label（如用 user_id）
- 解：限制 label values ≤ 100

### 6.5 Grafana 数据源 connect 失败
- 原因：用户 / 密码 / DNS / TLS
- 解：Grafana datasources API

## 7. 调试 Runbook

### Runbook：Grafana 不显示数据

```
Step 1：Prometheus 连通？
  → promtool query instant 'up'
Step 2：Exporter 连通？
  → curl http://<exporter>:port/metrics
Step 3：时间窗口对吗？
Step 4：query 语法？
```

### Runbook：AlertManager 重复告警

```
Step 1：看 alert manager log
Step 2：检查 routing tree
Step 3：确认 repeat_interval 设置
```

## 8. 面试题型库

1. **Prometheus 拉 vs 推？**
   - 答：拉（pull），但能 push via Pushgateway

2. **Counter vs Gauge vs Histogram？**
   - 答：Counter 累加；Gauge 当前值；Histogram 分桶

3. **为什么不用 Prometheus 拉高基数？**
   - 答：内存爆炸

4. **AlertManager 如何抑制告警？**
   - 答：inhibit_rules（"如果 X 报警，抑制 Y")

5. **Recording rule 作用？**
   - 答：预聚合高频 path，降低查询 latency

6. **怎么跨集群监控？**
   - 答：Thanos / Mimir / Cortex

7. **promtool 用过吗？**
   - 答：check config / test rules / query

8. **怎么接 Ceph 监控？**
   - 答：ceph-mgr prometheus exporter（mgr module）

9. **怎么持久化？**
   - 答：remote_write to S3 / Mimir / Thanos

10. **PromQL rate vs irate vs increase？**
    - 答：rate 平均 / irate 瞬时 / increase 总增量

## 9. 进一步阅读

- [Prometheus 官方](https://prometheus.io/)
- *《Prometheus Up & Running》*（O'Reilly）
- [AlertManager 官方](https://prometheus.io/docs/alerting/latest/alertmanager/)
- [Grafana 官方 docs](https://grafana.com/docs/)
- [kube-prometheus-stack](https://github.com/prometheus-operator/kube-prometheus)

---

## 10. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | A3 | §4.2 GPU 指标：`DCGM_FI_DEV_GPU_MEM_CLOCK`/`DCGM_FI_DEV_GPU_SM_CLOCK` → `DCGM_FI_DEV_MEM_CLOCK`/`DCGM_FI_DEV_SM_CLOCK`（去掉误加的 `GPU_` 前缀） |
| 2026-08-14 | F1 | §4.1 alert 状态机：删除不存在的 "Active" → 只有 Inactive/Pending/Firing（Resolved 是通知） |
| 2026-08-14 | F2 | §4.2 ceph_exporter 指标名修正：ceph_osd_op_per_sec → ceph_osd_op_w/r、ceph_pool_bytes_written → ceph_pool_write_bytes_total 等 |

| 2026-08-16 | M1 | §4.6 AlertManager 路由：`match:`（0.22 起废弃）统一为 `matchers:` 列表写法，去除原示例中 match/matchers 混用 |
| 2026-08-16 | M2 | §4.2 GPU 指标块加注：dcgm-exporter 导出名 vs DCGM API 字段枚举名的差异（对照 doc 07 §3.5） |
| 2026-08-16 | M3 | 全文补行内脚注（Prometheus 官方 alerting rules / dcgm-exporter / Ceph mgr prometheus module）并新增"## 来源"节 |

---

## 来源

[^prom-alert-states]: Prometheus 官方文档 - Alerting rules, https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/ - 原文："The optional `for` clause causes Prometheus to wait for a certain duration between first encountering a new expression output vector element and counting an alert as firing for this element... Elements that are active, but not firing yet, are in the pending state"；`keep_firing_for` 同页定义（访问于 2026-08-16）
[^dcgm-exporter-metrics]: NVIDIA DCGM Exporter, https://github.com/NVIDIA/dcgm-exporter - 默认端口 9400，指标名如 `DCGM_FI_DEV_GPU_UTIL`、`DCGM_FI_DEV_GPU_TEMP`（exporter 侧命名）；与 DCGM API 字段枚举（https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html）存在 `_RATIO`/`_CELSIUS` 等后缀差异（访问于 2026-08-16）
[^ceph-mgr-metrics]: Ceph 官方文档 - mgr/prometheus module, https://docs.ceph.com/en/latest/mgr/prometheus/ - ceph-mgr prometheus 模块暴露 `ceph_osd_op_*`、`ceph_pool_*` 等指标（访问于 2026-08-16）
