# 03-链路追踪-OTel-Jaeger

> 指标告诉你"系统慢了"，日志告诉你"这台机器发生了什么"，但一次用户请求要穿过 5 个服务、
> 3 个数据库、两次队列——慢在哪一跳？指标和日志都回答不了，链路追踪（Tracing）专门回答
> 这个问题。本章讲 Trace/Span 的树形模型、上下文如何在服务间传播、采样为什么是绕不开的
> 设计，以及 OpenTelemetry 如何把埋点标准化。学完你就能说出"为什么 Trace ID 要自动传播"
> 而不只是会配一个 Jaeger。

## 1. 这个东西是什么

链路追踪把**一次请求的生命周期**记录成一颗树：请求从入口（如 nginx/网关）出发，调用服务 A，A 调 B，B 查数据库，每个环节是一个 **Span**，同属一次请求的全部 Span 用同一个 **Trace ID** 串成 **Trace**。每个 Span 记录自己的开始时间、结束时间、父 Span、标签（如 HTTP 方法、状态码）。

```
一次 GET /order 的 Trace：
Trace ID: 4bf92f3577b34da6
├── Span: GET /order (网关)         耗时 250ms
│   ├── Span: GET /order (api)     耗时 180ms
│   │   ├── Span: SELECT order (db) 耗时 120ms
│   │   └── Span: GET /user (user) 耗时 50ms
│   └── Span: log write (logsvc)   耗时 20ms
```

*图 3-1：一次请求的 Trace 树——同一条 Trace ID 下的 Span 按调用关系挂成树*

关键组件：**SDK**（应用里埋点的库）、**Collector**（接收/加工/转发 Span）、**后端**（Jaeger/Tempo，存储与查询）。OpenTelemetry（OTel）是"埋点标准"——它统一了 SDK 的语言与协议（OTLP），Jaeger 是"后端实现"之一。理解分工：**OTel 管"怎么产生和传输"、Jaeger 管"怎么存和查"**。[^1]

## 2. 为什么运维关心它

- **分布式排障的主武器**：微服务/K8s 环境下"慢"是跨链路的，只有 Trace 能告诉你瓶颈在第几跳——这是"缩小范围"方法论在分布式形态下的落地（U1）；
- **容量与依赖管理**：Trace 能可视化服务依赖图、算每两个服务间的调用量与耗时——降本、评估架构改造影响面；
- **与日志/指标三合一**：trace_id 注入日志后，一次报错=日志+链路+指标三份证据对着看（3.4 节）；
- **AI 平台衔接**：推理服务（vLLM）的"一次生成"横跨预处理/模型推理/后处理/多机 NCCL 通信，链路追踪能看清每次请求在哪一段最耗时——07-ai平台运维 排查推理延迟会反复用；
- **协议设计常识**：理解 Trace ID 传播后，你读任何中间件的链路能力（nginx 的 `X-Request-Id`、K8s 的审计）都不是黑盒。

## 3. 核心原理

### 3.1 Trace/Span/父子关系：为什么要树而不是表

Span 之间用 **parent-child** 关系组织成树：一个新 Span 创建时记录"我的父是谁"（`parent_span_id`），首跳（入口）Span 没有父。父子的物理含义是**调用发起者与被调用者**——父 Span 的时段包住子 Span 的时段。这个树结构支撑了分布式排障最大的价值：**延迟分解**（一棵树上每层的耗时立刻可见）与**依赖推导**（树的深度方向就是调用方向）。

```
Span 字段最小集合（OTel 规范）：
span_id       唯一标识本 Span（8 字节）
trace_id      唯一标识整棵 Trace（16 字节）
parent_span_id  父 Span（首跳为空 ⇒ 树的根）
name/kind/status/start_time/end_time/attributes(标签)
```

设计要点：**树是"自带聚合"的**——从树顶到底部，任何一层都能 `sum(child.duration)` 得到该层耗时占比，这就是"延迟瀑布（waterfall）"图的数据基础。如果你想排查"P95 慢的请求都慢在哪个环节"，就是把这批树的某层 span 按耗时聚合——这解释了对同一种操作（如 `db.SELECT`）要稳定命名 span name 的原因（高基数坑见 5 节）。[^2]

### 3.2 上下文传播：为什么 Trace ID 必须自动在服务间传递

一次跨服务请求，服务 B 怎么知道"我属于哪个 Trace"？答案在**上下文传播（context propagation）**：入口 SDK 生成 trace_id+span_id，把它编码进**出站请求的 header**（HTTP 用 W3C 标准的 `traceparent` 头），对端 SDK 收到后解码、续接自己的子 Span，并继续向下游传。

```
客户端            service A                service B              service C
 ─────▶ traceparent 入栈(生成 trace_id)
        ├─ 调用 B: 带 traceparent 头 ────▶ 解码 → 续 span
        │                                  ├─ 调用 C: 带相同 traceparent ────▶ 解码续 span
        ◀─────────────── 响应 ─────────────┴────────────────────────────────────┘
        span 结束上报：整棵树在 Collector 按 trace_id 归并
```

*图 3-2：上下文传播——traceparent 头把 Trace ID 沿调用链逐跳传递，Collector 按 ID 归并成树*

为什么"自动传播"是设计核心？因为**显式传参会漏**：要么业务代码忘了带参数、要么中间件（HTTP 客户端库、消息队列）没透传。OTel 的解决是**把传播做进标准组件**：HTTP 客户端库、gRPC interceptor、消息生产者自动注入 `traceparent`/`baggage`，业务代码零改动。运维排障时"Trace 断在服务 A 之后"（见 6 节排障流程），几乎都是传播没打通的症状。[^3]

### 3.3 采样：为什么必须采样、有哪些策略

如果每个请求都全量上报，Span 数量 = QPS × 平均 Span 数，一天的 Span 量轻松上亿——存储与网络扛不住。**采样（sampling）= 只上报一部分请求的 Trace**，是链路系统的必选项而非可选项。三种采样策略的取舍：[^4]

| 策略 | 做法 | 优缺点 |
|---|---|---|
| **头部采样（head）** | 请求入口处按概率决定整个 Trace 采不采，随 `traceparent` 的 `sampled` 位传给下游 | 实现简单（SDK 默认）、开销小；坏处是**不知道后面会不会出错/变慢** |
| **尾部采样（tail）** | 各服务全量上报，Collector 端等 Trace 结束后按策略（如"含错误才保留"）决定存不存 | 能精准保留"错误/慢"的珍贵案发现场；代价是 Collector 要缓冲、成本高 |
| **概率采样 × 重点追采** | 主体用头部概率（如 1%），错误/慢请求强制全采 | 生产最常见组合：低概率保存储量，高价值事件不放过 |

设计眼光：头部采样是"入口赌一把"（便宜但有盲区），尾部采样是"看清楚再决定"（精准但贵）——生产按"成本-价值"组合，这就是"设计取舍"的实例。采样率怎么定：先看存储预算与单 Trace 平均 Span 数，反推可承受的 Span/秒，再定概率；对 99% 查询场景，1%-5% 的采样率通常已够看趋势。

### 3.4 与 Logs 关联：trace_id 注入为什么是"三支柱合一"的关键

指标/日志/链路三份数据分开看，各有盲区；**trace_id 是把它们焊在一起的铆钉**：应用打日志时把自己的 trace_id 写进日志字段（`trace_id=4bf92f35...`），日志平台就能按 trace_id 检索出"这次请求打印的所有日志"，链路平台也能反查"这个 Trace 对应的日志与指标"。OTel 的推荐实现是 **Logs 通过 Trace Context 自动关联**：SDK 提供 log appender 把当前 context 的 trace_id/span_id 附加到日志记录。

```
┌────────────┐   trace_id ──▶ 日志行 {trace_id=4bf92f35, msg="timeout"}
│ 一个请求     │
│ trace_id=   ├── trace_id ──▶ Trace 里搜到该 id → waterfall
│ 4bf92f35    │
│             └── trace_id ──▶ 指标（request_duration）也能对得上时间段
└────────────┘
```

*图 3-3：trace_id 把三支柱焊在一起——同一请求的日志/链路/指标都能对证*

排障范式从"翻日志猜"升级为"**从 Trace 定位到慢 Span → 同 trace_id 捞这条请求的日志 → 看关键指标**"，三分钟出结论。**这要求日志采集与链路必须都保留 trace_id 字段**——所以 ELK/Loki 的 pipeline 里加 trace_id 标签/字段，是可观测性体系合一的接线端子（接线在第 2 章第 4 节的 pipeline 上）。[^5]

### 3.5 Jaeger：链路后端怎么工作

Jaeger 是 CNCF 的分布式追踪后端，处理"收 Span、按 trace_id 归并、存、查"：

- 接收：原生 gRPC 线协议 + **OTLP**（OTel 官方协议）双入口，适配器等现代化部署普遍直接收 OTLP；
- 存储：可落 Elasticsearch、Cassandra、Badger 或对象存储（二进制的 gRPC 存储，生产常用 ES/对象存储）；
- 查询：UI 提供瀑布图（waterfall）、服务依赖图（service graph，从 Span 的 parent-child 推导调用关系）、按服务/操作/标签过滤、Trace 对比；
- 治理：`sampling strategies` 按服务下发采样率。

```
OTel SDK ──OTLP──▶ Jaeger Collector ──▶ 存储(ES/Cassandra/对象存储)
                              │
                              ▼
                        Jaeger Query + UI（瀑布图/依赖图/检索）
```

*图 3-4：Jaeger 链路后端——OTLP 接入 → Collector 归并 → 存储 → UI 查询*

理解这个链路后，排障入口很清楚：**UI → 选服务与时间段 → 看慢 Trace → 瀑布图上找耗时最长的 Span → 展开看标签（错误码/DB 语句）→ 同 trace_id 跳日志**——这就是第 6 节流程图的正式版。[^6]

## 4. 实战命令 / 配置文件

基于官方文档标准写法，需在部署环境验证（本环境未运行 Jaeger/OTel Collector）。环境变量与配置格式为当前 OTel 规范写法。

**1. 起一个 Jaeger all-in-one（本地实验最快路径）**：

```bash
docker run -d --name jaeger \
  -e COLLECTOR_OTLP_ENABLED=true \
  -p 16686:16686 -p 4317:4317 -p 4318:4318 \
  jaegertracing/all-in-one
# 验证：http://localhost:16686 打开 UI；4317/4318 是 OTLP gRPC/HTTP 接收口
```

**2. OTel Collector 配置**（算链路数据的标准装配：收 OTLP → 批处理 → 转发 Jaeger）：

```yaml
receivers:
  otlp:
    protocols:
      grpc:
      http:
processors:
  batch:          # 攒一批再发：降低网络 QPS 的最廉价开关
exporters:
  otlp:
    endpoint: jaeger:4317      # 转发给 Jaeger 的 OTLP gRPC 口
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp]
```

**3. 应用侧采样配置（头部采样，环境变量方式）**——`OTEL_TRACES_SAMPLER` 是 OTel SDK 标准变量：

```bash
export OTEL_SERVICE_NAME=order-api
export OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
export OTEL_TRACES_SAMPLER=traceidratio
export OTEL_TRACES_SAMPLER_ARG=0.01        # 1% 概率采样
```

**4. 日志注入 trace_id**（以 Promtail/Loki 场景为例：日志行里有 trace_id 就变成可检索字段；若应用用 OTel log appender，trace_id 自动附带）：

```bash
# 应用侧（伪代码，示意把当前 trace_id 打进日志字段）
logger.info("db timeout", extra={"trace_id": trace.get_current_span().get_span_context().trace_id})
```

**5. Jaeger UI 查询动作**：搜索页选 Service=order-api、Operation=GET /order、Limit=20、Lookback 选时间段 → 进 Trace Detail 看瀑布图 → 顶层时间 + 每层耗时占比 → 未选中 Span 的 Tags 里看 `http.status_code`、`db.statement`。**常用验证命令**：`curl -H 'traceparent: 00-4bf92f3577b34da6a32a557537163ab4-3243b6c93dc29835-01' http://app/api` 手动注入一条 trace 验证传播是否生效。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| Trace 断在服务 A 之后 | 服务 B 的 SDK/HTTP 客户端未启用传播，`traceparent` 被丢弃 | 确认 B 的 SDK 已注入且有 HTTP instrumentation；出站请求头里抓 `traceparent` |
| 每天存储暴涨 | 采样率未显式设置，默认全量 | 设 `OTEL_TRACES_SAMPLER=traceidratio`；未见慢/错再考虑尾部追采 |
| 查询慢 | Span 基数爆炸：Span 名带参数/URL 里带 ID | 固定 span name（如按 pattern 而非具体路径）；把 ID 放 attribute，不拼进 name |
| 瀑布图全是单层（没有父子链） | 开发环境手动传普通 header 而非 standard propagation | 用标准 `traceparent`/`baggage`；SDK 配置统一 propagation 格式 |
| 多语言服务 Trace 对不上 | 不同语言 SDK 版本/传播格式不一致 | 全链路统一 OTel（W3C tracecontext）；检查 Collector 版本兼容 |
| Collector 丢 Span | 队列/网络拥塞，`batch` 超时上传 | 观察 Collector 指标 `otelcol_receiver_accepted_spans` 与 `refused`；调缓冲与重试 |

**调优主线**：链路系统的成本与查询性能都收敛在"**Span 数量 × Span 基数**"上——先压采样率（数量）、再规范 span 命名与属性（基数），最后才谈 Collector 加内存。这与第 1 章 Prometheus 的"基数治一切"是同一套经济学。

> 💡 **常见坑**：Span 名不要写 `GET /order/12345`（请求路径带 ID），要写 `GET /order/{id}`（模板化路径）。前者每笔订单一个 Span 名，等于给链路库制造永无上限的基数膨胀；规范命名立省 90% 存储。

## 6. 调试 / 排障流程

```
"一次请求慢/错误，但不知道卡在哪"
  │
  ├─1. Jaeger UI → 按 service+时间段 搜 → 有没有这条 Trace？
  │      无 ──▶ 采样没采到（搜高概率/全量 window 再试）或根本没埋点/没上报
  ├─2. 有 Trace → 瀑布图最大那块 Span 是哪层？
  │      db 层 ▌▌▌▌▌▌▌ → 看 db.statement 标签 → 数据库侧排查
  │      外部依赖层  → 看 http.target/peer 标签 → 对方服务/网络
  ├─3. 瀑布图断链（该有的子 Span 没有）→ 服务间 propagation 断了吗？
  │      在断点服务出站抓 traceparent 头 → 确认中继 SDK 已注入
  ├─4. 有错但没查到 → error 是否被采样丢掉？→ 尾部追采/提高采样率重跑复现
  ├─5. 拿到 trace_id → 去日志平台捞同 id 的日志 → 三支柱对证
  └─6. 结论 → 修代码（加埋点/规范命名）/ 改传播 / 调采样 → 复验
```

## 7. 面试题型库

1. 「Trace 和 Span 的关系？为什么是一次树而不是一张表？」→ 一次请求=一个 Trace，每个调用环节=一个 Span，parent-child 组织成树；树自带延迟分解与依赖推导能力。
2. 「上下文传播是什么意思？为什么必须自动做？」→ 把 trace_id/span_id 编进出站请求的标准 header（traceparent），对端解码续接；显式传参必漏，自动传播进中间件才可靠——"Trace 断链"几乎都是传播没打通。
3. 「为什么必须采样？头部采样和尾部采样各自解决什么？」→ Span 量=QPS×每请求 Span 数，不采样存储爆炸；头部便宜有盲区、尾部精准但贵，生产组合是"头部概率 + 错误/慢追采"。
4. 「trace_id 怎么和日志关联？为什么这是三支柱合一的关键？」→ SDK 把当前 trace_id 附到日志字段，日志平台按 trace_id 检索即可拿到某次请求的全部日志——"Trace 定位→同一 id 捞日志→看指标"一条链。
5. 「OTel 和 Jaeger 的关系？」→ OTel 是埋点标准（SDK/OTLP 协议/传播规范），Jaeger 是后端实现（收集/归并/存储/UI）；接口是 OTLP。
6. 「Span 命名为什么不能带请求路径 ID？」→ 高基数：每个 ID 一种 Span 名撑爆存储与查询；用模板化命名（`GET /order/{id}`）+ 具体值放 attribute。

## 8. 进一步阅读

- OpenTelemetry 概念文档（Traces/Span/上下文传播）：https://opentelemetry.io/docs/concepts/signals/traces/
- W3C Trace Context 规范（traceparent 头）：https://www.w3.org/TR/trace-context/
- OTel 采样文档（head/tail sampling）：https://opentelemetry.io/docs/concepts/sampling/
- Jaeger 官方文档（架构/存储/UI/OTLP 接入）：https://www.jaegertracing.io/docs/
- OTel Collector 文档（receivers/processors/exporters/pipelines）：https://opentelemetry.io/docs/collector/
- 日志与链路关联（trace_id 注入日志的实践）：https://opentelemetry.io/docs/concepts/signals/logs/

---

## 来源

[^1]: OTel 官方概念——Trace/Span 与信号定义：https://opentelemetry.io/docs/concepts/signals/traces/
[^2]: W3C Trace Context 规范（span/trace ID、父子、sampled 位）：https://www.w3.org/TR/trace-context/
[^3]: OTel 传播与 Baggage 文档（自动注入 traceparent 到出站请求）：https://opentelemetry.io/docs/concepts/context-propagation/
[^4]: OTel 采样概念与需求文档（head/tail/概率采样取舍）：https://opentelemetry.io/docs/concepts/sampling/
[^5]: OTel Logs 文档（日志与 Trace Context 关联、trace_id 注入 log record）：https://opentelemetry.io/docs/concepts/signals/logs/
[^6]: Jaeger 官方架构文档（collector/query/UI/storage、OTLP 接入、service graph）：https://www.jaegertracing.io/docs/latest/architecture/
[^7]: OTel Collector 配置文档（receivers/processors/exporters 装配：otlp 接收、batch 处理）：https://opentelemetry.io/docs/collector/configuration/

## 本章小结

**核心结论**（供后续章节引用）：
1. Trace 是一次请求的生命周期树、Span 是树的节点，parent-child 结构自带"延迟分解和依赖推导"两大能力——这是分布式排障的第一视角。
2. 上下文传播（traceparent 自动注入出站请求）是链路可靠的前提，"Trace 断链"=传播断点；自动做而非显式传参是设计的必然。
3. 采样是必选项而非优化项：头部采样便宜有盲区，尾部采样精准但贵，生产组合是"头部概率 + 错/慢追采"。
4. trace_id 注入日志是把指标/日志/链路焊成一体的铆钉——排障范式"Trace 定位 → 同 id 捞日志 → 看指标"。
5. OTel 管"产生与传输"、Jaeger 管"存储与查询"，接口是 OTLP——标准协议让多语言埋点不再各自为政。

**与持久理解的呼应**：本章承载 O16（能解释 Trace/Span/传播/采样的机制原理与运维含义）与 O2（按 trace_id 检索的查询动作）。呼应「U7：用系统设计的假设反推偏差」——Trace 断链、Span 基数膨胀、采样盲区，都是"设计假设被打破"的当代故障形态（假设"所有中间件都会透传 header"、"Span 名稳定"、"低采样也够看"）；呼应 U1：链路追踪是"缩小范围"方法论在分布式形态下的器材化。

**自检清单**（对应当掌握的五件事）：
- [ ] 能画出一次跨 3 服务的 Trace 树并标出父子关系 → 自测：面试题 1
- [ ] 能解释 traceparent 传播流程，并定位"Trace 断链"排查方向 → 自测：面试题 2
- [ ] 能对比 head/tail 采样并给出生产采样方案 → 自测：面试题 3
- [ ] 能说明 trace_id 注入日志的链路与价值 → 自测：面试题 4
- [ ] 能写出 OTel Collector 的最小 traces pipeline 配置 → 自测：面试题 5、6

**下一章预告**：三支柱终于齐了——指标告诉你"坏到什么程度"，日志告诉你"发生了什么"，链路告诉你"坏在哪一跳"。但这三份数据的价值，只有变成"该被叫你起来的那种信号"才算落地——下一章讲告警体系：规则如何从 Inactive 走到 Firing、Alertmanager 怎么分流与抑制、以及告警如何与 SLO/错误预算联动、值班（oncall）流程怎么设计。