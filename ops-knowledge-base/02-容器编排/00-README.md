# 02-容器编排 · 模块导航

> 现代运维核心模块：从容器原理到 K8s 生产运维。
> 排在学习路径第 3 位（01-linux基础 → 09-网络基础 → 本模块）：
> 容器本质是"进程 + 隔离"，K8s 是把部署从操作变成声明。

## 📄 文档清单

| # | 文档 | 核心内容 | 状态 |
|---|---|---|---|
| 01 | [容器原理与镜像](01-容器原理与镜像.md) | namespace/cgroup/联合文件系统/镜像分层/运行时 | ⬜ |
| 02 | [Docker 实操与安全](02-Docker实操与安全.md) | 常用命令/多阶段构建/镜像安全/运行时防护 | ⬜ |
| 03 | [K8s 核心对象与调度](03-K8s核心对象与调度.md) | Pod/Deployment/Service/调度器模型/亲和性 | ⬜ |
| 04 | [K8s 网络模型](04-K8s网络模型.md) | CNI/Service/Ingress/网络策略/DNS | ⬜ |
| 05 | [K8s 存储](05-K8s存储.md) | PV/PVC/StorageClass/CSI/StatefulSet | ⬜ |
| 06 | [K8s 运维排障](06-K8s运维排障.md) | 典型故障/集群调优/升级方案 | ⬜ |
| 07 | [Helm 与声明式交付](07-Helm与声明式交付.md) | Chart/模板/版本化/设计即代码 | ⬜ |
| 08 | [CI-CD 与 GitOps](08-CICD与GitOps.md) | 流水线/ArgoCD/发布模型/灰度 | ⬜ |

## 📌 模块定位

- **衔接上游**：01-linux基础（进程/内存/网络排障）、09-网络基础（IP/TCP/HTTP/DNS/LB）——容器的隔离与网络都在这些基础之上。
- **衔接下游**：03-可观测性（K8s 指标/日志）、05-自动化IaC（Helm/Terraform 管理 K8s）、07-ai平台运维（Volcano/Kueue 调度依赖 K8s）。
- **承载的目标**：O3（K8s 调度/网络/存储模型+排障）、O5（IaC 脚本）、O16（机制原理）；呼应 B3（声明式）、B2（最小爆炸半径）。

## 🛠️ 实操建议

- 01 → 手写一次 namespace/cgroup 隔离实验、看镜像分层（docker history）
- 02 → 多阶段构建一个生产镜像 + 漏洞扫描（trivy）
- 03 → 部署 Deployment 观察调度、配 nodeSelector/亲和性
- 04 → 用 kind/minikube 起集群，抓 CNI 流量、配 NetworkPolicy
- 05 → 创建 PVC 看动态供给、StatefulSet 有状态应用
- 06 → 制造一次 Pod 驱逐/节点故障并修复
- 07 → 用 Helm 打包发布一个 Chart
- 08 → 搭一条 CI-CD + ArgoCD GitOps 流水线