# 02-日志体系-ELK-Loki

> 指标回答"系统现在怎么样"（数字），日志回答"系统刚才发生了什么"（细节）。故障定位到
> 组件级别之后，几乎必然要翻日志确认"报了什么错、谁先报的"。本章讲日志的完整生命周期——
> 采集、传输、存储、检索、轮转——并对照 ELK 与 Loki 两条设计路线的取舍，回答"为什么 Loki
> 只索引标签不索引全文"这个核心设计问题。

## 1. 这个东西是什么

日志体系是"把分布在每台机器、每个容器里的文本日志，集中收集、存储、检索"的基础设施。它解决的问题是：几十台机器、上百个实例的事件记录散落在各处，排障时你不可能逐台 `ssh` 翻文件——你需要一个"全局日志仓库 + 快速检索"。

本章覆盖两条主流路线：

- **ELK 栈**：Filebeat（采集）→ Logstash（传输/加工）→ Elasticsearch（存储+全文索引）→ Kibana（检索/可视化）；
- **Loki 栈**：promtail（采集）→ Loki（仅索引标签 + 对象存储存 chunk）→ Grafana（检索）。

两条路线的差别不只是在组件名，而是**对"日志本质"的不同假设**——ELK 假设"我要全文检索任意内容"，Loki 假设"我只需按标签定位 + 事后翻原始内容"。这个分歧在 3.3 节展开。

## 2. 为什么运维关心它

- **故障现场**：应用报错、K8s 重建 Pod 前的日志、数据库连接断开，全在日志里——`kubectl logs` 只是单实例日志，全局日志平台才能跨实例对比时间线；
- **安全审计**：谁在什么时候干了什么（登录、提权、删除）——审计合规要求的证据链，06-安全合规会用到；
- **成本大头**：日志的数量级远超指标（一天几百 GB 很常见），存什么、存多久、索引多少直接决定账单——成本治理是日志运维的核心技能；
- **与 trace 关联**：日志里的 trace_id 能串起一条请求的全路径（第 3 章），日志平台是链路追踪落地后的第一落点；
- **AI 平台衔接**：GPU Xid 错误、NCCL 报错、vLLM 的 KV cache 告警，都是日志形态——AI 平台排障从日志体系开始。

## 3. 核心原理

### 3.1 日志生命周期：从产生到轮转的五环

```
产生的日志 ──▶ 采集 ──▶ 传输 ──▶ 存储 ──▶ 检索 ──▶ 轮转/删除
   app.log     agent       队列/网络   索引+对象    查询/导出    retention
```

*图 2-1：日志生命周期五环——每一环都可能成为断点*

每一环都是一个独立的设计点：[^1]

- **采集**：谁来读日志——直接读文件（Filebeat/promtail tail 文件）、读 stdout（K8s 里容器日志写 stdout，由 kubelet 落盘再被采集，docker/json-file 或 containerd 的 cri 格式）、读 syslog；
- **传输**：采集端与存储端之间怎么接力——Logstash 有 pipeline（input→filter→output），promtail 也有 pipeline（line 解析 → 加标签）——目标是"每一行日志到达仓库时，附带好你能检索的字段"；
- **存储**：决定成本与查询能力的核心——ES 全文索引 vs Loki 只索引标签（见 3.3）；
- **检索**：Kibana 的 KQL/Lucene 语法、Loki 的 LogQL；
- **轮转**：源头侧 logrotate 切割文件、仓库侧 retention 删旧数据——漏配轮转是采集端最常见的坑（见 5 节）。

### 3.2 ELK：全文索引路线的完整链路

**为什么要有 Logstash 这一跳？** Filebeat 负责"轻量采集"，Logstash 负责"加工"——解析 JSON、正则提取字段、脱敏、加时区。把加工从采集端和存储端拆出来，是为了让采集端保持轻（吃资源少、随业务部署）而加工逻辑集中管理。

```
┌────────────┐   ┌─────────────┐   ┌──────────────────┐   ┌────────┐
│ Filebeat   │──▶│ Logstash    │──▶│ Elasticsearch    │──▶│ Kibana  │
│ tail 文件/  │   │ filter:      │   │ 全文索引+聚合      │   │ 检索    │
│ 轻量采集    │   │ json/grok/   │   │ 副本分片           │   │ 可视化  │
│            │   │ mutate/date  │   │                  │   │        │
└────────────┘   └─────────────┘   └──────────────────┘   └────────┘
```

*图 2-2：ELK 栈链路——采集与加工分离，存储端做全文索引*

Elasticsearch 的存储模型是"**倒排索引（inverted index）+ 分片（shard）**"：日志文本被分词（分析器按语言规则切词），每个词指向包含它的文档——所以它能做"搜任意单词"的全文检索。代价是：索引体积通常是原始日志的 2-5 倍，处处建索引就是处处花钱。运维要点：**只为需要搜的字段建索引（mapping 里关掉不必要的 dynamic mapping），其余字段禁索引**，这是 ES 日志成本控制的第一杠杆。[^2]

### 3.3 Loki：为什么只索引标签不索引全文

Loki 的设计哲学与 ES 针锋相对：**日志内容本身是不可变的事实，没必要为它建全文索引——按标签找到对应的日志块，再在块里翻原文就够了**。于是：

```
Loki 存储模型：两块分离
┌────────────────────┐   ┌──────────────────────────┐
│ 索引（小）           │   │ chunk（大，对象存储）        │
│ 只存: 标签( app,    │   │ 原始日志行，按时间分块       │
│ instance, level )  │──▶│ 压缩后存 S3/OSS/GCS        │
│ + 起始/结束时间戳     │   │ 不建索引、不能搜词          │
└────────────────────┘   └──────────────────────────┘
   "查 {app="api"} 在 15:00-15:10 的日志"
   = 索引里找到 chunk 指针 → 从对象存储拉回 chunk → 在本地 grep
```

*图 2-3：Loki 的"索引小 + 原始 chunk 大"二分存储——只索引标签，内容按需拉回*

设计的收益：**索引体积极小（约等于标签量），存储走廉价对象存储，总体成本比 ES 低一个数量级**；LogQL 的 `|= "error"` 不是"全文索引查询"，而是"命中较小候选后对 chunk 内容做过滤"。代价：**没有分词式搜索**，高精度全文检索（如 ES 的相似度排序）做不了，且跨大时间范围的模糊过滤比 ES 慢（因为要先拉 chunk）。[^3]

这个"索引和内容分离"的设计，本质是**面向"运维排障"而非"搜索引擎"的取舍**——排障场景里你几乎总是先知道"哪个服务、哪个级别、哪段时间"（标签），再从可能性较窄的范围翻原文，全文索引的多数能力用不上。所以"设计决定成本"在这里体现得极其直观：

| 维度 | ELK（ES 全文索引） | Loki（标签索引） |
|---|---|---|
| 检索粒度 | 分词，可搜任意词 | 标签 + 行过滤（`\|=`、`\|~`） |
| 存储成本 | 索引膨胀 2-5 倍 | 原始 chunk 压缩 + 廉价对象存储 |
| 查询速度 | 全文快 | 命中窄范围快，宽范围需拉 chunk |
| 适用 | 合规/安全/业务搜索 | 运维排障（SRE 三支柱精神） |

### 3.4 轮转：logrotate 与"采集端必须知道文件被切了"

**轮转是采集链路上最隐蔽的断点**：应用每天/每 100MB 切一次日志文件（command.log → command.log.1 → command.log.2.gz），采集器如果不知道文件被替换，就停在旧 inode 上永远读不到新内容。

```
时间轴（小心 inode 不变、文件被截断的两种轮转）：
  copytruncate：复制+清空原文件 → inode 不变，采集器继续读（推荐给常驻 tail）
  create/rename：改名为 .1 再新建 → inode 变了，采集器靠 open 的文件句柄跟到旧文件
```

*图 2-4：两种轮转方式对 inode 的影响——采集器正确性取决于它是否能跟上 inode 变化*

实践要点：**要么用 copytruncate 让 inode 稳定，要么让采集器（Filebeat/promtail）支持文件句柄跟踪并在 rename 后自动跟着新文件走**；同时采集位置要从文件头读历史（`start_position: beginning`）还是从尾部 `end`，决定了"重启采集器后补不补历史日志"。[^4]

## 4. 实战命令 / 配置文件

本章配置基于官方文档标准写法，需在日志服务部署环境验证（本实验环境未运行 ES/Loki 集群）。但 logrotate 与文件观测是纯本机命令，可实机验证。

```bash
# 本机观测日志文件（不依赖任何日志平台）
tail -f /var/log/syslog                        # 跟随文件尾部
sudo ls -li /var/log/syslog                    # -i 看 inode：轮转后 inode 是否变化
sudo find /var/log -name "*.gz" -mtime -1      # 最近一天被 gzip 的轮转文件

# logrotate 配置（/etc/logrotate.d/ 下每应用一个文件）
sudo cat /etc/logrotate.d/syslog               # 系统自带示例
logrotate -d -f /etc/logrotate.d/syslog        # -d 调试模式：不实际执行只演示
```

**promtail 配置示例**（Loki 官方采集端，标准写法）：

```yaml
server:
  http_listen_port: 9080
positions:
  filename: /tmp/positions.yaml        # 记录每个文件读到哪一行（防重复/防丢）
clients:
  - url: http://loki:3100/loki/api/v1/push
scrape_configs:
  - job_name: app
    static_configs:
      - targets: [localhost]
        labels:
          job: app
          __path__: /var/log/app/*.log   # 监听目录
    pipeline_stages:
      - regex:
          expression: '^(?P<time>\S+) (?P<level>\w+) (?P<msg>.*)$'
      - labels:
          level:                         # 把 level 变成 Loki 标签 → 可被 {level="error"} 命中
```

**Loki 核心配置示意**（storage 走对象存储，标准写法）：

```yaml
auth_enabled: false
common:
  instance_addr: 127.0.0.1
  storage:
    filesystem:                 # 生产用 s3/azure/gcs 对象存储
      chunks_directory: /loki/chunks
      rules_directory: /loki/rules
  replication_factor: 1
schema_config:
  configs:
    - from: 2024-01-01
      store: tsdb             # 索引后端（新版默认 tsdb 而非 boltdb-shipper）
      object_store: filesystem
      schema: v13
limits_config:
  retention_period: 168h       # 保留 7 天：成本治理的核心开关
```

**LogQL 检索示例**（在 Grafana Explore 里执行）：

```
# 按标签 + 级别过滤，再翻原文中的关键词
{job="app", level="error"} |= "timeout"

# 不用全文索引也能算"错误率"：日志也能出指标（把日志变成指标是 LogQL 的高级用法）
sum(rate({job="app"} |= "ERROR" [5m])) by (level)

# json 解析：日志行若是 JSON，可直接用字段过滤
{job="app"} | json | status_code = 500
```

## 5. 常见坑 / 日志成本治理

| 现象 | 原因 | 处理 |
|---|---|---|
| 采集器不更新，日志停在几小时前 | 轮转把 inode 换了，采集器追着旧句柄 | logrotate 用 copytruncate；确认采集器支持 rename 跟踪 |
| 时间线全乱（日志时间戳与事件时间差 N 小时） | 容器/应用写本地时区，平台按 UTC 排序；日志行时间戳被解析成别的时区 | 统一让应用写 UTC；Logstash/promtail 的 date 解析明确指定时区与格式；查日志先看"存储时间戳"与"行内时间戳"是否一致 |
| 日志"丢"了 | 采集文件没匹配到（glob 错）、采集器重启没续读（positions 丢了）、日志打 stdout 但没被落盘 | 从 positions 文件与采集器日志入手；确认 __path__ 覆盖实际路径 |
| 多行日志被拆成多行（Java 堆栈、SQL 换行） | 采集器按行拆包，一个事件被当成 N 行 | pipeline 配 multiline 合并规则（按起始正则合并到同一块） |
| ES 磁盘暴涨 | 全文索引膨胀 + retention 没设 | 收紧 mapping（禁 dynamic）、设索引生命周期（ILM）按天删除/降级 |
| 日志量失控导致账单爆炸 | 应用打 INFO 流水日志、debug 没开关 | 级别治理（生产禁 debug）、采样、成本分配（按应用划分保留期） |

**成本治理主线**——日志成本 = 采集量 × 存储单价 × 保留时长，三者都可控：控制采集量（级别、脱敏删冗余字段）、选廉价存储（对象存储 + 压缩，拒绝给每行建全文索引）、定保留策略（热/温/冷分层，热 3 天可搜索、冷 30 天对象存储、合规归档另算）。**先回答"这行日志要不要进平台、要存多久、需要被什么条件检索到"**，再决定采集与解析策略，而不是"先全收进来再说"。[^5]

> 💡 **常见坑**：ES 默认对每个新字段开 dynamic mapping 自动建索引——业务随手打印一个带随机参数的 URL，就是一批新索引字段。日志平台的 mapping 必须在部署时显式收紧，这是 ELK 路线最容易被忽略的成本开关。

## 6. 调试 / 排障流程

```
"日志找不到 / 缺一段 / 不更新"
  │
  ├─1. 源头还在吗？→ 应用还在写日志吗（tail 原文件）？zombie 文件？
  ├─2. 采集器状态 → Filebeat/promtail 日志里有无 read error？positions 走到哪行？
  │      promtail:  curl localhost:9080/targets   # 看已注册的文件 target 状态
  ├─3. 文件被轮转过吗？→ ls -li 对比 inode；logrotate -d 看配置是否覆盖该文件
  ├─4. 到达仓库了吗？→ ES: 查 index 最新文档时间；Loki: 查 /ready 与已摄入行数
  ├─5. 时间对吗？→ 平台时间戳 vs 行内时间戳 对比（时区坑高频）
  └─6. 轮转周期与保留周期匹配吗？→ 保留期 < 轮转周期会造成"想要时已经删了"
```

## 7. 面试题型库

1. 「ELK 和 Loki 的核心区别是什么？为什么 Loki 只索引标签？」→ ES 全文索引（倒排索引+分片），Loki 只索引标签 + 原始 chunk 存对象存储；Loki 面向"先定标签再翻原文"的排障场景，成本低一个数量级。
2. 「Filebeat 和 Logstash 的分工？」→ Filebeat 轻量采集（资源占用小、随业务部署），Logstash 集中加工（解析/过滤/脱敏）；拆开让采集端保持轻、加工逻辑可集中管理。
3. 「日志轮转会带来什么坑？copytruncate 和 rename 的区别？」→ inode 变化会让采集器追错文件；copytruncate 保 inode 稳定（复制后清空），rename 换 inode（采集器要支持跟踪新文件）。
4. 「日志平台的时间戳为什么容易乱？怎么根治？」→ 应用写本地时区、存储按 UTC、解析没指定时区；统一 UTC + 解析阶段显式指定时区格式。
5. 「日志成本怎么治理？」→ 三杠杆：采集量（级别/字段删减）、存储（对象存储+压缩/禁全文索引）、保留期（热/温/冷分层）；先问"每行日志为何进平台、存多久、被什么检索"。
6. 「LogQL 的 `{job="app"} |= "error"` 和 ES 的全文搜索有什么本质区别？」→ 前者是"缩小到标签命中的 chunk 再过滤原文"（不做索引），后者是倒排索引直接定位包含该词的文档；前者便宜后者贵、前者无排序相关性。

## 8. 进一步阅读

- Elastic（ELK）官方文档——Filebeat/Logstash/Elasticsearch/Kibana：https://www.elastic.co/guide/index.html
- Loki 官方文档（LogQL/存储/保留）：https://grafana.com/docs/loki/latest/
- Loki 存储架构（tsdb 索引 + 对象存储 chunk）：https://grafana.com/docs/loki/latest/storage/
- promtail pipeline_stages（regex/labels/multiline）：https://grafana.com/docs/loki/latest/send-data/promtail/stages/
- Elasticsearch mapping（索引/动态字段）：https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping.html
- logrotate 手册：https://man7.org/linux/man-pages/man5/logrotate.5.html

---

## 来源

[^1]: Elastic 官方 Beats/Logstash 文档（采集-传输-加工-存储-检索的链路定义）：https://www.elastic.co/guide/en/beats/filebeat/current/how-filebeat-works.html
[^2]: Elasticsearch 映射与索引文档（倒排索引、dynamic mapping 与成本开关）：https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping.html
[^3]: Loki 文档对"查询由标签选择器驱动、内容按 chunk 过滤"的架构说明：https://grafana.com/docs/loki/latest/storage/
[^4]: filebeat 文档（open file 行为、轮转与位置跟踪、multiline）：https://www.elastic.co/guide/en/beats/filebeat/current/how-filebeat-works.html 、promtail positions 与 pipeline：https://grafana.com/docs/loki/latest/send-data/promtail/pipelines/
[^5]: Elasticsearch ILM（索引生命周期管理，热/温/冷/删除）官方文档：https://www.elastic.co/guide/en/elasticsearch/reference/current/ilm-concepts.html

## 本章小结

**核心结论**（供后续章节引用）：
1. 日志生命周期是"采集 → 传输 → 存储 → 检索 → 轮转"五环，每一环都能成为断点——轮转换 inode、时区不一致、级别过宽是三大高频坑。
2. 两大路线分岔在对"日志本质"的假设：ELK 假设要任意全文检索（倒排索引、成本高），Loki 假设"先定标签再翻原文"（索引极小、对象存储、成本低一个数量级）。
3. 加工（解析/提取/加标签）放在传输层集中管理，采集端保持轻量——这是 Filebeat/Logstash 拆分的理由，也是 promtail pipeline 存在的理由。
4. 日志成本 = 采集量 × 存储单价 × 保留时长，三者都可控；ES 路线第一杠杆是收紧 mapping，Loki 路线第一杠杆是对象存储 + retention。
5. 时区统一与轮转跟踪是"文件夹级正确性"问题：不解决，日志平台时间线就是乱的。

**与持久理解的呼应**：本章承载 O2 在日志侧的延伸（能设计日志采集与检索、用 LogQL 查询——与 PromQL 同一语言族），并强化「U1：排查第一步是缩小范围」——日志体系的核心价值就是"按标签快速把范围从全书缩小到几行"。同时呼应「U8：每个设计都有模型」——Loki 的"索引与内容分离"、ES 的"索引膨胀 2-5 倍"，都是同一存储模型取舍的两种结果。

**自检清单**（对应当掌握的五件事）：
- [ ] 能画出日志生命周期五环并指出每环的典型断点 → 自测：面试题 3
- [ ] 能对比 ELK 与 Loki 的存储模型与成本差异 → 自测：面试题 1
- [ ] 能写出 promtail 的 regex + labels pipeline 并解释 positions 的作用 → 自测：面试题 2
- [ ] 能用 LogQL 做标签过滤、翻原文、按级别算速率 → 自测：面试题 6
- [ ] 能列出日志成本治理的三杠杆并给出一套保留策略 → 自测：面试题 5

**下一章预告**：日志给了你"每台机器上发生了什么"，但一次跨 5 个服务的请求，日志只能拼出 5 段碎片故事——下一章讲链路追踪：Trace/Span 如何把一次请求的一生串起来，OTel 如何统一埋点标准，以及采样为什么是链路系统绕不开的设计。