# 06-API 网关

> 承接第 04 章"负载均衡与反向代理"：反向代理解决"同一个服务的多个实例怎么分流"，
> API 网关解决"几十上百个 API 怎么统一管"——鉴权、限流、协议转换、可观测、灰度都在这一层。
> 本章还覆盖 AI 时代的新物种：**LLM 网关**（按 token 限流、多模型路由）。

## 1. 这个东西是什么

API 网关（API Gateway）是位于客户端与后端服务之间的**统一入口**：所有 API 请求先到网关，由它完成鉴权、限流、路由、协议转换、日志埋点，再转发给后端。[^1]

它与反向代理/负载均衡的区别（一句话）：**反向代理是"到一个服务的多实例"，API 网关是"到多个服务的统一门面"**。

```
客户端 ──> API 网关 ──┬──> 用户服务
         （统一入口）  ├──> 订单服务
                      ├──> 支付服务
                      └──> LLM 推理服务
```

网关在这一层集中做 7 件事：**路由、鉴权、限流、熔断、协议转换、可观测、灰度**。[^1][^2]

## 2. 为什么运维关心它

- **它是所有流量的必经点**：网关挂了，全站挂——它是 SLO 里"可用性"最关键的单点（必须多副本 + 反亲和）；
- **限流/熔断在这里兜底**：上游服务被打挂前，网关是最后一道闸门；
- **它是可观测的黄金位置**：全站请求数、延迟分布、错误率、状态码分布，在网关采集最全（一次埋点覆盖所有服务）；
- **变更风险集中在此**：路由规则/插件配置一次改错，影响所有 API——必须灰度发布；
- **AI 时代新增**：LLM 网关要管"按 token 计费与限流""多模型路由与降级"，是 AI 平台成本治理的阀门。

## 3. 核心原理

### 3.1 七项核心能力

| 能力 | 做什么 | 典型实现 |
|---|---|---|
| **路由** | 按 path/host/header 匹配转发到不同后端 | 全部网关内置 |
| **鉴权** | API Key / JWT / OAuth2 / mTLS | 插件（key-auth/jwt-auth/oauth） |
| **限流** | 按 QPS/并发/用户/token 限制 | 令牌桶/漏桶/滑动窗口 |
| **熔断降级** | 后端异常时快速失败 + 返回兜底 | 熔断器（circuit breaker） |
| **协议转换** | HTTP↔gRPC、REST↔Dubbo、HTTP/1.1↔HTTP/2 | 部分网关支持 |
| **可观测** | 请求日志、指标、链路注入 | Prometheus/OTel 插件 |
| **灰度发布** | 按 header/权重引流到新版本 | weight/canary 插件 |

### 3.2 网关与反向代理的分工（别混淆）

| 维度 | 反向代理（nginx/haproxy） | API 网关（Kong/APISIX/Envoy） |
|---|---|---|
| 抽象单位 | 服务（一组实例） | API（一个逻辑接口） |
| 核心职责 | 负载均衡、TLS 终止 | 鉴权、限流、API 生命周期管理 |
| 配置粒度 | upstream/server/location | route/service/plugin |
| 扩展方式 | 改配置/Lua 模块 | 插件（动态加载、热更新） |
| 典型规模 | 单服务百级实例 | 多服务千级 API |

两者是**叠加关系**：真实架构常在网关后再放一层内部 LB。Cloud 的 API Gateway + 内部的 NLB/ALB 就是这种堆叠。[^1]

### 3.3 限流算法（面试高频）

```
令牌桶（Token Bucket）：匀速放令牌，攒够才能过 → 允许突发（主流选择）
漏桶（Leaky Bucket）：匀速漏出 → 严格平滑，不允许突发
滑动窗口（Sliding Window）：统计最近 N 秒请求数 → 精确但有内存开销
计数器（Fixed Window）：固定时间窗计数 → 实现最简单，边界有双倍突发问题
```

**限流维度**：按 IP / 按用户 / 按 API / 按 Consumer（网关的"消费者"抽象）。生产常用**多级限流**（全局 + 单用户），留一层冗余。[^2]

### 3.4 插件模型：网关的"设计心脏"

主流网关（Kong/APISIX）用**插件链**处理请求，每个插件负责一件事，按优先级顺序执行（鉴权类优先级通常高于限流类）：[^3]

```
请求 → [路由匹配] → [鉴权插件] → [限流插件] → [日志插件] → 后端
                    priority 高              priority 中          priority 低
```

**运维含义**：插件优先级配错会导致"没鉴权就限流"等逻辑漏洞；插件是热加载的（改配置即生效），但改错在生产是**即时生效的风险**——必须灰度。

### 3.5 AI 网关（LLM Gateway）：2024+ 的新物种

传统网关假设"请求成本相同"，而 LLM 请求成本差异巨大（一个 prompt 可能 100 token 也可能 10 万 token）。**LLM 网关**因此新增四类能力：[^4][^5]

| 能力 | 与传统网关的差异 |
|---|---|
| **按 token 限流** | 传统按请求数；LLM 按输入+输出 token 计费与限流 |
| **多模型路由** | 同一个 API 端点路由到 GPT/Claude/自托管 vLLM，按成本/延迟/可用性切换 |
| **降级与重试** | 主模型故障自动 fallback 到备用模型 |
| **成本核算** | 按 team/key 追踪 token 消耗与花费（评级/预算上限） |

**代表实现**：LiteLLM（OpenAI 兼容统一端点，100+ 供应商）、Envoy AI Gateway（K8s 原生）、Kong/APISIX 的 AI 插件，以及自建 vLLM 前置网关。[^4][^5]

**AI 平台衔接**：LLM 网关常与推理服务（vLLM/SGLang）配合——网关管"准入 + 计费 + 路由"，vLLM 管"批处理 + KV cache"（见 07 模块。注意：网关不参与推理计算，只做流量治理。

## 4. 实战命令 / 配置文件

### 4.1 nginx 作轻量网关（写配置）

```nginx
# /etc/nginx/conf.d/gateway.conf
upstream user_svc { server 10.0.0.11:8080; server 10.0.0.12:8080; }
upstream order_svc { server 10.0.0.21:8080; }

server {
    listen 443 ssl;
    server_name api.example.com;

    # 路由：按路径分发到不同后端
    location /api/user/  { proxy_pass http://user_svc/; }
    location /api/order/ { proxy_pass http://order_svc/; }

    # 限流：按 IP 每秒 10 个请求（漏桶）
    limit_req_zone  $binary_remote_addr zone=perip:10m rate=10r/s;
    limit_req       zone=perip burst=20 nodelay;

    # 鉴权（以校验网关透传的 header 为例）
    if ($http_x_api_key = "") { return 401; }
}
```

### 4.2 APISIX 路由于插件（声明式）

```yaml
# APISIX：一个 route + 两个插件（jwt-auth 鉴权 + limit-count 限流）
routes:
  - uri: /api/user/*
    upstream:
      type: roundrobin
      nodes: { "10.0.0.11:8080": 1, "10.0.0.12:8080": 1 }
    plugins:
      jwt-auth: {}                      # 鉴权（优先级高）
      limit-count:                      # 限流
        count: 1000
        time_window: 60
        key: remote_addr
```

### 4.3 常用排查命令

```bash
# 网关健康与上游状态（以 Kong 为例）
curl -s http://localhost:8001/status | jq        # Kong Admin API
curl -s http://localhost:9180/apisix/admin/routes -H "X-API-KEY: $KEY"   # APISIX Admin

# 看网关指标（Prometheus 端点）
curl -s http://gateway:9090/metrics | grep -E "nginx_http_requests|kong_http"

# 端到端验证限流是否生效（并发打 100 个，统计 429）
for i in $(seq 1 100); do curl -s -o /dev/null -w "%{http_code}\n" http://api.example.com/api/user/; done | sort | uniq -c
```

## 5. 常见坑 / 性能调优

| 坑 | 现象 | 处理 |
|---|---|---|
| **网关成单点** | 网关挂 = 全站挂 | 多副本 + Pod 反亲和 + 多 AZ；健康检查要探网关自身 |
| **插件顺序错** | 未鉴权就限流（可被绕过） | 核对插件优先级；鉴权类 priority 最高 |
| **限流维度单一** | 单 IP 限住了，换 IP 继续刷 | 多级限流（全局+用户+IP） |
| **超时链不一致** | 网关 30s 超时 < 后端 60s → 上游还在跑 | 网关超时 > 后端超时，全链路统一 |
| **502/504 定位难** | 不知是网关还是后端 | 先看网关日志（upstream 状态），再看后端 |
| **配置热更无审查** | 一次改错即时全站生效 | 配置走 GitOps + 灰度；测试环境先验证 |
| **LLM 网关按请求限流** | 一个 10 万 token 请求打爆预算 | 改用**按 token 限流** + 单请求 max token 上限 |

## 6. 调试 / 排障流程

```
请求异常（4xx/5xx/超时）
  │
  ├─1. 看网关访问日志：状态码、upstream_addr、upstream_status
  │      → upstream_status 有值 = 后端返回；无值 = 网关自身/连接失败
  ├─2. 4xx：鉴权失败(401)/限流(429)/路由未匹配(404)
  │      → 分别查插件配置、限流计数、路由规则
  ├─3. 5xx：502=后端不可达/协议错、504=后端超时、500=网关内部错误
  ├─4. 对比网关指标：QPS、p99 延迟、错误率是否突变
  └─5. 定位到层：网关 or 后端 or 网络（结合 09 模块的 L4/L7 排查）
```

## 7. 面试题型库

1. 「API 网关和负载均衡/反向代理的区别？」→ 服务级分流 vs 多服务统一门面（见 §3.2 表）
2. 「限流有哪些算法？令牌桶和漏桶的区别？」→ 令牌桶允许突发、漏桶严格平滑（见 §3.3）
3. 「网关怎么保证高可用？」→ 多副本 + 反亲和 + 多 AZ + 自身健康检查
4. 「为什么插件有优先级？鉴权和限流的顺序？」→ 鉴权必须先于限流，否则未鉴权请求可消耗配额
5. 「LLM 网关和传统网关最大的不同？」→ 按 token（而非请求数）限流与计费、多模型路由降级（见 §3.5）
6. 「网关超时怎么设？」→ 网关 > 后端，全链路一致；否则上游空转浪费资源

## 8. 进一步阅读

- Apache APISIX 官方文档与开源网关对比：https://apisix.apache.org/learning-center/open-source-api-gateway-comparison/
- Kong Gateway 插件与鉴权文档：https://developer.konghq.com/gateway/
- Envoy 官方文档（作为网关/服务网格数据面）：https://www.envoyproxy.io/docs
- LiteLLM（LLM 网关）文档：https://docs.litellm.ai/
- nginx `limit_req`/`limit_conn` 官方文档：https://nginx.org/en/docs/http/ngx_http_limit_req_module.html

---

## 来源

[^1]: 本仓库 [`04-负载均衡与反向代理.md`](04-负载均衡与反向代理.md)（L4/L7 分工）；API 网关定义与核心功能（路由/鉴权/限流/可观测）：JavaGuide《API 网关详解》https://javaguide.cn/distributed-system/api-gateway.html
[^2]: 开源 API 网关对比（APISIX/Kong/Envoy/Traefik 的架构、扩展性、插件模型）：Apache APISIX 官方 https://apisix.apache.org/learning-center/open-source-api-gateway-comparison/
[^3]: 插件优先级与配置实践（"鉴权类 priority 高于限流类"）：APISIX 社区实践 https://www.apiseven.com/blog
[^4]: LLM 网关能力（按 token 限流、多模型路由、失败降级、成本核算）：LiteLLM AI Gateway https://docs.litellm.ai/docs/simple_proxy · Envoy AI Gateway 对比 https://odock.ai/compare/litellm-vs-envoy-ai-gateway/
[^5]: LLM 网关横向评测（2026）：https://www.getmaxim.ai/articles/top-5-llm-gateways-in-2026-a-production-ready-comparison/

## 本章小结

**核心结论**：
1. API 网关是**多服务的统一入口**，集中做路由/鉴权/限流/熔断/协议转换/可观测/灰度七件事；
2. 与反向代理的分工：反向代理是"一个服务的多实例分流"，网关是"多个服务的统一门面"——两者叠加而非替代；
3. 插件链是网关的设计心脏，**优先级决定顺序**（鉴权必须先于限流）；
4. 限流算法选令牌桶（允许突发，主流）；生产用**多级限流**留冗余；
5. **AI 网关（LLM 网关）** 是新物种：按 token 而非请求限流、多模型路由降级、成本核算——AI 平台成本治理的阀门。

**与持久理解的呼应**：本章推进了「U7：运维排障的本质是用系统设计的假设反推偏差」——理解"网关插件链的优先级假设"，才能解释"为什么被绕过了鉴权"；也呼应「B2：最小爆炸半径」——网关是全站关键单点，多副本+灰度是它的设计纪律。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 说清 API 网关与负载均衡/反向代理的区别 → 拿不准就重读 §3.2，自测：面试题第 1 题
- [ ] 会配一个网关路由 + 鉴权 + 限流（nginx 或 APISIX）→ 重读 §4，自测：面试题第 4 题
- [ ] 能讲清限流算法与 LLM 网关的特殊性 → 重读 §3.3/§3.5，自测：面试题第 2、5 题

**下一章预告**：网络基础模块到此完成——协议（TCP/IP/HTTP/DNS）、流量（负载均衡/网关）、性能（带宽/延迟）三块齐了；深入 GPU 集群网络见本模块的 [★ 专题-百卡到万卡](专题-GPU集群网络百卡到万卡.md)。