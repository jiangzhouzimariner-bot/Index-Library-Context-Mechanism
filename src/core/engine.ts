/**
 * Pure TypeScript two-tier indexed context engine.
 *
 * The engine owns one session-isolated state machine:
 * - **Cold ledger**: lossless raw turn records (`RawTurnRecord`), addressable by `turn_id`.
 * - **Tier-2 immutable summaries**: one frozen `<turn_summary>` tag per archived turn.
 * - **Tier-1 library directory**: volume-grouped low-token overview ordered by mechanical weight.
 * - **Active hot window**: most recent turns kept in full fidelity.
 * - **Tool output archive**: oversized tool payloads written to disk per session.
 * - **Mechanical weights**: read-back boosts, time decay sinks.
 *
 * It never imports Cordis or a dsh runtime package.
 *
 * @module dsh-plugin-index-context/core/engine
 */
import { ToolOutputArchive } from './archive.js'
import { extractKeywords, generateTurnSummary, hardTruncateChars, renderTurnSummaryTag, uniqueToolNames } from './summarizer.js'
import { paginateLines, parseTurnRange, renderRawTurnText } from './turn.js'
import {
  DEFAULT_FREEZE_TURNS,
  DEFAULT_INDEX_MAX_CHARS,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  resolveIndexContextOptions,
} from './types.js'
import type {
  ArchiveDecision,
  ArchivePage,
  ArchiveReason,
  ArchivedToolRecord,
  IndexContextOptions,
  IndexMode,
  LibraryQuery,
  LibraryVolume,
  RawTurnRecord,
  ResolvedIndexContextOptions,
  TurnRawPage,
  TurnSummary,
} from './types.js'
import {
  buildPreview,
  condenseSummaryText,
  renderArchivePageText,
  renderArchivePlaceholder,
  renderCheckpointText,
  renderFoldedReadPlaceholder,
  renderLibraryDirectory,
  renderFrozenSummaryTag,
  sortByPriority,
} from './views.js'
import type { ImmutableSummaryView } from './views.js'

/** Tool names whose results are transient read-backs and are folded in later turns. */
export const TRANSIENT_READ_TOOLS: ReadonlySet<string> = new Set([
  'open_library',
  'get_turn_raw',
  'read_archived_output',
])

/** JSON-serializable snapshot of one session's engine state. */
export interface SerializedIndexSession {
  readonly version: 1
  readonly sessionId: string
  readonly turns: readonly RawTurnRecord[]
  readonly hot: readonly number[]
  readonly summaries: readonly FrozenSummaryRecord[]
  readonly readEvents: readonly { readonly turnId: number; readonly at: number }[]
  readonly nextTurnId: number
}

/** Internal frozen summary record once a turn leaves the hot window. */
export interface FrozenSummaryRecord {
  readonly turnId: number
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly tools: readonly string[]
  readonly keywords: readonly string[]
  readonly chars: number
  readonly frozenTag: string
  readonly weight: number
  readonly readCount: number
  readonly idleTurns: number
}

/** Per-session engine state. */
interface SessionState {
  readonly sessionId: string
  readonly turns: Map<number, RawTurnRecord>
  /** Turn ids in the active hot window, ascending. */
  readonly hot: number[]
  /** Archived immutable summaries keyed by turnId. */
  readonly summaries: Map<number, FrozenSummaryRecord>
  /** Pending immutable summaries generated at ingest but not yet archived (never exposed until frozen). */
  readonly pending: Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>
  readonly archiveRecords: Map<string, ArchivedToolRecord>
  readonly readEvents: Array<{ readonly turnId: number; readonly at: number }>
  /** Turn id -> highest turn number during which a transient read was observed (for fold-on-next-turn). */
  readonly transientReads: Array<{ readonly turnId: number; readonly ordinal: number; readonly toolName: string }>
  nextTurnId: number
}

/** One transient read observation recorded by the adapter. */
export interface TransientReadObservation {
  readonly turnId: number
  /** Monotonic ordinal supplied by the adapter for folding identity. */
  readonly ordinal?: number
  readonly toolName: string
}

/** Outcome of one archive operation. */
export interface ArchiveOutcome {
  readonly reason: ArchiveReason
  readonly archivedTurnIds: readonly number[]
  readonly hotTurnIds: readonly number[]
}

/** Result of handling one tool output through the truncation interceptor. */
export interface ToolOutputDecision {
  readonly archived: boolean
  readonly content: string
  readonly archive?: ArchivedToolRecord
}

/** Result of opening the library. */
export interface LibraryOpenResult {
  readonly text: string
  readonly matchedTurnIds: readonly number[]
}

interface MutableSessionState extends SessionState {
  turns: Map<number, RawTurnRecord>
  hot: number[]
  summaries: Map<number, FrozenSummaryRecord>
  pending: Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>
  archiveRecords: Map<string, ArchivedToolRecord>
  readEvents: Array<{ readonly turnId: number; readonly at: number }>
  transientReads: Array<{ readonly turnId: number; readonly ordinal: number; readonly toolName: string }>
  nextTurnId: number
}

/**
 * Session-isolated two-tier indexed context engine.
 */
export class IndexContextEngine {
  readonly options: ResolvedIndexContextOptions
  readonly archive: ToolOutputArchive
  private readonly sessions = new Map<string, MutableSessionState>()
  private transientOrdinal = 0

  /**
   * @param options - partial engine options; unspecified values take their defaults.
   * @param archive - tool-output archive; a default one rooted at `<tmp>/dsh-plugin-index-context` is used when omitted.
   */
  constructor(options: IndexContextOptions = {}, archive?: ToolOutputArchive) {
    this.options = resolveIndexContextOptions(options)
    this.archive = archive ?? new ToolOutputArchive(defaultArchiveRoot())
  }

  /** Create or return one session's state. */
  private state(sessionId: string): MutableSessionState {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = {
        sessionId,
        turns: new Map(),
        hot: [],
        summaries: new Map(),
        pending: new Map(),
        archiveRecords: new Map(),
        readEvents: [],
        transientReads: [],
        nextTurnId: 1,
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /** List known session ids. */
  sessionIds(): string[] {
    return [...this.sessions.keys()]
  }

  /**
   * Ingest one completed raw turn into the cold ledger and apply the archive policy.
   * @param sessionId - owning session.
   * @param turn - complete raw turn record; `turnId` must be positive and unique.
   * @returns archive decision produced by the configured mode.
   */
  ingestTurn(sessionId: string, turn: RawTurnRecord): ArchiveDecision {
    if (!Number.isSafeInteger(turn.turnId) || turn.turnId <= 0) {
      throw new Error(`index-context: turnId (${String(turn.turnId)}) must be a positive integer`)
    }
    const state = this.state(sessionId)
    if (state.turns.has(turn.turnId)) {
      throw new Error(`index-context: turn ${turn.turnId} is already in the cold ledger; raw turns are immutable`)
    }
    state.turns.set(turn.turnId, turn)
    state.hot.push(turn.turnId)
    state.hot.sort((a, b) => a - b)
    state.nextTurnId = Math.max(state.nextTurnId, turn.turnId + 1)
    // Generate the immutable per-turn summary eagerly from the model's <turn_index>
    // (or deterministic fallback) so later archival never re-reads mutable state.
    const summary = generateTurnSummary(turn, this.options.indexMaxChars)
    state.pending.set(turn.turnId, { text: summary.text, source: summary.source })
    // Deterministic time decay: every newly ingested turn ticks archived summaries
    // one idle step; after the grace window each tick lowers weight by one.
    this.advanceDecay(state)
    const toArchive = this.selectAutoArchive(state)
    if (toArchive.length === 0) return { turnIds: [], reason: 'none' }
    const reason: ArchiveReason = this.options.mode === 'rolling' ? 'rolling' : 'freeze'
    const outcome = this.archiveHot(state, toArchive, reason)
    return { turnIds: outcome.archivedTurnIds, reason }
  }

  /**
   * Adopt turn records that the live listeners never ingested.
   *
   * Callers pass every turn currently present in the session log. Records the
   * engine already knows are ignored (raw turns are immutable). Each adopted
   * record joins the hot window exactly like a normal ingestion, so a following
   * {@link overflow} archives it with everything else — this is what keeps a
   * turn that was interrupted, or that ended before the plugin mounted, from
   * being overwritten by a checkpoint while its text is still in the context.
   *
   * @param sessionId - owning session.
   * @param turns - rebuilt records, in ascending turn order.
   * @returns the adopted turn ids, ascending.
   */
  adoptTurns(sessionId: string, turns: readonly RawTurnRecord[]): number[] {
    const state = this.state(sessionId)
    const adopted: number[] = []
    for (const turn of [...turns].sort((a, b) => a.turnId - b.turnId)) {
      if (!Number.isSafeInteger(turn.turnId) || turn.turnId <= 0) continue
      if (state.turns.has(turn.turnId)) continue
      state.turns.set(turn.turnId, turn)
      state.hot.push(turn.turnId)
      state.hot.sort((a, b) => a - b)
      state.nextTurnId = Math.max(state.nextTurnId, turn.turnId + 1)
      const summary = generateTurnSummary(turn, this.options.indexMaxChars)
      state.pending.set(turn.turnId, { text: summary.text, source: summary.source })
      adopted.push(turn.turnId)
    }
    return adopted
  }

  /**
   * Force-archive the hot window except the most recent `keepTurns` turns.
   * Used for context-pressure compaction and manual `/compact`.
   * @param sessionId - owning session.
   * @param reason - archival reason tag.
   * @param keepTurns - number of newest hot turns to keep; defaults to `overflowKeepTurns`.
   * @returns archive outcome with archived and retained turn ids.
   */
  overflow(sessionId: string, reason: ArchiveReason = 'overflow', keepTurns?: number): ArchiveOutcome {
    const state = this.state(sessionId)
    const keep = Math.max(0, Math.min(Math.trunc(keepTurns ?? this.options.overflowKeepTurns), state.hot.length))
    const archiveIds = state.hot.slice(0, state.hot.length - keep)
    if (archiveIds.length === 0) {
      return { reason, archivedTurnIds: [], hotTurnIds: [...state.hot] }
    }
    return this.archiveHot(state, archiveIds, reason)
  }

  /**
   * Archive a specific list of hot turns in one shot.
   * @param sessionId - owning session.
   * @param turnIds - explicit hot turn ids; defaults to the entire hot window.
   * @param reason - archival reason tag.
   */
  archiveTurns(sessionId: string, turnIds?: readonly number[], reason: ArchiveReason = 'manual'): ArchiveOutcome {
    const state = this.state(sessionId)
    const ids = turnIds === undefined ? [...state.hot] : [...turnIds]
    return this.archiveHot(state, ids, reason)
  }

  /** Select turn ids that auto-archive after one ingestion, according to mode. */
  private selectAutoArchive(state: MutableSessionState): number[] {
    const limit = this.options.freezeTurns
    if (limit <= 0) return []
    if (this.options.mode === 'rolling') {
      // Sliding rhythm: archive oldest turns one by one so the hot window stays at `limit`.
      if (state.hot.length <= limit) return []
      return state.hot.slice(0, state.hot.length - limit)
    }
    // Freeze (default): keep the hot window untouched until it exceeds `limit`,
    // then freeze the accumulated batch in one shot, retaining only the newest turn.
    if (state.hot.length <= limit) return []
    return state.hot.slice(0, state.hot.length - 1)
  }

  /** Move turns from the hot window into frozen immutable summaries. */
  private archiveHot(state: MutableSessionState, turnIds: readonly number[], reason: ArchiveReason): ArchiveOutcome {
    const archived: number[] = []
    for (const turnId of [...turnIds].sort((a, b) => a - b)) {
      const hotIndex = state.hot.indexOf(turnId)
      if (hotIndex === -1) continue
      if (state.summaries.has(turnId)) {
        // Already frozen — never rewrite an archived summary; simply drop it from hot.
        state.hot.splice(hotIndex, 1)
        continue
      }
      const turn = state.turns.get(turnId)
      if (turn === undefined) continue
      const pending = state.pending.get(turnId) ?? generateTurnSummary(turn, this.options.indexMaxChars)
      const text = hardTruncateChars(pending.text, this.options.indexMaxChars)
      const tools = uniqueToolNames(turn)
      const keywords = extractKeywords(`${text} ${turn.userText} ${tools.join(' ')}`)
      const record: FrozenSummaryRecord = Object.freeze({
        turnId,
        text,
        source: pending.source,
        tools: Object.freeze(tools),
        keywords: Object.freeze(keywords),
        chars: Array.from(text).length,
        frozenTag: renderTurnSummaryTag(turnId, text),
        weight: this.options.initialWeight,
        readCount: 0,
        idleTurns: 0,
      })
      state.summaries.set(turnId, record)
      state.pending.delete(turnId)
      state.hot.splice(hotIndex, 1)
      archived.push(turnId)
    }
    return { reason, archivedTurnIds: archived, hotTurnIds: [...state.hot] }
  }

  /**
   * Advance the deterministic decay tick by one turn. Called once per ingested
   * turn: after `decayGraceTurns` idle turns, each tick lowers the weight by one
   * until it reaches zero, so untouched summaries sink out of the Tier-1
   * highlights while remaining fully searchable in the cold ledger.
   */
  private advanceDecay(state: MutableSessionState): void {
    for (const [turnId, record] of state.summaries) {
      const idleTurns = record.idleTurns + 1
      let weight = record.weight
      let nextIdle = idleTurns
      if (idleTurns > this.options.decayGraceTurns && weight > 0) {
        weight -= 1
        nextIdle = 0
      }
      state.summaries.set(turnId, Object.freeze({ ...record, idleTurns: nextIdle, weight }))
    }
  }

  /**
   * Mechanical read-back boost: reading a turn's raw record increments its read count and weight.
   * @param sessionId - owning session.
   * @param turnId - archived turn that was read back.
   * @returns the updated summary, or undefined when the turn is not archived.
   */
  readBack(sessionId: string, turnId: number): TurnSummary | undefined {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return undefined
    const record = state.summaries.get(turnId)
    if (record === undefined) return undefined
    const updated = Object.freeze({
      ...record,
      readCount: record.readCount + 1,
      weight: Math.min(this.options.maxWeight, record.weight + 1),
      idleTurns: 0,
    })
    state.summaries.set(turnId, updated)
    state.readEvents.push({ turnId, at: Date.now() })
    return toPublicSummary(updated)
  }

  /**
   * Read one cold-ledger raw turn with line pagination; reading boosts mechanical weight.
   * @param sessionId - owning session.
   * @param turnId - 1-based turn id.
   * @param options - 1-based line offset and line limit.
   * @returns page text and next offset, or undefined when the turn does not exist.
   */
  getTurnRaw(
    sessionId: string,
    turnId: number,
    options: { readonly offset?: number; readonly limit?: number } = {},
  ): TurnRawPage | undefined {
    const state = this.sessions.get(sessionId)
    const turn = state?.turns.get(turnId)
    if (state === undefined || turn === undefined) return undefined
    const page = paginateLines(renderRawTurnText(turn), options.offset ?? 1, options.limit ?? 120)
    if (state.summaries.has(turnId)) this.readBack(sessionId, turnId)
    return { turnId, ...page }
  }

  /**
   * Query the Tier-1 directory and matching immutable Tier-2 summaries.
   * @param sessionId - owning session.
   * @param query - optional `keyword` and `turn_range` filters (`open_library` arguments).
   * @returns rendered library text plus matched turn ids.
   */
  openLibrary(sessionId: string, query: LibraryQuery = {}): LibraryOpenResult {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      return { text: 'Library is empty: no turn has been recorded for this session yet.', matchedTurnIds: [] }
    }
    const range = parseTurnRange(query.turnRange)
    const keyword = query.keyword?.trim().toLowerCase()
    const all = [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId)
    const matched = all.filter((record) => {
      if (range !== undefined && (record.turnId < range.start || record.turnId > range.end)) return false
      if (keyword !== undefined && keyword.length > 0) {
        const haystack = `${record.text} ${record.keywords.join(' ')} ${record.tools.join(' ')}`.toLowerCase()
        if (!haystack.includes(keyword)) return false
      }
      return true
    })
    const volumes = this.buildVolumes(state, all)
    const directory = renderLibraryDirectory(volumes, all.length, state.hot.length)
    const lines: string[] = [directory]
    if (query.keyword !== undefined || range !== undefined) {
      lines.push('')
      lines.push(`Matched archived turns: ${matched.length}`)
      if (matched.length === 0) {
        lines.push('(no archived summary matches the filter; try another keyword, widen turn_range, or inspect the hot window)')
      }
      for (const record of sortByPriority(matched.map(toPublicSummary))) {
        lines.push(`- turn ${record.turnId} [w${record.weight}]: ${record.text}`)
      }
    } else {
      lines.push('')
      lines.push('All archived turn summaries (by turn_id; use get_turn_raw for full detail):')
      for (const record of all) {
        lines.push(`- turn ${record.turnId} [w${record.weight}, reads ${record.readCount}]: ${record.text}`)
      }
    }
    return { text: lines.join('\n'), matchedTurnIds: matched.map(record => record.turnId) }
  }

  /**
   * Intercept one tool output: archive it to disk when it exceeds `toolOutputMaxBytes`.
   * Built-in transient read tools are exempt to avoid recursive archiving.
   * @param sessionId - owning session.
   * @param input - tool name, call id, and complete output text.
   * @returns whether it was archived and the model-facing content to keep.
   */
  async ingestToolOutput(
    sessionId: string,
    input: { readonly toolName: string; readonly callId: string; readonly text: string },
  ): Promise<ToolOutputDecision> {
    if (TRANSIENT_READ_TOOLS.has(input.toolName)) {
      return { archived: false, content: input.text }
    }
    const bytes = Buffer.byteLength(input.text, 'utf8')
    if (bytes <= this.options.toolOutputMaxBytes) {
      return { archived: false, content: input.text }
    }
    const { archiveId, record } = await this.archive.archive({
      sessionId,
      toolName: input.toolName,
      callId: input.callId,
      text: input.text,
    })
    this.state(sessionId).archiveRecords.set(archiveId, record)
    const headBytes = Math.max(32, Math.floor(this.options.toolOutputMaxBytes * 0.35))
    const tailBytes = Math.max(32, Math.floor(this.options.toolOutputMaxBytes * 0.25))
    const preview = buildPreview(input.text, headBytes, tailBytes)
    const content = renderArchivePlaceholder({
      archiveId,
      toolName: input.toolName,
      bytes,
      lines: record.lines,
      head: preview.head,
      tail: preview.tail,
    })
    return { archived: true, content, archive: record }
  }

  /**
   * Read a paginated slice of one archived tool output.
   * @param archiveId - archive reference.
   * @param options - 1-based line offset, line limit, and optional keyword filter.
   * @returns model-facing page text and page metadata, or undefined when unknown.
   */
  async readArchivedOutput(
    archiveId: string,
    options: { readonly offset?: number; readonly limit?: number; readonly keyword?: string } = {},
  ): Promise<{ readonly text: string; readonly page: ArchivePage; readonly meta: { toolName: string; bytes: number; lines: number } } | undefined> {
    const meta = await this.archive.readMeta(archiveId)
    if (meta === undefined) return undefined
    const page = await this.archive.readPage(archiveId, options)
    if (page === undefined) return undefined
    return {
      page,
      meta: { toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines },
      text: renderArchivePageText(page, { toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines }),
    }
  }

  /**
   * Record that a transient read tool ran during `turnId`; its historical result
   * is replaced with a compact placeholder at the next turn boundary.
   * @param sessionId - owning session.
   * @param observation - turn id and tool name.
   */
  recordTransientRead(sessionId: string, observation: TransientReadObservation): void {
    const state = this.state(sessionId)
    this.transientOrdinal += 1
    state.transientReads.push({
      turnId: observation.turnId,
      ordinal: observation.ordinal ?? this.transientOrdinal,
      toolName: observation.toolName,
    })
  }

  /**
   * Collect transient read observations from turns strictly earlier than `currentTurn`.
   * @param sessionId - owning session.
   * @param currentTurn - the turn that is about to start.
   */
  transientReadsBefore(
    sessionId: string,
    currentTurn: number,
  ): Array<{ readonly turnId: number; readonly ordinal: number; readonly toolName: string }> {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    return state.transientReads.filter(entry => entry.turnId < currentTurn)
  }

  /** Build the placeholder for one folded transient read. */
  foldPlaceholder(toolName: string, turnId?: number): string {
    return renderFoldedReadPlaceholder({ toolName, ...turnId === undefined ? {} : { turnId } })
  }

  /** Return the priority view of the Tier-1 directory. */
  libraryVolumes(sessionId: string): LibraryVolume[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    return this.buildVolumes(state, [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId))
  }

  private buildVolumes(state: SessionState, sortedSummaries: readonly FrozenSummaryRecord[]): LibraryVolume[] {
    void state
    const volumes: LibraryVolume[] = []
    const size = this.options.volumeSize
    for (let index = 0; index < sortedSummaries.length; index += size) {
      const slice = sortedSummaries.slice(index, index + size)
      const first = slice[0] as FrozenSummaryRecord
      const last = slice[slice.length - 1] as FrozenSummaryRecord
      const ranked = sortByPriority(slice.map(toPublicSummary))
      const anchor = ranked[0] as TurnSummary
      const highlightBudget = Math.max(24, Math.min(90, Math.floor(this.options.indexMaxChars * 0.6)))
      const highlights = ranked
        // Turns that decayed below the initial weight sink out of the directory highlights;
        // they remain fully searchable in the cold ledger and Tier-2 summaries.
        .filter(summary => summary.weight >= this.options.initialWeight)
        .slice(0, 2)
        .map(summary => ({
          turnId: summary.turnId,
          weight: summary.weight,
          text: condenseSummaryText(summary.text, highlightBudget),
        }))
      volumes.push({
        volume: Math.floor(index / size) + 1,
        from: first.turnId,
        to: last.turnId,
        topic: condenseSummaryText(anchor.text, 60),
        highlights,
      })
    }
    return volumes
  }

  /**
   * Render the durable checkpoint text: Tier-1 directory plus immutable Tier-2 summary tags
   * in ascending `turn_id` order. Existing frozen tags are byte-stable across calls.
   * @param sessionId - owning session.
   */
  renderCheckpoint(sessionId: string): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      return renderCheckpointText({ volumes: [], totalArchived: 0, totalHot: 0, summaries: [] })
    }
    const sorted = [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId)
    const views: ImmutableSummaryView[] = sorted.map(record => ({
      turnId: record.turnId,
      text: record.text,
      source: record.source,
      frozenTag: record.frozenTag,
    }))
    return renderCheckpointText({
      volumes: this.buildVolumes(state, sorted),
      totalArchived: sorted.length,
      totalHot: state.hot.length,
      summaries: views,
    })
  }

  /**
   * Render the checkpoint text for one newly archived batch. The Tier-1
   * directory reflects the whole library as of this batch; the Tier-2 block
   * carries only the frozen tags of `turnIds`, so previously written
   * checkpoint nodes never need to be rewritten (byte-stable prefix).
   * @param sessionId - owning session.
   * @param turnIds - archived turn ids newly projected by this checkpoint.
   */
  renderBatchCheckpoint(sessionId: string, turnIds: readonly number[]): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      return renderCheckpointText({ volumes: [], totalArchived: 0, totalHot: 0, summaries: [] })
    }
    const all = [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId)
    const wanted = new Set(turnIds)
    const batch = all.filter(record => wanted.has(record.turnId))
    const views: ImmutableSummaryView[] = batch.map(record => ({
      turnId: record.turnId,
      text: record.text,
      source: record.source,
      frozenTag: record.frozenTag,
    }))
    return renderCheckpointText({
      volumes: this.buildVolumes(state, all),
      totalArchived: all.length,
      totalHot: state.hot.length,
      summaries: views,
    })
  }

  /**
   * Byte-stable Tier-2 block: the frozen summary tags only, ascending by turn_id.
   * @param sessionId - owning session.
   */
  renderImmutableSummaries(sessionId: string): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return ''
    return [...state.summaries.values()]
      .sort((a, b) => a.turnId - b.turnId)
      .map(record => renderFrozenSummaryTag(record.turnId, record.text))
      .join('\n')
  }

  /** Full public view of one turn's summary (archived or pending preview). */
  summaryOf(sessionId: string, turnId: number): TurnSummary | undefined {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return undefined
    const frozen = state.summaries.get(turnId)
    if (frozen !== undefined) return toPublicSummary(frozen)
    const pending = state.pending.get(turnId)
    if (pending === undefined) return undefined
    const turn = state.turns.get(turnId)
    return {
      turnId,
      text: pending.text,
      source: pending.source,
      tools: turn === undefined ? [] : uniqueToolNames(turn),
      keywords: [],
      chars: Array.from(pending.text).length,
      archived: false,
      weight: 0,
      readCount: 0,
      idleTurns: 0,
    }
  }

  /** All archived summaries in ascending turn order. */
  listSummaries(sessionId: string): TurnSummary[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    return [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId).map(toPublicSummary)
  }

  /** Current hot-window turn ids, ascending. */
  hotTurns(sessionId: string): number[] {
    return [...(this.sessions.get(sessionId)?.hot ?? [])]
  }

  /** Archived turn ids, ascending. */
  archivedTurns(sessionId: string): number[] {
    return [...(this.sessions.get(sessionId)?.summaries.keys() ?? [])].sort((a, b) => a - b)
  }

  /** Raw ledger size for one session. */
  ledgerSize(sessionId: string): number {
    return this.sessions.get(sessionId)?.turns.size ?? 0
  }

  /** Whether one turn exists in the lossless cold ledger. */
  hasRawTurn(sessionId: string, turnId: number): boolean {
    return this.sessions.get(sessionId)?.turns.has(turnId) ?? false
  }

  /** Whether any state exists for this session id. */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /**
   * Serialize one session's complete engine state for persistence across plugin reloads.
   * @param sessionId - owning session.
   * @returns JSON-serializable snapshot, or undefined when the session is unknown.
   */
  snapshotSession(sessionId: string): SerializedIndexSession | undefined {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return undefined
    return {
      version: 1,
      sessionId,
      turns: [...state.turns.values()].sort((a, b) => a.turnId - b.turnId),
      hot: [...state.hot],
      summaries: [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId),
      readEvents: state.readEvents.map(entry => ({ ...entry })),
      nextTurnId: state.nextTurnId,
    }
  }

  /**
   * Restore a session snapshot produced by {@link snapshotSession}. Existing
   * session state is never overwritten.
   * @param snapshot - untrusted JSON value.
   * @returns true when a snapshot was restored.
   */
  restoreSession(snapshot: unknown): boolean {
    if (typeof snapshot !== 'object' || snapshot === null) return false
    const raw = snapshot as {
      version?: unknown
      sessionId?: unknown
      turns?: unknown
      hot?: unknown
      summaries?: unknown
      readEvents?: unknown
      nextTurnId?: unknown
    }
    if (raw.version !== 1 || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return false
    if (!Array.isArray(raw.turns) || !Array.isArray(raw.hot) || !Array.isArray(raw.summaries)) return false
    if (this.sessions.has(raw.sessionId)) return false
    const state = this.state(raw.sessionId)
    const rawSummaries = raw.summaries as Array<Partial<FrozenSummaryRecord>>
    for (const candidate of raw.turns as RawTurnRecord[]) {
      if (typeof candidate !== 'object' || candidate === null || !Number.isSafeInteger(candidate.turnId) || candidate.turnId <= 0) continue
      state.turns.set(candidate.turnId, candidate)
      if (!rawSummaries.some(summary => summary?.turnId === candidate.turnId)) {
        const summary = generateTurnSummary(candidate, this.options.indexMaxChars)
        state.pending.set(candidate.turnId, { text: hardTruncateChars(summary.text, this.options.indexMaxChars), source: summary.source })
      }
    }
    state.hot.splice(0, state.hot.length, ...(raw.hot as number[]).filter(id => Number.isSafeInteger(id) && state.turns.has(id)))
    for (const summary of rawSummaries) {
      if (typeof summary !== 'object' || summary === null || !Number.isSafeInteger(summary.turnId) || (summary.turnId as number) <= 0) continue
      if (typeof summary.text !== 'string') continue
      const text = hardTruncateChars(summary.text, this.options.indexMaxChars)
      const tools = Array.isArray(summary.tools)
        ? (summary.tools as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const keywords = Array.isArray(summary.keywords)
        ? (summary.keywords as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const turnId = summary.turnId as number
      const frozen: FrozenSummaryRecord = Object.freeze({
        turnId,
        text,
        source: summary.source === 'model' ? 'model' : 'fallback',
        tools: Object.freeze(tools),
        keywords: Object.freeze(keywords),
        chars: Array.from(text).length,
        frozenTag: renderTurnSummaryTag(turnId, text),
        weight: typeof summary.weight === 'number' && Number.isSafeInteger(summary.weight)
          ? Math.max(0, Math.min(this.options.maxWeight, summary.weight))
          : this.options.initialWeight,
        readCount: typeof summary.readCount === 'number' && Number.isSafeInteger(summary.readCount) ? Math.max(0, summary.readCount) : 0,
        idleTurns: typeof summary.idleTurns === 'number' && Number.isSafeInteger(summary.idleTurns) ? Math.max(0, summary.idleTurns) : 0,
      })
      state.summaries.set(turnId, frozen)
      state.pending.delete(turnId)
    }
    if (Array.isArray(raw.readEvents)) {
      for (const entry of raw.readEvents as Array<{ turnId?: unknown; at?: unknown }>) {
        if (typeof entry?.turnId === 'number' && typeof entry?.at === 'number') {
          state.readEvents.push({ turnId: entry.turnId, at: entry.at })
        }
      }
    }
    const nextTurnId = raw.nextTurnId
    state.nextTurnId = typeof nextTurnId === 'number' && Number.isSafeInteger(nextTurnId) && nextTurnId > 0
      ? nextTurnId
      : Math.max(1, ...[...state.turns.keys()].map(id => id + 1))
    return true
  }

  /** Current mode. */
  get mode(): IndexMode {
    return this.options.mode
  }

  /** Configured archive threshold in bytes. */
  get toolOutputMaxBytes(): number {
    return this.options.toolOutputMaxBytes
  }

  /** Configured hard index character budget. */
  get indexMaxChars(): number {
    return this.options.indexMaxChars
  }

  /** Configured freeze window threshold. */
  get freezeTurns(): number {
    return this.options.freezeTurns
  }
}

/** Convert a frozen internal record into its public view. */
function toPublicSummary(record: FrozenSummaryRecord): TurnSummary {
  return {
    turnId: record.turnId,
    text: record.text,
    source: record.source,
    tools: record.tools,
    keywords: record.keywords,
    chars: record.chars,
    archived: true,
    weight: record.weight,
    readCount: record.readCount,
    idleTurns: record.idleTurns,
  }
}

/** Default archive root: `DSH_HOME` (or `~/.dsh`) `index-context/archive`. */
function defaultArchiveRoot(): string {
  const home = process.env.DSH_HOME
  if (home !== undefined && home.length > 0) return `${home}/plugins/index-context`
  const osHome = process.env.USERPROFILE ?? process.env.HOME ?? process.cwd()
  return `${osHome}/.dsh/plugins/index-context`
}

export {
  DEFAULT_FREEZE_TURNS,
  DEFAULT_INDEX_MAX_CHARS,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
}
