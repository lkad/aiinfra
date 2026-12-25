# 03-可观测性 · 模块导航

> SRE 三支柱模块：指标（Metrics）、日志（Logs）、链路（Traces），以及把它们变成"能预警体系"的告警设计。
> 排在学习路径第 4 位（01-linux基础 → 09-网络基础 → 02-容器编排 → 本模块）：
> 有了系统与网络基础，才有资格谈"怎么看系统"。

## 📄 文档清单

| # | 文档 | 核心内容 | 状态 |
|---|---|---|---|
| 01 | [指标体系-Prometheus](01-指标体系-Prometheus.md) | 数据模型/指标类型/采集设计/PromQL/高可用 | ⬜ |
| 02 | [日志体系-ELK-Loki](02-日志体系-ELK-Loki.md) | 采集/传输/存储/检索/成本、ELK vs Loki | ⬜ |
| 03 | [链路追踪-OTel-Jaeger](03-链路追踪-OTel-Jaeger.md) | Trace/Span/采样/上下文传播/与 Logs 关联 | ⬜ |
| 04 | [告警体系设计](04-告警体系设计.md) | 规则/分级/路由/防抖/与 SLO 联动/值班 | ⬜ |
| 05 | [监控设计方法论](05-监控设计方法论.md) | 从系统设计推导指标集（RED/USE/四黄金信号） | ⬜ |

## 📌 模块定位

- **衔接上游**：01-linux基础（Linux 可观测来源 /proc）、09-网络基础（HTTP 指标）、02-容器编排（K8s 指标：Prometheus 是事实标准）。
- **衔接下游**：04-sre方法论（SLO/告警联动）、07-ai平台运维（GPU/DCGM/NCCL 监控是 AI 模块核心）。
- **承载的目标**：O2（PromQL 与告警）、O14（从设计推导监控指标）、O16（机制原理）；呼应 B1（可观测性先于优化）、U8（性能数字背后的设计模型）。

## 🛠️ 实操建议

- 01 → 本机起一个 Prometheus（node_exporter）看真实指标、写几条 PromQL
- 02 → 起 Loki + promtail，配一条 pipeline 看标签检索
- 03 → 起 Jaeger + OTel demo app，看 Trace 树与采样
- 04 → 写告警规则 + Alertmanager 路由，模拟触发
- 05 → 给一个 nginx 服务做 RED/USE 指标推导练习

## 与 AI 平台的衔接

本模块的 Prometheus/DCGM 技能直接复用于 07-ai平台运维 的 GPU 监控（`DCGM_FI_DEV_GPU_UTIL` 等指标就是 Prometheus 格式）；第 5 章"从设计推导指标"的方法论将用于 AI 平台监控设计。