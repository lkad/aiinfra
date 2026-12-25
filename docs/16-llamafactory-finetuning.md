# LLaMA-Factory 微调全流程实战

> 对应主文档 §21 项目中的微调框架选择

---

## 1. 为什么选 LLaMA-Factory

| 工具 | 多模态 | 训练框架 | 国产卡 | 易用 |
|---|---|---|---|---|
| LLaMA-Factory | ✅ 强 | 多 | ✅ | ⭐⭐⭐⭐⭐ |
| Unsloth | ⚠️ | 单卡 | ⚠️ | ⭐⭐⭐⭐⭐ |
| axolotl | ⚠️ | 多 | ⚠️ | ⭐⭐⭐⭐ |
| swift | ✅ | 多 | ✅ | ⭐⭐⭐⭐ |

LLaMA-Factory 是**中文社区最强**且**对国产硬件支持最好**的选择[^llamafactory-paper][^llamafactory-npu]。

## 2. 安装

```bash
# 基础装（注意：仓库已统一大小写为 LlamaFactory；原 LLaMA-Factory 路径仍可访问但为重命名后的别名）[^llamafactory]
git clone --depth 1 https://github.com/hiyouga/LlamaFactory.git
cd LlamaFactory
pip install -e ".[torch,metrics]"

# 全功能装（含 DeepSpeed / Flash Attention）
pip install -e ".[torch,metrics,deepspeed,liger,bitsandbytes]"

# 验证
llamafactory-cli --help
```

## 3. 核心概念

### 3.0 LLaMA-Factory 整体训练 Pipeline

```mermaid
flowchart TB
    subgraph Data["数据准备"]
        D1[原始数据<br/>JSON / CSV / JSONL]
        D2[数据预处理<br/>tokenize + 模板]
        D3[数据集缓存<br/>.arrow 文件]
    end

    subgraph Model["模型加载"]
        M1[HF Model<br/>权重 .safetensors]
        M2[Tokenizer]
        M3[Config]
    end

    subgraph Train["训练主循环"]
        T1[Forward<br/>loss 计算]
        T2[Backward<br/>grad 计算]
        T3[Optimizer<br/>AdamW]
        T4[LR Scheduler<br/>cosine]
        T5[Eval / Logging]
    end

    subgraph Output["输出"]
        O1[LoRA Adapter<br/>.safetensors]
        O2[Merge Model<br/>完整模型]
        O3[Quantized Model<br/>AWQ / GGUF]
    end

    D1 --> D2 --> D3

    M1 -.loaded together.- Train
    M2 -.used in forward.- Train
    M3 -. arch .-> Train

    T1 --> T2 --> T3 --> T4 --> T1
    T1 -.-> T5

    T1 --> O1
    O1 --> O2 --> O3
```

**LLaMA-Factory 训练方法对比**：

```mermaid
flowchart LR
    subgraph Full["Full Fine-tuning"]
        F1[Model weight W]
        F2["Updated via gradient"]
        F1 -->|ΔW updated| F2
        F2 -.->|full save| S1[Saving complete model<br/>~14GB for 7B]
    end

    subgraph LoRA["LoRA (rank=8)"]
        L1[Model weight W frozen]
        L2[LoRA adapter A, B<br/>trainable]
        L1 -->|composed: W + BA| L2
        L2 -.->|save adapter| S2[Saving only A,B<br/>~30MB]
    end

    subgraph QLoRA["QLoRA (4-bit base)"]
        Q1[Model weight W<br/>quantized NF4]
        Q2[Adapter + frozen W]
        Q1 -->|dequantize for forward| Q3[Compute]
        Q3 -->|update| Q2
        Q2 -.->|save adapter| S3[Saving only A,B + frozen Q<br/>~5GB]
    end

    style S1 fill:#faa
    style S2 fill:#fc6
    style S3 fill:#9f9
```

**显存占用对比表**（基于 7B 模型）：

```mermaid
stateDiagram-v2
    [*] --> Full
    Full: Full FT<br/>~28 GB<br/>需要 40GB 卡
    [*] --> LoRA
    LoRA: LoRA<br/>~16 GB<br/>需要 24GB 卡
    [*] --> QLoRA
    QLoRA: QLoRA<br/>~8 GB<br/>RTX 3090 即可
```

### 3.1 Stage 名

- **SFT**（Supervised Fine-Tuning）：监督微调
- **Reward Modeling**: RLHF 第一阶段
- **PPO / GRPO**：RLHF 第二阶段
- **KTO / DPO / ORPO**：直接偏好优化（无 reward model）
- **Pretrain**：预训练（from scratch）
- **SimPO**（[arxiv 2405.14734](https://arxiv.org/abs/2405.14734)）：LLaMA-Factory 2025 起的最新 preference learning 算法

### 3.2 训练方法

| 方法 | 显存倍乘 | 训练时间 | 适合 |
|---|---|---|---|
| Full ft | 1× | 1× | 小模型 / 大显存 |
| LoRA | 0.3× | 0.5× | 通用 |
| **QLoRA** | **0.2×** | 0.5× | ⭐ **24GB 卡跑 7B 推荐** |
| GaLore | 0.4× | 0.7× | 大模型 |

## 4. 实战：QLoRA 微调 Qwen2.5-7B

### 4.1 准备数据

```json
# data/identity.json
[
  {
    "instruction": "你叫什么名字？",
    "input": "",
    "output": "我是 Qwen2.5，由 Alibaba Cloud 开发。"
  },
  ...
]
```

### 4.2 训练配置

```yaml
# config/qlora_qwen.yaml
model_name_or_path: Qwen/Qwen2.5-7B-Instruct

# 量化
quantization_bit: 4
quantization_type: nf4
double_quantization: true

# LoRA
adapter_name: qwen_lora
lora_target: q_proj,v_proj
lora_rank: 8
lora_alpha: 16

# 数据
dataset: identity,alpaca_gpt4_en
dataset_dir: data
max_samples: 10000
cutoff_len: 2048
preprocessing_num_workers: 4

# 训练
output_dir: saves/qwen2.5-7b-lora
per_device_train_batch_size: 4
gradient_accumulation_steps: 4
num_train_epochs: 3
learning_rate: 1e-4
lr_scheduler_type: cosine
warmup_ratio: 0.05
flash_attn: fa2
gradient_checkpointing: true

# 优化
optim: adamw_torch
deepspeed: ds_config_zero2.json
```

### 4.3 提交训练

```bash
# 单卡
llamafactory-cli train config/qlora_qwen.yaml

# 提交到 K8s（PyTorchJob）
```

### 4.4 多卡训练

```bash
# 4 卡 DDP
FORCE_TORCHRUN=1 llamafactory-cli train config/qlora_qwen.yaml \
    --ddp_rank 0 \
    --ddp_backend nccl \
    --ddp_find_unused_parameters false
```

或自动：
```bash
# LLaMA-Factory 自动 detect torchrun
ACCELERATE_USE_CPU=0 \
FORCE_TORCHRUN=1 \
torchrun --nproc_per_node=4 llamafactory-cli train config/qlora_qwen.yaml
```

### 4.5 ZeRO-3 + 8 GPU

```yaml
# ds_config_zero3.json
{
  "train_micro_batch_size_per_gpu": 2,
  "gradient_accumulation_steps": 4,
  "gradient_checkpointing": true,
  "fp16": {"enabled": true},
  "bf16": {"enabled": true},
  "zero_optimization": {
    "stage": 3,
    "offload_optimizer": { "device": "cpu" },
    "overlap_comm": true,
    "contiguous_gradients": true
  }
}
```

```bash
deepspeed --num_gpus=8 --master_port=29500 llamafactory-cli train config/qlora_qwen.yaml
```

## 5. 评测

### 5.1 lm-eval-harness 集成

```bash
llamafactory-cli eval \
    --model_name_or_path Qwen/Qwen2.5-7B-Instruct \
    --template qwen \
    --task ceval-valid \
    --n_shot 5
```

### 5.2 MMLU / CMMLU

```bash
python -m lm_eval --model hf \
    --model_args pretrained=Qwen/Qwen2.5-7B-Instruct,parallelize=True \
    --tasks mmlu,ceval-valid \
    --batch_size 4
```

## 6. 模型合并 / 量化

### 6.1 LoRA merge

```bash
llamafactory-cli export \
    --model_name_or_path Qwen/Qwen2.5-7B-Instruct \
    --adapter_name_or_path saves/qwen2.5-7b-lora \
    --template qwen \
    --finetuning_type lora \
    --export_dir merged_model
```

### 6.2 量化（GGUF / AWQ）

```bash
# AWQ 量化
autoawq-cli quantize \
    --model merged_model \
    --save_dir awq_model \
    --bits 4 \
    --group_size 128

# GGUF 量化（llama.cpp）
./llama.cpp/llama-quantize model.bin quantized-model.Q4_K_M.gguf Q4_K_M
```

## 7. 推理部署

### 7.1 vLLM 部署

```bash
vllm serve merged_model \
    --tensor-parallel-size 2 \
    --gpu-memory-utilization 0.92 \
    --enable-prefix-caching
```

### 7.2 TGI 部署

```bash
docker run -p 8080:80 \
    -v /models/qwen:/data \
    ghcr.io/huggingface/text-generation-inference:latest \
    --model-id /data/merged_model
```

> ⚠️ **存疑**：Hugging Face TGI（Text Generation Inference）已逐渐被 **vLLM** + OpenAI-compatible server 取代；TGI 仍可工作，但生产新部署建议直接用 vLLM（见 §7.1）。TGI 镜像 tag `latest` 是简化写法，**生产前请固定版本 tag** 以保证可重现。

## 8. 数据集准备

### 8.1 公开数据集

| 数据 | 来源 |
|---|---|
| Alpaca-GPT4 | HF |
| OpenHermes-2.5 | HF |
| Magpie-Pro | HF |
| Cosmopedia | HF |
| Open-Orca / SlimOrca | HF |

### 8.2 自造数据

```python
# 用 Qwen 自己生成，再用 GPT-4 校验
from openai import OpenAI
client = OpenAI()

# 1. 种子问题
questions = [
    "你叫什么名字",
    "你能做什么",
    ...
]

# 2. 用目标模型生成答案
for q in questions:
    answer = client.chat.completions.create(
        model="qwen2.5-7b",
        messages=[{"role":"user", "content": q}]
    )
    # ... save
```

## 9. W&B / TensorBoard 集成

```yaml
# config/xxx.yaml
report_to: wandb
run_name: my-qlora-run
```

```bash
# 启 W&B
export WANDB_API_KEY=...
export WANDB_PROJECT=my-llm-train
llamafactory-cli train ...
```

## 10. 故障排查

### 10.1 OOM

```bash
# 减 batch size
per_device_train_batch_size: 1
gradient_checkpointing: true
```

### 10.2 loss 不下降

- 验证学习率
- 检查数据
- 用 `--max_samples=100` 跑一遍

### 10.3 多卡不启

- 检查 NCCL_DEBUG=INFO
- 看 INFOLOG
- 验证 driver / CUDA

### 10.4 LoRA 错误

- 检查 `lora_target` 命名
- 大小写敏感

## 11. 实战模板

### 11.1 一个简洁可用的模板

```yaml
# /my-work/llama-factory-sft.yaml
model_name_or_path: Qwen/Qwen2.5-7B-Instruct
template: qwen
quantization_bit: 4
quantization_type: nf4
adapter_name: gsm8k_lora
lora_target: q_proj,v_proj,k_proj,o_proj  # attention layers
lora_rank: 16
lora_alpha: 32
dataset: gsm8k
max_samples: 8000
cutoff_len: 1024
output_dir: saves/gsm8k_lora
per_device_train_batch_size: 8
gradient_accumulation_steps: 2
num_train_epochs: 5
learning_rate: 2e-4
warmup_ratio: 0.05
flash_attn: fa2
gradient_checkpointing: true
optim: adamw_torch_fused
```

### 11.2 启动脚本

```bash
#!/bin/bash
set -euo pipefail

export WANDB_API_KEY=${WANDB_API_KEY:-}
export FORCE_TORCHRUN=1

# 多卡
llamafactory-cli train /my-work/llama-factory-sft.yaml \
    --ddp_backend nccl \
    --overwrite_output_dir \
    --flash_attn fa2 \
    --plot_loss
```

## 12. 面试题型库

1. **QLoRA vs LoRA？**
   - 答：QLoRA 加 4-bit 量化 base，显存更省

2. **ZeRO-1/2/3 区别？**
   - 答：1 - optimizer state；2 - gradients；3 - parameters

3. **DP vs TP？**
   - 答：DP 数据并行（每节点同模型）；TP 张量并行（拆模型）

4. **FSDP vs DDP？**
   - 答：FSDP 切分了模型参数本身，多机更高效

5. **Loss 不下降的原因？**
   - 答：学习率 / 数据 / 算子 / 模型大小不匹配

6. **监督微调 训练多久收敛？**
   - 答：~3 epochs (小数据)；~1 epoch (大数据)

7. **LoRA rank 选？**
   - 答：8/16/32/64 看任务复杂度

8. **flash attention 有什么收益？**
   - 答：长序列显存减少 4-8x；速度 1.5-3x

## 13. 进一步阅读

- [LLaMA-Factory GitHub](https://github.com/hiyouga/LLaMA-Factory)
- [LLaMA-Factory 文档](https://llamafactory.readthedocs.io/)
- [ZeRO: Memory Optimizations Toward Training Trillion Parameter Models（arXiv 1911.02122）](https://arxiv.org/abs/1911.02122)
- *《DeepSpeed & Megatron-LM 实战》* (重要参考)

## 14. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-14 | F1 | §ZeRO 论文标题：误标 "Zero Inefficiency" → **ZeRO: Memory Optimizations Toward Training Trillion Parameter Models**（arXiv 1911.02122） |
| 2026-08-14 | F1 | §ZeRO 论文标题：误标 "Zero Inefficiency" → **ZeRO: Memory Optimizations Toward Training Trillion Parameter Models**（arXiv 1911.02122） |
| 2026-08-16 | Q1 | §2 安装：仓库已统一大小写为 `LlamaFactory`（原 `LLaMA-Factory` 为 GitHub 自动重命名后的别名，URL 仍可访问）；仓库 74.2k stars |
| 2026-08-16 | Q2 | §7.2 TGI 标 ⚠️ 存疑：HF TGI 已被 vLLM 替代为主流；`latest` tag 不建议生产用 |
| 2026-08-16 | Q3 | 全文补行内脚注（LLaMA-Factory 论文 arXiv 2403.13372 / GitHub / NPU 文档 / ZeRO 论文 1911.02122）并新增"## 来源"节 |

---

## 来源

[^llamafactory]: LLaMA-Factory GitHub, https://github.com/hiyouga/LlamaFactory - 74.2k stars / 9.1k forks（2026-08）；文档 https://llamafactory.readthedocs.io/；支持 100+ LLM/VLM 模型的统一微调框架，集成 SFT / DPO / KTO / ORPO / SimPO / PPO / RM / Pretrain 等 8+ 训练范式（访问于 2026-08-16）
[^llamafactory-paper]: LLaMA-Factory 论文, https://arxiv.org/abs/2403.13372 - "LlamaFactory: Unified Efficient Fine-Tuning of 100+ Language Models"（访问于 2026-08-16）
[^llamafactory-npu]: LLaMA-Factory Ascend NPU 文档, https://llamafactory.readthedocs.io/en/latest/multibackend/npu/index.html - 官方支持昇腾 NPU 训练 / 推理（使用 `torch_npu` / `torchair` 适配层）；与华为 CANN 生态兼容（访问于 2026-08-16）
[^zero-paper]: ZeRO 论文, https://arxiv.org/abs/1911.02122 - "ZeRO: Memory Optimizations Toward Training Trillion Parameter Models"（Microsoft Research, 2019）；Deepspeed 的核心技术
[^simpo-paper]: SimPO 论文, https://arxiv.org/abs/2405.14734 - "SimPO: Simple Preference Optimization with a Reference-Free Reward"（2024）
[^qwen-paper]: Qwen2.5, https://qwenlm.github.io/blog/qwen2.5/ - 阿里通义千问团队；Qwen2.5-7B-Instruct 为 LLaMA-Factory 文档示例主流模型
