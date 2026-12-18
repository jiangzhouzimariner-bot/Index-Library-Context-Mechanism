# Index Library Context Mechanism

两级无损索引库 —— 用「不可变单轮摘要 + 二级库」替代破坏性的整段 LLM 压缩，保持前缀 KV Cache
字节锁定。宿主无关：引擎与适配层都是纯 TypeScript，不依赖任何 Harness。

每轮离开热窗口后成为 **一级不可变单轮摘要（Tier-1）**，严格追加在上一批之后，前缀 KV Cache
稳定命中；撞线兜底时，所有一级摘要结合磁盘上的 `recall_count` 压成 **一个二级库（Tier-2）**。
所有原始轮次留在冷账本里零丢失，通过三个瞬态检索工具按需回读。

Apache-2.0 · TypeScript · Node ≥ 20 · 零运行时依赖

> **dsh 插件：** 面向 DeepSeek Harness 的 Cordis 插件位于 `For-DSH` 分支。

> English version: [README.md](README.md)

---

## 架构适用性（请先读这一段）

完整形态依赖宿主 Harness 提供的两个原语：

1. **工具大输出自动截断落盘** —— 模型永远看不到完整的巨型输出；
2. **`ephemeral` 瞬态分页读取** —— 回读结果只在当前这一轮可见，下一轮立刻折叠成极简占位，
   因此「检索」不会永久抬高上下文。

如果宿主两者都没有，`src/adapter` 适配层会模拟这两点：

| 原语 | 适配层的模拟方式 | 残留差距 |
| --- | --- | --- |
| 工具大输出落盘 | `guardToolOutput` 把超过 **2 KiB**（可配置）的非检索工具输出写入磁盘，并返回带首尾预览的紧凑占位；`read_archived_output` 负责分页回读 | 占位仍带约 1.6 KiB 首尾预览，超大输出仍会占一点上下文 |
| `ephemeral` 瞬态回读 | `beforeStep` 返回 `fold-read` 指令，宿主应用后，`open_library` / `get_turn_raw` / `read_archived_output` 的结果在**下一轮**折叠成占位 | 完整一页会存活一轮，且模型可以重复读取 |

**结论：** 对于「普通对话 + 正常尺寸工具调用」的长会话表现良好。但若代理**频繁读取超大文件、
打印巨型日志、粘贴海量终端输出**，仍**可能几轮内撑爆上下文** —— 因为单轮就可能超过整个热窗口，
折叠还没来得及发生。

**撞上时的缓解手段：**

- 调小 `hotWindowTurns`（例如 `2`），让批次更早冻结；
- 调小 `indexMaxChars`，让摘要更便宜；
- 让单次工具输出保持小体积（分页读取、grep 类工具、`read_archived_output` 翻页），而不是整文件倾倒；
- 真的溢出时，`handleOverflow` 会把日志里仍在上下文的内容全部采纳并一次性压成一个库，返回
  `{ retry: true }`，是可恢复事件。

`src/core` 这一层**零 Harness / Cordis 依赖**，可以嵌入任何宿主。

---

## 为什么不直接「压缩」？

| 策略 | 跨轮前缀稳定性 | 细节保留 | 每轮 Token | 失效模式 |
| --- | --- | --- | --- | --- |
| **滑动窗口**（丢最旧） | ❌ 前缀每轮前移 → 整个 prompt 的 KV Cache 失效 | ❌ 永久遗忘 | 平坦 | 无声失忆：模型自信地编造被丢掉的内容 |
| **整段 LLM 压缩** | ❌ 每次压缩都重写摘要 → 前缀变化 | ⚠️ 有损转述，可能幻觉 | 平坦 | 昂贵、不确定，且毁掉了它本来想省的缓存 |
| **两级索引库**（本库） | ✅ Tier-1 摘要只追加；Tier-2 库只在撞线压库时变化 | ✅ 原始轮次留在冷账本，可随时翻页 | 低（库名 + 紧凑标签） | 需要检索纪律 —— 因此内置严格接地规则 |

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

本库**刻意不做权重衰减，也不做平时重排**：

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

**没有任何百分比主动压力压缩。** 只有宿主显式触发（上下文窗口溢出或手动压缩请求）才触发撞线：

0. **先把还在上下文里的内容全部入库。** 日志里存在但引擎从未 ingest 的轮次 —— 从未发出 `turn/end`
   的中断轮次，或库挂载前就结束的轮次 —— 会先被重建并采纳，保证替换 checkpoint 不会悄悄毁掉它。
   只打开了 `turn/start` 却没记录内容的空轮次会跳过；被恢复的轮次标记 `partial`，兜底摘要末尾写明
   `(turn was interrupted before it finished)`。
1. **确定性压库。** 当前所有散落的一级摘要（若存在旧二级库则**同级合并**）全部合并成**一个**
   二级库；库名按磁盘 `recall_count` 排序生成，摘要原文不再经过 LLM 改写。
2. **原文转索引。** 撞线时仍在上下文中的全部热窗口轮次冻结为一级摘要，折叠进该库。
3. **替换。** 已归档的整段表面前缀（所有旧 checkpoint 节点 + 被折叠的轮次节点）被替换为**一个**合并后的
   checkpoint，只携带合并后的库区（`replaceAllArchived: true`）。常规 freeze 批次仍然永不重写旧
   checkpoint —— 只有撞线才会把过期节点折叠掉，因此 `open_library` 不会遇到已被合并掉的库 id。
4. **重试。** 因溢出触发时结果带 `retry: true`，让宿主重试本次请求。
5. **溢出时的未结束轮次。** 报溢出时仍未结束的开放轮次由第 0–3 步覆盖：以 `partial` 采纳、
   冻结成一级摘要（其兜底摘要带 `(turn was interrupted before it finished)`），并折叠进库后再重试。

---

## 使用方式

### 核心引擎

`src/core` 是纯 TypeScript：`IndexContextEngine` 负责每会话的状态机，`ToolOutputArchive`
负责把大工具输出与会话快照落盘，`renderIndexContextPrompt` / `views` 生成模型可见文本。

```ts
import { IndexContextEngine } from 'index-library-context/core'

const engine = new IndexContextEngine({ mode: 'freeze', hotWindowTurns: 4, indexMaxChars: 200 })
engine.ingestTurn('session-1', rawTurnRecord)     // 冷账本 + 自动冻结策略
engine.renderCheckpoint('session-1')              // 字节锁定 checkpoint 文本
engine.openLibrary('session-1', { libraryId })    // 展开 Tier-2 库
engine.getTurnRaw('session-1', 3, { offset: 1 })  // 无损原文读取（累加 recall_count）
engine.packLibrary('session-1')                   // 撞线压成一个库
```

### 通用适配层

`src/adapter` 通过一套极小的归一化契约把核心接入任意宿主。`IndexContextRuntime` 持有一个引擎，
不直接触碰宿主表面，而是返回**表面指令（SurfaceInstruction）**：

| 方法 | 作用 |
| --- | --- |
| `ingestEvent(sessionId, event)` | 喂入归一化的 `turn/start`、`user/message`、`tool/call`、`tool/result`、`assistant/message`、`turn/end`；`turn/end` 摄取原文并应用窗口轮换 |
| `guardToolOutput(sessionId, { toolName, callId, text })` | 把超大工具输出落盘并返回紧凑占位 |
| `beforeStep(sessionId, { turn, readResults? })` | 折叠历史的瞬态回读结果，并投影待处理的冻结批次 |
| `handleOverflow(sessionId, logEvents?)` | 采纳遗漏/中断轮次，全部压成一个库，返回 `{ retry, checkpoint }` |
| `compactNow(sessionId, logEvents?)` | 显式手动压库（例如 `/compact`） |
| `flushPending(sessionId)` | 待冻结批次的只追加 checkpoint |
| `tools()` | 三个宿主无关检索工具定义（JSON Schema 参数 + `execute`） |
| `systemPromptText()` | 接地规则 + `<turn_index>` 契约 |
| `flushSession` / `disposeSession` / `unload()` | 快照持久化与内存清理 |

宿主只需把两类指令应用到自己的模型可见表面：

- `{ kind: 'checkpoint', reason, text, turnIds, replaceAllArchived }` —— 用一个 checkpoint 消息替换
  `turnIds` 对应的表面节点；`replaceAllArchived` 为真（撞线）时连同所有旧 checkpoint 节点一起折叠，
  为假时是只追加的常规冻结批。
- `{ kind: 'fold-read', turnId, callId, toolName, text }` —— 把更早一轮的瞬态回读工具结果替换成
  紧凑占位，保持 `tool_call` 配对。

宿主保持 append-only 原始日志不动，并自行从模型可见投影中隐藏 `<turn_index>` 块
（`core` 导出了 `stripTurnIndexTags`）。

### 配置

`IndexContextRuntimeConfig`（全部可选）：

| 配置 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` 保持前缀字节稳定（`2n` 批量冻结：第 `2n` 轮跑完时冻结前 `n` 轮）；`rolling` 逐轮滑动（缓存命中率必定大幅下降） |
| `hotWindowTurns` | 整数 ≥ 1 | `4` | 保留原文的热窗口大小 `n`；`freeze` 模式下窗口上限 `2n` 轮，第 `2n` 轮跑完时一次性冻结最老 `n` 轮（之后每 `n` 轮一批） |
| `indexMaxChars` | 整数 ≥ 16 | `200` | 单条不可变 Tier-1 摘要的硬字符上限 |
| `strictGrounding` | 布尔 | `true` | 是否注入严格的「禁止脑补」接地规则 |
| `maxSessions` | 整数 ≥ 1 | `32` | 内存中最多保留的会话状态数；超出时淘汰最老的会话并把其紧凑快照写入磁盘 |
| `toolOutputMaxBytes` | 整数 ≥ 256 | `2048` | 超过该 UTF-8 字节数的工具输出落盘 |
| `dataDir` | 路径 | `$INDEX_CONTEXT_HOME` 或 `~/.index-context` | 归档与会话快照根目录 |
| `persistDebounceMs` | 数字 ≥ 0 | `50` | 会话快照写入去抖（毫秒） |

### 模型可见的工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `open_library` | `library_id`（必填） | 展开指定 Tier-2 库内的全部 Tier-1 单轮摘要，按回读次数从高到低排序 |
| `get_turn_raw` | `turn_id`（必填）、`offset?`（上一页打印的续读行号） | 读取某一轮的冷账本原始记录；并累加该轮磁盘上的 `recall_count` |
| `read_archived_output` | `archive_id`（必填），可选 `offset` / `limit` / `keyword` | 分页读取已落盘的巨型工具输出 |

两个常驻工具严格对齐 v1.0.0 极简 Schema：各只有一个必填 id。`get_turn_raw` 额外接受可选的
`offset` 续读行号，其单页行数上限仍是内部安全值（120 行，最大 300）；
`read_archived_output` 暴露 `offset` / `limit` / `keyword`（`limit` 上限 300）。

**瞬态退场协议。** 瞬态读取结果在本轮连续推理期间完整保留（保缓存、不失忆）；跨轮时把正文剥离为
极简占位并维持 `tool_call` 配对，原始内容仍在 append-only 日志中。

### 系统提示

注入两段（`strictGrounding` 控制第一段）：

1. **Strict Grounding Rule** —— 不得猜测被遗忘的代码、路径、参数、命令、错误或输出；改用常驻
   库展开或读取原文；记录不存在就直说「没有记录」，不许编造。
2. **Turn Index Contract** —— 每次回复的**最末尾**必须输出且仅输出一个
   `<turn_index>…</turn_index>` 块（≤ `indexMaxChars` 字符），写明本轮主题、关键改动/结论，以及硬锚点
   （文件路径、核心函数/类名、报错码、最终结论）。该块是这一轮离开热窗口后的 Tier-1 摘要。

---

## 数据落盘位置

```
$INDEX_CONTEXT_HOME/archive/                    # 或 ~/.index-context/archive/
├── .index/<archive_id>.json                    # 落盘工具输出的元数据
└── <session-segment>/
    ├── <archive_id>.txt                        # 原始工具输出（逐字节保留）
    └── index-session.json                      # 引擎状态快照（摘要、库、recall_count）
```

快照以 50 ms 去抖写入，并在卸载时 flush；挂载时惰性恢复，因此重启既不会重复 ingest 同一轮，
也不会丢回读计数。快照为紧凑 JSON（不含冗余 `transcript` 与可重算的 `frozenTag`）。内存中最多
保留 `maxSessions` 个会话状态，超出时淘汰最老的会话并先写盘；会话销毁（`disposeSession`）
时也会写盘并释放其内存状态。同一会话文件的写入被串行化并使用唯一临时文件名；
`readSessionSnapshot` 会等待在途写入，`unload()` 会等待所有排队写入完成。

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
| `tests/engine.test.ts` | 账本不可变、`2n` 冻结节奏、rolling、库、回读计数、快照、选项校验 |
| `tests/views.test.ts` | checkpoint 顺序（库在摘要之前）、无动态字段、标记转义、归档元数据安全 |
| `tests/summarizer.test.ts` | `<turn_index>` 提取、截断、`[回读]` 锚点、兜底 |
| `tests/adapter.test.ts` | 宿主无关运行时：轮次摄取、冻结批次 checkpoint、溢出/手动压库、工具输出保护、瞬态回读折叠、工具执行、快照持久化 |

## 设计说明

- `src/core/` 是纯 TypeScript：不 import Cordis，也不 import 任何 Harness 运行时。可独立单测，
  可移植到任何宿主。
- `src/adapter/` 是宿主无关适配层：归一化事件词汇、`IndexContextRuntime` 状态机，以及
  `SurfaceInstruction`。宿主适配只需把事件映射进来，并把返回的指令应用到自己的表面。
- 面向 dsh 的 Cordis 插件（压缩服务、系统提示段、message projection、`tools/post-execute` 拦截、
  溢出恢复监听）位于 `For-DSH` 分支。

## 许可

Apache-2.0 © dsh-plugin-index-context authors —— 详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
