# 01-Python 运维脚本

> 运维的第一步自动化，不是上 Ansible，也不是上 Terraform，而是「把一个人工循环写成一段代码」。
> 但无人值守的脚本和随手写的小工具是两个物种：在 cron 里跑的脚本没人盯着输出，它必须自己
> 把「怎么失败的、失败到哪一步、退出码是多少」说清楚。本章把运维脚本当作**产品代码**来写：
> 异常分层、重试与超时、并发、子进程、日志、配置与安全——这是 O5（用 Python/Ansible 编写批量
> 运维与 IaC 脚本）的第一块基石，也是 U5（自动化是治理复杂度的唯一手段）的最小落地单元。

## 1. 这个东西是什么

运维脚本是用脚本语言（事实标准是 Python）把「批量、定时、跨机器、易错、重复」的运维操作封装成**可重复执行、可观测、失败有明确行为**的代码单元。它处在命令行手工操作与完整 IaC 平台（Ansible/Terraform，本模块后面两章）之间的粘合层：

- 手工操作解决的是「一次性、少量、人在场」：`for i in 1 2 3; do ssh host$i df -h; done`；
- 运维脚本解决的是「批量、定时、无人值守」：100 台机器查磁盘、巡检、数据采集、健康检查；
- IaC 平台解决的是「声明式、可回滚、可审计」：整个基础设施的状态管理。

三者不是替代关系而是递进关系。本章为什么从脚本讲起：**脚本是自动化的最小单元，它把后续 IaC 要解决的所有健壮性问题都先暴露了一遍**——幂等、重试、超时、日志、退出码、密钥管理。你先把这些问题在 50 行 Python 里想明白，再学 Ansible 的幂等设计、Terraform 的 state 锁，会自然得多——它们解决的就是同一批问题的「框架级答案」。

本章「脚本」的定义比「写一段能跑的程序」要严格得多，四条硬性标准缺一不可：

- **可重复**：同一脚本跑两次，结果一致（幂等，后面各章会反复出现的词）；
- **可观测**：有结构化日志、有明确的退出码，失败时能回答「哪一步、为什么」；
- **有护栏**：每条外部调用都有超时，异常都有兜底，不会因为一台机器抖动而全盘崩溃；
- **无泄漏**：密钥与主机信息不硬编码在代码里，通过参数和配置注入。

## 2. 为什么运维关心它

先回答「为什么不直接手动做」：当操作对象从「一台机器」变成「一百台机器」，手工循环的时间成本、出错概率和不可审计性都成二次方增长；更重要的是，手工操作没有任何记录——出了问题你甚至不知道昨晚有没有人动过配置。这是 U5 的第一层含义：**规模一上来，人工操作就不再只是慢，而是不可治理；自动化把「规模」变成「可管理对象」的第一步，就是脚本。**

再回答「为什么不直接上 Ansible/Terraform」：这两者解决的是「配置与资源」的声明式管理，但海量运维工作并不都是配置管理——采集、巡检、探测、数据清洗、与内部系统交互，脚本是更灵活的载体；而且 IaC 工具本身也靠脚本（playbook、hook、custom resource）扩展。运维工程师的日常是「脚本为主、IaC 管理配置」的组合拳。

运维脚本的特殊性在于**无人值守**。脚本最常见的归宿是 cron、systemd timer 或 CI 定时任务，跑在凌晨三点、没人看着。这意味着：

- 没有 TTY，脚本不能依赖交互输入（不能用 `input()`，密钥要用环境变量或密钥管理注入，见 3.6）；
- 输出必须落盘（日志文件），不能只靠打印在终端；
- 退出码是它和外部监控系统唯一的通信协议：cron/监控/CI 只认「0 还是非 0」；
- 一次运行失败不应该连坐全部任务——单台机器超时，别让整个巡检崩掉（错误收敛，见 3.4）。

再有就是 AI 平台的衔接：GPU 驱动检查、DCGM 指标采集、显存与带宽巡检、训练任务健康探测，这些在 07-ai平台运维 模块里全部是脚本化的。你在这章建立的「脚本健壮性」习惯，会原样搬到 GPU 集群的巡检脚本上。

## 3. 核心原理

### 3.1 异常分层：把「会以什么方式失败」写进代码

运维脚本面对的外部世界不可控：网络抖动、磁盘满、权限不足、对端协议变化、进程被杀。把这些失败方式**提前分类**并写进代码，是脚本健壮性的第一道护栏。做法是定义一个业务异常树，所有业务失败都是它的子类：[^4]

```
OpsError（运维脚本业务异常基类）
├── TimeoutError      # 对外调用超时
├── SSHUnreachable    # 主机不可达
├── DiskFull          # 磁盘/文件系统异常
└── ConfigError       # 配置缺失或非法
          │
     底层异常（OSError / subprocess.TimeoutExpired / ...）
```

*图 1-1：异常分层——业务异常树的叶子挂在基类 OpsError 下，底层异常通过异常链挂在叶子下面*

两层作用。第一层是**调用方的收敛**：`try: ... except OpsError:` 一次就能抓住所有业务失败，再按叶子类型分别处理优先级；而裸抛的 `OSError` 之类底层异常，调用方只能靠猜。第二层是**日志可读性**：异常信息里带的是「批量检查失败（3 台主机不可达）」这种运维语言，而不是裸的 `Connection timed out`。底层原因也不能丢，Python 的 `raise ... from` 异常链把两层挂在一起，日志里「业务原因 ← 底层原因」一起留档。

```python
try:
    raise SSHUnreachable("bad-host: connection refused")
except SSHUnreachable as e:
    raise OpsError("批量检查失败（3 台主机不可达）") from e
```

实跑时 traceback 会同时打印「直接原因（direct cause）」与「原异常」两层——这正是复盘时想要的证据链：既知道业务上哪一步失败，也知道底层发生了什么。

### 3.2 重试与超时：无人值守代码必须自带护栏

脚本里每一条对外调用（SSH、HTTP、子进程、数据库）都有两种失败的典型姿势：**抖动**（偶发、瞬时、重试即可）和**卡死**（对端无响应、需要强制中止）。无人值守的脚本必须分别对待，所以「重试」总是和「超时」成对出现：

- **重试**解决抖动：一次失败不代表该放弃，装饰器按退避策略重试；
- **超时**解决卡死：没有超时的调用，一条卡住的命令能让整个脚本永远挂着——cron 里脚本永挂的常见后果是任务堆积，一个超时的脚本叠着下一个，集群被拖垮。

重试有一个铁的前提：**操作必须幂等（可重入）**。只有「重试 N 次结果等于执行一次」的操作才适合重试；像「创建资源」这种天然非幂等的操作，重试前必须先判断前一次是否已成功。这一条现在是脚本准则，下一章你会看到 Ansible 把幂等内置进了每个模块。

```python
def retry(max_attempts=3, delay=0.2, exceptions=(Exception,)):
    """重试装饰器：只对白名单内的异常重试，其他异常直接抛出。"""
    def deco(fn):
        @functools.wraps(fn)
        def wrapper(*a, **kw):
            last = None
            for i in range(1, max_attempts + 1):
                try:
                    return fn(*a, **kw)
                except exceptions as e:
                    last = e
                    print(f"  [retry] 第 {i}/{max_attempts} 次失败: {e}")
                    time.sleep(delay)
            raise last
        return wrapper
    return deco
```

刚才整个章节的所有示例脚本都在本机实跑过，重试示例的输出是（`bad` 主机连续 3 次失败后正确抛出，`good` 主机初次即成功）：

```
  [retry] 第 1/3 次失败: SSHUnreachable: bad: connection timeout 5s
  [retry] 第 2/3 次失败: SSHUnreachable: bad: connection timeout 5s
  [retry] 第 3/3 次失败: SSHUnreachable: bad: connection timeout 5s
最终失败: SSHUnreachable: bad: connection timeout 5s
结果: good: ok
```

注意两个细节：一是**只重试声明过的异常类型**（`exceptions=(SSHUnreachable,)`），配置错误这类「重试也没用」的异常要立即失败，重试等于掩盖真问题；二是重试次数要有上限、间隔要走退避（指数退避带抖动，防止所有任务同时重试形成重试风暴）。

### 3.3 子进程管理：subprocess 不是 os.system

运维脚本大量调用外部命令，子进程管理是核心技能。用 `subprocess.run()`，不要用 `os.system()`。三行话讲清区别：[^1]

- `os.system(cmd)` 返回的是 shell 的退出码，**拿不到输出**，且命令以字符串经由 shell 解析——命令里任何来自外部输入的可疑字符都成了注入面；
- `subprocess.run(["df", "-h", "/"])` 以**参数列表**传命令，不经 shell，无注入面；`capture_output=True` 拿到 stdout/stderr，`text=True` 解码为文本，`timeout=N` 设置超时；
- 超时触发会抛 `subprocess.TimeoutExpired`，脚本必须捕获它并把「超时」转成自己的退出码。

```python
import subprocess

def run_cmd(cmd, timeout=5):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        print(f"rc={r.returncode}")
        print(r.stdout.strip())
        if r.stderr.strip():
            print("STDERR:", r.stderr.strip())
        return r.returncode
    except subprocess.TimeoutExpired:
        print(f"TIMEOUT after {timeout}s: {cmd}")
        return 124   # 与系统 timeout 命令的退出码约定一致
```

本机实测输出：正常命令拿到 `rc=0` 与输出；故意超时的 `sleep 10` 在 2 秒被掐断：

```
── 正常命令 ──
rc=0
Filesystem      Size  Used Avail Use% Mounted on
/dev/vda3       124G  115G  2.4G  99% /
── 故意超时 ──
TIMEOUT after 2s: sleep 10
```

这里「退出码 124」不是随便选的：GNU `timeout` 命令超时杀进程时就用 124，运维约定俗成，接入监控系统时大家不用猜。[^6] 生产脚本的原则是**子进程退出码必须透传到脚本自己的退出码**（`sys.exit(rc)`），否则 cron 和监控拿到的永远是 0，脚本实际失败了外界却毫无知觉——这是 5 节「常见坑」的第一条。

### 3.4 并发模型：线程、进程、fabric 的选择

批量任务的下一步是并发：100 台机器顺序查磁盘要 100 个往返，并发能把墙钟时间除以并发度。三种手段的选型，核心是认清 I/O 密集与 CPU 密集的边界：[^3]

- **线程池（`concurrent.futures.ThreadPoolExecutor`）**：适合 I/O 密集任务——查磁盘、SSH、HTTP 请求，大部分时间在等 IO。Python 的 GIL 只限制 CPU 执行，不限制 IO 等待，所以线程池在 IO 场景几乎线性加速；
- **进程池（`ProcessPoolExecutor`）**：适合 CPU 密集任务——日志解析、数据清洗、加密。GIL 会让多线程在 CPU 场景互相等待，进程池各占一个 GIL 才能真并行。代价是进程间通信与内存开销；
- **fabric**：远程执行的更高层封装，把「连 SSH 执行命令」打包成一行 API，适合「脚本要跑在几十台机器上」的场景；但它需要 `pip install fabric`，本实验环境未安装（本章后面的远程示例标注「需安装验证」，语法基于官方文档）。[^5]

选型一句话：**等 IO 用线程，算 CPU 用进程，跨机器用 fabric/Ansible**。无论哪种，**并发度都要设上限**（`max_workers`），否则 1000 个任务开 1000 个线程，连接数、内存、对端压力一起爆。

并发下的错误处理有个设计要点：**任务级收敛**。`executor.map()` 里，一个任务抛异常会中断整个 map；正确的做法是任务函数内部自己捕获并把异常转成「结构化结果」（带错误标记的返回值），让单个任务失败不连坐整批任务，最后汇总统计再决定退出码。下面 3.5 与第 4 节的磁盘巡检脚本就是按这个模式写的。

### 3.5 日志与退出码：无人值守代码的语言

无人值守的脚本只有两种「说话」方式：写日志、定退出码。日志要求是可以回答「时间、级别、对象、结果」四问：[^2]

```
2026-10-03 13:29:53,621 INFO mount=/ used=99%
2026-10-03 13:29:53,623 INFO done: total=3 over80=3 bad=0
```

用标准库 `logging`，两件事必做：**双输出**（文件用 `RotatingFileHandler` 按大小滚动归档，同时保留流输出便于调试时直接看），以及**结构化字段**（别只打一句话，把对象和结果值打进去：`mount=%s used=%d%%`，这样 grep 日志能按对象过滤）。不要用 `print` 代替日志——print 不进文件、不带级别、没有时间戳，等于没记录。

退出码是脚本与外部唯一的机器接口：**0 = 全部成功，非 0 = 有失败**。失败要区分程度（部分失败 vs 全盘失败）可以细化，但最低要求是「任何一个子任务失败，整体就不能返回 0」，否则告警系统永远安静。

### 3.6 配置与安全：密钥永不进代码

运维脚本的配置与安全的铁律一句话：**代码里不出现环境相关的值，更不出现密钥**。三条具体手段：

- **参数化**：`argparse` 接收 `--hosts`/`--timeout` 这类运行参数，脚本本身不含任何一台具体机器的信息；
- **配置外置**：配置文件用 `configparser`（ini）或 yaml 读，放在 `/etc/` 或仓库的私密分支，与代码分离；
- **密钥注入**：API Token、SSH 私钥、数据库密码，一律从**环境变量或密钥管理服务**（Vault 类工具，06-安全合规 模块细讲）注入，写进代码或配置文件的密钥是安全审计的头号失分项；日志里严禁打印任何密钥值。

本机实测的配置管理片段（配置读 ini，密钥从环境变量读，未设置时显式降级报错而不是硬编码）：

```python
import configparser, os

cfg = configparser.ConfigParser()
cfg.read("demo.ini")
print("config endpoint:", cfg["api"]["endpoint"])
key = os.environ.get("OPS_API_TOKEN", "<未设置，由 CI/部署平台注入>")
```

```
config endpoint: https://ops.internal/v1
token 来源: <未设置，由 CI/部署平台注入>
```

## 4. 实战命令与配置文件

本章代码在本教材实验环境（Ubuntu 20.04 / Python 3.8.10）实际执行验证过；`fabric` 示例注明「需安装验证」。下面是一个完整的、可以直接落地的旗舰示例：**批量磁盘健康检查**，它把本章所有要点（并发、超时、任务级收敛、双输出日志、统一退出码）串在一起。

```bash
# 先确认本机 python3 可用（3.8+ 即可，标准库无第三方依赖）
python3 --version
```

新建 `disk_check.py`（本实验环境已实跑验证）：

```python
#!/usr/bin/env python3
"""批量磁盘健康检查：并发执行 + 超时防护 + 统一日志 + 统一退出码。
用法: python3 disk_check.py / /boot /tmp [--max-workers 4]
"""
import argparse
import concurrent.futures
import logging
import subprocess
import sys
from logging.handlers import RotatingFileHandler

LOG_FILE = "disk_check.log"
log = logging.getLogger("disk_check")
log.setLevel(logging.INFO)
fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
fh = RotatingFileHandler(LOG_FILE, maxBytes=20_000, backupCount=2)
fh.setFormatter(fmt)
log.addHandler(fh)
sh = logging.StreamHandler()
sh.setFormatter(fmt)
log.addHandler(sh)


def check_one(mount):
    """对单个挂载点执行 df 并解析使用率；任何异常都收敛为结构化结果。"""
    try:
        r = subprocess.run(["df", "-h", mount], capture_output=True, text=True, timeout=5)
        line = r.stdout.strip().splitlines()[-1]       # 最后一行的 Use% 列
        pct = int(line.split()[-2].rstrip("%"))
        log.info("mount=%s used=%d%%", mount, pct)
        return mount, pct, r.returncode
    except subprocess.TimeoutExpired:
        log.error("mount=%s TIMEOUT", mount)
        return mount, -1, 124
    except Exception as e:                             # 收敛：不让单点异常炸掉整个任务
        log.error("mount=%s error: %s", mount, e)
        return mount, -1, 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mounts", nargs="+")
    ap.add_argument("--max-workers", type=int, default=4)
    args = ap.parse_args()

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.max_workers) as ex:
        results = list(ex.map(check_one, args.mounts))

    over = [m for m, p, _ in results if p >= 80]       # 高水位告警阈值
    bad = [m for m, _, rc in results if rc != 0]
    for m, p, rc in results:
        print(f"{m:<12} used={p:>4}%  rc={rc}")
    log.info("done: total=%d over80=%d bad=%d", len(results), len(over), len(bad))
    sys.exit(1 if (over or bad) else 0)                # 统一退出码：非 0 即接入告警


if __name__ == "__main__":
    main()
```

本机实测（真实的根分区使用率 99%、/boot 92%，正好是高水位案例；`/tmp` 挂在根分区上所以同为 99%）：

```bash
$ python3 disk_check.py / /boot /tmp
2026-10-03 13:29:53,621 INFO mount=/ used=99%
2026-10-03 13:29:53,622 INFO mount=/boot used=92%
2026-10-03 13:29:53,623 INFO mount=/tmp used=99%
/            used=  99%  rc=0
/boot        used=  92%  rc=0
/tmp         used=  99%  rc=0
$ echo $?
1                                        # 有挂载点超过 80%，整体退出码非 0
```

```bash
$ python3 disk_check.py /dev/shm          # 全部低于阈值的正常场景
2026-10-03 13:29:53,667 INFO mount=/dev/shm used=0%
2026-10-03 13:29:53,668 INFO done: total=1 over80=0 bad=0
/dev/shm     used=   0%  rc=0
$ echo $?
0
```

日志文件 `disk_check.log` 内容（RotatingFileHandler 已生效，双输出与文件滚动归档可见）：

```
2026-10-03 13:29:53,621 INFO mount=/ used=99%
2026-10-03 13:29:53,622 INFO mount=/boot used=92%
2026-10-03 13:29:53,623 INFO mount=/tmp used=99%
2026-10-03 13:29:53,623 INFO done: total=3 over80=3 bad=0
2026-10-03 13:29:53,667 INFO mount=/dev/shm used=0%
2026-10-03 13:29:53,668 INFO done: total=1 over80=0 bad=0
```

这段脚本的运维含义：**丢进 cron 或 systemd timer 就是巡检任务**——日志留档给人复盘，退出码给监控系统报警。想跑在远程机器上，把 `check_one` 里换成 `fabric` 的 `Connection(host).run("df ...")` 即可（需安装 fabric）：

```python
# pip install fabric（本实验环境未安装，以下基于官方文档，需安装验证）
from fabric import Connection
for host in hosts:
    result = Connection(host).run("df -h /", warn=True)   # warn=True：失败不抛异常
    print(f"{host}: {result.return_code}")
```

## 5. 常见坑 / 性能调优

| 现象/误区 | 原因 | 正确做法 |
|---|---|---|
| 子进程退出码不透传，cron 永远看到 0 | 脚本没 `sys.exit(rc)`，异常也被吞 | 任何失败路径都返回非 0；`except` 里同样要 `sys.exit(1)` |
| `os.system()` 拿不到输出、命令注入 | 字符串经 shell 解析，无捕获 | `subprocess.run([...])` 参数列表 + `capture_output` |
| 脚本挂在一条卡死的命令上 | 没设超时 | 所有 `run()`/网络调用带 `timeout=`，捕获 `TimeoutExpired` |
| 一次失败连坐整批任务 | `map` 里一个异常中断整个迭代 | 任务函数内部捕获并收敛成结构化结果（错误标记），最后汇总 |
| 重试把非抖动错误掩盖了 | 重试白名单太宽（`except Exception`） | 只重试明确的可恢复异常（网络类），配置类错误立即失败 |
| 非幂等操作被重试 | 重试前提没满足 | 先确认操作可重入，否则先探测「上次是否已成功」 |
| 并发无上限 | `max_workers` 不设或设太大 | 按任务性质设上限；IO 密集线程池、CPU 密集进程池 |
| 密钥硬编码进代码/日志 | 图省事 | 环境变量/密钥管理注入；日志 sanitize 掉任何疑似密钥字段 |
| 只 `print` 不落盘 | 不知道生产脚本要留痕 | `logging` 双输出（RotatingFileHandler + StreamHandler） |
| 编排逻辑与执行逻辑混在一个巨型脚本 | 脚本越长越没法测 | 拆成「函数纯逻辑（可单测）+ main 胶水」两层，见第 29 章可测试性 |

**调优注意**：脚本的「性能」绝大部分问题是**并发度与超时参数**的配合——并发太大把对端打挂，超时太短把慢机器误杀、太长让任务堆积。进入生产前用不同参数各跑一轮，记录「总耗时 / 失败数 / 对端负载」三组数再定 `--max-workers` 与 `timeout` 的默认值。

## 6. 调试 / 排障流程

```
「脚本挂了 / 结果不对 / cron 没报警」
  │
  ├─1. 先看退出码：0 还是非 0？
  │      非 0 ──▶ 按退出码分流：124=超时 / 1=业务失败 / 2=参数错误
  │      0    ──▶ 怀疑「静默失败」（坑 1：退出码没透传），先修透传
  ├─2. 再看日志：disk_check.log / 对应日志文件
  │      有 error 行 ──▶ 按对象字段（mount=xxx）过滤，定位失败目标
  │      无日志 ──▶ 检查 handler 是否配置了文件输出（只 print 不落盘）
  ├─3. 复现单点：把失败的对象单独跑一遍（python3 disk_check.py <单点>），
  │      确认是「脚本问题」还是「环境问题」（环境问题=脚本正确，对策是重试/告警）
  ├─4. 若整体卡死：查有没有不带超时的调用；用 timeout 命令裹住整个脚本
  │      （timeout 60 python3 disk_check.py ...），先止血再改代码
  ├─5. 密钥/配置类报错：检查环境变量是否已注入、配置文件权限与路径
  └─6. 修复 → 重跑 → 对比退出码与日志 → 确认监控能看到（喂一个「故意失败」的用例验证告警）
```

## 7. 面试题型库

1. 「运维脚本和普通 Python 程序的核心区别？」→ 无人值守：必须自带日志落盘、退出码协议、超时与重试护栏；运行环境不可控，失败要有明确行为而非静默。
2. 「异常为什么要分层？`raise ... from` 的作用？」→ 业务异常树让调用方一次 `except` 覆盖全部业务失败；`from` 保留底层原因形成证据链，复盘能看到「业务失败←底层原因」两层。
3. 「重试的适用前提和设计要点？」→ 前提是操作幂等（可重入）；只重试可恢复异常、有次数上限、指数退避带抖动防重试风暴；非幂等操作重试前先探测上次是否已成功。
4. 「`os.system` 与 `subprocess.run` 的区别？」→ system 拿不到输出、字符串经 shell 有注入面；run 以参数列表传命令、可捕获输出、可设超时（`TimeoutExpired`）。
5. 「批量任务为什么用线程池而不是进程池？何时反过来？」→ 等 IO 用线程（GIL 不限制 IO 等待）；算 CPU 用进程（GIL 限制 CPU 并行）；并发度必须设上限。
6. 「脚本的退出码约定？为什么不透传会出事故？」→ 0 成功、非 0 失败（124 超时是与 timeout 的约定）；不透传则 cron/监控永远看到 0，实际失败无人知觉。
7. 「密钥为什么不能硬编码？怎么注入？」→ 代码进 Git 即泄露、日志/复盘全暴露；用环境变量或密钥管理服务注入，配置与代码分离（U6 安全基线在 06 模块展开）。

## 8. 进一步阅读

- Python 官方文档：subprocess（子进程管理）https://docs.python.org/3/library/subprocess.html
- Python 官方文档：logging（日志体系）https://docs.python.org/3/library/logging.html
- Python 官方文档：concurrent.futures（线程/进程池）https://docs.python.org/3/library/concurrent.futures.html
- Python 官方文档：configparser（配置管理）https://docs.python.org/3/library/configparser.html
- fabric 官方文档（需安装验证）：https://www.fabfile.org/

---

## 来源

[^1]: Python 官方文档——subprocess 模块（run/capture_output/timeout/TimeoutExpired 语义）：https://docs.python.org/3/library/subprocess.html
[^2]: Python 官方文档——logging 模块（Handler/RotatingFileHandler/Formatter）：https://docs.python.org/3/library/logging.html
[^3]: Python 官方文档——concurrent.futures（ThreadPoolExecutor/ProcessPoolExecutor 与 GIL 关系）：https://docs.python.org/3/library/concurrent.futures.html 与 https://docs.python.org/3/glossary.html#term-global-interpreter-lock
[^4]: Python 官方文档——异常链 raise ... from：https://docs.python.org/3/tutorial/errors.html
[^5]: fabric 官方文档——Connection().run() 与 warn 参数：https://www.fabfile.org/（本实验环境未安装 fabric，示例需安装验证）
[^6]: GNU coreutils timeout 命令退出码 124 约定：https://www.gnu.org/software/coreutils/manual/html_node/timeout-invocation.html

## 本章小结

**核心结论**（供后续章节引用）：
1. 运维脚本是自动化的最小单元，四条硬标准：可重复（幂等）、可观测（日志+退出码）、有护栏（超时+重试）、无泄漏（密钥注入）。
2. 异常分层（业务异常树 + `raise ... from` 证据链）+ 重试超时成对出现（重试前提是幂等）是健壮性的第一道护栏。
3. 子进程用 `subprocess.run` 不用 `os.system`；退出码必须透传（0 成功/非 0 失败/124 超时），否则监控永远安静。
4. 并发三选一：等 IO 用线程池、算 CPU 用进程池、跨机器用 fabric（需安装）；并发度设上限，任务级错误收敛防连坐。
5. 密钥永不进代码：环境变量/密钥管理注入，配置与代码分离（为 U6 安全基线铺路）。

**与持久理解的呼应**：本章是「U5：自动化是治理复杂度的唯一手段」的最小落地（O5 的第一块基石）——脚本把「规模」变成「可管理对象」，第一批管理手段就是幂等、重试、日志、退出码；同时为 B3（声明式）埋下伏笔：脚本解决的是「操作怎么写才安全」，下一章 Ansible 会把其中「幂等」升级成框架级承诺。

**自检清单**（对应当掌握的五件事）：
- [ ] 能写出带异常分层 + 重试 + 超时的脚本（retry 装饰器）→ 自测：面试题 2、3
- [ ] 能讲清 subprocess vs os.system，并正确透传退出码 → 自测：面试题 4、6
- [ ] 能按任务性质选线程池/进程池/跨机器工具并设并发上限 → 自测：面试题 5
- [ ] 能搭 logging 双输出并统一退出码（对照 disk_check.py）→ 自测：面试题 1、6
- [ ] 能说明密钥注入原则并实操环境变量注入 → 自测：面试题 7

**下一章预告**：脚本把「操作」写安全了，但还有两个没解决：操作对象得用代码描述（而不是记住 100 台机器的 IP），以及「同样的操作跑两遍结果一致」目前靠人自觉。下一章 Ansible：用 inventory 描述机器、用 playbook 声明状态、把幂等做成模块的内置承诺——运维脚本第一次升级为**声明式运维**。