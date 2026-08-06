# CRUSH vs Hash 决策流程 · 可视化拆解

> 这是 [03-ceph-deep-dive.md §3.2](../03-ceph-deep-dive.md) 的**可视化辅助文件**。
> 用具体的 6 个 OSD / 5 节点 / 一个 object 为例，逐帧拆解两种算法。

---

## 0. 实验假设

**集群拓扑**：

```
                    root-default
                    |
            ┌───────┼───────┬───────┬───────┐
            |       |       |       |       |
          rack-1   rack-2   rack-3   rack-4  rack-5
          |    |   |    |   |    |   |    |   |
        h1   h2  h3   h4  h5   h6  h7   h8  h9
        |    |   |    |   |    |   |    |   |
        o0   o1  o2   o3  o4   o5  o6   o7  o8   ← 共 9 OSD
```

**测试对象**：`pg_id = 1.0a`（pool 1, hash result = 0x0a）

**目标**：每个算法都要把这个 PG **映射到 3 个 OSD**（假设 size=3）

---

## 1. 一张图看懂差异（Side-by-side 总览）

```mermaid
flowchart LR
    subgraph Trad["传统 Hash 映射"]
        direction TB
        K1["Object: img-001"]
        H1["hash(img-001) mod 9<br/>= 5"]
        S1["OSD 5<br/>OSD 8 mod 9 = 8<br/>OSD 2 mod 9 = 2"]
        O1["OSD 5, 8, 2<br/>(刚好分散)"]

        K1 --> H1 --> S1 --> O1
    end

    subgraph Crush["CRUSH 映射"]
        direction TB
        K2["Object: img-001"]
        H2["hash<br/>= bucket index"]
        T2["traverse tree<br/>root → rack-2 → h4<br/>(weight-based)"]
        R2["副本 1: OSD 3<br/>副本 2: OSD 5 (不同 rack)<br/>副本 3: OSD 7 (不同 rack)"]

        K2 --> H2 --> T2 --> R2
    end

    Note["关键: hash 是 PBFR (random)<br/>    CRUSH 保证了跨 rack!<br/>    osd_down 后只动 11% 数据"]

    Trad -. "N 变了 → 全部 OSD remap" .-> SameBad
    Crush -. "OSD 5 挂了 → OSD 6 替补<br/>  只有 11% PG 受影响" .-> SameBetter

    SameBad["OSD 5, 8, 2<br/>hash(NEW) → 变了<br/>ALL data re-map ⚠️"]
    SameBetter["不变!<br/>只 PG 1.0a 走另一个 OSD"]

    style S1 fill:#faa
    style T2 fill:#9f9
    style R2 fill:#9f9
```

---

## 2. 传统 Hash · 逐帧动画

**Frame 0 (初始)**

```
┌──────────────────────────────────────────┐
│ 集群状态: N=9 OSDs                        │
│ ┌───┬───┬───┬───┬───┬───┬───┬───┬───┐  │
│ │OSD│OSD│OSD│OSD│OSD│OSD│OSD│OSD│OSD│  │
│ │ 0 │ 1 │ 2 │ 3 │ 4 │ 5 │ 6 │ 7 │ 8 │  │
│ └───┴───┴───┴───┴───┴───┴───┴───┴───┘  │
└──────────────────────────────────────────┘

Object "img-001":
  hash = "0xabcdef0123..."
  hash mod 9 = (0xabcdef0123 mod 9) = 5
  → 5 是 replica 1 的 OSD
  → 5+9 mod 9 = 5  (replica 2 = 5, failed!)
  → 5+18 mod 9 = 5  (replica 3 = 5, failed!)
```

**问题发现**：传统 hash 的 `object_pos + i` 模式，**3 个副本会落到同一个 OSD**！

加 i 的做法真实工程是 `hash_i = hash(key, replica_num)` → 3 个不同 hash，3 个不同 mod 结果。

```
实际算法 (simplified):
  replica_1_idx = hash(obj_name, 1) mod N
  replica_2_idx = hash(obj_name, 2) mod N
  replica_3_idx = hash(obj_name, 3) mod N
  → 三次 hash，三次 mod，三个不同 OSD
```

### Frame 1 (3 副本落到 OSD 5, 8, 2)

```
对象 img-001 + 副本：
  → replica_1 → OSD 5
  → replica_2 → OSD 8
  → replica_3 → OSD 2

  ┌───┬───┬───┬───┬───┬───┬───┬───┬───┐
  │   │   │✓  │   │   │✓  │   │✓  │  │
  │OSD│OSD│OSD│OSD│OSD│OSD│OSD│OSD│OSD│
  │ 0 │ 1 │ 2 │ 3 │ 4 │ 5 │ 6 │ 7 │ 8 │
  │   │   │ img-001[2] │   │   │ img-001[0] │   │ img-001[1] │
  └───┴───┴───┴───┴───┴───┴───┴───┴───┘
```

### Frame 2 (添加第 10 个 OSD — 灾难瞬间)

```
N 从 9 变成 10。
新计算的 hash mod 10：
  → img-001 旧 OSD: 2, 5, 8
  → 新 OSD: hash mod 10 = 不同结果

  结论：几乎所有 PG 都需要重新映射所有数据！
```

**动画示意**：

```
  BEFORE (N=9):                  AFTER (N=10):
  ┌──────────────┐              ┌────────────────┐
  │ OSD 5, 8, 2  │   变 →      │ OSD 6, 9, 1   │
  │ 数据: img001 │   迁移 →    │ 数据: img001   │
  └──────────────┘              └────────────────┘
  
  ✗ 跨集群迁移 100% 数据     (× 天级中断)
```

---

## 3. CRUSH · 逐帧动画

**Frame 0 (初始集群)**

```
                   ┌─default─┐
                   │
        ┌────┬─────┼────┬────┬─────┐
        rack  rack  rack  rack  rack
        1    2    3    4    5
        │    │
       h1 h2 h3 h4
       │  │
       o0 o1 o2 o3
```

每个节点都有 weight（容量系数），CRUSH 知道这个树形结构。

### Frame 1 (traverse root → rack → host → OSD)

CRUSH 用 hash(pg_id) = bucket index 在树上**加权随机**逐层走：

```
step 1: hash(1.0a) = "0xa3"
         → bucket index in default
         → 选择 rack-2 (weight = 2)
         ↓
step 2: 选择 host in rack-2
         → h4 (weight 1)
         ↓
step 3: 选择 OSD in h4
         → OSD 3 (weight 2)
         ↓
  Replica 1: OSD 3
```

```
                       ┌─default─┐
                       │
            ┌────┬─────┼────┬────┐
            |    ●     |    |    |        ← 选 rack-2
           h1   h3   h4  h5   h6
            |    |   |
           o0   o2  o3
                ↑     ●              ← 选 rack-2.host=h4.OSD=o3
```

### Frame 2 (副本 2)

```
step 4: 重新从 root 走
         但**禁止选 rack-2**（不同 failure domain）
         → 选 rack-4
            → h7
               → OSD 7
  
  Replica 2: OSD 7
```

```
                    ┌─default─┐
                       │
            ┌────┬─────┼────┬────┬────┐
            |    ●     |   ●●    |    
           h1   h3   h4  h7  h5  h6
            |    |   |    |
           o0   o2  o3  o7
                   ↑        ↑
                replica1  replica2
```

### Frame 3 (副本 3)

```
step 5: 又一次 root 走
         禁止 rack-2, rack-4
         → 选 rack-1
            → h1
               → OSD 1

  Replica 3: OSD 1
```

### Frame 4 (最终结果)

```
img-001 的 3 副本：
  → OSD 3 (rack-2)
  → OSD 7 (rack-4)
  → OSD 1 (rack-1)

跨 3 个 rack！failure domain 完美
```

---

## 4. OSD Down 时的对比（关键洞察）

### 4.1 传统 Hash · 当 OSD 5 挂了

```
所有依赖 hash mod N 的 object:
  hash mod 9 → OSD 5
  ↓ OSD 5 不可用！
  → 必须重新 hash 到其他 OSD
  → 几乎所有 object 受影响
```

### 4.2 CRUSH · 当 OSD 3 挂了

```
CRUSH rule: replicated_rule {
    step take default
    step choose firstn 1 type rack   ← 选 rack
    step chooseleaf firstn 0 type host  ← 选 host
    step emit
}

img-001 的 PG (1.0a):
  → original placement: OSD 3, 7, 1
  → OSD 3 不可用
  → 重新 traverse 一次，但禁止 OSD 3
  → new placement: OSD 4 (rack-2), 7 (rack-4), 1 (rack-1)
  → 只有这条 PG (1.0a) 受影响
```

**对比矩阵**：

| 场景 | 传统 Hash | CRUSH |
|---|---|---|
| 单 OSD 挂 | 100% 数据重映射 | 约 1/N 的数据迁移 |
| 添加 1 个 OSD | 100% 数据重映射 | 0 数据迁移 |
| rack-level 故障 | 全部数据 | 1/rack-count 迁移 |
| 客户端缓存 | 必须失效 | **仍然有效** |

---

## 5. CRUSH pseudo-random 实际伪代码

```python
# 简化版 CRUSH placement 算法
def crush_place(pg_id, rules, cluster_map):
    # 1. 计算 hash (SHA-1 头 4 字节)
    h = sha1(f"{pg_id}".encode()).digest()
    h_val = int.from_bytes(h[:4], 'big')  # 0..2^32
    
    # 2. 遍历 rule 的每个 step
    placement = []
    for step in rules:
        if step.type == 'take':
            bucket = cluster_map[step.target]
        elif step.type == 'choose':
            # 加权随机选 child
            children = bucket.children
            weight_sum = sum(c.weight for c in children)
            for i in range(step.count):
                # 关键：用 h_val % weight_sum 选一个
                # 然后 *re-rand* for next choose
                pos = h_val % weight_sum
                h_val = next_hash(h_val)  # 重新 hash
                # ...
                placement.append(pick_at(children, pos))
    
    return placement[:size]  # 取 size=3 个副本
```

**关键观察**：用 hash 序列化的"伪随机数"做"加权选择"，**而不是真随机**。同 PG_id 在相同 cluster_map 下总是得到相同的 OSD set。

---

## 6. 视频 / 动画制作指南

如果你想自己做视频：

### 6.1 工具栈选择

| 工具 | 优点 | 缺点 |
|---|---|---|
| **Manim (Python)** | 数学友好，动画漂亮 | 学习曲线 |
| **After Effects** | 工业级，专业 | 商业 |
| **obs-studio (录屏)** | 0 学习成本 | 无精细动画 |
| **excalidraw + Loom** | 30 分钟能出 | 简单但够用 |
| **SVG + GSAP** | Web 友好 | 需前端 |

**推荐路径**：
- **快速 (1 小时)**：excalidraw 画 6 帧 → Loom 录屏讲解
- **工业级 (1 天)**：Manim 脚本 + 渲染 → YouTube

### 6.2 Manim 脚本骨架（可直接用）

```python
from manim import *

class CRUSHvsHash(Scene):
    def construct(self):
        # Frame 0: 集群拓扑
        self.show_topology()
        self.wait(2)
        
        # Frame 1: img-001 进来
        self.show_object("img-001")
        self.wait(1)
        
        # Frame 2: hash(img-001) mod 9 = 5
        self.animate_hash_route(modulo_path=True)
        self.wait(2)
        
        # Frame 3: CRUSH tree traversal
        self.animate_crush_traverse()
        self.wait(3)
        
        # Frame 4: 对比 OSD 分布
        self.show_osd_distribution(
            hash_osds=[5, 8, 2],
            crush_osds=[3, 7, 1]
        )
        self.wait(2)
        
        # Frame 5: OSD 5 挂了
        self.crash_one_osd(5)
        self.wait(2)
        
        # Frame 6: 灾难对比
        self.split_screen(
            hash_migration="100%",
            crush_migration="11%"
        )
        self.wait(3)
```

### 6.3 Obs-Studio 简化方案

```
1. 打开 mermaid.live，粘贴 CRUSH 决策流图
2. 截图 → 导入 OBS Studio
3. 录屏讲 5 分钟
4. 上传到 Notion / 内部 wiki / 抖音 / YouTube
```

5 分钟完成的事：比幻灯片讲解提高 10 倍传达效率。

---

## 7. 一图总结关键差异（打印版）

```
                        传统 HASH                       CRUSH
                        ────────                       ─────
                        
    输入 obj_name ───→  hash()                       hash()
                     │      ↓                          │
                     │   mod N                       traverse tree
                     │      ↓                  (root → rack → host)
                     ↓   OSD id                          ↓
                   OSD set                         OSD set
                (random 分布)                 (weighted, fault-domain aware)
                       │                                │
                       ↓                                ↓
        ❌ N 变了 ─→ ALL data moved         ✅ OSD down ─→ only ~1/N moved
        ❌ OSD down ─→ rebuild                   ✅ Add OSD ─→ 0 data move
        ❌ 跨 rack 不保证                     ✅ rack-aware by rule
```

---

## 8. 实战使用方法

### 8.1 面试白板

被问"解释 CRUSH" 时：
1. **画左边的树**：root → racks → hosts → OSDs
2. **画右边的对象路径**：object → hash → tree walk → 3 OSD
3. **强调跨 fault domain**：3 个 OSD 必须在不同 rack
4. **强调确定性**：同 PG_id + 同 cluster map → 总得到相同 OSD set
5. **对比传统 hash 的灾难场景**

### 8.2 内部培训材料

- 一页 mermaid 图（screenshot from mermaid.live）
- 这份 storyboard 作为讲稿
- 30 分钟讲解 + 30 分钟 Q&A

### 8.3 极简版（讲给非技术同事）

> "CRUSH 像是备灾优先的酒店分房系统：
> 同一房间的房卡分散到不同楼层，
> 加一楼层时，旧楼层不需要重新分房；
> 一个楼层失火，受影响的只是住在那层的人。"

---

## 9. 备选：交互式教学（HTML 单文件）

如果想要一个可点击的"演示教学"，可以做一个单 HTML 文件：

```html
<!DOCTYPE html>
<html>
<head>
  <title>CRUSH Decision Flow Demo</title>
  <script src="https://cdn.jsdelivr.net/npm/mermaid/dist/mermaid.min.js"></script>
</head>
<body>
  <h1>Step 1: Object 入场</h1>
  <button onclick="next()">Next Step</button>
  <div class="mermaid" id="step1">
    flowchart LR
      A[img-001] --> B[hash to pg_id]
      B --> C[pg_id 1.0a]
  </div>
  <script>
    mermaid.initialize({startOnLoad: true});
    let step = 0;
    function next() {
      step++;
      document.getElementById('step1').innerHTML = steps[step];
      // ...
    }
  </script>
</body>
</html>
```

> 这个 HTML 可以做成 GitHub Pages 或者内部 wiki 的嵌入页面，**比录视频更可重复**。

---

**结语**：CRUSH 是一种优雅的"基于 pseudo-random 的加权 placement 算法"，核心理念是"通过 tree-walk 把 cluster map 的语义知识注入 hash 决策"，**既保证均衡分布，又保证故障域隔离**。理解它，最好的方式是画一遍上面的 animation frames。

---

最后推荐：

如果做视频：
- **方法 1**（快）：录 Loom / Zoom 演示 → 30 分钟产出
- **方法 2**（精美）：用 Manim / After Effects → 1-2 天
- **方法 3**（可重复）：写 HTML + JavaScript → 永久可访问

我建议**方法 3**，因为这份 storyboard 内容已经全部写好了，照着实现就行。
