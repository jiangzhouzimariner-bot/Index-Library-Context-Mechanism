/**
 * Pure TypeScript two-tier indexed context engine.
 *
 * The engine owns one session-isolated state machine:
 * - **Cold raw ledger**: lossless raw turn records, addressable by `turn_id`.
 * - **Tier-1 immutable turn summaries**: one frozen `<turn_summary>` per archived turn.
 *   Append-only: once written into the resident prefix a summary is never edited,
 *   reworded, reordered, or annotated with a changing score.
 * - **Tier-2 libraries**: high-density, named digests of contiguous Tier-1 ranges.
 *   A library has no parent; libraries only merge sideways.
 * - **Active hot window**: the most recent turns, kept verbatim.
 * - **Disk recall metadata**: a per-turn `recall_count` that never appears in the
 *   resident prefix; it only ranks tool output and feeds the deterministic library
 *   name, and is snapshotted as ignorable metadata when a library is packed.
 *
 * Two rules keep the KV-cache prefix intact:
 * 1. the resident text for a given archive state is a pure function of the frozen
 *    summaries and libraries, so batch `k + 1` always starts with batch `k`;
 * 2. recall counters never reach that text.
 *
 * It never imports any host runtime package.
 *
 * @module index-library-context-mechanism/core/engine
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ToolOutputArchive } from './archive.js'
import {
  extractKeywords,
  generateBackfilledSummary,
  generateTurnSummary,
  hardTruncateChars,
  normalizeSummaryText,
  renderTurnSummaryTag,
  sanitizeSummaryBody,
  truncateSummaryKeepingFixedParts,
  uniqueToolNames,
} from './summarizer.js'
import { paginateLines, renderRawTurnText } from './turn.js'
import {
  hotWindowCapacity,
  isLiveIndexContextOptions,
  resolveIndexContextOptions,
} from './types.js'
import type {
  ArchiveDecision,
  ArchivePage,
  ArchiveReason,
  ArchivedToolRecord,
  IndexContextOptions,
  IndexMode,
  LibraryOpenResult,
  LibraryQuery,
  LibraryRecord,
  RawTurnRecord,
  ResolvedIndexContextOptions,
  TurnRawPage,
  TurnSummary,
} from './types.js'
import {
  buildPreview,
  condenseSummaryText,
  escapeCheckpointMarker,
  renderArchivePageText,
  renderArchivePlaceholder,
  renderCheckpointText,
  renderFoldedReadPlaceholder,
  sortByRecall,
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
  readonly version: 2
  readonly sessionId: string
  readonly turns: readonly RawTurnRecord[]
  readonly hot: readonly number[]
  readonly summaries: readonly SerializedFrozenSummary[]
  readonly libraries: readonly LibraryRecord[]
  readonly recall: readonly { readonly turnId: number; readonly count: number }[]
  readonly pending?: readonly SerializedPendingSummary[]
}

/** Compact persisted form of a pending (not yet frozen) model-backfilled summary. */
export interface SerializedPendingSummary {
  readonly turnId: number
  readonly text: string
  readonly source: 'model' | 'fallback'
}

/** Compact persisted form of a frozen summary: `frozenTag` is re-derived on restore. */
export type SerializedFrozenSummary = Omit<FrozenSummaryRecord, 'frozenTag'>

/** Internal frozen Tier-1 summary record. */
export interface FrozenSummaryRecord {
  readonly turnId: number
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly tools: readonly string[]
  readonly keywords: readonly string[]
  readonly chars: number
  readonly frozenTag: string
  readonly recalledTurnIds: readonly number[]
}

/** Per-session engine state. */
interface SessionState {
  readonly sessionId: string
  turns: Map<number, RawTurnRecord>
  /** Turn ids in the active hot window, ascending. */
  hot: number[]
  /** Frozen Tier-1 summaries keyed by turnId, ascending when read. */
  summaries: Map<number, FrozenSummaryRecord>
  /** Pending Tier-1 summaries generated at ingest but not yet frozen. */
  pending: Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>
  /** Tier-2 libraries, ascending by `from`. */
  libraries: LibraryRecord[]
  /** Turns folded into a library: their Tier-1 tag left the prefix. */
  folded: Set<number>
  /** Disk-side mechanical recall counters. Never rendered into the prefix. */
  recall: Map<number, number>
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

/** Options for one full collision pack. */
export interface PackLibraryOptions {
  /**
   * Turn ids whose Tier-1 summaries stay resident in the checkpoint instead of
   * being folded into the packed library. The overflow path passes the
   * interrupted open turn here so earlier turns go into the library while the
   * interrupted turn's summary remains visible after the retry. The ids must
   * form a contiguous trailing suffix of the frozen turns.
   */
  readonly keepResidentTurnIds?: readonly number[]
  /** Optional host-written Tier-2 library index text; bounded and sanitized by the engine. */
  readonly libraryName?: string
}

/** Result of one full context-overflow pack. */
export interface PackOutcome {
  readonly packedLibraries: readonly LibraryRecord[]
  readonly archivedTurnIds: readonly number[]
  readonly hotTurnIds: readonly number[]
  /** Summaries kept resident outside the library (the interrupted turn, if any). */
  readonly residentTurnIds: readonly number[]
  /**
   * The mechanical recall-weight line (`[库内回读权重: …]`) the pack prompt
   * carries, derived from the disk recall counters. Empty when nothing was
   * recalled. It is never part of the resident prefix.
   */
  readonly weights: string
}

/** Called with the compact snapshot of a session before it is evicted from memory. */
export type SessionEvictionListener = (snapshot: SerializedIndexSession) => void

/**
 * Session-isolated two-tier indexed context engine.
 */
export class IndexContextEngine {
  readonly options: ResolvedIndexContextOptions
  readonly archive: ToolOutputArchive
  private readonly sessions = new Map<string, SessionState>()
  private readonly onEvict?: SessionEvictionListener

  /**
   * @param options - partial engine options; unspecified values take their defaults.
   * @param archive - tool-output archive; a default one rooted under the data home is used when omitted.
   * @param onEvict - optional listener that receives the snapshot of a session evicted by `maxSessions`.
   */
  constructor(options: IndexContextOptions = {}, archive?: ToolOutputArchive, onEvict?: SessionEvictionListener) {
    this.options = isLiveIndexContextOptions(options) ? options : resolveIndexContextOptions(options)
    this.archive = archive ?? new ToolOutputArchive(defaultArchiveRoot())
    this.onEvict = onEvict
  }

  /** Create or return one session's state, evicting the oldest session when the cap is reached. */
  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      this.evictForNewSession(sessionId)
      state = {
        sessionId,
        turns: new Map(),
        hot: [],
        summaries: new Map(),
        pending: new Map(),
        libraries: [],
        folded: new Set(),
        recall: new Map(),
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /** Evict earliest-created sessions until a new one fits under `maxSessions`. */
  private evictForNewSession(incomingId: string): void {
    while (this.sessions.size >= this.options.maxSessions) {
      const oldest = this.sessions.keys().next().value as string | undefined
      if (oldest === undefined || oldest === incomingId) break
      const snapshot = this.snapshotSession(oldest)
      this.sessions.delete(oldest)
      if (snapshot !== undefined) {
        try {
          this.onEvict?.(snapshot)
        } catch {
          // An eviction listener failure must not break session creation.
        }
      }
    }
  }

  /**
   * Drop one session's in-memory state, handing its snapshot to the eviction
   * listener when one was supplied. The caller is responsible for any disk
   * persistence.
   * @param sessionId - owning session.
   * @returns true when a session was present and removed.
   */
  evictSession(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) return false
    const snapshot = this.snapshotSession(sessionId)
    this.sessions.delete(sessionId)
    if (snapshot !== undefined) {
      try {
        this.onEvict?.(snapshot)
      } catch {
        // Ignore listener failures.
      }
    }
    return true
  }

  /** List known session ids. */
  sessionIds(): string[] {
    return [...this.sessions.keys()]
  }

  /** Drop all in-memory session states without invoking the eviction listener. */
  clearSessions(): void {
    this.sessions.clear()
  }

  /**
   * Ingest one completed raw turn into the cold ledger and apply the window policy.
   * @param sessionId - owning session.
   * @param turn - complete raw turn record; `turnId` must be positive and unique.
   * @returns archive decision produced by the configured mode.
   */
  ingestTurn(sessionId: string, turn: RawTurnRecord): ArchiveDecision {
    if (!Number.isSafeInteger(turn.turnId) || turn.turnId <= 0) {
      throw new Error(`index-library-context-mechanism: turnId (${String(turn.turnId)}) must be a positive integer`)
    }
    const state = this.state(sessionId)
    const existing = state.turns.get(turn.turnId)
    if (existing !== undefined) {
      // A partial record was adopted before an interrupted turn finished. When
      // the completed record finally arrives, replace the raw record (keeping
      // both recall anchors) and refresh its pending summary if it is not frozen.
      if (existing.partial !== true || turn.partial === true) {
        throw new Error(`index-library-context-mechanism: turn ${turn.turnId} is already in the cold ledger; raw turns are immutable`)
      }
      const recalled = [...new Set([...(existing.recalledTurnIds ?? []), ...(turn.recalledTurnIds ?? [])])]
        .sort((a, b) => a - b)
      const completed: RawTurnRecord = Object.freeze({
        ...turn,
        ...recalled.length === 0 ? {} : { recalledTurnIds: Object.freeze(recalled) },
      })
      state.turns.set(turn.turnId, completed)
      if (!state.summaries.has(turn.turnId)) {
        const summary = generateTurnSummary(completed, this.options.indexMaxChars)
        state.pending.set(turn.turnId, { text: summary.text, source: summary.source })
      }
      return { turnIds: [], reason: 'none' }
    }
    this.recordTurn(state, turn)
    const toArchive = this.selectAutoArchive(state)
    if (toArchive.length === 0) return { turnIds: [], reason: 'none' }
    const reason: ArchiveReason = this.options.mode === 'rolling' ? 'rolling' : 'freeze'
    const outcome = this.archiveHot(state, toArchive, reason)
    return { turnIds: outcome.archivedTurnIds, reason }
  }

  /** Store one raw turn and generate its pending Tier-1 summary. */
  private recordTurn(state: SessionState, turn: RawTurnRecord): void {
    state.turns.set(turn.turnId, turn)
    state.hot.push(turn.turnId)
    state.hot.sort((a, b) => a - b)
    // The summary is generated once, at ingest, from the model's <turn_index>
    // (or the deterministic fallback), so freezing it later never re-reads
    // mutable state and never changes a byte.
    const summary = generateTurnSummary(turn, this.options.indexMaxChars)
    state.pending.set(turn.turnId, { text: summary.text, source: summary.source })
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
      this.recordTurn(state, turn)
      adopted.push(turn.turnId)
    }
    return adopted
  }

  /** Whether the ledger holds only a partial (interrupted) record for one turn. */
  isPartialTurn(sessionId: string, turnId: number): boolean {
    return this.sessions.get(sessionId)?.turns.get(turnId)?.partial === true
  }

  /**
   * Force-archive the hot window, optionally keeping the newest `keepTurns`.
   * Used for manual `/compact` and provider-overflow recovery.
   * @param sessionId - owning session.
   * @param reason - archival reason tag.
   * @param keepTurns - number of newest hot turns to keep; defaults to 0.
   * @returns archive outcome with archived and retained turn ids.
   */
  overflow(sessionId: string, reason: ArchiveReason = 'overflow', keepTurns = 0): ArchiveOutcome {
    const state = this.state(sessionId)
    const keep = Math.max(0, Math.min(Math.trunc(keepTurns), state.hot.length))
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

  /**
   * Select the turns that auto-archive after one ingestion.
   *
   * `freeze` (default) fills the hot window to `2n`; when turn `2n` completes
   * (and every `n` turns after: `3n`, `4n`, …) the oldest `n` turns freeze at
   * once and the newest `n` stay hot. The prefix therefore moves only once per
   * `n` turns, which is what keeps a prefix KV cache warm.
   *
   * `rolling` archives the oldest turn every turn, so the window stays flat and
   * the prefix changes on every turn — cache hits drop accordingly.
   */
  private selectAutoArchive(state: SessionState): number[] {
    const n = this.options.hotWindowTurns
    if (this.options.mode === 'rolling') {
      if (state.hot.length <= n) return []
      return state.hot.slice(0, state.hot.length - n)
    }
    if (state.hot.length < hotWindowCapacity(this.options)) return []
    // Normally `hot.length === 2n` here, leaving the newest `n`. If config or a
    // restored snapshot put the window above capacity, drain every excess turn
    // in one batch rather than dirtying the prefix on several consecutive turns.
    return state.hot.slice(0, state.hot.length - n)
  }

  /** Move turns from the hot window into frozen Tier-1 summaries. */
  private archiveHot(state: SessionState, turnIds: readonly number[], reason: ArchiveReason): ArchiveOutcome {
    const archived: number[] = []
    for (const turnId of [...turnIds].sort((a, b) => a - b)) {
      const hotIndex = state.hot.indexOf(turnId)
      if (hotIndex === -1) continue
      if (state.summaries.has(turnId)) {
        // Already frozen — never rewrite an archived summary; just drop it from hot.
        state.hot.splice(hotIndex, 1)
        continue
      }
      const turn = state.turns.get(turnId)
      if (turn === undefined) continue
      const pending = state.pending.get(turnId) ?? generateTurnSummary(turn, this.options.indexMaxChars)
      // Re-bound under the current budget (live config can shrink indexMaxChars
      // after ingest) while keeping the code-authored fixed parts whole.
      const text = truncateSummaryKeepingFixedParts(pending.text, this.options.indexMaxChars)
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
        recalledTurnIds: Object.freeze([...(turn.recalledTurnIds ?? [])]),
      })
      state.summaries.set(turnId, record)
      state.pending.delete(turnId)
      state.hot.splice(hotIndex, 1)
      archived.push(turnId)
    }
    return { reason, archivedTurnIds: archived, hotTurnIds: [...state.hot] }
  }

  /**
   * Record one mechanical read-back on disk.
   *
   * This is the only place a recall counter moves. It never touches a frozen
   * summary, so the resident prefix cannot change because of a retrieval.
   * @param sessionId - owning session.
   * @param turnId - turn that was read back.
   * @returns the new recall count, or 0 when the turn is unknown.
   */
  readBack(sessionId: string, turnId: number): number {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return 0
    if (!state.turns.has(turnId)) return 0
    const next = (state.recall.get(turnId) ?? 0) + 1
    state.recall.set(turnId, next)
    return next
  }

  /** Disk-side recall count for one turn. */
  recallCount(sessionId: string, turnId: number): number {
    return this.sessions.get(sessionId)?.recall.get(turnId) ?? 0
  }

  /**
   * Read one cold-ledger raw turn with line pagination.
   *
   * Reading increments the disk recall counter; it never edits a summary.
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
    this.readBack(sessionId, turnId)
    return { turnId, ...page }
  }

  /**
   * Open one Tier-2 library, or list the libraries when no id is given.
   *
   * The result is a read-side view: it may rank by recall, because it is a tool
   * result, not the resident prefix. Expanding a library does not bump recall
   * counters — only an actual `get_turn_raw` read counts as a read-back.
   * @param sessionId - owning session.
   * @param query - optional `libraryId`.
   * @returns rendered library text plus the matched turn ids.
   */
  openLibrary(sessionId: string, query: LibraryQuery = {}): LibraryOpenResult {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      return { text: 'No library exists for this session yet.', matchedTurnIds: [] }
    }
    const wanted = query.libraryId?.trim()
    if (wanted === undefined || wanted.length === 0) {
      return { text: this.renderLibraryList(state), matchedTurnIds: [] }
    }
    const library = state.libraries.find(item => item.libraryId === wanted)
    if (library === undefined) {
      const known = state.libraries.map(item => item.libraryId).join(', ')
      return {
        text: `Unknown library_id "${wanted}". Known libraries: ${known.length === 0 ? '(none yet)' : known}`,
        matchedTurnIds: [],
      }
    }
    const summaries = library.turnIds
      .map(turnId => state.summaries.get(turnId))
      .filter((record): record is FrozenSummaryRecord => record !== undefined)
      .map(record => this.toPublic(state, record))
    const ranked = sortByRecall(summaries)
    const lines: string[] = [
      `Library ${library.libraryId} · turns ${library.from}-${library.to}`,
      `Name: ${library.name}`,
      '',
      'Tier-1 turn summaries in this library, most recalled first:',
    ]
    for (const summary of ranked) {
      lines.push(`- turn ${summary.turnId} [recalled ${summary.recallCount}x]: ${summary.text}`)
    }
    return { text: lines.join('\n'), libraryId: library.libraryId, matchedTurnIds: ranked.map(item => item.turnId) }
  }

  /** List every library with its turn range and density name. */
  private renderLibraryList(state: SessionState): string {
    if (state.libraries.length === 0) {
      return 'No library has been packed yet. Tier-1 turn summaries are still resident; call get_turn_raw with a turn id to read one verbatim.'
    }
    const lines = ['Libraries (call open_library with a library_id to expand one):']
    for (const library of state.libraries) {
      lines.push(`- ${library.libraryId} · turns ${library.from}-${library.to} · ${library.name}`)
    }
    return lines.join('\n')
  }

  /**
   * Pack the archive into a single Tier-2 library and freeze every hot turn.
   *
   * This is the "collision" path: context overflow, or an explicit `/compact`.
   * It is the only operation allowed to change the library block, and the only
   * one that folds Tier-1 summaries into a library.
   *
   * By default every summary is folded into the library. The overflow path
   * passes the interrupted open turn in `keepResidentTurnIds`: earlier turns
   * merge into the library while that turn's Tier-1 summary stays resident in
   * the checkpoint so the model can continue after the retry.
   *
   * @param sessionId - owning session.
   * @param options - optional resident-turn exception.
   * @returns the packed library, the frozen turns, the resident turns, and the remaining hot turns.
   */
  packLibrary(sessionId: string, options: PackLibraryOptions = {}): PackOutcome {
    const state = this.state(sessionId)
    const toFreeze = state.hot.filter(turnId => !state.summaries.has(turnId))
    const outcome = toFreeze.length === 0
      ? { reason: 'overflow' as ArchiveReason, archivedTurnIds: [] as readonly number[], hotTurnIds: [...state.hot] }
      : this.archiveHot(state, toFreeze, 'overflow')
    const all = [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId)
    const weights = this.renderPackWeights(sessionId)
    if (all.length === 0) {
      return {
        packedLibraries: [...state.libraries],
        archivedTurnIds: outcome.archivedTurnIds,
        hotTurnIds: [...state.hot],
        residentTurnIds: [],
        weights,
      }
    }
    // The resident exception must be a contiguous trailing suffix of the frozen
    // turns (the interrupted open turn); anything else would produce a library
    // whose range label covers a turn it does not contain.
    const frozenIds = all.map(record => record.turnId)
    const requested = [...new Set(options.keepResidentTurnIds ?? [])]
    let residentCount = 0
    for (const turnId of requested) {
      const index = frozenIds.indexOf(turnId)
      if (index === -1) continue
      if (index < frozenIds.length - requested.length) {
        throw new Error(`index-library-context-mechanism: keepResidentTurnIds must be a trailing suffix of the frozen turns (got ${turnId})`)
      }
      residentCount += 1
    }
    const resident = new Set(frozenIds.slice(frozenIds.length - residentCount))
    const residentTurnIds = [...resident].sort((a, b) => a - b)
    const libraryRecords = all.filter(record => !resident.has(record.turnId))
    // Rebuild the fold set from the new library membership so a resident turn
    // is rendered as an immutable Tier-1 tag in the checkpoint.
    state.folded.clear()
    if (libraryRecords.length === 0) {
      state.libraries.splice(0, state.libraries.length)
      return {
        packedLibraries: [],
        archivedTurnIds: outcome.archivedTurnIds,
        hotTurnIds: [...state.hot],
        residentTurnIds,
        weights,
      }
    }
    const turnIds = libraryRecords.map(record => record.turnId)
    const recallCount = turnIds.reduce((sum, turnId) => sum + (state.recall.get(turnId) ?? 0), 0)
    const previous = state.libraries.length === 1 ? state.libraries[0] : undefined
    const unchanged = previous !== undefined
      && previous.turnIds.length === turnIds.length
      && previous.turnIds.every((turnId, index) => turnId === turnIds[index])
      && residentTurnIds.length === (all.length - previous.turnIds.length)
    const providedName = options.libraryName === undefined ? '' : this.boundedLibraryName(options.libraryName)
    // A repeated pack over the same membership keeps the existing library index
    // (including a model-written one) byte-for-byte instead of rewriting it.
    const name = providedName.length > 0
      ? providedName
      : unchanged ? previous.name : this.libraryName(state, libraryRecords)
    const source = providedName.length > 0
      ? 'model' as const
      : unchanged ? previous.source : 'fallback' as const
    const library: LibraryRecord = Object.freeze({
      libraryId: libraryIdOf(turnIds),
      name,
      source,
      from: turnIds[0] as number,
      to: turnIds[turnIds.length - 1] as number,
      turnIds: Object.freeze(turnIds),
      recallCount,
      packedAt: unchanged ? previous.packedAt : Date.now(),
    })
    // Libraries merge sideways: a pack replaces the library block wholesale and
    // folds every non-resident Tier-1 tag into the new library. There is no parent directory.
    state.libraries.splice(0, state.libraries.length, library)
    for (const turnId of turnIds) state.folded.add(turnId)
    return {
      packedLibraries: [library],
      archivedTurnIds: outcome.archivedTurnIds,
      hotTurnIds: [...state.hot],
      residentTurnIds,
      weights,
    }
  }

  /**
   * High-density library name: the highest-recall summaries, condensed.
   *
   * Ranking is by disk recall count first (the same mechanical signal the
   * pack prompt carries), then by summary length, then by turn id — so the
   * library name always points at what the agent actually re-read.
   */
  private libraryName(state: SessionState, records: readonly FrozenSummaryRecord[]): string {
    const recallOf = (record: FrozenSummaryRecord): number => state.recall.get(record.turnId) ?? 0
    const ranked = [...records]
      .sort((a, b) => recallOf(b) - recallOf(a) || b.chars - a.chars || a.turnId - b.turnId)
      .slice(0, 3)
    const budget = Math.max(24, Math.min(72, Math.floor(this.options.indexMaxChars * 0.45)))
    const digest = ranked.map(record => condenseSummaryText(record.text, budget)).join(' / ')
    return hardTruncateChars(digest, this.options.indexMaxChars)
  }

  /** Normalize, sanitize, and bound a host-written library index text. */
  private boundedLibraryName(name: string): string {
    const clean = normalizeSummaryText(name)
    if (clean.length === 0) return ''
    return hardTruncateChars(sanitizeSummaryBody(clean), this.options.indexMaxChars)
  }

  /**
   * Render the recall-weight snapshot recorded when a library is packed.
   *
   * The pack is a deterministic, zero-LLM merge: Tier-1 summaries are kept
   * verbatim and the library name is ranked by recall counts. This weight line
   * is stored as ignorable pack metadata (never part of the resident prefix and
   * never sent to a model).
   * @param sessionId - owning session.
   * @returns the weight line, or an empty string when nothing was recalled.
   */
  renderPackWeights(sessionId: string): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return ''
    const ranked = [...state.recall.entries()]
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    if (ranked.length === 0) return ''
    const parts = ranked.map(([turnId, count]) => `Turn ${turnId} (被回读 ${count}次)`)
    return `[库内回读权重: ${parts.join(', ')}]`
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
    // The placeholder must be smaller than the original output; otherwise
    // archiving would grow the context. Measure the fixed template first with
    // an archive id of the real length, then allocate previews only from the
    // remaining budget (never above the configured threshold when it fits).
    const lines = input.text.length === 0 ? 0 : input.text.split('\n').length
    const toolName = input.toolName.length > 64 ? `${input.toolName.slice(0, 63)}…` : input.toolName
    const placeholder = (archiveId: string, head: string, tail: string): string => renderArchivePlaceholder({
      archiveId,
      toolName,
      bytes,
      lines,
      head,
      tail,
    })
    const templateBytes = Buffer.byteLength(placeholder('arc_000000000000_000000', '', ''), 'utf8')
    if (templateBytes >= bytes) {
      return { archived: false, content: input.text }
    }
    const { archiveId, record } = await this.archive.archive({
      sessionId,
      toolName: input.toolName,
      callId: input.callId,
      text: input.text,
    })
    const target = Math.max(templateBytes, Math.min(bytes - 1, this.options.toolOutputMaxBytes))
    const room = Math.max(0, target - templateBytes)
    let headBytes = Math.floor(room * 0.6)
    let tailBytes = Math.floor(room * 0.4)
    const render = (h: number, t: number): string => {
      const preview = buildPreview(input.text, h, t)
      return placeholder(archiveId, preview.head, preview.tail)
    }
    let content = render(headBytes, tailBytes)
    let contentBytes = Buffer.byteLength(content, 'utf8')
    while (contentBytes > target && (headBytes > 0 || tailBytes > 0)) {
      if (headBytes >= tailBytes) headBytes = Math.floor(headBytes / 2)
      else tailBytes = Math.floor(tailBytes / 2)
      content = render(headBytes, tailBytes)
      contentBytes = Buffer.byteLength(content, 'utf8')
    }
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
    options: { readonly offset?: number; readonly limit?: number; readonly keyword?: string; readonly sessionId?: string } = {},
  ): Promise<{ readonly text: string; readonly page: ArchivePage; readonly meta: { toolName: string; bytes: number; lines: number } } | undefined> {
    const meta = await this.archive.readMeta(archiveId)
    if (meta === undefined) return undefined
    if (options.sessionId !== undefined && meta.sessionId !== options.sessionId) return undefined
    const page = await this.archive.readPage(archiveId, options)
    if (page === undefined) return undefined
    return {
      page,
      meta: { toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines },
      text: renderArchivePageText(page, { toolName: meta.toolName, bytes: meta.bytes, lines: meta.lines }),
    }
  }

  /** Build the placeholder for one folded transient read. */
  foldPlaceholder(toolName: string, turnId?: number): string {
    return renderFoldedReadPlaceholder({ toolName, ...turnId === undefined ? {} : { turnId } })
  }

  /** Tier-2 libraries, ascending. */
  libraries(sessionId: string): LibraryRecord[] {
    return [...(this.sessions.get(sessionId)?.libraries ?? [])]
  }

  /**
   * Render the resident checkpoint: library block, then Tier-1 summaries.
   *
   * The output is a pure function of the frozen state, so two calls with the same
   * archive always return identical bytes, and a later batch extends the earlier
   * text instead of rewriting it.
   * @param sessionId - owning session.
   */
  renderCheckpoint(sessionId: string): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return renderCheckpointText({ libraries: [], summaries: [] })
    return renderCheckpointText({
      libraries: state.libraries,
      summaries: this.residentViews(state),
    })
  }

  /**
   * Render the checkpoint for one newly frozen batch.
   *
   * The new node carries the library block plus only the tags of `turnIds` that
   * are NOT folded into a library, so a previously written node never has to be
   * rewritten. The tags themselves are the exact frozen strings, which is what
   * makes the concatenation append-only.
   *
   * After a collision pack only a kept-resident interrupted turn stays outside
   * the library (`!state.folded`), so a collision batch yields either a
   * library-only checkpoint or the library plus that resident Tier-1 tag — the
   * folded tags must not reappear as standalone summaries in the new node.
   * @param sessionId - owning session.
   * @param turnIds - turns covered by this checkpoint.
   * @param options.includeLibraries - set false when a region checkpoint does
   *   not shadow the existing library checkpoint node.
   */
  renderBatchCheckpoint(
    sessionId: string,
    turnIds: readonly number[],
    options: { readonly includeLibraries?: boolean } = {},
  ): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return renderCheckpointText({ libraries: [], summaries: [] })
    const wanted = new Set(turnIds)
    const batch = [...state.summaries.values()]
      .filter(record => wanted.has(record.turnId) && !state.folded.has(record.turnId))
      .sort((a, b) => a.turnId - b.turnId)
    return renderCheckpointText({
      libraries: options.includeLibraries === false ? [] : state.libraries,
      summaries: batch.map(record => toView(record)),
    })
  }

  /** Tier-1 summaries currently resident in the prefix (not folded into a library). */
  private residentViews(state: SessionState): ImmutableSummaryView[] {
    return [...state.summaries.values()]
      .filter(record => !state.folded.has(record.turnId))
      .sort((a, b) => a.turnId - b.turnId)
      .map(record => toView(record))
  }

  /**
   * Byte-stable Tier-1 block: the frozen summary tags only, ascending by turn_id.
   * @param sessionId - owning session.
   */
  renderImmutableSummaries(sessionId: string): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return ''
    return this.residentViews(state).map(view => view.frozenTag).join('\n')
  }

  /** Full public view of one turn's summary (archived or pending preview). */
  summaryOf(sessionId: string, turnId: number): TurnSummary | undefined {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return undefined
    const frozen = state.summaries.get(turnId)
    if (frozen !== undefined) return this.toPublic(state, frozen)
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
      recalledTurnIds: turn?.recalledTurnIds ?? [],
      recallCount: state.recall.get(turnId) ?? 0,
    }
  }

  /**
   * Hot-window turns whose Tier-1 summary is still the deterministic fallback
   * placeholder (no model-authored `<turn_index>`). A host may ask a model to
   * backfill these before the window rotation freezes them.
   */
  fallbackPendingTurns(sessionId: string): RawTurnRecord[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    const result: RawTurnRecord[] = []
    for (const [turnId, pending] of [...state.pending.entries()].sort(([a], [b]) => a - b)) {
      if (pending.source !== 'fallback' || state.summaries.has(turnId)) continue
      const turn = state.turns.get(turnId)
      if (turn !== undefined) result.push(turn)
    }
    return result
  }

  /**
   * Replace one pending fallback summary with model-written text. Frozen
   * summaries and model-authored pending summaries are never rewritten.
   * @returns true when the pending summary was replaced.
   */
  backfillPendingSummary(sessionId: string, turnId: number, text: string): boolean {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return false
    if (state.summaries.has(turnId)) return false
    const pending = state.pending.get(turnId)
    const turn = state.turns.get(turnId)
    if (pending === undefined || turn === undefined || pending.source !== 'fallback') return false
    if (normalizeSummaryText(text).length === 0) return false
    const next = generateBackfilledSummary(turn, text, this.options.indexMaxChars)
    if (next.text.length === 0) return false
    state.pending.set(turnId, { text: next.text, source: next.source })
    return true
  }

  /** All frozen summaries in ascending turn order. */
  listSummaries(sessionId: string): TurnSummary[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    return [...state.summaries.values()]
      .sort((a, b) => a.turnId - b.turnId)
      .map(record => this.toPublic(state, record))
  }

  /** Current hot-window turn ids, ascending. */
  hotTurns(sessionId: string): number[] {
    return [...(this.sessions.get(sessionId)?.hot ?? [])]
  }

  /** Frozen turn ids, ascending. */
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
    // Only model-authored pending summaries carry information that cannot be
    // regenerated from the persisted raw turns; fallback pending entries are
    // rebuilt deterministically on restore.
    const pending = [...state.pending.entries()]
      .filter(([, summary]) => summary.source === 'model')
      .sort(([a], [b]) => a - b)
      .map(([turnId, summary]) => ({ turnId, text: summary.text, source: summary.source }))
    return {
      version: 2,
      sessionId,
      turns: [...state.turns.values()].sort((a, b) => a.turnId - b.turnId).map(compactTurnForSnapshot),
      hot: [...state.hot],
      summaries: [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId).map(compactSummaryForSnapshot),
      libraries: state.libraries.map(library => ({ ...library })),
      recall: [...state.recall.entries()].map(([turnId, count]) => ({ turnId, count })),
      ...pending.length === 0 ? {} : { pending },
    }
  }

  /**
   * Restore a session snapshot produced by {@link snapshotSession}. Existing
   * session state is never overwritten, and a malformed snapshot is rejected
   * without leaving a partial session behind.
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
      libraries?: unknown
      recall?: unknown
      pending?: unknown
    }
    if (raw.version !== 2 || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return false
    if (!Array.isArray(raw.turns) || !Array.isArray(raw.hot) || !Array.isArray(raw.summaries)) return false
    if (this.sessions.has(raw.sessionId)) return false
    // Validate and normalize every record before touching engine state.
    const turns = new Map<number, RawTurnRecord>()
    for (const candidate of raw.turns as unknown[]) {
      const turn = normalizeSnapshotTurn(candidate)
      if (turn === undefined) return false
      turns.set(turn.turnId, turn)
    }
    const summaryMap = new Map<number, FrozenSummaryRecord>()
    for (const summary of raw.summaries as unknown[]) {
      if (typeof summary !== 'object' || summary === null) continue
      const entry = summary as Partial<SerializedFrozenSummary>
      if (!Number.isSafeInteger(entry.turnId) || (entry.turnId as number) <= 0) continue
      if (typeof entry.text !== 'string') continue
      const turnId = entry.turnId as number
      const text = truncateSummaryKeepingFixedParts(entry.text, this.options.indexMaxChars)
      const tools = Array.isArray(entry.tools)
        ? (entry.tools as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const keywords = Array.isArray(entry.keywords)
        ? (entry.keywords as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const recalledTurnIds = Array.isArray(entry.recalledTurnIds)
        ? (entry.recalledTurnIds as unknown[]).filter((item): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item > 0)
        : []
      summaryMap.set(turnId, Object.freeze({
        turnId,
        text,
        source: entry.source === 'model' ? 'model' : 'fallback',
        tools: Object.freeze(tools),
        keywords: Object.freeze(keywords),
        chars: Array.from(text).length,
        frozenTag: renderTurnSummaryTag(turnId, text),
        recalledTurnIds: Object.freeze(recalledTurnIds),
      }))
    }
    const libraries: LibraryRecord[] = []
    if (Array.isArray(raw.libraries)) {
      for (const library of raw.libraries as LibraryRecord[]) {
        if (typeof library?.libraryId !== 'string' || !Array.isArray(library.turnIds)) continue
        if (!Number.isSafeInteger(library.from) || !Number.isSafeInteger(library.to)) continue
        const turnIds = library.turnIds.filter((turnId): turnId is number => typeof turnId === 'number' && Number.isSafeInteger(turnId) && turnId > 0)
        if (turnIds.length === 0) continue
        libraries.push(Object.freeze({
          libraryId: library.libraryId,
          name: typeof library.name === 'string' ? escapeCheckpointMarker(library.name) : '',
          source: library.source === 'model' ? 'model' : 'fallback',
          from: library.from,
          to: library.to,
          turnIds: Object.freeze([...turnIds]),
          recallCount: Number.isSafeInteger(library.recallCount) ? library.recallCount : 0,
          packedAt: Number.isSafeInteger(library.packedAt) ? library.packedAt : 0,
        }))
      }
      libraries.sort((a, b) => a.from - b.from)
    }
    const recall = new Map<number, number>()
    if (Array.isArray(raw.recall)) {
      for (const entry of raw.recall as Array<{ turnId?: unknown; count?: unknown }>) {
        if (typeof entry?.turnId === 'number' && typeof entry?.count === 'number' && Number.isSafeInteger(entry.count) && entry.count > 0) {
          recall.set(entry.turnId, entry.count)
        }
      }
    }
    const pending = new Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>()
    if (Array.isArray(raw.pending)) {
      for (const entry of raw.pending as Array<Partial<SerializedPendingSummary>>) {
        if (typeof entry !== 'object' || entry === null) continue
        if (!Number.isSafeInteger(entry.turnId) || (entry.turnId as number) <= 0) continue
        const turnId = entry.turnId as number
        if (typeof entry.text !== 'string') continue
        if (summaryMap.has(turnId) || !turns.has(turnId)) continue
        pending.set(turnId, {
          text: truncateSummaryKeepingFixedParts(entry.text, this.options.indexMaxChars),
          source: entry.source === 'model' ? 'model' : 'fallback',
        })
      }
    }
    // Everything validated: commit the state.
    const state = this.state(raw.sessionId)
    for (const [turnId, turn] of turns) {
      state.turns.set(turnId, turn)
      if (!summaryMap.has(turnId) && !pending.has(turnId)) {
        const summary = generateTurnSummary(turn, this.options.indexMaxChars)
        state.pending.set(turnId, { text: summary.text, source: summary.source })
      }
    }
    for (const [turnId, summary] of pending) state.pending.set(turnId, summary)
    state.hot.splice(0, state.hot.length, ...(raw.hot as number[]).filter(id => Number.isSafeInteger(id) && state.turns.has(id)))
    for (const [turnId, frozen] of summaryMap) {
      state.summaries.set(turnId, frozen)
      state.pending.delete(turnId)
    }
    for (const library of libraries) {
      state.libraries.push(library)
      for (const turnId of library.turnIds) state.folded.add(turnId)
    }
    for (const [turnId, count] of recall) state.recall.set(turnId, count)
    return true
  }

  /** Public view of one frozen record, with its disk recall count attached. */
  private toPublic(state: SessionState, record: FrozenSummaryRecord): TurnSummary {
    return {
      turnId: record.turnId,
      text: record.text,
      source: record.source,
      tools: record.tools,
      keywords: record.keywords,
      chars: record.chars,
      archived: true,
      recalledTurnIds: record.recalledTurnIds,
      recallCount: state.recall.get(record.turnId) ?? 0,
    }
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

  /** Configured hot-window batch size `n`. */
  get hotWindowTurns(): number {
    return this.options.hotWindowTurns
  }

  /** Verbatim hot-window capacity for the current mode. */
  get hotWindowCapacity(): number {
    return hotWindowCapacity(this.options)
  }
}

/** Convert a frozen record into the immutable summary view. */
function toView(record: FrozenSummaryRecord): ImmutableSummaryView {
  return {
    turnId: record.turnId,
    text: record.text,
    source: record.source,
    frozenTag: record.frozenTag,
  }
}

/** Stable library identity derived from its covered turn range. */
function libraryIdOf(turnIds: readonly number[]): string {
  const first = turnIds[0] ?? 0
  const last = turnIds[turnIds.length - 1] ?? first
  return `lib_${first}-${last}`
}

/** Validate and normalize one persisted raw turn record; undefined when malformed. */
function normalizeSnapshotTurn(candidate: unknown): RawTurnRecord | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const raw = candidate as Record<string, unknown>
  if (!Number.isSafeInteger(raw.turnId) || (raw.turnId as number) <= 0) return undefined
  if (typeof raw.userText !== 'string' || typeof raw.finalAssistantText !== 'string') return undefined
  if (!Array.isArray(raw.assistantTexts) || !raw.assistantTexts.every(item => typeof item === 'string')) return undefined
  if (!Array.isArray(raw.toolCalls) || !Array.isArray(raw.toolResults) || !Array.isArray(raw.transcript)) return undefined
  for (const call of raw.toolCalls) {
    if (typeof call !== 'object' || call === null) return undefined
    const entry = call as Record<string, unknown>
    if (typeof entry.callId !== 'string' || typeof entry.name !== 'string' || typeof entry.arguments !== 'string') return undefined
  }
  for (const result of raw.toolResults) {
    if (typeof result !== 'object' || result === null) return undefined
    const entry = result as Record<string, unknown>
    if (typeof entry.callId !== 'string' || typeof entry.text !== 'string') return undefined
    if (entry.name !== undefined && typeof entry.name !== 'string') return undefined
  }
  const recalledTurnIds = Array.isArray(raw.recalledTurnIds)
    ? raw.recalledTurnIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
    : []
  return Object.freeze({
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    turnId: raw.turnId as number,
    userText: raw.userText,
    assistantTexts: Object.freeze([...(raw.assistantTexts as string[])]),
    finalAssistantText: raw.finalAssistantText,
    toolCalls: Object.freeze((raw.toolCalls as RawTurnRecord['toolCalls'][number][]).map(call => Object.freeze({ ...call }))),
    toolResults: Object.freeze((raw.toolResults as RawTurnRecord['toolResults'][number][]).map(result => ({
      callId: result.callId,
      text: result.text,
      isError: result.isError === true,
      ...result.name === undefined ? {} : { name: result.name },
    }))),
    transcript: Object.freeze([...(raw.transcript as RawTurnRecord['transcript'])]),
    ...typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {},
    ...typeof raw.endedAt === 'number' ? { endedAt: raw.endedAt } : {},
    ...raw.partial === true ? { partial: true as const } : {},
    ...recalledTurnIds.length === 0 ? {} : { recalledTurnIds: Object.freeze(recalledTurnIds) },
  })
}

/** Default archive root: `$INDEX_LIBRARY_CONTEXT_MECHANISM_HOME/archive` or `~/.index-library-context-mechanism/archive`. */
function defaultArchiveRoot(): string {
  const home = process.env.INDEX_LIBRARY_CONTEXT_MECHANISM_HOME
  if (home !== undefined && home.length > 0) return join(home, 'archive')
  return join(homedir(), '.index-library-context-mechanism', 'archive')
}

/**
 * Compact a raw turn for persistence: `transcript` duplicates the ordered
 * user/tool/assistant fields already stored and is rebuilt implicitly by the
 * renderer, so it is dropped to shrink the snapshot file.
 */
function compactTurnForSnapshot(turn: RawTurnRecord): RawTurnRecord {
  return { ...turn, transcript: [] }
}

/**
 * Compact a frozen summary for persistence: `frozenTag` is a pure function of
 * `turnId` + `text` and is re-rendered on restore.
 */
function compactSummaryForSnapshot(record: FrozenSummaryRecord): SerializedFrozenSummary {
  return {
    turnId: record.turnId,
    text: record.text,
    source: record.source,
    tools: record.tools,
    keywords: record.keywords,
    chars: record.chars,
    recalledTurnIds: record.recalledTurnIds,
  }
}
