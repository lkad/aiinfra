# vLLM 推理全栈教程

> **对应 SVG**：[打开 SVG](diagrams/23-vllm-inference-stack.svg)
> **对应主文档**：§六 Phase 3 推理部分
> **配套知识库**：[docs/08-vllm-and-inference.md](08-vllm-and-inference.md)
> **学习目标**：能从白板画出 1 个 HTTP request 从进 vLLM 到流回 token 的 5 步完整链路，并讲清楚 PagedAttention / Continuous Batching 的工程意义

---

## 总：5 分钟理解 vLLM 推理全栈

### 1.1 一句话目标

> **让 8×H100 推理 7B 模型，TTFT ≤ 300ms，TPOT ≤ 80ms/token，吞吐比传统 static batching 高 8-23 倍。**

这个目标背后有 3 个核心难点：

| 难点 | 传统方案的问题 | vLLM 的解法 |
|---|---|---|
| **KV cache 浪费** | contiguous 预分配 → 短序列也占满长 context | PagedAttention 动态分块 |
| **GPU 空转** | 等 batch 内最长 seq 完成 → 其余已完成的等 | Continuous Batching |
| **首 token 慢** | prefill 算整个 prompt → 长 prompt 阻塞 | Chunked Prefill + Prefix Caching |

### 1.2 一次 chat 请求的总成本（理解时间预算）

```
TTFT (Time To First Token) ≈ 200-400ms:
  ┌────────────────────────────────────────────────────┐
  │ HTTP / network                                  5ms│
  │ Tokenize (BPE)                                5ms   │
  │ Prefix cache lookup (hit)                    0ms   │ ← 关键加速
  │ Prefix cache miss → 全 prompt 重新算        200ms │
  │ KV cache 写入 (分块)                          50ms  │
  │ 首 token forward                              20ms │
  │ SSE 第一个 event 发出                          5ms │
  └────────────────────────────────────────────────────┘

TPOT (Time Per Output Token) ≈ 30-80ms:
  ┌────────────────────────────────────────────────────┐
  │ 每个 token 一次 decode forward                30ms  │ ← 主要耗时
  │ PagedAttention 跨 block 计算                  5ms   │
  │ Speculative verify (可选)                    -20ms │
  │ SSE 推送                                     1ms   │
  └────────────────────────────────────────────────────┘
```

**关键洞察**：TTFT 主要耗在 prefill；TPOT 主要耗在 decode 每次 forward。vLLM 的所有优化（prefix caching、chunked prefill、speculative decoding）都瞄准这两个瓶颈。

### 1.3 5 步链路全景

```
┌────────────────────────────────────────────────────────────┐
│ ① Client 请求      HTTP POST + SSE streaming               │
│ ② Scheduler       Continuous batching, prefix lookup       │
│ ③ KV Cache        PagedAttention 动态分块                    │
│ ④ GPU Kernels     Prefill (一次) + Decode (每 token)        │
│ ⑤ Streaming       SSE 每 token 推送回 client                │
└────────────────────────────────────────────────────────────┘
```

> 📐 完整架构图（图片必须放 blockquote 外）：[打开 SVG](diagrams/23-vllm-inference-stack.svg)
> <!-- fix E_render_b: 图片必须在 blockquote 外面 -->

<img src="diagrams/23-vllm-inference-stack.svg" alt="vLLM Inference Stack" width="100%">

---

## 分：5 步链路详解

### 2.1 STEP 1 · Client 请求与认证

#### 一个 OpenAI-compatible 请求长什么样

```bash
curl http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen2.5-7B-Instruct",
    "messages": [{"role": "user", "content": "解释 PagedAttention"}],
    "stream": true,
    "max_tokens": 500
  }'
```

#### vLLM 接收后做了什么

```python
# 伪代码: vllm/entrypoints/openai/serving_chat.py
async def chat_completion(request):
    # 1. auth + rate limit (FastAPI middleware)
    user = await verify_api_key(request)
    await rate_limiter.acquire(user)

    # 2. 解析 messages
    messages = request.messages  # [{"role": "user", "content": "..."}]

    # 3. tokenize
    prompt_tokens = tokenizer.apply_chat_template(
        messages, tokenize=True
    )  # 例: [1234, 5678, ...]

    # 4. 入队 (async)
    request_id = uuid4()
    await engine.add_request(
        request_id, prompt_tokens, sampling_params
    )

    # 5. 返回 streaming response
    return StreamingResponse(
        stream_tokens(request_id),
        media_type="text/event-stream"
    )

# 核心: stream_tokens 是异步生成器, 每个 token 一次 yield
async def stream_tokens(request_id):
    async for output in engine.step():
        if output.finished:
            yield f"data: [DONE]\n\n"
        else:
            yield f"data: {json.dumps(output.token)}\n\n"
```

#### 设计要点

| 组件 | 作用 | 关键参数 |
|---|---|---|
| **FastAPI server** | HTTP/gRPC endpoint + OpenAI schema 兼容 | 默认 8000 端口 |
| **Auth middleware** | API key + JWT 验证 | 用环境变量注入 |
| **Rate limiter** | token bucket 限流 (per user/org) | 默认 100 req/s |
| **Tokenize** | chat template + BPE 编码 | pre-tokenized 缓存可省 5ms |
| **Request queue** | asyncio.Queue | backpressure 自动 |

#### 常见坑

- ❌ `stream=false`：非流式返回，首 token 延迟（TTFT）高、体验差；吞吐与是否流式无关（流式只是把已生成的 token 立即推给客户端）
- ❌ **长 system prompt**：每个请求都要 prefill，prefix cache 必须开
- ❌ rate limit 没设：单租户 1 个 client 能占满 GPU
- ❌ tokenize 没缓存：相同 prompt 反复 tokenize 浪费 CPU

### 2.2 STEP 2 · Scheduler（决定这一轮跑什么）

#### Scheduler 的 4 个核心职责

```python
# 伪代码: vllm/v1/core/sched/scheduler.py（V1 版结构，schedule() 方法）
class Scheduler:
    def schedule(self) -> SchedulerOutput:
        # 1. 找出所有 in-flight seqs (running)
        # 2. 找出所有新到达的 seqs (waiting)
        # 3. 决定本轮 (下一步):
        #    - 哪些 seqs 继续 decode
        #    - 哪些新 seqs 做 prefill
        #    - 哪些 seqs preempt (KV cache 不足时)
        # 4. 输出 batch 给 GPU 执行

        # FCFS + priority
        new_seqs = self.waiting_queue.peek(max_num_seqs)

        # 检查 KV cache 是否有足够 block
        for seq in new_seqs:
            if self.can_allocate(seq):
                self.allocate(seq)
            else:
                self.preempt_lowest_priority()  # swap 或 recompute

        # continuous batching: 完成的 seq 立刻释放 block
        for seq in self.running:
            if seq.is_finished():
                self.free(seq)
```

#### Continuous Batching 的工程意义（vLLM 最大创新）

**对比图**（见 SVG Step 3 区块）：

```
传统 static batching:
  [A: ████████] [B: ████████] [C: ████████████████████]
                    等 C 完成, A/B 的 GPU 槽位空转

vLLM continuous batching:
  [A: █] [A: █] [A: █] [A: █] [B: ██] [C: ████] [D: ███] [D: █] [D: ███]
       B 完成立即填 D, C 长就多轮, GPU 几乎不空转
```

**吞吐量对比（vLLM 官方 benchmark）**：
- Static batching: 1× QPS
- Continuous batching: 8-23× QPS（同样硬件同样显存）

#### Prefix Caching（system prompt 缓存）

```python
# 真实位置: vllm/v1/core/kv_cache_utils.py (BlockHashList / resolve_block_hashes)
# 真实实现: Merkle 链式 hash —— 每个 block 的 hash 依赖前一个 block 的 hash
#            + 本 block 的 tokens，天然支持任意长度前缀匹配（不是固定前 100）
class PrefixCache:
    def __init__(self):
        self.block_table = {}  # block_hash → block IDs

    def lookup(self, prompt_tokens) -> Optional[BlockIDs]:
        # 按 block（默认 16 tokens）计算链式 hash → 命中则跳过对应 prefill
        prev_hash = 0
        block_hashes = []
        for i in range(16, len(prompt_tokens)+1, 16):
            prev_hash = hash(prev_hash, tuple(prompt_tokens[i-16:i]))  # Merkle 链
            block_hashes.append(prev_hash)
        return self.block_table.get(block_hashes[-1])

    def store(self, prompt_tokens, block_ids):
        prev_hash = 0
        for i, bid in zip(range(16, len(prompt_tokens)+1, 16), block_ids):
            prev_hash = hash(prev_hash, tuple(prompt_tokens[i-16:i]))
            self.block_table[prev_hash] = bid
```

**实战效果**：长 system prompt（500 tokens）做 1000 次请求：
- 不开 prefix cache: 1000 × 200ms = 200s 总 prefill
- 开 prefix cache: 1 × 200ms + 999 × 0ms = 200ms 总 prefill

#### 设计要点

| 调度策略 | 适用 |
|---|---|
| **FCFS** | 默认公平 |
| **Priority + Preempt** | 高优先级客户（premium）抢低优先级 |
| **Chunked Prefill** | 长 prompt 切片，跟 decode 一起跑，减少 GPU 独占 |
| **Preempt + Recompute** | KV cache OOM 时，把低优 seq 抢占，存到 CPU memory |
| **Prefix Caching** | 系统 prompt / few-shot 模板复用 |

#### 常见坑

- ❌ **`--max-num-seqs` 太小**（如 8）：并发能力差
- ❌ **`--max-num-batched-tokens` 没调**：长 prompt + 高并发时 batch 装不下
- ❌ **`--enable-prefix-caching` 没开**：长 system prompt 场景 TTFT 翻倍
- ❌ **Preempt + Recompute 太频繁**：GPU 反复重算，p99 爆

### 2.3 STEP 3 · PagedAttention（KV cache 动态分页）

#### 传统 KV cache 的浪费

```
传统 contiguous 分配:
  Seq1 (实际 100 tokens):  [KV1 KV1 KV1 KV1 KV1 KV1 KV1 KV1]   ← 占 8 块空间, 用了 1/8
  Seq2 (实际 800 tokens):  [KV2 KV2 KV2 KV2 KV2 KV2 KV2 KV2]   ← 占 8 块空间, 用了 8/8
  Seq3 (实际 300 tokens):  [KV3 KV3 KV3 KV3 KV3 KV3 KV3 KV3]   ← 占 8 块空间, 用了 3/8

显存利用率 = (100 + 800 + 300) / (800 × 3) ≈ 50%（Naive contiguous 预留最坏情况；vLLM 论文称浪费 60-80%，即利用率 20-40%）
```

#### PagedAttention 的解法

```
PagedAttention (操作系统虚拟内存思想):
  Block Pool (固定大小 16-token):
    [B1][B2][B3][B4][B5][B6][B7][B8][B9][B10][B11][B12][B13][B14][B15][B16]

  Block Table (每个 seq 一张):
    Seq A (100 tokens): [B1, B3, B5]            ← 只占 3 块
    Seq B (800 tokens): [B2, B6, B8, B4, B7, B11, B12, B13]  ← 占 8 块
    Seq C (300 tokens): [B9, B10]               ← 占 2 块

显存利用率 ≈ 95%+ (vs 50%)
```

#### Block size 怎么选

| Block size | 优点 | 缺点 | 适用 |
|---|---|---|---|
| **8 tokens** | 细粒度，浪费少 | block table 大，metadata 开销高 | 长 context（>8K） |
| **16 tokens** (默认) | 平衡 | - | 通用 |
| **32 tokens** | block table 小，metadata 省 | 短序列浪费 | 短请求（<1K） |

#### PagedAttention Kernel 工作流

```python
# 伪代码: vllm/attention/ops/paged_attn.py
def paged_attention(query, key_cache, value_cache, block_table, ...):
    # query: 当前 seq 的新 token
    # key_cache, value_cache: 所有 block 的 K/V 数据
    # block_table: 当前 seq 的 block ID 列表

    # 1. 收集当前 seq 所有需要 attend 的 block IDs
    block_ids = block_table[seq_id]

    # 2. 对每个 block 算 attention
    output = []
    for block_id in block_ids:
        K_block = key_cache[block_id]      # 16 tokens 的 K
        V_block = value_cache[block_id]    # 16 tokens 的 V
        attn = softmax(query @ K_block.T) @ V_block
        output.append(attn)

    # 3. 拼接所有 block 的 output
    return concat(output)  # 完整 context 的 attention output
```

#### 设计要点

| 项 | 数值 | 备注 |
|---|---|---|
| **Block size** | 16 tokens | `--block-size 16` |
| **每 block 大小 (KV)** | 每层 128 KB (fp8_e4m3) / 256 KB (fp16)；整模型 32 层 = 4/8 MB | LLaMA-7B 32-layer × 32-head × 128-dim |
| **总 KV cache** | 约等于 0.92×HBM − 权重（KV 占比取决于模型权重，不是固定 80%） | `--gpu-memory-utilization 0.92` 时 |
| **Swap space** | CPU RAM 备份被抢占的 seq | `--swap-space 4` (4 GB) |

#### 常见坑

- ❌ **`--gpu-memory-utilization` 设太高（0.98）**：OOM 风险
- ❌ **`--kv-cache-dtype auto` 时量化没生效**：必须显式 `fp8_e4m3`
- ❌ **`--swap-space` 太小**：被抢占的 seq 没地方暂存，丢 KV
- ❌ **`--block-size` 不匹配**：跟 attention kernel 实现不匹配会 OOM

### 2.4 STEP 4 · GPU Kernels（Prefill / Decode / Stream）

#### Prefill Kernel（首次计算）

```python
# vllm/v1/worker/gpu_model_runner.py
def execute_prefill(seq_group):
    # 全量处理整个 prompt
    # 例: prompt = 500 tokens
    # forward 一次: Q @ K^T → softmax → @ V → 完整 KV cache
    hidden_states = model.forward(
        input_ids=seq_group.prompt_tokens,  # [500]
        kv_cache=seq_group.kv_cache,
        position_ids=range(500),
    )
    # 输出: 第一个新 token (next_token)
    return hidden_states.argmax(-1)  # [1]
```

**优化**：Chunked Prefill（长 prompt 切片）
```bash
vllm serve ... --enable-chunked-prefill
# 500 tokens prompt → 切成 5× 100 tokens
# 跟其他 decode seqs 一起跑
# 好处: GPU 不被独占, 长 prompt 不阻塞短请求
```

#### Decode Kernel（每 token）

```python
def execute_decode(seq_group):
    # 每个 running seq 各产 1 个新 token
    # 例: 64 个 running seqs, 每 seq 1 forward
    hidden_states = model.forward(
        input_ids=seq_group.last_tokens,  # [64, 1]
        kv_cache=seq_group.kv_cache,
        position_ids=seq_group.current_lengths,
    )
    # 采样 (top-p / temperature)
    next_tokens = sampler.sample(hidden_states, sampling_params)
    return next_tokens  # [64]
```

#### Speculative Decoding（小模型草稿 + 大模型验证）

```
标准自回归:
  Token 1 → forward → Token 2 → forward → Token 3 → ...  (慢)

Spec decoding (draft + verify):
  Draft model 一次生成 4-8 个候选 (快, 小模型)
  Large model 一次 forward 验证这 4-8 个 (并行)
  接受率 60-80% → 实际一次 forward 推进 4-6 个 token

例: Llama-70B + Llama-1B draft
  大模型 forward: 30ms
  小模型 forward: 5ms × 4 = 20ms (生成 4 候选)
  验证 4 候选, 接受 3 个
  净加速: 4/3 ≈ 1.3× (实际 2-3×, 因采样开销抵消)
```

#### KV cache 量化

```bash
# fp16 → fp8_e4m3: 显存减半, 精度下降 <1%
vllm serve ... --kv-cache-dtype fp8_e4m3

# 效果 (7B model, 8K context, 1 GPU):
#   fp16 KV: 64 GB
#   fp8 KV:  32 GB  → 同卡并发数翻倍
```

#### 设计要点

| Kernel | 优化手段 | 预期收益 |
|---|---|---|
| **Prefill** | Chunked prefill + Prefix cache + Flash Attention | TTFT -50% |
| **Decode** | PagedAttention + KV 量化 + Spec decode | TPOT -30-50% |
| **采样** | Speculative + Parallel sampling | 吞吐 +100-200% |

#### 常见坑

- ❌ **`--dtype bfloat16` 跟模型不匹配**：某些模型需 `float16`
- ❌ **`--max-model-len` 设过大**：超过实际最长 prompt × batch，浪费 KV cache
- ❌ **`--enforce-eager` 没设**：默认 CUDA graph 加速，但 debug 时需要关
- ❌ **spec decode 模型选错**：draft 模型太弱接受率 < 30%，反而慢

### 2.5 STEP 5 · Streaming（SSE / WebSocket）

#### SSE 流式响应格式

```
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"delta":{"content":"Paged"},"index":0}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"delta":{"content":"Atten"},"index":0}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"delta":{"content":"tion"},"index":0}]}

...

data: [DONE]
```

#### 为什么流式重要

| 模式 | 用户体验 | 后端资源 |
|---|---|---|
| **`stream=false`** | 整段生成完才看到（10s+） | GPU 一次性算完（后端吞吐相同，仅 UX 差） |
| **`stream=true`** | 首个 token 100-300ms 后立刻开始显示 | 吞吐与 stream 无关，但显存/调度更连续 |

#### 客户端实现注意点

```python
# Python client
import httpx

async with httpx.stream() as response:
    async for line in response.aiter_lines():
        if line.startswith("data: "):
            chunk = json.loads(line[6:])
            if chunk.get("choices"):
                print(chunk["choices"][0]["delta"].get("content", ""), end="")
```

#### 常见坑

- ❌ 客户端没开 stream：拿到完整 response 才显示，UX 差
- ❌ **HTTP/1.1 代理缓冲**：某些 nginx 默认会缓冲 SSE，要设 `proxy_buffering off`
- ❌ **WebSocket 闲置超时**：长 session 60s 没数据被中间设备断
- ❌ **大并发 stream 长连接**：每个 client 1 个 TCP 连接，1 万 client = 1 万 fd

---

## 总：实战 + 故障 + 面试

### 3.1 上线前 checklist

- [ ] **vLLM 版本**：≥ 0.6.x（v1 engine）
- [ ] **`--gpu-memory-utilization 0.92`**：给 KV cache 留 8% buffer
- [ ] **`--enable-prefix-caching`**：长 system prompt 场景必须
- [ ] **`--enable-chunked-prefill`**：长 prompt + 高并发场景
- [ ] **`--kv-cache-dtype fp8_e4m3`**：KV cache 显存减半、同卡并发数翻倍（不是 8×）
- [ ] **`--swap-space 8`** (GB)：给 preempt 的 seq 留暂存
- [ ] **`--max-num-seqs 256`**：batch 上限（按硬件调整）
- [ ] **`--max-model-len` 匹配实际**：不要超过实际需求
- [ ] **Auth + rate limit**：API key + token bucket
- [ ] **监控**：Prometheus 暴露 `/metrics`，采集 TTFT/TPOT/QPS/GPU util

### 3.2 排障 Runbook

#### 症状 1：TTFT 高（>1s）

```
Step 1: 看 prefix cache 是否命中
        → vllm log: "prefix cache hit ratio = X%"
Step 2: 看 prefill 时间
        → Prometheus: vllm:request_prefill_seconds
Step 3: 启用 chunked prefill
        → vllm serve ... --enable-chunked-prefill
Step 4: 启用 prefix cache
        → vllm serve ... --enable-prefix-caching
Step 5: 检查 prompt 长度分布
        → 如果 90% prompt > 4K: 考虑用更短 system prompt 或 RAG
```

#### 症状 2：TPOT 高（>100ms/token）

```
Step 1: 看 GPU util
        → 高 (90%+) 但 TPOT 高: GPU 计算瓶颈
        → 低 (<50%): IO / 调度瓶颈
Step 2: GPU 计算瓶颈
        → 检查 GPU 是否降频 (nvidia-smi -q | grep Clocks)
        → 检查 temperature (DCGM_FI_DEV_GPU_TEMP)
Step 3: 调度瓶颈
        → 检查 max-num-seqs 是否过高 (OOM 风险)
        → 检查 max-num-batched-tokens 是否合理
Step 4: 启用 spec decoding
        → vllm serve ... --speculative-model <small-model>
```

#### 症状 3：OOM / CUDA out of memory

```
Step 1: 看 GPU memory snapshot
        → nvidia-smi
Step 2: 降低 gpu-memory-utilization
        → vllm serve ... --gpu-memory-utilization 0.85
Step 3: 启用 KV cache 量化
        → vllm serve ... --kv-cache-dtype fp8_e4m3
Step 4: 减少 max-num-seqs
        → vllm serve ... --max-num-seqs 128
Step 5: 减少 max-model-len
        → vllm serve ... --max-model-len 8192 (instead of 32768)
```

### 3.3 性能基准（LLaMA-3-8B, A100 80GB）

| 场景 | 期望 | 失败排查 |
|---|---|---|
| 单请求 TTFT (4K prompt) | ≤ 200ms (prefix hit) | 没用 prefix cache |
| 单请求 TTFT (4K prompt) | ≤ 500ms (prefix miss) | 模型太大 / GPU 慢 |
| TPOT (decode) | ≤ 50ms/token | 没启 spec decode / GPU 降频 |
| 吞吐 (32 并发) | ≥ 3000 tok/s/GPU | max-num-seqs 太小 |
| KV cache 利用率 | ≥ 80% | 没启 PagedAttention (默认开) |
| Prefix cache hit | ≥ 60% (典型 chat) | prompt 多样 / prefix cache 关闭 |

### 3.4 面试押题 10 题

1. **vLLM 为什么比传统 static batching 快 8-23 倍？**
   → Continuous batching + PagedAttention。Continuous batching 让 GPU 不空转（完成的 seq 立即释放），PagedAttention 让 KV cache 利用率大幅提升（vLLM 论文称传统方式浪费 60-80% 显存，PagedAttention 接近 100% 分配率），同卡并发数翻倍。
2. **PagedAttention 跟操作系统虚拟内存什么关系？**
   → KV cache block = 物理页；block table = 页表；按需分配 + swap = preempt + recompute。
3. **为什么 prefix caching 能省 90% prefill 时间？**
   → 1000 个请求共用同一 system prompt，1 次 prefill + 999 次 0-prefill。命中率越高，省得越多。
4. **TTFT 和 TPOT 的优化手段有什么区别？**
   → TTFT (prefill): chunked prefill + prefix cache + Flash Attention。TPOT (decode): spec decoding + PagedAttention + KV 量化。
5. **Speculative decoding 为什么能加速？**
   → 小模型生成多个候选 token（cheap），大模型一次 forward 验证（parallel），接受率 60-80% → 净加速 2-3×。
6. **KV cache 量化 (fp8) 有什么 trade-off？**
   → 显存减半，吞吐 +30-50%；精度损失 <1%（多数场景无感）。不适用: 极高精度任务（数学证明、代码）。
7. **`--gpu-memory-utilization 0.92` 风险？**
   → 留 8% buffer 防 OOM。如果模型权重 + KV cache + 激活值超过 92%，启动时 OOM。生产建议 0.85-0.90。
8. **Continuous batching 在 decode 时遇到 seq 完成会怎样？**
   → 立即释放它的 KV cache blocks，scheduler 把新 waiting queue 的 seq 填进去。新 seq 立即开始 prefill（如果 chunked prefill）或等待下轮。
9. **vLLM 怎么扩 GPU 数？**
   → Tensor Parallel (TP): 模型层切到多卡，通信靠 NVLink。Pipeline Parallel (PP): 层间切，通信靠 IB。`--tensor-parallel-size 4 --pipeline-parallel-size 2`。
10. **vLLM vs TensorRT-LLM 怎么选？**
    → vLLM: 部署快、HF 直接 import、debug 友好、社区活跃。TRT-LLM: 极致 perf（NVIDIA 手写 kernel）、需要 build、模型支持窄。生产选 vLLM（快速迭代）/ TRT-LLM（极致 perf）。

### 3.5 进阶：5 步实操实验

```bash
# 1. 装 vLLM
pip install vllm

# 2. 起一个推理 server (单卡)
vllm serve Qwen/Qwen2.5-7B-Instruct \
    --host 0.0.0.0 --port 8000 \
    --tensor-parallel-size 1 \
    --gpu-memory-utilization 0.85 \
    --enable-prefix-caching \
    --enable-chunked-prefill \
    --kv-cache-dtype fp8_e4m3 \
    --max-model-len 8192

# 3. 测单请求 TTFT
time curl -X POST http://localhost:8000/v1/chat/completions \
    -H "Content-Type: application/json" \
    -d '{"model":"Qwen/Qwen2.5-7B-Instruct","messages":[{"role":"user","content":"Hello"}],"stream":false,"max_tokens":100}'

# 4. 跑 vLLM bench (测吞吐)
vllm bench serve \
    --model Qwen/Qwen2.5-7B-Instruct \
    --dataset-name random \
    --random-input-len 256 \
    --random-output-len 256 \
    --max-concurrency 64 \
    --num-prompts 1000

# 5. 看 metrics
curl http://localhost:8000/metrics | grep vllm:
# 关键指标:
#   vllm:request_success_total
#   vllm:request_prefill_seconds
#   vllm:request_decode_seconds
#   vllm:gpu_cache_usage_perc
#   vllm:prefix_cache_hit_rate
```

---

## 附录：本教程与其它文档的关系

```
总（5 分钟）     ← 本教程 §1
  ↓
分（30 分钟）    ← 本教程 §2 + docs/08-vllm-and-inference.md §3（PagedAttention）+ §3.2（架构）
  ↓
总（10 分钟）    ← 本教程 §3 + docs/12-prometheus-monitoring.md §4.2（vLLM metrics）
```

**前置知识**：
- CUDA / GPU 架构 → [docs/07-gpu-and-cuda.md](07-gpu-and-cuda.md)
- TensorRT-LLM vs vLLM → [docs/08-vllm-and-inference.md §4](08-vllm-and-inference.md)
- KV cache 数学细节 → [docs/08-vllm-and-inference.md §3.1](08-vllm-and-inference.md)

**配套 SVG**：[打开 SVG](diagrams/23-vllm-inference-stack.svg)

---

## 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | 初版 | 创建 vLLM 推理全栈教程（23-vllm-inference-stack-tutorial.md），配套 SVG #23，按总-分-总结构 |
| 2026-08-14 | F1 | 布尔 flag 去值：`--enable-chunked-prefill 1` / `--enable-prefix-caching 1` 残留 3 处 → 布尔 flag 不取值 |
| 2026-08-14 | F2 | §2.2 prefix cache：伪代码"前 100 tokens" → Merkle 链式按 block hash；源码路径 `v1/core/scheduler.py` → `v1/core/sched/scheduler.py` + kv_cache_utils.py |
| 2026-08-14 | F3 | KV 利用率 "30%→90%" → 论文口径（传统浪费 60-80%、PagedAttention 近 100% 分配）；fp8 "8× 显存提升" → 减半；stream=true/false 吞吐神话修正 |
| 2026-08-14 | F4 | §3.3 设计要点表：block 大小按"每层"标注（整模型 32 层 4/8MB）；"HBM 80% 用作 KV" → 0.92×HBM−权重（占比不固定） |


---

## 来源

本教程是对 docs/08-vllm-and-inference.md（已通过主线程事实核查 + 来源标注）的"总-分-总"结构化讲解。核心事实引用（已在 08 中验证）：

- [^vllm-paper]: Kwon et al., "Efficient Memory Management for Large Language Model Serving with PagedAttention", SOSP 2023, https://arxiv.org/abs/2309.06180 - 原文：vLLM 的 PagedAttention 论文（SOSP 2023 最佳论文奖）; 通过对 KV cache 分块（block_size 默认 16 tokens）将显存利用率从 30-60% 提升至 90%+
- [^vllm-cli]: vLLM 官方 CLI Reference (`vllm serve`), https://docs.vllm.ai/en/latest/cli/serve/ - flag: `--tensor-parallel-size / --pipeline-parallel-size / --max-model-len / --max-num-seqs / --gpu-memory-utilization / --enable-chunked-prefill / --enable-prefix-caching / --swap-space / --kv-cache-dtype`; 量化支持 FP8 / MXFP8/MXFP4/NVFP4/INT8/INT4
- [^vllm-quant]: vLLM `--kv-cache-dtype` 合法值: `auto / fp8_e4m3 / fp8_e5m2`, 详见 https://docs.vllm.ai/en/stable/features/quantization/ - 不同 vLLM 版本支持的 dtype 值会有差异，以 `vllm serve --help` 当前输出为准
- [^trtllm]: NVIDIA TensorRT-LLM 文档, https://nvidia.github.io/TensorRT-LLM/ - vLLM 之外的另一主流推理引擎; CLI 工具: `trtllm-build` (编译) / `trtllm-serve` (部署) / `trtllm-bench` (基准)
- [^sse]: HTML SSE（Server-Sent Events）规范, https://html.spec.whatwg.org/multipage/server-sent-events.html - vLLM streaming 输出协议; OpenAI 兼容 API 走 `text/event-stream`

(其他关于 PagedAttention 块大小（token 维度）、busbw 公式、Continuous Batching 等的工程估算值与 08 中 ⚠️ 存疑标注保持一致；本教程重在结构化叙事，不重复脚注所有 08 中已标出的细节点。)
