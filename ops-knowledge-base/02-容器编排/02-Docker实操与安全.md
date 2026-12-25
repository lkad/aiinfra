# 02-Docker 实操与安全

> 第 1 章把容器原理讲透，这一章把它变成"手能摸到"的操作：常用命令、Dockerfile 与多阶段构建、
> 镜像瘦身、trivy 镜像扫描，以及 capabilities/seccomp/rootless 运行时防护。
> 一句话主线：**把"少给权限"的安全哲学，落成一条可复用的镜像生产与运行时基线**。

## 1. 这个东西是什么

Docker 是当前最普及的容器化工具链（构建 + 运行 + 分发一体）。它把第 1 章的机制包装成三个运维每天用的东西：**Dockerfile**（镜像的声明式配方）、**镜像**（不可变制品，构建产物）、**容器**（镜像的运行实例）。这一章不重复原理，只讲两件事：怎样写出又快又小的镜像（实操），以及怎样让容器"默认更安全"（安全基线）。[^1]

实践上它和 K8s 的关系要先说清：生产部署多在 K8s 上（第 3 章起），K8s 的容器运行时是 containerd 而不是 docker（`crictl` 才是对应命令行）；但 Docker 依然是**镜像生产**的事实标准——Dockerfile 构建出的镜像，K8s 直接消费。所以 Docker 的实操能力不会因为"生产不用 docker run"而贬值：镜像质量与安全基线，是你在 Docker 阶段就要交付给 K8s 的。

## 2. 为什么运维关心它

- 镜像大小直接决定发布速度：100MB 与 1.5GB 的镜像，在弱网/跨地域仓库上拉取时间差一个数量级，而"发布慢"是运维最常背的锅；
- 镜像层序与缓存策略决定构建速度：CI 里每次构建都全量重跑，成本翻几倍；
- 镜像漏洞是供应链攻击的主要入口：基础镜像里的高危 CVE、被污染的第三方镜像，扫描是发布前的必经闸门；
- 运行时防护（capabilities/seccomp）是容器逃逸的最后一层防线：原理上"共享内核"（第 1 章），实际防御上只能"默认少给权限"；
- AI 平台衔接：GPU 推理镜像常基于 CUDA 基础镜像（数 GB 级），瘦身与扫描的成本问题是 AI 平台运维的日常——`nvidia/cuda` 官方镜像动辄 2-5GB，是否可用 distroless 化、如何分层缓存海量权重，都在这一章找答案。

## 3. 核心原理

### 3.1 Dockerfile：镜像的"声明式配方"与层序经济学

Dockerfile 每条指令生成一层镜像（第 1 章图 1-2 的分层机制），所以**写 Dockerfile 就是在编排层的顺序**。三条对运维最重要的设计：

- **层序决定缓存命中**：Docker 构建时逐层检查"指令 + 上下文指纹"是否与缓存层一致；`COPY . .` 放在最前面会导致任何文件变更都使后续所有层缓存失效——所以常规顺序是：基础镜像 → 装依赖（`RUN`）→ 拷贝代码（`COPY`）→ 设环境变量（`ENV`）。先写"不怎么变"的，再写"经常变"的；
- **`CMD` vs `ENTRYPOINT`**：`ENTRYPOINT` 是容器主进程（基本不动），`CMD` 是默认参数（可被 `docker run` 覆盖）。正确拆分让"换参数不重建镜像"成为可能；
- **多阶段构建（multi-stage build）**：同一 Dockerfile 里多个 `FROM`，前一阶段的产物只用于构建过程，后一阶段只拷贝需要的文件——**构建工具链与运行环境彻底分离**，这是"镜像又小又干净"的标准答案。

### 3.2 多阶段构建：为什么这是镜像瘦身的第一招

在"运行镜像只该有什么"的视角下，编译型应用（C/Go/Rust）需要完整的编译工具链，但运行时只需要产物；脚本型应用（Python/Node）构建期装的依赖与运行时依赖也常可分离。多阶段构建把这两类需求写成两个阶段：

```
阶段1 build（工具链齐全，用来干活）
┌──────────────────────────────────────────┐
│ FROM golang:1.23 AS build                 │
│   COPY src /src                           │
│   RUN go build -o /app/server             │  ← 编译产物
└──────────────────────────────────────────┘
                    │
                    │ 只把产物 COPY 过去
                    ▼
阶段2 final（最小运行环境）
┌──────────────────────────────────────────┐
│ FROM gcr.io/distroless/static-debian12    │
│   COPY --from=build /app/server /server   │
│   CMD ["/server"]                          │
└──────────────────────────────────────────┘
```

*图 2-1：多阶段构建——build 阶段的工具链不进入最终镜像，只有产物与最小运行环境*

本实验环境实测了一个两阶段构建（alpine 基础镜像 + 一个 `RUN` 安装 curl 的 build 阶段）：最终镜像里 `curl` 不存在（`docker run --rm <镜像> cat /usr/bin/curl` 报 `No such file or directory`），证明 build 阶段装的软件不会泄漏进最终镜像；`docker history` 显示最终镜像只有「基础层 + COPY 一层 + CMD 配置层」。这就是从"1.5GB 调试镜像"到"几十 MB 生产镜像"的路径。[^2]

### 3.3 镜像安全：扫描的输入输出契约

镜像扫描（vulnerability scanning）回答"这个镜像里有没有已知漏洞"：扫描器解包镜像层，把其中软件包列表与漏洞数据库（CVE 库）比对，产出「软件包 × 版本 × 漏洞 × 修复版本」的表格。trivy（Aqua 出品）是目前运维界默认选择之一：速度快、支持容器镜像/文件系统/仓库扫描、能区分直接依赖与传递依赖、支持漏洞数据离线缓存。

扫描是**发布闸门**而不是"看报告"：真正的价值是把它接进 CI——`trivy image --exit-code 1 --severity HIGH,CRITICAL <镜像>`，发现高危/严重漏洞就构建失败。它的设计假设是"漏洞数据库要持续更新"，所以常见坑是"数据库过期导致扫描结果失真"——`trivy image --update-db` 或 CI 里定期刷新。本实验环境用官方容器方式实测：`docker run --rm aquasec/trivy:0.58.2 image --scanners vuln --severity HIGH,CRITICAL alpine:3.20`，输出 `Total: 0 (HIGH: 0, CRITICAL: 0)`，同时带一条值得警惕的警告——该发行版已 EOL（`This OS version is no longer supported`），即"0 漏洞"的前提是"官方还在发安全更新"，EOL 镜像的 0 扫描结果是假安全感。[^3]

### 3.4 运行时防护：共享内核下的"默认少给权限"

镜像扫描治"镜像里的已知漏洞"，运行时防护治"进程越权"。容器共享宿主内核（第 1 章），所以进程能调用的**内核能力**必须被裁剪。Linux 用 capabilities 把 root 的全权拆成几十个独立能力位（`CAP_NET_ADMIN`、`CAP_SYS_ADMIN`…），容器默认有一个裁剪过的能力集，运维可以继续收窄：`--cap-drop ALL` + 按需 `--cap-add`。本实验实测：默认容器 `grep CapEff /proc/self/status` 得 `00000000a80425fb`（还带不少能力），`--cap-drop ALL` 后为 `0000000000000000`（全无）——此时连 `chown` 都会报 `Operation not permitted`。

```
纵深防御四层（从外到内）
┌────────────────────────────────────────────────┐
│ L1 镜像供应链：trivy 扫描 / 签名 / 私有仓库信任   │  ← 上一节
├────────────────────────────────────────────────┤
│ L2 运行参数：--cap-drop ALL / --security-opt     │
│    seccomp=… / --read-only / --no-new-privileges│
├────────────────────────────────────────────────┤
│ L3 用户与权限：非 root 运行（USER）、只读挂载     │
├────────────────────────────────────────────────┤
│ L4 沙箱加持：rootless 模式 / gVisor（可选加固）  │  ← 防内核漏洞
└────────────────────────────────────────────────┘
        假设：内核是共享攻击面 → 每层都在"减权限"
```

*图 2-2：容器安全纵深——每层的共同逻辑是从"容器很危险"出发反向收敛权限*

四个常用开关的语义：`--read-only` 把容器根文件系统设为只读（可写层不落盘，写数据必须显式挂卷）；`--security-opt no-new-privileges` 禁止进程通过 setuid 程序提权；`--user 非root` 让进程以非特权 UID 运行；`rootless` 模式让整个守护进程非 root 运行（配合 user namespace 重映射，第 1 章提过的"容器 root ≠ 宿主 root"）。这套顺序设计的逻辑是：**每条规则都假设"前面的防线已被攻破"**——镜像扫描拦不住 0-day，capabilities 拦不住内核漏洞，所以还有 seccomp（限制系统调用）与 rootless（缩小攻击面）兜底。[^4][^5]

## 4. 实战命令 / 配置文件

本章命令在本实验环境（Ubuntu 20.04 / Docker 26.1.3）实际执行验证；trivy 以官方镜像方式实测。

```bash
# ── 镜像构建与分层观察 ──
docker build -t app:v1 .                  # 构建；改动小文件时只有 COPY 之后的层重跑（缓存）
docker build --no-cache -t app:v1 .       # 强制全量重建（排查"缓存导致旧依赖"时用）
docker history app:v1                     # 每行一层：体积/创建指令（实测 COPY 层 25B、RUN 层几百 KB~几 MB）
docker inspect app:v1 --format '{{.GraphDriver.Data.LowerDir}}'   # 看 lowerdir（overlayfs 只读层）

# ── 容器生命周期（标准用法）──
docker run -d --name web -p 8080:80 nginx:1.27      # 后台运行并映射端口
docker exec -it web bash                             # 进入容器交互排查
docker logs -f --tail 100 web                        # 看容器日志（容器即进程，日志 = 主进程 stdout/stderr）
docker cp web:/etc/nginx/nginx.conf ./nginx.conf     # 把容器内文件拷出来分析
docker cp ./fix.conf web:/etc/nginx/conf.d/          # 或拷进去做临时修复
docker stop web && docker rm web                     # 停止并删除（不留容器层垃圾）
docker ps -a                                         # 含已退出容器（排障必看）

# ── 镜像分发与清理 ──
docker save app:v1 -o app.tar && docker load -i app.tar    # 离线传输镜像（内网/无 registry 环境）
docker rmi <镜像>                                        # 删镜像；删不掉的先确认没有运行中的容器
docker image prune -f                                   # 清 dangling 镜像（<none> 中间层）
docker system df                                        # 磁盘占用分布：镜像/容器/卷/构建缓存

# ── 多阶段构建（本实验实跑，见 3.2 节）──
# Dockerfile 用两个 FROM：build 阶段装工具，final 阶段只 COPY 产物
docker build -t ms-test .
docker run --rm ms-test            # 输出 build 阶段写入的 /hello.txt
docker run --rm ms-test cat /usr/bin/curl   # 实测报 No such file——build 阶段软件没进最终镜像

# ── 镜像漏洞扫描（trivy，本实验以官方镜像方式运行）──
# 本地安装 trivy 后（官方单二进制），用法：
trivy image --severity HIGH,CRITICAL alpine:3.20
# 无 trivy 二进制时用官方容器镜像（本实验实测输出）：
docker run --rm aquasec/trivy:0.58.2 image --scanners vuln --severity HIGH,CRITICAL alpine:3.20
# 实测结果：Total: 0 (HIGH: 0, CRITICAL: 0)；但伴随 WARN：该发行版已 EOL，扫描结论的前提是发行版还在发安全更新
# 接 CI 的退出码用法（有高危/严重即失败）：
trivy image --exit-code 1 --severity HIGH,CRITICAL <镜像>

# ── 运行时防护（capabilities 实测）──
docker run --rm alpine:3.20 sh -c 'grep CapEff /proc/self/status'
# 实测 CapEff: 00000000a80425fb（默认能力集，仍含多种能力）
docker run --rm --cap-drop ALL alpine:3.20 sh -c 'chown 0:0 /tmp; grep CapEff /proc/self/status'
# 实测：chown 报 Operation not permitted；CapEff: 0000000000000000（全部能力被丢弃）
```

**配置文件**：生产基线 Dockerfile 模板（多阶段 + 非 root + healthcheck，本实验结构上验证过，参数按需替换）：

```dockerfile
# 阶段 1：构建产物（工具链齐全，结果不进最终镜像）
FROM golang:1.23 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download            # 依赖先拷：只变代码时依赖层缓存仍命中
COPY . .
RUN CGO_ENABLED=0 go build -o /app/server .

# 阶段 2：最小运行镜像
FROM gcr.io/distroless/static-debian12   # 或 alpine（带包管理器、更小）
COPY --from=build /app/server /server
USER 65532:65532               # 非 root 运行（distroless 不默认非 root，需显式 USER）
EXPOSE 8080
ENTRYPOINT ["/server"]
```

**运行安全基线**（`docker run` 参数组合）与它对应的 Docker/K8s 语义：

```bash
docker run -d --name svc \
  --read-only \                 # 根文件系统只读，写数据必须挂卷
  --tmpfs /tmp \                # 只读根下仍需要临时目录 → tmpfs
  --cap-drop ALL --cap-add NET_BIND_SERVICE \  # 能力最小集
  --security-opt no-new-privileges \           # 禁 setuid 提权
  --user 65532:65532 \          # 非 root
  -v /data:/data \              # 显式数据卷（可写路径只有这里）
  myapp:latest
```

> 💡 **常见坑**：`--read-only` 与"服务要写日志/临时文件"并存时，第一反应是放宽成可写，正确做法是 `--tmpfs` 或挂卷——只读根 + 可写挂载点才能两全（K8s 的 Pod 也有对应 `securityContext` 字段，见第 3 章）。[^4]

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 镜像 1GB+，拉取慢 | 调试包/工具链留在最终层；层数爆炸 | 多阶段构建 + 精简基础镜像；`docker history` 定位最大层 |
| 每次 CI 构建都全量重跑 | 层序不对（`COPY . .` 在最前 / 代码外内容也跟着变） | 依赖层放前面；`.dockerignore` 排除 node_modules/.git 等 |
| 构建一直"卡"在某层 | 该层无缓存（上游基础镜像更新），`RUN` 网络拉包慢 | 不背锅时先确认是不是缓存失效；`docker pull` 基础镜像预热 |
| 扫描显示高危漏洞 | 基础镜像没更新 / 依赖版本过老 | 升基础镜像 tag、`apk add --upgrade`、依赖锁版本；EOL 发行版直接换 |
| `docker run` 报权限错误 | capabilities 被裁剪 / seccomp 拦了系统调用 | `docker inspect` 看 CapEff；必要时 `--cap-add` 具体能力，别一刀放开 |
| 容器删了数据没了 | 写在了可写层 | 数据卷化：`-v` / named volume；K8s 里用 PVC（第 5 章） |
| `docker system df` 未列磁盘却被占满 | 构建缓存累积（build cache）、日志没轮转 | `docker builder prune`、日志轮转；`docker system prune -a` 慎用（连缓存带镜像） |

**调优注意**：镜像构建的"性能"分两个维度——构建速度（缓存命中率）与运行开销（镜像体积/启动时间）。优化优先序：先多阶段分离（体积收益最大）→ 再修层序提缓存命中 → 最后才考虑 `alpine` vs `distroless` 这种基础镜像抉择（收益递减、且 alpine 的 musl libc 会让部分二进制兼容出问题）。改完用 `docker history` 与 `docker image ls` 前后对比体积，用构建耗时对比缓存收益，用数据说话。[^2]

## 6. 调试 / 排障流程

```
"镜像构建失败 / 容器起不来 / 权限报错"
  │
  ├─1. 构建失败？→ 从报错层看指令：RUN 里的命令/网络问题
  │      同一条指令本机能跑、Docker 不能 → 层序/基础镜像/架构(arm vs amd)问题
  ├─2. 容器启动即退出？→ docker ps -a 看退出码；docker logs 看主进程输出
  │      退出码 137 → OOM（第 1 章 cgroup 流程）；125 → 运行时错误
  ├─3. 权限相关报错？→ docker run --rm <镜像> sh -c 'grep CapEff /proc/self/status'
  │      ──▶ 与预期能力位比对 → --cap-add 具体能力 / 调 seccomp 配置
  ├─4. 镜像"看起来正常"但扫描有洞 → trivy 全量看 CVE 与修复版本 → 升级依赖重构建
  ├─5. 构建缓存诡异（改了代码却用旧镜像）
  │      ──▶ docker build --no-cache 重跑；回头修层序（3.1 节）
  └─6. 结论 → 修 Dockerfile / 调运行参数 → 重建并 trivy 复扫 → 更新镜像 tag
```

## 7. 面试题型库

1. 「多阶段构建解决什么问题？为什么冷启动镜像要小？」→ build 阶段工具链不进入最终镜像；镜像体积直接决定拉取/启动速度与攻击面（少一个包少一类漏洞），弱网/跨地域发布场景差异悬殊。
2. 「Dockerfile 指令顺序为什么影响缓存？」→ 每条指令是一层，层指纹含指令与上下文；`COPY . .` 在前会因任何文件变化失效后续全部缓存；把"不变"放前、"易变"放后。
3. 「`CMD` 和 `ENTRYPOINT` 区别？」→ ENTRYPOINT 是固定主程序，CMD 是默认参数可覆盖；组合使用让"换参数不重建镜像"。
4. 「镜像扫描找什么？trivy 是怎么工作的？0 漏洞可信吗？」→ 解包镜像层 → 提取包/依赖清单 → 与 CVE 库比对产出漏洞表；0 漏洞的前提是发行版还在维护（EOL 镜像的 0 是假的）。
5. 「`--cap-drop ALL` 的意义？容器默认有 root 吗？」→ 能力位裁剪到最小集，杜绝越权 syscall；容器默认 root 但能力被裁剪，`--cap-drop ALL` 进一步收敛到"零能力"。
6. 「seccomp、no-new-privileges、rootless 各自防什么？」→ seccomp 限系统调用白名单、no-new-privileges 防 setuid 提权、rootless 让守护进程非 root 运行并配合 user namespace 映射——三者在共享内核假设下的纵深兜底。
7. （思考题·AI 平台）「基于 `nvidia/cuda` 的推理镜像动辄 2-5GB，多阶段/分层缓存与扫描成本怎么设计？distroless 化可行吗？」→ 开放题：权重与代码分层缓存、distroless 的 CUDA 兼容性验证、扫描闸门与发布频率的平衡。

## 8. 进一步阅读

- Dockerfile 最佳实践（官方）：https://docs.docker.com/build/building/best-practices/
- 多阶段构建（官方）：https://docs.docker.com/build/building/multi-stage/
- trivy 官方文档（扫描器与 CI 集成）：https://aquasecurity.github.io/trivy/
- Docker 运行安全（capabilities/seccomp/rootless）：https://docs.docker.com/engine/security/
- seccomp 与 no-new-privileges（内核文档）：https://www.kernel.org/doc/html/latest/userspace-api/seccomp_filter.html

---

## 来源

[^1]: Docker 官方文档——镜像/容器/构建概念与 `docker run` 参数语义：https://docs.docker.com/
[^2]: Docker 官方多阶段构建文档（`COPY --from` 与阶段隔离）：https://docs.docker.com/build/building/multi-stage/
[^3]: trivy 官方文档——扫描器、severity 过滤、退出码与 CI 用法：https://aquasecurity.github.io/trivy/latest/docs/ 及 https://aquasecurity.github.io/trivy/latest/docs/configuration/
[^4]: Docker 安全运行指南——capabilities 默认集与 `--cap-drop`、`--read-only`、`no-new-privileges`、rootless：https://docs.docker.com/engine/security/
[^5]: 内核 seccomp 文档与 capabilities(7) 手册页（能力位语义与裁剪）：https://www.kernel.org/doc/html/latest/userspace-api/seccomp_filter.html 与 https://man7.org/linux/man-pages/man7/capabilities.7.html

## 本章小结

**核心结论**（供后续章节引用）：
1. Dockerfile 就是"层的编排"：层序决定缓存命中，多阶段构建让工具链不泄漏进最终镜像——这是镜像"又小又干净"的标准答案（本实验实测 build 阶段装的软件不在最终镜像里）。
2. 镜像体积是发布速度与攻击面的双重杠杆：`docker history` 定位大层，先多阶段后调层序，基础镜像抉择收益递减。
3. 镜像扫描是发布闸门不是报告：trivy 解包比对 CVE 库、`--exit-code 1` 接 CI；0 漏洞的前提是发行版仍在维护（本实验实测 EOL 发行版会出 WARN）。
4. 运行时防护的逻辑是"共享内核假设 → 默认少给权限"：`--read-only`、`--cap-drop ALL`、`no-new-privileges`、非 root、rootless 构成从外到内五道纵深。
5. Docker 是镜像生产标准、K8s 直接消费产物：镜像质量与安全基线在这里交付，运行编排从第 3 章开始。

**与持久理解的呼应**：本章落地「U2（容器本质是声明与协商）」在镜像一侧的形态——Dockerfile 是最先出现的"声明式部署"：把系统状态写成可复现声明（B3 的前奏）；并承接「U6（安全是运维的一部分）」——安全基线（O6）不是事后补救而是镜像生产流水线的内建环节（O5）。第 3 章起，这套镜像会被 K8s 的 Deployment 消费，那里的"声明"升级为"控制循环"。

**自检清单**（对应当掌握的五件事）：
- [ ] 能写一个生产级多阶段 Dockerfile（build/final 分离、非 root、healthcheck）并解释每层的作用 → 自测：面试题 1、2
- [ ] 能用 `docker history`/`docker inspect` 定位镜像最大层并说明瘦身路径 → 自测：面试题 2
- [ ] 能讲清 `CMD`/`ENTRYPOINT` 语义并写出不改镜像换参数的用法 → 自测：面试题 3
- [ ] 能用 trivy 完成一次扫描、解释输出与 EOL 陷阱、接进 CI → 自测：面试题 4
- [ ] 能按"纵深四层"说明 `--cap-drop ALL`/seccomp/no-new-privileges/rootless 各自防什么 → 自测：面试题 5、6

**下一章预告**：镜像有了，但要"跑在几十台机器上、要自动调度、要声明式管理"，单机 Docker 就不够了——下一章进入 K8s：Pod/Deployment/Service 等核心对象、调度器的 filter→score→bind 流程，以及"为什么 K8s 把部署从操作变成声明"。