/**
 * Read-only per-session state for the browser "索引库" view.
 *
 * Served by three exact Fetch routes registered in `plugin/index.ts`:
 *
 * - `GET /api/index-library-context-mechanism/state?sessionId=…` — ring composition, counters,
 *   and the index tree skeleton (libraries, resident turn indexes, hot window).
 * - `GET /api/index-library-context-mechanism/turn?sessionId=…&turn=…` — one turn's raw context
 *   text and its archived tool outputs, loaded when a turn index is opened.
 * - `GET /api/index-library-context-mechanism/archive?sessionId=…&archiveId=…` — one archived
 *   tool output's full text, loaded when that output is opened.
 *
 * Everything here is derived from Host state. `ctx.sessionQuery.observeSession`
 * reads the Session without activating it, so both live and stored sessions
 * work (viewing history never makes a Session live). Its projection snapshot
 * carries the token meter's `contextPressure` and `contextBreakdown` values.
 * `foldSurface` replays the log's surface operations to get the current
 * model-visible nodes, which the composition split prices. The index engine
 * (loaded from the archive snapshot by `ensureState`) supplies libraries,
 * summaries and hot turns. The archive area is kept only for compatibility
 * display of historical `archive_id` tool outputs; the native-first adapter
 * never creates new ones and exposes no model-facing archive reader.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/ui-state
 */
import type { Context } from '@deepseek-ai/cordis'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { deriveEventMessage, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ToolOutputArchive } from '../core/archive.js'
import type { IndexContextEngine } from '../core/engine.js'
import { collectTurn, renderRawTurnText } from '../core/turn.js'
import type { RawTurnRecord, TurnSummary } from '../core/types.js'
import { renderLibraryBlock } from '../core/views.js'
import { normalizeSessionEvents } from './compaction.js'

/** Maximum turn rows returned per library/group; counts still report the true total. */
const MAX_TREE_ROWS = 200

/** Fixed text density used by the token meter's heuristic pricing. */
const CHARS_PER_TOKEN = 4
/** Per-block structural overhead in the token meter's heuristic pricing. */
const BLOCK_OVERHEAD = 4
/** Role-field framing overhead in the token meter's heuristic pricing. */
const ROLE_OVERHEAD = 4

/** One turn-index node: a frozen Tier-1 summary or the pending summary of a hot turn. */
export interface UiTurnNode {
  readonly turnId: number
  /** Full index content (never clipped here; the row clips with CSS). */
  readonly text: string
  readonly chars: number
  readonly recallCount: number
  /** False for a hot-window turn whose index exists but is not yet switched into use. */
  readonly archived: boolean
  /** Number of archived tool outputs belonging to this turn. */
  readonly archiveCount: number
}

/** One Tier-2 library index: its full index text plus its member turn indexes. */
export interface UiLibraryNode {
  readonly id: string
  /** The library digest (`LibraryRecord.name`). */
  readonly name: string
  /** The full rendered library-index line: `<id> · turns <from>-<to> · <name>`. */
  readonly indexText: string
  readonly from: number
  readonly to: number
  readonly count: number
  readonly recallCount: number
  readonly turns: readonly UiTurnNode[]
}

/** One top-level turn-index group (resident Tier-1 summaries or the hot window). */
export interface UiTurnGroup {
  readonly count: number
  readonly from: number | null
  readonly to: number | null
  readonly turns: readonly UiTurnNode[]
}

/** One legacy archived tool output belonging to a turn (compatibility display only). */
export interface UiArchiveRef {
  readonly archiveId: string
  readonly toolName: string
  readonly bytes: number
  readonly lines: number
}

/** Response of `GET /api/index-library-context-mechanism/turn`. */
export interface IndexContextTurnDetail {
  readonly turnId: number
  /** Chronological raw conversation content of the turn. */
  readonly context: string
  readonly archives: readonly UiArchiveRef[]
}

/** Response of `GET /api/index-library-context-mechanism/archive`. */
export interface IndexContextArchiveContent extends UiArchiveRef {
  readonly text: string
}

/** Full response of `GET /api/index-library-context-mechanism/state`. */
export interface IndexContextUiState {
  readonly sessionId: string
  readonly occupancy: {
    readonly usedTokens: number
    readonly contextWindow: number
    readonly percent: number
  } | null
  /** Heuristic token estimates; the client scales them to the occupancy total. */
  readonly parts: {
    readonly systemTools: number
    readonly libraryIndex: number
    readonly turnIndex: number
    readonly fullContent: number
  }
  readonly stats: {
    readonly archivedTurns: number
    readonly nextCompactionIn: number | null
    readonly indexMaxChars: number
    readonly hotWindowSize: number
    readonly hotWindowTurns: number
    readonly hotTurnsInWindow: number
    readonly mode: 'freeze' | 'rolling'
  }
  readonly tree: {
    readonly libraries: readonly UiLibraryNode[]
    readonly resident: UiTurnGroup
    readonly hot: UiTurnGroup
  }
}

interface PressureView {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

interface BreakdownView {
  readonly systemTokens: number
  readonly toolsTokens: number
  readonly messageTokens: number
}

/** Minimal sequential event lookup over a materialized log. */
interface EventLookup {
  eventAt(seq: SessionSeq): SessionEvent | undefined
}

/** Build a seq-keyed lookup over one observation's events. */
function lookupOf(events: readonly SessionEvent[]): EventLookup {
  const bySeq = new Map<number, SessionEvent>()
  for (const event of events) bySeq.set(Number(event.seq), event)
  return { eventAt: seq => bySeq.get(Number(seq)) }
}

/** Whether an observation failure means the Session does not exist. */
function isSessionNotFound(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found'
}

/** Price content blocks with the token meter's fixed-density heuristic. */
function estimateContentTokens(content: readonly ContentBlock[]): number {
  let tokens = 0
  for (const block of content) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + Math.ceil(block.arguments.length / CHARS_PER_TOKEN)
          + BLOCK_OVERHEAD
        break
      default:
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
    }
  }
  return tokens
}

/** Price a system prompt with the token meter's fixed-density heuristic. */
function estimateSystemTokens(content: readonly ContentBlock[]): number {
  let characters = 0
  for (const block of content) {
    const text = block.type === 'text' ? block.text.trim() : JSON.stringify(block)
    if (text.length === 0) continue
    if (characters > 0) characters += 2
    characters += text.length
  }
  return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}

/** Price one surface event as the token meter does (heuristic tokens). */
function estimateEventTokens(event: SessionEvent, projected: ReadonlyMap<SessionSeq, Message>): number {
  const message = deriveEventMessage(event, projected)
  if (message === null) return 0
  return message.role === 'system'
    ? estimateSystemTokens(message.content)
    : estimateContentTokens(message.content) + ROLE_OVERHEAD
}

/** Heuristic tool-schema price, matching the token meter's fixed heuristic. */
function toolsTokensOf(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    const header = (event.data as { header?: { tools?: unknown } }).header
    const tools = header?.tools
    if (!Array.isArray(tools) || tools.length === 0) return 0
    return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
  }
  return undefined
}

/** Read the newest request/context capacity when the pressure projection has none. */
function contextWindowOf(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/context') continue
    const window = (event.data as { contextWindow?: unknown }).contextWindow
    if (typeof window === 'number' && window > 0) return window
  }
  return undefined
}

/** Map turn id to legacy archive ids its tool results reference, in log order. */
function archiveIdsByTurn(events: readonly SessionEvent[]): Map<number, readonly string[]> {
  const byTurn = new Map<number, Set<string>>()
  for (const event of events) {
    if (event.type !== 'tool/result' || isReplacementSurfaceEvent(event)) continue
    let archiveId: string | undefined
    for (const block of event.data.message.content) {
      if (block.type !== 'text') continue
      const match = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(block.text)
      if (match === null) continue
      archiveId = match[1]
      break
    }
    if (archiveId === undefined) continue
    let ids = byTurn.get(event.data.turn)
    if (ids === undefined) {
      ids = new Set<string>()
      byTurn.set(event.data.turn, ids)
    }
    ids.add(archiveId)
  }
  return new Map([...byTurn].map(([turnId, ids]) => [turnId, [...ids]]))
}

/** Build one turn-index node from an engine summary (frozen or pending). */
function turnNodeOf(
  summary: TurnSummary | undefined,
  turnId: number,
  archiveCount: number,
): UiTurnNode {
  if (summary === undefined) {
    return { turnId, text: '（暂无索引）', chars: 0, recallCount: 0, archived: false, archiveCount }
  }
  return {
    turnId,
    text: summary.text,
    chars: summary.chars,
    recallCount: summary.recallCount,
    archived: summary.archived,
    archiveCount,
  }
}

/** Render one turn's raw record as chronological, role-labelled context text. */
function renderTurnContext(record: RawTurnRecord): string {
  const blocks: string[] = []
  for (const entry of record.transcript) {
    switch (entry.role) {
      case 'user':
        blocks.push(['USER:', entry.text].join('\n'))
        break
      case 'assistant':
        blocks.push(['ASSISTANT:', entry.text].join('\n'))
        break
      case 'tool-call':
        blocks.push([
          `TOOL CALL ${entry.toolName ?? ''} (${entry.callId ?? ''}):`,
          ...entry.text.split('\n').map(line => `  ${line}`),
        ].join('\n'))
        break
      case 'tool-result': {
        const label = entry.toolName === undefined
          ? (entry.callId ?? '')
          : `${entry.toolName} (${entry.callId ?? ''})`
        blocks.push([`TOOL RESULT ${label}${entry.isError === true ? ' [ERROR]' : ''}:`, entry.text].join('\n'))
        break
      }
      default:
        blocks.push([`${entry.role.toUpperCase()}:`, entry.text].join('\n'))
    }
  }
  return blocks.length > 0 ? blocks.join('\n\n') : renderRawTurnText(record)
}

/**
 * Observe one Session passively (live or stored) without activating it.
 * @returns the observation, or undefined when the Session does not exist.
 */
async function observe(
  ctx: Context,
  sessionId: string,
  projectionMode: 'all' | 'none',
): Promise<SessionObservation | undefined> {
  const query = ctx.get('sessionQuery')
  if (query === undefined) return undefined
  try {
    return await query.observeSession(sessionId as SessionId, { projectionMode })
  } catch (error) {
    if (isSessionNotFound(error)) return undefined
    throw error
  }
}

/**
 * Collect the tree, counters and ring composition for one Session.
 * @param ctx - Host plugin context.
 * @param engine - index-library-context-mechanism engine holding this session's state.
 * @param sessionId - owning Session id.
 * @returns the state, or undefined when the Session does not exist on this Host.
 */
export async function collectIndexContextUiState(
  ctx: Context,
  engine: IndexContextEngine,
  sessionId: string,
): Promise<IndexContextUiState | undefined> {
  const observation = await observe(ctx, sessionId, 'all')
  if (observation === undefined) return undefined
  try {
    return await collectFromObservation(ctx, engine, sessionId, observation)
  } finally {
    observation[Symbol.dispose]()
  }
}

/** Build the UI state from one passive observation plus engine state. */
async function collectFromObservation(
  ctx: Context,
  engine: IndexContextEngine,
  sessionId: string,
  observation: SessionObservation,
): Promise<IndexContextUiState> {
  // oxlint-disable-next-line typescript/no-deprecated -- payload reads need the materialized log
  const events = observation.events
  const lookup = lookupOf(events)
  const fold = foldSurface(events, ctx.sessions.messageProjections)
  const projected = fold.projectedMessages
  const surfaceNodes = fold.nodes
  const archiveIds = archiveIdsByTurn(events)

  // ── Token projections: occupancy + heuristic composition ──
  const values = (observation.projections?.values ?? {}) as Record<string, unknown>
  const pressure = values.contextPressure as PressureView | undefined
  const breakdown = values.contextBreakdown as BreakdownView | undefined

  let systemHeuristic = 0
  let messageHeuristic = 0
  for (const seq of surfaceNodes) {
    const event = lookup.eventAt(seq)
    if (event === undefined) continue
    const tokens = estimateEventTokens(event, projected)
    if (event.type === 'system/message') systemHeuristic += tokens
    else messageHeuristic += tokens
  }
  const systemTokens = breakdown?.systemTokens ?? systemHeuristic
  const toolsTokens = breakdown?.toolsTokens ?? toolsTokensOf(events) ?? 0
  const messageTokens = breakdown?.messageTokens ?? messageHeuristic

  let libraryIndex = 0
  let turnIndex = 0
  for (const seq of surfaceNodes) {
    const event = lookup.eventAt(seq)
    if (event === undefined || event.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) continue
    const nodeTokens = estimateEventTokens(event, projected)
    const text = extractTextContent(event.data.content)
    const totalChars = Math.max(1, Array.from(text).length)
    const libraryMatch = /<library_index>[\s\S]*?<\/library_index>/.exec(text)
    const summaryMatch = /<immutable_turn_summaries>[\s\S]*?<\/immutable_turn_summaries>/.exec(text)
    const libraryChars = libraryMatch === null ? 0 : Array.from(libraryMatch[0]).length
    const summaryChars = summaryMatch === null ? 0 : Array.from(summaryMatch[0]).length
    if (libraryChars === 0 && summaryChars === 0) {
      turnIndex += nodeTokens
      continue
    }
    let accounted = 0
    if (libraryChars > 0) {
      libraryIndex += nodeTokens * (libraryChars / totalChars)
      accounted += libraryChars
    }
    if (summaryChars > 0) {
      turnIndex += nodeTokens * (summaryChars / totalChars)
      accounted += summaryChars
    }
    // Wrapper markers and the static library note stay with the turn index.
    turnIndex += nodeTokens * (Math.max(0, totalChars - accounted) / totalChars)
  }
  libraryIndex = Math.round(libraryIndex)
  turnIndex = Math.round(turnIndex)
  const fullContent = Math.max(0, Math.round(messageTokens - libraryIndex - turnIndex))

  const projectedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
  const fallbackTokens = Math.round(systemTokens + toolsTokens + messageTokens)
  const usedTokens = Math.max(0, Math.round(projectedTokens ?? fallbackTokens))
  const contextWindow = pressure?.contextWindow ?? contextWindowOf(events)
  const occupancy = contextWindow !== undefined
    ? {
        usedTokens,
        contextWindow,
        percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
      }
    : null

  // ── Index engine: libraries, resident turn indexes, hot window ──
  const libraries = engine.libraries(sessionId)
  const summaries = engine.listSummaries(sessionId)
  const summaryByTurn = new Map(summaries.map(summary => [summary.turnId, summary] as const))
  const foldedTurnIds = new Set<number>()
  for (const library of libraries) {
    for (const turnId of library.turnIds) foldedTurnIds.add(turnId)
  }
  const hotTurnIds = engine.hotTurns(sessionId)

  const archiveCountOf = (turnId: number): number => archiveIds.get(turnId)?.length ?? 0
  const turnNodesOf = (turnIds: readonly number[]): UiTurnNode[] => turnIds.map(turnId =>
    turnNodeOf(summaryByTurn.get(turnId) ?? engine.summaryOf(sessionId, turnId), turnId, archiveCountOf(turnId)))

  const libraryNodes: UiLibraryNode[] = libraries.map(library => {
    const turns = turnNodesOf(library.turnIds)
    return {
      id: library.libraryId,
      name: library.name,
      indexText: renderLibraryBlock([library]),
      from: library.from,
      to: library.to,
      count: turns.length,
      recallCount: library.recallCount,
      turns: turns.slice(0, MAX_TREE_ROWS),
    }
  })

  const residentSummaries = summaries.filter(summary => !foldedTurnIds.has(summary.turnId))
  const residentTurns = residentSummaries.map(summary => turnNodeOf(summary, summary.turnId, archiveCountOf(summary.turnId)))
  const resident: UiTurnGroup = {
    count: residentTurns.length,
    from: residentTurns[0]?.turnId ?? null,
    to: residentTurns[residentTurns.length - 1]?.turnId ?? null,
    turns: residentTurns.slice(0, MAX_TREE_ROWS),
  }

  const hotTurns = hotTurnIds.map(turnId =>
    turnNodeOf(engine.summaryOf(sessionId, turnId), turnId, archiveCountOf(turnId)))
  const hot: UiTurnGroup = {
    count: hotTurns.length,
    from: hotTurns[0]?.turnId ?? null,
    to: hotTurns[hotTurns.length - 1]?.turnId ?? null,
    turns: hotTurns.slice(0, MAX_TREE_ROWS),
  }

  // ── Counters ──
  const capacity = engine.hotWindowCapacity
  const hotCount = hotTurnIds.length
  const nextCompactionIn = engine.mode === 'freeze'
    ? Math.max(0, capacity - hotCount)
    : Math.max(1, capacity - hotCount + 1)

  return {
    sessionId,
    occupancy,
    parts: {
      systemTools: Math.round(systemTokens + toolsTokens),
      libraryIndex,
      turnIndex,
      fullContent,
    },
    stats: {
      archivedTurns: summaries.length,
      nextCompactionIn,
      indexMaxChars: engine.indexMaxChars,
      hotWindowSize: capacity,
      hotWindowTurns: engine.hotWindowTurns,
      hotTurnsInWindow: hotCount,
      mode: engine.mode,
    },
    tree: {
      libraries: libraryNodes,
      resident,
      hot,
    },
  }
}

/**
 * Collect one turn's raw context text and archived tool-output list.
 * @param ctx - Host plugin context.
 * @param archive - tool-output archive backing the archived outputs.
 * @param sessionId - owning Session id.
 * @param turnId - turn whose detail is requested.
 * @returns detail, or undefined when the Session or turn is absent.
 */
export async function collectIndexContextTurnDetail(
  ctx: Context,
  archive: ToolOutputArchive,
  sessionId: string,
  turnId: number,
): Promise<IndexContextTurnDetail | undefined> {
  const observation = await observe(ctx, sessionId, 'none')
  if (observation === undefined) return undefined
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- payload reads need the materialized log
    const events = observation.events
    // Context is the turn's append-origin transcript; surface replacements
    // (compaction checkpoints, folded transient reads) are not part of it.
    const appendEvents = events.filter(event => !isReplacementSurfaceEvent(event))
    const record = collectTurn(sessionId, turnId, normalizeSessionEvents(appendEvents))
    if (record === undefined) return undefined
    const archives: UiArchiveRef[] = []
    for (const archiveId of archiveIdsByTurn(events).get(turnId) ?? []) {
      const meta = await archive.readMeta(archiveId)
      if (meta === undefined || meta.sessionId !== sessionId) continue
      archives.push({ archiveId, toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines })
    }
    return { turnId, context: renderTurnContext(record), archives }
  } finally {
    observation[Symbol.dispose]()
  }
}

/**
 * Read one archived tool output's full text for a Session.
 * @param archive - tool-output archive backing the archived outputs.
 * @param sessionId - owning Session id (the archive must belong to it).
 * @param archiveId - archive reference parsed from a turn's tool result.
 * @returns archive metadata and full text, or undefined when absent or owned by another Session.
 */
export async function readIndexContextArchive(
  archive: ToolOutputArchive,
  sessionId: string,
  archiveId: string,
): Promise<IndexContextArchiveContent | undefined> {
  const meta = await archive.readMeta(archiveId)
  if (meta === undefined || meta.sessionId !== sessionId) return undefined
  const page = await archive.readPage(archiveId, { offset: 1, limit: Number.MAX_SAFE_INTEGER })
  if (page === undefined) return undefined
  return { archiveId, toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines, text: page.text }
}
