# 国产 GPU 生态全景与适配实战

> 对应主文档 §17 国产 GPU 部分

---

## 1. 国产 AI 加速器全景

| 厂商 | 主力产品 | 对标 NVIDIA | 软件栈 |
|---|---|---|---|
| **华为（Huawei）** | Ascend 910C / 910B / 310P | H100 | **CANN + MindSpore + HCCL** |
| **海光（Hygon）** | DCU Z100 / K100 | A100 | ROCm-like (DTK) + HIP |
| **寒武纪（Cambricon）** | MLU 590 / 370 | A100 / L40S | NeuWare |
| **摩尔线程（Moore Threads）** | MTT S5000 / S4000 / C256 | L40S / 4090 | MUSA（CUDA-like） |
| **沐曦（MetaX）** | MetaX C500 / N100 | A100 / H100 | MXMACA |
| **燧原（Enflame）** | 炎燧 200 / 300 | A100 | TopsRider |

## 2. 华为 Ascend 910C 详解

### 2.1 硬件架构

```
Ascend 910C
├─ 48 / 64× DaVinci / Cube Core（自研 AI core，910B 为 32；910C 公开数据待核实） <!-- fix B5: 910B 是 32 DaVinci，910C 公开数据待核实-->
├─ HBM2e 64 GB
├─ HCCS（chip-to-chip 互联，900 GB/s）
├─ PCIe 4.0 ×16（910B）/ 5.0（910C，待核实）
└─ 100G RoCE（节点间互联）
```

### 2.2 集群拓扑（Atlas 900 SuperPoD）

**Atlas 900 SuperPoD 与 NVIDIA HGX 对比**：

```mermaid
flowchart TB
    subgraph NVIDIA["NVIDIA HGX / NVL 体系"]
        N0[GPU 0]
        N1[GPU 1]
        N2[GPU 2]
        N3[GPU 3]
        N4[GPU 4]
        N5[GPU 5]
        N6[GPU 6]
        N7[GPU 7]

        NSW0[NVSwitch 0]
        NSW1[NVSwitch 1]
        NSW2[NVSwitch 2]
        NSW3[NVSwitch 3]

        N0 --- NSW0
        N1 --- NSW0
        N2 --- NSW1
        N3 --- NSW1
        N4 --- NSW2
        N5 --- NSW2
        N6 --- NSW3
        N7 --- NSW3

        NSW0 ---> NSW1
        NSW0 ---> NSW2
        NSW0 ---> NSW3
        NSW1 ---> NSW2
        NSW1 ---> NSW3
        NSW2 ---> NSW3
    end

    subgraph Huawei["Huawei Atlas 900 SuperPoD"]
        H0[NPU 0]
        H1[NPU 1]
        H2[NPU 2]
        H3[NPU 3]
        H4[NPU 4]
        H5[NPU 5]
        H6[NPU 6]
        H7[NPU 7]

        HCCS["HCCS 片间互联<br/>900 GB/s"]

        H0 --- HCCS
        H1 --- HCCS
        H2 --- HCCS
        H3 --- HCCS
        H4 --- HCCS
        H5 --- HCCS
        H6 --- HCCS
        H7 --- HCCS
    end

    subgraph Bus["LingQu Bus<br/>(PCle Switch + 100G RoCE)"]
        BP0[Bus Port 0]
        BP1[Bus Port 1]
        BP2[Bus Port 2]
        BP3[Bus Port 3]
        BP4[Bus Port 4]
        BP5[Bus Port 5]
        BP6[Bus Port 6]
        BP7[Bus Port 7]
    end

    H0 === BP0
    H1 === BP1
    H2 === BP2
    H3 === BP3
    H4 === BP4
    H5 === BP5
    H6 === BP6
    H7 === BP7

    style HCCS fill:#fc6
    style NSW0 fill:#9c6
    style NSW1 fill:#9c6
```

**SuperPoD 完整架构（Mermaid 三层展示）**：

```mermaid
flowchart TB
    subgraph L1["L1: Compute Node（8 NPU）"]
        NPUs["8 × Ascend 910C<br/>通过 HCCS 互联<br/>900 GB/s"]
    end

    subgraph L2["L2: Rack（8 Compute Nodes = 64 NPU）"]
        R0[Node 0]
        R1[Node 1]
        R2[Node 2]
        R3[Node 3]
        R4[Node 4]
        R5[Node 5]
        R6[Node 6]
        R7[Node 7]
    end

    NPUs --R0
    NPUs --R1
    NPUs --R2
    NPUs --R3
    NPUs --R4
    NPUs --R5
    NPUs --R6
    NPUs --R7

    subgraph L3["L3: SuperPoD（384 NPU，6 个 Rack）"]
        Bus["LingQu Bus<br/>(Photonic interconnect)"]
        SP["SuperPoD 总资源<br/>384 × 910C<br/>~24TB HBM2e"]
    end

    L1 --R0
    L1 --R1
    L1 --R2
    L1 --R3
    L1 --R4
    L1 --R5
    L1 --R6
    L1 --R7

    R0 -.-> Bus
    R1 -.-> Bus
    R2 -.-> Bus
    R3 -.-> Bus
    R4 -.-> Bus
    R5 -.-> Bus
    R6 -.-> Bus
    R7 -.-> Bus

    subgraph L4["L4: SuperCluster（50 个 SuperPoD ≈ 19,200 NPU）"] <!-- fix B6: 50 × 384 = 19,200（不是 18,000），统一数字-->
        Cloud["CloudEngine XH16800<br/>800GE backbone"]
    end

    L3 --Cloud

    style Bus fill:#fc6
    style NPUs fill:#9c6
    style Cloud fill:#f96
```

**HCCS vs NVLink vs LingQu 横向对照**：

```mermaid
flowchart LR
    subgraph NV["NVIDIA NVLink"]
        N1[每 GPU 18 links<br/>50 GB/s/link<br/>共 900 GB/s/卡]
    end

    subgraph HCCS["Huawei HCCS"]
        H1[片间互联<br/>900 GB/s<br/>token-aligned]
    end

    subgraph LQ["Huawei LingQu (LQC)"]
        L1["Cache coherent<br/>跨 node<br/>属于 SuperPoD 内"]
    end

    N1 -->|拓扑内| INTRA[片内通信<br/>快]
    H1 --> INTRA
    L1 -->|扩到 node 间| BEYOND["跨 node<br/>通过 BUS"]

    INTRA <--> BEYOND

    style N1 fill:#9f9
    style H1 fill:#9f9
    style L1 fill:#fc6
```

### 2.3 CANN 软件栈

```
L1 单节点 8 张 910C，通过 HCCS 互联
   ↓
L2 8 个 compute node = 64 卡组，通过 PCIe Switch + 100G RoCE
   ↓
L3 SuperPoD = 384 卡（4 个 L2 池）
   ↓
L4 SuperCluster = 19,200 卡（50 个 SuperPoD × 384 NPU，通过 CloudEngine 800GE 互联） <!-- fix B6: 同步 ASCII 图数字-->
```

### 2.3 CANN 软件栈

- **CANN**（Compute Architecture for Neural Networks）
  - **算子库**: AKG / DSL
  - **图编译**: Graph Engine
  - **集合通信**: HCCL（对标 NCCL）
- **MindSpore**: 华为自研深度学习框架

### 2.4 兼容性

| 工具 | 910C 支持 |
|---|---|
| PyTorch | torch_npu 适配层 |
| TensorFlow | tf_adapter |
| Megatron-LM | fork |
| DeepSpeed | 部分支持 |
| vLLM | 社区版本 |

## 3. 海光 DCU（DCU Z100 / K100）

### 3.1 优势

- **最接近 CUDA**：基于 ROCm / HIP + DCK
- 代码迁移成本最低（**70-90% 直接兼容**——这是经验估计，取决于 kernel 复杂度）
- 性能 = A100（FP64 优势）

### 3.2 软件栈

- **DTK** (DCK Toolkit): 类 CUDA toolkit
- **DTCC** (DCK Compute Compiler)
- **HCCL** for 集合通信

### 3.3 迁移实例

```c
// CUDA 代码 → DCU 兼容改写
#include <hip/hip_runtime.h>
//   ↑ 替换 cuda_runtime.h

// kernel 函数
__global__ void my_kernel(...) { ... }
// 改为
__device__ void my_kernel(...) { ... }   // 等等

// 编译
hipcc -o my_program my_program.cu
```

## 4. 寒武纪 MLU

### 4.1 MLU 590

- 训练 / 推理一体化
- 性能 ≈ A100（FP16）

### 4.2 软件栈

- **NeuWare**: 寒武纪 SDK
- **CNCL** (Cambricon Neuware Compute Library)
- 兼容 PyTorch via 适配层

## 5. 摩尔线程 MTT S5000 / C256

### 5.1 产品亮点

- **MTT C256**: 256 卡全互联 Scale-up（亚微秒延迟）— **国产"对标 NVLink"的旗舰**
- **MT-MegatronLM**: 自家训练框架
- **MT-TransformerEngine**: 类似 NVIDIA Transformer Engine

### 5.2 优势

- **MUSA 兼容**：CUDA 代码移植相对简单
- **图形 + 训练 / 推理一体化**（少数做 GPU 化的公司）

### 5.3 缺点

- 生态规模较小
- 大模型（100B+）实战经验少

## 6. 沐曦 MetaX C500

### 6.1 优势

- 在图像模型上有过大规模部署经验
- MXMACA 软件栈学 OpenGL / Metal 模式

### 6.2 局限

- 训练 / 推理双线工作，相对 N 卡生态薄

## 7. 燧原 Enflame

### 7.1 定位

- 服务型（数据中心定制）
- 软件栈较封闭

## 8. 国产卡部署实战

### 8.1 主机侧依赖

| 厂商 | OS | 驱动 |
|---|---|---|
| 华为 | EulerOS / Ubuntu 22.04+ | Ascend Driver |
| 海光 | CentOS 8 / Ubuntu | DCK Driver |
| 寒武纪 | Ubuntu 18 / 20 | NeuWare Driver |
| 摩尔线程 | MUSA Driver | Ubuntu |

### 8.2 容器化部署

```bash
# 华为云 MindSpore Image
docker pull swr.cn-north-4.myhuaweicloud.com/ascendhub/mindspore:23.05

docker run -it \
    --device /dev/davinci0 \
    --device /dev/davinci1 \
    --network host \
    swr.cn-north-4.myhuaweicloud.com/ascendhub/mindspore:23.05 \
    /bin/bash
```

### 8.3 K8s + 国产卡

```yaml
apiVersion: v1
kind: Pod
spec:
  containers:
  - name: train
    image: swr.cn-north-4.myhuaweicloud.com/ascendhub/pytorch:23.05
    resources:
      limits:
        huawei.com/Ascend910: 1
    env:
    - name: ASCEND_VISIBLE_DEVICES
      value: "0"
```

### 8.4 集合通信（多 NPU）

```python
import torch_npu  # 替换 torch.cuda
from torch_npu.contrib import comm

# HCCL 行为对齐 NCCL
torch.distributed.init_process_group(
    backend='hccl',  # 替代 'nccl'
    world_size=N,
    rank=R
)

# torch function 兼容性
my_model.npu()  # .cuda() → .npu()
my_tensor.npu()
```

### 8.5 算子回退路径

国产卡**有 70-90% 的算子兼容**，剩下的 10-30% 要么改成 CPU、要么用厂商自己的算子库。

```c
// 理想情况：直接能用
torch::Tensor x = torch::rand({1024, 1024}, torch::TensorOptions().device(at::kNPU));
auto y = torch::matmul(x, x);  // 通常能跑

// 不支持的情况
// 1. CPU fallback
auto y = torch::matmul(x.cpu(), x.cpu()).npu();
// 2. 自定义算子
auto y = custom_npu_op(x);
```

## 9. 国产网络（HPCC 与 RL）

### 9.1 华为 HCCS（HiSilicon Coherent System）

- **chip-to-chip**，同 HBM coherent
- 带宽 ~900 GB/s
- 只能在一个 node 内（2-8 卡）

### 9.2 华为 LingQu / LQC 协议

- **LingQu (灵衢)** = 升级版 HCCS
- **LQC（cache coherent）**：让 HBM 跨 SuperPoD 共享
- 缩放：从 8 卡 → 384 卡 cc

### 9.3 国产 RoCE 交换机

- **H3C S12500G-EF**: data center core switch
- **H3C SeerFabric**: 端到端 RoCE 优化
- 特点：RoCE + P4 可编程

## 10. 国产 FS / OceanStor / EulerFS

### 10.1 EulerFS（华为云）

- 已部署在万卡以上训练 cluster
- 单 client ≥ 100 GB/s 带宽

### 10.2 替代选择

- **Ceph**（可跨所有厂商）
- **JuiceFS**（国产开源）
- **MinIO**（与 S3 兼容）

## 11. 迁移实际案例

### 案例 1：CUDA 代码 → 华为 NPU

**问题**：10 万行 ResNet / Transformer 代码，从 V100 迁到 910C

**难点**：
- `torch.matmul` 70% 兼容
- `torch.nn.TransformerEncoder` 完全兼容（算子逐个有映射）
- `cudnn.benchmark = True` 不工作
- 自定义 CUDA kernel 全部要改

**路径**：
1. 工具链：torch_npu + torchair（图编译）
2. 性能调优：开启 `ASCEND_QUANTIZE_MODE=1`
3. 集合通信：HCCL

### 案例 2：DCU（ROCm-like）迁移

**优势**：直接改 `#include <hip/...>` 大量代码不用改

**步骤**：
```bash
# 1. 编译对照：source to source
hipcc -convert-cuda-to-hip main.cu -o main_hip.cpp

# 2. 编译
hipcc main_hip.cpp -o main

# 3. 跑
./main
```

## 12. 选型决策

### Q1：必须跑 Nvidia？
- ✅ 已有 NVIDIA 生态，复杂度低
- ✅ 中小规模，单 NV model 直接 use

### Q2：纯国产 + 信创？
- ✅ 华为昇腾 + EulerFS + MindSpore
- ✅ 但生态薄、迁移成本大

### Q3：性价比 + 工作量小？
- 海光 DCU（ROCm），迁移成本最小

### Q4：追求极致性能？
- 国产里面，910C 训练性能最佳（接近 H100）
- 但需要深度参与 CANN 调优

## 13. 面试题型库

1. **国产 GPU 训练瓶颈？**
   - 答：算子不全 / 与 CUDA 不通

2. **怎么从 CUDA 迁移到 NPU？**
   - 答：torch_npu 适配层 + 自定义算子 + HCCL

3. **HCCL vs NCCL 区别？**
   - 答：HCCL 是华为集合通信库，API 对齐 NCCL，但底层走 HCCS/RoCE 而非 NVLink/IB

4. **EulerFS 与 JuiceFS 区别？**
   - 答：EulerFS 华为云商业 + Atlas 优化；JuiceFS 开源跨云

5. **910C 实际性能？**
   - 答：~H100 60-85%（不同 workload 不同）

6. **国产卡上跑 vLLM？**
   - 答：vLLM 兼容国产卡（paddle / torch_npu 版本），但额外库支持差

7. **GPU + NPU 集群混跑？**
   - 答：可行的；用 Kueue 分 ClusterQueue + 不同 device plugin

8. **为什么国产卡要做自研互联？**
   - 答：NVLink / IB 都不开源 / 受限，自研确保供应链

## 14. 进一步阅读

### 官方
- [MindSpore](https://www.mindspore.cn/)
- [CANN 文档](https://www.hiascend.com/)
- [Hygon DCU](https://www.hygon.com/)
- [Moore Threads](https://www.mthreads.com/)
- [Cambricon](https://www.cambricon.com/)

### 论文
- Huawei HBM + HCCS 硬件系列（参考 ISCA / Hot Chips 历年 talks，无单篇具体 paper）

### 实战
- 在 H Cloud 上跑一次 MindSpore training
- 比较 NPU vs GPU perf

---

## 15. 修订记录

| 日期 | 项 | 修改 |
|---|---|---|
| 2026-08-05 | B5 | §2.1 Ascend 910C 硬件：DaVinci Core 数从 "32×" 改为 "48/64×（910B 是 32；910C 公开数据待核实）"；PCIe 代际补注 |
| 2026-08-05 | B6 | §2.3 SuperPoD 架构：50 × 384 = 19,200 NPU（之前 ASCII 图与 Mermaid 图互不一致，统一为 19,200） |
