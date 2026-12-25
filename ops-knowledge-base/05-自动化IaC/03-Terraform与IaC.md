# 03-Terraform 与 IaC

> 上一章 Ansible 把声明式带到了「主机内部状态」，但它有一个边界：它描述的是「机器上该长什么样」，
> 不负责资源本身的**生命周期**——云主机是谁创建的、现在是什么配置、改过几次、能不能退回上一个状态，
> 它不全程记账。Terraform 补上这一块：用 state 文件记录「声明与现实的映射」，用 plan/apply 管理资源
> 的 create/update/destroy 全生命周期。这是 B3（一切皆声明式）最完整的一次落地，也是「IaC 为什么优于
> 脚本堆砌」的最终答案。本实验环境未安装 terraform，本章 HCL 与命令基于官方文档标准写法，
> **需安装验证**。

## 1. 这个东西是什么

Terraform 是 HashiCorp 出品的**基础设施即代码（Infrastructure as Code）工具**：用 HCL（HashiCorp Configuration Language）声明「我要什么样的云资源」，然后用 `plan` 预演、`apply` 落地，把云资源当作**可创建、可更新、可销毁、可继承版本**的代码对象来管理。[^1]

它和 Ansible 的分工一句话讲清：**Ansible 管「机器内部的配置」，Terraform 管「资源本身的存在与形态」**。生产组合是 Terraform 创建云主机/负载均衡/数据库/VPC（K8s 集群也算一种资源），Ansible（或 Helm）再进到资源内部装软件——上一章 Helm 章里「Helm 管 K8s 内、Terraform 管 K8s 外」的分工，现在补全了「K8s 外」这一半。

六个核心概念构成它的全部心智模型：[^2]

- **resource**：被管理的资源对象（一台云主机、一个 VPC、一个负载均衡……），是 Terraform 的最小管理单元；
- **data source**：只读的「查询」——引用已存在的外部资源（查一个已有的 AMI、一个已有子网的 ID），不创建、不修改；
- **provider**：资源与云厂商 API 之间的适配层（`aws`/`azure`/`gcp`/`volcengine`……），同一份 HCL 换 provider 就能管不同云；[^7]
- **state**：声明与现实的映射账本（存在 `.tfstate` 文件里），记录每个被管资源的 ID、属性与依赖关系；
- **plan**：把「声明 vs 现实」的 diff 变成「本次 apply 将要做什么」的执行计划——**不 apply 就不动手**；
- **apply**：执行 plan，把现实收敛到声明；`destroy` 是 apply 的逆向（销毁所有被管资源）。

## 2. 为什么运维关心它

**为什么 IaC 优于脚本堆砌？** 这是整个模块要回答的核心问题，Terraform 给出了完整答案。脚本是「过程式命令序列」：`aws ec2 run-instances ...`、等待、`ssh` 改配置——脚本没有记忆，跑完就把世界忘了，下次跑要么重复创建、要么失败，谁也说不清「现在到底有哪些机器、是谁创建的」。Terraform 的三个机制解决了脚本的三个缺陷：

- **有记账（state）**：脚本不记录「我创建过什么」，state 记录每一个资源的现实归属——回答「这堆云资源是脚本的垃圾还是被管资产」；
- **可预演（plan）**：脚本只有「执行」，Terraform 把「将做什么」与「做」分离——变更面在动手前可见（B2 最小爆炸半径）；
- **全生命周期（create/update/destroy）**：脚本只能「创建 + 遗忘」，Terraform 能更新（改了声明再 apply 只动变化的部分）、能销毁（不想要的资源一键清理，不留账单垃圾）。

再叠加前两章的视角：**声明即代码**意味着基础设施可以走 Git 版本化、PR 评审、CI 里 `terraform plan` 自动预演——「谁在何时把生产环境改成了什么」可审计（B3 设计即代码）。当云资源从「个位数、手工点点」变成「几百个、多环境、多团队」，这正是 U5 说的「自动化是治理复杂度的唯一手段」：没有 IaC，没人说得清生产环境当前的真实拓扑。

**为什么 Terraform 有 state 文件和锁？** 这两个「为什么」是本章的核心设计问题，细讲在 3.2 与 3.5。先给直觉：state 是 Terraform 的「记忆」——没有记忆就无法做「声明 vs 现实」的 diff，plan 无从生成；锁是「并发写入」的护栏——两个人或两套 CI 同时 apply，后到的必须排队，否则两份改动互相覆盖、现实与声明一起漂移。

AI 平台的衔接：GPU 云实例、训练集群、存储卷、可用区配额这些「资源层」在云上几乎全部经 Terraform 管理；而 07-ai平台运维 里 GPU 驱动/DCGM 的**节点内**初始化交给 Ansible——「资源层 Terraform、节点层 Ansible」是 AI 平台基建的标准分工。

## 3. 核心原理

### 3.1 声明与现实：resource / data / provider 三角

Terraform 的心智核心是「**声明（desired）与现实（actual）之间的收敛循环**」。三个概念各司其职：

```
声明（HCL 文件，进 Git）                现实（云厂商资源）
┌────────────────────────┐   apply    ┌────────────────────────┐
│ resource "aws_instance" │ ─────────▶ │ 一台真实的 EC2 实例     │
│   ami / type / tags     │            │ 有真实 ID/IP/状态       │
│ data "aws_ami" "ubuntu" │ ◀─读取──── │ 已存在的 AMI（只读引用） │
└───────────┬────────────┘            └───────────┬────────────┘
            │                                     │
            └── provider（aws）：HCL ←→ 云 API 的适配层 ──┘
```

*图 3-1：声明与现实靠 provider 桥接，data source 只读引用已有资源，resource 声明要管理的资源*

- **resource**：声明「要一个什么」，属性即目标状态（AMI、规格、标签）；
- **data source**：声明「要查一个什么」，属性是只读结果（最新的 Ubuntu AMI ID）——它把「资源间的引用」变成代码里的显式依赖，Terraform 据此自动排序创建顺序；
- **provider**：把 HCL 翻译成对应云的 API 调用。这是 IaC 跨云的关键设计：**同一份 HCL 语法，换 provider 管不同云**，运维团队学会一套语言管所有云，而不是为每片云学一套 SDK。

### 3.2 state：为什么必须有这份「账本」

state（`.tfstate` 文件）是 Terraform 全部行为的地基，三个核心职责：[^3]

- **记录归属**：每个 resource 与真实云资源的一一映射（资源 ID、属性、依赖关系）。没有它，Terraform 无法知道「声明里的 `aws_instance.web` 对应现实中哪台机器」；
- **支撑 diff**：plan 的本质是「声明 vs state（上次的现实快照）」的差异比较。没有 state 就没有「上次什么样」，plan 生成不出来；
- **承载依赖图**：资源间的引用关系（引用 data source 的 ID、引用另一个 resource 的输出）在 state 里固化，terraform 据此决定创建/销毁的顺序。

一句大白话：**脚本是无记忆的执行者，Terraform 是有账本的管家**。state 有明确的安全含义：其中含有资源的敏感属性（密钥、密码、IP、标签），所以 state 文件**绝不能进公开仓库**，需存放在安全的后端（S3/GCS + 加密，见 3.5）。

state 与代码仓库的关系要厘清：**HCL 声明进 Git（可评审、可回滚声明版本），state 不进 Git（是现实的账本，存放在后端）**。回滚一个变更 = 把 HCL 的 Git 版本回退 + 重新 apply，而不是去改 state。

### 3.3 plan / apply：变更面预演与资源生命周期

Terraform 把「变更」拆成两个独立动作，「先 plan 后 apply」是它对变更安全的机制化承诺（B2）：

- **plan**：读声明 + 读 state → 计算 diff → 输出执行计划（`+` 创建、`~` 更新、`-` 销毁），**不触碰任何真实资源**；
- **apply**：执行计划 → 现实收敛到声明 → 更新 state。apply 是可重复的：现实已符合声明时，apply 输出「No changes」——这就是幂等在资源层的形态。

资源生命周期由三类变更形态覆盖，配合 `lifecycle` 策略精细化控制：**[^4]**

```hcl
resource "aws_instance" "web" {
  ami           = data.aws_ami.ubuntu.id
  instance_type = var.instance_type

  lifecycle {
    create_before_destroy = true   # 先建新的再删旧的（无停机替换）
    # prevent_destroy     = true   # 禁止销毁（生产数据库等高危资源保险丝）
  }
}
```

- **create**：资源不存在 → 创建；
- **update**：资源存在但属性偏离声明 → 只更新变化的部分（`~`）；破坏性更新（如 AMI 变了）默认「先删后建」，`create_before_destroy` 改成「先建后删」避免停机；
- **destroy**：声明中删掉该资源、或 `terraform destroy` → 按依赖逆序销毁；`prevent_destroy` 是「高危资源防误删」的保险丝。

**为什么 destroy 有价值？** 脚本时代「不要的资源」靠人工去控制台点删除、或者遗忘在账单里；Terraform 让「销毁」成为声明操作——环境按成本关闭（GPU 训练集群下班销毁、上班 apply 重建正是云省钱的基本盘）。

### 3.4 变量 / 输出 / module：从单资源到可复用资产

与 Ansible 的变量分层同源，Terraform 用三种机制把「变化」收敛：

```hcl
# variables.tf：参数旋钮（环境差异在这里收敛）
variable "instance_type" {
  description = "EC2 实例规格"
  type        = string
  default     = "t3.micro"          # 默认值 + type 校验
}

variable "ami_id" {
  type        = string
  description = "AMI ID，生产环境必须显式传入"
  # 无 default => 必须赋值，缺了 apply 直接报错（对应 Helm 的 required）
}
```

```hcl
# outputs.tf：把结果暴露给外部（脚本/CI/其他 module 消费）
output "instance_ip" {
  value       = aws_instance.web.public_ip
  description = "公网 IP，供 DNS/监控消费"
}
```

```hcl
# main.tf：module 复用——把「一个完整组件」打包成可插拔单元
module "web" {
  source        = "./modules/ec2-web"     # 本地模块路径（生产常用 Git 引用 + tag）
  name_prefix   = var.name_prefix
  instance_type = var.instance_type
}
```

三者的定位：**variable 是输入旋钮（带类型与校验），output 是输出契约（CI 拿到 IP 继续干活），module 是复用单元（组件级打包，和 Ansible role / Helm chart 是同一哲学）**。设计原则是「环境差异全部走 variable，module 内部不含任何环境信息」——与上一章 group_vars 收敛环境差异是同一个思路。[^6]

### 3.5 状态管理与锁：多人协作的现实问题

state 只在单机单文件时简单，一旦多人/多环境/CI 参与，两个问题立刻出现：

- **集中存放**：state 必须放在所有执行者共享的后端（backend），否则每个人各有一份 state，互相覆盖、各说各话；
- **并发锁**：两个 apply 同时跑，都基于「同一个旧 state」计算计划，后提交者会覆盖先提交者的成果——必须加锁，后到者排队。

官方推荐的 backend 形态是对象存储 + 锁表（以 S3 + DynamoDB 为例，`terraform init` 时声明，锁在计划/执行期间自动加解锁）：[^5]

```hcl
terraform {
  backend "s3" {
    bucket         = "my-company-terraform-state"
    key            = "prod/app/terraform.tfstate"   # 每个环境一个 key，天然隔离
    region         = "cn-north-1"
    dynamodb_table = "terraform-locks"              # 锁表：并发 apply 串行化
    encrypt        = true                           # 服务端加密
  }
}
```

锁解决的就是上一章 Helm 三路合并要解决的同一类问题——**并发的态度是「串行化」而不是「合并」**：同一个 state 下的 apply 必须排队，杜绝「两个人都改生产、互相覆盖」。这也是 IaC 比脚本多出来的治理能力：脚本连「我们同时在跑」都不知道。

### 3.6 铁三角分工：Terraform / Ansible / Helm

把本模块前几章的结论收拢成一张分工图，这是运维工程师回答「自动化选型」的标准答案：

| 层 | 工具 | 管什么 | 生命周期 |
|---|---|---|---|
| 资源层 | Terraform | 云资源：VM/VPC/LB/DB/K8s 集群/存储 | create/update/destroy，state 记账 |
| 节点层 | Ansible | 机器内部：软件包/配置/服务/基线 | 幂等收敛，ok/changed/failed |
| 应用层 | Helm | K8s 工作负载与平台组件 | Chart 版本化，release 可回滚 |

生产流水线典型形态：**Terraform 建集群与云资源（apply）→ Ansible 初始化节点基线（驱动/内核参数）→ Helm 部署应用与平台组件**。三层各管各的生命周期，互不越界——这正是「把复杂系统拆成可管理的层」的实践版。

## 4. 实战命令与配置文件

> ⚠️ 环境说明：本实验环境未安装 terraform，以下 HCL 与命令基于官方文档标准写法（developer.hashicorp.com/terraform），**需安装验证**；安装方式见官方 install 文档（`apt`/Homebrew/二进制均可）。

```bash
# 安装（Debian/Ubuntu 官方 apt 源方式，完整步骤见官方 install 文档）
wget -O- https://apt.releases.hashicorp.com/gpg | sudo gpg --dearmor -o /usr/share/keyrings/hashicorp-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/hashicorp-archive-keyring.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/hashicorp.list
sudo apt update && sudo apt install -y terraform
terraform version
```

**本地可练手的示例：用 terraform + docker provider 管理一个 nginx 容器**（无需云账号即可体验 state/plan/apply 全流程）：

```hcl
# main.tf（docker provider 是社区 provider，官方 Registry 可查）
terraform {
  required_providers {
    docker = {
      source  = "kreuzwerker/docker"   # Docker provider 已迁移为社区维护
      version = "~> 3.0"
    }
  }
}

provider "docker" {}                    # 默认连接本机 docker daemon

resource "docker_image" "nginx" {
  name = "nginx:1.25"
}

resource "docker_container" "web" {
  name  = "web-nginx"
  image = docker_image.nginx.image_id
  ports {
    internal = 80
    external = 8080
  }
}
```

```bash
terraform init                  # 下载 provider，初始化后端（预期：Terraform has been successfully initialized）
terraform plan                  # 预演：预期显示 + 创建 2 个资源（docker_image / docker_container）
terraform apply                 # 落地：预期 Apply complete! Resources: 2 added
terraform show                  # 查看 state 中资源的当前属性
terraform destroy               # 销毁：预期 Destroy complete! Resources: 2 destroyed
```

**云资源示例（以 AWS 为例，腾讯/火山等云有对应官方 provider，写法等价）**：

```hcl
# providers.tf
terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "cn-north-1"
}

# data.tf：只读引用——「最新 Ubuntu 镜像」由查询获得，不写死
data "aws_ami" "ubuntu" {
  most_recent = true
  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"]
  }
  owners = ["099720109477"]          # Canonical 官方账号
}

# main.tf
resource "aws_instance" "web" {
  ami           = data.aws_ami.ubuntu.id
  instance_type = var.instance_type
  tags = {
    Name = "${var.name_prefix}-web"
    Env  = var.environment
  }
}
```

**标准变更流程（生产纪律，四步与 Ansible 章同构）**：

```bash
terraform fmt                          # 第一步：格式化（HCL 有官方 fmt，风格统一）
terraform validate                     # 语法 + 语义校验（init 之后可跑）
terraform plan -out=tfplan             # 预演并保存计划文件
terraform apply tfplan                 # 应用「已被评审过」的计划（CI 里 plan 后人工 review 再 apply）
terraform output                       # 查看 output（CI 取 IP 等继续发酵）
terraform state list                   # 列出 state 中被管资源（回答「现在管着什么」）
terraform state show aws_instance.web  # 查看单个资源的 state 详情
```

**`.tfstate` 长什么样（示意节选，来自一个真实 apply 后的 state，字段以实际操作环境为准）**：

```json
{
  "version": 4,
  "terraform_version": "1.5.7",
  "resources": [
    {
      "mode": "managed",
      "type": "docker_container",
      "name": "web",
      "instances": [
        {
          "attributes": {
            "image": "sha256:6dd93a06f8e7…（示例截断）",
            "name": "web-nginx",
            "ports": [ { "external": 8080, "internal": 80 } ]
          }
        }
      ]
    }
  ]
}
```

读 state 的三个要点：`mode`（managed=被管资源 / data=只读引用）、`type`+`name`（对应 HCL 里的 `resource "type" "name"`）、`attributes`（现实的真实属性）——plan 的 diff 就产生于「HCL 声明 vs 这里的现实」的比较。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| `.tfstate` 进 Git/公开仓库 | 不了解 state 含敏感属性 | state 进后端（S3/GCS）并加密；`.gitignore` 里排除 `*.tfstate*` |
| 多人/CI 同时 apply 互相覆盖 | 没有后端锁 | 配 backend + 锁表；报警「Error acquiring the state lock」就按锁处理 |
| 手动在控制台改了云资源，下次 apply 被覆盖 | 控制台改动不在 state 里 | 一切变更走 Terraform；已有资源用 `terraform import` 导入 state 后再管理 |
| plan 通过但 apply 失败（API 限流/配额） | 云厂商侧错误 | 检查冲突/配额；修好重跑 apply（可重复，无需重建规划） |
| 销毁了不该销毁的资源 | 误删声明/prevent_destroy 没配 | 高危资源加 `prevent_destroy = true`；`terraform destroy` 前先 `plan` 看清 `-` 清单，必要时加 `-target` 限定 |
| 破坏性更新导致停机 | 默认先删后建 | 评估 `create_before_destroy`；数据库/有状态资源尤其要注意 |
| 变量没传值静默空跑 | 忘记 `-var`/tfvars | 高危变量不设 default，缺值直接报错（同 Helm `required`） |
| 环境间复制粘贴 HCL | 每个环境一份巨文件 | 目录分层（prod/staging/dev 各一个 state key）+ module 复用；差异走 tfvars |
| 网络不可达拉不到 provider | 首次 init 需外网/镜像 | 配置 provider mirror 或离线缓存；公司内网用私有 Registry |

**调优注意**：Terraform 的「性能」是**规模化治理**问题——环境越多越要靠「目录分层 + 独立 state + module 复用」压住复杂度，而不是靠巨型单文件；apply 速度由并发（`-parallelism`，默认 10）控制，但并发高时要注意云 API 限流与依赖顺序，先保正确再谈速度。

## 6. 调试 / 排障流程

```
「terraform plan/apply 失败 / 现实与声明不符」
  │
  ├─1. 分类：是 HCL/配置错，还是云 API 错，还是 state 错？
  │      terraform validate ──▶ 配置语法/语义错
  │      apply 输出云厂商报错 ──▶ API 层错误（限流/配额/权限）
  │      plan 结果与预期不符 ──▶ 大概率 state 与声明不同步
  ├─2. 配置错：validate + fmt 定位，按报错修 HCL（缩进/引号/类型）
  ├─3. API 错：看云侧错误码；检查凭据/区域/配额；修好重跑 apply
  ├─4. state 不同步：
  │      a. 资源是「控制台手工建的」 ──▶ terraform import 导入后管理
  │      b. 资源被手动删了 ──▶ plan 会显示要重建；确认意图后 apply
  │      c. state 本身坏了 ──▶ 从后端恢复备份（先评估，不轻易手改 state）
  ├─5. 锁报错：terraform plan/apply 报 acquiring lock
  │      别人/CI 在跑 ──▶ 等他结束；确认无人在跑可用 terraform force-unlock（慎用）
  ├─6. 只查不改：terraform show / terraform state list / terraform output
  │      确认「现在管着什么、每种资源的现实属性」
  └─7. 修复 → plan 预演 → apply → 确认 Plan/Apply complete 与 state 更新
```

## 7. 面试题型库

1. 「Terraform 与 Ansible 的分工边界？」→ Terraform 管资源层（创建/更新/销毁云资源，state 记账），Ansible 管节点层（机器内部状态，幂等收敛）；生产组合：Terraform 建资源 → Ansible 初始化 → Helm 部署应用。
2. 「为什么必须有 state 文件？」→ 三大职责：记录声明与现实的映射、支撑 plan 的 diff（没有「上次什么样」就无从比较）、承载资源依赖图；state 含敏感属性必须放安全后端。
3. 「为什么 plan 和 apply 要分离？」→ 把「将做什么」与「做」分开，变更面在动手前可评审（CI 里 plan 后可人审）；apply 是可重复收敛，现实已符合时输出 No changes。
4. 「多人/多 CI 同时 apply 会怎样？锁怎么解决？」→ 后提交者基于旧 state 覆盖前者成果；backend 锁表串行化 apply，报错 acquiring state lock 即等队列。
5. 「resource 和 data source 的区别？」→ resource 声明要创建/管理的资源，data 只读引用已有对象（如查最新 AMI ID）；引用关系构成显式依赖，决定资源创建顺序。
6. 「create_before_destroy 与 prevent_destroy 各解决什么问题？」→ 前者破坏性更新先建后删避免停机；后者是防误删保险丝（高危资源禁止销毁）。
7. 「手动在控制台改了资源会怎样？怎么治理？」→ 改动不在 state 里，下次 apply 被覆盖；一切变更走 HCL，存量资源 `terraform import` 导入。
8. （思考题·AI 平台）「如何用 Terraform 实现 GPU 训练集群的『下班销毁、上班重建』？成本与风险如何权衡？」→ 资源层声明（实例族/数量/存储）进 HCL，destroy 释放按量计费成本；风险是状态丢失与启动等待，需配套 state 快照与调度脚本（开放题）。

## 8. 进一步阅读

- Terraform 官方文档（入门与核心概念）：https://developer.hashicorp.com/terraform/docs
- HCL 语言规范：https://developer.hashicorp.com/terraform/language
- Terraform 官方：state 与 backend 文档：https://developer.hashicorp.com/terraform/language/state
- Terraform 官方：资源生命周期与 lifecycle 参数：https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle
- Terraform 官方：module 与复用：https://developer.hashicorp.com/terraform/language/modules
- Terraform Registry（provider/module 市场，含 volcengine 等云厂商 provider）：https://registry.terraform.io/

---

## 来源

[^1]: Terraform 官方文档——什么是 Terraform 与 IaC 概述：https://developer.hashicorp.com/terraform/intro
[^2]: Terraform 官方——核心概念（resource/data source/provider/state/plan/apply）：https://developer.hashicorp.com/terraform/language 与 https://developer.hashicorp.com/terraform/intro/core-workflow
[^3]: Terraform 官方——state 的目的与最佳实践：https://developer.hashicorp.com/terraform/language/state
[^4]: Terraform 官方——lifecycle 参数（create_before_destroy/prevent_destroy）：https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle
[^5]: Terraform 官方——backend 与远端状态（S3+DynamoDB 锁表示例）：https://developer.hashicorp.com/terraform/language/settings/backends/s3
[^6]: Terraform 官方——变量与输出：https://developer.hashicorp.com/terraform/language/values
[^7]: Terraform Registry——provider 清单（含 docker: kreuzwerker/docker）：https://registry.terraform.io/

## 本章小结

**核心结论**（供后续章节引用）：
1. Terraform 管「资源层」生命周期：resource/data/provider/state/plan/apply 六概念，与 Ansible（节点层）、Helm（应用层）构成铁三角。
2. state 是「为什么 IaC 优于脚本」的关键机制：有记账、可 diff、承载依赖图；脚本无记忆，Terraform 是「有账本的管家」。
3. plan/apply 分离把「变更预演」机制化（B2）：先看 diff 再动手，apply 可重复（No changes 即幂等的资源层形态）。
4. 状态管理 = 集中后端（对象存储）+ 锁表：多人/CI 并发 apply 串行化，杜绝互相覆盖；state 含敏感属性必须加密存放。
5. 生命周期策略：create/update/destroy + lifecycle（create_before_destroy 无停机替换、prevent_destroy 防误删）是「可控变更与可控销毁」的保险丝。

**与持久理解的呼应**：本章把「U5：自动化治理复杂度的唯一手段」推到资源层——云资源的规模与生命周期复杂度使 IaC 从「可选」变为「唯一手段」；「B3：一切皆声明式、设计即代码」完整落地：HCL 声明进 Git、plan 进 CI、state 是现实账本，云拓扑第一次可以被评审、被回滚、被版本化。这也是 O5 的收尾（Python 脚本 → Ansible → Terraform 三层能力）与 O15（可运维性评估：资源的 destroy/回滚/隔离）的开始——下一章把这些机制提炼成**自动化设计原则**。

**自检清单**（对应当掌握的五件事）：
- [ ] 能讲清 six 概念（resource/data/provider/state/plan/apply）与铁三角分工 → 自测：面试题 1、2
- [ ] 能解释「为什么必须有 state」「为什么 plan/apply 分离」 → 自测：面试题 2、3
- [ ] 能配置后端 + 锁并说明并发场景的串行化 → 自测：面试题 4
- [ ] 能读会写基础 HCL（resource/data/variable/output/module/lifecycle）→ 自测：面试题 5、6、7
- [ ] 能按四步纪律执行变更（fmt→validate→plan→apply）并处理锁/import → 自测：面试题 4、7（需安装验证后实操）

**下一章预告**：脚本（26）让操作安全，Ansible（27）让机器状态声明化，Terraform（28）让资源生命周期可管理——三样工具各自的「为什么」背后，其实是一套共同的设计原则：幂等、可观测、可回滚、可测试、最小权限。下一章把它们提炼成原则本身，并回答「自动化代码为什么也要像产品代码一样评审、测试、回滚」——以及这些原则在 GPU 集群初始化与训练发布自动化里怎么用。