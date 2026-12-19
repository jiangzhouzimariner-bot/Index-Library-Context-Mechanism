/**
 * The model-facing retrieval tools registered through `ctx.tools.register()`:
 *
 * - `open_library({ library_id })`: expand one Tier-2 library into its Tier-1
 *   turn summaries, ranked by recall count (read-side only).
 * - `get_turn_raw({ turn_id, offset? })`: read the lossless cold-ledger raw
 *   record of one turn; the read bumps the disk-side `recall_count` of that
 *   turn. `offset` continues from the line printed as the next page.
 * - `read_archived_output({ archive_id })`: DSH compatibility layer — page
 *   through an oversized tool output that was truncated to disk. Native
 *   harnesses truncate their own tool output; this exists for the DSH host.
 *
 * All three are transient read-backs: their results are folded to compact
 * placeholders on the next turn by the plugin's `SurfaceOp` pass.
 *
 * The two resident tools keep the minimal v1.0.0 schema: one required id; the
 * line limit stays an internal safety bound, never a model-facing knob.
 *
 * @module dsh-plugin-index-context/plugin/tools
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { IndexContextEngine } from '../core/engine.js'

/** Upper bound for one paginated read so a single call cannot blow up the hot window. */
export const MAX_READ_LINES = 300

/** Default line budget for one `get_turn_raw` call. */
export const DEFAULT_READ_LINES = 120

/** Default line budget for one `read_archived_output` call. */
export const DEFAULT_ARCHIVE_LINES = 80

/** Resolve the owning session id from a tool execution context. */
function sessionIdOf(exec: Pick<ToolRunContext, 'agent'>): string {
  const session = exec.agent?.session
  if (session === undefined) {
    throw new Error('index-context tools require an agent session (call them from inside a turn)')
  }
  return String(session.id)
}

/** Clamp a model-supplied integer into [min, max]. */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const numeric = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value)
  return Math.min(max, Math.max(min, numeric))
}

/** Build the three tool definitions bound to one engine instance. */
export function createIndexContextTools(engine: IndexContextEngine): ToolDefinition[] {
  const openLibrary = defineTool({
    name: 'open_library',
    description: '展开并查阅指定记忆库内的全部单轮摘要及回读权重。重要规则：每当遇到上下文中未明示、已折叠或任何不确定的历史背景、架构决策、代码路径、配置细节或先前约定时，必须优先调用本工具翻阅自己索引库中的相关内容核实，严禁凭借模糊印象猜测或脑补。',
    parameters: {
      library_id: { type: 'string', required: true, description: 'The library id printed in the resident <library_index> block (e.g. "lib_1-8").' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          library_id: { type: 'string', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const libraryId = args.library_id.trim()
      const result = engine.openLibrary(sessionId, { libraryId })
      // Expanding a library is a directory lookup, not a read-back of any single
      // turn: it must not bump the disk recall counters of every turn inside.
      // Individual recall counts move only on `get_turn_raw`.
      return {
        found: result.libraryId !== undefined,
        library_id: libraryId,
        text: result.text,
      }
    },
  })

  const getTurnRaw = defineTool({
    name: 'get_turn_raw',
    description: '按轮次 ID 读取底层无损保存的完整历史对话原文与工具调用记录。重要规则：当索引摘要信息不足，或遇到任何不确定的具体实现细节、原话、报错日志与参数时，必须优先调用本工具核对原文证据，严禁猜测或编造。读取内容仅在当前轮次有效。',
    parameters: {
      turn_id: { type: 'integer', required: true, description: 'The 1-based turn number shown in a <turn_summary turn="N"> tag or a library listing.' },
      offset: { type: 'integer', description: 'Optional 1-based line to continue from, printed by a previous call as "next starts at line N". Omit to read from line 1.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          turn_id: { type: 'integer', required: true },
          text: { type: 'string', required: true },
          offset: { type: 'integer', required: true },
          returned_lines: { type: 'integer', required: true },
          total_lines: { type: 'integer', required: true },
          next_offset: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      // Line paging: `offset` continues where the previous page stopped
      // (`next_offset`), so a long turn is read page by page without looping.
      const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
      const limit = clampInt(undefined, DEFAULT_READ_LINES, 1, MAX_READ_LINES)
      const page = engine.getTurnRaw(sessionId, args.turn_id, { offset, limit })
      if (page === undefined) {
        return {
          found: false,
          turn_id: args.turn_id,
          text: `Turn ${args.turn_id} does not exist in this session's cold ledger. Turns still in the active hot window are already verbatim in your context.`,
          offset,
          returned_lines: 0,
          total_lines: 0,
          next_offset: null,
        }
      }
      const header = `[turn ${page.turnId} raw | lines ${page.offset}-${page.offset + Math.max(0, page.returnedLines - 1)} of ${page.totalLines}]`
      const footer = page.nextOffset === null
        ? 'End of turn.'
        : `More raw lines exist: call get_turn_raw with turn_id=${page.turnId} and offset=${page.nextOffset}.`
      return {
        found: true,
        turn_id: page.turnId,
        text: [header, page.text.length > 0 ? page.text : '(no lines on this page)', footer].join('\n'),
        offset: page.offset,
        returned_lines: page.returnedLines,
        total_lines: page.totalLines,
        next_offset: page.nextOffset,
      }
    },
  })

  const readArchivedOutput = defineTool({
    name: 'read_archived_output',
    description: 'Page through an oversized tool output that was truncated and archived to disk (identified by archive_id from the [tool output archived ...] placeholder). Supports offset/limit line pagination and an optional keyword filter that returns matching lines with their line numbers. Use it instead of guessing omitted output. DSH compatibility layer: native harnesses truncate their own tool output.',
    parameters: {
      archive_id: { type: 'string', required: true, description: 'The archive_id printed in the archive placeholder.' },
      offset: { type: 'integer', description: '1-based first line (or first keyword match) to return. Defaults to 1.' },
      limit: { type: 'integer', description: 'Maximum lines to return. Defaults to 80; clamped to 300.' },
      keyword: { type: 'string', description: 'Optional case-insensitive substring; returns matching lines only.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          archive_id: { type: 'string', required: true },
          text: { type: 'string', required: true },
          offset: { type: 'integer', required: true },
          returned_lines: { type: 'integer', required: true },
          total_lines: { type: 'integer', required: true },
          next_offset: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
      const limit = clampInt(args.limit, DEFAULT_ARCHIVE_LINES, 1, MAX_READ_LINES)
      const result = await engine.readArchivedOutput(args.archive_id.trim(), {
        offset,
        limit,
        sessionId,
        ...args.keyword === undefined ? {} : { keyword: args.keyword },
      })
      if (result === undefined) {
        return {
          found: false,
          archive_id: args.archive_id,
          text: `Archive "${args.archive_id}" was not found for this host. Only archive_id values printed in [tool output archived ...] placeholders can be read; do not invent content for missing archives.`,
          offset,
          returned_lines: 0,
          total_lines: 0,
          next_offset: null,
        }
      }
      return {
        found: true,
        archive_id: args.archive_id,
        text: result.text,
        offset: result.page.offset,
        returned_lines: result.page.returnedLines,
        total_lines: result.page.totalLines,
        next_offset: result.page.nextOffset,
      }
    },
  })

  return [openLibrary, getTurnRaw, readArchivedOutput]
}
