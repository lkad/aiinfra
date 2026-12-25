# 07-Helm 与声明式交付

> 第 3-6 章你都是手写 yaml + `kubectl apply`——单机实验没问题，生产集群上百个服务就崩溃了：
> 配置没法复用、版本没法记录、回滚靠人肉。本章讲 Helm：用 **Chart** 把 K8s 应用打包成"可版本化、
> 可参数化、可回滚"的制品，把"部署"从操作变成**可审计的声明式交付**。这也是全教材 B3
> （一切皆声明式、设计即代码）第一次完整落地。

## 1. 这个东西是什么

Helm 是 Kubernetes 的**包管理器 + 发布管理器**。它把一组 K8s 对象（Deployment/Service/ConfigMap…）打包成一个 **Chart**（类似 apt 的 deb、npm 的包）：Chart 里是"模板 + 默认参数"，通过 `values.yaml` 注入差异，渲染出每个环境的实际 yaml。三个核心概念构成它的全部心智模型：[^1]

- **Chart**：应用的"配方"（源代码形态，可进 Git、可评审）——相当于"我要部署什么"；
- **Release**：Chart 的一次**部署实例**（同名 Chart 装到两个环境 = 两个 Release）——相当于"装在哪、装的这套实例"；
- **Helm 历史（history）**：每次 install/upgrade 产生一个修订号，可随时 **rollback**——相当于"装过的所有版本"。

Helm 与 kubectl 的本质区别一句话：**kubectl apply 是"对文件的操作"，Helm 是"对应用的版本管理"**——Helm 知道你这个应用装过 v1、v2、v3，以及怎么回到 v2。

## 2. 为什么运维关心它

- 没有版本化，"谁在什么时候把 configmap 改了什么"完全不可追溯——出问题时连"回滚到哪"都说不清；
- 模板化让"同一套 chart 部署 dev/staging/prod"从复制粘贴变成参数化——改一个值而不是改十处 yaml；
- upgrade 的声明式 diff + rollback 是发布安全感的来源：先看"会改什么"，错了"一键回滚"；
- `helm template` / `--dry-run` 让**渲染在 CI 里就能验证**，不用真实集群就能抓模板错误——发布前置验证的左移；
- 与 05-自动化IaC 模块的衔接：Helm 管"K8s 内部"（应用编排），Terraform 管"K8s 外部"（基础设施），两者常配合（Terraform 建集群 → Helm 装应用）；AI 平台衔接：`nvidia`、`prometheus`、`argocd` 等基础设施也是以 Helm Chart 形态交付的——会读 Chart 才能读懂别人的平台怎么搭的。

## 3. 核心原理

### 3.1 Chart 结构：模板 + 参数 = 可复用

一个标准 Chart（用 `helm create` 生成，本实验验证过目录结构）长这样：[^2]

```
mychart/
├── Chart.yaml          # 元数据：name/version/appVersion/dependencies（Chart 的"身份证"）
├── values.yaml         # 默认参数（部署时的可调旋钮集中在这里）
├── charts/             # 依赖的子 Chart（如 redis、mysql 子包）
├── templates/          # Go template 模板：deployment.yaml / service.yaml / _helpers.tpl …
├── templates/NOTES.txt # 安装成功后的提示文案
└── .helmignore         # 打包时忽略的文件（类似 .dockerignore）
```

用 `docker` 类比最好记：**Chart.yaml 是镜像元数据，values.yaml 是环境变量，templates 是 Dockerfile 里的指令**。而模板与参数分离是这个设计的灵魂：templates 里写"结构与逻辑"，values 里写"各环境的差异"——生产、预发、开发差异只有 values 不同，结构不复制。

### 3.2 模板渲染：values + 内置对象 + 函数 = 目标 yaml

Helm 模板是 Go template 方言。渲染时有三类输入：**values**（`values.yaml` + `--set`/`--values` 覆盖）、**内置对象**（`.Release` 发布信息、`.Chart` 元数据、`.Capabilities` 集群能力）、**用户自定义对象**。渲染管线：[^3]

```
values.yaml（默认值）  ─┐
--set / -f（覆盖值）    ─┼─▶ 模板引擎（Go template）──▶ 渲染出的完整 K8s yaml
templates/*.yaml（模板）─┘         │ 内置对象：.Values .Release .Chart .Capabilities
                                  ▼
                    helm template（纯客户端，无集群即可验证渲染结果——本实验实测通过）
                    helm lint（静态检查语法与最佳实践——本实验 0 failed）
```

*图 7-1：渲染管线——values 与模板分两路输入，内置对象补充元信息，输出是可 apply 的 yaml*

模板里的常用写法与函数（几乎每个生产 Chart 都用）：

```yaml
# templates/deployment.yaml（节选，标准写法）
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "mychart.fullname" . }}        # include：引用 _helpers.tpl 里定义的命名模板
  labels:
    app.kubernetes.io/instance: {{ .Release.Name }}   # 内置对象 .Release
spec:
  replicas: {{ .Values.replicaCount | default 1 }}     # default 函数：缺省兜底（防 nil 渲染报错）
  template:
    spec:
      containers:
        - name: {{ .Chart.Name }}                     # 内置对象 .Chart
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          resources:
            {{- toYaml .Values.resources | nindent 12 }}   # toYaml 把 map 转 yaml；nindent 缩进对齐
```

三个最常遇见的函数语义要记住：`default`（值不存在时给默认值，防"只配一半"）、`required`（关键值必须提供，缺失直接渲染失败——比静默用空值安全）、`toYaml | nindent`（把结构化数据拼进模板并正确缩进——缩进错了 yaml 就废了，`helm lint`/`helm template` 能抓住）。

**为什么 Helm 用模板而不是直接写死**：kubectl 时代每个环境一份 yaml，改一个参数要改 N 份。模板把"变化的部分"收敛成一个旋钮（values），这既是复用，也是**声明式的第一次升级**——不再"复制-粘贴-手改"，而是"同一份声明 + 不同参数"。

### 3.3 三流模型：chart / release / history 与回滚

Helm 发布升级的版本化语义由"三个流"构成：

```
Chart（配方）                       Release（实例）               History（历史）
┌──────────────┐   helm install   ┌──────────────┐   upgrade   ┌──────────────┐
│ myapp-0.1.0  │ ───────────────▶ │ myapp v1     │ ──────────▶ │ rev1 → rev2  │
│ myapp-0.2.0  │   helm upgrade   │              │   upgrade   │ rev2 → rev3  │
│ （版本在      │ ───────────────▶ │              │ ──────────▶ │ rev3 ← 可随时 │
│  Chart.yaml）│                  │              │  rollback   │     回退      │
└──────────────┘                  └──────────────┘             └──────────────┘
     源码进 Git（可评审）            每环境一个实例               每条记录可审计
```

*图 7-2：Helm 三流——chart 管"配方版本"，release 管"实例"，history 管"发布历史与回滚"*

- **install**：chart 首次部署为 release（记 rev1）；
- **upgrade**：改 values 或 chart 版本后升级（记 rev2/rev3…）；升级前 Helm 会做**三路合并（three-way strategic merge）**——对比"上次 apply 的 yaml、现在实际集群里的对象、这次新渲染的 yaml"，保证用户手动改过的字段（比如 kubectl 补的 annotation）不被覆盖，这是 Helm"尊重现状"的关键设计；
- **rollback**：任意时刻回滚到任意历史修订——等价于"把发布当成 git 提交一样可回退"。

运维含义：**发布 = 一次可审计的修订**。升级前 `helm diff`（diff 插件）/`--dry-run` 看变更面（爆炸半径评估），升级后 `helm history` 确认修订号，出问题 `helm rollback <release> <rev>` 秒级回退。[^4]

### 3.4 设计即代码：Chart 就是基础设施的"源代码"

Helm 把"部署配置"从"运维口头记忆 / 人肉 kubectl"变成了**代码**，因此天然接入软件工程的资产管线——这正是 B3（设计即代码）的落地形态：[^5]

- **版本化**：Chart 进 Git，tag 即版本，`git log` 就是"集群配置的演进史"；
- **评审**：改 Chart = 提 PR = 走代码评审，评审点包括"values 默认值是否安全（Secret 是否泄露）、`required` 是否拦住关键值、`securityContext` 是否允许非 root"；
- **测试**：CI 里 `helm lint` + `helm template` + 渲染后 yaml 的静态扫描（如配置检查、OpenAPI 校验）——渲染错误在合入前就被抓住，而不是在集群里炸；
- **审计**：release 的 history 让"谁在何时把某环境改成了什么"可追溯，配合后面 GitOps（下一章）彻底消灭"集群里手动改"。

代价与边界也要说清：Helm 管的是"K8s 应用编排"，管不了集群本身、管不了云资源——那是 Terraform/Ansible 的地盘（05-自动化IaC 模块）；values 越复杂模板越难读，过度的"万能化"（几千个参数）会让 Chart 变成新一层泥潭——**模板是复用工具，不是抽象炫技**。

## 4. 实战命令 / 配置文件

本章命令在本实验环境（Helm v3.14.0）无集群状态下验证：`helm create/lint/template` 与 `helm install --dry-run=client` 无需集群即可运行；涉及真实集群的 install/upgrade/rollback 需在有集群环境验证。

```bash
# ── Chart 生命周期（本实验实测）──
helm create mychart                    # 生成标准 Chart 骨架（Chart.yaml/values/templates 齐全）
helm lint mychart                      # 静态检查：语法/最佳实践（实测输出 0 failed；icon 提示可忽略）
helm template mychart                  # 纯客户端渲染出最终 yaml——无需集群即可验证（实测通过）
helm template mychart --set image.tag=v2.0   # 渲染时注入参数，观察输出变化（发布前置验证左移）
helm package mychart                   # 打包成 mychart-0.1.0.tgz（可分发的 Chart 制品）

# ── 发布（需集群）──
helm install web ./mychart --namespace prod      # 安装为 release "web"（记 rev1）
helm install web ./mychart --dry-run=client --debug   # 客户端模拟渲染（本实验无集群可跑，观察 diff）
helm upgrade web ./mychart --set replicaCount=5 --namespace prod   # 升级（记 rev2，三路合并保留手动改动）
helm history web -n prod                          # 修订历史：修订号/变更时间/状态（REVISION 1,2,3…）
helm rollback web 2 -n prod                       # 回滚到 rev2（秒级回退，可审计）
helm status web -n prod                           # release 状态与 NOTES 输出
helm list -A                                      # 全命名空间的 release 清单

# ── 参数注入与校验（需集群的除外）──
helm template mychart --values prod-values.yaml   # 用完整 values 文件渲染（环境基线化）
helm lint mychart --set securityContext.runAsNonRoot=true   # lint 时注入参数也能查
helm show values mychart                          # 查看 chart 的默认 values（部署前先看旋钮）
```

**values 分层**（生产实践——不把敏感/环境差异写进 chart 自带 values）：

```yaml
# values.yaml（chart 自带，默认值，全环境通用）
replicaCount: 1
image:
  repository: nginx
  tag: ""
  pullPolicy: IfNotPresent
service:
  type: ClusterIP
  port: 80
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits:   { cpu: 500m, memory: 256Mi }
```

```yaml
# prod-values.yaml（生产环境覆盖：放在 Git 的"环境目录"，不进 chart）
replicaCount: 5
image:
  repository: registry.internal/app
  tag: "v2.0.1"
service:
  type: NodePort
resources:
  requests: { cpu: "1", memory: 2Gi }
  limits:   { cpu: "2", memory: 4Gi }
```

```bash
# 部署时：helm upgrade web ./mychart -n prod -f prod-values.yaml
#   ——环境差异收敛在 prod-values.yaml 一个文件里，diff 即"本次变更面"
```

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 渲染出的 yaml 缩进错乱/非法 | toYaml 没配 nindent（toYaml 输出不缩进） | `toYaml .Values.xxx \| nindent N`；`helm lint`/`template` 前置抓错 |
| 值没传时渲染失败或静默空值 | 模板直接取 `.Values.xxx` 无兜底 | 用 `default` 兜底或 `required` 强校验关键值 |
| upgrade 把手动改的字段覆盖了 | 不太会发生——三路合并设计如此 | 理解 three-way merge；要"绝对重置"才考虑自定义策略 |
| Secret 明文进 values/渲染产物 | 模板把 stringData 拼进去了 | 用外部密钥（Sealed Secrets/外部 Secret 插件），values 只放引用 |
| 回滚后镜像没变 | rollback 回的是 helm 修订，镜像以模板渲染值为准 | rollback 后 `helm get values` / `kubectl get deploy -o yaml` 核对 |
| 依赖子 Chart 版本漂移 | charts/ 里锁定的版本被覆盖 | `helm dependency update` 后 review `Chart.lock` |
| 上千参数不可维护 | Chart 过度参数化 | 默认值进 values.yaml，环境差异按配置文件收敛，别把逻辑全写成 if |

**调优注意**：Helm 的"性能"主要是**可维性**——渲染快慢无关紧要，`diff` 面与"改动是否可审计"才重要。发布纪律就三条：升级前 `helm template/dry-run` 看变更面、升级后看 `helm history` 确认修订号、任何异常 `helm rollback` 优先于继续调试。把这套当 git 用：每个 release 修订 = 一次可按需回退的提交。[^4]

## 6. 调试 / 排障流程

```
"Helm 发布失败 / 升级后行为异常"
  │
  ├─1. 渲染期失败？→ helm lint / helm template（无需集群）
  │      语法/缩进错误 ──▶ 修模板（toYaml|nindent / default-required 兜底）
  │      取值缺失 ──▶ 检查 values 覆盖（--set / -f 优先级：-f > --set > values.yaml）
  ├─2. 安装/升级报集群错误 → helm status / helm list 看 release 状态
  │      release 处于 failed ──▶ helm rollback <release> <上一修订>（先止血）
  ├─3. 升级后服务异常 → helm history 找"上一个正常修订号"
  │      helm diff <rev> <rev-1>（diff 插件）看变更面 → 定位变更对象
  │      结合 kubectl describe/logs（第 6 章三板斧）区分"模板错"与"应用错"
  ├─4. 每次都要"手改"的字段丢失 → 理解 three-way merge；别在集群里手改，
  │      把改动收敛回 values/源码——集群里的手改是下一章 GitOps 要消灭的真凶
  └─5. 结论 → 修模板或 values → 重跑 helm upgrade → 验证 → history 记录留档
```

## 7. 面试题型库

1. 「Helm 和 kubectl apply 的本质区别？」→ kubectl 是"对文件的操作"，Helm 是"对应用的版本管理"：模板化、release 实例化、history 可回滚、可审计。
2. 「Chart 的标准结构里各文件职责？」→ Chart.yaml 元数据、values.yaml 默认参数、templates 渲染模板（Go template）、charts 依赖子 Chart、NOTES.txt 安装提示。
3. 「模板渲染常用的内置对象与函数？default 和 required 区别？」→ .Values/.Release/.Chart/.Capabilities；default 缺省兜底（防 nil），required 强校验（缺失即失败），toYaml|nindent 处理结构化数据缩进。
4. 「install / upgrade / rollback 分别在什么时候用？history 有什么用？」→ 首次装/变更升级/失败回退；history 记录每次修订（可审计、可回滚到任意修订）。
5. 「upgrade 的三路合并是什么？解决什么问题？」→ 对比"上次 apply 的 yaml、集群现状、新渲染结果"三者合并，保留用户手改字段不被覆盖——Helm 尊重现状而不是盲写。
6. 「Helm 与 Terraform 的分工边界？」→ Helm 管 K8s 内（应用/工作负载编排），Terraform 管 K8s 外（集群/云资源/基础设施）；生产常组合：Terraform 建集群 → Helm 部署应用。
7. （思考题·AI 平台）「把 Prometheus/GPU operator/Volcano 以 Helm Chart 交付的好处？平台方如何用 values 向不同租户暴露可调参数又不失控？」→ 开放题：基础设施可版本化可回滚（B3）；values 收敛"允许租户调什么"（资源配额/副本），关键安全字段用 required + 默认安全值，防止租户把平台改坏。

## 8. 进一步阅读

- Helm 官方文档（概念：Chart/Release/History）：https://helm.sh/docs/
- Chart 最佳实践指南：https://helm.sh/docs/chart_best_practices/
- 模板函数与内置对象：https://helm.sh/docs/chart_template_guide/
- 三路合并与升级语义：https://helm.sh/docs/faq/changes_since_helm2/（v3 变更说明）
- Chart 仓库（Artifact Hub）：https://artifacthub.io/

---

## 来源

[^1]: Helm 官方概念文档（Chart/Release/History 三概念）：https://helm.sh/docs/topics/charts/ 与 https://helm.sh/docs/intro/using_helm/
[^2]: Helm 官方 Chart 结构指南（Chart.yaml/values/templates/charts/依赖）：https://helm.sh/docs/topics/charts/
[^3]: Helm 官方模板指南（内置对象 .Values/.Release/.Chart/.Capabilities 与函数）：https://helm.sh/docs/chart_template_guide/functions_and_pipelines/ 与 https://helm.sh/docs/chart_template_guide/builtin_objects/
[^4]: Helm 官方升级与回滚文档（upgrade/rollback/history/--dry-run 语义）：https://helm.sh/docs/helm/helm_upgrade/ 与 https://helm.sh/docs/helm/helm_rollback/
[^5]: Helm 官方 Chart 最佳实践（values 设计、命名模板、security 字段建议）：https://helm.sh/docs/chart_best_practices/

## 本章小结

**核心结论**（供后续章节引用）：
1. Helm 三概念：Chart（配方/源码）、Release（部署实例）、History（版本历史）——发布从"操作"变成"可审计的版本化对象"。
2. Chart = 模板 + 参数：values.yaml 收敛环境差异，templates 用 Go template 渲染；`default`/`required`/`toYaml|nindent` 是三个必会函数。
3. 渲染可在无集群环境验证（`helm lint`/`helm template`/`--dry-run=client`，本实验实测）——发布前置校验左移到 CI。
4. upgrade 是声明式 diff + 三路合并（尊重用户手改），rollback 是"发布像 git 提交一样可回退"；history 全量可审计。
5. Chart 进 Git = 设计即代码（B3）：版本化、评审、CI 测试、审计一条龙；边界是"Helm 只管 K8s 内部，集群外归 Terraform（05 模块）"。

**与持久理解的呼应**：本章是「U5（自动化是治理复杂度的唯一手段）与 B3（一切皆声明式、设计即代码）」在容器模块的完整落地（O5）：Chart 把部署声明成可版本化、可评审、可测试的源代码资产；upgrade 的三路合并与 rollback 把"变更安全"做成机制而非人的谨慎（呼应 B2 最小爆炸半径）。下一章在这个基础上再加"自动同步"——GitOps 让"Git 里的声明"自动成为"集群里的现实"。

**自检清单**（对应当掌握的五件事）：
- [ ] 能解释 Chart/Release/History 三概念并画出三流模型 → 自测：面试题 1、2
- [ ] 能读会写基础模板（include/default/required/toYaml|nindent）→ 自测：面试题 3
- [ ] 能用 `helm lint`/`helm template` 在无集群环境验证渲染（本实验已走通）→ 自测：面试题 3
- [ ] 能讲清 install/upgrade/rollback 流程与三路合并语义 → 自测：面试题 4、5
- [ ] 能说清 Helm 与 Terraform 的分工边界 → 自测：面试题 6

**下一章预告**：Helm 让"部署可版本化"，但还有一个洞：**谁在集群里手动 kubectl 改了配置，Git 里是没有的**。下一章讲 CI/CD 与 GitOps：流水线各阶段、"Git 是唯一事实来源"的 ArgoCD 自动同步，以及蓝绿/金丝雀/滚动三种发布模型的爆炸半径取舍。