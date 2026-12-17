/**
 * Pure, Cordis-free type vocabulary for the two-tier indexed context engine.
 *
 * Nothing in `src/core` imports `@deepseek-ai/cordis` or any dsh runtime
 * package, so the engine can be unit tested on its own and ported to another
 * harness later.
 *
 * @module dsh-plugin-index-context/core/types
 */

/** Archival rhythm: `freeze` batches archives to protect the KV prefix; `rolling` slides every turn. */
export type IndexMode = 'freeze' | 'rolling'

/** Why a set of turns left the hot window. */
export type ArchiveReason = 'rolling' | 'freeze' | 'overflow' | 'pressure' | 'manual' | 'region'

/** Caller supplied knobs. The plugin exposes `hotWindowTurns` / `overflowKeepTurns` / `indexMaxChars`. */
export interface IndexContextOptions {
  /** `freeze` (default) keeps the prefix byte-stable and archives in batches; `rolling` archives the oldest turn each turn. */
  mode?: IndexMode
  /**
   * Number of recent turns kept in full fidelity by the hot window; also the
   * batch threshold basis in `freeze` mode. The plugin config field is named
   * `hotWindowTurns` and maps onto this engine option.
   */
  freezeTurns?: number
  /** Hard character budget for one immutable turn summary. */
  indexMaxChars?: number
  /**
   * Newest hot turns retained verbatim when a context-pressure or `/compact`
   * event forces the whole window into the cold ledger. Defaults to 0, which
   * archives everything in one shot.
   */
  overflowKeepTurns?: number
  /** Tool outputs whose UTF-8 size exceeds this many bytes are archived to disk. Defaults to 2048 (2 KiB). */
  toolOutputMaxBytes?: number
  /** Turns an archived summary must stay unread before its weight decays by one. Defaults to 2. */
  decayGraceTurns?: number
  /** Upper bound for mechanical weight. Defaults to 5. */
  maxWeight?: number
  /** Weight assigned to a freshly archived summary. Defaults to 1. */
  initialWeight?: number
  /** Turns per Tier-1 library volume. Defaults to 5. */
  volumeSize?: number
}

/** Validated, fully defaulted engine options. */
export interface ResolvedIndexContextOptions {
  readonly mode: IndexMode
  readonly freezeTurns: number
  readonly indexMaxChars: number
  readonly overflowKeepTurns: number
  readonly toolOutputMaxBytes: number
  readonly decayGraceTurns: number
  readonly maxWeight: number
  readonly initialWeight: number
  readonly volumeSize: number
}

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 2048
export const DEFAULT_FREEZE_TURNS = 4
export const DEFAULT_INDEX_MAX_CHARS = 200
export const DEFAULT_OVERFLOW_KEEP_TURNS = 0

/**
 * Resolve and validate engine options.
 * @param options - partial caller configuration.
 * @returns a detached, fully defaulted configuration.
 * @throws when a numeric option is out of its deterministic range.
 */
export function resolveIndexContextOptions(options: IndexContextOptions = {}): ResolvedIndexContextOptions {
  const mode = options.mode ?? 'freeze'
  if (mode !== 'freeze' && mode !== 'rolling') {
    throw new Error(`index-context: mode must be "freeze" or "rolling" (got ${String(mode)})`)
  }
  const freezeTurns = options.freezeTurns ?? DEFAULT_FREEZE_TURNS
  const indexMaxChars = options.indexMaxChars ?? DEFAULT_INDEX_MAX_CHARS
  const overflowKeepTurns = options.overflowKeepTurns ?? DEFAULT_OVERFLOW_KEEP_TURNS
  const toolOutputMaxBytes = options.toolOutputMaxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES
  const decayGraceTurns = options.decayGraceTurns ?? 2
  const maxWeight = options.maxWeight ?? 5
  const initialWeight = options.initialWeight ?? 1
  const volumeSize = options.volumeSize ?? 5
  assertIntegerRange('freezeTurns', freezeTurns, 0, 10_000)
  assertIntegerRange('indexMaxChars', indexMaxChars, 16, 100_000)
  assertIntegerRange('overflowKeepTurns', overflowKeepTurns, 0, 10_000)
  assertIntegerRange('toolOutputMaxBytes', toolOutputMaxBytes, 256, 100_000_000)
  assertIntegerRange('decayGraceTurns', decayGraceTurns, 0, 10_000)
  assertIntegerRange('maxWeight', maxWeight, 1, 1_000)
  assertIntegerRange('initialWeight', initialWeight, 0, maxWeight)
  assertIntegerRange('volumeSize', volumeSize, 1, 1_000)
  return Object.freeze({
    mode,
    freezeTurns,
    indexMaxChars,
    overflowKeepTurns,
    toolOutputMaxBytes,
    decayGraceTurns,
    maxWeight,
    initialWeight,
    volumeSize,
  })
}

function assertIntegerRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`index-context: ${name} (${String(value)}) must be an integer in [${min}, ${max}]`)
  }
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
}

/** Immutable public view of one turn's Tier-2 summary and its mechanical counters. */
export interface TurnSummary {
  readonly turnId: number
  /** Frozen summary body: never rewritten after archival. */
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly tools: readonly string[]
  readonly keywords: readonly string[]
  readonly chars: number
  readonly archived: boolean
  readonly weight: number
  readonly readCount: number
  readonly idleTurns: number
}

/** One highlighted key point inside a Tier-1 volume. */
export interface LibraryHighlight {
  readonly turnId: number
  readonly weight: number
  readonly text: string
}

/** One volume of the Tier-1 library directory. */
export interface LibraryVolume {
  readonly volume: number
  readonly from: number
  readonly to: number
  readonly topic: string
  readonly highlights: readonly LibraryHighlight[]
}

/** Outcome of the deterministic archive-decision function. */
export interface ArchiveDecision {
  readonly turnIds: readonly number[]
  readonly reason: ArchiveReason | 'none'
}

/** Parameters for `open_library`. */
export interface LibraryQuery {
  readonly keyword?: string
  readonly turnRange?: string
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
