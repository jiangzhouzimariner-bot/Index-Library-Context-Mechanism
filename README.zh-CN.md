# dsh-plugin-index-context

面向 **DeepSeek Harness (dsh)** 的两级索引上下文插件 —— 用「不可变单轮摘要 + 冷账本」替代
破坏性的整段 LLM 压缩，让 prompt 前缀对 KV Cache 保持字节级稳定，同时**一个字节都不丢**。

`dsh plugin add` · MIT · Cordis 插件 · GitHub topic `dsh-plugin`

> English main version: [README.md](README.md)

---

## ⚠️ 架构适用性声明（请先读这一段）

**这套机制原本不是为 dsh 设计的。** 它的完整形态依赖 Harness 提供的两个原语：

1. **工具大输出自动截断落盘** —— 模型永远看不到完整的巨型输出；
2. **`ephemeral` 瞬态分页读取** —— 回读结果只在当前这一轮可见，下一轮立刻折叠成极简占位，
   因此「检索」不会永久抬高上下文。

**dsh 默认的工具层这两点都没有。** 本插件在公开 API 允许的范围内尽量模拟：

| 原语 | 本插件的模拟方式 | 残留差距 |
| --- | --- | --- |
| 工具大输出落盘 | 通过 `tools/post-execute` waterfall 拦截：超过 **2 KiB** 的输出写入磁盘，回给模型一个带首尾预览的紧凑占位（含 `archive_id`） | 占位仍带几 KiB 预览，超大输出仍会占一点上下文 |
| `ephemeral` 瞬态回读 | `open_library` / `get_turn_raw` / `read_archived_output` 的结果在**下一轮**被折叠成占位（加权记录保留） | 完整一页会存活一轮，且模型可以重复读取 |

**结论：** 对于「普通对话 + 正常尺寸工具调用」的长会话，本机制表现良好。但若代理**频繁读取超大文件、
打印巨型日志、粘贴海量终端输出**，仍**可能几轮内撑爆上下文** —— 因为单轮就可能超过整个热窗口，
折叠还没来得及发生。

**撞上这种情况时的缓解手段：**

- 调小 `hotWindowTurns`（例如 `2`），让批次更早冻结；
- 调小 `indexMaxChars`，让 checkpoint 更便宜；
- 让单次工具输出保持小体积（用 `offset`/`limit` 分页、用检索型工具、用 `read_archived_output`
  翻页），而不是整文件倾倒；
- 真的溢出时，插件的 `agent/request-error` 兜底会**一锅端**归档并让代理重试，是可恢复事件，
  不是死会话。

若需要原始行为，请把 `src/core` 移植到同时具备上述两个原语的 Harness —— 这一层**零 Cordis / dsh
运行时依赖**。

---

## 为什么不直接「压缩」？

三种策略，如实对比：

| 策略 | 跨轮前缀稳定性 | 细节保留 | 每轮 Token | 失效模式 |
| --- | --- | --- | --- | --- |
| **滑动窗口**（丢最旧） | ❌ 前缀每轮前移 → 整个 prompt 的 KV Cache 失效 | ❌ 永久遗忘 | 平坦 | 无声失忆：模型自信地编造被丢掉的内容 |
| **整段 LLM 压缩** | ❌ 每次压缩都重写摘要 → 前缀变化 | ⚠️ 有损转述，可能幻觉 | 平坦 | 昂贵、不确定，且毁掉了它本来想省的缓存 |
| **两级索引库**（本插件） | ✅ 已冻结的 checkpoint 批次**永不重写**，只在其后追加 | ✅ 原始轮次留在冷账本，可随时翻页 | 低（目录 + 紧凑标签） | 需要检索纪律 —— 因此内置严格接地规则 |

![KV Cache 前缀对比](docs/kv-cache-comparison.svg)

关键性质：一个批次归档后，它的 checkpoint 消息**永远字节一致**。于是 prompt 前缀稳定不变，
只有尾部增长 —— 这正是前缀 KV Cache 想要的样子。

---

## 工作原理

![架构图](docs/architecture.svg)

```
                          ┌───────────────────────────────────────────────┐
   每个结束的轮次 ────────▶│  冷账本（append-only，零丢失）                 │
   (turn/end)             │  原始 user / assistant / tool-call / tool-result│
   每个仍在上下文  ──────▶│  （替换表面前先从日志补采，含被中断的轮次）     │
   里的中断轮次           └───────────────┬───────────────────────────────┘
                                          │ 由模型自撰的 <turn_index> 块
                                          │ 确定性提取单轮摘要
                                          ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Tier-2  不可变单轮摘要   <turn_summary turn="7">…</turn_summary>             │
   │         weight (1..5) · readCount · idleTurns   —— 冻结后永不重写             │
   └───────────────────────────────┬──────────────────────────────────────────────┘
                                   │ 每 5 轮组成一个 volume
                                   ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Tier-1  一级总目录（极低 Token）                                              │
   │   v1 · turns 1-5  · topic: …                                                 │
   │     [weight 3] turn 4: …                                                     │
   │   v2 · turns 6-10 · topic: …                                                 │
   └───────────────────────────────┬──────────────────────────────────────────────┘
                                   │ compaction/prune + surfaceOp replace
                                   ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ 模型可见上下文                                                                │
   │  [系统提示] [checkpoint C1] [checkpoint C2] [ …… 热窗口轮次原文 …… ]         │
   └───────────────────────────────▲──────────────────────────────────────────────┘
                                   │  open_library / get_turn_raw  （权重 +1）
                                   └──────────────────────────────────────────────
```

### 它拒绝打破的铁律

- **零丢失。** 归档从不删除任何东西。原始轮次记录、每次工具调用、每个工具结果、每个落盘工具输出，
  永远可读。这一条对**没跑完的轮次同样成立**：任何表面前缀被替换之前，日志里仍存在的每一轮都会
  先被收进冷账本，因此被中断的轮次是被索引，而不是被覆盖。
- **已冻结的摘要就是冻结的。** 单轮摘要在 ingest 时生成一次，之后永不重写 —— 重新归档不重写、
  降权不重写、回读也不重写。这正是前缀字节稳定的来源。
- **只追加 checkpoint。** 每个归档批次**新增**一个 checkpoint 节点，只包含本批的
  `<turn_summary>` 标签；旧 checkpoint 的序列号与字节保持不变。
- **权重纯机械。** 全程不让 LLM 判断重要性：
  - **升权** —— 检索回读（`get_turn_raw`，或 `open_library` 命中 `turn_range`/`keyword`）会让
    `readCount` 与 `weight` +1（上限 5），并清零 `idleTurns`；
  - **降权** —— 空闲 2 轮之后，每再过一轮 `weight` −1，直到 0；沉底的轮次退出 Tier-1 高亮，
    但仍可被完整检索。
- **一切都在轮次内完成。** 表面替换只在打开的轮次内发出，且只作用于「工具配对平衡」的区间，
  因此重放日志永远不会产生损坏的 surface。

### 归档节奏

- `freeze`（默认）—— 热窗口增长到 `hotWindowTurns`，随后整个累积批次一次性冻结，只保留最新一轮
  原文。每批一个 checkpoint，前缀极少变化。
- `rolling` —— 每轮归档最旧一轮，热窗口保持恒定。更省 Token，但前缀每轮都变，基本放弃前缀缓存。

### 撞线一锅端

当上下文压力超过窗口的 80 %、或 provider 报 `CONTEXT_WINDOW_EXCEEDED`、或用户执行 `/compact`：

0. **当前上下文里的内容先全部入库。** 归档前会从日志重建所有「引擎尚未入库」的轮次，因此
   被中断的轮次（provider 溢出、取消、崩溃 —— 它从未发出 `turn/end`，也就从未走实时采集路径）
   会被逐字恢复进冷账本，而不是被 checkpoint 覆盖掉。只打开了 `turn/start` 却没记录任何内容的
   空轮次会跳过：它不占上下文；
1. 除最近 `overflowKeepTurns` 轮（默认 `0`）外，**全部热窗口轮次一次性归档**；
2. 已归档的表面前缀被替换为**单个**新 checkpoint；
3. Tier-1 目录与 Tier-2 摘要刷新；
4. 若因 provider 溢出触发，则让代理**重试**。

两处实际很关键的细化：

- **进行中的压力压缩**（步边界、80 %）**不会**归档仍在跑的那一轮 —— 它还会继续追加内容，
  因此保持原文；只有 **provider 溢出** 或显式 `/compact` 才会把它放弃进索引；
- 被恢复的轮次带 `partial` 标记，兜底摘要会写明 `(turn was interrupted before it finished)`，
  模型不会把半途而废的轮次误读成已完成的结果。

---

## 安装

```bash
# 从 GitHub 安装
dsh plugin --profile web add github:<owner>/dsh-plugin-index-context

# 本地检出（开发用）
dsh plugin --profile web add link:D:\dsh-plugin-index-context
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
> 构建脚本。若 `dsh plugin add` 失败，把 pnpm 打印的那个精确包名加到
> `$DSH_HOME/profiles/<name>/pnpm-workspace.yaml` 的 `allowBuilds` 下，再重跑命令。若是
> `link:` 安装一个你已经构建过的检出（`pnpm install && pnpm build`），则无需额外步骤。

### 手工接线（不使用 bundle 机制时）

在 profile manifest 中追加 bundle：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-plugin-index-context"]
    }
  }
}
```

或者直接写进 profile 自己的 `cordis.patch.yml`：

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: index-context
      name: dsh-plugin-index-context
      config:
        mode: freeze
        hotWindowTurns: 4
        overflowKeepTurns: 0
        indexMaxChars: 200
        strictGrounding: true
```

> profile 自己的 `cordis.patch.yml` 在 bundle 层**之后**应用。若它重新启用了 `compaction-basic`，
> 两个后端会争抢 `ctx.compaction` —— 请删掉那一行。

### 验证已生效

1. 启动 profile，让代理跑几轮对话；
2. `/compact` 应把历史折叠成一个 `<index_context_checkpoint>` 块，而不是 LLM 撰写的摘要；
3. 追问一个旧轮次里的细节：代理应调用 `open_library` / `get_turn_raw`，而不是猜；
4. 工具列表里应出现 `open_library`、`get_turn_raw`、`read_archived_output`。

---

## 配置项

| 配置 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | 批量冻结节奏（缓存友好）或逐轮滑动节奏（Token 平坦） |
| `hotWindowTurns` | 整数 ≥ 0 | `4` | 保留原文的热窗口轮数；`freeze` 模式下同时是批量阈值。`0` 关闭自动归档 |
| `overflowKeepTurns` | 整数 ≥ 0 | `0` | 压力压缩 / `/compact` 时仍保留原文的最新轮数 |
| `indexMaxChars` | 整数 ≥ 16 | `200` | 单条不可变轮次摘要的硬字符上限 |
| `strictGrounding` | 布尔 | `true` | 是否注入不可协商的「禁止脑补」接地规则 |

内部常量（有意不暴露）：工具输出落盘阈值 **2 KiB**、降权宽限 **2** 轮、权重上限 **5**、
每卷 **5** 轮、压力阈值 **80 %**。

运行时修改配置会通过 Cordis `fiber.update` 就地重建压缩后端，不会重复注册工具或提示段。

---

## 模型可见的工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `open_library` | `keyword?`、`turn_range?`（`"3"`、`"2-6"`、`"2..6"`） | 展示 Tier-1 目录与匹配的 Tier-2 不可变摘要 |
| `get_turn_raw` | `turn_id`（必填）、`offset?`（1-based 行号）、`limit?`（≤ 300） | 分页读取某一轮的冷账本原始记录；**并提升该轮权重** |
| `read_archived_output` | `archive_id`（必填）、`offset?`、`limit?`、`keyword?` | 分页读取已落盘的巨型工具输出 |

三者都是瞬态的：结果会在**下一轮**被折叠成紧凑占位，因此检索不会永久抬高上下文；加权记录在折叠后
依然保留。

### 系统提示

注入两段（`strictGrounding` 控制第一段）：

1. **Strict Grounding Rule** —— 不得猜测被遗忘的代码、路径、参数、命令、错误或输出；改用冷账本
   回读；记录不存在就直说「没有记录」，不许编造。
2. **Turn Index Contract** —— 每次回复的**最末尾**必须输出且仅输出一个
   `<turn_index>…</turn_index>` 块（≤ `indexMaxChars` 字符），写明本轮主题、关键改动/结论，以及
   重要文件、参数、命令或错误。该块是这一轮离开热窗口后唯一留存的细节；缺失时退化为质量更低的
   确定性兜底摘要。

这些标签由插件自有的 message projection 从模型可见历史中隐藏，append-only 原日志不会被修改。

---

## 数据落盘位置

```
$DSH_HOME/plugins/index-context/archive/        # 或 ~/.dsh/plugins/index-context/archive/
├── .index/<archive_id>.json                    # 落盘工具输出的元数据
└── <session-segment>/
    ├── <archive_id>.txt                        # 原始工具输出（逐字节保留）
    └── index-session.json                      # 引擎状态快照（权重、摘要）
```

快照以 50 ms 去抖写入，并在卸载时 flush；重新挂载时惰性恢复，因此重启既不会重复 ingest 同一轮，
也不会丢权重。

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

测试覆盖的都是真正要守的性质：

| 文件 | 守住的性质 |
| --- | --- |
| `tests/kv-cache.test.ts` | 已冻结 checkpoint 的前缀在后续批次中**字节一致** |
| `tests/weights.test.ts` | 回读升权（有上限）、空闲降权到 0 |
| `tests/overflow.test.ts` | 溢出/`/compact` 一锅端、连续触发、零丢失、`overflowKeepTurns`、被中断/漏采的轮次在替换前先入库 |
| `tests/transient.test.ts` | 回读结果下一轮折叠；超阈值工具输出落盘 |
| `tests/lifecycle.test.ts` | Cordis 挂载/卸载/热更新、无残留、快照持久化、配置 Schema |
| `tests/engine.test.ts` | 账本不可变、批量选择、目录分组、选项校验 |
| `tests/views.test.ts` | checkpoint/目录/占位渲染与标记转义 |
| `tests/summarizer.test.ts` | `<turn_index>` 提取、截断、关键词抽取、兜底 |
| `tests/tools-and-index.test.ts` | 三个工具经真实工具注册表的端到端行为 |

## 设计说明

- `src/core/` 是纯 TypeScript：不 import Cordis，也不 import 任何 dsh 运行时。可独立单测，
  可移植到别的 Harness。
- `src/plugin/` 是 Cordis 适配层：`name`、`inject`、`Config`、`apply(ctx)`。它在自己的 fiber 上
  实现 `ctx.compaction`（因此卸载即移除该服务），通过 `ctx.effect` 注册工具与系统提示段，并拦截
  `tools/post-execute`、`agent/pre-step`、`agent/request-error` 与 `session/event`。
- 表面折叠使用官方「影子价格」协议：`compaction/prune`（带 `shadowedRange` / `shadowedSeqs` /
  `shadowedTokenCount`）紧接一个带 `surfaceOp: { op: 'replace', … }` 与 `sourceEventSeqs` 的替换
  事件，因此 `ctx.tokenMeter` 的重放保持精确。

## 许可

MIT © dsh-plugin-index-context authors
