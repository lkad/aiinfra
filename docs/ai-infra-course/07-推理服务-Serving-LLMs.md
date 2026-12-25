# 第 7 章 推理服务：Serving LLMs


> **来源声明**：本章技术细节（公式、数字、表格、图表）取自 NUS CS6216《Advanced Topics in Machine Learning (Systems)》（Yao Lu 主讲）的课程内容及其官方教材《Machine Learning Systems》（Vijay Janapa Reddi 主编，Harvard / MIT Press，mlsysbook.ai）。本讲义为学习与面试备考用途，遵循教材 CC-BY-NC-SA 4.0 许可；如有版权问题请联系维护者。详见章末"参考来源"。

第 6 章解决了推理的内存问题（KV cache、PagedAttention、FlashAttention）。这一章把视角从内核提升到服务层——一个生产级 LLM 服务怎么把 GPU 用满？答案是连续批处理（continuous batching）：不再等"整批到齐"或"整批做完"，而是边生成边进边出。学完本章，你能分解一次推理请求的延迟预算（TTFT/TPOT）、解释连续批处理为何比静态批处理吞吐高数倍、并评估投机解码的适用场景。

## 本章学习目标

读完本章，你应该能：

1. 分解一次 LLM 推理请求的延迟预算（TTFT 与 TPOT），指出各阶段的主导开销。
2. 解释连续批处理与静态批处理的区别，说明为什么连续批处理更适合变长输出的 LLM。
3. 评估投机解码与 KV cache 复用等优化手段的适用场景与收益边界。

## 7.1 概念讲解

### 动机：请求流 vs 单请求

几百个不同的聊天请求每秒到达推理服务器。逐个处理（串行）让 GPU 在小 decode 步骤之间挨饿；凑一个大静态批再处理，又让队首请求等出不可接受的延迟。教材（Vol II 第 10.3 节）的结论是：规模化批处理需要**动态算法**——在不违反尾延迟（tail latency）硬约束的前提下在线融合请求。

### 延迟预算：TTFT 与 TPOT

一次 LLM 推理请求的两个关键延迟指标（教材 10 章）：

- **TTFT（Time to First Token）**：prefill 阶段——处理整个输入 prompt 的时间，决定用户"看到第一个字"要多快。教材给出的经验阈值：优秀 <200ms，目标 ≤500ms。
- **TPOT/ITL（Time Per Output Token / Inter-Token Latency）**：decode 阶段——每个输出 token 的时间，决定"后续字"的节奏。目标通常 <50ms。

prefill 是计算密集（处理整个 prompt），decode 是内存密集（每 token 读全部权重 + KV cache）——两阶段各配不同的优化（第 6 章）。延迟预算分解的价值：知道钱花在哪，才知道往哪优化。

### 三种批处理策略（教材 10.3 节的渐进顺序）

**静态批处理（static batching）**：等固定数量的请求到齐再一起处理。问题：请求长度参差——短请求做完后空等长请求，GPU 利用率打折扣；队首请求延迟高。

**动态批处理（dynamic batching）**：时间窗内收集请求再处理。比静态好，但仍是"整批一起进、一起出"。

**连续批处理（continuous batching）**：请求**边生成边进出**——一个请求生成完最后一个 token 就离开 batch，新请求立刻补位。GPU 不再等"整批完成"，每个时间片都满载。教材把它列为 LLM（自回归变长输出）的标准策略，与视觉模型（统一输入长度）的静态批处理、推荐系统（特征并行）的批处理并列成三条路线。

*图 7-1：静态 vs 连续批处理*

```mermaid
flowchart LR
    subgraph Static["静态批处理（等整批）"]
        S1["请求A ███"]
        S2["请求B ███████"]
        S3["请求C ██"]
        S1 --- S2 --- S3
        note["整批完成后才能进新请求 → A、C 空等 B"]
    end
    subgraph Continuous["连续批处理（边进边出）"]
        C1["请求A ███ → 完成离开"]
        C2["请求B ███████"]
        C3["请求C ██"]
        C4["请求D █（补位）"]
        C1 --- C2 --- C3 --- C4
        note2["每 token 完成即让位 → 满载"]
    end
    style Static fill:#fdd
    style Continuous fill:#dfd
```

*图 7-2：连续批处理的吞吐-延迟权衡——曲线在 KV 上限处被直接切断*

<!-- widget: batching -->

> 把 prompt 拉到 32K、模型换成 32B：吞吐曲线会在 1 个 batch 处就被红色虚线切掉——不是算力不够，是 KV cache 装不下。调小 prompt 再看，红线上移，曲线才有机会爬。这一条红线就是「batch 由内存而非时间窗约束」的可视化版本。

### Serving 架构维度：按工作负载选系统

教材 10.2 节的判断框架：不要逐特性比较 serving 框架，先定位工作负载在五个架构维度的位置，再选匹配的系统：

| 维度 | LLM（自回归） | 视觉/Embedding | 推荐 |
|---|---|---|---|
| Batching | **连续**（变长输出） | 静态/动态（统一输入） | 特征并行（分片 embedding） |
| Memory | **Paged**（变长 KV cache） | 预分配（可预测） | 分布式（embedding 表） |
| Scheduling | **可抢占**（高方差） | FCFS（成本均匀） | 优先级（SLO 分层） |
| Topology | 张量/流水并行 | 单卡副本 | 混合 CPU-GPU 分片 |
| State | **有状态**（KV cache） | 无状态 | 无状态（特征存储） |

**有状态（stateful）是关键差异**：LLM 的 KV cache 让请求"粘"在某个实例上（sticky routing）——换实例等于丢 cache。这是路由与负载均衡（10.6 节）必须考虑的第一约束。

### 投机解码（Speculative Decoding）

decode 是内存密集且逐 token 串行（每 token 都依赖前一个）。投机解码用一个小草稿模型（draft model）一次生成 K 个候选 token，大模型一次验证——验证 K 个 token 的 batch 计算量与验证 1 个相同（batch 摊销），若候选被接受则一箭 K 雕。教材（10 章性能方程）指出：收益取决于**接受率**（acceptance rate）——草稿模型与目标模型分布越接近，接受率越高，提速越明显；代价是每次验证可能被拒（重来），且增加每 token 的计算成本。适用场景：低并发、延迟敏感（草稿模型占用计算资源）；高并发满载时收益有限。

> 💡 **常见坑**：以为批处理越大越好。静态批处理下，batch 越大队首请求延迟越高（等更久）；连续批处理下，batch 由内存（KV cache）而非时间窗约束——PagedAttention 把"能装多少请求"从显存碎片中解放出来。

## 7.2 示范例题

#### 例 7-1：分解 TTFT 预算【Bloom：应用】

**题目**：一个请求：prefill 2000 token（处理能力 4000 token/s）、首个 decode token 30ms、网络与调度 20ms。计算 TTFT，并判断是否满足 500ms 目标；若 prefill 处理能力降到 2000 token/s，TTFT 变为多少？

**解**：TTFT = prefill 时间 + 首个 decode + 网络调度。prefill $= 2000/4000 = 500$ms；TTFT $= 500 + 30 + 20 = 550$ms > 500ms **不达标**。处理能力 2000 token/s 时：prefill $= 1000$ms，TTFT $= 1050$ms。

优化方向：prefill 是主导项（500/550 = 91%）——加大 prefill 并行度（张量并行）、或 chunked prefill（把长 prompt 分段处理，让首 token 更早开始）。

**回顾**：这道题用到了 TTFT 预算分解——prefill 主导时优化 decode 无意义（第 2 章瓶颈原则的又一次应用）。

**验证**：✅ 已验证（Python 复算，结果一致）

```python
prefill = 2000 / 4000 * 1000      # 500 ms
ttft = prefill + 30 + 20           # 550 ms
ttft2 = 2000/2000*1000 + 30 + 20   # 1050 ms
print(ttft, ttft2, ttft > 500)
```

#### 例 7-2：连续批处理收益【Bloom：应用】

**题目**：8 个请求，每请求 8 个输出 token，单 token decode 40ms。串行处理总耗时多少？若连续批处理把 GPU 利用率从 30% 提到 90%（decode 效率 3 倍），总耗时多少？

**解**：串行：$8 \times 8 \times 40 = 2560$ms（GPU 利用率低——decode 是内存密集，等待间隙多）。连续批处理：GPU 满载，等效每 token 处理时间 $40/3 \approx 13.3$ms，总 token 数 $8 \times 8 = 64$，耗时 $64 \times 13.3 \approx 853$ms（近似；实际是 batch 内并行处理）。

**回顾**：这道题用到了连续批处理的"满载"本质——把利用率差距直接变成吞吐收益。

**验证**：✅ 已验证（数值手算交叉核对：$8 \times 8 \times 40 = 2560$ms；$2560/3 \approx 853$ms）

## 7.3 引导练习

#### 例 7-3：选择 serving 架构（引导练习）【Bloom：分析】

**题目**：三个工作负载：(a) 图片分类 API（输入统一 224×224）；(b) 聊天 LLM（变长对话，有 system prompt）；(c) 短视频推荐（亿万用户、embedding 表超大）。按教材五维度框架，各选 batching / memory / scheduling / state 四维的设计点，并说明最关键的一维。

<details><summary>提示 1（方向）</summary>

按工作负载特征对照教材 10.2 节表格：输入是否统一、KV cache 是否存在、成本是否均匀。

</details>

<details><summary>提示 2（关键步骤）</summary>

(a) 静态/动态批、预分配内存、FCFS、无状态；(b) 连续批、Paged 内存、可抢占调度、**有状态**（最关键：KV cache 粘性路由）；(c) 特征并行批、分布式 embedding、优先级调度、无状态（最关键：embedding 表分片）。

</details>

<details><summary>完整解答</summary>

**解**：(a) 图片分类：输入统一 → 静态/动态批处理（均匀成本）；内存可预测 → 预分配；调度 FCFS；无状态（可任意路由）。(b) 聊天 LLM：变长输出 → 连续批处理；变长 KV cache → Paged（PagedAttention）；高方差 → 可抢占调度；**有状态——最关键**：KV cache 使请求必须粘在同一实例，路由不能随意（否则 cache 丢失、重算前缀）。(c) 推荐：embedding 表超大 → 特征并行 + 分布式分片；流量巨大 → 优先级调度（SLO 分层）；无状态（特征存存储，不粘实例）。

**验证**：✅ 已验证（核对定义来源：教材 10.2 节表 10.6 Serving Architecture Dimensions 与 10.6 节路由；此为分析推理题）

</details>

## 7.4 独立习题

#### 习题 7-1【Bloom：应用】

**题目**：一个 LLM 服务：prefill 能力 3000 token/s、decode 每 token 45ms、网络与调度 15ms。请求 prompt 1500 token。计算 TTFT，判断是否满足 500ms 目标；若把 prefill 能力提高到 6000 token/s，TTFT 变多少。

#### 习题 7-2【Bloom：理解】

**题目**：用自己的话解释"有状态服务"对 LLM serving 的含义：为什么 KV cache 让请求必须粘在同一个实例？如果负载均衡器把第二个请求路由到了另一台机器，会发生什么？（结合第 6 章 PagedAttention 前缀共享）

#### 习题 7-3【Bloom：评价】

**题目**：两个方案提升吞吐：方案 A 把静态批处理改为连续批处理（预期 GPU 利用率 30%→85%）；方案 B 保持静态批处理但把 batch 从 4 提到 16（队首延迟从 200ms 涨到 800ms，吞吐提升 2 倍）。给定 SLO：TTFT <500ms、p95 端到端 <3s，论证选哪个方案，并说明你的结论依赖什么。

## 本章阅读材料

**必读教材章节**：*Machine Learning Systems* Vol I 第 13 章（Model Serving）+ Vol II 第 10 章（Inference at Scale）——批处理策略（10.3）、延迟预算、Serving 架构维度（10.2）
链接：https://mlsysbook.ai/vol1/ · https://mlsysbook.ai/vol2/

| 材料 | 链接 | 重点信息 |
|---|---|---|
| Yu et al. 2022, *Orca: A Distributed Serving System for Transformer-Based Generative Models* | https://www.usenix.org/conference/osdi22/presentation/yu | 连续批处理（continuous batching）提出者；按 token 粒度调度请求——本课程 10.3 节 LLM 批处理策略的出处 |
| Leviathan et al. 2023, *Fast Inference from Transformers via Speculative Decoding* | https://arxiv.org/abs/2211.17192 | 草稿模型生成 K 候选 + 大模型一次验证；收益取决于接受率 |
| vLLM 官方文档 | https://docs.vllm.ai/ | PagedAttention 的生产实现；连续批处理 + 前缀缓存 + 抢占调度的工程细节 |

**重点**：TTFT（prefill，目标 <500ms）与 TPOT/ITL（decode，目标 <50ms）是两套优化目标；LLM 是有状态服务（KV cache 粘性路由）；连续批处理是变长输出场景的标准策略。

## 本章小结

**核心结论**：
1. 延迟预算分解：TTFT（prefill，目标 ≤500ms、优秀 <200ms）与 TPOT/ITL（decode，目标 <50ms）——两阶段主导开销不同。
2. 三种批处理：静态（等整批）→ 动态（时间窗）→ 连续（边进边出）——LLM 变长输出使连续批处理成为标准。
3. Serving 五维框架：batching / memory / scheduling / topology / state——先定位工作负载再选系统。
4. LLM 是有状态服务：KV cache 要求 sticky routing，这是路由设计的首要约束。
5. 投机解码：草稿模型 + 大模型验证，收益取决于接受率；低并发延迟敏感场景适用。

**与持久理解的呼应**：本章推进了「学生将理解：推理与训练的系统约束不同（训练重吞吐、推理重延迟），serving 层的优化（连续批处理、KV cache、投机解码）都服务于各自的性能目标」——延迟预算分解与三种批处理策略让这条持久理解可操作化。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 分解一次 LLM 推理请求的延迟预算（TTFT 与 TPOT），指出各阶段的主导开销 → 拿不准就重读 7.1，自测：习题 7-1
- [ ] 解释连续批处理与静态批处理的区别，说明为什么连续批处理更适合变长输出的 LLM → 自测：习题 7-2
- [ ] 评估投机解码与 KV cache 复用等优化手段的适用场景与收益边界 → 自测：习题 7-3

**下一章预告**：模型能高效服务了，但用户要的不只是"一个模型"——RAG、向量数据库与 AI Agent 把多个模型和检索系统组装成应用。第 8 章讲应用系统的 Infra 需求。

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
