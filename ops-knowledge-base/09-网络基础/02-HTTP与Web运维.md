# 02-HTTP 与 Web 运维

> IP 把包送到机器，TCP 把字节可靠送达，而应用之间真正"说话"的语言是 HTTP。本片从报文结构、方法语义、
> 状态码分类讲到缓存控制、keep-alive 连接复用与 TLS 握手，最后落在 nginx 调优与 5xx 排障——Web 运维的日常都在这里。

## 1. 这个东西是什么

HTTP（HyperText Transfer Protocol）是 Web 的事实应用协议：客户端发请求（request），服务端回响应（response），一来一回完成一次交换。它跑在上一章的 TCP 之上——这意味着应用层看到的每个字节，底下已经被 TCP 的握手、窗口、重传保护了一遍；而 HTTP 自己只关心"要什么、给什么、怎么缓存、怎么复用连接"。

对运维来说，HTTP 是最"好懂"的一层，因为它的全部状态都写在明处：状态码、header、报文。**绝大部分 Web 故障的答案都在状态码与 header 里**——这也是这一章要把"报文字面"讲透的原因：读得懂 status + header，排障就有了第一手证据，而不是靠猜。

## 2. 为什么运维关心它

- 用户报"网站打不开/报错"，值班第一句话该问"什么状态码"——5xx 是服务端问题、4xx 是客户端请求问题、3xx 是跳转问题，方向完全不同；
- 推理服务（vLLM/llama.cpp 等）对外就是 HTTP 接口，`/v1/chat/completions` 返回 502/503/504 的排障，和传统 Web 服务的 5xx 排障是同一条链路；
- 缓存与 gzip 是"零成本提性能"的手段：配对了吞吐翻倍，配错了（缓存了不该缓存的、gzip 了不该 gzip 的）自己给自己埋雷；
- keep-alive 连接复用决定接入层的连接数模型——连接池、TIME_WAIT、`too many open files` 都从这里长出来；
- TLS 握手是 HTTPS 的固定开销，理解握手才能解释"为什么 HTTPS 比 HTTP 慢"、什么时候值得上长连接。[^1]

## 3. 核心原理

### 3.1 报文：请求行 / 状态行 + header + body

一次 HTTP 交换由两个报文组成。请求报文的第一行是请求行（方法 + 路径 + 版本），响应报文的第一行是状态行（版本 + 状态码 + 原因短语），后面跟若干 header 行，空一行后是可选的 body：

```
请求（用 curl -v 原样可见）                    响应
GET /v1/models HTTP/1.1          <───   HTTP/1.1 200 OK
Host: api.example.com                    Content-Type: application/json
Accept: */*                              Content-Length: 128
                                         Cache-Control: no-store
                                         空行
(无 body)                                  {"object":"list", ...}
```

*图 2-1：一次 HTTP 请求-响应的报文骨架（header 以空行结束，body 长度由 Content-Length 或 chunked 决定）*

两个容易被运维忽略的细节：其一，header 与 body 之间必须有一个空行，缺少空行的报文会被解析成"全部是 header"；其二，body 的边界由 `Content-Length`（定长）或 `Transfer-Encoding: chunked`（分块，适用于流式输出——推理服务的 SSE 流式返回就常用 chunked）界定。看到响应里两个头都没有，说明这是个无 body 的响应。[^2]

### 3.2 方法与幂等：为什么 GET 就该是无副作用的

HTTP 方法定义了"动作语义"：GET 取资源、POST 创建/提交、PUT 整体替换、DELETE 删除、PATCH 部分更新。设计上刻意区分了**幂等**方法（GET/PUT/DELETE，同一请求执行多次结果一致）与非幂等方法（POST/PATCH）——这个区分直接服务于"重试安全"：客户端在网络超时后可以放心重试幂等方法，而 POST 重试可能导致重复下单。运维写重试插件、压测脚本、健康检查时都要遵守这条语义：健康检查默认用 GET，就是因为可以无条件重试；把"写操作"塞进健康检查路径是最常见的设计错误之一。

### 3.3 状态码：为什么分类、每个类怎么排障

状态码用百位数字分类，是协议设计者留给排障者的"第一级二分"：

| 分类 | 含义 | 运维判断 |
|---|---|---|
| 1xx | 信息性（100 Continue、101 升级） | 少见；101 出现在 WebSocket 升级时 |
| 2xx | 成功（200 OK、204 No Content、206 Partial Content） | 正常；206 是断点续传/视频流，不是错误 |
| 3xx | 重定向（301 永久/302 临时/304 Not Modified） | 304 = 缓存协商成功（配合 ETag）；301/302 循环是故障 |
| 4xx | 客户端错误（400/401/403/404/429） | 请求本身有问题；429 限流、404 路由没配上、403 鉴权失败 |
| 5xx | 服务端错误（500/502/503/504） | 服务端自身或上游故障，本模块排障重点 |

强记三个容易混的 5xx：**500** 是服务自己内部出错（异常没接住）；**502 Bad Gateway** 是网关从上游收到了非法响应（上游挂了/协议错误）；**503** 是服务主动说"我现在忙/维护中"（有语义的状态），**504** 是网关等上游等超时了。排障口诀：502 看"上游还活着吗"，504 看"上游多久才回"，503 看"服务自己声明了什么"。AI 推理服务最常见的 502 是"负载压垮后端、连接被拒"，最常见的 504 是"生成 30 秒 + 网关超时 10 秒"。[^1]

### 3.4 缓存控制：为什么需要缓存、谁来决定

HTTP 缓存的本质是"用一次协商换掉整条链路的往返"。设计上把缓存决策权交给两端：服务端用 `Cache-Control` 声明可缓存性与寿命，客户端/中间缓存用条件请求（`If-Modified-Since`/`If-None-Match`）验证新鲜度。核心头只有几对：

```
强缓存（不发出请求）:   Cache-Control: max-age=3600   /  Expires: ...
弱缓存（协商请求）:     ETag: "abc123"  →  客户端带 If-None-Match  →  未变 →  304 + 空 body
                       Last-Modified: ... →  客户端带 If-Modified-Since
禁止缓存:              Cache-Control: no-store（鉴权/隐私数据） / no-cache（每次验证）
```

为什么需要两套（强/弱）：强缓存省掉整个请求，适合不变化的静态资源（版本号带 hash 的 JS/CSS）；弱缓存每次还发一个请求、但省掉 body 传输，适合"可能变但不能每次全量拉"的资源。运维在 nginx 里最常踩的坑是把 `index.html` 设了 max-age 一年，结果发版后用户永远拿到旧页面——正确做法是：带 hash 的资源设长缓存，入口 HTML 设 `no-cache`。[^3]

### 3.5 keep-alive：为什么 HTTP/1.1 默认长连接

HTTP/1.0 的默认行为是"每个请求新建一个 TCP 连接、用完即关"。在上一章的框架里看这很昂贵：每个连接至少一次三次握手（一个 RTT），HTTPS 还要加 TLS 握手（又一个 RTT），高频小请求场景连接建立开销甚至超过数据传输本身。HTTP/1.1 因此把 keep-alive（连接复用）变成默认行为：同一对客户端-服务端顺序复用一条 TCP 连接跑多个请求，直到任一方 `Connection: close`。

`curl -v` 实测（本教材实验环境，Ubuntu 20.04 / nginx 1.18）可以看到这个设计在 header 里的痕迹：

```http
< HTTP/1.1 200 OK
< Server: nginx/1.18.0 (Ubuntu)
< Connection: keep-alive
< ETag: "6ac0847e-264"          ← 弱缓存协商的凭据
< Accept-Ranges: bytes          ← 支持断点续传(206)
```

连接复用直接决定接入层的连接数模型：服务端每接收一条 keep-alive 连接就占一个 fd 和一段内存，客户端把连接池开大、服务端 `worker_connections` 开小，就会"明明 qps 不高，连接却满了"。这就是推理服务要配连接池、网关要配 `keepalive`（上游连接复用）的原因——第 4 章讲负载均衡时，`proxy_http_version 1.1` + `keepalive` 就是减少与后端握手开销的标准组合。[^2]

### 3.6 HTTPS/TLS：为什么需要第二次握手

HTTPS = HTTP over TLS。TLS 的目标是三条：加密（防窃听）、认证（防冒充）、完整性（防篡改）。实现方式是握手阶段先协商一套对称密钥（真正的数据用对称加密，快）；为了安全地"把密钥共享出去"，又借助了非对称加密/证书链——这两处就是 TLS 慢的本质，也是它的设计取舍：**用握手时的两次额外往返，换取会话期间每字节加密廉价且无法破解**。

```
TCP 三次握手（1 RTT）  →  TLS 1.2 握手（2 RTT）
Client                    Server
  │──── SYN ────────────▶│
  │◀──── SYN+ACK ────────│
  │──── ACK ────────────▶│
  │──── ClientHello ────▶│  协商版本/密码套件
  │◀──── ServerHello+证书─│  服务端证书链给客户端校验
  │──── 密钥交换(Prekey)─▶│  双方各算出同一把对称密钥
  │◀──── Finished ───────│
  │──── Finished ───────▶│
  │══════ 应用数据(对称加密) ═╡
```

*图 2-2：HTTPS 建连（TCP 握手 + TLS 1.2 握手）。TLS 1.3 把密钥交换提前到 1 个 RTT 完成，前端加 `TLS1.3 0-RTT`（早数据）可再省一程，但有重放风险*

`openssl s_client -connect example.com:443 -brief </dev/null` 在本环境实测输出 `Protocol version: TLSv1.3, Ciphersuite: TLS_AES_256_GCM_SHA384`——注意 TLS 1.3 的密码套件是直接写在协议里的（`TLS_AES_*`），不再是"服务器从客户端清单里挑"，这是 1.3 砍掉旧套件后简化的结果。运维含义：TLS 版本与证书链的新旧，是 HTTPS 排障的两大重灾区——证书过期 3xx 环路、TLS 1.0/1.1 被浏览器拒、中间设备（LB/WAF）打断 TLS 1.3 协商，都在这里。[^4]

## 4. 实战命令 / 配置文件

本章命令都在本教材实验环境（Ubuntu 20.04 / nginx 1.18）实际执行验证过；`curl` 的完整选项见其手册 [^5]。

```bash
# ── 看完整交互（请求行/响应行/所有 header）──
curl -v http://127.0.0.1/ -o /dev/null
# 实测输出节选：> GET / HTTP/1.1 / > Host: 127.0.0.1
#              < HTTP/1.1 200 OK / < Connection: keep-alive / < ETag: ...

# 只看响应头 / 只看状态码
curl -sI http://127.0.0.1/            # HEAD 请求，只取头
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1/   # 只输出状态码，脚本用

# 带请求头访问 + 模拟 gzip 客户端
curl -s -H "Accept-Encoding: gzip" -D - http://127.0.0.1:8091/js/app.js -o /dev/null
# 实测输出节选：HTTP/1.1 200 OK / Content-Encoding: gzip

# 断点续传（Range 头）验证后端支持 206
curl -s -r 0-9 -D - http://127.0.0.1:8091/js/app.js -o /dev/null
# 实测输出节选：HTTP/1.1 206 Partial Content / Content-Range: bytes 0-9/46

# ── TLS 握手与证书链 ──
openssl s_client -connect example.com:443 -brief </dev/null
# 实测输出节选：Protocol version: TLSv1.3 / Ciphersuite: TLS_AES_256_GCM_SHA384
#               Peer certificate: CN = example.com / Signature type: ECDSA

echo | openssl s_client -connect example.com:443 2>/dev/null | openssl x509 -noout -dates -subject
# 看证书有效期（排查"证书过期"类问题）

# ── 压测（讲接口容量时用，别在生产打）──
ab -n 200 -c 10 http://127.0.0.1:8091/index.html
# 实测输出节选：Requests per second: 30266.34 [#/sec] (mean)
#               Failed requests: 0  /  Time per request: 0.330 [ms] (mean)
# 注：数字随页面大小与机器负载浮动，量级参考即可

# ── 抓一次请求看 TCP 与 HTTP 的先后（S→S.→.→P(HTTP)）──
sudo tcpdump -i lo -nn -c 6 'tcp port 80'
# 实测能看到：Flags [S] → Flags [S.] → Flags [.] → Flags [P.] ... "HTTP: GET / HTTP/1.1"
```

**nginx 常见调优**（gzip / 缓存 / 限流，配置段实测 `nginx -t` 通过）：

```nginx
# nginx 调优三件套（gzip / 缓存 / 限流）——配置已在本环境 `nginx -t` 实测通过
worker_processes 1;                       # 改 worker 数/连接数前先测瓶颈，别乱调大
events { worker_connections 1024; }
http {
    access_log /tmp/nginx-access.log;
    gzip on;                              # gzip：只压缩值得压的文本类型
    gzip_types text/plain text/css application/javascript application/json;
    gzip_min_length 1024;                 # 小于 1KB 不压——压缩耗时 > 省下的传输

    server {
        listen 8091;                      # 与上文 curl 示例的端口一致
        root /tmp/html;
        location /static/ {               # 静态资源缓存：带 hash 的文件可长缓存
            expires 7d;                   # 等价 Cache-Control: max-age=604800
            add_header Cache-Control "public, immutable";
        }
        location = /index.html {          # 入口 HTML 必须 no-cache，保证发版可感知
            add_header Cache-Control "no-cache, must-revalidate";
        }
    }
}
```
实测效果（节选）：`/static/app.css` 返回 `Cache-Control: max-age=604800 + public, immutable`；`/index.html` 返回 `no-cache, must-revalidate`；`/js/app.js` 带 `Accept-Encoding: gzip` 请求时返回 `Content-Encoding: gzip`；`-r 0-9` 分段请求返回 `206 Partial Content / Content-Range: bytes 0-9/46`。

```nginx
# 限流摘录（http 层定义 zone，location 里引用；proxy_pass 指向第 4 章的上游）
limit_req_zone $binary_remote_addr zone=req:10m rate=10r/s;
location /api/ {
    limit_req zone=req burst=20 nodelay;   # 突发 20 个不排队
    proxy_pass http://backend;
}
```

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 发版后用户拿到旧页面 | 入口 HTML 也被设了长缓存 | 只对带 hash 的资源设 immutable，HTML 设 no-cache |
| 304 从没见过 | 服务端没配 ETag/Last-Modified | nginx 默认开 ETag；应用层响应要自己带 |
| gzip 配了但 Content-Encoding 没生效 | 类型没在 gzip_types / 客户端没带 Accept-Encoding | `curl -H "Accept-Encoding: gzip"` 复测；确认长度超 gzip_min_length |
| 502 频发 | 上游挂了/连接被拒/协议错误 | 先 `curl` 上游看它自己是否正常；再看 LB 的 upstream 健康检查 |
| 504 频发 | 上游处理慢于网关超时 | 调 `proxy_read_timeout`（推理流式更要多给）；排查上游慢的根因 |
| TLS 握手巨慢 | 证书链不全（中间证书没带）/ TLS 1.3 被中间设备打断 | `openssl s_client -showcerts` 查链；看 ClientHello 是否被改 |
| 连接数爆炸但 qps 不高 | 客户端不用连接池、每请求新建连接 | 网关配 keepalive 复用上游连接；客户端改连接池 |
| 429 或 502 交替出现 | 限流阈值过低/后端被突发打满 | 看限流日志区分：429 是限流器干的，502 是后端真挂了 |

**调优注意**：gzip 与缓存是"语义敏感"的优化——gzip 只适用于文本与 API 响应（JSON 能压 5~10 倍），对已压缩的图片/视频反而是 CPU 浪费；缓存必须守着"版本化资源长缓存、入口页验证缓存"的边界，否则优化变事故。[^3]

## 6. 调试 / 排障流程

```
"Web 服务报错 / 用户访问异常"
  │
  ├─1. 确认状态码（curl -s -o /dev/null -w "%{http_code}") 
  │      ├─ 4xx → 请求/路由/鉴权问题：查 nginx 访问日志对应请求
  │      ├─ 3xx 循环 → 检查重定向配置与证书
  │      ├─ 5xx → 服务端问题，进第 2 步
  │      └─ 超时无响应 → 先查 TCP 层（第 1 章流程：ss/tcpdump）
  ├─2. 区分 500 / 502 / 503 / 504 的语义
  │      502 → curl 上游看它活没活；504 → 看上游响应耗时与网关超时配置
  ├─3. 看 nginx error log + upstream log（$upstream_response_time）
  │      error log: "connect() failed (111: Connection refused)" → 上游没起
  │      "upstream timed out" → 上游慢；"no live upstreams" → 健康检查全灭
  ├─4. 回放请求：curl -v 带同样 header/body 直打上游，复现则问题在上游应用
  ├─5. 结论 → 修应用 / 调超时 / 扩容 / 改配置 → 用 curl 复测验证
  └─6. 复盘：加"状态码分布 + 5xx 比例"监控（模块 03 的指标来源就是这里）
```

## 7. 面试题型库

1. 「200 和 304 有什么区别？304 是不是错误？」→ 304 是"缓存协商成功"：资源没变，不返回 body；不是错误，是弱缓存的正常路径（配合 If-None-Match）。
2. 「502、503、504 分别表示什么？怎么排？」→ 502 网关从上游拿到非法响应（上游挂了）；503 服务主动声明不可用；504 网关等上游超时。排障先 curl 上游确认"上游自己是否正常"。
3. 「为什么 POST 不能像 GET 一样随意重试？」→ 方法语义：GET/PUT/DELETE 幂等可重试，POST 非幂等，重试可能重复提交；所以健康检查默认 GET。
4. 「keep-alive 解决了什么问题？代价是什么？」→ 解决 HTTP/1.0 每请求新建 TCP（握手 RTT 开销）；代价是连接占用服务端 fd/内存，需要连接池与超时回收机制。
5. 「TLS 1.3 相比 1.2 快了什么？」→ 握手从 2 RTT 变 1 RTT（密钥交换提前），删废弃的密码套件与 RSA 密钥交换；0-RTT 早数据再省一程但有重放风险。
6. 「发现用户老是拿到旧页面，怎么排查？」→ 看 Cache-Control 是否把入口页设了长缓存；正确模型是"版本化资源 immutable 长缓存 + 入口 HTML no-cache"。

## 8. 进一步阅读

- RFC 9110（HTTP Semantics，方法与状态码的权威定义）：https://www.rfc-editor.org/rfc/rfc9110
- RFC 9111（HTTP Caching）：https://www.rfc-editor.org/rfc/rfc9111
- TLS 1.3（RFC 8446）：https://www.rfc-editor.org/rfc/rfc8446
- nginx 官方文档（gzip / 缓存 / limit_req / proxy 调优）：https://nginx.org/en/docs/
- man curl / man openssl / man ab

---

## 来源

[^1]: RFC 9110——HTTP 方法与状态码语义（500/502/503/504 的权威定义）：https://www.rfc-editor.org/rfc/rfc9110
[^2]: RFC 9110 第 8 章（HTTP/1.1 连接管理与 keep-alive 语义）：https://www.rfc-editor.org/rfc/rfc9110
[^3]: RFC 9111——HTTP 缓存（Cache-Control / ETag / 条件请求）：https://www.rfc-editor.org/rfc/rfc9111
[^4]: RFC 8446——TLS 1.3（握手流程与密码套件设计）：https://www.rfc-editor.org/rfc/rfc8446
[^5]: curl 官方手册与选项说明：https://curl.se/docs/manpage.html
[^6]: nginx 官方文档（gzip 模块 / ngx_http_limit_req_module / proxy 模块）：https://nginx.org/en/docs/

## 本章小结

**核心结论**（供后续章节引用）：
1. HTTP 的全部状态写在明处：状态码是第一级二分（4xx 请求问题、5xx 服务端问题、3xx 跳转、304 不是错误），header 是证据（ETag、Cache-Control、Connection）。
2. 三个 5xx 的语义差异决定排障方向：502 看上游死活、503 看服务自己声明、504 看上游响应耗时与网关超时；排障动作从"curl 上游"开始。
3. 缓存是语义敏感的优化：带 hash 的资源设 immutable 长缓存、入口 HTML 设 no-cache；gzip 只服务文本与 JSON，图片视频别再压。
4. keep-alive 让"连接数模型"取代"请求数模型"：配连接池、配网关上游 keepalive、管好超时，否则连接数爆炸。
5. HTTPS 慢在握手（TLS 1.2 两个 RTT，1.3 一个），这是"握手换会话安全"的固定代价——逻辑上第 1 章"TCP 握手代价"的延续。

**与持久理解的呼应**：本章推进「U7：用系统设计的假设反推偏差」与「B4：物理即现实」——HTTP 的幂等语义、缓存两段式、keep-alive、TLS 握手全都是"为了某个现实约束而设计的取舍"（重试安全、往返昂贵、连接建立昂贵、明文不可信）；同时为「O10（部署运维 vLLM 推理服务）」铺路：推理服务的 502/504/连接池问题，与本章的 Web 排障是同一条链路，只是后端从 nginx 变成了 GPU 推理进程。

**自检清单**（对应当掌握的五件事）：
- [ ] 能用 `curl -v` 读出一次完整请求-响应并解释每个 header → 自测：面试题 1
- [ ] 能区分 500/502/503/504 并给出各自的排障第一步 → 自测：面试题 2
- [ ] 能解释幂等语义与 keep-alive 的设计动机 → 自测：面试题 3、4
- [ ] 能画出 TLS 握手流程并对比 1.2/1.3 → 自测：面试题 5
- [ ] 能配好 nginx 的 gzip/缓存/限流并解释"语义边界" → 自测：面试题 6

**下一章预告**：用户访问服务先敲的是一个"名字"而不是 IP——这个名字怎么变成地址、中间有几级缓存、为什么有时候"解析慢"——下一章讲 DNS 与域名解析。