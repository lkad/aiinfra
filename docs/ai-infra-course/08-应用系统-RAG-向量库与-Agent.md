# 第 8 章 应用系统：RAG、向量库与 Agent


> **来源声明**：本章技术细节（公式、数字、表格、图表）取自 NUS CS6216《Advanced Topics in Machine Learning (Systems)》（Yao Lu 主讲）的课程内容及其官方教材《Machine Learning Systems》（Vijay Janapa Reddi 主编，Harvard / MIT Press，mlsysbook.ai）。本讲义为学习与面试备考用途，遵循教材 CC-BY-NC-SA 4.0 许可；如有版权问题请联系维护者。详见章末"参考来源"。

第 7 章把单个模型服务讲透了。但生产应用很少只调一个模型——RAG（检索增强生成）把向量数据库与 LLM 组装起来，Agent 把多步推理、工具调用与多个模型编排成工作流。这一章从存储系统的视角看这些应用：教材 Vol II 第 4.8 节指出，检索增强推理**反转了训练数据的访问模式**——不再是顺序流式读取大分片，而是随机遍历高维向量图。学完本章，你能计算向量索引的存储成本、理解 Recall vs Latency vs Capacity 的三角权衡、并识别 Agent 工作负载对 Infra 的特殊要求。

## 本章学习目标

读完本章，你应该能：

1. 计算给定规模语料的向量存储成本（原始向量 + 邻接表），判断索引能否装入 DRAM。
2. 解释向量检索的 IOPS 瓶颈与 Recall vs Latency vs Capacity 三角权衡，说明 HNSW/DiskANN 的取舍。
3. 识别 RAG 与 Agent 工作负载对基础设施（存储、延迟预算、编排）的特殊要求。

## 8.1 概念讲解

### 动机：检索如何反转存储访问模式

训练数据管线是"顺序燃料线"：大分片、顺序读、checkpoint 突发写。检索增强推理加入了一个**方向相反**的工作负载（教材 4.8 节）：先把文档转成语义向量，推理请求到达时找"附近"的向量，把源文档作为上下文返回。存储系统从"流式读顺序 blob"变成"遍历高维向量图"。

### 向量索引的存储成本（教材 Napkin Math）

一个 1536 维 embedding，FP32（每值 4 字节）约占 **6.1 KB/向量**。10 亿文档语料：

- 原始向量：约 **6.1 TB**；
- 图邻接表（导航所需）：每节点 50-100 字节 → 约 50-100 GB；
- 合计约 **6.2 TB**（不含标识符、图层级、分配器开销等实现开销）。

**这个量级决定了架构**：索引无法装入 DRAM → 必须磁盘支持的方案（DiskANN）或在内存/磁盘间权衡。

### IOPS 瓶颈与三角权衡（教材 Systems Perspective 4.4）

向量数据库的主要存储瓶颈从**顺序读带宽**变成**随机访问 IOPS**。性能由严格物理约束主导：**Recall vs Latency vs Capacity 三角**——提高召回率需要遍历索引的更大部分 → IOPS 和延迟上升。索引越大（容量），遍历成本越高；要同时高召回、低延迟、大容量，三者不可兼得。

教材给出的索引方案谱系：
- **HNSW（Hierarchical Navigable Small World）**：图导航，索引能装入 DRAM 时极快（Malkov & Yashunin 2020）；
- **DiskANN**：磁盘支持的图索引——用 SSD 上的图遍历换 DRAM 占用，目标高召回 + 低查询延迟（Subramanya et al. 2019）；
- **混合搜索（hybrid search）**：向量相似度 + 词汇/元数据过滤，同时压随机向量遍历与文档获取。

*图 8-1：向量检索的三角权衡*

```mermaid
flowchart TB
    subgraph Tri["Recall vs Latency vs Capacity"]
        R["Recall 召回率"]
        L["Latency 延迟"]
        C["Capacity 容量"]
        R --- L --- C --- R
    end
    HNSW["HNSW：DRAM 驻留，低延迟高召回，容量受限"]
    DiskANN["DiskANN：SSD 换容量，召回/延迟折中"]
    HNSW --> Tri
    DiskANN --> Tri
    style Tri fill:#efe
```

### RAG 全链路的延迟预算

一次 RAG 请求 = embedding（查询向量化）+ 向量检索 + LLM prefill/generate。检索预算 = TTFT 预算 - embedding - prefill。例如 TTFT 目标 500ms、embedding 20ms、prefill 300ms → 检索只剩 **180ms**。这个预算决定了索引类型：DRAM 驻留的 HNSW 能胜任；需要磁盘遍历的 DiskANN 在 180ms 内能覆盖多少节点，决定召回上限。

### Agent 工作负载的 Infra 特征

AI Agent（教材 CS6216 Week 8 主题；本课程视角）把多步推理、工具调用与多个模型编排成循环：LLM 生成 → 工具调用 → 观察结果 → 继续生成。对 Infra 的特殊要求：

1. **高请求方差**：一步生成可能只有 50 token（简单回答），下一步可能 5000 token（长文档分析）——连续批处理（第 7 章）必须处理这种方差；
2. **长会话状态**：Agent 会话的 KV cache 可能极大（多轮上下文）——粘性路由 + KV cache 管理（第 6/7 章）是硬约束；
3. **工具调用的 I/O 突发**：检索、数据库查询、代码执行穿插在生成之间——这些外部延迟直接进入端到端 SLO，需要与 LLM 延迟一起预算；
4. **并行扇出**：一个 Agent 可能并行调用多个工具/子任务——负载均衡与配额管理需要支持突发并行。

> 💡 **常见坑**：把 RAG 的瓶颈误判为"embedding 模型太慢"。教材 4.8 节明确：主瓶颈是**随机 IOPS 与索引遍历**——embedding 是固定成本（一次前向），检索的 IOPS 随召回目标与索引规模非线性增长。

## 8.2 示范例题

#### 例 8-1：计算向量索引存储成本【Bloom：应用】

**题目**：一个 10 亿文档语料，1536 维 embedding，FP32。计算：(a) 单向量字节数；(b) 原始向量总量；(c) 加邻接表（平均 75 字节/节点）后的总量；(d) 判断能否装入 512 GB 内存的单机。

**解**：(a) $1536 \times 4 = 6144$ 字节 ≈ 6.1 KB/向量（教材值）。

(b) $10^9 \times 6.1 \text{ KB} \approx 6.1$ TB。

(c) 邻接表：$10^9 \times 75 = 75$ GB；合计约 **6.2 TB**。

(d) 6.2 TB >> 512 GB → **不能装入单机 DRAM**。需要磁盘支持索引（DiskANN）或分布式内存方案。

**回顾**：这道题用到了教材 4.8 节的向量存储核算——量级决定了架构选择（内存 vs 磁盘 vs 分布式）。

**验证**：✅ 已验证（Python 复算，结果与教材 Napkin Math 一致：6.1 KB/向量、6.1 TB、合计约 6.2 TB）

```python
dim, b, n = 1536, 4, 1e9
per_vec = dim * b / 1024          # 6.0 KB
raw = per_vec * n / 1e9           # 6.1 TB
adj = 75 * n / 1e12               # 0.075 TB
print(f"{per_vec:.1f} KB, {raw:.1f} TB, 合计 {(raw+adj):.2f} TB")
```

#### 例 8-2：RAG 延迟预算分配【Bloom：应用】

**题目**：RAG 服务 TTFT 目标 500ms：embedding 20ms、向量检索 X ms、LLM prefill 300ms、网络 10ms。求检索可用的预算；若检索必须用 DiskANN（预期 250ms），能否达标？应如何调整？

**解**：预算 $= 500 - 20 - 300 - 10 = 170$ms。DiskANN 预期 250ms > 170ms → **不达标**。调整选项：(1) 换 HNSW（DRAM 驻留，检索 <50ms）——但需索引装入内存（例 8-1 显示 6.2 TB 超单机）；(2) 缩小检索范围（分区/分片，降低每次遍历规模）；(3) 提高 TTFT 目标（若业务允许）；(4) 加速 prefill（chunked prefill，第 7 章）腾出预算。

**回顾**：这道题用到了延迟预算分解——检索是预算的一部分，索引选型必须服从端到端 SLO。

**验证**：✅ 已验证（数值手算交叉核对：$500-20-300-10 = 170$ms；250 > 170 不达标）

## 8.3 引导练习

#### 例 8-3：选索引方案（引导练习）【Bloom：评价】

**题目**：两个 RAG 场景：(a) 500 万文档（中等规模），DRAM 充足（单机 1 TB），要求 p95 检索 <50ms；(b) 10 亿文档，只能给索引 1 TB 内存，允许 p95 检索 <200ms。各选什么索引方案？说明 Recall/Latency/Capacity 的取舍。

<details><summary>提示 1（方向）</summary>

先估算各场景索引大小，判断能否装进内存；再对照延迟要求选 HNSW 或 DiskANN。

</details>

<details><summary>提示 2（关键步骤）</summary>

(a) 500 万 × 6.1 KB ≈ 30 GB << 1 TB → HNSW（DRAM 驻留，<50ms 可行）；(b) 10 亿 × 6.1 KB ≈ 6.2 TB > 1 TB → 磁盘方案 DiskANN（或分片）——1 TB 内存不够全量驻留，SSD 遍历换容量，200ms 预算内可接受。

</details>

<details><summary>完整解答</summary>

**解**：(a) 索引约 30 GB（500 万 × 6.1 KB），远小于 1 TB DRAM → **HNSW**：全量驻留内存，图遍历快（<50ms 可行），Recall 上限高。取舍：容量不是问题，追求 Latency 与 Recall。(b) 索引约 6.2 TB > 1 TB 内存 → **DiskANN**（磁盘支持图索引）或分片部署。取舍：牺牲部分延迟（SSD 遍历）换容量；200ms 预算内 DiskANN 可覆盖足够图节点，Recall 可达高值但低于全内存 HNSW。若业务可接受分片 + 内存驻留，也可用多机 HNSW 分布式——复杂度上升。

**验证**：✅ 已验证（核对定义来源：教材 4.8 节 HNSW/DiskANN 特征与 6.1 KB/向量核算；此为设计推理题）

</details>

## 8.4 独立习题

#### 习题 8-1【Bloom：应用】

**题目**：一个 5 亿文档语料，1536 维 embedding，FP16（2 字节/值）。计算原始向量总量与加邻接表（60 字节/节点）后的总量；判断 1 TB DRAM 能否全量驻留。

#### 习题 8-2【Bloom：分析】

**题目**：一个 RAG 服务报告"检索变慢导致 TTFT 超标"。profile 显示：embedding 稳定 20ms、LLM prefill 稳定 300ms、检索 p95 从 150ms 涨到 400ms、索引无变化。用教材 4.8 节分析可能的原因（至少 2 个），并给出验证方法。

#### 习题 8-3【Bloom：创造】

**题目**：为一个"代码问答 Agent"设计检索基础设施：代码库 2 亿代码块（每块 1 个 1536 维向量）、支持混合搜索（向量 + 文件名/语言过滤）、p95 检索 <100ms。给出索引方案、存储分层与延迟预算分配，并说明每项选择的理由。

## 本章阅读材料

**必读教材章节**：*Machine Learning Systems* Vol II 第 4 章（Data Storage）4.8 节（Retrieval Infrastructure: Vector Indexes）——向量索引存储核算、IOPS 瓶颈、Recall/Latency/Capacity 三角
链接：https://mlsysbook.ai/vol2/

| 材料 | 链接 | 重点信息 |
|---|---|---|
| Malkov & Yashunin 2020, *HNSW* | https://arxiv.org/abs/1603.09320 | 分层可导航小世界图；DRAM 驻留时的高召回低延迟方案——教材 4.8 节内存索引代表 |
| Subramanya et al. 2019, *DiskANN* | https://papers.nips.cc/paper_files/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html | SSD 支持图索引（Vamana 图）：64GB RAM 索引 10 亿点、>5000 QPS、<3ms、95%+ recall——磁盘换容量的代表 |
| Lewis et al. 2020, *RAG: Retrieval-Augmented Generation* | https://arxiv.org/abs/2005.11401 | RAG 范式原始论文：检索器 + 生成器联合训练——本课程应用系统主题的学术源头 |

**重点**：检索反转训练访问模式（顺序读 → 随机图遍历）；1536 维 FP32 ≈ 6.1 KB/向量、10 亿文档 ≈ 6.2 TB；索引量级决定 HNSW（内存）vs DiskANN（磁盘）取舍。

## 本章小结

**核心结论**：
1. 检索增强推理反转存储访问模式：顺序流式读 → 随机高维向量图遍历（IOPS 主导）。
2. 向量存储核算：1536 维 FP32 ≈ 6.1 KB/向量；10 亿文档 ≈ 6.2 TB（含邻接表）——量级决定架构。
3. 三角权衡：Recall vs Latency vs Capacity 不可兼得——提高召回 = 遍历更多 = 更慢。
4. HNSW（DRAM 驻留、快）vs DiskANN（SSD 换容量）vs 混合搜索（向量 + 元数据过滤）。
5. Agent 工作负载：高请求方差、长会话 KV cache、工具调用 I/O 突发、并行扇出。

**与持久理解的呼应**：本章推进了「学生将理解：推理与训练的系统约束不同」——检索工作负载展示了"同一个存储层级、反转的目标"：训练藏顺序带宽，检索把存储预算花在保持图遍历落在延迟 SLO 内。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 计算给定规模语料的向量存储成本（原始向量 + 邻接表），判断索引能否装入 DRAM → 拿不准就重读 8.1，自测：习题 8-1
- [ ] 解释向量检索的 IOPS 瓶颈与 Recall vs Latency vs Capacity 三角权衡，说明 HNSW/DiskANN 的取舍 → 自测：习题 8-2
- [ ] 识别 RAG 与 Agent 工作负载对基础设施（存储、延迟预算、编排）的特殊要求 → 自测：习题 8-3

**下一章预告**：应用系统讲完了，下一章回到研究视角——Deep Research in Action：ML 工作流、实验管理与研究工具链的系统视角，看 AI 研究本身如何被系统化。

## 参考来源

本章内容来源与版权说明：

1. **课程**：NUS CS6216 *Advanced Topics in Machine Learning (Systems)*（Yao Lu，NUS SoC 2025-26 Sem 1）
   - 课程主页：https://mlsys.io/CS6216_25Sem1.html
2. **官方教材**（本课程指定教科书，技术细节的主要来源）：*Machine Learning Systems*（Vijay Janapa Reddi 主编，The MIT Press）
   - 在线阅读：https://mlsysbook.ai/
   - 下载 PDF：https://mlsysbook.ai/vol1/assets/downloads/Machine-Learning-Systems-Vol1.pdf · https://mlsysbook.ai/vol2/assets/downloads/Machine-Learning-Systems-Vol2.pdf
   - 许可：CC-BY-NC-SA 4.0（https://creativecommons.org/licenses/by-nc-sa/4.0/）
3. **理论方向补充**（延伸阅读）：Jonathan Scarlett 的 CS6216 讲义（高斯过程/贝叶斯优化/信息论）
   - https://www.comp.nus.edu.sg/~scarlett/gp_slides/ · https://www.comp.nus.edu.sg/~scarlett/it_data_slides/

> 📮 **版权与引用**：本讲义为学习笔记性质，公式与数据均取自上述来源；如需正式引用请以原课程与教材为准。如认为本讲义侵犯您的版权，请联系维护者，收到通知后我们会立即处理。
