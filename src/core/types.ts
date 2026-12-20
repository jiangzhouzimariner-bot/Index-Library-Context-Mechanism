/**
 * Pure, harness-free type vocabulary for the two-tier indexed context engine.
 *
 * The two tiers are fixed and must never be inverted:
 * - **Tier-1** is a single-turn summary. It is generated once, is read-only, and
 *   once frozen into the resident prefix it is never rewritten or reordered.
 * - **Tier-2** is a library: a high-density, name-carrying digest of many Tier-1
 *   summaries. It has **no parent directory** — libraries only merge sideways.
 *
 * Nothing in `src/core` imports any host runtime package, so the engine can
 * be unit tested on its own and embedded in any host.
 *
 * @module index-library-context-mechanism/core/types
 */

/** Archival rhythm: `freeze` batches to protect the KV prefix; `rolling` slides every turn. */
export type IndexMode = 'freeze' | 'rolling'

/** Why a set of turns left the hot window. */
export type ArchiveReason = 'rolling' | 'freeze' | 'overflow' | 'manual' | 'region'

/** Caller supplied knobs. */
export interface IndexContextOptions {
  /** `freeze` (default) keeps the prefix byte-stable and archives in batches; `rolling` archives the oldest turn each turn. */
  mode?: IndexMode
  /**
   * Number of verbatim turns retained in the hot window. In `freeze` mode the
   * hot window holds up to `2n` turns; when turn `2n` (and every `n` turns
   * after: `3n`, `4n`, …) completes, the oldest `n` turns freeze in one shot
   * and the remaining `n` stay hot, so the prefix changes only once per `n`
   * turns.
   */
  hotWindowTurns?: number
  /** Hard character budget for one immutable turn summary. */
  indexMaxChars?: number
  /** Tool outputs whose UTF-8 size exceeds this many bytes are archived to disk. Defaults to 2048 (2 KiB). */
  toolOutputMaxBytes?: number
  /**
   * Upper bound on session states kept in memory at once. When a new session
   * would exceed it, the earliest-created session is evicted and its compact
   * snapshot is handed to the eviction listener so it can be persisted.
   * Defaults to 32.
   */
  maxSessions?: number
}

/** Validated, fully defaulted engine options. */
export interface ResolvedIndexContextOptions {
  readonly mode: IndexMode
  readonly hotWindowTurns: number
  readonly indexMaxChars: number
  readonly toolOutputMaxBytes: number
  readonly maxSessions: number
}

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 2048
export const DEFAULT_HOT_WINDOW_TURNS = 4
export const DEFAULT_INDEX_MAX_CHARS = 200
export const DEFAULT_MAX_SESSIONS = 32

/**
 * Resolve and validate engine options.
 * @param options - partial caller configuration.
 * @returns a detached, fully defaulted configuration.
 * @throws when a numeric option is out of its deterministic range.
 */
export function resolveIndexContextOptions(options: IndexContextOptions = {}): ResolvedIndexContextOptions {
  const mode = options.mode ?? 'freeze'
  if (mode !== 'freeze' && mode !== 'rolling') {
    throw new Error(`index-library-context-mechanism: mode must be "freeze" or "rolling" (got ${String(mode)})`)
  }
  const hotWindowTurns = options.hotWindowTurns ?? DEFAULT_HOT_WINDOW_TURNS
  const indexMaxChars = options.indexMaxChars ?? DEFAULT_INDEX_MAX_CHARS
  const toolOutputMaxBytes = options.toolOutputMaxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
  assertIntegerRange('hotWindowTurns', hotWindowTurns, 1, 10_000)
  assertIntegerRange('indexMaxChars', indexMaxChars, 16, 100_000)
  assertIntegerRange('toolOutputMaxBytes', toolOutputMaxBytes, 256, 100_000_000)
  assertIntegerRange('maxSessions', maxSessions, 1, 100_000)
  return Object.freeze({
    mode,
    hotWindowTurns,
    indexMaxChars,
    toolOutputMaxBytes,
    maxSessions,
  })
}

function assertIntegerRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`index-library-context-mechanism: ${name} (${String(value)}) must be an integer in [${min}, ${max}]`)
  }
}

/** A resolved options view backed by live configuration; the engine keeps it instead of freezing a copy. */
export type LiveIndexContextOptions = ResolvedIndexContextOptions

const liveOptionViews = new WeakSet<object>()

/**
 * Build a live options view whose properties resolve the supplied configuration
 * on every read. Used by hosts with mutable settings so config edits take effect
 * without remounting the engine.
 * @param resolve - reads the current partial configuration.
 * @returns a resolved-options-shaped view accepted by {@link IndexContextEngine}.
 */
export function createLiveIndexContextOptions(resolve: () => IndexContextOptions): LiveIndexContextOptions {
  const current = (): ResolvedIndexContextOptions => resolveIndexContextOptions(resolve())
  const view: LiveIndexContextOptions = {
    get mode() { return current().mode },
    get hotWindowTurns() { return current().hotWindowTurns },
    get indexMaxChars() { return current().indexMaxChars },
    get toolOutputMaxBytes() { return current().toolOutputMaxBytes },
    get maxSessions() { return current().maxSessions },
  }
  liveOptionViews.add(view)
  return view
}

/** Whether a value is a live options view created by {@link createLiveIndexContextOptions}. */
export function isLiveIndexContextOptions(value: unknown): value is LiveIndexContextOptions {
  return typeof value === 'object' && value !== null && liveOptionViews.has(value)
}

/**
 * The hot-window capacity of a mode.
 *
 * `freeze` holds `2n` verbatim turns: when turn `2n` completes it freezes the
 * oldest `n` turns at once, leaving the newest `n` behind; every `n` turns
 * after that (`3n`, `4n`, …) freezes the next batch of `n`. The prefix
 * therefore moves once per `n` turns. `rolling` keeps a flat `n`.
 *
 * @param options - resolved options.
 * @returns the verbatim turn capacity.
 */
export function hotWindowCapacity(options: ResolvedIndexContextOptions): number {
  const n = options.hotWindowTurns
  return options.mode === 'rolling' ? n : 2 * n
}

/** One ordered entry of a turn's lossless raw transcript (cold ledger view). */
export interface RawTranscriptEntry {
  readonly role: 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'system' | 'note'
  readonly text: string
  readonly toolName?: string
  readonly callId?: string
  readonly isError?: boolean
}

/** Complete lossless record of one turn. Never mutated after ingestion. */
export interface RawTurnRecord {
  readonly sessionId: string
  readonly turnId: number
  readonly userText: string
  readonly assistantTexts: readonly string[]
  readonly finalAssistantText: string
  readonly toolCalls: readonly { readonly callId: string; readonly name: string; readonly arguments: string }[]
  readonly toolResults: readonly {
    readonly callId: string
    readonly name?: string
    readonly text: string
    readonly isError: boolean
  }[]
  readonly transcript: readonly RawTranscriptEntry[]
  readonly startedAt?: number
  readonly endedAt?: number
  /**
   * The turn never received a `turn/end` (provider overflow, cancellation, or
   * crash). Its record was rebuilt from the log at archive time so nothing the
   * model already saw is lost.
   */
  readonly partial?: true
  /**
   * Turn ids this turn read back through a retrieval tool, captured mechanically
   * by the adapter. Rendered as a `[Recalled: Turn N]` anchor on the summary.
   */
  readonly recalledTurnIds?: readonly number[]
}

/** Immutable public view of one turn's Tier-1 summary and its recall counters. */
export interface TurnSummary {
  readonly turnId: number
  /** Frozen summary body: never rewritten after archival. */
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly tools: readonly string[]
  readonly keywords: readonly string[]
  readonly chars: number
  readonly archived: boolean
  /** Turns this summary records as read back, ascending. */
  readonly recalledTurnIds: readonly number[]
  /** Mechanical read counter, stored on disk only and never printed in the prefix. */
  readonly recallCount: number
}

/** One Tier-2 library: a named digest of a contiguous Tier-1 range. */
export interface LibraryRecord {
  /** Stable identity, e.g. `lib_1-8`. */
  readonly libraryId: string
  /**
   * High-density library index text; this is what the resident `<library_index>`
   * line shows. Either a model-written library summary supplied by the host or
   * the deterministic highest-recall digest (fallback).
   */
  readonly name: string
  /** Where {@link name} came from: the host's model, or the deterministic fallback digest. */
  readonly source?: 'model' | 'fallback'
  /** First covered turn id. */
  readonly from: number
  /** Last covered turn id. */
  readonly to: number
  /** Turn ids folded into this library, ascending. */
  readonly turnIds: readonly number[]
  /** Total mechanical recall count of the folded turns. */
  readonly recallCount: number
  /** When the library was packed (diagnostics only, never rendered in the prefix). */
  readonly packedAt: number
}

/** Outcome of the deterministic archive-decision function. */
export interface ArchiveDecision {
  readonly turnIds: readonly number[]
  readonly reason: ArchiveReason | 'none'
}

/** Parameters for `open_library`. */
export interface LibraryQuery {
  readonly libraryId?: string
}

/** Result of one `open_library` call. */
export interface LibraryOpenResult {
  readonly text: string
  readonly libraryId?: string
  readonly matchedTurnIds: readonly number[]
}

/** Result of a paginated cold-ledger raw turn read. */
export interface TurnRawPage {
  readonly turnId: number
  readonly text: string
  readonly offset: number
  readonly limit: number
  readonly totalLines: number
  readonly returnedLines: number
  readonly nextOffset: number | null
}

/** One archived tool-output payload saved on disk. */
export interface ArchivedToolRecord {
  readonly archiveId: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId: string
  readonly bytes: number
  readonly lines: number
  readonly sha256: string
  readonly createdAt: number
  readonly path: string
}

/** One page returned by `read_archived_output`. */
export interface ArchivePage {
  readonly archiveId: string
  readonly text: string
  readonly offset: number
  readonly limit: number
  readonly totalLines: number
  readonly returnedLines: number
  readonly nextOffset: number | null
  readonly keyword?: string
  readonly totalMatches?: number
}
