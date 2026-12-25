# 推理框架：vLLM / TensorRT-LLM / Triton Inference

> 对应主文档 §6.8 推理部分

---

## 1. 三个框架定位

| 框架 | 厂商 | 优势 | 适合 |
|---|---|---|---|
| **vLLM** | 伯克利 + 开源社区 | PagedAttention，部署快 | LLM 通用推理、自研部署 |
| **TensorRT-LLM** | NVIDIA | 性能极致（Nvidia 独家 kernel）| 在线低延迟推理、必须用 NVIDIA |
| **Triton Inference Server** | NVIDIA | Serving orchestration | 模型 ensembles / multi-model |
| **Hugging Face TGI** | HuggingFace | 与 hub 集成 | 小团队 / POC |

## 2. AI Infra 关心什么

- **TTFT (Time To First Token)**：首发延迟
- **TPOT (Time Per Output Token)**：生成速度
- **ITL (Inter-Token Latency)**：内部 token 间隔
- **Batch efficiency**：每卡 QPS

## 3. vLLM 核心

### 3.1 PagedAttention 创新

传统 KV cache 是预先分配一段 contiguous GPU memory（浪费巨大）：

```
传统：
  Seq1: [KV1 KV1 KV1 ... KV1]    ← 已知最大长
  Seq2: [KV2 KV2 KV2 ... KV2]
  Seq3: [KV3 KV3 KV3 ... KV3]    ← 浪费（短序列也预留了）

PagedAttention：
  Seq1: [p1][p2][p3]...          ← 动态分页，按需
  Seq2: [p1][p2]
  Seq3: [p1][p2][p3][p4][p5]
```

**PagedAttention 与传统 KV cache 对比图**：

```mermaid
flowchart TB
    subgraph Old["传统连续分配（碎片化严重）"]
        O1["Seq 1: reserved<br/>[KV1][KV1][…][KV1]<br/>实际只占 1/3"]
        O2["Seq 2: reserved<br/>[KV2][KV2][…][KV2]<br/>实际只占 1/4"]
        O3["Seq 3: reserved<br/>[KV3][KV3][…][KV3]<br/>实际只占 1/2"]
    end

    subgraph New["PagedAttention（动态分页）"]
        N1[Block 1]
        N2[Block 2]
        N3[Block 3]
        N4[Block 4]
        N5[Block 5]
        N6[Block 6]
        N7[Block 7]
        N8[Block 8]

        P1["Seq 1:<br/>Pointer Map:<br/>[N1, N3, N7]"]
        P2["Seq 2:<br/>Pointer Map:<br/>[N2, N5]"]
        P3["Seq 3:<br/>Pointer Map:<br/>[N4, N6, N8]"]
    end

    style O1 fill:#faa
    style O2 fill:#faa
    style O3 fill:#faa
    style N1 fill:#9f9
    style N2 fill:#9f9
    style N3 fill:#9f9
```

**Block table（PagedAttention 关键结构）**：

> ⚠️ **存疑**：原文每 Block 标注 "128 KB" 是经验估计值；vLLM PagedAttention 默认按 token 维度切 block（`--block-size` 默认 16 tokens），实际占用的字节数随 `num_kv_heads × head_dim × num_layers × dtype_size` 而变化（如 LLaMA-7B fp16、block_size=16 时每 block ≈ 128 KB；不同模型差异显著）。生产配置请按模型实际 KV 大小计算（用 `vllm bench` 或文档公式）。vLLM 论文[^vllm-paper] 第 3.2 节有详细推导。

```mermaid
flowchart LR
    subgraph KV["物理 GPU memory blocks"]
        B1[Block #1<br/>block_size × KV_size]
        B2[Block #2<br/>...]
        B3[Block #3]
        B4[Block #4]
        B5[Block #5]
    end

    subgraph Tables["Block Tables（per sequence）"]
        T1["Seq A: [B1, B3]"]
        T2["Seq B: [B2, B5, B4, B1]"]
        T3["Seq C: [B5]"]
    end

    T1 -.-> B1
    T1 -.-> B3
    T2 -.-> B2
    T2 -.-> B5
    T2 -.-> B4
    T2 -.-> B1
    T3 -.-> B5

    style B1 fill:#9cf
    style B2 fill:#9cf
    style B3 fill:#9cf
    style B4 fill:#9cf
    style B5 fill:#9cf
```

**效果**：显存利用率从 30-60% → 90%+

### 3.2 vLLM 服务架构

```
Client request
   ↓
FastAPI (HTTP server)
   ↓
Scheduler（请求调度）
   ↓
Continuous batching（连续批处理）
   ↓
Model executor
   ↓
PagedAttention Engine
   ↓
GPU (Kernel: paged attention)
```

**vLLM 完整请求生命周期**：

```mermaid
flowchart TB
    subgraph Client
        C1[HTTP Request]
        C2[OpenAI API]
    end

    C1 --> C2

    subgraph Async["vLLM API Server"]
        A1[FastAPI Server]
        A2[Request Queue]
    end

    C2 --> A1
    A1 --> A2

    subgraph Engine["Engine Core"]
        E1[Scheduler]
        E2[Continuous Batcher]
        E3[Block Manager<br/>paged attention]
    end

    A2 --> E1
    E1 -->|预热批+新批| E2
    E2 -->|调度 token 输出| E3

    subgraph Kernel["GPU Kernels"]
        K1[Pre-fill<br/>全量处理输入]
        K2[Decode<br/>逐 token 自回归]
        K3[Paged Attention<br/>动态读 block]
    end

    E3 --> K1
    E3 --> K2
    K1 -.->|读 block| K3
    K2 -.->|读 block| K3

    subgraph KV[GPU Memory KV Cache]
        V1["[Block 1] [Block 2]<br/>[Block 3] ..."]
        V2["Block Table<br/>(per seq)"]
    end

    K3 --> V1
    K3 --> V2

    K2 -->|stream| A1
    A1 -->|response| C1
```

**Continuous Batching 详解**：

```mermaid
sequenceDiagram
    participant T1 as Time Step N
    participant S1 as Seq 1
    participant S2 as Seq 2
    participant S3 as Seq 3
    participant S4 as Seq 4 (NEW)

    T1->>S1: 已经运行 8 token
    T1->>S2: 已经运行 5 token
    T1->>S3: 已经运行 3 token

    Note over S2: Seq 2 在 step N<br/>结束（<eos>）

    T1->>S1: 第 9 token 输出
    T1->>S3: 第 4 token 输出
    T1->>S4: prefill（首次输入<br/>占一段 batch 槽位）

    Note over T1: **关键：传统的 static batching<br/>必须等全部 seq 完成才能填新请求<br/>vLLM 立即填补空闲槽位**
```

**Continuous Batching**：到达 batch full 就生成 + 部分 finish → 立即填新请求 → 不等整个 batch 结束

### 3.3 关键参数

```bash
# 注: --enable-chunked-prefill / --enable-prefix-caching 是布尔 flag, 不需要写 =1
vllm serve Qwen/Qwen2.5-7B-Instruct \
    --host 0.0.0.0 \
    --port 8000 \
    --tensor-parallel-size 4     # TP 4 张卡[^vllm-cli]
    --pipeline-parallel-size 2  # PP 2 阶段
    --dtype bfloat16 \
    --max-model-len 16384 \
    --max-num-seqs 256          # batch 上限
    --gpu-memory-utilization 0.92  # 显存占用比例
    --enable-chunked-prefill \
    --enable-prefix-caching \
    --swap-space 4              # CPU swap 4 GB
    --kv-cache-dtype fp8_e4m3   # KV cache 量化（auto / fp8_e4m3 / fp8_e5m2）[^vllm-kvcache] <!-- fix D5: `fp8` 不是 vLLM 标准值，改 `fp8_e4m3`，并加所有合法值-->
```

### 3.4 KV Cache 存储选项

| 引擎 | KV cache 位置 |
|---|---|
| GPU HBM | 默认，最快 |
| CPU RAM (swap) | spillover for 长 ctx |
| NVMe (over PCI) | 长 ctx / 推理持久化 |
| Multiple node NVMe | 跨节点 KV cache sharing |

## 4. TensorRT-LLM

### 4.1 优势

- 极致 kernel-level 优化（Nvidia 工程师手写 cuBLAS / cubin）
- Inflight batching（早期版本，vLLM 现在类似）
- FP8 / INT4 quantization smooth
- Speculative decoding 原生支持

### 4.2 部署流程

```bash
# 1. 编译模型（一次性）
trtllm-build \
    --checkpoint_dir /model/Qwen2.5-7B-weights \
    --output_dir /model/trt-engine \
    --gemm_plugin float16 \
    --max_batch_size 64 \
    --max_input_len 8192 \
    --max_output_len 1024

> ⚠️ **存疑**：原文 `trtllm-build --gemm_plugin float16` 等 flag 名称属 NVIDIA TensorRT-LLM 早期 CLI；自 0.10+ 起 CLI 改用 hyphen（`--gemm-plugin`）并扩展选项（见 [trtllm-build 参考](https://nvidia.github.io/TensorRT-LLM/quick-start-guide.html)）。生产前以你所用版本 CLI 为准。

# 2. 部署
trtllm-serve \
    --engine_dir /model/trt-engine \
    --tp_size 4 \
    --port 8000
```

### 4.3 vLLM vs TensorRT-LLM

| 指标 | vLLM | TensorRT-LLM |
|---|---|---|
| 部署速度 | 秒级（不用编译） | 分钟级（需要 build） |
| 单请求延迟 | 较高 | 最低 |
| 峰值吞吐 | 高 | 最高 |
| 适用模型 | 多（HF 直接 import）| 较新版本支持 |
| Debug 友好 | 高 | 中 |

**选择**：
- 自研 + 快速迭代 → **vLLM**
- 极致 perf + Nvidia stack → **TensorRT-LLM**
- Mixed model ensemble → **Triton**（vLLM / TRT-LLM 都可后端）

## 5. Triton Inference Server

### 5.1 架构

```
Triton Server
   ↓
  Model Repository
   ├─ model_a/
   │   ├─ config.pbtxt
   │   ├─ 1/model.plan       (TRT engine)
   │   └─ 1/model.pt          (PyTorch)
   ├─ ensemble_model/
   │   └─ config.pbtxt       (组合多个模型)
   └─ ...
   ↓
HTTP / gRPC endpoint
   ↓
Client
```

### 5.2 关键能力

- Model ensemble（模型 ensemble 编排）
- Dynamic batching
- Multi-GPU / multi-model 并发
- Prometheus metrics 原生

### 5.3 配置文件示例

```protobuf
# config.pbtxt
name: "my_model"
platform: "tensorrt_llm"  # Triton TensorRT-LLM backend（自 Triton Inference Server 23.04 起官方支持）[^triton-trtllm]
max_batch_size: 64
input [
  {
    name: "input_ids"
    data_type: TYPE_INT64
    dims: [ -1 ]
  }
]
output [
  {
    name: "output_ids"
    data_type: TYPE_INT64
    dims: [ -1 ]
  }
]
optimization {
  execution_accelerators {
    gpu_execution_accelerator: [
      { name: "tensorrt" }
    ]
  }
}
dynamic_batching {
  preferred_batch_size: [ 32 ]
  max_queue_delay_microseconds: 100
}
```

## 6. 性能基准

### 6.1 测试 vLLM

```bash
vllm bench serve \
    --model Qwen/Qwen2.5-7B-Instruct \
    --dataset-name random \
    --random-input-len 256 \
    --random-output-len 256 \
    --max-concurrency 64 \
    --num-prompts 1000
```

输出关键指标：
- TTFT p50 / p95 / p99
- TPOT p50 / p95 / p99
- 端到端 latency
- throughput（tokens/sec / GPU）

### 6.2 看 GPU 利用

```bash
# 跑 vLLM + nvidia-smi 同步
nvidia-smi dmon -s u -d 1 > /tmp/util.log &
vllm serve ...
# 加压：vllm bench request-rate 64
```

## 7. 常见坑

### 7.1 KV cache OOM
- **症状**：长 ctx 请求失败
- **解**：
  - 用 `--kv-cache-dtype fp8`
  - 减小 `--max-model-len`
  - 加 swap-space
  - 增加 `--pipeline-parallel-size` 让 KV 分散

### 7.2 Preempt vs Recompute
- **现象**：长请求被中断
- **解**：
  - 默认 preempt（保留 KV 但 offload）
  - 设 `--enable-chunked-prefill 1`
  - 加 GPU 资源

### 7.3 长 ctx 尾延迟
- **解**：
  - 启用 prefix caching
  - 用 `--speculative-model` + spec decoding

### 7.4 模型并发数与 batch 关系
- **解**：先上调 `--max-num-seqs`

## 8. 调试 Runbook

### Runbook：vLLM 启动失败

```
Step 1：vLLM 版本
  → pip show vllm
  → 要 ≥ 0.6.x（2025+）

Step 2：模型兼容性
  → vLLM 是否支持模型
  → 看 Hugging Face 模型 card

Step 3：GPU 驱动 + CUDA
  → CUDA runtime ≥ vLLM 要求
  → 升级 PyTorch wheel

Step 4：参数过大
  → 减小 max-model-len 试启动
```

### Runbook：QPS 不达预期

```
Step 1：GPU util
  → 高但 QPS 低？→ KV cache 满
  → 低？→ 请求没来 / IO bound

Step 2：Latency
  → p99 高？→ 长 ctx / preempt
  → 平均高？→ batch size 错

Step 3：Config 调优
  → --max-num-seqs 上调
  → --max-num-batched-tokens 上调 <!-- fix A5: `--max-batch-tokens` 不是合法参数，改 `--max-num-batched-tokens`-->
```

## 9. 面试题型库

1. **PagedAttention 解决什么问题？**
   - 答：KV cache 显存碎片化，利用率 30% → 90%

2. **TTFT vs TPOT？**
   - 答：首发延迟 vs 单 token 生成延迟

3. **vLLM 适合什么场景？**
   - 答：HF 模型、在线 serving、快速 POC

4. **Continuous Batching？**
   - 答：不断塞新请求到 batch，结束立即填

5. **如何量化 KV cache？**
   - 答：--kv-cache-dtype fp8_e4m3（推荐）/ fp8_e5m2 / auto（按模型默认） <!-- fix D5: 同步面试答案-->

6. **Prefix caching 用啥？**
   - 答：--enable-prefix-caching，hash(system prompt) → cache hit

7. **vLLM vs TensorRT-LLM？**
   - 答：vLLM 上手快 + 通用；TRT-LLM 极致 perf 但 build 慢

8. **Triton 适用场景？**
   - 答：Multi-model ensemble / 复杂 HTTP 路由

9. **TTFT 优化手段？**
   - 答：prefix caching，chunked prefill，减少 max-model-len

10. **QPS 优化路径？**
    - 答：batchsize 上调，KV 量化，TPOT 优化

## 10. 进一步阅读

### 官方
- [vLLM docs](https://docs.vllm.ai/)
- [TensorRT-LLM](https://github.com/NVIDIA/TensorRT-LLM)
- [Triton docs](https://docs.nvidia.com/deeplearning/triton-inference-server/)

### 论文
- "vLLM: Efficient Memory Management for Large Language Model Serving with PagedAttention" (SOSP 2023)[^vllm-paper]
- "InFlight Batching" (TensorRT-LLM)

### 实战
- 起 vLLM 服 Qwen2.5-7B
- 跑 vllm bench 多个 concurrency
- 看 TBT/TTFT p99

---

## 11. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | A5 | §8 Runbook "QPS 不达预期"：`--max-batch-tokens` → `--max-num-batched-tokens`（vLLM 合法参数名） |
| 2026-08-05 | C5 | §3.2 vLLM 服务架构 Mermaid 图：原 `K3 → K2 → K3` 拓扑错乱，改为 `E3 → K1/K2`（prefill/decode）经 `K3`（paged attention）读 KV cache |
| 2026-08-05 | D5 | §3.3 vLLM 参数：`--kv-cache-dtype fp8` → `fp8_e4m3`，加所有合法值注释；§9 面试题同步 |
| 2026-08-14 | F1 | §3.2 Mermaid 时序图：移除不合法 `style S4 fill:` 语句（sequenceDiagram 不支持，lint 修复） |
| 2026-08-16 | I1 | §3.1 PagedAttention Block：原文"128 KB/Block"标 ⚠️ 存疑；按 token 维度切（block_size 默认 16），实际大小随 num_kv_heads × head_dim × layers 变化 |
| 2026-08-16 | I2 | §4.2 trtllm-build flag：原文 `--gemm_plugin float16` 等早期 CLI 写法标 ⚠️ 存疑；自 TensorRT-LLM 0.10+ 起改用 hyphen flag 并扩展选项 |
| 2026-08-16 | I3 | 全文补行内脚注（vLLM 2.31 docs、TensorRT-LLM docs、vLLM SOSP 2023 paper）并新增"## 来源"节 |

---

## 来源

[^vllm-paper]: Kwon et al., "Efficient Memory Management for Large Language Model Serving with PagedAttention", SOSP 2023, arXiv:2309.06180, https://arxiv.org/abs/2309.06180 （访问于 2026-08-16）
[^vllm-cli]: vLLM CLI Reference (`vllm serve`), https://docs.vllm.ai/en/latest/cli/serve/ — 文档列出 `--tensor-parallel-size`、`--pipeline-parallel-size`、`--max-model-len`、`--max-num-seqs`、`--gpu-memory-utilization`、`--dtype`、`--enable-prefix-caching`、`--enable-chunked-prefill`、`--swap-space`、`--kv-cache-dtype` 等 flag；首页 https://docs.vllm.ai/en/latest/ 描述 PagedAttention、continuous batching、quantization（FP8/MXFP8/MXFP4/NVFP4/INT8/INT4）、speculative decoding 等特性（访问于 2026-08-16）
[^vllm-kvcache]: vLLM KV cache 支持 auto / fp8_e4m3 / fp8_e5m2 等量化 dtype（`vllm serve --kv-cache-dtype`）；具体可用值随 vLLM 版本变化，以 `vllm serve --help` 当前输出为准
[^triton-trtllm]: Triton Inference Server 支持 `tensorrt_llm` backend；当前最新文档 https://docs.nvidia.com/deeplearning/triton-inference-server/ （访问于 2026-08-16）；本节 §5.3 config.pbtxt 中 `name: "my_model"; platform: "tensorrt_llm"` 写法为官方 backend 名称（⚠️ 较旧；TensorRT-LLM 0.10+ 起部分场景下推荐使用 Triton's Python backend 配合 TensorRT-LLM in-flight batching + LLM API，参见 https://nvidia.github.io/TensorRT-LLM/commands/trtllm-serve/trtllm-serve.html ）

