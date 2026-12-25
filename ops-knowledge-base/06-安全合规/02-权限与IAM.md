# 02-权限与IAM

> 第 1 章把"机器入口"守住了，这一章回答**"谁进来之后能干什么"**：最小权限为什么优于
> 一把 root、Linux 的 ugo/ACL/capabilities 三层权限模型、sudo 细粒度、K8s 的 RBAC，
> 以及"密钥为什么必须集中管理"（Vault/云 KMS）。
> 一句话主线：**权限设计的全部目标，是让"任何一次越权"都有最小爆炸半径，且可以被审计归因**。

## 1. 这个东西是什么

权限（authorization）回答"身份（authentication）确认你是你之后，你能对哪些资源做什么"。它跟第 1 章的基线是两条线：基线管"机器默认长什么样"，权限管"机器上每个动作的授权边界"。IAM（Identity and Access Management）是把这套逻辑从单机上升到组织/平台层的统称：**身份（谁）→ 授权（能做什么）→ 审计（做了没）**三件套，Linux 的权限模型是它的单机实现，K8s 的 RBAC 是它在集群层的实现，云平台 IAM 是它在多账号层的实现。[^1]

这一章的落点很具体：Linux 上，一个文件的访问控制由 ugo/rwx 决定，超出 ugo 的粒度用 ACL，进程级的越权通道用 capabilities 裁剪；sudoers 决定"普通用户能提权到哪一步"；K8s 里 RBAC 决定"哪个 ServiceAccount 能操作哪些 API 对象"；而所有服务要用的密码、API Key、令牌，应该集中收进密钥管理系统（Vault、云 KMS）。四个层次从"单文件"到"平台"，是同一个"最小权限"哲学的逐级放大。

## 2. 为什么运维关心它

- **最小权限直接决定爆炸半径（B2）**：一台被攻破的机器，如果运维日常用 root 操作，攻击者拿到 root 就拿到了整台机器的一切；如果日常是"专用低权账号 + 按需提权"，攻破一台节点只是拿下一个低权 shell。**权限大小 = 事故的天然边界**，这是 05-自动化IaC 第 29 章"最小权限"原则在系统层的兑现；
- **权限不可归因 = 事故不可复盘**：一票人共用一个 root，出事时无法回答"谁干的"；最小权限 + 独立账号 + 审计（第 4 章 Ch33）三者搭配，复盘才能对齐"谁、何时、能做什么"；
- **密钥是安全事故的最大放大器**：明文密钥一旦流出（代码仓库、配置文件、聊天记录），攻击者不攻破任何系统就拿到了通行证。SSM 密钥必须集中管理：存进 Vault/KMS、动态签发、到期轮换——初始防线防不住，靠"凭据生命周期"来兜；
- **RBAC 是 K8s 多租户的技术底线**：集群里算法同事要部署、要访问日志，没有 RBAC 就只能"给 kubeconfig"或"给管理员"，后者是权限灾难（02-容器编排 模块已提到 PodSecurity 层面的收敛，本章补齐账户层）；
- **AI 平台衔接**：训练数据、模型权重是企业最贵的资产，07-ai平台运维 里"谁能读权重、谁能触发推理、训练镜像拉取用什么凭据"全部落在权限与 IAM 上——GPU 集群的租户隔离（namespace + RBAC + NetworkPolicy）是这一章方法论的第一个大型实战现场。

## 3. 核心原理

### 3.1 最小权限：为什么"优于扫一遍也得记着的 root"

先直面那个最常见的反驳："我用 root 干了很多年，我小心，我不会出事。" 最小权限反对的不是"小心"，而是**"小心需要记忆，而系统权限是声明式的、可以穷举的"**。人脑记住"这台机器我开过 3306""那个脚本用了 root"——随着机器与脚本数量增长，记忆必然失效；而权限系统的设计目的正是**把"谁对什么做了什么"变成机器可查的状态，而不是个人记忆**。[^2]

```
               攻击者拿到会话后的能力半径
┌────────────────────────────────────────────────────┐
│  root 日常工作                │  最小权限日常        │
│                              │                    │
│  ┌────────────────────────┐  │  ┌──────────────┐  │
│  │ 读/写所有文件          │  │  │ 只能写自己     │  │
│  │ 装/删任何软件          │  │  │ 的项目目录     │  │
│  │ 改任意系统配置+窃取密钥 │  │  │ 读日志         │  │
│  │ 隐藏踪迹（改审计日志）  │  │  │ 装不了软件     │  │
│  └────────────────────────┘  │  │ 动不了他人数据  │  │
│       爆炸半径 = 全机器        │  └──────────────┘  │
│                              │   爆炸半径 = 一个角色 │
└────────────────────────────────────────────────────┘
        权限越大，事故边界越大；最小权限 = 把边界画在"够用"
```

*图 2-1：最小权限的直观意义——不是"不信任员工"，而是把事故的天然边界画在做完工作所需的最小圈内*

最小权限还有一层设计含义：**权限要可演进**。“扫一遍也得记着 root”意味着权限不可审阅——你不知道现在系统里哪些凭据还活着；最小权限则要求权限与职责一一映射（后面 3.4 的 Role），职责变化时权限随角色调整，而不是“这个人一直有 root 直到离职”。这呼应 05 模块第 29 章的"审计配套"：权限越小，出事的嫌疑面越小。

### 3.2 Linux 权限三层：ugo、ACL、capabilities

Linux 的权限不是一层而是三层，从粗到细，各自解决上一层的粒度不足：[^3]

```
L1  ugo/rwx（传统位权限）       粒度：按"属主/属组/其他人"三分
    rwxr-xr-x + setuid/setgid/sticky
    └─ 粒度不足：想让 a 用户读、b 用户写、c 用户不可见？三分不够用了

L2  ACL（访问控制列表）          粒度：任意用户/组的细粒度例外
    setfacl -m u:alice:rw file
    └─ 粒度不足：ACL 只能表达文件访问；进程"能不能开端口、能不能 chown"？
       那是内核能力（capability），不是文件权限

L3  capabilities（能力位）       粒度：root 的超级权限按位拆分
    CAP_NET_BIND_SERVICE（开特权端口）
    CAP_SYS_ADMIN（挂载等）…
    `capsh --print` / `getcap /usr/bin/ping`
```

*图 2-2：权限三层——ugo 管"传统访问"，ACL 管"越界例外"，capabilities 管"进程级能力裁剪"*

为什么需要三层而不是一层？因为资源类型不同：文件/目录用 ugo+ACL，无需引入进程概念；但**进程**的越权通道（打开私密端口、改变文件属主、加载内核模块）是"能力"而非"文件权限"。内核把 root 的超级职权拆成几十个 capability 位（`capabilities(7)`），进程默认继承的位集可被收窄——这正是 02-容器编排 第 8 章 `--cap-drop ALL` 的底层机制。本实验机实测：`getcap /usr/bin/ping` 可见 `cap_net_raw+ep`（ping 需要原始套接字能力），而 `/etc/shadow` 是 `rw-r----- root shadow`（属主 root 读写、属组 shadow 读、其他人无权限）——两个例子分别展示 L3 与 L1 的形态。

### 3.3 sudo 细粒度：提权通道的"最小化"

sudo 是单机提权通道：普通用户经过 win 策略（sudoers 文件）被允许以某身份执行指定命令。**sudoers 的本质是一条条"谁 → 在哪台机器 → 以什么身份 → 能跑哪些命令"的规则**，`visudo` 是它的安全编辑入口（语法校验 + 并发保护）。[^4]

```
允许某用户做备份任务（只给需要的命令，不给 ALL）：
zabbix   ALL=(root)  /usr/bin/tar, /usr/sbin/dump, /usr/sbin/restore
                    └ 允许的每条命令都写全路径——PATH 通配是提权漏洞的温床
```

本实验机实测 `sudo -l` 输出 `(ALL) NOPASSWD: ALL`——vagrant 开发环境的典型宽放，正好作为反面教材：**"全部机器、任何命令、免密"**等于没有 sudoers。生产上，"能 sudo 全部"与"不能 sudo 任何"之间，应该存在一档"能 sudo 指定命令"，这档就是运维日常最常用的最小提权形态。

### 3.4 IAM 与 RBAC：从"人"到"角色"再到"绑定"

单机到集群/平台后，"用户"不够用了：K8s 里真正做事的是 Pod 里的进程（ServiceAccount），云平台上做事的是 API 调用（AccessKey）。所以现代 IAM/RBAC 抽象成三个对象，**人不再直接绑权限，而是绑角色，角色绑权限，人进角色**：[^5]

```
        ┌──────────┐      ┌──────────────┐      ┌────────────────┐
        │ Identity │      │    Role      │      │  Permission    │
        │ 身份/主体  │─────▶│  角色        │─────▶│  权限/操作集    │
        │ 人/SvcAcct│      │  Role/Binding│      │  verbs+objects │
        └──────────┘      └──────────────┘      └────────────────┘
               │                 │                        │
               └────── K8s：Role/ClusterRole + RoleBinding/ClusterRoleBinding
               └────── Vault：policy 绑定到 entity/role
               └────── 云 IAM：user/role+policy（如 AWS IAM）
```

*图 2-3：IAM 三层抽象——身份与权限解耦的中间件是"角色"，审计与轮换都以角色为单位*

为什么非要中间插一个"角色"？两点：一是**批量与演进**——给 50 个新算法同事配权限，只需把他们加进"算法-只读"角色，而不是逐人写 50 份权限；二是**审计**——审计日志只需要回答"这个角色能做什么"，角色里的成员变动是高频操作，角色本身的权限变动是低频评审对象。K8s 的 RBAC 对象（Role/ClusterRole + Binding）就是这套抽象的标准实现（需在部署环境验证，02-容器编排 模块已有基础）。

### 3.5 密钥集中管理：为什么静态密钥必须换成"凭据生命周期"

先定义：**静态凭据**（写在配置文件里的密码/API Key）与**动态凭据**（每次按需签发、短时有效、到期作废）是两种哲学。静态凭据的全部问题是一个问题：**它只有"泄露"和"没泄露"两个状态，而"没泄露"无法被证明**——凭据写进了多少份配置文件、多少段聊天记录、多少份备份，没人数得清。所以密钥管理系统的核心设计动机不是"找个地方存密码"，而是**把凭据从"静态存在于多处"变成"动态签发于一处"**。[^6]

```
                静态凭据（危险）                      动态凭据（Vault）
   ┌──────────────────────────────┐    ┌──────────────────────────────┐
   │ 密码 123456 写在 5 个配置文件 │    │ 应用启动时向 Vault 取一趟     │
   │ 泄露 = 永久有效、无审计、难回收 │    │ 凭据短时有效（TTL）           │
   │ 只能"全量改禁一轮"             │    │ 到期自动作废，可随时吊销       │
   └──────────────────────────────┘    │ 每次取用都有审计日志           │
                                       └──────────────────────────────┘
      泄露一次 = 灾难                       泄露一次 = 过期的一张票
```

*图 2-4：密钥为什么集中管理——把"泄露后的成本"从"永久"降为"一张过期票"*

HashiCorp Vault 是这个领域的开源代表作，其核心机制值得按概念拆：**seal/unseal**（主密钥分片，quorum 解锁，防单点盗取）、**secret engine**（kv 存储、数据库动态凭据、Transit 加密即服务）、**policy**（对路径的最小权限）与 **auth method**（应用身份接入，如 K8s ServiceAccount 绑定）。云平台的 KMS（如云厂商 KMS）解决的是相邻问题——**加密密钥的托管**：数据用数据密钥加密，数据密钥被 KMS 主密钥包一层（信封加密），加解密调用云 KMS API，密钥本体不落应用。**Vault 管"凭据的签发与生命周期"，KMS 管"加密密钥的托管"**，两者常组合使用（Vault 的密钥也可由 KMS 保护）。本实验机未安装 Vault，命令部分标「需在部署环境验证」。

### 3.6 多因素认证：把"知道什么"升级成"拥有什么 + 是什么"

前面所有的口令/密钥都属于"你知道什么"（something you know）这一因素。密码会被爆破、密钥会被窃取，于是第二因素登场：**拥有什么**（TOTP 令牌、Yubikey、手机推送）与**是什么**（生物特征）。MFA 的收益曲线陡峭——它把"窃取凭据"从"成功"降级为"第 0 步"：攻击者拿到密码，还差第二因素。落到运维场景：**SSH 登录、云控制台、Vault 人类入口、GitOps 的审批动作**都应是 MFA 覆盖点；自动化（机器身份）则用动态凭据与证书替代"人肉 MFA"（机器没有第二因素，所以机器身份必须走 3.5 的短期凭据而非静态密码）。[^7]

## 4. 实战命令与配置文件

本章命令在本实验环境（Ubuntu 20.04.6）实际执行验证；Vault 与 K8s RBAC 本机无部署环境，标注「需在部署环境验证」。

### 4.1 Linux 权限：ugo / ACL / capabilities

```bash
# ── ugo 基础（本实验机实测）──
id vagrant                     # uid=1000(vagrant) gid=1000(vagrant) groups=...1000(vagrant)
ls -l /etc/shadow              # -rw-r----- 1 root shadow → 属主 root 读写，属组 shadow 读，其他人无权限
sudo chown alice:ops /data/app # 改属主:属组；改完用 ls -l 确认
sudo chmod 750 /data/app       # 属主 rwx、属组 r-x、其他人无 → 生产态常用 750/640 而非 777
sudo chmod g+s /data/share     # setgid：目录内新文件继承属组（共享盘常用）
sudo chmod +t /tmp             # sticky bit：/tmp 人人可写但删不了别人的

# ── ACL：给 ugo 之外的"某个用户"开小门（本实验机实测）──
touch /tmp/ops/f.txt && echo hi > /tmp/ops/f.txt
sudo setfacl -m u:www-data:r /tmp/ops/f.txt     # 只给 www-data 读
getfacl /tmp/ops/f.txt
# # file: /tmp/ops/f.txt
# user::rw-           ← 属主位
# user:www-data:r--   ← ACL 位（新增的例外）
# group::r--
# mask::r--
# other::r--
sudo setfacl -x u:www-data /tmp/ops/f.txt       # 移除该 ACL 条目
sudo setfacl -Rm u:alice:rw /srv/team/          # 递归给目录下所有现有文件生效

# ── capabilities：进程级能力的查看与裁剪（本实验机实测）──
getcap /usr/bin/ping             # /usr/bin/ping = cap_net_raw+ep
cp /bin/touch /tmp/ops/touch-demo
sudo setcap cap_chown+ep /tmp/ops/touch-demo    # 给该二进制"改属主"能力
getcap /tmp/ops/touch-demo       # /tmp/ops/touch-demo = cap_chown+ep
sudo setcap -r /tmp/ops/touch-demo              # 收回
grep CapEff /proc/self/status    # 当前 shell 能力位（本机实测 0000000000000000 = 无特权能力）
```

### 4.2 sudo 细粒度

```bash
# ── 语法检查（本实验机实测）──
sudo visudo -c
# /etc/sudoers.d/README: parsed OK
# /etc/sudoers.d/vagrant: parsed OK

# ── 查看当前提权范围（本实验机实测输出，反面教材）──
sudo -l
# User vagrant may run the following commands on test6:
#     (ALL) NOPASSWD: ALL          ← 全部机器+全部命令+免密=权限灾难

# ── 细粒度规则：/etc/sudoers.d/backup-ops（用 visudo -f 编辑）──
# 让 backup 用户只能跑备份相关命令，且只能在本机：
#   backup ALL=(root) /usr/bin/tar, /usr/sbin/dump, /usr/sbin/restore
# 让 alice 可以以 deploy 用户身份跑发布脚本（最小化提权，而非直接到 root）：
#   alice ALL=(deploy) /opt/cicd/deploy.sh
# 限制主机来源（跳板机才能提权）：
#   alice bastion01=(deploy) /opt/cicd/deploy.sh
sudo visudo -c                   # 改完必校验；建议进 CI/Ansible 发布流程
```

> 💡 **常见坑**：sudoers 里命令写相对路径有 PATH 注入风险（攻击者可放同名脚本进 PATH）；通配符 `*` 要谨慎（`/usr/bin/vi *` 等于任意文件可写，等于 root）。规则用绝对路径 + 尽量少用通配符。

### 4.3 K8s RBAC（需在部署环境验证）

```bash
# 前提：有可用集群（如 kind/k3s/minikube）；本实验机仅 kubectl v1.28.0 客户端，无集群
# 查看当前身份能做什么：
kubectl auth can-i create deployments --namespace=prod
# 创建 ServiceAccount + Role + RoleBinding 的最小 RBAC 组合：
cat <<EOF | kubectl apply -f -
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ci-deployer
  namespace: prod
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  namespace: prod
  name: deployer
rules:
- apiGroups: ["apps"]
  resources: ["deployments"]
  verbs: ["get", "list", "watch", "create", "update", "patch"]
- apiGroups: [""]
  resources: ["pods", "services"]
  verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  namespace: prod
  name: ci-deployer-binding
subjects:
- kind: ServiceAccount
  name: ci-deployer
  namespace: prod
roleRef:
  kind: Role
  name: deployer
  apiGroup: rbac.authorization.k8s.io
EOF
# 验证：用该 ServiceAccount 执行
kubectl auth can-i create deployments --as=system:serviceaccount:prod:ci-deployer -n prod
# ClusterRole 用于集群级资源（nodes/pv 等）；跨 namespace 复用用 ClusterRole+RoleBinding
```

### 4.4 密钥管理：Vault 与 KMS（需在部署环境验证）

```bash
# ── Vault（本实验机未安装；以下依官方文档，需在部署环境验证）──
# 启动 dev 模式（仅本地实验；生产用 seal/unseal + 高可用）
vault server -dev -dev-root-token-id=root
export VAULT_ADDR=http://127.0.0.1:8200 VAULT_TOKEN=root
vault kv put secret/app/db password="$(openssl rand -hex 24)"   # 存密钥（kv v2 引擎）
vault kv get secret/app/db                                       # 取密钥（自带审计）
vault token create -policy=app-read -ttl=30m                     # 签发短时令牌（动态凭据）
# 数据库动态凭据引擎（示例）：每次申请都是新密码，TTL 到自动回收
vault secrets enable database
vault write database/config/pg connection_url='postgresql://{{username}}:{{password}}@db:5432/app' \
  username="vault" password="$(vault kv get -field=password secret/app/db)"
vault read database/creds/app-role
# ── 云 KMS（信封加密抽象）──
#   数据密钥(DEK)加密数据；DEK 再用 KMS 主密钥(KEK)包裹。
#   KMS 只保管 KEK，DEK 密文随数据存；解密时向 KMS 请求解开 DEK。
#   这样密钥本体不出 KMS，应用只接触短期 DEK。具体命令见各云厂商 KMS 文档。
```

### 4.5 多因素认证

```bash
# ── 云控制台 MFA：在 IAM 里为每位管理员开启（需在部署环境验证）──
#   各云厂商路径不同（如 IAM 用户 → 安全设置 → 启用虚拟 MFA/硬件 MFA）
# ── SSH 的 MFA 化（Linux 端常见方案两点，需在部署环境验证）──
#   1) TOTP：pam_google_authenticator.so（生成 ~/.google_authenticator）
#   2) 证书登录（授权证书）代替口令，密钥只是"身份证明"而非"通行证"
# ── 机器身份没有 MFA，替代品是短期凭据：──
#   K8s ServiceAccount Token（短时、自动轮换） / Vault AppRole / 云 Instance Role
#   原则：凡是"无人肉输入的自动化动作"，一律不发长期静态密钥
```

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 备份脚本"只有 root 能跑" | 脚本要读的目录权限过严，于是图省事给 root | 最小化脚本的提权路径：给专用账号该目录的最小访问（ACL），sudo 只给脚本命令本身 |
| chmod 777 后一切正常 | 现场救火图快 | 777 = 无权限模型；改成 750/640 + 明确属主属组；ACL 比 777 更能精确表达 |
| ACL 加了之后 group 位"变小"了 | setfacl 会引入 mask 位，chmod 受影响 | 先想清楚"这条 ACL 是否是常规访问的一部分"；用 `getfacl` 看 mask，别拿 chmod 硬掰 |
| 容器里 `--cap-drop ALL` 后服务起不来 | 服务需要某个能力位（如开 <1024 端口需 CAP_NET_BIND_SERVICE） | 按需 `--cap-add`（衔接 02-容器编排 第 8 章）；不要为了省事放回 ALL |
| sudoers 配了但提权仍失败 | 规则匹配不上（主机名/命令路径/用户组不对） | `sudo -l` 看生效规则；`visudo -c` 验语法；规则尽量"一用户一块"便于定位 |
| 密钥散在配置里，泄露后全量改一轮 | 静态凭据没有生命周期 | 集中进 Vault：动态签发 + TTL + 吊销；存量先扫一遍明文密钥（git 历史扫描工具如 gitleaks） |
| Vault 被封箱（sealed） | 重启后未 unseal；或主密钥分片丢失 | seal/unseal 是特性不是故障：初始化记录 5 个 key shard + root token 进保险库（物理隔离），高可用用 auto-unseal（KMS 承载 unseal key） |
| K8s 里"给个 kubeconfig 让他自己看" | 集群没建 RBAC 体系 | 一律 ServiceAccount + Role/RoleBinding；`kubectl auth can-i` 验证再交付 |

**调优注意**：权限系统的"性能"体现在可用性上——权限过细导致"每步都要找负责人开权限"是流程成本，而过宽是安全成本。实践中的平衡点是**按角色批量、按例外个例**：常规访问走角色（一次配好），临时访问走"限时提权"（如 Vault 短时令牌、sudo 单条命令），并在月末审计里收敛"过了期的临时权限"。K8s 侧用 `kubectl auth can-i` 做交付前验证，把"配没配对"从试错变成可预演的断言（衔接第 29 章"可测试性"）。

## 6. 调试 / 排障流程

```
「权限被拒：Permission denied / Forbidden / 提权失败」
  │
  ├─1. 分清三层（3.2）：文件访问？进程能力？还是平台授权？
  │      文件访问 ──▶ ls -l / getfacl 查位（ugo/ACL）
  │      进程能力 ──▶ getcap 查二进制；grep CapEff /proc/self/status
  │      平台授权 ──▶ kubectl auth can-i / sudo -l / 云控制台 IAM
  ├─2. 文件访问被拒？
  │      ├─ 属主/属组/other 位的匹配：id 看自己是哪个组
  │      ├─ ACL 有吗：getfacl（mask 位是否把权限掐了）
  │      └─ 父目录呢：进目录需要目录的 x 权限（只查文件位是最常见漏网）
  ├─3. sudo 提权失败？
  │      ├─ sudo -l 看生效规则（主机名/命令全路径/用户别名匹配）
  │      ├─ visudo -c 验语法；journalctl 看 sudo 的错误归类
  │      └─ 是不是 NOPASSWD 与密码提示的预期差（非交互环境常踩）
  ├─4. 平台/K8s 授权被拒？
  │      ├─ subjects/roleRef 绑定对了吗：kubectl get rolebinding -o yaml
  │      ├─ 作用域：Role vs ClusterRole、namespace 匹配
  │      └─ 身份本身：ServiceAccount 存在吗（kubectl get sa）
  ├─5. 密钥类权限问题（Vault 403）
  │      ├─ policy 路径写对了吗：vault policy list / read
  │      ├─ token 过期或被吊销：vault token lookup
  │      └─ 该秘书引擎启了吗：vault secrets list
  └─6. 修完必验：kubectl auth can-i / getfacl / sudo -l 复测 → 记入审计（第 4 章）
```

## 7. 面试题型库

1. 「为什么最小权限优于'我记得我做过什么'的 root？」→ 人脑记忆不可穷举，权限系统是把"能做什么"变成机器可查状态；root 爆炸半径=全机器，最小权限把事故边界画在角色圈内，且配合审计可归因。
2. 「Linux 权限三层是什么？各解决什么粒度不足？」→ ugo（三分传统模型）→ ACL（任意用户组例外）→ capabilities（进程级能力按位裁剪，`getcap`/`setcap`）；容器 `--cap-drop ALL` 就是第 3 层的应用。
3. 「sudoers 怎么配最小提权？visudo 是什么？」→ 规则=谁在哪台机器以什么身份跑哪些命令（全路径、少通配符）；visudo 提供语法校验与并发编辑保护，改完 `visudo -c` 校验。
4. 「IAM/RBAC 为什么要有'角色'这一层？」→ 身份与权限解耦：批量（50 人进一个角色）、演进（角色权限低频评审）、审计（以角色为单位回答"能做什么"）。
5. 「为什么静态凭据必须换成集中管理？」→ 静态凭据只有"泄露/未泄露"两态且无法证明后者；Vault 动态签发（TTL+吊销+审计）把泄露成本从"永久"降为"一张过期票"；KMS 管加密密钥托管（信封加密），Vault 管凭据生命周期。
6. 「机器身份没有 MFA，怎么办？」→ 机器用短期凭据替代人肉第二因素：K8s ServiceAccount Token、Vault AppRole/短期 token、云 Instance Role；长期静态密钥是机器身份的最大坑。
7. （思考题·AI 平台）「算法同学要读训练数据、跑推理、看日志，你怎么给 GPU 集群设计权限隔离？」→ 开放题：namespace 级租户隔离 + RBAC（角色按"数据集只读/训练提交/推理调用"）、权重/数据存储 ACL + 服务账号最小权限、镜像拉取凭据走 Vault/KMS、跨 namespace NetworkPolicy 收紧（07 模块展开）。

## 8. 进一步阅读

- HashiCorp Vault 官方文档（架构、seal/unseal、动态凭据）：https://developer.hashicorp.com/vault/docs
- Kubernetes RBAC 官方文档：https://kubernetes.io/docs/reference/access-authn-authz/rbac/
- Linux capabilities(7) 手册页（capability 位全集）：https://man7.org/linux/man-pages/man7/capabilities.7.html
- POSIX ACL 手册（acl(5) 与 setfacl(1)）：https://man7.org/linux/man-pages/man5/acl.5.html
- sudoers 手册（规则语法与默认值）：https://man7.org/linux/man-pages/man5/sudoers.5.html
- OWASP IAM 建设要点（身份与访问管理全景）：https://owasp.org/www-project-web-security-testing-guide/latest/4-Web_Application_Security_Testing/03-Identity_Management_Testing/

---

## 来源

[^1]: IAM 三件套（身份/授权/审计）与最小权限原则综合自 AWS IAM 最佳实践（https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html）与 OWASP 身份管理测试指南；Linux 侧对应 `passwd(5)`/`shadow(5)` 与 `acl(5)` 手册。
[^2]: 最小权限原则的系统化论证与"权限可审阅、可演进"语义：AWS IAM 最佳实践「Grant least privilege」（https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html#grant-least-privilege）与本教材 05-自动化IaC 第 29 章最小权限条目的衔接。
[^3]: Linux 权限三层（ugo/ACL/capabilities）的官方语义：`chmod(1)`、`acl(5)`（https://man7.org/linux/man-pages/man5/acl.5.html）、`capabilities(7)`（https://man7.org/linux/man-pages/man7/capabilities.7.html）；本实验机实测 `/etc/shadow` 权限为 `-rw-r----- root shadow`、`/usr/bin/ping` 带 `cap_net_raw+ep`。
[^4]: sudoers 规则语法与 `visudo` 安全编辑语义：https://man7.org/linux/man-pages/man5/sudoers.5.html 与 `visudo(8)`；本实验机实测 `visudo -c` 输出 parsed OK、`sudo -l` 显示 `(ALL) NOPASSWD: ALL`（开发环境宽放，正文作为反面教材）。
[^5]: RBAC 的 abstraction（身份/角色/绑定）与 K8s 的 Role/ClusterRole/RoleBinding 对象：https://kubernetes.io/docs/reference/access-authn-authz/rbac/。`> ⚠️ 需作者确认（K8s RBAC 命令本实验机无集群，正文命令按官方文档书写，需在部署环境验证）`
[^6]: Vault 动态凭据、seal/unseal、secret engine 的设计动机：HashiCorp Vault 官方文档（https://developer.hashicorp.com/vault/docs）；信封加密（envelope encryption）概念见云厂商 KMS 文档（如 https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html）。`> ⚠️ 需作者确认（Vault 与 KMS 本机未安装，命令按官方文档书写，需在部署环境验证）`
[^7]: 多因素认证的定义与机器身份替代方案综合自 OWASP MFA 相关章节（https://owasp.org/www-community/controls/Multifactor_Authentication）与 Kubernetes ServiceAccount Token 机制（https://kubernetes.io/docs/reference/access-authn-authz/authentication/）。

## 本章小结

**核心结论**（供后续章节引用）：
1. 最小权限是权限设计的唯一正确起点：把"能做什么"变成机器可查状态而非人脑记忆，权限大小 = 事故天然边界（B2）。
2. Linux 权限三层（ugo → ACL → capabilities）各管一类资源（传统访问/越界例外/进程能力），容器 `--cap-drop ALL`（第 8 章）是第 3 层在运行时的应用。
3. sudo 是"最小提权通道"：规则=谁在哪台机器以什么身份跑哪些命令；全路径 + 少通配符 + `visudo -c` 校验；`(ALL) NOPASSWD: ALL` 是本实验机实测的反面教材。
4. IAM/RBAC 的核心是"身份↔角色↔权限"解耦：人进角色而非人绑权限，批量、演进、审计都以角色为单位；K8s 的 Role/ClusterRole + Binding 是标准实现。
5. 密钥必须集中管理：静态凭据只有"泄露/未泄露"两态，Vault 动态签发（TTL+吊销+审计）把泄露成本降为"一张过期票"；KMS 管加密密钥托管（信封加密）；机器身份用短期凭据替代 MFA。

**与持久理解的呼应**：本章兑现 **O6**（最小权限与 IAM：ugo/ACL/capabilities、sudo 细粒度、RBAC 与密钥管理）与 **U6**（安全是运维一部分——权限不是"安全部门的事"，而是每次建号、每次给 kubeconfig、每次写密钥时的日常决策）；最小权限 + 角色化 + 动态凭据共同构成 **B2**（最小爆炸半径）在"人能做什么"维度的机制化身，也为第 3 章的服务与供应链安全、第 4 章的审计归因（权限越界可查）备好了前件。

**自检清单**（对应当掌握的五件事）：
- [ ] 能讲清最小权限的三层理由（爆炸半径/可审阅/可演进） → 自测：面试题 1
- [ ] 能用 `ls -l`/`getfacl`/`getcap` 看懂三层权限并做一次 setfacl/setcap 实操 → 自测：面试题 2
- [ ] 能写出细粒度 sudoers 规则并用 `visudo -c` 校验 → 自测：面试题 3
- [ ] 能画 Role/RoleBinding 关系并解释"为什么需要角色层" → 自测：面试题 4
- [ ] 能讲清 Vault 动态凭据与 KMS 信封加密各自的职责 → 自测：面试题 5、6、7

**下一章预告**：单机与集群的权限摆平了，接下来是**供应链**：生产里跑的每一个镜像都来自"别人构建的东西"——第 3 章进入容器与供应链安全：trivy 漏洞扫描、镜像签名（cosign/Notation）、SBOM 物料清单、运行时防护（衔接第 8 章），以及 log4j、依赖投毒这类真实供应链攻击的教训。