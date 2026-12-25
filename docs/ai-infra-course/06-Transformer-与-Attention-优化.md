# 第 6 章 Transformer 与 Attention 优化


> **来源声明**：本章技术细节（公式、数字、表格、图表）取自 NUS CS6216《Advanced Topics in Machine Learning (Systems)》（Yao Lu 主讲）的课程内容及其官方教材《Machine Learning Systems》（Vijay Janapa Reddi 主编，Harvard / MIT Press，mlsysbook.ai）。本讲义为学习与面试备考用途，遵循教材 CC-BY-NC-SA 4.0 许可；如有版权问题请联系维护者。详见章末"参考来源"。

第 5 章解决了训练侧的扩展问题。这一章转向推理侧的内存与延迟优化——Transformer 的 Attention 机制有一个训练时不存在、推理时独有的内存怪兽：KV cache。为什么 32 个并发请求的 KV cache（34 GB）比模型权重（14 GB）还大？为什么长上下文（128K token）会让推理直接撞内存墙？答案是 Attention 的计算结构：$O(n^2)$ 的复杂度与随序列长度线性增长的 KV cache。学完本章，你能计算 KV cache 内存、解释 PagedAttention 为何省内存、评估 FlashAttention 的收益。

## 本章学习目标

读完本章，你应该能：

1. 计算给定模型架构的 KV cache 内存，说明它如何随序列长度与并发增长。
2. 解释连续批处理与 KV cache 分页（PagedAttention）的机制与适用场景。
3. 比较标准 Attention 与 FlashAttention 的内存/带宽特征，说明各自解决什么问题。

## 6.1 概念讲解

### 动机：推理为什么吃内存

推理（自回归生成）与训练有本质不同的内存特征。教材（Vol II 第 10 章）指出：生成过程中，服务器为每个请求保存一份"此前 token 产生的 attention keys 和 values"记录——这就是 **KV cache**。没有它，每个新 token 都要重算整个前缀的 attention；有了它，代价是它**随序列长度线性增长**，消耗大量 HBM。

### KV cache 的内存公式

KV cache 记录每层每个注意力头的 key 和 value（两个张量），因此：

$$
M_{KV} = 2 \times n_{layers} \times n_{heads} \times d_{head} \times S \times B \times b
$$

*式 6-1：KV cache 内存*

其中 $n_{layers}$ 层数、$n_{heads}$ 头数、$d_{head}$ 头维度、$S$ 序列长度、$B$ 批大小（并发）、$b$ 每元素字节数（FP16 为 2）。

代入一个 LLaMA-7B 风格模型（32 层、32 头、head_dim 128、FP16）：单请求 2048 token 约 **1.07 GB**；32 并发约 **34.4 GB**——而 7B 权重 FP16 才 14 GB。**并发一高，KV cache 比权重还占内存**。长上下文更夸张：单请求 128K token 需约 69 GB（教材也提到 128K+ 序列需要把 KV cache 卸载到 host DRAM 或 NVMe，代价是每 token 延迟上升）。

> 💡 **常见坑**：以为推理内存瓶颈是模型权重。小模型（7B 级）高并发下 KV cache 才是大头——这是 PagedAttention、KV cache 量化、offload 等所有推理优化的共同动机。

### PagedAttention：操作系统分页思想搬进 GPU

KV cache 的内存管理有严重的**碎片与浪费**问题：传统做法按最大可能长度给每个请求预分配连续显存，但实际生成长度远短于上限——分配了不用（内部碎片）、请求间无法共享（外部碎片）。vLLM 的 PagedAttention 把操作系统虚拟内存分页（paging）的思想搬进 KV cache：**把 KV cache 切成固定大小的 block，按需分配，不要求连续**。请求的 block 可以散落在显存各处，用块表（block table）索引——就像页表。收益：消除内部碎片、允许跨请求共享公共前缀（如 system prompt）、支持 copy-on-write 实现高效束搜索。

### FlashAttention：让 Attention 越过内存墙

标准 Attention 的问题是**中间矩阵**：$S \times S$ 的注意力分数矩阵要写到 HBM 再读回，算术强度极低（第 4 章 roofline 视角）。FlashAttention 把整个 softmax 分块计算（tiling），让中间结果留在 SRAM，**避免 HBM 往返**——把 $O(S^2)$ 的 HBM 流量降到 $O(S^2 \cdot d_{head}/M_{SRAM})$。FlashAttention-2 进一步优化并行度，达到接近理论峰值的 FLOP/s。

*图 6-1：标准 Attention vs FlashAttention 的数据流*

```mermaid
flowchart TB
    subgraph Std["标准 Attention"]
        S1["Q,K,V 从 HBM 读"] --> S2["S×S 分数矩阵写回 HBM"]
        S2 --> S3["softmax 再从 HBM 读"]
        S3 --> S4["输出写回 HBM"]
    end
    subgraph FA["FlashAttention"]
        F1["Q,K,V 分块读入 SRAM"] --> F2["块内计算分数+softmax"]
        F2 --> F3["在线 softmax 更新"]
        F3 --> F4["输出增量写 HBM"]
    end
    style Std fill:#fdd
    style FA fill:#dfd
```

### 推理延迟的两个阶段（为第 7 章铺垫）

教材 10 章的 prefill/decode 划分：**prefill 阶段**处理整个输入 prompt（计算密集，KV cache 填充）；**decode 阶段**逐 token 生成（内存密集——每 token 要读全部权重 + 全部 KV cache）。prefill 决定 TTFT（首 token 延迟），decode 决定 TPOT（每 token 延迟）。长 prompt 的 prefill 与高并发的 decode 是两套优化目标。

## 6.2 示范例题

#### 例 6-1：计算 KV cache 内存【Bloom：应用】

**题目**：一个 32 层、32 头、head_dim 128 的模型（FP16）。计算：(a) 单请求 2048 token 的 KV cache；(b) 32 并发时的总量；(c) 与 7B 权重（FP16）对比。

**解**：套式 6-1，$b = 2$ 字节（FP16）。

(a) $M_{KV} = 2 \times 32 \times 32 \times 128 \times 2048 \times 1 \times 2 = 1{,}073{,}741{,}824$ 字节 $\approx 1.07$ GB。

(b) $\times 32$ 并发 $= 34.4$ GB。

(c) 7B 权重 FP16 $= 7 \times 10^9 \times 2 = 14$ GB。**KV cache（34.4 GB）是权重的 2.5 倍**。

结论：高并发推理的内存大头是 KV cache 而非权重——PagedAttention 与 KV cache 量化因此是关键优化。

**回顾**：这道题用到了 KV cache 的"随序列与并发线性增长"性质——它解释了推理内存墙与训练不同的原因。

**验证**：✅ 已验证（Python 复算，结果一致）

```python
n_layers, n_heads, head_dim, seq, batch = 32, 32, 128, 2048, 32
b = 2  # FP16
M = 2 * n_layers * n_heads * head_dim * seq * batch * b
print(f"32并发 KV cache = {M/1e9:.1f} GB")          # 34.4 GB
print(f"7B 权重 = {7e9*2/1e9:.0f} GB")               # 14 GB
```

#### 例 6-2：FlashAttention 的带宽收益【Bloom：应用】

**题目**：序列长度 $S = 4096$，head_dim $d = 128$，FP16。标准 Attention 需要把 $S \times S$ 分数矩阵写 HBM 再读回（两次往返）；FlashAttention 用分块把 HBM 流量降到 $O(S^2 d/M_{SRAM})$（设 SRAM 192 KB，实际流量约标准版的 $1/16$）。估算标准版 vs FlashAttention 的 HBM 流量。

**解**：标准版：分数矩阵 $4096 \times 4096$ 元素 $\times 2$ 字节 $= 32$ MB，写一次读一次 $= 64$ MB 流量。

FlashAttention：约 $64/16 = 4$ MB（$O(S^2 d/M_{SRAM})$ 分块后流量降低一个数量级以上）。

在内存受限区（第 4 章 roofline），流量降 16 倍 ≈ 延迟降 16 倍——这就是长序列 attention 提速的核心。注意这只是流量估计；实际收益还受 SRAM 容量与分块策略影响。

**回顾**：这道题用到了 roofline 的"内存受限时流量即时间"——FlashAttention 的收益本质是减少 HBM 往返。

**验证**：✅ 已验证（数量级手算交叉核对：$4096^2 \times 2$ 字节 $= 32$ MB，往返 64 MB，$\div 16 = 4$ MB）

## 6.3 引导练习

#### 例 6-3：长上下文的内存决策（引导练习）【Bloom：分析】

**题目**：模型同例 6-1（KV cache 单 token 约 0.52 MB/请求）。一个 128K 上下文服务，预算单请求 KV cache 不超过 32 GB。分析：(a) 是否可行？(b) 若不可行，给出两条可行的工程方案（各说明代价）。

<details><summary>提示 1（方向）</summary>

先算 128K token 单请求的 KV cache（用例 6-1 的每 token 单位成本），再对比 32 GB 预算。

</details>

<details><summary>提示 2（关键步骤）</summary>

单 token KV cache $= 2 \times 32 \times 32 \times 128 \times 2 = 0.52$ MB；128K token $= 0.52 \times 131072 = 68.7$ GB > 32 GB。方案：KV cache offload 到 host DRAM/NVMe（代价：每 token 延迟上升，block 要搬回 HBM）；或 KV cache 量化（FP16→INT8，内存减半到 34 GB，仍超；INT4 到 17 GB 可行，代价精度损失）；或减少头数/层数（模型改动，代价质量）。

</details>

<details><summary>完整解答</summary>

**解**：(a) 计算单请求 128K token：每 token KV cache $= 2 \times 32 \times 32 \times 128 \times 2$ 字节 $= 0.52$ MB；$0.52 \text{ MB} \times 131{,}072 = 68.7$ GB > 32 GB 预算 → **不可行**。

(b) 三条工程方案：
1. **KV cache offload**（教材 10 章方案）：把不活跃的 cache block 卸载到 host DRAM 或 NVMe，需要时搬回 HBM。代价：每 token 延迟显著上升（cache 搬运时间），适合对延迟不敏感的后台任务。
2. **KV cache 量化**：FP16 → INT8 内存减半（34 GB，仍超预算）；INT4 约 17 GB 可行。代价：量化误差可能影响生成质量；需要校准与评估。
3. **架构层减少**：Grouped-Query Attention（GQA，多个 query 头共享一组 KV 头）直接把 KV 维度降数倍。代价：需重新训练/微调模型。

**验证**：✅ 已验证（数值 Python 复核：$0.52 \times 131072 / 1e9 = 68.7$ GB；方案均为教材 10 章工程手段）

</details>

## 6.4 独立习题

#### 习题 6-1【Bloom：应用】

**题目**：一个 48 层、8 组 Grouped-Query Attention（每组 1 个 KV 头、head_dim 128、共 8 个 KV 头）的模型，FP16。计算单请求 4096 token 的 KV cache 内存，并与标准 48 头 MHA（其余相同）对比，说明 GQA 省了多少。

#### 习题 6-2【Bloom：理解】

**题目**：用自己的话解释：为什么 PagedAttention 能同时消除"预分配浪费"和"请求间无法共享"两个问题？它和操作系统的虚拟内存分页有哪些对应关系？

#### 习题 6-3【Bloom：评价】

**题目**：一个 7B 模型推理服务：权重 14 GB（FP16）、峰值 256 并发、平均请求 2048 token（KV cache 约 1 GB/请求）。GPU 显存 80 GB。方案 A：PagedAttention（按需分配，实际峰值占用为理论 60%）；方案 B：静态预分配（每个请求按 4096 token 上限预留）。分析两个方案的显存占用与并发上限，论证为何 PagedAttention 能服务更多并发。

## 本章阅读材料

**必读教材章节**：*Machine Learning Systems* Vol II 第 10 章（Inference at Scale）——KV cache 与内存管理（10.4）、推理存储
链接：https://mlsysbook.ai/vol2/

| 材料 | 链接 | 重点信息 |
|---|---|---|
| Kwon et al. 2023, *PagedAttention / vLLM* | https://arxiv.org/abs/2309.06180 | KV cache 分页管理：固定块、块表、按需分配；消除内部/外部碎片、支持前缀共享；吞吐提升 2-4 倍 |
| Dao et al. 2022, *FlashAttention* | https://arxiv.org/abs/2205.14135 | 分块 softmax 把中间矩阵留在 SRAM；HBM 流量从 $O(S^2)$ 降到 $O(S^2 d/M_{SRAM})$ |
| Dao 2023, *FlashAttention-2* | https://arxiv.org/abs/2307.08691 | 改进并行度与工作划分，接近理论峰值 FLOP/s |
| Vaswani et al. 2017, *Attention Is All You Need* | https://arxiv.org/abs/1706.03762 | Transformer 原始论文——Attention 机制与 KV 结构的源头 |

**重点**：KV cache 公式 $M_{KV} = 2 \times n_{layers} \times n_{heads} \times d_{head} \times S \times B \times b$；高并发/长上下文下 KV cache 超过权重成为内存大头；PagedAttention 是 OS 分页思想搬进 GPU 的经典案例。

## 本章小结

**核心结论**：
1. KV cache 内存公式：$M_{KV} = 2 \times n_{layers} \times n_{heads} \times d_{head} \times S \times B \times b$——随序列与并发线性增长。
2. 高并发/长上下文下 KV cache 超过权重成为推理内存大头（7B 模型 32 并发：34 GB vs 14 GB）。
3. PagedAttention 把分页思想搬进 KV cache：按需分配、消除碎片、支持前缀共享。
4. FlashAttention 用分块（tiling）把中间矩阵留在 SRAM，HBM 流量降一个数量级以上。
5. 推理两阶段：prefill（计算密集，定 TTFT）与 decode（内存密集，定 TPOT）。

**与持久理解的呼应**：本章推进了「学生将理解：推理与训练的系统约束不同（训练重吞吐、推理重延迟），serving 层的优化（连续批处理、KV cache、投机解码）都服务于各自的性能目标」——KV cache 的内存特征与 prefill/decode 划分是这条持久理解的第一块基石。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 计算给定模型架构的 KV cache 内存，说明它如何随序列长度与并发增长 → 拿不准就重读 6.1，自测：习题 6-1
- [ ] 解释连续批处理与 KV cache 分页（PagedAttention）的机制与适用场景 → 自测：习题 6-2
- [ ] 比较标准 Attention 与 FlashAttention 的内存/带宽特征，说明各自解决什么问题 → 自测：习题 6-3

**下一章预告**：KV cache 是内存问题，但服务层的优化不止于此——第 7 章进入 Serving LLMs：连续批处理、投机解码、推理全栈与延迟预算分解。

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
