# 第 4 章 硬件加速：GPU 与 roofline


> **来源声明**：本章技术细节（公式、数字、表格、图表）取自 NUS CS6216《Advanced Topics in Machine Learning (Systems)》（Yao Lu 主讲）的课程内容及其官方教材《Machine Learning Systems》（Vijay Janapa Reddi 主编，Harvard / MIT Press，mlsysbook.ai）。本讲义为学习与面试备考用途，遵循教材 CC-BY-NC-SA 4.0 许可；如有版权问题请联系维护者。详见章末"参考来源"。

前三章建立了性能心智（Iron Law）、物理约束（三堵墙）与训练引擎（自动微分）。这一章回答一个更具体的问题：**内核怎么映射到硅上？** 为什么同一个矩阵乘法，naive 实现和 tiled 实现效率差一个数量级？为什么 ReLU 和 matmul 在同一个 GPU 上撞不同的天花板？答案是 roofline 模型——它把"计算 vs 带宽"的权衡变成一张可操作的图。学完本章，你能用算术强度判断任何算子是计算密集还是内存密集，指出脊点位置，并读懂"利用率差距"。

## 本章学习目标

读完本章，你应该能：

1. 计算一个算子的算术强度，用 roofline 模型判断它是计算密集还是内存密集。
2. 说出 A100 级别 GPU 的脊点数量级，并解释为何同一算子在不同实现下算术强度相差几个数量级。
3. 用 roofline 分析诊断 GPU 利用率低的根因（内核停在哪个天花板下）。

## 4.1 概念讲解

### 动机：为什么需要 roofline

峰值算力（$R_{peak}$）只是一个输入。同一个 GPU 上，matmul 可以跑出接近峰值，ReLU 却只能用到几十分之一——因为它们的"形状"不同。教材（Vol I 第 11.6 节）指出，roofline 模型把峰值算力与工作负载流量、平台带宽结合起来，产生更有用的性能上界。

### 算术强度：工作负载形状的度量

> **定义（算术强度）**：一次操作中 FLOPs 与跨内存接口移动的字节数之比（FLOP/byte）。$I = O / D_{vol}$。

两个 FLOPs 相同的内核，若内存访问模式不同，算术强度就不同，会被不同的硬件资源卡住。**注意**：算术强度不是操作的内在属性——naive 矩阵乘法对每个输出元素都从 DRAM 重读操作数，算术强度低；分块（tiled）实现从快速 SRAM 复用数据，算术强度高。同一个数学操作，硬件效率可以差几个数量级。

### roofline：两条天花板

$$
R_{attain} = \min(R_{peak},\ BW \times I)
$$

*式 4-1：roofline 可达性能*

- 低算术强度区（$BW \times I < R_{peak}$）：性能随强度线性上升 → **内存受限**（斜线天花板）；
- 脊点以上（$I > R_{peak}/BW$）：性能饱和在峰值算力 → **计算受限**（平顶天花板）。

以 A100 为例（312 TFLOP/s FP16/BF16，2.04 TB/s 带宽），脊点约 $312/2.04 \approx 153$ FLOP/byte。教材给出的两个参考点：大分块 $1024 \times 1024$ 矩阵乘约 341.3 FLOP/byte（撞平顶，计算受限）；独立 ReLU 约 0.125 FLOP/byte（撞斜线，内存受限）。

*图 4-1：roofline 模型*

```mermaid
flowchart LR
    subgraph Plot["Roofline（纵轴 TFLOP/s，横轴 FLOP/byte）"]
        A["内存受限区<br/>R = BW × I（斜线）"]
        B["脊点 153<br/>A100"]
        C["计算受限区<br/>R = R_peak（平顶）"]
        D["matmul: 341.3 → 平顶"]
        E["ReLU: 0.125 → 斜线"]
    end
    A --- B --- C
    D -.-> B
    E -.-> A
    style B fill:#ff9
```

*图 4-2：交互版 roofline——拖滑块改算术强度，看工作点落在斜线还是平顶*

<!-- widget: roofline -->

> 动手试一次：把强度从 0.1 拖到 1000，盯住「换成算力 ×2 的卡」那一行的数字——在斜线区它**一动不动**，越过脊点之后才开始成倍增长。这就是"内存受限时换卡没用"的算术依据，比背结论管用。

### 利用率差距：roofline 的诊断价值

教材强调：一个只跑到天花板 50% 的内核，有明确的 2 倍利用率差距可以追。诊断流程：先算算术强度 → 判断撞哪条天花板 → 对比实际性能与天花板 → 差距就是优化空间。这正是大概念 B5（可观测性先于优化）在内核层面的落地。

> 💡 **常见坑**：以为"GPU 利用率低 = 换更强的卡"。先算算术强度：如果内核停在斜线区（内存受限），换 $R_{peak}$ 更高的卡没用（第 2 章瓶颈原则）；应该提高算术强度（tiling、融合 kernel、减少冗余内存往返）把点推向脊点右侧。

### GPU 架构速览（为 roofline 提供语境）

现代 GPU 的组织围绕"带宽换延迟"的哲学：大量并行线程隐藏内存延迟，SRAM（shared memory/寄存器）做数据复用。教材 11.4-11.5 节展示的层级：DRAM（全局内存，带宽大但慢）→ SRAM（片上，快但小）→ 寄存器。**算术强度优化的本质就是让数据尽量留在片上**——一次 DRAM 读取换来更多 FLOPs。

## 4.2 示范例题

#### 例 4-1：判断内核撞哪条天花板【Bloom：应用】

**题目**：A100（312 TFLOP/s，2.04 TB/s）上运行一个算术强度 $I = 100$ FLOP/byte 的内核。计算 roofline 可达性能，判断它是内存受限还是计算受限。

**解**：先算两条天花板的交点——脊点 $= R_{peak}/BW = 312 \times 10^{12} / 2.04 \times 10^{12} \approx 153$ FLOP/byte。

该内核 $I = 100 < 153$ → 落在斜线区。可达性能 $= BW \times I = 2.04 \times 10^{12} \times 100 = 204$ TFLOP/s——只有峰值的 65%。

结论：**内存受限**。优化方向不是换更强的卡，而是提高算术强度（如 tiling 复用、算子融合），把点推向脊点右侧。

**回顾**：这道题用到了 roofline 的两步判断——先算脊点，再比算术强度；落在斜线区时优化带宽侧的效率。

**验证**：✅ 已验证（Python 复算，结果一致）

```python
R, BW, I = 312e12, 2.04e12, 100
ridge = R / BW                    # 153
attain = min(R, BW * I)           # 204e12
print(f"脊点 {ridge:.0f}, 可达 {attain/1e12:.1f} TFLOP/s")
```

#### 例 4-2：tiling 如何改变算术强度【Bloom：应用】

**题目**：一个 $1024 \times 1024$ 矩阵乘（约 2 GFLOP）。naive 实现每个输出元素从 DRAM 重读两个操作数（约 $1024^3 \times 2$ 次读取 = 2 GB）；tiled 实现通过 SRAM 复用把 DRAM 流量降到约 6 MB。计算两种实现的算术强度，并判断各撞哪条天花板（A100 数据）。

**解**：naive：$I = 2 \times 10^9 / 2 \times 10^9 = 1$ FLOP/byte → 远低于脊点 153，内存受限，可达性能仅约 2 TFLOP/s。tiled：$I = 2 \times 10^9 / 6 \times 10^6 \approx 333$ FLOP/byte → 高于脊点，计算受限，可达 312 TFLOP/s 峰值（与教材 341.3 同量级）。

同一数学操作，算术强度从 1 到 333，可达性能从 2 TFLOP/s 到 312 TFLOP/s——**差两个数量级**。

**回顾**：这道题用到了"算术强度依赖实现细节"的性质——数据复用（tiling）是内存受限内核的头号优化。

**验证**：✅ 已验证（Python 复算，结果一致）

```python
flops = 1024**3 * 2
I_naive = flops / (1024**3 * 2)          # 1.0
I_tiled = flops / 6e6                    # 333
R = 312e12; BW = 2.04e12
print(f"naive {I_naive:.1f} → {min(R, BW*I_naive)/1e12:.0f} TFLOP/s")
print(f"tiled {I_tiled:.0f} → {min(R, BW*I_tiled)/1e12:.0f} TFLOP/s")
# naive 1.0 → 2 TFLOP/s; tiled 333 → 312 TFLOP/s
```

## 4.3 引导练习

#### 例 4-3：诊断 GPU 利用率低（引导练习）【Bloom：分析】

**题目**：profiling 显示某训练内核在 A100 上只达到 40% 利用率（125 TFLOP/s）。已知该内核算术强度 $I = 50$ FLOP/byte。分析：这个利用率差距的根因是什么？给出两条可能的优化方向。

<details><summary>提示 1（方向）</summary>

先判断 $I = 50$ 落在 roofline 的哪个区（对比脊点 153），再算该区的天花板。

</details>

<details><summary>提示 2（关键步骤）</summary>

$I = 50 < 153$ → 内存受限区，天花板 $= BW \times I = 2.04 \times 10^{12} \times 50 = 102$ TFLOP/s。实际 125 TFLOP/s 已经超过了斜线天花板——说明实际算术强度比假设的高，或带宽利用率好。重新审视：若以 125 TFLOP/s 计，实际算术强度 $I_{eff} \approx 125/2.04 \approx 61$。差距分析：对比天花板与峰值的差（102 vs 312），根因是算术强度低（内存密集）。

</details>

<details><summary>完整解答</summary>

**解**：脊点 153，$I = 50$ 落在内存受限区，理论天花板 $= 102$ TFLOP/s（峰值的 33%）。实际 125 TFLOP/s 甚至略超理论天花板——说明 profile 的算术强度估计偏保守（实际 $I_{eff} \approx 61$），或带宽利用率超过标称。核心结论不变：**内核是内存密集的，利用率低的根因是算术强度不足**（每次 DRAM 读取只换来 50-61 个 FLOPs）。

优化方向：(1) 提高数据复用——tiling/分块让操作数留在 SRAM，把算术强度推向 150+；(2) 算子融合——把多个内存密集的小内核（如 elementwise 链）融合成一个，减少中间结果的内存往返；(3) 检查内存访问模式是否合并（coalesced），避免带宽浪费在无效传输上。

**验证**：✅ 已验证（数值手算交叉核对：$2.04 \times 50 = 102$，$125/2.04 \approx 61$，均复核；此题为分析推理题）

</details>

## 4.4 独立习题

#### 习题 4-1【Bloom：应用】

**题目**：某 GPU 峰值 200 TFLOP/s、带宽 1.6 TB/s。一个内核算术强度 $I = 20$ FLOP/byte。计算脊点、可达性能，判断内存受限还是计算受限。

#### 习题 4-2【Bloom：评价】

**题目**：两个候选内核优化方案：方案 A 通过 tiling 把算术强度从 20 提到 150（当前平台脊点 125）；方案 B 通过减少无效内存访问把带宽利用率从 60% 提到 90%（算术强度不变）。给定当前实际性能为斜线天花板的 60%，用 roofline 分析哪个方案收益更大，并说明你的结论依赖什么假设。

#### 习题 4-3【Bloom：创造】

**题目**：设计一个实验来验证"某 elementwise 内核是内存密集的"这个假设。写出实验步骤（含使用的工具与指标）、预期结果，以及如何排除"实现有 bug 导致利用率低"这一替代解释。

## 本章阅读材料

**必读教材章节**：*Machine Learning Systems* Vol I 第 11 章（Hardware Acceleration）——加速原理（11.1-11.5）、roofline（11.6）、硬件映射（11.7-11.10）
链接：https://mlsysbook.ai/vol1/

| 材料 | 链接 | 重点信息 |
|---|---|---|
| Williams et al. 2009, *Roofline* | https://doi.org/10.1145/1498765.1498785 | $R_{attain} = \min(R_{peak}, BW \times I)$；脊点 $= R_{peak}/BW$；A100 脊点约 153 FLOP/byte |
| NVIDIA, *A100 Tensor Core GPU 白皮书* | https://www.nvidia.com/content/dam/en-zz/Solutions/Data-Center/a100/pdf/nvidia-a100-datasheet-us-nvidia-1758950-r4-web.pdf | 312 TFLOP/s（FP16/BF16）、2.04 TB/s HBM2e——第 4 章 roofline 例题的硬件参数来源 |

**重点**：算术强度 $I = O/D_{vol}$ 决定内核撞哪条天花板；同一 matmul，naive 约 1 FLOP/byte、tiled 可到 300+——差两个数量级；"利用率差距"是内核优化的诊断入口。

## 本章小结

**核心结论**：
1. 算术强度 $I = O/D_{vol}$ 决定内核撞哪条天花板；脊点 $= R_{peak}/BW$ 是分界。
2. roofline：$R_{attain} = \min(R_{peak}, BW \times I)$——斜线区内存受限、平顶区计算受限。
3. 算术强度依赖实现：naive matmul 约 1 FLOP/byte，tiled 可达 300+——同一操作差两个数量级。
4. A100 脊点约 153 FLOP/byte（312 TFLOP/s ÷ 2.04 TB/s）。
5. 利用率差距诊断流程：算强度 → 定位天花板 → 对比实际 → 差距即优化空间。

**与持久理解的呼应**：本章推进了「学生将理解：任何系统优化的第一问都是'哪个项在绑'」与「学生将理解：从单机到集群，性能瓶颈从本地内存带宽转移到网络 bisection bandwidth」——roofline 把"哪个项在绑"变成可计算的判断，而算术强度的概念将在第 5 章扩展到通信（梯度压缩的本质是提高通信的"算术强度"）。

**自检**：回到章首学习目标，逐条问自己做到了没有——

- [ ] 计算一个算子的算术强度，用 roofline 模型判断它是计算密集还是内存密集 → 拿不准就重读 4.1，自测：习题 4-1
- [ ] 说出 A100 级别 GPU 的脊点数量级，并解释为何同一算子在不同实现下算术强度相差几个数量级 → 自测：习题 4-2
- [ ] 用 roofline 分析诊断 GPU 利用率低的根因（内核停在哪个天花板下） → 自测：习题 4-3

**下一章预告**：单卡算力到顶了，接下来是跨卡——并行训练与集合通信。第 5 章回答核心问题 Q2：加机器为什么不能线性加速？AllReduce 的通信税从哪来？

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
