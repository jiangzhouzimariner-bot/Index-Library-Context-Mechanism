# Index-Library-Context-Mechanism

面向 **DeepSeek Harness (dsh)** 的两级无损索引库插件 —— 用「不可变单轮摘要 + 二级库」这两级目录
替代破坏性的整段 LLM 压缩。每轮离开热窗口后成为 **一级不可变单轮摘要（Tier-1）**，由独立的总结模型
基于该轮完整模型上下文生成，严格追加在上一批之后，前缀 KV Cache 稳定命中；撞线兜底时，早先的一级摘要
结合磁盘上的 `recall_count` 压成 **一个二级库（Tier-2）**，被中断的开放轮次则把它的 Tier-1 摘要保留在
常驻 checkpoint 里。所有原始轮次留在冷账本里零丢失，通过 `open_library` / `get_turn_raw` 两个瞬态检索工具
按需回读；工具的大输出优先交给 DSH 原生截断、分页与 spill，只有非原生工具才走一层很薄的按需兜底。

`dsh plugin add` · Apache-2.0 · Cordis 插件 · GitHub topic `dsh-plugin`

---

## ⚠️ 架构适用性声明（请先读这一段）

**这套机制原本不是为 dsh 设计的。** 它的完整形态依赖 Harness 提供的两个原语：

1. **工具大输出自动截断落盘** —— 模型永远看不到完整的巨型输出；
2. **`ephemeral` 瞬态分页读取** —— 回读结果只在当前这一轮可见，下一轮立刻折叠成极简占位，
   因此「检索」不会永久抬高上下文。

**For-DSH 的适配立场：DSH 原生优先 + 非原生工具按需兜底。** 这是针对热门 harness 提供更适合的适配方案，
不再用插件层的统一小阈值去覆盖 DSH 原生工具自己的更大限制。DSH 0.3.0-rc.3 的原生工具已经自带部分
输出管理能力，以下默认值均按其 `node_modules` 源码核对：

| 原生能力 | 实际实现与默认值 | 路径 / 提示规则 |
| --- | --- | --- |
| `bash` / `pwsh` | `dsh-bash-local` 默认 `maxOutputBytes = 64e3`（每流约 64 kB，内存只保留有界尾部）；超过后把完整流写入 spill，`maxSpillBytes` 默认 `64 * 1024 * 1024`（每流 64 MiB，超出上限则不再保留 spill） | OS 临时目录下私有 `dsh-subprocess-*` 根，文件名形如 `dsh-subprocess-<pid>-<计数>-<随机>-<流标签>.log`（流标签为 stdout 或 stderr）；结果尾部附 `[output truncated; full output: <路径>]`，后台任务丢失内存输出时也给 spill 路径 |
| `read` | `dsh-tool-fs` 默认 `readLimit = 2000` 行、`readMaxBytes = 50 * 1024`（50 KiB）、`readMaxLineLength = 2000` 字符、`readStreamMinSize = 10 MiB`；原生支持 `offset` / `limit` 行窗口 | 撞到单次字节上限时在结果末尾打印 `(Output capped. Showing lines a-b. Use offset=c to continue.)`；同一路径可继续翻页 |
| `web_fetch` | `dsh-tool-web` 的渲染输出由 `fetchMaxOutputChars` 封顶，默认 `200000` 字符；抓取提供方自身的正文上限更低，超限时结果带 `truncated` | 截断由 web 工具自己完成，不经插件落盘 |
| 其他原生有界工具 | `grep` / `glob`（fs-search）、`job_output`（有界环 + spill 路径）、`terminal_read`、会话检索等各自限制或分页输出 | 它们的结果都由原生工具自己负责 |
| 原生通用 spill 策略 | `dsh-base` 默认同时挂载 `dsh-spill-local` 与 `dsh-spill-policy`，超过 token 预算的任意工具结果由 DSH 自己写成「预览 + 原生路径」 | `spill-policy` 默认 `maxInlineTokens: 12500`；本地后端写入 OS 临时目录下私有 `dsh-spill-*` 根、`session-<sha256(sessionId) 前 12 位>/<随机>-<安全化文件名>`，返回 `Use read with offset/limit, or grep this path to search within it.` |

本插件据此只保留两层职责：

| 原语 | For-DSH 的处理方式 | 说明 |
| --- | --- | --- |
| 原生工具输出 | `tools/post-execute` **原样放行** `bash`、`pwsh`、`read`、`read_image`、`web_fetch`、`web_search`、`grep`、`glob`、`job_output`、`terminal_read`、`run_code` 与会话检索工具；不覆盖其尾部、上限或原生 spill 路径 | 模型看到原始原生结果，并按原生提示用 `read` 的 `offset` / `limit` 回读 |
| 非原生工具输出 | 只对没有原生输出管理能力的自定义 / MCP 工具做**可选、可配置的薄兜底**：本机文本结果超过 `fallbackOutputMaxBytes`（默认 `65536` 字节，即 64 KiB）时，完整写入 spill 文件，模型只看到文件路径与首尾预览 | 挂载了 DSH `ctx.spillStore` 时优先调用原生 `saveText()`；否则写到插件私有 spill 目录。占位不使用 `archive_id`，也**没有**插件自定义读取工具，模型直接用 DSH 原生 `read` 按 `offset` / `limit` 回读；写入失败则保持原文 |
| `ephemeral` 瞬态回读 | 只折叠插件自己的 `open_library` / `get_turn_raw` 两个检索工具：结果在**下一轮** pre-step 折叠成占位 | 不替换任何原生工具的结果 |

**结论：** 对于「普通对话 + 正常尺寸工具调用」的长会话，本机制表现良好。但原生工具的上限并不是「无限小」——
`bash` 每流仍可能在内存中保留约 64 kB 尾部，`read` 单次仍可能返回约 50 KiB，巨型输出本身也仍要先由工具写盘。
若代理**频繁读取超大文件、打印巨型日志、粘贴海量终端输出**，单轮仍可能推高上下文甚至撑爆窗口；插件不再用
统一小阈值截断原生结果来掩盖这一点。

在这种负载下 **轮换预备压缩路径根本走不到**：provider 溢出会在轮内触发，`agent/request-error` 处理会把
未结束的轮次采纳、把更早的轮次压成一个库、保留被中断轮次的 Tier-1 摘要、用单个 checkpoint 替换前缀
并返回 `retry`。会话因此不丢数据、能继续跑，但这一轮被拆到多个上下文窗口里完成。轮换预备压缩批次只有在
`2n` 轮能放进窗口时才会发生（见下面的[场景对比](#场景对比--轻对话--对话--常规开发--极限)）。

**撞上时的缓解手段：**

- 调小 `hotWindowTurns`，让 `2n` 轮能放进窗口（例如对很大的开发轮次用 `1`–`2`）；
- 调小 `indexMaxChars`，让摘要更便宜；
- 让单次工具输出保持小体积（原生 `read` 的 `offset` / `limit` 分页、`grep` / `glob` 定位、按原生 spill 路径分段回读），而不是整文件倾倒；
- 如确有非原生大输出工具，按需调整 `fallbackOutputMaxBytes`，或用 `fallbackOutputEnabled: false` 完全关闭兜底；
- 真的溢出时，provider-error 处理会把日志里仍在上下文的内容全部采纳，把更早的轮次压成一个库并保留
  被中断轮次的 Tier-1 摘要，返回 `retry`，是可恢复事件。

`src/core` 这一层**零 Cordis / dsh 运行时依赖**，保持 host-agnostic 并与通用 `main` 分支保持 core parity。
核心为通用宿主保留的旧工具输出归档 API（含 `toolOutputMaxBytes` 等）仅作向后兼容，DSH 适配器不调用它们；
For-DSH 原生优先策略全部在 `src/plugin` 适配层、配置、测试与本 README 中实现。

---

## 为什么不直接「压缩」？

| 策略 | 跨轮前缀稳定性 | 细节保留 | 每轮 Token | 失效模式 |
| --- | --- | --- | --- | --- |
| **滑动窗口**（丢最旧） | ❌ 前缀每轮前移 → 整个 prompt 的 KV Cache 失效 | ❌ 永久遗忘 | 平坦 | 无声失忆：模型自信地编造被丢掉的内容 |
| **整段 LLM 压缩** | ❌ 每次压缩都重写摘要 → 前缀变化 | ⚠️ 有损转述，可能幻觉 | 平坦 | 昂贵、不确定，且毁掉了它本来想省的缓存 |
| **两级索引库**（本插件） | ✅ Tier-1 摘要只追加；Tier-2 库只在撞线压库时变化 | ✅ 原始轮次留在冷账本，可随时翻页 | 低（库名 + 紧凑标签） | 需要检索纪律 —— 因此内置严格接地规则 |

![KV Cache 前缀对比](docs/kv-cache-comparison.svg)

---

## 场景对比 —— 轻对话 / 对话 / 常规开发 / 极限

下面的数字来自同一固定配置下的机制分析模型。对比有两个维度：**每个情景内，本插件 vs 传统 LLM
压缩**；以及**同一机制在四个情景之间的内部对比** —— 四张表使用完全相同的行，横向读就是跨情景对比。

### 模型与负载

- 上下文上限 **1,000,000 tokens**；工具定义 **20,000 tokens**（常驻前缀），轻对话情景为
  **1,000 tokens**。
- **轻对话与对话都按每轮一次请求建模** —— 100 轮 = 100 次请求 —— 因为它们都没有按步的工具调用循环。
  **常规开发与极限仍是 100 轮 × 100 步** = 10,000 次请求，每步一次请求。
- **轮换预备压缩（`mode: freeze`），`hotWindowTurns: 4`**（热窗口容量 `2n = 8` 轮，第 8 轮结束
  首次预备压缩），**`indexMaxChars: 200`**。
- **场景口径说明：** 下面的表是固定配置下的**机制分析模型**，沿用统一工具输出负载与折叠占位的简化假设，
  只用于比较两级索引库与传统整段 LLM 压缩的 token / 缓存走势；它**不是** DSH 0.3.0-rc.3 原生工具上限的
  实测，也不表示本插件会统一截断工具输出。工具可见负载按既定 token 数计，落盘读取的折叠占位约 0.4k tokens。
- 每轮内容按进入上下文的可见 token 计；模型输出留在上下文里。插件检索回读（`open_library` /
  `get_turn_raw`）是**瞬态**的：在发起它的那一轮可见，到下一轮 pre-step
  折叠成紧凑占位。按步建模的两个情景里，这次折叠均匀分散在该轮 100 步中；轻对话与对话里则落在
  下一轮的唯一一次请求上。「净增」是折叠后每轮的上下文增长。
- 前缀缓存命中 = 与上一次请求 prompt 的最长公共前缀（理想前缀缓存）。等效计费按缓存命中
  0.1× 正常输入价、忽略输出计价；被拒绝的溢出请求不计费；撞线 checkpoint ≈ 0.4k tokens，
  预备压缩批次 checkpoint ≈ 0.6k tokens。
- 传统**常规 LLM 压缩**在溢出时把历史压成 5k-token 摘要（摘要调用本身约消耗一次未缓存的 1M 输入
  + 摘要输出）；**无压缩全量上下文**在第一次溢出时停住。

负载（每轮可见 token）：

- **轻对话** —— 工具定义 1k；用户输入 1k + 工具输出 5k + 模型输出 4k = **10k**；折叠后净增
  10k/轮（无落盘读取）。
- **对话** —— 20k 工具输出 + 20k 模型输出 = **40k**；折叠后净增 40k/轮（无落盘读取）。
- **常规开发** —— 100k 工具输出 + 100k 模型输出 + 100k 落盘读取 = **300k**；折叠后净增 ~205k/轮。
- **极限** —— 300k 工具输出 + 300k 模型输出 + 200k 落盘读取 = **800k**；折叠后净增 ~605k/轮。

### 一眼看总账

| 场景 | 累计输入（本插件 / 传统） | 等效计费（本插件 / 传统） | 未命中缓存（本插件 / 传统） | KV 命中率（本插件 / 传统） | 压缩路径 |
| --- | --- | --- | --- | --- | --- |
| 轻对话 | **7.10M** / 50.61M（少 43.50M） | **2.45M** / 6.86M（少 4.41M） | **1.93M** / 2.00M（少 0.06M） | 72.8% / **96.1%** | 23 批预备压缩 / 0 撞线；传统 1 次整段压缩 |
| 对话 | **28.02M** / 54.72M（少 26.70M） | **9.74M** / 12.65M（少 2.91M） | **7.71M** / 7.98M（少 0.27M） | 72.5% / **85.4%** | 23 批预备压缩 / 0 撞线；传统 4 次整段压缩 |
| 常规开发 | 5.19B / **5.12B**（本插件多 71.3M） | **561M** / 566M（少 4.74M） | **46.9M** / 60.1M（少 13.2M） | **99.10%** / 98.83% | 22 次撞线压库；传统 30 次整段压缩 |
| 极限 | 5.23B / **5.17B**（本插件多 63.1M） | **624M** / 661M（少 36.6M） | **112.6M** / 160.3M（少 47.7M） | **97.85%** / 96.90% | 70 次撞线压库；传统 81 次整段压缩 |

粗体为该项较小或较高的优势方：累计输入、等效计费、未命中缓存越低越好，KV 命中率越高越好。

### 表 1 — 轻对话（每轮 10k，每轮一次请求，工具定义 1k）

| 指标 | 本插件 | 传统 LLM 压缩 | 直观对比 |
| --- | --- | --- | --- |
| 运行路径 / 次数 | **23 批预备压缩、0 次撞线** | 1 次整段压缩（第 100 轮） | 本插件只追加新 checkpoint；传统在最后一轮整段重写 |
| 压缩时发生什么 | 最老 n 轮 → 不可变 Tier-1 摘要追加进 checkpoint；旧前缀字节不变 | 整段历史 → 5k LLM 摘要；有损；前缀重写 | 本插件保留原文；传统只留摘要 |
| 峰值 / 平均 prompt | **94.8k / 71.0k** | 992k / 496k | 峰值少 897k，平均少 425k |
| 累计输入 | **7.10M** | 50.61M | 少 43.50M，传统约为本插件的 7.1 倍 |
| 未命中缓存（prefill） | **1.93M** | 2.00M | 少 0.06M，基本持平 |
| KV 命中率 | 72.8% | **96.1%** | 传统更高 |
| 模型输出 | **0.40M** | 0.41M（含 5k 摘要） | 少 5k |
| 输入 + 输出 | **7.50M** | 51.01M | 少 43.51M，传统约为本插件的 6.8 倍 |
| 等效计费（缓存 1 折） | **2.45M** | 6.86M | 少 4.41M，传统约为本插件的 2.8 倍 |
| 细节保留 | 无损冷账本，可按轮回读 | 摘要之外的内容丢失 | 本插件可回读任一整轮原文 |

无压缩全量上下文：第 100 轮溢出（完成 99 次请求，累计输入 49.6M）。

### 表 2 — 对话（每轮 40k，每轮一次请求）

| 指标 | 本插件 | 传统 LLM 压缩 | 直观对比 |
| --- | --- | --- | --- |
| 运行路径 / 次数 | **23 批预备压缩、0 次撞线** | 4 次整段压缩 | 本插件只追加新 checkpoint；传统重写 4 次 |
| 压缩时发生什么 | 最老 n 轮 → 不可变 Tier-1 摘要追加进 checkpoint；旧前缀字节不变 | 整段历史 → 5k LLM 摘要；有损；前缀重写 | 本插件保留原文；传统只留摘要 |
| 峰值 / 平均 prompt | **353.8k / 280k** | 986k / 508k | 峰值少 632k，平均少 228k |
| 累计输入 | **28.02M** | 54.72M | 少 26.70M，传统约为本插件的 1.95 倍 |
| 未命中缓存（prefill） | **7.71M** | 7.98M | 少 0.27M，基本持平 |
| KV 命中率 | 72.5% | **85.4%** | 传统更高 |
| 模型输出 | **2.00M** | 2.02M（含 20k 摘要） | 少 20k |
| 输入 + 输出 | **30.02M** | 56.74M | 少 26.72M，传统约为本插件的 1.89 倍 |
| 等效计费（缓存 1 折） | **9.74M** | 12.65M | 少 2.91M，传统约为本插件的 1.3 倍 |
| 细节保留 | 无损冷账本，可按轮回读 | 摘要之外的内容丢失 | 本插件可回读任一整轮原文 |

无压缩全量上下文：第 25 轮溢出（完成 24 次请求，累计输入 12.48M）。

### 表 3 — 常规开发（每轮 300k，折叠后净增 ~205k，100 轮 × 100 步）

| 指标 | 本插件 | 传统 LLM 压缩 | 直观对比 |
| --- | --- | --- | --- |
| 运行路径 / 次数 | **22 次撞线压库、0 批预备压缩** | 30 次整段压缩 | 少 8 次压缩事件；本插件只压库，不改写已有 Tier-1 摘要 |
| 压缩时发生什么 | 早先摘要同级合并成 1 个 Tier-2 库（库索引由辅助模型调用生成，失败回退确定性拼接）；早先热轮变 Tier-1；中断轮摘要常驻；冷账本无损 | 整段历史 → 5k LLM 摘要；有损；前缀重写 | 本插件保留全部原始轮次与 Tier-1 摘要；每次撞线仅一次很短的库索引辅助调用 |
| 峰值 / 平均 prompt | 1.00M / 519k | 1.00M / **509k** | 峰值相同，平均多 10k |
| 累计输入 | 5.19B | **5.12B** | 本插件多 71.3M，几乎相同 |
| 未命中缓存（prefill） | **46.9M** | 60.1M | 少 13.2M |
| KV 命中率 | **99.10%** | 98.83% | 本插件略高 |
| 模型输出 | **10.00M** | 10.15M（含 150k 摘要） | 少 150k |
| 输入 + 输出 | 5.20B | **5.13B** | 本插件多 71.1M，几乎相同 |
| 等效计费（缓存 1 折） | **561M** | 566M | 少 4.74M |
| 细节保留 | 无损冷账本 | 摘要之外的内容丢失 | 本插件可回读任一整轮原文 |

无压缩全量上下文：第 4 轮第 28 步溢出（完成 327 步，累计输入 166.4M）。

### 表 4 — 极限（每轮 800k，折叠后净增 ~605k，100 轮 × 100 步）

| 指标 | 本插件 | 传统 LLM 压缩 | 直观对比 |
| --- | --- | --- | --- |
| 运行路径 / 次数 | **70 次撞线压库、0 批预备压缩** | 81 次整段压缩 | 少 11 次压缩事件；本插件只压库，不改写已有 Tier-1 摘要 |
| 压缩时发生什么 | 早先摘要同级合并成 1 个 Tier-2 库（库索引由辅助模型调用生成，失败回退确定性拼接）；早先热轮变 Tier-1；中断轮摘要常驻；冷账本无损 | 整段历史 → 5k LLM 摘要；有损；前缀重写 | 本插件保留全部原始轮次与 Tier-1 摘要；每次撞线仅一次很短的库索引辅助调用 |
| 峰值 / 平均 prompt | 999k / 523k | 997k / **509k** | 峰值多 2.5k，平均多 14k |
| 累计输入 | 5.23B | **5.17B** | 本插件多 63.1M，几乎相同 |
| 未命中缓存（prefill） | **112.6M** | 160.3M | 少 47.7M |
| KV 命中率 | **97.85%** | 96.90% | 本插件略高 |
| 模型输出 | **30.00M** | 30.41M（含 405k 摘要） | 少 405k |
| 输入 + 输出 | 5.26B | **5.20B** | 本插件多 62.7M，几乎相同 |
| 等效计费（缓存 1 折） | **624M** | 661M | 少 36.6M |
| 细节保留 | 无损冷账本 | 摘要之外的内容丢失 | 本插件可回读任一整轮原文 |

无压缩全量上下文：第 2 轮第 24 步溢出（完成 123 步，累计输入 62.5M）。

### 怎么读这些数

**同一场景内：本插件 vs 传统 LLM 压缩**

- **轻对话**：累计输入 7.10M vs 50.61M（少 43.50M，传统约为本插件的 7.1 倍）；等效计费 2.45M vs 6.86M（少 4.41M，传统约为本插件的 2.8 倍）。命中率传统更高（96.1% vs 72.8%）：每轮只有一次请求，预备压缩批次对 prompt 前部的改写没有被大量请求摊薄。
- **对话**：每轮一次请求：累计输入 28.02M vs 54.72M（少 26.70M，传统约为本插件的 1.95 倍）；等效计费 9.74M vs 12.65M（少 2.91M，传统约为本插件的 1.3 倍）。命中率传统更高（85.4% vs 72.5%）：与轻对话一样，预备压缩批次对 prompt 前部的改写没有被大量请求摊薄。
- **常规开发**：累计输入 5.19B vs 5.12B（本插件多 71.3M，几乎相同）；未命中缓存 46.9M vs 60.1M（少 13.2M）；等效计费 561M vs 566M（少 4.74M）；压缩事件 22 vs 30（少 8 次）。
- **极限**：累计输入 5.23B vs 5.17B（本插件多 63.1M，几乎相同）；未命中缓存 112.6M vs 160.3M（少 47.7M）；等效计费 624M vs 661M（少 36.6M）；压缩事件 70 vs 81（少 11 次）。

**跨情景：同一机制的成本阶梯**

- 轻对话、对话每轮 10k / 40k tokens，2n = 8 轮装得下，走轮换预备压缩：0 次撞线，各 23 批。
- 常规开发、极限每轮净增 ~205k / ~605k tokens，2n = 8 轮装不下，走撞线压库：22 / 70 次。
- 累计输入：本插件 7.10M → 28.02M → 5.19B → 5.23B；传统 50.61M → 54.72M → 5.12B → 5.17B。
- 等效计费：本插件 2.45M → 9.74M → 561M → 624M；传统 6.86M → 12.65M → 566M → 661M。

**其他口径**

- **调小 `n`：** `hotWindowTurns: 1` 时，常规开发 0 次撞线、98 批预备压缩；累计输入 4.01B，等效计费 446M。
- **更长跨度（轻对话 1000 轮）：** 本插件 0 次撞线、248 批；累计输入 139.9M，等效计费 32.1M。传统 10 次压缩；累计输入 511.0M，等效计费 69.1M。本插件少 371.1M 累计输入、少 37.0M 等效计费。
- **落盘读取集中在轮末：** 常规开发等效计费 522M（命中 99.60%）；极限等效计费 563M（命中 98.83%）。
- **落盘读取已包含在工具/输出内：** 常规开发 6.86B / 命中 99.46% / 等效 720M（0 次撞线、23 批）；极限 5.11B / 命中 98.41% / 等效 583M（50 次撞线）。
- **辅助模型调用：** 表按“辅助调用未计入累计输入”建模；DSH 插件每轮由独立总结模型写 Tier-1 摘要（传入该轮完整模型上下文前缀，同路由可复用前缀缓存，输出 ≤ `indexMaxChars`），撞线压库时另有一次很短的库索引辅助调用；这些均未计入上述账单（传统压缩的 5k 摘要输出已计入模型输出）。真实 provider 的 tokenizer 与前缀缓存策略会让实际数字有所偏移。

---

## 工作原理

![上下文结构图](docs/context-structure.svg)

![流程图](docs/flow.svg)

### 两级目录（严禁搞反）

- **一级 Tier-1 —— 不可变单轮摘要。** 每轮由独立的总结模型写出（`purpose:
  'index-library-context-mechanism-turn-summary'`），主模型不再需要输出 `<turn_index>`；历史上已经带有
  `<turn_index>` 的回复仍会被向后兼容地提取。总结模型收到的是**该轮完整模型可见上下文**：系统提示、
  请求头里的完整工具定义、已有摘要 / checkpoint、热窗口全量轮次、该轮临时进入上下文的工具输出、
  `open_library` / `get_turn_raw` 等回读结果；这些消息按主模型表面原样排列，只在末尾追加一段摘要指令，
  因此前缀字节不变，同路由时可直接复用前缀缓存。常规情况下它在下一轮第一步（`agent/pre-step`）运行，
  早于窗口轮换冻结与瞬态折叠；撞线压库前也会先把所有待定轮次逐个写出（每个历史轮次都按其各自结束时的
  前缀重建，而不是套用当前轮上下文）。调用失败、无可用路由或无 LLM 服务时保留确定性兜底
  （缺失时走确定性兜底提取器；溢出时被恢复的未结束轮次，其兜底摘要末尾带
  `(turn was interrupted before it finished)` 标记）。摘要的**第一个 token 由代码硬写**，不是模型写的：
  本轮通过 `get_turn_raw` 回读过历史轮次时，摘要开头是 `[回读: Turn 3, Turn 12]`。代码硬写的回读锚点
  与中断标记在 `indexMaxChars` 预算内优先保持完整：回读轮次过多时锚点会保留开头若干轮并以完整
  `[...]` 收尾；预算足够时保留完整 `(turn was interrupted before it finished)` 标记，预算低于该固定
  开销（45 字符）时省略标记而不是把它截成半截；partial 轮次也会补上中断标记。一旦进入常驻前缀，
  一级摘要**永不修改、不重排、不附加动态分值**。
- **二级 Tier-2 —— 库（无上级目录）。** 一个带库索引的 Tier-1 区间编组：所有成员摘要原文无损保留，
  库的索引行在压库时由一次辅助模型调用基于成员摘要生成（失败时回退为按回读次数排序的确定性拼接）；
  成员未变的重复压库沿用已有库记录（包括模型写的库索引与 `packedAt`），不会重复调用模型或降级成兜底。
  库只能**同级合并**，上面没有目录。常驻前缀里显示的就是库行：`lib_1-8 · turns 1-8 · <库索引>`。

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
由此得到一条测试锁死的硬不变式：在一次预备压缩运行内，第 `k + 1` 批的不可变区**逐字节以第 `k` 批
开头**（`nextPrefix.startsWith(prevPrefix) === true`）。

### 机械涌现权重 —— 回读计数永不污染前缀

插件**刻意不做权重衰减，也不做平时重排**：

1. **写入时硬锚点。** 新的一级摘要以代码硬写的 `[回读: Turn X, …]` 开头，指明本轮回读过哪些历史轮次。
2. **后台静默计数。** 实际回读冷账本中某一轮（`get_turn_raw`）时，**只**在其磁盘元数据上累加
   `recall_count`。展开库只是目录查询，不会抬高任何单轮的计数。绝不回写旧摘要，绝不在常驻前缀里打印权重。
3. **只在撞线压库时生效。** 压库只在撞线（上下文溢出或 `/compact`）时发生：所有一级摘要原文保留，
   同级合并成**一个**二级库；库的索引行由一次辅助模型调用基于成员摘要生成（无可用路由或调用失败时
   回退为按 `recall_count` 排序的确定性拼接），同时把这些计数作为可忽略的 pack 元数据
   （`[库内回读权重: …]`）写入日志快照。回读计数同样用于工具输出的排序（`open_library` 按回读次数
   从高到低列出）。

### 窗口轮换

- **轮换预备压缩（`mode: 'freeze'`，默认）。** 热窗口原文区容量上限严格为 **`2n`** 轮
  （`n = hotWindowTurns`）。未满时只追加不改前缀；第 `2n` 轮跑完后，把最老的 `n` 轮整批
  **预备压缩**为一级摘要，最新 `n` 轮保持原文。此后每过 `n` 轮（`3n`、`4n` …）再预备压缩下一批
  `n` 轮。这就是模式名字的来历：轮换的是「下一批要被预备压缩」的那几轮全量轮次，而每一批正好是
  这些完整轮次。前缀因此每 `n` 轮才变化一次 —— 这正是前缀 KV Cache 想要的。只有在任何溢出发生
  之前 `2n` 轮能放进窗口时，预备压缩批次才会真正执行；否则走下面的撞线路径（见场景对比）。
- **`rolling`。** 每轮归档最旧一轮，窗口保持恒定。更省 Token，但前缀每轮都变 ——
  **必定导致 KV Cache 命中率大幅下降**。

### 撞线兜底

**没有任何百分比主动压力压缩。** 只有 provider 报 `CONTEXT_WINDOW_EXCEEDED` 或用户显式 `/compact`
才触发撞线：

0. **先把还在上下文里的内容全部入库。** 日志里存在但引擎从未 ingest 的轮次 —— 从未发出 `turn/end`
   的中断轮次，或插件挂载前就结束的轮次 —— 会先被重建并采纳，保证替换 checkpoint 不会悄悄毁掉它。
   只打开了 `turn/start` 却没记录内容的空轮次会跳过；被恢复的轮次标记 `partial`，兜底摘要末尾写明
   `(turn was interrupted before it finished)`。
1. **压库（更早的轮次）。** 之前的所有一级摘要（若存在旧二级库则**同级合并**）全部合并成
   **一个**二级库；库的索引行由一次辅助模型调用基于这些成员摘要生成（失败时回退为按磁盘
   `recall_count` 排序的确定性拼接），Tier-1 摘要原文不再经过 LLM 改写。被中断开放轮次的
   摘要**不**折进这个库。
2. **原文转索引。** 更早的热窗口轮次预备压缩为一级摘要，折叠进该库。被中断的开放轮次同样
   预备压缩，
   但它的 Tier-1 摘要**保留常驻**在 checkpoint 的 `<immutable_turn_summaries>` 中（其兜底摘要带
   `(turn was interrupted before it finished)`），让重试后的请求能接着完成这一轮。采纳的轮次与
   热窗口轮次里的待定摘要会在压库冻结前逐个由总结模型基于各自的完整模型输入写出（调用失败则保留兜底）。
   没有开放轮次
   （或会话空闲时执行 `/compact`）时，checkpoint 与以前一样只携带库区。
3. **替换。** 已归档的整段表面前缀（所有旧 checkpoint 节点 + 已归档轮次的节点，包括被中断轮次的
   原文节点）被替换为**一个**合并后的 checkpoint，携带库区以及（若存在）常驻的被中断轮次摘要。
   常规预备压缩批次仍然永不重写旧 checkpoint —— 只有撞线才会把过期节点折叠掉，因此 `open_library`
   不会遇到已被合并掉的库 id。被中断轮次的 partial 原始记录仍在冷账本里，可用 `get_turn_raw` 翻页读取；
   若重试最终完成该轮，冷账本里的 partial 记录会被重试后的完整原始记录替换（已冻结的常驻摘要保持不可变）。
4. **重试。** 因 provider 溢出触发时，让代理重试。
5. **溢出时的未结束轮次。** 报溢出时仍未结束的开放轮次由第 0–3 步覆盖：以 `partial` 采纳、
   预备压缩成一级摘要（其兜底摘要带 `(turn was interrupted before it finished)`），其余常驻在
   checkpoint 里，更早的轮次则进入库中，然后再重试。

### 工具输出保护与瞬态回读（DSH 原生优先 + 非原生按需兜底）

- **原生工具原样放行。** `tools/post-execute` 处理器先让后续策略与原生执行完成；对 DSH 内置且自带
  截断 / 分页 / spill 的工具直接返回 `accept`，不追加 `content` 覆盖。`bash` / `pwsh` 的有界尾部与
  `[output truncated; full output: <路径>]`、`read` 的 `(Output capped. … Use offset=…)` 与
  `web_fetch` 自己的截断结果会逐字进入 `tool/result` 事件，模型看到的就是原生结果和原生 spill 路径。
  DSH 默认挂载的 `dsh-spill-policy` 若已把某个结果包成原生 notice（含 `Full formatted result stored at:`），
  插件也识别并放行，不二次包装。
- **非原生薄兜底。** 只处理**没有**原生输出管理能力的自定义工具 / MCP 工具的本机纯文本结果，且必须超过
  `fallbackOutputMaxBytes`（默认 `65536` 字节 = 64 KiB）。非本机执行目标（`exec.host`）、混合 / 图片结果、
  插件自己的检索工具一律不拦截。挂载了 DSH 原生 `ctx.spillStore` 时优先调用 `saveText({ owner, source, suggestedName, content })`，
  使用它返回的 `locator` 与 `retrievalHint`；未挂载时才写到
  `$DSH_HOME/plugins/index-library-context-mechanism/spills/<session-segment>/<安全化工具名>-<随机>.txt`（可用 `fallbackSpillDirectory` 改根目录）。
  写本地文件前会通过 `ctx.fs.processPathFromHostPath()` 映射成 native `read` 可寻址的路径；映射失败、磁盘写失败或
  `saveText` 拒绝时都记录 warning 并保留原始输出，工具调用不会因此报错。
- **占位只给路径与首尾预览。** 形如 `[tool output spilled: tool=…; bytes=…; lines=…]`，后接
  `Full output file: <路径>`、首尾 UTF-8 安全预览（总预览默认不超过 4 KiB，且整个占位保证小于原文）。
  模型使用 DSH 原生 `read` 的 `offset` / `limit` 回读完整文件。这里没有 `archive_id`、没有额外归档索引，
  也没有任何插件自定义读取工具。
- **瞬态回读。** 只有插件自己的 `open_library`、`get_turn_raw` 的结果在本轮连续推理期间完整保留；
  到下一轮 `agent/pre-step` 时通过官方 `compaction/prune` + `SurfaceOp` 替换成紧凑占位，同时保持 `tool_call`
  配对；原始记录留在 append-only 日志中。只有 `get_turn_raw` 会累加 `recall_count`，`open_library` 不会。
  原生 `read` 读取 spill 文件返回的是普通原生工具结果，不在这两个瞬态工具之列。
- **缓存影响。** 折叠是一次表面前缀替换，因此从第一个被折叠的结果开始（上一轮的尾部）前缀缓存失效；
  之前的内容 —— 系统提示、工具定义、更早的 checkpoint 字节 —— 仍然命中缓存。非原生兜底一旦触发，也会在
  该 `tool/result` 处改变模型可见内容，与 DSH 原生 spill 策略触发的效果同类。

---

## 安装

```bash
# 从 GitHub 安装 —— 仓库默认分支（For-DSH）就是本插件
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism

# 显式指定分支也可以
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism#For-DSH

# 本地检出（开发用）
dsh plugin --profile web add link:D:\Index-Library-Context-Mechanism
```

包内声明了 `dsh.bundle.patch`（连同 `dsh.manifestVersion: 1` 与 `engines.dsh`），因此
`dsh plugin add` 会自动把它登记为 profile bundle。
它的 patch 层（`cordis.patch.yml`）做两件事：

```yaml
- id: compaction-basic
  disabled: true          # 停用官方破坏性压缩后端

- insert:
    - id: index-library-context-mechanism
      name: dsh-plugin-index-library-context-mechanism
```

官方 `/compact` 命令照常可用 —— 它调用 `ctx.compaction.compactNow()`，而该服务由本插件提供。

> **从 git 安装要多一步。** `github:` 安装会通过包的 `prepare` 脚本从源码构建，而 pnpm 默认阻止
> 构建脚本。若 `dsh plugin add` 失败，把 pnpm 打印的精确包名加到
> `$DSH_HOME/profiles/<name>/pnpm-workspace.yaml` 的 `allowBuilds` 下，再重跑命令。若是
> `link:` 安装一个你已经构建过的检出（`pnpm install && pnpm build`），则无需额外步骤。仓库默认分支就是 `For-DSH`（本插件）；`main` 分支是通用引擎与适配层，不包含 `dsh.bundle` 入口，从 `main` 安装不会激活任何东西。插件运行时还依赖随 dsh 发布的 `@deepseek-ai/dsh-session-store` 与 `@deepseek-ai/dsh-commands`，二者已声明在 `peerDependencies` 中，由 dsh profile 提供。

### 手工接线（不使用 bundle 机制时）

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-plugin-index-library-context-mechanism"]
    }
  }
}
```

或直接写进 profile 自己的 `cordis.patch.yml`：

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: index-library-context-mechanism
      name: dsh-plugin-index-library-context-mechanism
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
4. 工具列表里由插件新增的模型工具**只有** `open_library`、`get_turn_raw` 两个（其余是 DSH 原生工具）。
5. 如需验证非原生兜底，用一个自定义或 MCP 文本工具返回超过 `fallbackOutputMaxBytes` 的输出，应看到
   `[tool output spilled: … ]` 占位与 `Full output file:` 路径；再调用原生 `read` 并带 `offset` / `limit` 即可逐页读回。

---

## 配置项

| 配置 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` 即**轮换预备压缩**：第 `2n` 轮跑完时把前 `n` 轮整批预备压缩（之后每 `n` 轮一批），因此前缀字节稳定；`rolling` 逐轮滑动（缓存命中率必定大幅下降） |
| `hotWindowTurns` | 整数 1–10000 | `4` | 保留原文的热窗口大小 `n`；轮换预备压缩模式下窗口上限 `2n` 轮，第 `2n` 轮跑完时一次性预备压缩最老 `n` 轮（之后每 `n` 轮一批） |
| `indexMaxChars` | 整数 16–100000 | `200` | 单条不可变 Tier-1 摘要与 Tier-2 库索引行的硬字符上限 |
| `strictGrounding` | 布尔 | `true` | 是否注入严格的「禁止脑补」接地规则 |
| `maxSessions` | 整数 1–100000 | `32` | 内存中最多保留的会话状态数；超出时淘汰最老的会话并把其紧凑快照写入磁盘 |
| `turnSummaryProvider` | 字符串 | 未设置 | 每轮写 Tier-1 轮次摘要的总结模型 provider；输入为该轮完整模型可见上下文（系统提示、工具定义、旧摘要、热轮全文、工具输出与回读结果），仅在末尾追加摘要指令。留空跟随会话当前路由的 provider（依次回退到最近一次路由请求、agent 选项）；与 `turnSummaryModel` 相互独立覆盖 |
| `turnSummaryModel` | 字符串 | 未设置 | 同一次 Tier-1 轮次摘要调用所用的模型 id；留空跟随会话当前路由的模型（依次回退到最近一次路由请求、agent 选项）；与 `turnSummaryProvider` 相互独立覆盖 |
| `librarySummaryProvider` | 字符串 | 未设置 | 压库时写入 Tier-2 库索引的那次辅助模型调用所用的 provider；留空跟随会话当前路由的 provider（依次回退到最近一次路由请求、agent 选项）；与 `librarySummaryModel` 相互独立覆盖 |
| `librarySummaryModel` | 字符串 | 未设置 | 同一次 Tier-2 库索引调用所用的模型 id；留空跟随会话当前路由的模型（依次回退到最近一次路由请求、agent 选项）；与 `librarySummaryProvider` 相互独立覆盖 |
| `fallbackOutputEnabled` | 布尔 | `true` | 是否启用**仅针对非原生工具**（自定义 / MCP）的薄输出兜底。DSH 内置 bash、read、web_fetch 等永远不受它影响；设为 `false` 时完全不拦截非原生结果 |
| `fallbackOutputMaxBytes` | 整数 512–16777216 | `65536` | 非原生本机纯文本结果的 UTF-8 字节阈值（默认 64 KiB）。严格大于该值才写入 spill 文件并替换为「路径 + 首尾预览」；原生工具不读取此阈值 |
| `fallbackSpillDirectory` | 字符串 | 未设置 | 未挂载 DSH `ctx.spillStore` 时插件自己写兜底文件的根目录；留空为 `$DSH_HOME/plugins/index-library-context-mechanism/spills`（或 `~/.dsh/plugins/index-library-context-mechanism/spills`）。挂载了原生 spill 后端时由 DSH 后端决定路径，此字段不参与 |

三个兜底字段与其它配置一样都是 volatile，保存后立即生效。上限 / 下界由 Config schema 校验，配置表单也
拒绝越界整数。核心通用引擎仍为旧宿主保留 `toolOutputMaxBytes` 等兼容参数（保持 `main` 分支的 core parity
与 API 向后兼容），但 For-DSH 适配器不读取、不依赖这套旧归档阈值，也不会用它改写任何结果。

### 在 dsh 界面中配置

在 dsh web/desktop 界面的 **设置 → 索引库**，或 **插件** 页进入 `dsh-plugin-index-library-context-mechanism`，都可打开
同一份配置表单。表单可编辑全部十二个字段（`mode`、`hotWindowTurns`、`indexMaxChars`、`strictGrounding`、
`maxSessions`、`turnSummaryProvider`、`turnSummaryModel`、`librarySummaryProvider`、`librarySummaryModel`、`fallbackOutputEnabled`、
`fallbackOutputMaxBytes`、`fallbackSpillDirectory`），保存后写入 profile patch（Host settings 服务，
命名空间 `index-library-context-mechanism`）。只有点**保存**才会写入 —— 离开页面会丢弃未保存的修改；**重置**恢复
继承值 / schema 默认值。Config 字段均为 volatile，保存后立即在运行中的插件上生效，无需重启会话或
重新加载插件；系统提示文本、轮换预备压缩轮数（n）、摘要字数上限、轮次摘要模型、库摘要模型与非原生兜底开关 / 阈值 /
目录都读取当前值。手工编辑 profile 的 `cordis.patch.yml` 仍然有效。

### 索引库视图

在对话中打开 **索引库** 标签页。左侧是上下文组成圆环、占用率与实时统计；右侧是索引树 ——
每个二级库带着 `索引全文` 与折进去的 `轮索引`，同级还有常驻 `轮索引` 与 `热窗口`。展开库或
轮次，可在固定高度、可滚动的窗口里查看索引全文与按需加载的上下文。归档区域仅作**历史兼容展示**：
能看到旧版本写下的 `archive_id` 归档，但当前原生优先流程不再产生新的归档项；新兜底 spill 文件也不
回填该区域，直接按其占位里的路径用 DSH 原生 `read` 打开即可。

![索引库视图（示意数据）](docs/context-view.png)

---

## 模型可见的工具

插件通过 `ctx.tools.register()` 注册的模型工具**只有下面两个**。读取大输出不是插件工具：原生 `bash` /
`pwsh` 的 spill 路径和非原生兜底写出的普通文件都由 DSH 原生 `read` 的 `offset` / `limit` 读取。

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `open_library` | `library_id`（必填） | 展开指定 Tier-2 库内的全部 Tier-1 单轮摘要，按回读次数从高到低排序 |
| `get_turn_raw` | `turn_id`（必填）、`offset?`（上一页打印的续读行号） | 读取某一轮的冷账本原始记录；并累加该轮磁盘上的 `recall_count` |

两个常驻工具严格对齐 v1.0.0 极简 Schema：各只有一个必填 id。`get_turn_raw` 额外接受可选的
`offset` 续读行号，其单页行数上限仍是内部安全值（120 行，最大 300）。插件不注册任何模型可见的
归档读取工具，兜底层也不会复制出一套新的 `archive_id` 协议：兜底占位只有普通文件路径与预览，
回读完全复用 DSH 原生 `read`。

**瞬态退场协议。** 瞬态读取结果在本轮连续推理期间完整保留（保缓存、不失忆）；跨轮时通过一次
`SurfaceOp` 替换把正文剥离为极简占位并维持 `tool_call` 配对，原始内容仍在 append-only 日志中。

### 系统提示

注入一段（`strictGrounding` 控制）：

- **Strict Grounding Rule** —— 不得猜测被遗忘的代码、路径、参数、命令、错误或输出；改用常驻
  库展开或 `get_turn_raw` 读取原文；记录不存在就直说「没有记录」，不许编造。For-DSH 的系统提示不再
  提及任何不存在的归档读取工具。

轮次索引（Tier-1）由独立的总结模型写入，因此主模型的系统提示**不再包含** Turn Index Contract，也不需要
在回复末尾输出 `<turn_index>`。历史上的 `<turn_index>` 标签仍由插件自有的 message projection 从模型可见
历史中隐藏，append-only 原日志不会被修改；插件挂载或重载时会扫描已有 assistant 消息并补写缺失的 strip
记录，历史轮次的标签同样被隐藏。

---

## 数据落盘位置

```
$DSH_HOME/plugins/index-library-context-mechanism/                # 或 ~/.dsh/plugins/index-library-context-mechanism/
├── archive/
│   ├── .index/<archive_id>.json                # 仅旧版本兼容归档的元数据（新流程不再写入）
│   └── <session-segment>/
│       ├── <archive_id>.txt                    # 仅旧版本归档的工具输出（只读兼容展示）
│       └── index-session.json                  # 引擎状态快照（摘要、待定摘要、库、recall_count）
└── spills/                                     # 仅在未挂载 DSH 原生 spillStore 时由非原生兜底写入
    └── <session-segment>/
        └── <安全化工具名>-<随机>.txt            # 完整非原生文本；普通 UTF-8 文件，原生 read 可直接读
```

快照以 50 ms 去抖写入，并在撞线/手动压库、总结模型写出待定摘要成功后立即 await 写盘，卸载时也会 flush；
重新挂载或被淘汰后，`ensureState` 会先等待该会话的在途写入，再惰性恢复快照，并在恢复完成后
才应用后续 `turn/end` 或压缩事件，因此重启既不会重复 ingest 同一轮，也不会丢回读计数或用空状态
覆盖旧快照。快照为紧凑 JSON（不含冗余 `transcript` 与可重算的 `frozenTag`）；待定摘要与库的
`source` 也会一并持久化，因此轮次冻结前由总结模型写出的摘要、模型写的库索引在重载后仍保留。内存中最多
保留 `maxSessions` 个会话状态，超出时淘汰最老的会话并先写盘；会话销毁（`session/disposed`）
时也会等排队事件落定后写盘并释放其内存状态。同一会话文件的写入被串行化并使用唯一临时文件名；
`readSessionSnapshot` 会等待在途写入，插件卸载时会等待所有排队写入完成。

`archive/<session-segment>/index-session.json` 是核心引擎快照的固定位置；`archive/.index` 与旧
`<archive_id>.txt` 只为兼容历史数据保留，UI 仍可按旧 `sessionId` / `archiveId` 安全展示它们。插件不会
给新输出分配 `archive_id`。非原生兜底若由 DSH 原生 `ctx.spillStore` 保存，文件位置、命名与清理完全归
DSH 的 spill 后端负责（本地后端默认位于 OS 临时目录的私有 `dsh-spill-*` 根）；只有未挂载原生后端时
才写到上表的 `spills/`，这些是普通文本文件，没有索引或元数据，随数据目录保留直到手动清理。
插件的 DSH 数据根固定为 `$DSH_HOME/plugins/index-library-context-mechanism`（或 `~/.dsh/plugins/index-library-context-mechanism`），
并显式把 `<root>/archive` 传给核心引擎作为快照 / 旧兼容数据目录；核心自身不依赖 DSH 路径。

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
| `tests/kv-cache.test.ts` | 第 `k + 1` 批不可变区**逐字节以第 `k` 批开头**；`2n` 预备压缩边界；前缀中无 `[weight`/动态字段 |
| `tests/weights.test.ts` | `get_turn_raw` 只涨磁盘 `recall_count`；`[回读: Turn N]` 锚点；`open_library` 按回读排序且不抬高计数；`[库内回读权重: …]` pack 元数据快照 |
| `tests/overflow.test.ts` | 无 80% 主动压缩；撞线把早先轮次压成一个库（旧库同级合并）并保留被中断轮次的常驻摘要；中断/漏采轮次先入库；零丢失 |
| `tests/transient.test.ts` | 只有 `open_library` / `get_turn_raw` 两个插件检索结果下一轮折叠；低于兜底阈值配置的巨型 `get_turn_raw` 仍按原生分页原样返回、不被 spill |
| `tests/output-fallback.test.ts` | DSH 原生工具有界结果逐项原样进入会话并被模型看到，原生 spill 路径不被覆盖；真实 `read` 的 50 KiB 级原生封顶结果不被改写；与真实 `dsh-spill-local` + `dsh-spill-policy` 共存；非原生 / MCP 默认 64 KiB 阈值落盘、占位含路径与 UTF-8 安全首尾预览、完整文件逐字节一致、真实沙箱只读模式下原生 `read` 按 `offset` / `limit` 读回；`ctx.spillStore` 优先委托；写入失败 / 配置关闭回退原文 |
| `tests/lifecycle.test.ts` | Cordis 挂载/卸载/热更新、无残留、快照持久化（会话销毁、串行写入）、仅注册 `open_library` / `get_turn_raw`、极简工具 Schema、轮次/库摘要模型与兜底配置默认值 |
| `tests/engine.test.ts` | 账本不可变、`2n` 预备压缩节奏、rolling、库、选项校验、live options、摘要/库来源/快照加固；核心 `TRANSIENT_READ_TOOLS` 与 main 保持一致（含 legacy `read_archived_output` 条目，适配器不注册该工具） |
| `tests/views.test.ts` | checkpoint 顺序（库在摘要之前）、无动态字段、标记转义、历史兼容归档元数据安全 |
| `tests/summarizer.test.ts` | `<turn_index>` 提取、清洗后再截断、预算内 `[回读]` 锚点与中断标记、兜底/模型摘要合成 |
| `tests/turn-summary.test.ts` | 独立总结模型收到该轮完整模型前缀（系统提示、工具定义、旧摘要/checkpoint、热轮全文、瞬态工具输出、回读结果）；下轮第一步与压库前写出摘要；历史轮按各自前缀重建；路由覆盖；已冻结摘要不改写；失败保留兜底 |
| `tests/tools-and-index.test.ts` | `<turn_index>` 解析与投影隐藏；插件只有两个模型工具、无归档读取器；`get_turn_raw` 参数与未找到路径；无会话的独立调用不触发兜底 |
| `tests/library-summary.test.ts` | 模型写库索引、路由覆盖与失败兜底；成员未变的重复压库不重复调用模型；`compaction/summary` 记录真实路由 |
| `tests/plugin-fixes.test.ts` | 替换事件过滤、溢出后 partial 轮次补全、淘汰/重载恢复、压缩前恢复与落盘、局部区域压缩、配置上界、历史投影补写 |

## 设计说明

- `src/core/` 是纯 TypeScript：不 import Cordis，也不 import 任何 dsh 运行时。可独立单测，
  可移植到别的 Harness。
- `src/plugin/` 是 Cordis 适配层：`name`、`inject`、`Config`、`apply(ctx)`。它在自己的 fiber 上
  实现 `ctx.compaction`（因此卸载即移除该服务），通过 `ctx.effect` 注册工具与系统提示段，用独立总结
  模型写 Tier-1 摘要（完整模型前缀 + 末尾指令），用插件自有 message projection 隐藏历史 `<turn_index>`，
  并拦截 `tools/post-execute`、`agent/pre-step`、`agent/request-error`、`session/event` 与 `session/disposed`。
- 表面折叠使用官方「影子价格」协议：`compaction/prune`（带 `shadowedRange` / `shadowedSeqs` /
  `shadowedTokenCount`）紧接一个带 `surfaceOp: { op: 'replace', … }` 与 `sourceEventSeqs` 的替换
  事件，因此 `ctx.tokenMeter` 的重放保持精确。
- 中断轮次与挂载前轮次在任何替换前先被采纳（零丢失），checkpoint 消息与表面替换事件
  永远不会被当作新轮次内容 ingest；message projection 定义在重载间共享同一对象身份，避免
  存活会话的投影引用失效。

## 许可

Apache-2.0 © Index-Library-Context-Mechanism authors —— 详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
