# 01-指标体系-Prometheus

> 可观测性三支柱（指标/日志/链路）的开门章。为什么先讲指标？因为指标是唯一"数字化的可观测
> 数据"——它低开销、可计算、可直接进告警，是 SLO 与容量规划的原料。本章从 Prometheus 的
> 数据模型讲起，回答"一条指标为什么长这样"，再落到 PromQL 与存储高可用。学完这一章，
> 你看到 `node_cpu_seconds_total{mode="idle"}` 不再是一串字母，而是一个五元组设计。

## 1. 这个东西是什么

Prometheus 是一个**指标（metrics）采集与查询系统**：它定期去目标上抓取（scrape）数值型数据、存进自己的时序数据库（TSDB）、用 PromQL 查询并驱动告警。它和传统的 Zabbix/Nagios 监控的最本质区别，是**把监控当成"拉取 + 查询"而非"推送 + 存储"**——这个设计决策贯穿本章，解释它背后"pull 而不是 push"的理由正是本模块要建立的原理视角。[^1]

一句话概括它的组成：
- **指标（metric）**：一个可测量的量，如 `http_requests_total`；
- **采集（scrape）**：Prometheus 主动到目标 HTTP 端点拉取 `/metrics`；
- **存储（TSDB）**：按时间序列存放采样值；
- **查询（PromQL）**：一门专门面向时序数据的查询语言；
- **告警（Alerting）**：规则求值 + Alertmanager 分发（第 4 章展开）。

02-容器编排模块里你见过 `kubectl top nodes`——它背后就是 Prometheus 体系（metrics-server/cAdvisor）。K8s 生态把 Prometheus 定为监控事实标准，本模块就是从"容器能跑"升级到"容器状态可量化"。

## 2. 为什么运维关心它

- **排障的第一证据**：所有"服务变慢/挂了"的判断，都要先有数字——CPU 用了多少、错误率涨到多少，Prometheus 是给这些数字的仓；
- **容量规划**：TSDB 天然保留历史采样，能给"下个月要不要加机器"提供趋势曲线（`predict_linear`）；
- **AI 平台衔接**：GPU 监控的事实标准就是 Prometheus 格式——`DCGM_FI_DEV_GPU_UTIL`、`DCGM_FI_DEV_MEM_COPY_UTIL` 都是被 node-exporter 类采集器抓出来的指标，07-ai平台运维 会直接复用本章的数据模型与 PromQL；
- **告警的原料**：没有正确设计的指标，告警规则就是无米之炊（第 4 章）；
- **K8s 无缝衔接**：02-容器编排里 Pod/Node 的状态，能通过 kube-state-metrics/cAdvisor 全部变成指标——"看到指标"是"管好集群"的前提。

## 3. 核心原理

### 3.1 数据模型：一条指标为什么长这样

Prometheus 的数据模型是**一个度量名 + 一组标签（label）→ 一串带时间戳的采样值**，被观测对象由标签维度描述，而不是放进度量名里：

```
http_requests_total{job="api", instance="10.0.0.5:8080", method="GET"}   120003
http_requests_total{job="api", instance="10.0.0.5:8080", method="POST"}  31002
       └─── 度量名 ────┘└──────────── 标签对（label） ───────────┘└─ 采样值(sample) ─┘
                        每 15s 追加一个采样 ──▶ 时间序列(time series)
```

*图 1-1：Prometheus 数据模型——度量名 + 标签唯一确定一条时间序列，采样随时间追加*

设计要点：**度量名 + 全部标签对的组合唯一确定一条时序**，每个采样值带时间戳，每 15 秒追加一个点，形成时间序列。维度多一个值就多一条序列——这就是"基数"概念的起点（5 节详述）。为什么用标签而不是把 method 拼进名字（`http_requests_total_get`）？因为标签是**可查询维度**——你可以 `by (method)` 聚合视图，而把维度写进名字就永远无法拆开。[^2]

### 3.2 四种指标类型：为什么 Counter 不能直接看值

Prometheus 把指标按"数学语义"分成四类，这个分类是设计核心——它决定了你能对指标做什么运算：

| 类型 | 语义 | 典型例子 | 能做什么 |
|---|---|---|---|
| **Counter** | 只增不减的计数器，重启归零 | `http_requests_total`、`node_cpu_seconds_total` | 只能算速率（`rate`）；**看绝对值没有意义** |
| **Gauge** | 可增可减的当前值 | `node_memory_MemAvailable_bytes`、`node_load1` | 直接看、直接设阈值 |
| **Histogram** | 客户端侧分桶累计，输出 `_bucket`/`_sum`/`_count` | `http_request_duration_seconds` | 服务端算分位数（`histogram_quantile`） |
| **Summary** | 客户端侧已算好分位数，输出 `_quantile`/`_sum`/`_count` | `job_duration_seconds` | 直接看分位数，但**不能跨实例聚合** |

**最关键的设计约束是 Counter**：它是单调递增的，进程重启归零。所以"看 CPU 用了多少"这个直觉操作，对 counter 是不成立的——你必须回答"**单位时间用了多少**"，即 `rate()`。这是本模块反复强调的"设计决定你会怎么用"：

```
# 以下两个查询，第一个几乎没意义（累计值随运行时长疯涨），第二个才是正确的
http_requests_total                          # ❌ 累计 hit 数，无法判断快慢
rate(http_requests_total[5m])                # ✅ 每秒请求数（QPS）
```

Counter 命名的 `_total` 后缀正是为强调"这可能是累计值，请用 rate"而设的约定（Prometheus 约定 counter 类以 `_total` 结尾，PromQL 的 `rate` 也会自动识别带 `_total` 的序列）。[^4]

**Histogram vs Summary 是另一个经典设计取舍**：分位数（P99）必须在某些地方算。Summary 在客户端算——优点是对服务零开销、缺点是无法跨实例合并（P99 的平均无意义）；Histogram 在服务端算——把原始桶发送出去，代价是高基数标签 `le`。现代的默认选择是 Histogram，原因正是"可聚合"这一条。

### 3.3 采集设计：为什么 pull 而不是 push

**这是理解 Prometheus 设计哲学的钥匙**。Prometheus 采用 **pull（Prometheus 主动抓目标）**，而传统监控（Zabbix 的被管端、StatsD、老式推送式监控）多为 push。为什么这样选？[^5]

```
                        pull 模式（Prometheus）
每个被监控目标暴露 :9100/metrics（web 服务）
   ┌──────────────┐   GET /metrics    ┌───────────────┐
   │ node_exporter├──────────────────▶│  Prometheus    │──▶ TSDB
   │ 目标 A        │  定期抓取          │  自己决定时机  │──▶ 规则求值→告警
   └──────────────┘                   └───────────────┘
   目标不知道谁在监控它；挂了就不被抓到 → `up == 0` 立即暴露
```

*图 1-2：pull 采集——Prometheus 主动抓目标，目标不需要知道谁在监控它*

pull 的四个设计收益：**① 易排障**——目标挂了就是"抓不到"，`up` 指标天然是探活；push 模式下目标半死不活还要区分"没推收到还是推丢了"。**② 统一端口**——目标只需暴露一个 HTTP 端点，无需装 agent 配额运行；**③ 天然低耦合**——采集端决定频率，目标无需关心谁在采；**④ 易测试**——`curl localhost:9100/metrics` 就能看目标是否健康。

代价也真实：目标必须能被 Prometheus 网络可达；临时任务（批处理作业）跑完就消失，抓不到。所以 Prometheus 提供 **Pushgateway** 供批处理作业推一次性指标——注意这是"轮询的补充"而非替代，默认不应该给常驻服务用 push。

**Exporter 模式**：大多数目标本身不暴露 Prometheus 格式，于是有 exporter 把"系统状态"翻译成 `/metrics`——`node_exporter`（主机）、`mysqld_exporter`、`blackbox_exporter`（HTTP/DNS 探测）、`nvidia-dcgm-exporter`（GPU 指标，07-ai平台运维 会细讲）。Exporter 是"把任何系统变成指标源"的通用翻译层，理解这一点，你看到任何新系统都能问"有没有对应的 exporter"。[^6]

### 3.4 PromQL 基础：rate / sum / avg / histogram_quantile

PromQL 是对"序列"做变换的函数式语言。记住它的读法：**选择器选出序列 → 函数做计算 → 可选 by 聚合**。

```
# 选择器（metric + label 匹配；{...} 内支持 =、!=、=~ 正则）
http_requests_total{job="api"}
http_requests_total{job="api", method=~"GET|POST"}

# 速率：counter 唯一的正确用法（[5m] 表示取 5 分钟窗口算每秒平均速率）
rate(http_requests_total{job="api"}[5m])
irate(http_requests_total[5m])           # 基于最后两个样本的瞬时速率，适合尖峰观察

# 聚合：sum 把多实例合并，by 维度拆分
sum(rate(http_requests_total[5m])) by (method)          # 按 method 看总 QPS
avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) by (instance)

# 分位数：对 Histogram 的 _bucket 序列做服务端百分位（4 个要素缺一不可）
histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le))
```

**CPU 使用率**是连起来用的经典范式——先用 rate 处理 counter，再取反得到"1 - idle"：

```
100 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) by (instance) * 100
```

`histogram_quantile` 里的 `sum(...) by (le)` 必须保留 `le` 标签——`le` 是直方图的桶边界，去掉它分位数就失去计算依据，这是最常见的 PromQL 写错点（第 5 节会再点名）。[^4][^7]

### 3.5 存储与高可用：TSDB 块 / 联邦 / Thanos

Prometheus 自带 **TSDB**，按"块（block）"组织：每 2 小时的数据落成一个不可变块，块内按 series 索引；最近的数据先存内存 + WAL（Write-Ahead Log，预写日志），崩溃后从 WAL 回放。这样设计的好处是**块只写一次、不可变、可压缩、可删除**——查询和删除都按块为单位，存储天然支持按时间切片。[^8]

```
时间轴上：内存(WAL + head) ─┐
                           ├─▶ 每 2h 落盘一个 block（不可变）
                    block1 │ block2 │ block3 ...
                    09:00  │ 09:02  │ 09:04 ...   ← 每个 block 自带索引与元数据
```

*图 1-3：TSDB 的 2h 块结构——块不可变，崩溃由 WAL 回放兜底*

单实例的局限在于：**Prometheus 不原生支持"多实例写同一个库"**——每个实例是独立的数据孤岛。解决有两级路径：

| 方案 | 思路 | 适用 |
|---|---|---|
| **联邦（federation）** | 上层 Prometheus 通过 `/federate` 拉下层聚合结果 | 多机房/多集群汇总，指标数少 |
| **Thanos** | sidecar 把块上传对象存储，query/compact 做全局查询与压缩 | 长期存储、跨集群统一查询、高可用 |

Thanos 的思路是"**块不可变 + 对象存储冷热分层**"：sidecar 上传所有块到 S3/OSS，`query` 合并全局查询，`compact` 做块降采样与清理，`receive` 支持 remote write 写入。理解要点：联邦是"查询时拉聚合"，Thanos 是"存储共享 + 查询合并"，前者省存储、后者解决长期保留与统一视图——07-ai平台运维 做 AI 平台监控多集群时两者都会遇到。[^9]

## 4. 实战命令 / 配置文件

本章 node_exporter 指标已在本环境（node_exporter 1.8.2）实测抓取验证；Prometheus 本体与 PromQL 求值基于官方文档标准写法，需在部署环境验证。

```bash
# 本机实测：起一个 node_exporter，暴露 9100/metrics
node_exporter --web.listen-address=:9100 &
curl -s localhost:9100/metrics | head                      # 标准 Prometheus 文本格式
curl -s localhost:9100/metrics | grep -E '^node_cpu_seconds_total|^node_load1'

# 实测看到的真实指标（本环境抓取）：
# node_cpu_seconds_total{cpu="0",mode="idle"} 5.77814453e+06   ← counter，累计秒数
# node_memory_MemAvailable_bytes 7.14612736e+09                ← gauge，可回收内存
# node_load1 0.87                                              ← gauge，1 分钟平均负载
# node_time_seconds 1.79100921907761e+09                       ← gauge，当前 Unix 时间戳
```

**Prometheus 主配置 `/etc/prometheus/prometheus.yml`**（标准写法）：

```yaml
global:
  scrape_interval: 15s        # 全局抓取间隔
  evaluation_interval: 15s    # 规则（含告警规则）求值间隔

rule_files:
  - /etc/prometheus/rules/*.yml   # 告警规则文件（第 4 章展开）

scrape_configs:
  - job_name: node              # 一 job = 一组同类目标
    static_configs:
      - targets: ['localhost:9100']   # 也可用 dns_sd/kubernetes_sd 自动发现
  - job_name: app
    static_configs:
      - targets: ['app1:8080', 'app2:8080']
```

**PromQL 常用查询**（在本机 node_exporter 上可验证的写法；Prometheus 本体需部署环境）：

```
# CPU 使用率（%）
100 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) by (instance) * 100

# 可用内存不足预警
node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes < 0.1

# QPS 异常突增
sum(rate(http_requests_total[5m])) by (method)

# 磁盘 4 小时后被预测写满（predict_linear：对序列做线性外推）
predict_linear(node_filesystem_avail_bytes{mountpoint="/"}[1h], 4 * 3600) < 0

# 目标存活（up 是 Prometheus 自动生成的探活指标：1 上次抓取成功，0 失败）
up{job="node"} == 0
```

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 指标不涨/全为 0 | 忘了这是 counter，直接看绝对值 | 用 `rate`/`irate` 算速率；理解 counter 语义 |
| 查询很慢/内存暴涨 | **高基数（high cardinality）**：标签维度爆炸 | 限制 label 取值数（如 url、userid 不能做标签，用 histogram）；`sum` 聚合兜底 |
| P99 永远不对 | `histogram_quantile` 里 `by (le)` 丢了 `le` | 保留 `le` 标签再算 |
| 目标时有时无 | 抓取超时（默认 10s）或 DNS 飘 | 调 `scrape_timeout`；`up` 看成功率 |
| 重启后历史还在但趋势变平 | expo 采集间隔不一致，rate 窗口里样本稀疏 | 采集间隔与 `[5m]` 窗口匹配（15s 间隔下 5m=20 个点） |
| TSDB 磁盘暴涨 | 高基数指标持续写入 + 保留期过长 | 设 `--storage.tsdb.retention.time`；用 `tsdb` 工具查最高基数序列 |

**调优主线**：Prometheus 的一切性能问题几乎都通向**基数（cardinality）**——基数 = 序列数量 = 标签维度乘积。排查的第一步永远是"哪个 metric 生成了最多序列"，而不是盲目加内存。Exporter 侧可加 `relabel_configs` 丢弃无用标签（第 6 节提到思路），这是单实例优化的最有效杠杆。[^10]

> 💡 **常见坑**：把用户 ID、URL、容器名这类高变化值做成 label，会在一小时内把 TSDB 撑爆。**判断标准：这个值能作为"查询分组维度"吗？** 能，才做 label；只是"附带信息"，就放 gauge 值或丢弃。

## 6. 调试 / 排障流程

```
"指标不对 / 查不到 / 很慢"
  │
  ├─1. Prometheus UI → Status → Targets → 目标红了吗？
  │      red ──▶ up==0：抓取失败（端口/网络/超时）→ curl 目标 /metrics 验证
  ├─2. Graph 页手写一条最小查询：metric{label="x"} 有数据吗？
  │      无 ──▶ 打分记号/命名对不上 → grep exporter 输出确认真实 metric 名
  ├─3. 查询慢/TSDB 大 ──▶ 排查高基数：
  │      Status → TSDB Status → 看 head series 总数与最大基数 metric
  ├─4. 值不对（多为 counter）→ 是否直接用绝对值？→ 改 rate/irate
  ├─5. 告警没触发 ──▶ 检查 evaluation_interval 与 for（第 4 章）与 rule 语法
  └─6. 结论 → 修配置/relabel 降基数/调查询写法 → 用 `promtool check config` 校验
```

**常备工具**：`promtool check config prometheus.yml` 校验配置语法；`promtool check rules rules.yml` 校验规则。这两条命令在任何 Prometheus 安装里都自带，是"改完配置先过语法"的标准防线。[^6]

## 7. 面试题型库

1. 「Prometheus 为什么用 pull 而不是 push？」→ pull 易排障（up 即探活）、统一端口、采集端决定频率、易测试；批处理才用 Pushgateway 补充。
2. 「Counter 为什么不能直接看值？正确姿势是什么？」→ counter 单调递增、重启归零，绝对值无意义；用 `rate(metric[5m])` 求每秒速率。
3. 「四种指标类型的区别？为什么 Histogram 能跨实例聚合而 Summary 不能？」→ Counter 计数/Gauge 当前值/Histogram 客户端分桶服务端算分位/Summary 客户端算；Histogram 传原始桶可 `sum by (le)` 合并，Summary 传的是算好的分位数，合并无意义。
4. 「什么是基数？高基数有什么危害？」→ 基数 = 时间序列数 = metric 数 × label 组合数；基数爆炸拖垮 TSDB 与查询，label 必须只放可分组维度。
5. 「`histogram_quantile(0.99, sum(rate(..._bucket[5m])) by (le))` 各参数含义？为什么不能去掉 `by (le)`？」→ 0.99 目标分位、sum 合并多实例、rate 把桶计数变速率、by (le) 保留桶边界作为分位计算依据；去掉 le 无法插值计算。
6. 「单实例 Prometheus 的局限？联邦和 Thanos 分别解决什么？」→ 单实例是数据孤岛；联邦做查询时汇总聚合结果，Thanos 做存储共享 + 全局查询 + 长期保留。
7. （思考题·AI 平台）「DCGM 暴露的 GPU 利用率为 0-100 的 gauge，为什么 GPU 利用率直接可看而 CPU 利用率要 rate 计算？」→ GPU 利用率是"当前资源被用掉的百分比"（gauge 语义），CPU `node_cpu_seconds_total` 是累计秒数（counter 语义），必须先转速率再换算——理解指标类型决定查询写法。

## 8. 进一步阅读

- Prometheus 数据模型与指标类型：https://prometheus.io/docs/concepts/data_model/
- PromQL 查询基础（选择器/函数/聚合）：https://prometheus.io/docs/prometheus/latest/querying/basics/
- Prometheus 存储（TSDB 块与保留）：https://prometheus.io/docs/prometheus/latest/storage/
- 联邦：https://prometheus.io/docs/prometheus/latest/federation/
- Thanos 组件与架构：https://thanos.io/tip/thanos/design.md/
- node_exporter 可采集指标清单：https://github.com/prometheus/node_exporter

---

## 来源

[^1]: Prometheus 官方概念总览（指标/抓取/查询/告警四组件）：https://prometheus.io/docs/introduction/overview/
[^2]: Prometheus 数据模型官方文档（metric+labels 唯一定义序列；采样值）：https://prometheus.io/docs/concepts/data_model/
[^3]: Prometheus 指标类型官方文档（Counter/Gauge/Histogram/Summary 语义）：https://prometheus.io/docs/concepts/metric_types/
[^4]: PromQL 聚合与分位数（histogram_quantile 官方示例，含 sum by (le) 范式）：https://prometheus.io/docs/prometheus/latest/querying/functions/#histogram_quantile
[^5]: Prometheus 抓取机制与 exporter/Pushgateway 设计（pull 优先、push 例外）：https://prometheus.io/docs/prometheus/latest/configuration/configuration/
[^6]: promtool 官方文档（check config / check rules）：https://prometheus.io/docs/prometheus/latest/command-line/promtool/
[^7]: PromQL 基础文档（选择器、rate/irate、聚合操作）：https://prometheus.io/docs/prometheus/latest/querying/basics/
[^8]: Prometheus 存储文档（2h block、WAL、retention）：https://prometheus.io/docs/prometheus/latest/storage/
[^9]: Thanos 设计文档（sidecar/query/compact/receive）与联邦文档：https://thanos.io/tip/thanos/design.md/ 、https://prometheus.io/docs/prometheus/latest/federation/
[^10]: Prometheus 基数额度博客与运维经验（高基数危害与排查）：https://www.robustperception.io/cardinality-is-key
[^11]: node_exporter 已采集指标清单（本环境实测验证 node_cpu_seconds_total 等）：https://github.com/prometheus/node_exporter

## 本章小结

**核心结论**（供后续章节引用）：
1. Prometheus 数据模型是"度量名 + 标签 → 时间序列"：标签是可查询维度，维度膨胀即基数爆炸——一切性能问题的根源。
2. 四种指标类型按数学语义划分：Counter 只能算速率（`rate`）、Gauge 直接看、Histogram 服务端算分位（可聚合）、Summary 客户端算分位（不可聚合）。
3. pull 采集是核心设计决策：易排障（`up` 即探活）、统一端口、采集端定节奏；Pushgateway 只服务于批处理作业。
4. `rate` 是 counter 的唯一正确读法、`histogram_quantile` 必须保留 `le` 标签——PromQL 的正确性来自你对指标类型的理解。
5. 单实例 Prometheus 是数据孤岛：联邦（查询时汇总）与 Thanos（存储共享 + 全局查询）是两级高可用路径。

**与持久理解的呼应**：本章承载 O16（能解释 Prometheus 数据模型/采集机制的原理与其运维含义）与 O2 的地基（PromQL 是第 4 章告警规则的语法基础）。呼应「U8：每个性能数字背后都有设计模型」——counter 要 rate、histogram 要 le、基数决定存储，都是"读懂了设计才能正确使用数据"；同时服务 B1「可观测性先于优化」：没有正确的指标获取层，后续所有优化决策都没有依据。

**自检清单**（对应当掌握的五件事）：
- [ ] 能写出一条完整的时间序列（metric + 标签 + 采样），并解释标签与基数的关系 → 自测：面试题 4
- [ ] 能区分四种指标类型并说出 Counter 必须用 rate 的理由 → 自测：面试题 2、3
- [ ] 能解释 pull 设计的四个收益与 Pushgateway 的适用场景 → 自测：面试题 1
- [ ] 能写出 CPU 使用率、P99 延迟两条 PromQL 并解释每一步 → 自测：面试题 5
- [ ] 能说出联邦与 Thanos 各自的适用场景 → 自测：面试题 6

**下一章预告**：指标回答"系统现在多少"（秒级、可计算），但它回答不了"刚才发生了什么、为什么"——下一章讲日志体系：采集/存储/检索/轮转的完整生命周期，以及 ELK 与 Loki 两种设计路线为什么不同。