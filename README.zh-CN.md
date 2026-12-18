# dsh-plugin-index-context

面向 **DeepSeek Harness (dsh)** 的两级无损索引库插件 —— 用「不可变单轮摘要 + 二级库」这两级目录
替代破坏性的整段 LLM 压缩。每轮离开热窗口后成为 **一级不可变单轮摘要（Tier-1）**，严格追加在上一批
之后，前缀 KV Cache 稳定命中；撞线兜底时，所有一级摘要结合磁盘上的 `recall_count` 压成 **一个
二级库（Tier-2）**。所有原始轮次留在冷账本里零丢失，通过三个瞬态检索工具按需回读。

`dsh plugin add` · Apache-2.0 · Cordis 插件 · GitHub topic `dsh-plugin`

> English main version: [README.md](README.md)

---

## ⚠️ 架构适用性声明（请先读这一段）

**这套机制原本不是为 dsh 设计的。** 它的完整形态依赖 Harness 提供的两个原语：

1. **工具大输出自动截断落盘** —— 模型永远看不到完整的巨型输出；
2. **`ephemeral` 瞬态分页读取** —— 回读结果只在当前这一轮可见，下一轮立刻折叠成极简占位，
   因此「检索」不会永久抬高上下文。

**dsh 默认的工具层这两点都没有。** 本插件携带一层面向 dsh 的**兼容保护层**，并在所有相关位置明确
标注：

| 原语 | 本插件的模拟方式 | 残留差距 |
| --- | --- | --- |
| 工具大输出落盘 | 通过 `tools/post-execute` waterfall 拦截：除检索工具外，超过 **2 KiB** 的输出写入磁盘，回给模型一个带首尾预览的紧凑占位；`read_archived_output` 负责分页回读 | 占位仍带约 1.6 KiB 首尾预览，超大输出仍会占一点上下文 |
| `ephemeral` 瞬态回读 | `open_library` / `get_turn_raw` / `read_archived_output` 的结果在**下一轮**被折叠成占位 | 完整一页会存活一轮，且模型可以重复读取 |

**结论：** 对于「普通对话 + 正常尺寸工具调用」的长会话，本机制表现良好。但若代理**频繁读取超大文件、
打印巨型日志、粘贴海量终端输出**，仍**可能几轮内撑爆上下文** —— 因为单轮就可能超过整个热窗口，
折叠还没来得及发生。

**撞上时的缓解手段：**

- 调小 `hotWindowTurns`（例如 `2`），让批次更早冻结；
- 调小 `indexMaxChars`，让摘要更便宜；
- 让单次工具输出保持小体积（分页读取、grep 类工具、`read_archived_output` 翻页），而不是整文件倾倒；
- 真的溢出时，provider-error 处理会把全部内容一次性压成一个库并返回 `retry`，是可恢复事件。

`src/core` 这一层**零 Cordis / dsh 运行时依赖**，可移植到具备上述两个原语的 Harness。

---

## 为什么不直接「压缩」？

| 策略 | 跨轮前缀稳定性 | 细节保留 | 每轮 Token | 失效模式 |
| --- | --- | --- | --- | --- |
| **滑动窗口**（丢最旧） | ❌ 前缀每轮前移 → 整个 prompt 的 KV Cache 失效 | ❌ 永久遗忘 | 平坦 | 无声失忆：模型自信地编造被丢掉的内容 |
| **整段 LLM 压缩** | ❌ 每次压缩都重写摘要 → 前缀变化 | ⚠️ 有损转述，可能幻觉 | 平坦 | 昂贵、不确定，且毁掉了它本来想省的缓存 |
| **两级索引库**（本插件） | ✅ Tier-1 摘要只追加；Tier-2 库只在撞线压库时变化 | ✅ 原始轮次留在冷账本，可随时翻页 | 低（库名 + 紧凑标签） | 需要检索纪律 —— 因此内置严格接地规则 |

![KV Cache 前缀对比](docs/kv-cache-comparison.svg)

---

## 工作原理

![架构图](docs/architecture.svg)

### 两级目录（严禁搞反）

- **一级 Tier-1 —— 不可变单轮摘要。** 每轮由主模型在回复末尾通过 `<turn_index>` 标签自写
  （缺失时走确定性兜底提取器；溢出时被恢复的未结束轮次，其兜底摘要末尾带
  `(turn was interrupted before it finished)` 标记）。摘要的**第一个 token
  由代码硬写**，不是模型写的：本轮通过 `get_turn_raw` 回读过历史轮次时，摘要开头是
  `[回读: Turn 3, Turn 12]`。一旦冻结进常驻前缀，一级摘要**永不修改、不重排、不附加动态分值**。
- **二级 Tier-2 —— 库（无上级目录）。** 一个带库名的 Tier-1 区间编组：所有成员摘要原文无损保留，
  库名由回读次数最高的几条摘要确定性拼接而成（零 LLM 参与）。库只能**同级合并**，
  上面没有目录。常驻前缀里显示的就是库行：`lib_1-8 · turns 1-8 · <库名>`。

### 字节锁定前缀排布（摘要之前没有任何动态字段）

常驻 checkpoint 的固定顺序，摘要之前的任何内容都不随轮次变化：

```
<index_context_checkpoint>
<library_index>            ← Tier-2 库（仅撞线压库时才变化）
…
</library_index>
<immutable_turn_summaries> ← Tier-1 摘要，按 turn_id 升序，严格只追加
<turn_summary turn="1">…</turn_summary>
…
</immutable_turn_summaries>
<library_note>             ← 固定指引文本，永不变化
</library_note>
</index_context_checkpoint>
```

前缀里**没有** `archived turns: N`、没有 `range`、没有 `updated_at`、没有 `[weight N]`。
由此得到一条测试锁死的硬不变式：在一次冻结运行内，第 `k + 1` 批的不可变区**逐字节以第 `k` 批
开头**（`nextPrefix.startsWith(prevPrefix) === true`）。

### 机械涌现权重 —— 回读计数永不污染前缀

插件**刻意不做权重衰减，也不做平时重排**：

1. **写入时硬锚点。** 新的一级摘要以代码硬写的 `[回读: Turn X, …]` 开头，指明本轮回读过哪些历史轮次。
2. **后台静默计数。** 实际回读冷账本中某一轮（`get_turn_raw`）时，**只**在其磁盘元数据上累加
   `recall_count`。展开库只是目录查询，不会抬高任何单轮的计数。绝不回写旧摘要，绝不在常驻前缀里打印权重。
3. **只在撞线压库时生效。** 压库是零 LLM 的确定性合并：所有一级摘要原文保留，同级合并成
   **一个**二级库；库名按 `recall_count` 排序取最高回读的几条摘要拼接，同时把这些计数作为可忽略的
   pack 元数据（`[库内回读权重: …]`）写入日志快照。回读计数同样用于工具输出的排序
   （`open_library` 按回读次数从高到低列出）。

### 窗口轮换

- **`freeze`（默认）。** 热窗口原文区容量上限严格为 **`2n`** 轮（`n = hotWindowTurns`）。
  未满时只追加不改前缀；第 `2n` 轮跑完后一次性把最老的 `n` 轮冻结为一级摘要，最新 `n` 轮保持原文。
  此后每过 `n` 轮（`3n`、`4n` …）再冻结下一批 `n` 轮。
  前缀因此每 `n` 轮才变化一次 —— 这正是前缀 KV Cache 想要的。
- **`rolling`。** 每轮归档最旧一轮，窗口保持恒定。更省 Token，但前缀每轮都变 ——
  **必定导致 KV Cache 命中率大幅下降**。

### 撞线兜底（一锅端）

**没有任何百分比主动压力压缩。** 只有 provider 报 `CONTEXT_WINDOW_EXCEEDED` 或用户显式 `/compact`
才触发撞线：

0. **先把还在上下文里的内容全部入库。** 日志里存在但引擎从未 ingest 的轮次 —— 从未发出 `turn/end`
   的中断轮次，或插件挂载前就结束的轮次 —— 会先被重建并采纳，保证替换 checkpoint 不会悄悄毁掉它。
   只打开了 `turn/start` 却没记录内容的空轮次会跳过；被恢复的轮次标记 `partial`，兜底摘要末尾写明
   `(turn was interrupted before it finished)`。
1. **确定性压库。** 当前所有散落的一级摘要（若存在旧二级库则**同级合并**）全部合并成**一个**
   二级库；库名按磁盘 `recall_count` 排序生成，摘要原文不再经过 LLM 改写。
2. **原文转索引。** 撞线时仍在上下文中的全部热窗口轮次冻结为一级摘要，折叠进该库。
3. **替换。** 已归档的整段表面前缀（所有旧 checkpoint 节点 + 被折叠的轮次节点）被替换为**一个**合并后的 checkpoint，只携带合并后的库区。常规 freeze 批次仍然永不重写旧 checkpoint —— 只有撞线才会把过期节点折叠掉，因此 `open_library` 不会遇到已被合并掉的库 id。
4. **重试。** 因 provider 溢出触发时，让代理重试。
5. **溢出时的未结束轮次。** 报溢出时仍未结束的开放轮次由第 0–3 步覆盖：以 `partial` 采纳、
   冻结成一级摘要（其兜底摘要带 `(turn was interrupted before it finished)`），并折叠进库后再重试。

---

## 安装

```bash
# 从 GitHub 安装
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism#For-DSH

# 本地检出（开发用）
dsh plugin --profile web add link:D:\Index-Library-Context-Mechanism
```

包内声明了 `dsh.bundle.patch`，因此 `dsh plugin add` 会自动把它登记为 profile bundle。
它的 patch 层（`cordis.patch.yml`）做两件事：

```yaml
- id: compaction-basic
  disabled: true          # 停用官方破坏性压缩后端

- insert:
    - id: index-context
      name: dsh-plugin-index-context
```

官方 `/compact` 命令照常可用 —— 它调用 `ctx.compaction.compactNow()`，而该服务由本插件提供。

> **从 git 安装要多一步。** `github:` 安装会通过包的 `prepare` 脚本从源码构建，而 pnpm 默认阻止
> 构建脚本。若 `dsh plugin add` 失败，把 pnpm 打印的精确包名加到
> `$DSH_HOME/profiles/<name>/pnpm-workspace.yaml` 的 `allowBuilds` 下，再重跑命令。若是
> `link:` 安装一个你已经构建过的检出（`pnpm install && pnpm build`），则无需额外步骤。安装到 git 时**必须带 `#For-DSH`**：仓库默认分支 `main` 是通用引擎与适配层，不包含 dsh 插件入口；面向 dsh 的插件代码只存在于 `For-DSH` 分支。插件运行时还依赖随 dsh 发布的 `@deepseek-ai/dsh-session-store` 与 `@deepseek-ai/dsh-commands`，二者已声明在 `peerDependencies` 中，由 dsh profile 提供。

### 手工接线（不使用 bundle 机制时）

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-plugin-index-context"]
    }
  }
}
```

或直接写进 profile 自己的 `cordis.patch.yml`：

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: index-context
      name: dsh-plugin-index-context
      config:
        mode: freeze
        hotWindowTurns: 4
        indexMaxChars: 200
        strictGrounding: true
```

> profile 自己的 `cordis.patch.yml` 在 bundle 层**之后**应用。若它重新启用了 `compaction-basic`，
> 两个后端会争抢 `ctx.compaction` —— 请删掉那一行。

### 验证已生效

1. 启动 profile，让代理跑几轮对话；
2. `/compact` 应把历史折叠成一个带 `<library_index>` 行的 `<index_context_checkpoint>` 块，而不是
   LLM 撰写的摘要；
3. 追问一个旧轮次里的细节：代理应调用 `open_library` / `get_turn_raw`，而不是猜；
4. 工具列表里应出现 `open_library`、`get_turn_raw`、`read_archived_output`。

---

## 配置项

| 配置 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` 保持前缀字节稳定（`2n` 批量冻结：第 `2n` 轮跑完时冻结前 `n` 轮）；`rolling` 逐轮滑动（缓存命中率必定大幅下降） |
| `hotWindowTurns` | 整数 ≥ 1 | `4` | 保留原文的热窗口大小 `n`；`freeze` 模式下窗口上限 `2n` 轮，第 `2n` 轮跑完时一次性冻结最老 `n` 轮（之后每 `n` 轮一批） |
| `indexMaxChars` | 整数 ≥ 16 | `200` | 单条不可变 Tier-1 摘要的硬字符上限 |
| `strictGrounding` | 布尔 | `true` | 是否注入严格的「禁止脑补」接地规则 |
| `maxSessions` | 整数 ≥ 1 | `32` | 内存中最多保留的会话状态数；超出时淘汰最老的会话并把其紧凑快照写入磁盘 |

内部常量（不在插件 Config 中暴露）：DSH 兼容层工具输出落盘阈值 **2 KiB**（引擎选项
`toolOutputMaxBytes` 仍可覆盖）。运行时修改配置会让 Cordis 重新加载本插件（重新构造引擎与压缩后端），
不会重复注册工具或提示段。

---

## 模型可见的工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `open_library` | `library_id`（必填） | 展开指定 Tier-2 库内的全部 Tier-1 单轮摘要，按回读次数从高到低排序 |
| `get_turn_raw` | `turn_id`（必填）、`offset?`（上一页打印的续读行号） | 读取某一轮的冷账本原始记录；并累加该轮磁盘上的 `recall_count` |
| `read_archived_output` | `archive_id`（必填），可选 `offset` / `limit` / `keyword` | **DSH 兼容保护层** —— 分页读取已落盘的巨型工具输出 |

两个常驻工具严格对齐 v1.0.0 极简 Schema：各只有一个必填 id。`get_turn_raw` 额外接受可选的
`offset` 续读行号，其单页行数上限仍是内部安全值（120 行，最大 300）；
`read_archived_output` 暴露 `offset` / `limit` / `keyword`（`limit` 上限 300）。

**瞬态退场协议。** 瞬态读取结果在本轮连续推理期间完整保留（保缓存、不失忆）；跨轮时通过一次
`SurfaceOp` 替换把正文剥离为极简占位并维持 `tool_call` 配对，原始内容仍在 append-only 日志中。

### 系统提示

注入两段（`strictGrounding` 控制第一段）：

1. **Strict Grounding Rule** —— 不得猜测被遗忘的代码、路径、参数、命令、错误或输出；改用常驻
   库展开或读取原文；记录不存在就直说「没有记录」，不许编造。
2. **Turn Index Contract** —— 每次回复的**最末尾**必须输出且仅输出一个
   `<turn_index>…</turn_index>` 块（≤ `indexMaxChars` 字符），写明本轮主题、关键改动/结论，以及硬锚点
   （文件路径、核心函数/类名、报错码、最终结论）。该块是这一轮离开热窗口后的 Tier-1 摘要。

这些标签由插件自有的 message projection 从模型可见历史中隐藏，append-only 原日志不会被修改。

---

## 数据落盘位置

```
$DSH_HOME/plugins/index-context/archive/        # 或 ~/.dsh/plugins/index-context/archive/
├── .index/<archive_id>.json                    # 落盘工具输出的元数据
└── <session-segment>/
    ├── <archive_id>.txt                        # 原始工具输出（逐字节保留）
    └── index-session.json                      # 引擎状态快照（摘要、库、recall_count）
```

快照以 50 ms 去抖写入，并在卸载时 flush；重新挂载时惰性恢复，因此重启既不会重复 ingest 同一轮，
也不会丢回读计数。快照为紧凑 JSON（不含冗余 `transcript` 与可重算的 `frozenTag`）。内存中最多
保留 `maxSessions` 个会话状态，超出时淘汰最老的会话并先写盘；会话销毁（`session/disposed`）
时也会写盘并释放其内存状态。同一会话文件的写入被串行化并使用唯一临时文件名；
`readSessionSnapshot` 会等待在途写入，插件卸载时会等待所有排队写入完成。

---

## 开发

```bash
pnpm install
pnpm typecheck   # 对 src + tests 跑 tsc --noEmit
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json → lib/
```

CI（`.github/workflows/ci.yml`）在 Node 22 与 24 上跑类型检查、全量测试、构建，并对构建产物做
一次冒烟 import。

| 文件 | 守住的性质 |
| --- | --- |
| `tests/kv-cache.test.ts` | 第 `k + 1` 批不可变区**逐字节以第 `k` 批开头**；`2n` 冻结边界；前缀中无 `[weight`/动态字段 |
| `tests/weights.test.ts` | `get_turn_raw` 只涨磁盘 `recall_count`；`[回读: Turn N]` 锚点；`open_library` 按回读排序且不抬高计数；`[库内回读权重: …]` pack 元数据快照 |
| `tests/overflow.test.ts` | 无 80% 主动压缩；撞线全部压成一个库（旧库同级合并）；中断/漏采轮次先入库；零丢失 |
| `tests/transient.test.ts` | 回读结果下一轮折叠；超 2 KiB 工具输出落盘 |
| `tests/lifecycle.test.ts` | Cordis 挂载/卸载/热更新、无残留、快照持久化（会话销毁、串行写入）、极简工具 Schema |
| `tests/engine.test.ts` | 账本不可变、`2n` 冻结节奏、rolling、库、选项校验 |
| `tests/views.test.ts` | checkpoint 顺序（库在摘要之前）、无动态字段、标记转义、归档元数据安全 |
| `tests/summarizer.test.ts` | `<turn_index>` 提取、截断、`[回读]` 锚点、兜底 |
| `tests/tools-and-index.test.ts` | `<turn_index>` 解析与投影隐藏；2 KiB 归档与 `read_archived_output` 分页；`get_turn_raw` 错误路径 |

## 设计说明

- `src/core/` 是纯 TypeScript：不 import Cordis，也不 import 任何 dsh 运行时。可独立单测，
  可移植到别的 Harness。
- `src/plugin/` 是 Cordis 适配层：`name`、`inject`、`Config`、`apply(ctx)`。它在自己的 fiber 上
  实现 `ctx.compaction`（因此卸载即移除该服务），通过 `ctx.effect` 注册工具与系统提示段，用插件自有
  message projection 隐藏 `<turn_index>`，并拦截 `tools/post-execute`、`agent/pre-step`、
  `agent/request-error`、`session/event` 与 `session/disposed`。
- 表面折叠使用官方「影子价格」协议：`compaction/prune`（带 `shadowedRange` / `shadowedSeqs` /
  `shadowedTokenCount`）紧接一个带 `surfaceOp: { op: 'replace', … }` 与 `sourceEventSeqs` 的替换
  事件，因此 `ctx.tokenMeter` 的重放保持精确。
- `4241e75` 的行为完整保留：中断轮次与挂载前轮次在任何替换前先被采纳（零丢失），
  checkpoint 消息永远不会被当作 user 输入 ingest。

## 许可

Apache-2.0 © dsh-plugin-index-context authors —— 详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
