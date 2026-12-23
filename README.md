# CraftAny-Context-Index（CraftAny 原生适配）

这是 `Index-Library-Context-Mechanism` 仓库的 **CraftAny-Native** 分支，包含可直接放入 CraftAny `builtin_plugins/` 的原生 Go 上下文插件 `CraftAny-Context-Index`。

它不是 Codex、Claude Code 或 DSH 的 host adapter；本分支只实现 CraftAny 自身的 `pkg/ipc` 上下文协议，以及 CraftAny 渲染用的上下文卡片。

## 插件能力

- **Context 角色**：实现 `__ca_context_assemble`、`__ca_context_commit`、`__ca_context_overflow`、`__ca_context_delete`、`__ca_context_compact`。
- **Tools 角色**：提供两个常驻检索工具：
  - `open_library`：展开二级记忆库中的单轮摘要与回读权重；
  - `get_turn_raw`：按轮次读取无损原文、工具调用记录及分页内容。
- **两级索引库**：
  - 已完成轮次离开热窗口后生成不可变 Tier-1 单轮摘要；
  - 溢出或手动 compact 时，将散落 Tier-1 摘要按回读权重压成单个 Tier-2 记忆库；
  - 原始轮次始终保存在磁盘，不因摘要或压缩丢失。
- **完整模型可见前缀摘要**：单轮摘要和中断摘要请求会把该轮模型可见前缀一起交给辅助模型，包括宿主系统提示、工具定义、已有 Tier-2 库、Tier-1 摘要、热窗口原文、目标轮瞬态工具输出和回读结果。摘要调用不会向辅助模型提供可调用 tools。
- **专用总结模型**：支持 `summary_model` 配置，可通过全局配置、预设 bundle 配置或 `context_config.summary_model` 指定；未配置时沿用会话 active/subagent 模型。
- **手动压缩**：声明 `context_capabilities: ["compact"]`，支持宿主 `context_compact` 命令；上下文卡片提供“手动压缩”按钮。压缩已完成轮次并保留当前未完成轮次。
- **上下文卡片**：展示系统提示、工具定义、二级库、一级摘要、热窗口原文的 token/字符分区，以及轮换倒计时、压缩状态和总结模型。

## 目录

```text
builtin_plugins/CraftAny-Context-Index/
├── main.go
├── contextindex/
│   ├── engine.go              # 索引库状态机、窗口策略、compact 与 IPC action
│   ├── llm_client.go          # CraftAny LLM proxy 客户端与摘要/压库调用
│   ├── summary_context.go     # 模型可见前缀、宿主 prompt envelope 与摘要上下文
│   ├── storage.go             # 无损 JSON 持久化
│   └── status.go              # 上下文卡片状态
└── ui/
    ├── card.js
    ├── card.css
    └── index.html
pkg/ipc/
└── protocol.go                # CraftAny 原生 IPC 协议类型
```

## CraftAny 宿主兼容点

本分支使用 `pkg/ipc` 中已有的 CraftAny 上下文动作和可选协议扩展：

- `ManifestResult.ContextCapabilities` 声明 `compact`；
- `ActionContextCompact` 由宿主 `context_compact` 路由到插件；
- `PromptFootprint` 可选携带宿主冻结的 `system_prompt` 和 `tools`，以便摘要调用拿到完整模型可见前缀。没有这两个可选字段时，插件会回退到 `BoundPreset.persona` 和自身 manifest 工具声明；
- `ContextConfigOverride` 可选携带 `summary_model`。

CraftAny 宿主如果没有填充 `PromptFootprint.SystemPrompt` / `PromptFootprint.Tools`，摘要仍会拿到上下文插件自身的四区前缀、热窗口轮次、瞬态工具输出、回读结果和预设 persona 回退内容；要获得宿主冻结系统提示和全部工具 schema 的逐字内容，需要在宿主调用 `InvokeParams` 时填充这两个可选字段。

## 配置

全局配置或预设 bundle 的插件配置支持：

```json
{
  "summary_target_chars": 200,
  "keep_recent_turns": 4,
  "window_mode": "frozen",
  "summary_model": ""
}
```

- `summary_target_chars`：1–8000，单轮 Tier-1 摘要目标字数；
- `keep_recent_turns`：1–500，热窗口保留轮数；
- `window_mode`：`frozen` 或 `rolling`；
- `summary_model`：可选，专用总结模型别名；最多 200 个字符。

上下文动作的 `context_config` 可覆盖 `summary_target_chars`、`keep_recent_turns`、`window_mode` 和 `summary_model`。预设绑定会话不会继承机器全局插件配置。

## 存储

默认使用 CraftAny 注入的插件数据目录（`CA_PLUGIN_DATA_DIR` / `CA_PLUGIN_DIR` 推导），也支持 `CRAFTANY_CONTEXT_INDEX_DIR` 显式覆盖。会话内容按 `state.json`、`turns/`、`summaries/`、`recall_counts.json`、`library.json` 持久化；旧目录布局会自动迁移。

## 构建与测试

在仓库根目录执行：

```powershell
go test ./...
go build ./...
go vet ./...
```

在 CraftAny 中部署时，将本分支 `builtin_plugins/CraftAny-Context-Index` 与 `pkg/ipc` 同步到对应 CraftAny 工程，再按 CraftAny 的插件构建/打包流程生成可执行插件。

## 其他 Harness 适配结论

本分支不直接把 CraftAny 原生插件移植到其他 harness；原因是各 harness 的模型请求、上下文存储、压缩和工具生命周期没有统一的插件协议。以下是截至当前公开文档的适配可行性结论；具体版本 API 可能变化，实施前应以目标 harness 源码和官方文档为准。

| Harness | 可行程度 | 结论 |
| --- | --- | --- |
| **CraftAny** | 原生支持 | 当前分支就是原生 Go context/tools 插件，支持 assemble/commit/overflow/compact 和上下文卡片。 |
| **Claude Code** | 部分可行 | 官方 hooks 提供 `PreCompact`、`PostCompact`、`SessionStart(compact)`、`UserPromptSubmit`、`PostToolUse` 等事件，`PreCompact` stdout 可作为压缩摘要指令，`SessionStart` / `UserPromptSubmit` 可注入 `additionalContext`。但没有类似 CraftAny 的上下文提供者接口：hook 不能替换模型请求消息数组、不能接管 compaction 结果、也没有稳定的可替换上下文路由器。可做“压缩前后保存状态 + 注入索引提示/回读指引”的薄适配，不能做真正的两级上下文引擎；`transcript_path` 异步写入且可能落后当前轮。 |
| **Codex CLI** | 部分可行 | Codex 有 `PreCompact` / `PostCompact`、`PreModelRequest` / `PostModelRequest`、`SessionStart`、`Stop` 等 hooks，以及 MCP、插件和项目 `AGENTS.md`。`PreCompact` 可阻止压缩但 stdout 被忽略；`PreModelRequest` 输出仅诊断，不能改写上下文或阻止请求。配合 MCP 可做“压缩提醒 + 索引库持久化/检索工具 + hooks 归档”，无法替换 conversation history 或 compaction 产物。 |
| **Claude Code / Codex 通用 MCP + hooks 方案** | 部分可行 | 用 MCP server 提供 `open_library` / `get_turn_raw` 检索，用 hooks 在压缩前后和每轮提交时从 transcript 增量归档；上下文注入仅能做提示和摘要，不能保证前缀稳定或无损替换宿主历史。 |
| **OpenCode** | 较高可行，但 API 实验性 | 服务器插件有 `session.hook("context")`（可修改模型请求的 `system`、`messages`、`tools`、`options`）、`session.hook("compaction")`（可接管摘要结果，跳过模型调用）以及 `tool.hook("execute.before/after")`。这是最接近 CraftAny 的开放接口，但 `context`/`compaction` 属于实验性 API，需锁定版本并按源码验证。 |
| **Cline SDK Plugins** | 较高可行，但受 hook 时长限制 | `beforeModel` 可改写每次模型请求的 `messages` / `tools` / `options`，`beforeTool` / `afterTool` 可拦截工具调用；公开文档提到 custom compaction 示例，但没有独立、稳定的 compaction hook 合同。单次 hook 约 3 秒超时，插件在 worker 中运行，适合做上下文变换与持久化检索，重摘要需要异步或 host 侧补齐。 |
| **Gemini CLI** | 低可行 | 有 hook 系统（`BeforeAgent`、`BeforeModel`、`AfterTool`、`PreCompress` 等），但 `PreCompress` 明确是 advisory，不能像 OpenCode/Cline 的 `beforeModel` 那样稳定替换完整消息列表；没有通用 CraftAny 式 context plugin。适合提示注入和归档，不适合原生两级上下文替换。 |
| **Qwen Code / Roo Code / Cursor / GitHub Copilot CLI / Windsurf / Zed / JetBrains 等** | 暂不直接适配 | 公开扩展点主要是 MCP、rules/AGENTS、CLI hooks 或 IDE extension API；未发现可稳定替换模型请求历史并持久化无损压缩结果的上下文 provider 合同。可提供 MCP 检索工具和 hooks 提示，但需要按具体版本重新评估。 |
| **Antigravity** | 不可直接适配 | 之前调查结论是没有可替换原生 compaction/request history 的稳定 hook 或插件 API；MCP/plugin-side memory 只能做旁路检索，不能实现完整两级上下文。 |

### 建议的适配顺序

1. **OpenCode**：优先做 host adapter；重点验证 `context` 和 `compaction` hook 的实际版本签名，以及是否能保留前缀稳定性。
2. **Cline SDK**：实现 `beforeModel` 消息变换 + `beforeTool/afterTool` 瞬态工具处理 + 磁盘冷账本；需把摘要放异步队列，避免 3 秒 hook 超时。
3. **Claude Code**：做轻量 hooks 适配，定位为“压缩前保存 + 压缩后注入检索索引”，不要承诺完全替代 host context。
4. **Codex CLI**：优先做 MCP + hooks 适配，定位为“索引检索 + 压缩提示 + 归档”，请求级历史仍由 Codex 管理。
5. **其他 harness**：先确认是否有类似 OpenCode `context` hook 或显式 context provider 接口；没有则只做 MCP/hook sidecar。

## 许可证

Apache-2.0。
