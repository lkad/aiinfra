# 学习记录 · GPU 基础 + CUDA + 训练原理 + NCCL（2026-08-08）

> **本次会话范围**：跟随导师互动式学习，从"GPU 零基础"出发，覆盖 GPU 硬件 / CUDA / DCGM / 反向传播 / NCCL 集合通信，并补足了缺失的神经网络训练与激活函数基础。
> **对应知识库文档**：`docs/07-gpu-and-cuda.md`、`docs/06-nccl-and-collectives.md`
> **学习方式**：概念讲解 + 苏格拉底提问 + 类比记忆。以下为**复习速记版**（浓缩本次所有知识点与类比）。

---

## 0. 起点画像（本会话开始时的自评）

| 维度 | 状态 |
|---|---|
| Linux SRE 背景 | ✅ 5-8 年，K8s 网络熟练 |
| Ceph / Slurm | 半生不熟（需补面试深度） |
| GPU / CUDA / NCCL / vLLM | ❌ **零基础**（本次重点） |
| 神经网络训练原理 | ❌ 零基础（反向传播/激活函数，本次也补了） |

**定制路线**（比默认路线更聚焦短板）：
```
Week1-2  🎯 GPU/CUDA/DCGM/NCCL/vLLM（最大短板，最优先）
Week2-3  📌 Ceph 必考点速刷
Week3    📌 Slurm + K8s GPU 调度
Week4    🧪 故障实战 + 押题演练
```

---

## 2. 核心知识点与记忆类比

### 2.1 GPU 硬件架构（第 1 节）

**一句话**：CPU = 少数全能特种兵；GPU = 上万只会算数的普通兵。

| 概念 | 关键数字 | 类比 / 锚点 |
|------|---------|------------|
| SM | H100 有 132 个，每 SM 含 64 FP32 + 32 Tensor Core | ≈ 简化的 CPU core |
| HBM3 | 80 GB，3.35 TB/s | ≈ 你的 DDR5 RAM，但带宽是它的 20 倍 |
| SM 内 SRAM | 256KB/卡 | ≈ L1 cache |
| NVLink 4.0 | 900 GB/s（P2P，绕过 CPU） | ≈ CPU 间 QPI/UPI |
| PCIe Gen5 | 64 GB/s | ≈ 主板总线 |

**两个要背的倍数**：
- **NVLink vs PCIe：14 倍**（900/64）
- **NVLink vs IB（200Gbps）约：36 倍**（900/25）

**训练架构启示**：AI Infra 的所有设计都是在跟"36 倍差距"博弈——**高频通信留在 NVLink 内，低频通信放跨节点**。

### 2.2 通信重叠（藏通信）

- **双 stream 重叠**：NCCL 通信跑在独立 CUDA stream，与计算并发 → 网络慢被"藏"在计算后面。类比：CPU 等 IO 时去干别的活。
- **梯度分桶（gradient bucketing）**：算出一批梯度立刻发一批，不是等全部算完再一次性同步。
- **Amdahl 定律形态**：`计算时间 ≥ 通信时间` → compute-bound（通信被隐藏）；否则 communication-bound（被拖慢）。

### 2.3 CUDA 软件栈 + 版本对齐（第 2 节，SRE 特熟）

```
PyTorch / vLLM    ≈ 业务应用 (nginx/mysql)
torch.cuda/runtime ≈ glibc
cuDNN/cuBLAS      ≈ openssl/zlib
CUDA driver       ≈ Linux kernel  ← Driver 是内核，其余全是用户态库
```

**铁律：CUDA runtime ≤ Driver 支持的最高版本**（Driver 向后兼容）。

| Driver | CUDA runtime | cuDNN | NCCL |
|---|---|---|---|
| 555.x | 12.5 | 9.x | 2.21.x |
| 535.x | 12.2 | 8.9.x | 2.20.x |
| 470.x | 11.4 | 8.4.x | 2.15.x |

**集群 SRE 专属坑**：64 节点里 1 个 NCCL 版本不一致 → **不报错、直接 hang**（NCCL connect 阶段交换版本号，版本协商达不成共识 → 无限互等，如 TCP SYN 发出后永远等不到 ACK）。

- **排查顺序**：① NCCL_DEBUG=INFO 日志 → ② rank 全存活 → ③ 跨节点 IB/RoCE 互通（ibping）→ ④ 版本一致（pssh 批量查）

### 2.4 拓扑 / DCGM / Xid（第 3 节）

**`nvidia-smi topo -m`**（GPU 版 NUMA 图）：`NV1` 直连最快；`SYS` 走 PCIe+NUMA 最慢，TP 作业挑 NV1 相邻卡，SYS 是灾难。

**DCGM = GPU 版 Prometheus exporter**（nvidia-smi 是 top，dcgm-exporter 是 node_exporter）：
```promql
DCGM_FI_DEV_GPU_UTIL        # 计算利用率（注意：util 高 ≠ 高效）
DCGM_FI_DEV_PCIE_TX_BYTES   # 若高 → 先怀疑数据没走 NVLink（P2P 被禁 / SYS 拓扑），再认定 IO bound
DCGM_FI_DEV_XID_ERRORS / ECC
```

**Xid 错误码（背 6 个）**：

| Xid | 含义 | 动作 |
|---|---|---|
| 13 | Graphics Engine Hang | 重启应用 |
| 48 | 双位 ECC | GPU 需 reset |
| 63 | 显存物理损坏 | **换卡**（保修） |
| 74 | NVLink 错误 | 查链路 |
| **79** | GPU fallen off the bus | **必须 reboot 节点**，软件救不了 |
| 92/94 | 高位/受控 ECC | 监控即可 |

**Xid 79 应急命令顺序**（控制爆炸半径再修）：
```
cordon → drain/evict → 体检(dmesg+ipmitool+RMA) → 重启 → 验证 → uncordon → 观察 → RMA(≥3次)
# K8s: kubectl cordon/drain/uncordon
# Slurm: scontrol update NodeName=... State=DRAIN/RESUME
# 体检: dmesg | grep Xid; ipmitool sel list; nvidia-bug-report.sh
```
> ⚠️ **永远不要带着活 job 重启物理机**——先 cordon+drain 让调度器接管。

**docs/07 §4-6 的 3 个新增收获**：
1. **锁频率做基准**：`nvidia-smi -lgc/-lmc`（不锁频 = 结果不可复现）
2. **MIG vs MPS**：MIG=硬隔离（显存+算力），MPS=软共享（算力时分复用）
3. **CUDA 初始化失败排障**：环境→版本→内核模块→解决（分层排障）

### 2.5 神经网络训练基础（补课部分，最重要）

#### 训练 = 巨型自动调参
- **参数 W**：要调的旋钮（几十亿个浮点数）
- **损失 L**：衡量"现在多差"的单个指标（数值越小越好）
- **梯度 ∇L**：指示每个参数该往哪个方向动、动多大

**核心公式**：`W_new = W_old - lr × ∇L`

**下山类比**：L=海拔，正向=看坡，反向=算最陡下坡方向，更新=迈一步，循环=直到谷底。

#### 正向传播
`输入 x → 加权求和 z=Wx+b → 激活 → 预测 ŷ → 和答案比 → L`

#### 反向传播（Backprop）
- **核心目标**：算出每个参数 W 的梯度 = "把 W 动一点点，L 会变多少"
- **链式法则**：把 L 的梯度从外向内层层相乘（Unix 管道反向追溯）
- **为什么必须从后往前**：后一层的梯度信号是前一层的输入
- **每层的两样产出**：① 传给上一层的"信号 δ=∂L/∂z"（接力棒）；② 留于本层的参数梯度 ∂L/∂W（更新用）
- **更新**：W = W - lr × ∂L/∂W

**手算例子**（单神经元，可复现）：
```
x=(2,3), W=(0.5,-1), b=0.2, y=1, lr=0.1
正向: z=-1.8 → ŷ=σ(z)≈0.142 → L=(0.142-1)²=0.736
反向: dL/dŷ=-1.716 → dL/dz=-0.209 → dL/dw1=-0.418, dL/dw2=-0.627
更新: w1=0.542, w2=-0.937, 损失应变小 ✓
```

### 2.6 激活函数（是什么 / 为什么）

**本质**：**激活函数不是额外的层，是每一层的后半段**（`层 = 权重 + 激活`）。

- **为什么必须**：线性层叠加仍=线性（仿射变换），只能画直线 → 搞不定非线性可分（XOR 姊妹问题，历史铁证：Minsky 1969 单层感知机解不了 XOR → AI 寒冬；加隐层+激活可解）
- **激活无权重，训练不改它**：权重是"给料螺丝/旋钮"，激活是"固定压形模具"。训练只调权重，激活永不更新
- **数学依据**：通用逼近定理——只要有非线性激活 + 足够神经元，就能逼近任意函数

**常用激活（背这张）**：
| 函数 | 输出 | 导数在大 z | 用途 |
|---|---|---|---|
| Sigmoid | (0,1) | ≈0（饱和）| 输出层二分类 |
| tanh | (-1,1) | ≈0（饱和）| 均值为 0 |
| ReLU | [0,∞) | z>0 恒=1 | 隐层默认（防梯度消亡）|
| Leaky ReLU | R | z<0 给 0.01 | 修 ReLU 死亡 |
| GELU | R | ≈1 | LLM/Transformer 标配 |
| Softmax | 概率向量(和=1) | — | 输出层多分类 |

**选型口诀**：隐层→ReLU/GELU（导数不消失）；输出层→二分类 sigmoid / 多分类 softmax / 回归线性。

**反向里的激活**：每层每 step 出现 2 次（正向算值 + 反向算导数）。ReLU 反向 = 0/1 闸门，z≤0 的神经元梯度为 0 → "神经元死亡"的来源。

### 2.7 训练中的数据结构（图例角度很重要）

- 每层都要梯度：**反向产生"所有参数的梯度"**，即所有层的梯度拼成一个大数组
- **梯度≠单个数**，是几十亿浮点组成的大数组（= "要合并的货"）

### 2.8 多卡并行（三兄弟）+ 立体并行

| 并行 | 模型怎么分 | 数据怎么分 | 网络通信 | 频率 | 用哪条通道 |
|---|---|---|---|---|---|
| **DP 数据并行** | 不分（每卡完整模型） | 数据分开 | **全量梯度数组 AllReduce** | 每步 1 次 | 跨节点 |
| **TP 张量并行** | 每层的权重矩阵切开 | 同上 | 每层中间 z 合并（AllReduce） | **每一层 1 次** | NVLink 节点内 |
| **PP 流水线并行** | 整层分到不同卡 | 用 micro-batch 流水 | 层边界激活/梯度（点对点） | 每 microbatch 几次 | 卡间 / 跨节点 |

- **3D 并行**（真实大模型） = `DP × (PP × TP)`：DP 最外层每步全量梯度合并；PP 层间点对点；TP 层内 NVLink 高密通信。
- 单卡内部层间流动快 = "通道带宽大"；跨卡是把同样的事放到带宽更小、延迟更高的网络上做 → 这就是并行通信优化的全部意义。

### 2.9 NCCL 集合通信（第 7 课）

**NCCL = GPU 版 MPI**的集合通信库，直接 over IB/RoCE/NVLink 绕过 CPU。

**五大原语（背）**：
| 原语 | 直觉 | 训练用途 |
|---|---|---|
| **AllReduce** | sum 后人人拿完整结果 | DDP 梯度同步（核心）|
| **ReduceScatter** | 拿总和的 1/N 段 | ZeRO-1 |
| **AllGather** | 拼接（不归约）全量 | ZeRO-2 / TP |
| **Broadcast** | root 复制到全员 | 参数初始化（保一致性）|
| **AllToAll** | 第 j 人收所有第 j 段（洗牌）| MoE 路由 |

**记忆点**：AllReduce = ReduceScatter + AllGather 两步；ReduceScatter 是"AllReduce 的前半步"。

**Ring vs Tree（背公式）**：
```
Ring: T = 2(N-1)·α + 2(N-1)/N·β·size
  (两阶段各走 N-1 步：reduce-scatter + all-gather)
  α=每步延迟, β=带宽倒数, size=消息大小
Tree: T = log(N)·α + 2(N-1)/N·β·size
  (延迟只 log 级)
```

| | Ring | Tree |
|---|---|---|
| 延迟 | O(N) 线性 | O(log N) |
| 带宽利用 | 最优（全链路并行） | 中等（根热点） |
| 适合 | **大消息 >1MB** | 小消息（延迟敏感）|
| 风险 | 步数多掉速 | 根坏点/热点 |

**联想为什么 Ring 在大消息上快**：流水线接力（所有人同时传，链路并行）；小消息慢在 2(N-1) 步延迟。NCCL 默认自动选，可用 `NCCL_ALGO=Ring,Tree` 强制。

**常用环境变量**：
```bash
NCCL_IB_DISABLE / NCCL_IB_HCA / NCCL_P2P_DISABLE   # 传输层
NCCL_ALGO=Ring,Tree                                  # 选算法
NCCL_PROTO=Simple / LL128                            # 协议
NCCL_BUFFSIZE=4194304 / NCCL_NTHREADS=8             # 调优
NCCL_DEBUG=INFO / NCCL_TIMEOUT=120 / NCCL_ASYNC_ERROR_HANDLING=1  # 调试
```

---

## 3. 本次验证通过的能力项

- [x] NVLink / PCIe / IB 数量级
- [x] CUDA 版本对齐 + 集群 NCCL 版本风险
- [x] 手算单神经元反向传播
- [x] 激活函数选型 / 为什么需要 / "是不是层"的辨析
- [x] DP / TP / PP 三并行区别 + 通信对象和频率
- [x] Ring / Tree 公式与选型判断
- [x] Xid 79 应急处理 6 步 runbook

---

## 4. 待办 / 明天继续

- [ ] 读 `docs/07-gpu-and-cuda.md` §4-6 完整命令（已在会话中带过一遍，需再对得住）
- [ ] 读 `docs/06-nccl-and-collectives.md`（重点看 3.2 公式与 7 面试题库）
- [ ] **下一步课程：第 8 课 vLLM 推理框架**（还没有做）
- [ ] 无 GPU 环境，实操待 GPU 环境（Lambda/RunPod/Vast.ai）再补
- [ ] Phase 1 基础：`docs/01-linux-vfs` / `docs/02-bpf`（内容较熟，可跳过细节）

---

## 5. 本次最有价值的 3 个"心智锚点"

1. **"层 = 权重（会学） + 激活（会弯）"** —— 权重没有权重在激活里，激活没有参数，二者缺一不可。反向理解一切由此展开。
2. **"藏通信" = 双 stream 重叠 + 梯度分桶**：所有跨卡训练的性能优化，本质是在藏"36 倍差距"。
3. **"跨卡合并与单卡内链式传是完全两回事"**：单卡内部 A（层间链式）、跨卡合并 B（全层数组 AllReduce）正交。多卡并行=DP/TP/PP 选哪种 = 决定通信频率、对象、通道。

---

*本记录由导师会话生成，用于个人复习，非正式技术文档。*