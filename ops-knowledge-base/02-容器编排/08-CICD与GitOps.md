# 08-CI/CD 与 GitOps

> 本模块收官章：Helm 让部署"可版本化"，但"Git 里的声明"和"集群里的现实"之间还差一个自动同步——
> 人在集群里手改配置，Git 里永远没有记录。本章把发布链路补齐：CI/CD 流水线各阶段、
> **GitOps（Git 是唯一事实来源）与 ArgoCD**、以及蓝绿/金丝雀/滚动三种发布模型的取舍。
> 全章贯穿一个词：**最小爆炸半径（B2）**——任何变更都可回滚、可灰度、可评估。

## 1. 这个东西是什么

**CI（Continuous Integration，持续集成）**是"每次代码变更都自动构建 + 测试"：把"合并即验证"变成机器行为；**CD（Continuous Delivery / Deployment，持续交付/部署）**是"验证通过后自动（或一键）发布"：把"部署"从手工操作变成管线阶段。两者串成一条流水线（pipeline）：**源码 → 构建 → 测试 → 制造镜像 → 更新部署声明 → 同步到集群**。[^1]

**GitOps** 是 CD 的一种具体范式，核心规定一句话：**Git 仓库是集群期望状态的唯一事实来源（single source of truth），集群里的 Agent（如 ArgoCD）持续拉取 Git 状态并向其收敛**。它把"发布"从"推送动作"变成"状态协商"——你想改什么，改 Git；集群自己会变成那样。Helm（上一章）解决"怎么把部署写成可版本化的 Chart"，GitOps 解决"谁保证集群始终等于声明（还自动同步）"。[^2]

## 2. 为什么运维关心它

- 没有 CI，每次合并都可能把坏代码带进主分支；没有 CD，发布靠"运维背命令清单"——两者都是事故制造机；
- GitOps 消灭"谁来同步"的人为因素：**集群里手动 kubectl 改的东西会被 GitOps 自动覆盖**（下一轮 sync 就把集群拉回 Git 声明）——"手改 == 幻影变更"；
- 发布模型决定事故的影响面：滚动/蓝绿/金丝雀的爆炸半径完全不同，选错模型，"一个小变更"可能变成"全员事故"；
- 回滚是发布安全的底线：GitOps 的回滚 = "把 Git 指回上一个 commit"，ArgoCD 秒级同步，比任何手动 kubectl 回滚都快、都可追溯；
- AI 平台衔接：训练镜像的发布、推理服务的灰度、平台组件（Prometheus/GPU operator）的升级，全部走这条链路；金丝雀发布对"推理服务某版本效果差"（延迟/错误率上升）尤其实用——先放 5% 流量观察再全量。

## 3. 核心原理

### 3.1 流水线各阶段：为什么构建测试要与部署隔离

一条标准流水线分两段，分界线就是"**镜像制造完成**"：

```
CI（质量闸门，每次代码变更）              CD（交付，验证通过后）
┌──────────────────────────┐     ┌────────────────────────────┐
│ 1. 源码 checkout           │     │ 5. 镜像推送到 registry      │
│ 2. 单元测试/静态检查        │     │ 6. 更新部署声明（改 Git 里的  │
│ 3. 构建镜像（多阶段，Ch2）   │────▶│    Chart/values——GitOps）    │
│ 4. 镜像扫描（trivy，Ch2）   │     │ 7. 同步/发布（滚动/蓝绿/金丝雀）│
└──────────────────────────┘     └────────────────────────────┘
  失败 → 流水线停，不进入 CD       失败 → 回滚，不留坏包在线上
```

*图 8-1：CI/CD 流水线——CI 是"合入前拦截"，CD 是"发布时受控"*

**为什么必须分两段**：CI 的频率高（每次 commit）、成本低（不碰生产）、失败的影响小（拦住一个坏包）；CD 的频率低（验证通过才发）、成本高（动生产）、失败影响大（要能秒回滚）。把两者混成一个"每次都发"的管线，等于把"生产变更"的频次和所有 commit 绑在一起——爆炸半径失控。这也是 B2 的组织化表达：**CI 把错误拦在合入前，CD 把错误限制在最小影响面内**。[^1]

### 3.2 GitOps：为什么是"拉"而不是"推"

传统 CD 是 **push 模型**：CI 构建完，用一个高权限凭证"推"进集群执行 kubectl。GitOps 换成 **pull 模型**：集群内常驻 Agent（ArgoCD）自己盯着 Git，一旦发现 Git 与集群有偏差，就自己补差（和 K8s 控制循环同构——第 3 章 3.2 节的心智模型在这里复用了）：

```
push 模型（传统 CD）                     pull 模型（GitOps / ArgoCD）
CI 构建 ──▶ 高权限凭证 ── push ──▶ 集群     Git 仓库（唯一事实来源）
   （凭证泄露=集群失守；                    ▲        │ 集群外的 ArgoCD
     断网/权限错→发布失败）                 │        │（轮询/Webhook 感知变更）
                                          └── 拉取声明 → 向集群收敛
                                   集群状态 ── 自我保持与 Git 一致（控制循环）
```

*图 8-2：push 与 pull 的本质差别——GitOps 把"发布动作"移进集群内部，凭证最小化、断网也能发布*

三个设计收益（也是面试高频题）：[^2]

- **单一事实来源**：集群"当前该是什么"永远可以回答——看 Git；手动改的东西在下次 sync 被覆盖，**手改 = 幻影变更**；
- **凭证最小化**：CI 不再需要直连集群的高权限凭证（它只写 Git/Registry），集群 Agent 只需"读 Git + 写集群"——攻破 CI 不等于攻破集群（呼应 U6 最小权限）；
- **可审计可回滚**：一切变更以 commit 呈现，回滚 = 指回上一个 commit，ArgoCD 自动同步，整个链路有 git log 可复盘。

ArgoCD 的操作模型围绕 **Application（应用）** 对象：`spec.source`（Git 仓库路径 + 目标修订）、`spec.destination`（集群 + namespace）、`spec.syncPolicy`（自动/手动同步、prune 是否删除多余资源）。**automatic sync + prune** 是"Git 是唯一真相"的强制执行：Git 里删了资源，集群里也会被删——这正是许多人"启用 prune 后资源被一波清掉"的翻车点，理解它是使用 GitOps 的前提。

### 3.3 发布模型：三种方式，三种爆炸半径

发布"新旧版本切换"有标准三件套，差异全在"爆炸半径"（出问题时影响多大、回滚多快）：[^3]

```
滚动（Rolling）                蓝绿（Blue/Green）             金丝雀（Canary）
旧 ─▶ 新 ─▶ 新 ─▶ 新         ┌蓝┐（新版本整组）              旧 ─▶ 旧 + 新(5%)
   └ 逐批替换，随时可停        │  └ 全部就绪后切流量（LB 一键）│         │
   爆炸半径：小（一批）         └绿┘（旧版本保持）              └ 观察指标 → 10% → 50% → 100%
   回滚：逐批走（较慢）         爆炸半径：可整组回切（秒级）    爆炸半径：5%（最精细）
   资源：不加                    资源：双倍                   回滚：切流量即可
   K8s 默认（Deployment）       资源成本高                    配置复杂度高
```

*图 8-3：三种发布模型——滚动省资源、蓝绿回滚快、金丝雀最小试错，选择取决于"多怕出事"*

选择口诀（生产判断依据）：**默认滚动**（K8s Deployment 自带，成本最低）；**追求秒级回滚**（如数据库 schema 不兼容）选**蓝绿**（先验证新组再切流量，花双倍资源买安全感）；**对效果不确定**（新算法、新推理模型、新依赖）选**金丝雀**（放 5% 流量，用真实指标决定放全还是回）。金丝雀的勇气来自**可观测性**：没有延迟/错误率指标做证据，"放 5%"和"放 100%"没有本质区别——这正是 03-可观测性模块（下一模块）的接口。无论哪种模型，回滚能力都要先于发布验证好——**发布前先确认"怎么回去"**。[^3]

## 4. 实战命令 / 配置文件

本章 argocd/kubectl 命令基于标准用法，需在有集群与 ArgoCD 环境验证；流水线示例为通用 CI 结构。

```bash
# ── ArgoCD（需集群 + argocd 命令行）──
argocd app create web \
  --repo https://git.internal/ops/web-deploy \
  --path charts/web --dest-server https://kubernetes.default.svc \
  --dest-namespace prod \
  --sync-policy automated --auto-prune        # 自动同步 + prune（慎用，见 3.2 节）
argocd app sync web                            # 手动触发同步（对照 Git 声明）
argocd app set web --helm-set image.tag=v2.0.1 # 覆盖 Helm values（写在 ArgoCD 侧，等价于改 Git）
argocd app rollback web <revision>             # 回滚（指回历史 revision）
kubectl get application -n argocd              # Application 对象：Synced/OutOfSync 状态
kubectl get app web -n argocd -o yaml          # 看 syncPolicy/health/source（排障入口）
# 排障词表：OutOfSync（Git 与集群不一致，等同步或不一致原因）、Synced OK、Degraded（健康检查失败）

# ── 流水线产物视角（kubectl，需集群）──
kubectl rollout status deployment/web          # 滚动发布进度（第 3 章）
kubectl rollout undo deployment/web            # 滚动回滚（K8s 原生，无 GitOps 时的底线）
```

**CI 流水线示例**（通用结构，镜像构建/扫描/推送复用第 2 章的多阶段 + trivy）：

```yaml
# .github/workflows/ci.yml（结构示例；不同 CI 平台字段各异）
name: ci
on:
  push:
    branches: [ main ]
jobs:
  build-and-test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: docker build -t app:ci .          # 构建镜像
      - run: trivy image --exit-code 1 --severity HIGH,CRITICAL app:ci   # 漏洞闸门（失败即拦截）
      - run: helm lint charts/web                # Chart 校验（上一章：渲染错误左移）
      - run: helm template charts/web > /dev/null
```

**GitOps 目录基线**（"环境即目录"，变更面即 diff）：

```
ops/web-deploy/
├── charts/web/            # Chart（与上一章的同一个 Chart 进同一个仓库）
├── base/values.yaml       # 环境无关默认
├── prod/values.yaml       # 生产覆盖（replicaCount/资源/标签）
├── staging/values.yaml
└── argocd/app-prod.yaml   # ArgoCD Application 声明（Application 本身也进 Git，app-of-apps）
```

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 集群里手改的东西突然"被还原" | GitOps 自动同步把集群拉回 Git 声明（手改=幻影变更） | 想改就改 Git；这功能本就是用来消灭手改的，别和它对打 |
| 开了 auto-prune 后资源被批量删除 | prune 会删除"Git 里不存在但集群里有"的对象 | 理解语义再启用；第一次开 prune 前先 `argocd app diff` 看差异面 |
| 同步成功但服务 Degraded | 健康检查失败（Pod 没就绪/探针不过） | `kubectl get app -o yaml` 的 health 详情 → 落到第 6 章三板斧 |
| 发布"看起来成功"但流量没切 | 蓝绿切换的 LB/traffic 权重未动 | 蓝绿的关键不在部署在"切流"；确认 ingress/LB 指向新组 |
| 金丝雀没有效果数据 | 只有部署策略没有指标对比 | 先配好延迟/错误率指标（可观测性），没指标别金丝雀 |
| CI 构建慢成瓶颈 | 镜像重建全量 + 扫描全库 | 层缓存（第 2 章层序）、trivy 增量缓存、并行阶段 |
| Secret 进 Git 被平台扫到 | values/环境目录里放了明文 | 外部密钥（Sealed Secrets/External Secrets），Git 只存引用 |

**调优注意**：发布链路的调优主线是"**把不确定前置化**"：CI 把错误拦在合入前（构建/扫描/lint 全自动），GitOps 把"环境漂移"拦在同步里（Git 是唯一真相），发布模型把"效果不确定"拦在灰度量里（金丝雀 + 指标）。三个环节每提前一层，生产事故的爆炸半径就小一层——这就是 B2 在发布链路上的完整形态。改完一次发布流程，用"如果这次变更出问题，影响多久、怎么回来"来复盘验证。[^3]

## 6. 调试 / 排障流程

```
"流水线失败 / 发布异常 / 集群与 Git 不一致"
  │
  ├─1. 流水线在哪一步挂？
  │      构建/测试失败 ──▶ 源码或依赖问题（CI 日志；扫描不过 → 修依赖）
  │      推送镜像失败 ──▶ registry 认证/网络
  │      helm lint/template 失败 ──▶ 模板问题（上一章渲染排障）
  ├─2. 进入了 CD 但发布异常 → ArgoCD Application 状态
  │      OutOfSync ──▶ argocd app diff 看差异；确认是否只是等待自动同步
  │      Degraded ──▶ health 详情 → kubectl describe/logs（第 6 章三板斧）
  ├─3. 发布了但行为不对 → 决定"往前走"还是"往回走"
  │      金丝雀指标异常 ──▶ 切回旧组（蓝绿回切 / 滚动 rollout undo）
  │      GitOps 回滚 ──▶ 把 Git 指回上一 commit → 自动同步（比 kubectl 回滚更可审计）
  ├─4. 手改被覆盖（幻影变更）→ 确认是 GitOps 在生效
  │      ──▶ 把想要的改动写进 Git 对应目录 → 同步
  └─5. 复盘 → 这次故障暴露的 CI/CD 缺口（缺哪种闸门/缺哪个指标）→ 左移进流水线
```

## 7. 面试题型库

1. 「CI 和 CD 的分界线在哪里？为什么必须分开？」→ CI 停在"镜像就绪"（构建/测试/扫描），CD 负责"发布受控"；CI 高频低成本拦错误、CD 低频高成本控影响，混在一起等于把生产变更绑定到每个 commit。
2. 「GitOps 的核心规定是什么？pull 模型相比 push 模型好在哪？」→ Git 是集群期望状态的唯一事实来源，Agent 向 Git 收敛；凭证最小化（CI 不碰集群）、断网可发布、一切变更可审计、回滚=指回 commit。
3. 「ArgoCD 的 Application 对象有哪些关键字段？OutOfSync 是什么？」→ source（Git/路径/修订）、destination（集群/ns）、syncPolicy（automated? prune?）；OutOfSync=Git 与集群有偏差，等自动同步或查差异。
4. 「手改集群里的资源，GitOps 会怎样？」→ 下次同步被覆盖回 Git 声明（幻影变更）；想改必须改 Git——这正是消灭环境漂移的机制。
5. 「滚动/蓝绿/金丝雀各怎么选？」→ 默认滚动省资源；要秒级回滚选蓝绿（双倍资源）；效果不确定选金丝雀（5%→100% 需要指标证据）；回滚能力必须先于发布验证。
6. 「金丝雀发布为什么必须配可观测性？」→ 没有延迟/错误率指标做证据，"放 5% vs 放 100%"只是形式；灰度决策本质是指标决策（接 03-可观测性模块）。
7. （思考题·AI 平台）「推理服务的新模型版本发布，适合哪种模型？为什么 GPU 推理的灰度要考虑显存/模型加载？」→ 开放题：金丝雀 + 指标（延迟 p99/错误率/GPU 利用率）最合适；新版本要预加载权重到显存（避免首请求超时）、显存翻倍规划（金丝雀期间新旧模型并存要吃双倍显存）——爆炸半径的 GPU 版本。

## 8. 进一步阅读

- 持续集成/持续交付概念（GitLab CI 文档）：https://docs.gitlab.com/ci/
- ArgoCD 官方文档（核心概念、Application/syncPolicy、app-of-apps）：https://argo-cd.readthedocs.io/
- GitOps 定义与原则（CNCF/GitOps Working Group）：https://opengitops.dev/
- Kubernetes Deployment 滚动更新与回滚：https://kubernetes.io/zh-cn/docs/concepts/workloads/controllers/deployment/
- 金丝雀发布实践（Argo Rollouts）：https://argo-rollouts.readthedocs.io/

---

## 来源

[^1]: GitLab CI 文档（流水线阶段、CI 与 CD 的划分）与 GitHub Actions 文档：https://docs.gitlab.com/ci/ 与 https://docs.github.com/zh/actions
[^2]: ArgoCD 官方文档（GitOps 核心概念、Application 对象、syncPolicy/auto-prune）：https://argo-cd.readthedocs.io/en/stable/core_concepts/ 与 https://opengitops.dev/
[^3]: Kubernetes 官方 Deployment 文档（滚动更新策略与回滚）与 Argo Rollouts 文档（蓝绿/金丝雀模型）：https://kubernetes.io/zh-cn/docs/concepts/workloads/controllers/deployment/ 与 https://argo-rollouts.readthedocs.io/en/stable/concepts/

## 本章小结

**核心结论**（供后续章节引用）：
1. CI/CD 分界线在"镜像就绪"：CI 高频低管控（构建/测试/扫描/lint 左移），CD 低频受控发（发布模型 + 回滚）；混在一起=爆炸半径失控。
2. GitOps = Git 是唯一事实来源 + 集群 Agent 向 Git 收敛（控制循环复用到发布层）；pull 模型带来凭证最小化、断网可发布、全链路可审计、回滚=指回 commit。
3. ArgoCD 的 Application（source/destination/syncPolicy）是 GitOps 的执行单元；`OutOfSync`=Git 与集群有偏差；auto-prune 会把"Git 里没有的"删掉——启用前先 diff。
4. 三种发布模型：滚动（默认省资源）、蓝绿（秒级回滚，双倍资源）、金丝雀（5% 起步最小试错，需要指标证据）；回滚能力先于发布验证。
5. 手改集群资源 = 幻影变更（会被 GitOps 覆盖）；一切变更进 Git，diff 即变更面，git log 即审计。

**与持久理解的呼应**：本章同时落地「U5（自动化是治理复杂度的唯一手段，O5）」与「O15（评估架构可运维性）」以及模块核心的「B2（最小爆炸半径）」——CI 拦错在合入前、发布模型控影响面、GitOps 保证可回滚可审计，三件事都是"让变更的爆炸半径可预测、可限制、可回退"。这也是「Q2（变更到底安不安全）」在这一模块的完整回答：灰度、回滚、错误预算里，灰度与回滚在本章落地，错误预算在 04-sre方法论 模块展开。下一模块（03-可观测性）将为"金丝雀的 5% 该不该放全"提供指标依据——发布勇气从可观测性来。

**自检清单**（对应当掌握的五件事）：
- [ ] 能画出 CI/CD 流水线各阶段并解释分界线 → 自测：面试题 1
- [ ] 能解释 GitOps 的 pull 模型与三大收益 → 自测：面试题 2
- [ ] 能读 ArgoCD Application 对象并解释 OutOfSync/auto-prune → 自测：面试题 3、4
- [ ] 能按"多怕出事"为场景选择发布模型并说明理由 → 自测：面试题 5、6
- [ ] 能说清"金丝雀发布为什么依赖可观测性" → 自测：面试题 6、7

**下一章预告**：审查完"部署怎么发"这一整套链路（容器→K8s→Helm→GitOps），一个问题浮出水面：**金丝雀放 5% 靠什么判断该不该放全？** 答案不在发布工具里，而在监控里——下一模块 03-可观测性 从 Prometheus 指标体系讲起，回答"系统现在健康吗、这个指标为什么能代表健康"。