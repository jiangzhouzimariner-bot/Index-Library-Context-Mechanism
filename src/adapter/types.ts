/**
 * Host-neutral vocabulary for the generic adapter layer.
 *
 * The adapter sits between a host harness (any agent loop / session store) and
 * the pure engine in `src/core`. Nothing here imports Cordis or any dsh
 * package: a host integrates by normalizing its own events into the shapes
 * below and applying the returned {@link SurfaceInstruction}s to its surface.
 *
 * @module index-library-context/adapter/types
 */

import type { IndexMode, TurnEventInput } from '../core/index.js'

/** Configuration accepted by the generic adapter runtime. */
export interface IndexContextRuntimeConfig {
  /** `freeze` (default) keeps the prefix byte-stable; `rolling` slides every turn. */
  mode?: IndexMode
  /** Verbatim hot-window size `n`. */
  hotWindowTurns?: number
  /** Hard character budget for one immutable Tier-1 summary. */
  indexMaxChars?: number
  /** Inject the strict grounding rule into the system prompt. Defaults to true. */
  strictGrounding?: boolean
  /** Maximum session states kept in memory. Defaults to 32. */
  maxSessions?: number
  /** Tool outputs larger than this many UTF-8 bytes are archived to disk. Defaults to 2048. */
  toolOutputMaxBytes?: number
  /**
   * Root data directory for the tool-output archive and session snapshots.
   * Defaults to `$INDEX_CONTEXT_HOME` when set, otherwise `~/.index-context`.
   */
  dataDir?: string
  /** Debounce for session snapshot writes in milliseconds. Defaults to 50. */
  persistDebounceMs?: number
}

/** Fully resolved runtime configuration. */
export interface ResolvedRuntimeConfig {
  readonly mode: IndexMode
  readonly hotWindowTurns: number
  readonly indexMaxChars: number
  readonly strictGrounding: boolean
  readonly maxSessions: number
  readonly toolOutputMaxBytes: number
  readonly dataDir: string
  readonly persistDebounceMs: number
}

/** One tool parameter in plain JSON Schema. */
export interface JsonSchemaProperty {
  readonly type: 'string' | 'integer' | 'boolean'
  readonly description?: string
}

/** Host-neutral tool definition: JSON Schema parameters plus an executor. */
export interface AdapterToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: {
    readonly type: 'object'
    readonly properties: Readonly<Record<string, JsonSchemaProperty>>
    readonly required?: readonly string[]
    readonly additionalProperties: false
  }
  execute(sessionId: string, args: Record<string, unknown>): Promise<AdapterToolResult> | AdapterToolResult
}

/** Common shape of every adapter tool result. */
export interface AdapterToolResult {
  readonly found: boolean
  readonly text: string
}

/** Optional host hooks the runtime can call when mounted. */
export interface IndexContextHost {
  /** Receive the system prompt section text (grounding rule + `<turn_index>` contract). */
  setSystemPrompt?(text: string): void
  /** Receive the adapter's host-neutral tool definitions to register with the host. */
  registerTools?(tools: readonly AdapterToolSpec[]): void
}

/**
 * Instruction the host applies to its model-visible surface.
 *
 * Applying an instruction is the only host-specific step: a host replaces the
 * referenced surface nodes with the given text (through its own replacement or
 * edit protocol) and keeps the append-only raw log untouched.
 */
export type SurfaceInstruction = CheckpointInstruction | FoldReadInstruction

/** Replace the surface nodes of the listed turns with one checkpoint message. */
export interface CheckpointInstruction {
  readonly kind: 'checkpoint'
  /** What triggered this checkpoint: a regular freeze batch, overflow, or a manual request. */
  readonly reason: 'freeze' | 'overflow' | 'manual'
  readonly text: string
  /** Turn ids this checkpoint covers; the host replaces their surface nodes. */
  readonly turnIds: readonly number[]
  /**
   * True on a collision (`overflow`) pack: every earlier checkpoint node and
   * every folded turn node must collapse into this single checkpoint. False on
   * a regular freeze batch, which is append-only.
   */
  readonly replaceAllArchived: boolean
}

/** Replace one earlier transient read-back tool result with a compact placeholder. */
export interface FoldReadInstruction {
  readonly kind: 'fold-read'
  readonly turnId: number
  readonly callId: string
  readonly toolName: string
  readonly text: string
}

/** Result of feeding one normalized turn event to the runtime. */
export interface TurnEventResult {
  /** Turn id ingested by this event (`turn/end` only). */
  readonly ingestedTurnId?: number
  /** Turns frozen by this ingestion (auto-archive decision). */
  readonly archivedTurnIds: readonly number[]
  /** Turns whose checkpoint is waiting for the next `flushPending`/`beforeStep`. */
  readonly pendingCheckpointTurns: readonly number[]
}

/** One earlier tool result candidate for transient-read folding. */
export interface ReadResultRef {
  readonly turnId: number
  readonly callId?: string
  readonly toolName?: string
}

/** Result of a `beforeStep` call: instructions for the host to apply. */
export interface BeforeStepResult {
  readonly instructions: readonly SurfaceInstruction[]
  readonly checkpoint?: CheckpointInstruction
  readonly folds: readonly FoldReadInstruction[]
}

/** Result of an overflow or manual pack. */
export interface PackResult {
  readonly compacted: boolean
  /** True when an overflow was recovered and the host should retry the request. */
  readonly retry: boolean
  readonly checkpoint?: CheckpointInstruction
}

/** Normalized live event handed to the adapter (same vocabulary as core's log reducer). */
export type AdapterTurnEvent = TurnEventInput & {
  /** Host message sequence, when the host has one. */
  readonly seq?: number
}
