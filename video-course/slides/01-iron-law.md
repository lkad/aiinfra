---
marp: true
theme: default
math: katex
paginate: true
size: 16:9
style: |
  section { font-size: 28px; }
  h1 { color: #1a56db; }
  h2 { color: #1a56db; }
---

# 第 1 章 Introduction
## AI Infra 全景与 Iron Law

AI Infra System 课程 · 仿 NUS CS6216
技术细节来源：*Machine Learning Systems*（mlsysbook.ai）

---

# 为什么先讲"性能公式"？

**两个真实失败的共同根源**

- 训练任务卡住 → 存储喂不饱加速器
- 推理请求超时 → 模型权重移动太慢

**本质**：都在消耗同一个东西 —— **时间预算**

> 数据移动、计算、系统开销，共享同一个有限的时间预算。

---

# Iron Law：一切性能问题的公理化起点

**Iron Law of ML Systems**（教材 Vol I 第 1.7 节）

$$
T = \underbrace{\frac{D_{vol}}{BW}}_{\text{数据项}} + \underbrace{\frac{O}{R_{peak} \cdot \eta_{hw}}}_{\text{计算项}} + \underbrace{L_{lat}}_{\text{延迟项}}
$$

| 项 | 含义 | 直觉 |
|----|------|------|
| 数据项 $D_{vol}/BW$ | 移动字节的时间 | 搬数据有多慢 |
| 计算项 $O/(R_{peak} \cdot \eta_{hw})$ | 做算术的时间 | 算得有多快 |
| 延迟项 $L_{lat}$ | 固定系统开销 | 每步要交的"税" |

---

# Iron Law 三要素的直觉

| 符号 | 含义 | 单位 | 直觉 |
|------|------|------|------|
| $D_{vol}$ | 数据体积 | 字节 | 要搬多少东西 |
| $BW$ | 带宽 | 字节/秒 | 搬得有多快 |
| $O$ | 运算量 | FLOPs | 要做多少计算 |
| $R_{peak}$ | 峰值算力 | FLOP/s | 硬件极限速度 |
| $\eta_{hw}$ | 利用率 | 0~1 | 硬件实际用了几成 |
| $L_{lat}$ | 固定延迟 | 秒 | 每步都要交的"税" |

**关键数字**：分布式训练里，利用率 45% 是常见水平。

---

# Napkin Math：GPT-3 训练要多久？

**教材 Napkin Math 1.1**：1024 张卡、$O = 3.14\times 10^{23}$ FLOPs、$R_{peak} = 312$ TFLOP/s、$\eta_{hw} = 45\%$

$$
T_{train} \approx \frac{O}{N_{accel} \cdot R_{peak} \cdot \eta_{hw}} = \frac{3.14 \times 10^{23}}{1024 \times 312 \times 10^{12} \times 0.45}
$$

$$\boxed{\approx 25.3 \text{ 天}}$$

**系统洞察**：利用率 45% → 60%（仅 1.33 倍提升）

$$\Rightarrow 25.3 \text{ 天} \rightarrow 19.0 \text{ 天} \qquad \text{省下 6 天}$$

> 💡 **可观测性先于优化**：不先把利用率量化，你连这 6 天在哪都不知道。

---

# D·A·M 分类法：瓶颈诊断的第一问

**Iron Law 告诉你时间花在哪，D·A·M 告诉你为什么**

| 场景 | 哪轴在绑 |
|------|---------|
| 训练集缺新钓鱼策略 → 漏检 | **Data** 数据 |
| 样本够但模型表达不了 → 学不会 | **Algorithm** 算法 |
| 流量高峰分类来不及 | **Machine** 机器 |

> 诊断逻辑：先定位是"数据没给够"、"模型不够强"还是"机器不够快"。

---

# 为什么"优化必须先诊断"（核心纪律）

**找到绑定项之前，一切优化都是盲目的**

| 系统绑定项 | 优化数据管线 | 优化计算内核 |
|-----------|------------|------------|
| 数据项（带宽不够） | ✅ 有效 | ❌ 白费 |
| 计算项（利用率低） | ❌ 白费 | ✅ 有效 |

**三大效率维度**（教材 1.8 节）：

- **算法效率**：更少操作 → 更小 $O$
- **计算效率**：贴合机器物理 → 更高 $\eta_{hw}$
- **数据选择**：更少样本 → 更小 $O$

> **一句话**：先问"哪个项在绑"，再动手优化。

---

# 本章小结

**你带走的 5 件事**

1. **Iron Law**：$T = D_{vol}/BW + O/(R_{peak}\eta_{hw}) + L_{lat}$ —— 性能问题的公理化起点
2. **三要素直觉**：搬数据、做算术、交"税"
3. **Napkin Math**：GPT-3 训练 25.3 天；利用率 +15% 点 → 省 6 天
4. **D·A·M 诊断**：瓶颈在 Data / Algorithm / Machine 哪个轴
5. **第一纪律**：先诊断、后优化

**下一章预告**：Iron Law 三项由物理约束支配——单机 memory wall → 集群 bisection bandwidth wall → 规模化 energy wall。

---

**来源与版权**

- 课程：NUS CS6216 *Advanced Topics in ML (Systems)* — https://mlsys.io/CS6216_25Sem1.html
- 教材：*Machine Learning Systems*（MIT Press）— https://mlsysbook.ai/
- 许可：CC-BY-NC-SA 4.0 · 如有版权问题请联系维护者