/**
 * The three model-facing retrieval tools registered through `ctx.tools.register()`:
 *
 * - `open_library`: inspect the Tier-1 directory and Tier-2 immutable summaries.
 * - `get_turn_raw`: paginate the lossless cold-ledger raw record of one turn.
 * - `read_archived_output`: paginate an oversized tool output archived to disk.
 *
 * All three are transient read-backs: their results are folded to compact
 * placeholders on the next turn by the plugin's `SurfaceOp` pass.
 *
 * @module dsh-plugin-index-context/plugin/tools
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { IndexContextEngine } from '../core/engine.js'

/** Upper bound for one paginated read so a single call cannot blow up the hot window. */
export const MAX_READ_LINES = 300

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
    description: 'Open the session library: shows the Tier-1 directory of archived volumes plus immutable per-turn summaries (turn_id, weight, key points). Optional filters: keyword (substring match over summaries/tools) and turn_range (e.g. "3", "2-6", "2..6"). Call this before answering questions about details that left the active hot window; then use get_turn_raw for exact raw records.',
    parameters: {
      keyword: { type: 'string', description: 'Optional substring to match against archived turn summaries, keywords, and tool names.' },
      turn_range: { type: 'string', description: 'Optional inclusive turn range filter such as "3", "2-6", or "2..6".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          matched_turns: { type: 'array', required: true, items: { type: 'integer' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const filtered = (args.keyword !== undefined && args.keyword.trim().length > 0)
        || (args.turn_range !== undefined && args.turn_range.trim().length > 0)
      const result = engine.openLibrary(sessionId, {
        ...args.keyword === undefined ? {} : { keyword: args.keyword },
        ...args.turn_range === undefined ? {} : { turnRange: args.turn_range },
      })
      // A filtered lookup that actually revisits archived turns is a read-back: boost them.
      if (filtered) {
        for (const turnId of result.matchedTurnIds) engine.readBack(sessionId, turnId)
      }
      return { text: result.text, matched_turns: [...result.matchedTurnIds] }
    },
  })

  const getTurnRaw = defineTool({
    name: 'get_turn_raw',
    description: 'Fetch the lossless raw transcript of one archived turn from the cold ledger by turn_id: user message, tool calls with arguments, tool results, and assistant text. Use offset/limit line pagination to read large turns without flooding the context. Reading a turn mechanically boosts its weight in the library index.',
    parameters: {
      turn_id: { type: 'integer', required: true, description: '1-based turn number shown by open_library.' },
      offset: { type: 'integer', description: '1-based first line to return. Defaults to 1.' },
      limit: { type: 'integer', description: 'Maximum lines to return. Defaults to 120; clamped to 300 to protect the context window.' },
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
      const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
      const limit = clampInt(args.limit, 120, 1, MAX_READ_LINES)
      const page = engine.getTurnRaw(sessionId, args.turn_id, { offset, limit })
      if (page === undefined) {
        return {
          found: false,
          turn_id: args.turn_id,
          text: `Turn ${args.turn_id} does not exist in this session's cold ledger. Call open_library to list archived turns; turns still in the active hot window are already verbatim in your context.`,
          offset,
          returned_lines: 0,
          total_lines: 0,
          next_offset: null,
        }
      }
      const header = `[turn ${page.turnId} raw | lines ${page.offset}-${page.offset + Math.max(0, page.returnedLines - 1)} of ${page.totalLines}]`
      const footer = page.nextOffset === null
        ? 'End of turn.'
        : `More raw lines: call get_turn_raw with turn_id=${page.turnId}, offset=${page.nextOffset}, limit=${limit}.`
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
    description: 'Page through an oversized tool output that was truncated and archived to disk (identified by archive_id from the [tool output archived ...] placeholder). Supports offset/limit line pagination and an optional keyword filter that returns matching lines with their line numbers. Use it instead of guessing omitted output.',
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
    async execute(args) {
      const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
      const limit = clampInt(args.limit, 80, 1, MAX_READ_LINES)
      const result = await engine.readArchivedOutput(args.archive_id.trim(), {
        offset,
        limit,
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
