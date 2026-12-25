# 02-Ansible 实践

> 上一章把「操作」写安全了，但还有两件事靠人肉：操作对象（100 台机器的 IP、每台的系统差异）写在
> 脚本外，以及「重复执行结果一致」全凭脚本作者的自觉。Ansible 是第一个把运维脚本升级为**声明式运维**
> 的工具：inventory 描述机器，module 把「幂等」做成每个操作的框架级承诺，playbook 把系统状态声明成
> 可评审、可预览、可重复执行的代码——B3（一切皆声明式）第一次在主机管理层面完整落地。
> 本实验环境未安装 ansible，本章命令基于官方文档，文中 YAML 片段已用 PyYAML 做语法校验，
> playbook 的实际执行需安装 ansible 后验证。

## 1. 这个东西是什么

Ansible 是 Red Hat 出品的**配置管理与应用部署工具**，核心设计是「无 agent（agentless）」：控制节点上装 Ansible，通过 SSH 连接受管节点执行任务，受管节点不需要预装任何代理。它把运维自动化从「写循环脚本」升级为「写状态声明」，四个概念构成它的全部心智模型：[^1]

- **控制节点**：安装了 Ansible 的机器，所有 playbook 从这里发起；
- **受管节点**：被管理的目标机器（host），通过 SSH 连接，无需预装 agent；
- **inventory**：受管节点的清单与分组（哪些机器、属于哪个组、连接参数）；
- **Playbook / Module**：Playbook 是声明「目标状态」的 YAML 编排文件，Module 是「把某个资源收敛到目标状态」的操作单元。

回顾上一章的结论，脚本是「过程式」的——你得写清每一步怎么做、自己做幂等、自己做超时和错误分类。Ansible 换了一个心智模型：**你只描述「最终应该长什么样」，工具负责「怎么到达、以及到达后如何确认」**。这正是从脚本到 IaC 的认知跳跃，也是本模块 4 章的主线。

## 2. 为什么运维关心它

先对比脚本与 Ansible 解决同一个问题的差别。给 100 台机器装 nginx 并保证配置一致：

- 脚本方案：循环 `ssh` 每台机器，执行命令；每一步的成功与否、每台机器的系统差异（Ubuntu 用 `apt`、CentOS 用 `yum`）都要自己处理；重复执行时「已经装过」的机器怎么办？——幂等性全靠脚本作者自律，上一章的 retry 前提在这里就是日常难题；
- Ansible 方案：写一个 playbook 声明「这些主机的 nginx 应该是这个状态」，`apt`/`yum` 模块按系统自动选择安装方式，模块自己检查现状、只对「偏离目标」的部分动手（返回 `changed`），重复执行结果一致。

三个「为什么」把 Ansible 的价值讲透。

**为什么 Ansible 要幂等？** 因为幂等是「可重复、可审计、可回滚」的地基。声明式工具的价值不在于第一次执行多聪明，而在于「同样的声明可以放心重跑」：重跑不产生副作用 → 定时巡检可以安全执行 → 出问题可以靠「换一个版本声明」回滚 → `--check`（dry-run）预演才可信。上一章脚本里「重试前提是幂等」是纪律，Ansible 里幂等是**模块的内置语义**——你不需要每次写代码提醒自己，选对模块就自动获得。

**为什么用声明而不是操作？** 声明可被版本化、评审、比较。playbook 进 Git，`git log` 就是「服务器配置的演进史」，改配置走 PR 评审（B3 设计即代码）；`--check` + `--diff` 在执行前看到「将要改动哪些文件、哪些行」——变更面可视化（B2 最小爆炸半径）。脚本是「操作记录」，声明是「配置的事实来源（source of truth）」，这是两者最本质的差异。

**为什么无人值守的批处理任务不再手写循环？** 100 台机器的巡检、基线加固、补丁分发，脚本会把「连接管理、重试、超时、错误上报」全部重新发明一遍；Ansible 把这些能力内置（并发控制 `forks`、失败处理、上报回调），你只写「做什么」，骨架它提供。

AI 平台的衔接尤其直接：GPU 节点的基线配置（驱动、DCGM、固件、内核参数、NCCL 环境变量）、训练集群的初始化、推理服务的节点准备，都是「上百台异构节点跑到同一状态」的典型场景——Ansible 是这类任务的事实标准工具之一，07-ai平台运维 会原样使用本章的技能。

## 3. 核心原理

### 3.1 架构：控制节点 + inventory，无 agent 的取舍

```
控制节点（安装 Ansible）
┌──────────────────────────────────────┐
│  inventory（机器清单）  playbook（状态声明） │
│  ansible（ad-hoc）   ansible-playbook  │
└──────────────┬───────────────────────┘
               │ SSH（仅需控制节点能连通受管节点）
               ▼
┌─────────────┐ ┌─────────────┐ ┌─────────────┐
│ web1（web 组）│ │ web2（web 组）│ │ db1（db 组） │
│ 无需 agent   │ │ 无需 agent   │ │ 无需 agent   │
└─────────────┘ └─────────────┘ └─────────────┘
```

*图 2-1：Ansible 架构——控制节点通过 SSH 连接受管节点，inventory 定义分组，playbook 声明目标状态*

「无 agent」是 Ansible 与 Puppet/SaltStack 等 agent 型工具的分水岭，也是它被广泛采用的第一个原因：受管节点零部署成本、没有 agent 版本升级的负担、SSH 通道即复用已有安全设施。代价是**控制节点是单点**——大规模批量任务都由它发起，控制节点高可用与作业编排（AWX/Tower）是生产要考虑的下一层问题。对本章而言，记住「控制节点 ⇄ SSH ⇄ 受管节点」这一条链路就掌握了架构。

inventory 是机器清单，最常用的两种写法等价：

```ini
# inventory/hosts.ini（INI 风格，最常用）
[web]
web1 ansible_host=10.0.0.11 ansible_user=ops
web2 ansible_host=10.0.0.12

[db]
db1 ansible_host=10.0.0.21
```

```yaml
# inventory/hosts.yml（YAML 风格，适合与 playbook 同仓管理）
all:
  children:
    web:
      hosts:
        web1:
          ansible_host: 10.0.0.11
          ansible_user: ops
        web2:
          ansible_host: 10.0.0.12
    db:
      hosts:
        db1:
          ansible_host: 10.0.0.21
```

组的价值在于**按角色分泳道**：web 组和 db 组可以有不同的连接参数、变量与 playbook 入口，这就是「操作对象」第一次被代码化描述——上一章脚本里写在注释里的主机列表，升级成了结构化的 inventory。

### 3.2 模块系统：幂等的最小单元

模块是 Ansible 的操作原语，每个模块负责**一个资源类型收敛到目标状态**。现代写法用 FQCN（全限定名）明确模块来源，`ansible.builtin` 是内置核心集合：[^2]

```yaml
- name: 启动 nginx 并设置开机自启
  ansible.builtin.service:
    name: nginx
    state: started
    enabled: true
```

这行声明的语义是「nginx 服务的目标状态 = 运行中 + 开机自启」。模块做的事是：**先读现状（检查是否已启动、是否已设置自启）→ 只对偏离目标的部分执行操作 → 报告结果**。每次运行都返回三个结果之一：

- `ok`：现状已符合目标，什么都没做——**幂等的标志**；
- `changed`：做了改动，把现状收敛到了目标；
- `failed`：无法收敛到目标（失败原因在输出中）。

这个「先检查、再执行、后报告」是模块幂等的机制来源。它回答了一个关键问题：**「让 100 台机器到达同一状态」不能靠盲目执行命令，必须靠「现状 vs 目标」的比较**。命令能不能执行成功不重要，重要的是**执行完后现状是否符合声明**——这是声明式与过程式最深刻的分野。

```
                ┌──────────────────┐
                │ 声明目标状态       │
                │ nginx: started    │
                └────────┬─────────┘
                         ▼
                 ┌──────────────┐
                 │  检查现状      │
                 └──┬───────┬───┘
            ┌───────┘       └────────┐
            ▼                        ▼
   ┌──────────────────┐    ┌────────────────────┐
   │ 已符合目标         │    │ 偏离目标            │
   │ ok：无变更         │    │ 执行收敛操作         │
   └──────────────────┘    │ service start      │
                           └─────────┬──────────┘
                                     ▼
                            ┌──────────────────┐
                            │ changed：已变更     │
                            └──────────────────┘
```

*图 2-2：模块的幂等循环——先比较现状与目标，再决定执行，后报告 ok/changed/failed*

### 3.3 playbook：把状态声明成可评审的 YAML

playbook 是多个 task 按顺序编排的 YAML 文件，一个 play 是「在哪些主机上、以什么身份、执行哪些任务」的完整声明：

```yaml
- name: 部署并配置 nginx
  hosts: web                  # 作用域：inventory 里的 web 组
  become: true                # 提权执行（等价于 sudo）
  vars:
    nginx_port: 8080          # play 级变量
  tasks:
    - name: 安装 nginx（Debian 系）
      ansible.builtin.apt:
        name: nginx
        state: present
      when: ansible_os_family == "Debian"

    - name: 安装 nginx（RedHat 系）
      ansible.builtin.yum:
        name: nginx
        state: present
      when: ansible_os_family == "RedHat"

    - name: 校验 nginx 配置
      ansible.builtin.command: nginx -t
      register: nginx_test
      failed_when: nginx_test.rc != 0

    - name: 渲染 nginx 站点配置
      ansible.builtin.template:
        src: nginx.conf.j2
        dest: /etc/nginx/conf.d/default.conf
        owner: root
        group: root
        mode: '0644'
      notify: reload nginx

    - name: 启动 nginx 并设置开机自启
      ansible.builtin.service:
        name: nginx
        state: started
        enabled: true

  handlers:
    - name: reload nginx
      ansible.builtin.service:
        name: nginx
        state: reloaded
```

这个 playbook 展示了声明式运维的五个关键词：

- **作用域声明**（`hosts: web`）：对哪批机器生效，来自 inventory；
- **提权声明**（`become: true`）：切换身份是显式声明而非命令前缀，审计能看到「谁以什么权限跑了什么」；
- **条件分支**（`when`）：按系统事实分流，Debian 用 `apt`、RedHat 用 `yum`——同一个 playbook 在异构环境保持一致的目标状态；
- **template + notify**：配置文件用模板渲染，内容变化时 `notify` 发信号，「仅当配置实际变化才重载服务」由 **handler** 承接——handler 是「变更触发的收尾动作」，只有对应 task 报告 `changed` 时才执行，这正是「把状态变化收敛到最小副作用」的体现；
- **校验前置**：`command: nginx -t` 先校验再确认生效，且用 `failed_when` 精确控制失败语义（返回码非 0 才算失败）。

执行模型有两种入口，**ad-hoc** 适合「临时跑一条」，**playbook** 适合「可复用的状态声明」，生产以 playbook 为主：

| | ad-hoc（`ansible` 命令） | playbook（`ansible-playbook`） |
|---|---|---|
| 场景 | 临时批量执行一条命令/模块 | 可复用、可评审的完整状态声明 |
| 幂等 | 取决于所选模块（command 不幂等） | 依赖 task 选择的模块，规则一致 |
| 可审计 | 几乎不留痕 | 进 Git、可 `--check`/`--diff` 预演 |
| 示例 | `ansible web -m service -a 'name=nginx state=started'` | `ansible-playbook site.yml --check` |

### 3.4 变量与模板：环境差异的收敛点

「同一套声明、不同环境差异」由变量系统承载，这也是上一章 Helm 见过的模式在主机层的重演。变量从十余个来源注入，优先级从高到低的关键几层：[^4]

```
优先级高 ────────────────────────────────────────────────► 优先级低
--extra-vars（命令行） > play vars > host_vars > group_vars > inventory vars > 默认值
```

- **group_vars/host_vars**：按组/主机放入变量文件（`group_vars/web.yml` 对 web 组所有主机生效），是生产最常用的分层——环境差异收敛在变量文件里，playbook 本体不动；
- **facts**：`gather_facts` 默认开启，自动采集每台主机的系统信息（`ansible_os_family`、`ansible_hostname`、内存、磁盘……），`when` 条件与模板都可用 facts 做上下文；
- **模板（Jinja2）**：配置文件写成模板，变量与 facts 注入渲染：[^5]

```jinja2
# templates/nginx.conf.j2
server {
    listen {{ nginx_port }};
    server_name {{ inventory_hostname }};
    root /var/www/html;
}
```

```yaml
# group_vars/web.yml
nginx_port: 8080
timezone: Asia/Shanghai
log_retention_days: 14
```

设计含义：**机器差异（系统、IP、端口）由 inventory/facts 提供，环境差异（端口、超时、日志保留）由组变量提供，代码里只剩「与差异无关的结构」**。这正是 B3 说的「架构与拓扑被版本化、评审、测试」——变量分层就是「把变化收敛成旋钮」在主机层的落地（与 Helm 的 values 分层异曲同工）。

### 3.5 幂等 + check 模式：声明式给「变更安全」的机制

幂等带来的最直接礼物是 `--check`（dry-run）与 `--diff`（变更面预览）：因为模块可以预判「现状是否符合目标」，它也能在**不真正执行**的情况下模拟出「我会改什么」。这两个参数把「变更前风险评估」从「靠人猜」变成「机器预演」：[^3]

```bash
ansible-playbook site.yml --check          # dry-run：不改任何东西，报告每步会 ok/changed/failed
ansible-playbook site.yml --check --diff   # 加上 diff：显示文件将要发生的变化行
```

对照上一章的教训，脚本的「可测试性」是难点（要构造测试环境、要 mock），而声明式的 `--check` 天然给出 dry-run 能力——这是「自动化代码也要像产品代码一样可测试」在 IaC 上的第一个机制化答案（第 29 章会展开成完整原则）。

## 4. 实战命令与配置文件

> ⚠️ 环境说明：本实验环境未安装 ansible，以下命令基于官方文档（docs.ansible.com）标准用法，**需安装 ansible 验证**；文中 YAML 片段已在 Python 3.8 + PyYAML 下通过语法校验，playbook 语义验证需 ansible-playbook。

```bash
# 安装（Debian/Ubuntu 官方 PPA 方式，需 root；完整步骤见官方文档）
sudo apt update && sudo apt install -y ansible
ansible --version    # 确认安装版本（2.10+ 建议用 FQCN 写法）

# 前置：控制节点到受管节点 SSH 互信就绪（ssh-copy-id 配好密钥）
```

**inventory 与默认配置**：

```ini
# ansible.cfg（控制节点根目录）
[defaults]
inventory = inventory/hosts.ini
remote_user = ops
host_key_checking = False      # 仅实验环境；生产建议保持 True 并预配 known_hosts
stdout_callback = yaml         # 输出更可读
```

**ad-hoc（临时操作）**：

```bash
ansible web -m ping                         # 连通性测试（含认证），预期返回 pong
ansible web -m command -a 'df -h /'         # 批量执行命令（command 不幂等，慎用于变更）
ansible all -m service -a 'name=nginx state=started' --become   # 批量启动服务
ansible web -m setup | head -50             # 查看采集到的主机 facts
```

**playbook 生命周期（完整命令序列）**：

```bash
ansible-playbook site.yml --syntax-check    # 第一步：语法校验（YAML + 语义）
ansible-playbook site.yml --check --diff    # 第二步：dry-run 预演，确认变更面
ansible-playbook site.yml --limit web1      # 第三步：先跑单台（爆炸半径最小化）
ansible-playbook site.yml                   # 第四步：全量执行
ansible-playbook site.yml --list-tasks      # 列出将要执行的任务清单（不执行）
ansible-playbook site.yml --list-hosts      # 检查 playbook 作用于哪些主机（不执行）
```

**常用运维模块一览**（本章覆盖的核心集合，均属 `ansible.builtin`）：[^2]

```yaml
- name: 下发应用配置（copy：本地静态文件）
  ansible.builtin.copy:
    src: files/app.conf
    dest: /etc/app/app.conf
    owner: app
    group: app
    mode: '0640'

- name: 创建数据目录（file：目录/文件/链接/权限）
  ansible.builtin.file:
    path: /data/app
    state: directory
    mode: '0750'

- name: 创建服务用户（user）
  ansible.builtin.user:
    name: app
    shell: /usr/sbin/nologin
    create_home: false

- name: 清理过期文件（file + state=absent，幂等删除）
  ansible.builtin.file:
    path: /tmp/old.tar.gz
    state: absent

- name: 部署发布包（unarchive：远程源）
  ansible.builtin.unarchive:
    src: "{{ artifact_url }}"
    dest: /opt/app
    remote_src: true

- name: 安装软件包（package：按发行版自动选 apt/yum/dnf）
  ansible.builtin.package:
    name: nginx
    state: present
```

执行一次完整 playbook 的**预期输出形态**（第二次运行验证幂等，来自官方文档语义，需 ansible 实测确认）：

```
TASK [安装 nginx（Debian 系）] ******************************
ok: [web1]              ← 第一次可能是 changed，第二次必为 ok
TASK [渲染 nginx 站点配置] ***********************************
ok: [web1]
TASK [启动 nginx 并设置开机自启] ******************************
ok: [web1]
PLAY RECAP ***************************************************
web1 : ok=4    changed=0    unreachable=0    failed=0
```

`PLAY RECAP` 是执行后的「体检报告」：`ok/changed/unreachable/failed` 四个计数，监控系统可以解析它判断「这批机器是否都收敛到了声明状态」。

## 5. 常见坑 / 性能调优

| 现象 | 原因 | 处理 |
|---|---|---|
| 模块提示权限不足 | 忘加 `become: true` | 需要 root 的操作显式声明 `become`；能不开 root 就最小化提权 |
| `command`/`shell` 模块每次都是 changed、不可重跑 | 命令模块天生不幂等 | 有专门模块就用专门模块（copy/template/service/file）；必须用命令时自己保证可重入并配 `creates`/`changed_when` |
| 首次执行 SSH 指纹确认卡住 | host 不在 known_hosts | 实验环境关 `host_key_checking`；生产预配 known_hosts 并保持检查开启 |
| handler 没触发 | handler 只在对应 task 报 `changed` 时执行 | 想「每次都执行」请用普通 task，不要依赖 handler 兜底 |
| 模板渲染缩进/换行错 | Jinja2 与 YAML 缩进混用 | 模板先本地渲染验证；`--check --diff` 看渲染结果 |
| 变量没生效/被覆盖 | 优先级理解反了 | 记牢优先级链：`--extra-vars` > play > host_vars > group_vars > inventory > 默认 |
| 生产直接全量跑 | 跳过预演直接执行 | 强制流程：`--syntax-check` → `--check --diff` → `--limit` 单台 → 全量 |
| 异构系统同一任务报模块不存在 | Ubuntu/CentOS 包管理器不同 | 用 `package` 抽象模块或 `when: ansible_os_family` 分流 |
| 大批量执行慢 | 默认 `forks` 并发低 | 调 `forks`（默认 5）；串行依赖的任务用 `serial` 控制批次 |

**调优注意**：Ansible 的「性能」主要是批量规模下的并发控制——`forks` 提高并发（受控制节点资源与 SSH 连接数限制），`serial` 控制分批（滚动生效，爆炸半径可控）。批量前先 `--limit` 一台上验证，再放大范围。

## 6. 调试 / 排障流程

```
「playbook 执行失败 / 结果和预期不符」
  │
  ├─1. 定位失败发生在哪个阶段：
  │      YAML/语义错 ──▶ ansible-playbook site.yml --syntax-check
  │      执行期失败 ──▶ 看报错的 task 名与 PLAY RECAP 的 failed 计数
  ├─2. 看具体任务展开：ansible-playbook site.yml -v（-vv/-vvv 更详细）
  │      模块报错 ──▶ 区分「连接问题」（unreachable）与「状态收敛失败」（failed）
  ├─3. 连接问题：ansible <group> -m ping 单测连通性与认证
  │      SSH 失败 ──▶ 检查密钥/known_hosts/remote_user/端口
  ├─4. 状态收敛失败：确认是「声明写错」还是「环境不满足」
  │      声明写错 ──▶ 重新检查模块参数与 when 条件
  │      环境不满足 ──▶ 用 facts（ansible <host> -m setup）核实系统版本/路径
  ├─5. 只影响个别主机：--limit <host> 单机复现，确认是否环境特有问题
  ├─6. 修复 → --syntax-check → --check --diff 预演 → 重跑 → 核对 PLAY RECAP
  └─7. 实在查不到：把 -vvv 输出与 PLAY RECAP 贴到 Ansible 官方/社区渠道提问
```

## 7. 面试题型库

1. 「Ansible 为什么无 agent？对比 agent 型工具（Puppet/Salt）的取舍？」→ 零部署成本、无 agent 升级负担、复用 SSH；代价是控制节点单点、大批量由控制节点发起（可用 AWX/分控制节点扩展）。
2. 「inventory 是什么？分组解决了什么问题？」→ 受管节点清单与连接参数；分组=按角色分泳道，组变量注入环境差异，是「操作对象被代码化描述」的第一步。
3. 「模块为什么必然是幂等的？ok/changed/failed 分别代表什么？」→ 模块先读现状、再比较目标、只收敛偏离部分；ok=符合目标未动作、changed=已收敛、failed=无法收敛——幂等是声明式可重跑/可审计/可 check 的地基。
4. 「playbook 的核心结构？handler 与普通 task 的区别？」→ play（hosts/become/vars/tasks/handlers）；handler 只在对应 task 报 changed 时触发——把「变更收尾动作」与「每次执行」分开，最小化副作用。
5. 「变量从哪几层注入？优先级怎么排？」→ `--extra-vars` > play vars > host_vars > group_vars > inventory > 默认；模板（Jinja2）+ facts 让同一声明适配异构环境。
6. 「`--check` 与 `--diff` 解决什么问题？」→ dry-run 预演变更面，把「变更风险评估」从靠人猜变成机器预演；幂等是 check 可信的前提（B2 最小爆炸半径）。
7. 「command/shell 模块的陷阱？什么场景才用？」→ 不幂等、每次 changed；优先专门模块（copy/template/service/file），必须用命令时自己保证可重入并配 `creates`/`changed_when`。

## 8. 进一步阅读

- Ansible 官方文档（概念总览：控制节点/受管节点/inventory/playbook）：https://docs.ansible.com/ansible/latest/getting_started/
- Ansible 官方：inventory 指南：https://docs.ansible.com/ansible/latest/inventory_guide/
- Ansible 官方：playbook 语法：https://docs.ansible.com/ansible/latest/playbook_guide/
- Ansible 官方：ansible.builtin 模块索引：https://docs.ansible.com/ansible/latest/collections/ansible/builtin/
- Ansible 官方：幂等与 check 模式：https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_checkmode.html

---

## 来源

[^1]: Ansible 官方文档——概念总览（控制节点/受管节点/inventory/playbook）：https://docs.ansible.com/ansible/latest/getting_started/
[^2]: Ansible 官方——ansible.builtin 模块索引（service/copy/template/file/user/package/apt/yum 语义与参数）：https://docs.ansible.com/ansible/latest/collections/ansible/builtin/
[^3]: Ansible 官方——check mode（dry-run）与 diff mode 文档：https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_checkmode.html
[^4]: Ansible 官方——变量优先级的权威排序：https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_variables.html
[^5]: Ansible 官方——Jinja2 模板使用指南：https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_templating.html

## 本章小结

**核心结论**（供后续章节引用）：
1. Ansible 的心智模型是「声明式」：inventory 描述机器、module 封装幂等操作、playbook 声明目标状态——过程式→声明式是运维自动化的第一次升级。
2. 幂等是模块的内置机制（先查现状→只收敛偏离→报告 ok/changed/failed），它同时带来可重跑、可审计、可 `--check` 预演——回答「为什么 Ansible 要幂等」。
3. 变量分层（`--extra-vars`>play>host_vars>group_vars>inventory>默认）+ 模板（Jinja2）+ facts 是「环境差异收敛成旋钮」的落地，与 Helm values 同一设计。
4. 发布纪律固定四步：`--syntax-check` → `--check --diff` → `--limit` 单台 → 全量；PLAY RECAP 的 ok/changed/failed 是状态的体检报告。
5. handler 只在变更时触发、「用专门模块代替 command」等细节决定了 playbook 的长期可维护性。

**与持久理解的呼应**：本章把「U5（自动化治理复杂度）」从脚本推进到框架级，是「B3（一切皆声明式、设计即代码）」在主机管理层的完整落地（O5）：playbook 成为可版本化、可评审、可 dry-run 的状态声明。幂等 + check 模式同时兑现了「B2 最小爆炸半径」——变更面在动手前可见、先单台后全量。注意边界：Ansible 管「主机内部状态」很在行，但「资源的创建/销毁/演进」需要拉平现实与声明的全程管理——那是下一章 Terraform 与 state 文件的舞台。

**自检清单**（对应当掌握的五件事）：
- [ ] 能画出控制节点/受管节点/inventory 架构并解释无 agent 取舍 → 自测：面试题 1、2
- [ ] 能解释模块幂等机制（先查现状、只收敛偏离、ok/changed/failed）→ 自测：面试题 3
- [ ] 能读懂并编写基础 playbook（tasks/handlers/when/notify）→ 自测：面试题 4
- [ ] 能说出变量优先级链与模板/facts 的用法 → 自测：面试题 5、6
- [ ] 能按四步纪律执行发布（syntax-check→check→limit→全量）→ 自测：面试题 6、7

**下一章预告**：Ansible 的声明式还很「收敛」——它描述的是「主机内部该长什么样」，但资源本身的**整个生命周期**（谁建的、现在是什么、改过几次、能不能回到上一个状态）它不全程负责。下一章 Terraform：用 state 文件记录现实的每一步、用 plan/apply 管理资源的 create/update/destroy——声明式从「主机状态」升级为「整个基础设施的生命周期管理」。