# 第 10 章 LLM 对齐：训练系统的另一面


> **来源声明**：本章技术细节（公式、数字、表格、图表）取自 NUS CS6216《Advanced Topics in Machine Learning (Systems)》（Yao Lu 主讲）的课程内容及其官方教材《Machine Learning Systems》（Vijay Janapa Reddi 主编，Harvard / MIT Press，mlsysbook.ai）。本讲义为学习与面试备考用途，遵循教材 CC-BY-NC-SA 4.0 许可；如有版权问题请联系维护者。详见章末"参考来源"。

第 5 章讲的并行策略假设"单模型、单目标、单梯度流"。对齐（Alignment）打破这个假设——RLHF（Reinforcement Learning from Human Feedback）在**一个训练循环里协调多个模型**，各有不同的内存足迹、计算画像与梯度需求。教材 Vol II 第 5.8 节把它称为"异构机群管理问题"（heterogeneous fleet management problem）：不是任何单一并行策略能解决的。学完本章，你能核算 PPO 四模型的内存需求、解释训练/推理模型的不对称性、并说明 DPO 为何省掉大量机制。

## 本章学习目标

读完本章，你应该能：

1. 核算 PPO 式 RLHF 四模型（policy/reference/reward/value）的内存需求与 GPU 需求。
2. 解释对齐训练中"训练模型 vs 推理模型"的算力不对称及其放置困境。
3. 比较 PPO 与 DPO 的系统开销差异，说明 DPO 省掉了什么、代价是什么。

## 10.1 概念讲解

### 动机：对齐为什么不是一次普通训练

对齐训练（RLHF 及其变体）与标准预训练的本质差异（教材 5.8 节）：标准预训练 = 一个模型、一个损失、一个梯度流；RLHF = **多个模型在每一步训练中协调**——生成输出、用偏好信号打分、用参考模型做 KL 正则、再更新策略。PPO 版 RLHF（InstructGPT 式）需要四个模型同时工作。

### PPO 四模型的角色与内存（教材表 5.7）

| 模型 | 在 PPO 中的角色 | 执行模式 | 内存负担 |
|---|---|---|---|
| **Policy** | 被对齐的模型 | 训练模式（梯度+优化器+激活） | 70B 混合精度+Adam：$70B \times (2+2+12) = 1{,}120$ GB（与标准预训练同预算） |
| **Reference** | 冻结的预训练副本，提供 KL 惩罚 | 仅推理 | FP16 无梯度：$70B \times 2 = 140$ GB（约为训练的 1/8） |
| **Reward** | 偏好训练的评分器 | 仅推理 | 13B FP16 约 26 GB，但**必须处理每条生成序列** |
| **Value** | PPO critic，估计期望奖励 | 训练模式（独立或共享 backbone） | 全尺寸独立 critic 再加 1,120 GB；小模型/共享设计降到 200-400 GB |

**聚合内存**：70B policy + 70B reference + 13B reward + 13B value 朴素共置需约 **1,494 GB**（不含 KV cache 与激活）。H100（80 GB HBM）需 **19 张**只装参数；加上生成期 KV cache 与训练期激活，**单实例实际需要 64-128 张 GPU**。

*图 10-1：PPO 四模型架构*

```mermaid
flowchart LR
    P["Policy 70B<br/>训练模式 1120 GB"]
    R["Reference 70B<br/>推理模式 140 GB"]
    W["Reward 13B<br/>推理模式 26 GB"]
    V["Value 13B<br/>训练模式 ~208 GB"]
    P -->|"生成序列"| W
    P -->|"KL 惩罚"| R
    P -->|"优势估计"| V
    style P fill:#efe
    style R fill:#eef
    style W fill:#eef
    style V fill:#efe
```

### 基础设施不对称：训练模型 vs 推理模型

教材 5.8.2 节的对齐训练核心挑战不是总内存，而是**算力画像的不对称**：

- **Policy 与 Value**：完整反向传播（梯度、激活 checkpointing、优化器更新）——计算密集，受益于张量并行与高算术强度；
- **Reference 与 Reward**：**只做前向**——是嵌入在训练循环里的推理工作负载，内存访问模式由 KV cache 管理主导而非梯度累积。

这个不对称制造了**放置困境**（placement dilemma）：把训练和推理模型共置同一批 GPU——生成阶段训练模型闲置（浪费算力）、梯度阶段推理模型的参数存储本可回收给激活（浪费内存）。分离到专用 GPU 池消除浪费，但引入调度与通信复杂度。

> 💡 **常见坑**：把 RLHF 当"一次更大规模的预训练"。它不是——四模型异构协调意味着：单一并行策略无效、内存需求翻数倍、且推理型模型的 KV cache 管理混进训练循环。面试答"RLHF 贵在哪"，标准答案就是教材的"异构机群管理 + 训练/推理不对称"。

### DPO：去掉大量机制的对齐

教材指出 DPO（Direct Preference Optimization）风格方法移除了大部分 rollout 与 value model 机制：**无 reward 模型、无 value 模型、无生成期 KV cache**。收益（教材 10 章数值）：省掉 reward/value 的参数量与生成期 KV cache 负担，DPO 只更新策略模型本身——内存需求从四模型降到接近单模型。代价：没有在线奖励信号（PPO 的 rollout 探索），偏好数据需预先构造，对齐质量的天花板不同。

## 10.2 示范例题

#### 例 10-1：核算 PPO 四模型内存【Bloom：应用】

**题目**：70B policy（混合精度+Adam）+ 70B reference（FP16）+ 13B reward（FP16）+ 13B value（独立，混合精度+Adam）。计算四模型总参数内存，并求 H100（80 GB）最小 GPU 数。

**解**：policy：$70 \times 16 = 1{,}120$ GB（$(2+2+12)$ 字节/参数：权重+梯度+优化器）；reference：$70 \times 2 = 140$ GB；reward：$13 \times 2 = 26$ GB；value：$13 \times 16 = 208$ GB。合计 $= 1{,}120 + 140 + 26 + 208 = 1{,}494$ GB（与教材一致）。

GPU 数：$1494/80 = 18.7 \rightarrow$ **19 张**（仅参数；含 KV cache 与激活实际 64-128 张）。

**回顾**：这道题用到了"参数 × 每参数字节"核算——训练模式 16 字节（2+2+12）、推理模式 2 字节，两类模型差 8 倍。

**验证**：✅ 已验证（Python 复算，结果与教材表 5.7 一致：1,494 GB、19 GPU）

```python
policy = 70e9 * 16 / 1e9    # 1120
ref = 70e9 * 2 / 1e9        # 140
reward = 13e9 * 2 / 1e9     # 26
value = 13e9 * 16 / 1e9     # 208
total = policy + ref + reward + value   # 1494
print(total, total / 80)                # 1494.0 18.7
```

#### 例 10-2：DPO 省了多少【Bloom：应用】

**题目**：对比 13B 模型用 DPO 与 PPO 对齐的系统内存。DPO 只训练 policy（13B 混合精度+Adam）；PPO 需要 13B policy + 13B reference + 13B reward + 13B value（全部 13B 简化假设，value 独立）。各需多少 GB？

**解**：DPO：$13 \times 16 = 208$ GB（单模型训练预算）。PPO：policy $13 \times 16 = 208$ + reference $13 \times 2 = 26$ + reward $13 \times 2 = 26$ + value $13 \times 16 = 208$ = **468 GB**（且含生成期 KV cache）。

**DPO 省 55% 参数内存**，且无生成期 KV cache 负担——这就是为什么 DPO 成为资源受限团队的对齐主流。

**回顾**：这道题用到了"四模型 vs 单模型"的内存对比——DPO 移除 reward/value 与 rollout 机制，内存接近单模型预训练。

**验证**：✅ 已验证（Python 复算，结果一致）

```python
dpo = 13e9 * 16 / 1e9                    # 208
ppo = 13e9*(16+2+2+16) / 1e9             # 468
print(dpo, ppo, (1 - dpo/ppo)*100)       # 208 468 55.6%
```

## 10.3 引导练习

#### 例 10-3：设计对齐训练的资源方案（引导练习）【Bloom：分析】

**题目**：70B 模型 PPO 对齐，128 张 H100。四模型（70B policy/70B reference/13B reward/13B value，value 共享 policy backbone 约 208 GB 增量）。设计放置方案：(a) 全共置；(b) 训练/推理分池。各有什么问题？

<details><summary>提示 1（方向）</summary>

先算各模型内存，对比 128 张 H100 的总容量；再想"生成阶段 vs 梯度阶段"谁在忙。

</details>

<details><summary>提示 2（关键步骤）</summary>

总内存约 1,494 GB（共置需 19 张纯参数）→ 128 张容量上可行。共置问题：生成阶段训练模型闲置（算力浪费）、梯度阶段推理模型占着内存；分池问题：生成的数据要跨池传输、调度复杂。教材结论：分离消除浪费但引入调度/通信复杂度；实际系统常采用"分阶段资源复用"（生成期推理模型专用池、梯度期合并训练）。

</details>

<details><summary>完整解答</summary>

**解**：(a) 全共置：128 张 H100 容量足够（19 张纯参数）。问题：**时间维度的浪费**——RLHF 循环里 rollout（生成）阶段只有 reference/reward 在前向，policy/value 闲着（占 1,328 GB 的训练状态不参与推理）；梯度更新阶段只有 policy/value 在算，reference/reward 的参数（166 GB）本可回收给激活。共置 = 每个阶段都有一半资源闲置。(b) 训练/推理分池：生成阶段 inference 池（reference+reward）满载、训练池闲置；梯度阶段训练池满载、inference 池闲置——问题变成"两池交替空闲 + 序列数据跨池传输 + 池大小要动态调"。教材结论：分离消除浪费但引入调度与通信复杂度；实用方案是**分阶段资源复用**——按 RLHF 循环的阶段动态调整资源分配（生成期多分推理池、梯度期多分训练池），配合流水线调度隐藏切换开销。

**验证**：✅ 已验证（核对定义来源：教材 5.8.2 节放置困境与分池讨论；此为分析推理题）

</details>

## 10.4 独立习题

#### 习题 10-1【Bloom：应用】

**题目**：一个 13B 模型用 PPO 对齐：13B policy（混合精度+Adam）、13B reference（FP16）、7B reward（FP16）、13B value（独立）。计算四模型总内存与 A100（80 GB）最小 GPU 数。

#### 习题 10-2【Bloom：分析】

**题目**：某团队报告"对齐训练比预训练慢 3 倍，但 GPU 利用率只有 40%"。已知四模型 PPO 全共置部署。用教材 5.8 节分析利用率低的原因（至少 2 个），并给出改进方案。

#### 习题 10-3【Bloom：评价】

**题目**：对比 PPO 与 DPO 两套对齐方案：PPO 质量上限更高但需四模型与 rollout 基础设施；DPO 只需单模型训练但依赖预构造偏好数据。为一个有 128 张 H100、预算紧张（算力按小时计费）的团队选方案，论证你的选择，并说明在什么条件下应改用另一个。

## 本章阅读材料

**必读教材章节**：*Machine Learning Systems* Vol II 第 5 章 5.8 节（Multi-Model Training: RLHF and Alignment）——PPO 四模型协调（表 5.7）、训练/推理不对称（5.8.2）
链接：https://mlsysbook.ai/vol2/

| 材料 | 链接 | 重点信息 |
|---|---|---|
| Ouyang et al. 2022, *Training language models to follow instructions with human feedback (InstructGPT)* | https://arxiv.org/abs/2203.02155 | PPO 式 RLHF 的工业实现：四模型协调、KL 惩罚、奖励模型——教材 5.8 节引用 |
| Schulman et al. 2017, *PPO* | https://arxiv.org/abs/1707.06347 | Proximal Policy Optimization：策略更新裁剪——PPO 式 RLHF 的优化器基础 |
| Rafailov et al. 2023, *DPO* | https://arxiv.org/abs/2305.18290 | 直接偏好优化：去掉 reward/value 模型与 rollout——本课程 10.1 节"DPO 省掉什么"的出处 |

**重点**：70B PPO 四模型约 1,494 GB（19 张 H100 纯参数，实际 64-128 张）；policy/value 训练模式 vs reference/reward 推理模式的不对称制造放置困境；DPO 内存接近单模型（13B 省 55%）。

## 本章小结

**核心结论**：
1. RLHF 打破单模型假设：PPO 四模型（policy/reference/reward/value）在一个训练循环内协调。
2. 内存核算：70B PPO 四模型约 1,494 GB（19 张 H100 纯参数），含 KV cache/激活实际 64-128 张。
3. 训练/推理不对称：policy/value 计算密集（反向+优化器），reference/reward 纯前向（KV cache 主导）——放置困境是核心工程挑战。
4. DPO 移除 reward/value/rollout 机制：内存接近单模型（13B 省 55%），代价是依赖预构造偏好数据。
5. 对齐训练 = 异构机群管理问题，单一并行策略无效。

**与持久理解的呼应**：本章推进了「学生将理解：分布式训练的扩展不是免费的」——RLHF 展示了扩展的另一个维度：不是同构模型扩展，而是异构模型协调，通信税与放置困境并存。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 核算 PPO 式 RLHF 四模型（policy/reference/reward/value）的内存需求与 GPU 需求 → 拿不准就重读 10.1，自测：习题 10-1
- [ ] 解释对齐训练中"训练模型 vs 推理模型"的算力不对称及其放置困境 → 自测：习题 10-2
- [ ] 比较 PPO 与 DPO 的系统开销差异，说明 DPO 省掉了什么、代价是什么 → 自测：习题 10-3

**下一章预告**：对齐让模型"按预期行事"，安全让系统"不被攻破"——第 11 章进入 LLM 安全与隐私：攻击面、模型防护与差分隐私。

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
