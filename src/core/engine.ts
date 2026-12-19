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
 *   resident prefix; it only ranks tool output and feeds the fallback library
 *   digest, and is snapshotted as ignorable metadata when a library is packed.
 *
 * Two rules keep the KV-cache prefix intact:
 * 1. the resident text for a given archive state is a pure function of the frozen
 *    summaries and libraries, so batch `k + 1` always starts with batch `k`;
 * 2. recall counters never reach that text.
 *
 * It never imports Cordis or a dsh runtime package.
 *
 * @module dsh-plugin-index-context/core/engine
 */
import { ToolOutputArchive } from './archive.js'
import {
  extractKeywords,
  generateBackfilledSummary,
  generateTurnSummary,
  hardTruncateChars,
  normalizeSummaryText,
  RECALL_ANCHOR_OPEN,
  renderTurnSummaryTag,
  sanitizeSummaryBody,
  uniqueToolNames,
} from './summarizer.js'
import { paginateLines, renderRawTurnText } from './turn.js'
import {
  DEFAULT_HOT_WINDOW_TURNS,
  DEFAULT_INDEX_MAX_CHARS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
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
  condenseSummaryText,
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
  readonly nextTurnId: number
  /** Pending (not yet frozen) Tier-1 summaries, so a model-written backfill survives a reload. */
  readonly pending?: readonly SerializedPendingSummary[]
}

/** Compact persisted form of a pending Tier-1 summary. */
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
  readonly turns: Map<number, RawTurnRecord>
  /** Turn ids in the active hot window, ascending. */
  readonly hot: number[]
  /** Frozen Tier-1 summaries keyed by turnId, ascending when read. */
  readonly summaries: Map<number, FrozenSummaryRecord>
  /** Pending Tier-1 summaries generated at ingest but not yet frozen. */
  readonly pending: Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>
  /** Tier-2 libraries, ascending by `from`. */
  readonly libraries: LibraryRecord[]
  /** Turns folded into a library: their Tier-1 tag left the prefix. */
  readonly folded: Set<number>
  /** Disk-side mechanical recall counters. Never rendered into the prefix. */
  readonly recall: Map<number, number>
  readonly archiveRecords: Map<string, ArchivedToolRecord>
  /** Turn id -> highest turn number during which a transient read was observed. */
  readonly transientReads: Array<{ readonly turnId: number; readonly ordinal: number; readonly toolName: string }>
  nextTurnId: number
}

interface MutableSessionState extends SessionState {
  turns: Map<number, RawTurnRecord>
  hot: number[]
  summaries: Map<number, FrozenSummaryRecord>
  pending: Map<number, { readonly text: string; readonly source: 'model' | 'fallback' }>
  libraries: LibraryRecord[]
  folded: Set<number>
  recall: Map<number, number>
  archiveRecords: Map<string, ArchivedToolRecord>
  transientReads: Array<{ readonly turnId: number; readonly ordinal: number; readonly toolName: string }>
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

/** Options for one full collision pack. */
export interface PackLibraryOptions {
  /**
   * Turn ids whose Tier-1 summaries stay resident in the checkpoint instead of
   * being folded into the packed library. The overflow path passes the
   * interrupted open turn here so earlier turns go into the library while the
   * interrupted turn's summary remains visible after the retry.
   */
  readonly keepResidentTurnIds?: readonly number[]
  /**
   * Model-written Tier-2 library index text. Normalized, sanitized and bounded
   * to `indexMaxChars` before it enters the record. When omitted or empty, the
   * deterministic highest-recall digest is used instead.
   */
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
  private readonly sessions = new Map<string, MutableSessionState>()
  private readonly onEvict?: SessionEvictionListener
  private transientOrdinal = 0

  /**
   * @param options - partial engine options; unspecified values take their defaults.
   * @param archive - tool-output archive; a default one rooted under the dsh home is used when omitted.
   * @param onEvict - optional listener that receives the snapshot of a session evicted by `maxSessions`.
   */
  constructor(options: IndexContextOptions = {}, archive?: ToolOutputArchive, onEvict?: SessionEvictionListener) {
    this.options = isLiveIndexContextOptions(options) ? options : resolveIndexContextOptions(options)
    this.archive = archive ?? new ToolOutputArchive(defaultArchiveRoot())
    this.onEvict = onEvict
  }

  /** Create or return one session's state, evicting the oldest session when the cap is reached. */
  private state(sessionId: string): MutableSessionState {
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
        archiveRecords: new Map(),
        transientReads: [],
        nextTurnId: 1,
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

  /**
   * Ingest one completed raw turn into the cold ledger and apply the window policy.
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
    this.recordTurn(state, turn)
    const toArchive = this.selectAutoArchive(state)
    if (toArchive.length === 0) return { turnIds: [], reason: 'none' }
    const reason: ArchiveReason = this.options.mode === 'rolling' ? 'rolling' : 'freeze'
    const outcome = this.archiveHot(state, toArchive, reason)
    return { turnIds: outcome.archivedTurnIds, reason }
  }

  /** Store one raw turn and generate its pending Tier-1 summary. */
  private recordTurn(state: MutableSessionState, turn: RawTurnRecord): void {
    state.turns.set(turn.turnId, turn)
    state.hot.push(turn.turnId)
    state.hot.sort((a, b) => a - b)
    state.nextTurnId = Math.max(state.nextTurnId, turn.turnId + 1)
    // The summary is generated once, at ingest, from the model's <turn_index>
    // (or the deterministic fallback), so freezing it later never re-reads
    // mutable state and never changes a byte. A pending fallback may be
    // replaced by a model-written backfill before the turn freezes.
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
  private selectAutoArchive(state: MutableSessionState): number[] {
    const n = this.options.hotWindowTurns
    if (this.options.mode === 'rolling') {
      if (state.hot.length <= n) return []
      return state.hot.slice(0, state.hot.length - n)
    }
    if (state.hot.length < hotWindowCapacity(this.options)) return []
    return state.hot.slice(0, Math.min(n, state.hot.length))
  }

  /** Move turns from the hot window into frozen Tier-1 summaries. */
  private archiveHot(state: MutableSessionState, turnIds: readonly number[], reason: ArchiveReason): ArchiveOutcome {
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
      // The summary generator already bounds the text to `indexMaxChars`,
      // keeping the code-authored read-back anchor and the interrupted marker
      // whole inside that budget. Do not re-truncate here: a second cut would
      // be allowed to slice the anchor off in the middle of a full summary.
      const text = pending.text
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
  private renderLibraryList(state: MutableSessionState): string {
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
   * `libraryName` carries the model-written Tier-2 index line when the caller
   * obtained one; otherwise the deterministic highest-recall digest is used.
   *
   * @param sessionId - owning session.
   * @param options - optional resident-turn exception and model library index.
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
    const resident = new Set(
      (options.keepResidentTurnIds ?? []).filter(turnId => state.summaries.has(turnId)),
    )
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
    const providedName = options.libraryName === undefined ? '' : this.boundedLibraryName(options.libraryName)
    const library: LibraryRecord = Object.freeze({
      libraryId: libraryIdOf(turnIds),
      name: providedName.length > 0 ? providedName : this.libraryName(state, libraryRecords),
      source: providedName.length > 0 ? 'model' : 'fallback',
      from: turnIds[0] as number,
      to: turnIds[turnIds.length - 1] as number,
      turnIds: Object.freeze(turnIds),
      recallCount,
      packedAt: Date.now(),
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

  /** Bound a caller-supplied library index line to one sanitized, single-line entry. */
  private boundedLibraryName(name: string): string {
    const clean = normalizeSummaryText(name)
    if (clean.length === 0) return ''
    return hardTruncateChars(sanitizeSummaryBody(clean), this.options.indexMaxChars)
  }

  /**
   * Deterministic fallback library digest: the highest-recall summaries, condensed.
   *
   * Ranking is by disk recall count first (the same mechanical signal the
   * pack prompt carries), then by summary length, then by turn id — so the
   * fallback library digest always points at what the agent actually re-read.
   * Used when no model-written library index is supplied.
   */
  private libraryName(state: MutableSessionState, records: readonly FrozenSummaryRecord[]): string {
    const recallOf = (record: FrozenSummaryRecord): number => state.recall.get(record.turnId) ?? 0
    const ranked = [...records]
      .sort((a, b) => recallOf(b) - recallOf(a) || b.chars - a.chars || a.turnId - b.turnId)
      .slice(0, 3)
    const budget = Math.max(24, Math.min(72, Math.floor(this.options.indexMaxChars * 0.45)))
    const digest = ranked.map(record => condenseSummaryText(record.text, budget)).join(' / ')
    return hardTruncateChars(digest, this.options.indexMaxChars)
  }

  /**
   * Render the recall-weight snapshot recorded when a library is packed.
   *
   * Tier-1 summaries are kept verbatim; the fallback library digest is ranked
   * by these recall counts and the model-written library summary is given the
   * same counters as a ranking hint. This weight line is stored as ignorable
   * pack metadata (never part of the resident prefix and never sent to a model).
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
    const { archiveId, record } = await this.archive.archive({
      sessionId,
      toolName: input.toolName,
      callId: input.callId,
      text: input.text,
    })
    this.state(sessionId).archiveRecords.set(archiveId, record)
    const headBytes = Math.max(32, Math.floor(this.options.toolOutputMaxBytes * 0.35))
    const tailBytes = Math.max(32, Math.floor(this.options.toolOutputMaxBytes * 0.25))
    const preview = buildPreviewLocal(input.text, headBytes, tailBytes)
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
   * @param turnIds - turns frozen by this batch.
   */
  renderBatchCheckpoint(sessionId: string, turnIds: readonly number[]): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return renderCheckpointText({ libraries: [], summaries: [] })
    const wanted = new Set(turnIds)
    const batch = [...state.summaries.values()]
      .filter(record => wanted.has(record.turnId) && !state.folded.has(record.turnId))
      .sort((a, b) => a.turnId - b.turnId)
    return renderCheckpointText({
      libraries: state.libraries,
      summaries: batch.map(record => toView(record)),
    })
  }

  /** Tier-1 summaries currently resident in the prefix (not folded into a library). */
  private residentViews(state: MutableSessionState): ImmutableSummaryView[] {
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

  /** All frozen summaries in ascending turn order. */
  listSummaries(sessionId: string): TurnSummary[] {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return []
    return [...state.summaries.values()]
      .sort((a, b) => a.turnId - b.turnId)
      .map(record => this.toPublic(state, record))
  }

  /**
   * Pending hot-window turns whose Tier-1 summary is still the deterministic
   * fallback (the turn ended without a model-authored `<turn_index>`, or was
   * recovered without `turn/end`).
   * @param sessionId - owning session.
   * @returns raw turn records in ascending turn order.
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
   * Replace a pending fallback Tier-1 summary with a model-written backfill.
   * Frozen summaries are immutable and reject the update, as do turns whose
   * summary was already model-authored.
   * @param sessionId - owning session.
   * @param turnId - target turn still in the hot window.
   * @param text - model-written summary text.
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
    return {
      version: 2,
      sessionId,
      turns: [...state.turns.values()].sort((a, b) => a.turnId - b.turnId).map(compactTurnForSnapshot),
      hot: [...state.hot],
      summaries: [...state.summaries.values()].sort((a, b) => a.turnId - b.turnId).map(compactSummaryForSnapshot),
      libraries: state.libraries.map(library => ({ ...library })),
      recall: [...state.recall.entries()].map(([turnId, count]) => ({ turnId, count })),
      pending: [...state.pending.entries()].sort(([a], [b]) => a - b).map(([turnId, summary]) => ({
        turnId,
        text: summary.text,
        source: summary.source,
      })),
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
      libraries?: unknown
      recall?: unknown
      pending?: unknown
      nextTurnId?: unknown
    }
    if (raw.version !== 2 || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return false
    if (!Array.isArray(raw.turns) || !Array.isArray(raw.hot) || !Array.isArray(raw.summaries)) return false
    if (this.sessions.has(raw.sessionId)) return false
    const state = this.state(raw.sessionId)
    const rawSummaries = raw.summaries as Array<Partial<SerializedFrozenSummary>>
    for (const candidate of raw.turns as RawTurnRecord[]) {
      if (typeof candidate !== 'object' || candidate === null || !Number.isSafeInteger(candidate.turnId) || candidate.turnId <= 0) continue
      // Compact snapshots omit the redundant `transcript` copy; older snapshots
      // may still carry it. Either way the record is usable for paging.
      const turn: RawTurnRecord = Array.isArray(candidate.transcript)
        ? candidate
        : { ...candidate, transcript: [] }
      state.turns.set(turn.turnId, turn)
      if (!rawSummaries.some(summary => summary?.turnId === turn.turnId)) {
        const summary = generateTurnSummary(turn, this.options.indexMaxChars)
        state.pending.set(turn.turnId, { text: summary.text, source: summary.source })
      }
    }
    state.hot.splice(0, state.hot.length, ...(raw.hot as number[]).filter(id => Number.isSafeInteger(id) && state.turns.has(id)))
    for (const summary of rawSummaries) {
      if (typeof summary !== 'object' || summary === null || !Number.isSafeInteger(summary.turnId) || (summary.turnId as number) <= 0) continue
      if (typeof summary.text !== 'string') continue
      const text = truncateKeepingAnchor(summary.text, this.options.indexMaxChars)
      const tools = Array.isArray(summary.tools)
        ? (summary.tools as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const keywords = Array.isArray(summary.keywords)
        ? (summary.keywords as unknown[]).filter((item): item is string => typeof item === 'string')
        : []
      const recalledTurnIds = Array.isArray(summary.recalledTurnIds)
        ? (summary.recalledTurnIds as unknown[]).filter((item): item is number => typeof item === 'number')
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
        recalledTurnIds: Object.freeze(recalledTurnIds),
      })
      state.summaries.set(turnId, frozen)
      state.pending.delete(turnId)
    }
    if (Array.isArray(raw.libraries)) {
      for (const library of raw.libraries as LibraryRecord[]) {
        if (typeof library?.libraryId !== 'string' || !Array.isArray(library.turnIds)) continue
        if (!Number.isSafeInteger(library.from) || !Number.isSafeInteger(library.to)) continue
        state.libraries.push(Object.freeze({
          libraryId: library.libraryId,
          name: typeof library.name === 'string' ? library.name : '',
          source: library.source === 'model' ? 'model' : 'fallback',
          from: library.from,
          to: library.to,
          turnIds: Object.freeze([...library.turnIds]),
          recallCount: Number.isSafeInteger(library.recallCount) ? library.recallCount : 0,
          packedAt: Number.isSafeInteger(library.packedAt) ? library.packedAt : 0,
        }))
        for (const turnId of library.turnIds) state.folded.add(turnId)
      }
      state.libraries.sort((a, b) => a.from - b.from)
    }
    if (Array.isArray(raw.recall)) {
      for (const entry of raw.recall as Array<{ turnId?: unknown; count?: unknown }>) {
        if (typeof entry?.turnId === 'number' && typeof entry?.count === 'number' && Number.isSafeInteger(entry.count) && entry.count > 0) {
          state.recall.set(entry.turnId, entry.count)
        }
      }
    }
    // Persisted pending summaries (including model-written backfills) replace
    // the regenerated fallback for hot turns that have not frozen yet.
    if (Array.isArray(raw.pending)) {
      for (const entry of raw.pending as Array<Partial<SerializedPendingSummary>>) {
        if (typeof entry !== 'object' || entry === null) continue
        if (!Number.isSafeInteger(entry.turnId) || (entry.turnId as number) <= 0) continue
        const turnId = entry.turnId as number
        if (typeof entry.text !== 'string') continue
        if (state.summaries.has(turnId) || !state.turns.has(turnId)) continue
        state.pending.set(turnId, {
          text: truncateKeepingAnchor(entry.text, this.options.indexMaxChars),
          source: entry.source === 'model' ? 'model' : 'fallback',
        })
      }
    }
    const nextTurnId = raw.nextTurnId
    state.nextTurnId = typeof nextTurnId === 'number' && Number.isSafeInteger(nextTurnId) && nextTurnId > 0
      ? nextTurnId
      : Math.max(1, ...[...state.turns.keys()].map(id => id + 1))
    return true
  }

  /** Public view of one frozen record, with its disk recall count attached. */
  private toPublic(state: MutableSessionState, record: FrozenSummaryRecord): TurnSummary {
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

/**
 * Truncate a restored summary to the current budget while keeping its
 * code-authored read-back anchor whole.
 *
 * A snapshot written under a larger `indexMaxChars` can exceed today's budget.
 * A plain hard cut would slice the `[回读: Turn N]` anchor written by code; the
 * anchor is preserved first and the body is shortened to fit after it.
 *
 * @param text - persisted summary text.
 * @param maxChars - current hard character budget.
 * @returns text within the budget, anchor intact when present.
 */
function truncateKeepingAnchor(text: string, maxChars: number): string {
  if (Array.from(text).length <= maxChars) return text
  if (!text.startsWith(RECALL_ANCHOR_OPEN)) return hardTruncateChars(text, maxChars)
  const close = text.indexOf(']')
  if (close === -1) return hardTruncateChars(text, maxChars)
  const anchor = text.slice(0, close + 1)
  const anchorLength = Array.from(anchor).length
  if (anchorLength >= maxChars) return hardTruncateChars(anchor, maxChars)
  const rest = text.slice(close + 1).replace(/^ /, '')
  const bodyBudget = Math.max(0, maxChars - anchorLength - 1)
  return bodyBudget === 0 ? anchor : `${anchor} ${hardTruncateChars(rest, bodyBudget)}`
}

/** Local head/tail preview (avoids a second import cycle with views). */
function buildPreviewLocal(text: string, headBytes: number, tailBytes: number): { head: string; tail: string } {
  const points = Array.from(text)
  const encoder = new TextEncoder()
  const headChars: string[] = []
  let headUsed = 0
  let headIndex = 0
  for (; headIndex < points.length; headIndex += 1) {
    const ch = points[headIndex] as string
    const size = encoder.encode(ch).length
    if (headUsed + size > headBytes) break
    headChars.push(ch)
    headUsed += size
  }
  const tailChars: string[] = []
  let tailUsed = 0
  let tailIndex = points.length - 1
  for (; tailIndex >= headIndex; tailIndex -= 1) {
    const ch = points[tailIndex] as string
    const size = encoder.encode(ch).length
    if (tailUsed + size > tailBytes) break
    tailChars.push(ch)
    tailUsed += size
  }
  tailChars.reverse()
  return { head: headChars.join(''), tail: tailChars.join('') }
}

/** Default archive root: `DSH_HOME` (or `~/.dsh`) `index-context/archive`. */
function defaultArchiveRoot(): string {
  const home = process.env.DSH_HOME
  if (home !== undefined && home.length > 0) return `${home}/plugins/index-context`
  const osHome = process.env.USERPROFILE ?? process.env.HOME ?? process.cwd()
  return `${osHome}/.dsh/plugins/index-context`
}

export {
  DEFAULT_HOT_WINDOW_TURNS,
  DEFAULT_INDEX_MAX_CHARS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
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
