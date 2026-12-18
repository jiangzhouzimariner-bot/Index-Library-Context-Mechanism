/**
 * Host-neutral adapter runtime: wires the pure `src/core` engine into any host
 * harness through a small normalized event/surface contract.
 *
 * Responsibilities (all host-neutral, zero Cordis/dsh imports):
 * - live turn ingestion from normalized {@link AdapterTurnEvent}s, sharing the
 *   same reducer as cold-ledger rebuilds;
 * - a tool-output guard: outputs above `toolOutputMaxBytes` are archived to disk
 *   and replaced by a compact placeholder;
 * - transient read-back folding: earlier `open_library` / `get_turn_raw` /
 *   `read_archived_output` results collapse to placeholders on the next step;
 * - pending freeze-batch projection and overflow/manual collision packs,
 *   expressed as {@link SurfaceInstruction}s the host applies to its own surface;
 * - per-session snapshot persistence, eviction, and disposal;
 * - the host-neutral definitions of the three model-facing retrieval tools.
 *
 * A host adapter only has to: forward normalized events, surface tool results
 * for the guard, call `beforeStep` before each model step, call
 * `handleOverflow` on a context-window overflow, and apply the returned
 * {@link SurfaceInstruction}s to its model-visible surface.
 *
 * @module index-library-context/adapter/runtime
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ToolOutputArchive } from '../core/archive.js'
import { IndexContextEngine, TRANSIENT_READ_TOOLS } from '../core/engine.js'
import { PROMPT_SECTION_NAME, renderIndexContextPrompt } from '../core/prompt.js'
import { extractTurnIndex } from '../core/summarizer.js'
import {
  applyTurnEvent,
  collectTurns,
  createRawTurnBuilder,
  finalizeRawTurn,
} from '../core/turn.js'
import type { RawTurnBuilder, TurnEventInput } from '../core/turn.js'
import { resolveIndexContextOptions } from '../core/types.js'
import type { IndexMode } from '../core/types.js'
import type {
  AdapterToolResult,
  AdapterToolSpec,
  AdapterTurnEvent,
  BeforeStepResult,
  CheckpointInstruction,
  FoldReadInstruction,
  IndexContextHost,
  IndexContextRuntimeConfig,
  PackResult,
  ReadResultRef,
  ResolvedRuntimeConfig,
  SurfaceInstruction,
  TurnEventResult,
} from './types.js'

/** Snapshot file name written inside the per-session archive directory. */
export const SNAPSHOT_NAME = 'index-session.json'

/** Upper bound for one paginated raw read so a single call cannot blow up the hot window. */
export const MAX_READ_LINES = 300
/** Default line budget for one `get_turn_raw` call. */
export const DEFAULT_READ_LINES = 120
/** Default line budget for one `read_archived_output` call. */
export const DEFAULT_ARCHIVE_LINES = 80

export { PROMPT_SECTION_NAME }

/** Default data directory: `$INDEX_CONTEXT_HOME` or `~/.index-context`. */
export function defaultDataDir(): string {
  const fromEnv = process.env.INDEX_CONTEXT_HOME
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.index-context')
}

/** Validate and default the runtime configuration. */
export function resolveRuntimeConfig(config: IndexContextRuntimeConfig = {}): ResolvedRuntimeConfig {
  const engineOptions = resolveIndexContextOptions({
    ...config.mode === undefined ? {} : { mode: config.mode as IndexMode },
    ...config.hotWindowTurns === undefined ? {} : { hotWindowTurns: config.hotWindowTurns },
    ...config.indexMaxChars === undefined ? {} : { indexMaxChars: config.indexMaxChars },
    ...config.maxSessions === undefined ? {} : { maxSessions: config.maxSessions },
    ...config.toolOutputMaxBytes === undefined ? {} : { toolOutputMaxBytes: config.toolOutputMaxBytes },
  })
  const persistDebounceMs = config.persistDebounceMs ?? 50
  if (typeof persistDebounceMs !== 'number' || !Number.isFinite(persistDebounceMs) || persistDebounceMs < 0) {
    throw new Error(`index-context: persistDebounceMs (${String(persistDebounceMs)}) must be a non-negative number`)
  }
  return Object.freeze({
    mode: engineOptions.mode,
    hotWindowTurns: engineOptions.hotWindowTurns,
    indexMaxChars: engineOptions.indexMaxChars,
    strictGrounding: config.strictGrounding ?? true,
    maxSessions: engineOptions.maxSessions,
    toolOutputMaxBytes: engineOptions.toolOutputMaxBytes,
    dataDir: config.dataDir ?? defaultDataDir(),
    persistDebounceMs,
  })
}

/** Per-session ingestion bookkeeping kept outside the pure engine. */
interface SessionTracker {
  builder?: RawTurnBuilder
  /** callId -> tool name for every tool call seen in this session. */
  readonly callNames: Map<string, string>
  /** Turns this open turn has read back, captured from successful `get_turn_raw` calls. */
  recalledTurnIds: number[]
  /** callId -> turn_id requested via `get_turn_raw` during the open turn. */
  readonly rawCalls: Map<string, number>
}

/** Clamp a model-supplied integer into [min, max]. */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, numeric))
}

/** Narrow an unknown record of tool arguments. */
function asRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
}

/** Whether a rebuilt turn recorded anything the model could have seen. */
function hasContent(record: { userText: string; assistantTexts: readonly string[]; toolCalls: readonly unknown[]; toolResults: readonly unknown[] }): boolean {
  return record.userText.length > 0 || record.assistantTexts.length > 0
    || record.toolCalls.length > 0 || record.toolResults.length > 0
}

/** Turn id of the open turn at the tail of a normalized host log, if any. */
function openTurnOf(events: readonly TurnEventInput[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'turn/start' && typeof event.turn === 'number') return event.turn
  }
  return undefined
}

/**
 * Host-neutral indexed-context runtime.
 *
 * One instance owns one {@link IndexContextEngine} and all per-session
 * bookkeeping. It never touches a host surface directly: every surface change
 * is returned as a {@link SurfaceInstruction}.
 */
export class IndexContextRuntime {
  readonly config: ResolvedRuntimeConfig
  readonly engine: IndexContextEngine
  readonly archive: ToolOutputArchive
  private readonly host: IndexContextHost | undefined
  private readonly warn: (message: string) => void
  private readonly trackers = new Map<string, SessionTracker>()
  private readonly pendingArchived = new Map<string, Set<number>>()
  private readonly stateReady = new Map<string, Promise<void>>()
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly snapshotWrites = new Set<Promise<void>>()
  private readonly gates = new Map<string, Promise<unknown>>()
  /** sessionId + callId of transient read results already folded into a placeholder. */
  private readonly foldedReads = new Set<string>()

  constructor(config: IndexContextRuntimeConfig = {}, options: { host?: IndexContextHost; warn?: (message: string) => void } = {}) {
    this.config = resolveRuntimeConfig(config)
    this.host = options.host
    this.warn = options.warn ?? (() => {})
    this.archive = new ToolOutputArchive(join(this.config.dataDir, 'archive'))
    this.engine = new IndexContextEngine(
      {
        mode: this.config.mode,
        hotWindowTurns: this.config.hotWindowTurns,
        indexMaxChars: this.config.indexMaxChars,
        maxSessions: this.config.maxSessions,
        toolOutputMaxBytes: this.config.toolOutputMaxBytes,
      },
      this.archive,
      snapshot => {
        void this.trackSnapshotWrite(snapshot.sessionId, this.archive.writeSessionSnapshot(snapshot.sessionId, SNAPSHOT_NAME, snapshot))
      },
    )
    this.host?.setSystemPrompt?.(renderIndexContextPrompt(this.config.indexMaxChars, this.config.strictGrounding))
  }

  // ─────────────────────── Snapshot persistence ───────────────────────

  private trackSnapshotWrite(sessionId: string, write: Promise<unknown>): Promise<void> {
    const tracked = write.then(() => undefined, (error: unknown) => {
      this.warn(`index-context: failed to write session snapshot for ${sessionId}: ${String(error)}`)
    })
    this.snapshotWrites.add(tracked)
    void tracked.finally(() => { this.snapshotWrites.delete(tracked) })
    return tracked
  }

  /** Flush one session's current engine state to disk (serialized per file). */
  async flushSession(sessionId: string): Promise<void> {
    const snapshot = this.engine.snapshotSession(sessionId)
    if (snapshot === undefined) return
    await this.trackSnapshotWrite(sessionId, this.archive.writeSessionSnapshot(sessionId, SNAPSHOT_NAME, snapshot))
  }

  /** Schedule a debounced snapshot write for one session. */
  private persistSnapshot(sessionId: string): void {
    if (this.persistTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(sessionId)
      void this.flushSession(sessionId)
    }, this.config.persistDebounceMs)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
    this.persistTimers.set(sessionId, timer)
  }

  /** Restore one session from disk when it is not in memory yet. */
  ensureState(sessionId: string): Promise<void> {
    if (this.engine.hasSession(sessionId)) return Promise.resolve()
    let ready = this.stateReady.get(sessionId)
    if (ready === undefined) {
      ready = (async () => {
        const snapshot = await this.archive.readSessionSnapshot(sessionId, SNAPSHOT_NAME)
        if (snapshot !== undefined) this.engine.restoreSession(snapshot)
      })()
      this.stateReady.set(sessionId, ready)
    }
    return ready.finally(() => {
      if (this.stateReady.get(sessionId) === ready) this.stateReady.delete(sessionId)
    })
  }

  /** Serialize async work per session (archive writes, restores). */
  private serialize<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.gates.get(sessionId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tail = next.then(() => undefined, () => undefined)
    this.gates.set(sessionId, tail)
    return next.finally(() => {
      if (this.gates.get(sessionId) === tail) this.gates.delete(sessionId)
    })
  }

  // ─────────────────────── Turn event ingestion ───────────────────────

  private trackerOf(sessionId: string): SessionTracker {
    let tracker = this.trackers.get(sessionId)
    if (tracker === undefined) {
      tracker = { callNames: new Map(), recalledTurnIds: [], rawCalls: new Map() }
      this.trackers.set(sessionId, tracker)
    }
    return tracker
  }

  /**
   * Feed one normalized turn event to the live ingestion state machine.
   *
   * `turn/end` finalizes the raw record, ingests it into the engine, and applies
   * the auto-archive decision. Every other event only updates the open turn
   * builder. Returns archive decisions so the host can react to them.
   */
  ingestEvent(sessionId: string, event: AdapterTurnEvent): TurnEventResult {
    const tracker = this.trackerOf(sessionId)
    switch (event.type) {
      case 'turn/start': {
        const turnId = event.turn ?? 0
        tracker.builder = createRawTurnBuilder(sessionId, turnId)
        if (event.time !== undefined) tracker.builder.startedAt = event.time
        tracker.recalledTurnIds = []
        tracker.rawCalls.clear()
        return { archivedTurnIds: [], pendingCheckpointTurns: [] }
      }
      case 'user/message':
      case 'assistant/message':
      case 'tool/result': {
        if (tracker.builder !== undefined) applyTurnEvent(tracker.builder, event)
        if (event.type === 'tool/result') {
          const recalled = tracker.rawCalls.get(event.callId ?? '')
          if (recalled !== undefined && event.isError !== true) tracker.recalledTurnIds.push(recalled)
        }
        return { archivedTurnIds: [], pendingCheckpointTurns: [] }
      }
      case 'tool/call': {
        const callId = event.callId ?? ''
        if (event.toolName !== undefined) tracker.callNames.set(callId, event.toolName)
        if (tracker.builder !== undefined) applyTurnEvent(tracker.builder, event)
        if (event.toolName === 'get_turn_raw') {
          try {
            const parsed = JSON.parse(event.text ?? '{}') as { turn_id?: unknown }
            if (typeof parsed.turn_id === 'number' && Number.isSafeInteger(parsed.turn_id) && parsed.turn_id > 0) {
              tracker.rawCalls.set(callId, parsed.turn_id)
            }
          } catch {
            // Malformed arguments never break ingestion.
          }
        }
        return { archivedTurnIds: [], pendingCheckpointTurns: [] }
      }
      case 'turn/end': {
        const builder = tracker.builder
        tracker.builder = undefined
        if (builder === undefined) return { archivedTurnIds: [], pendingCheckpointTurns: [] }
        builder.endedAt = event.time
        builder.recalledTurnIds = [...new Set(tracker.recalledTurnIds)].sort((a, b) => a - b)
        if (builder.assistantTexts.length > 0) {
          builder.finalAssistantText = builder.assistantTexts[builder.assistantTexts.length - 1]
        }
        const record = finalizeRawTurn(builder)
        tracker.recalledTurnIds = []
        tracker.rawCalls.clear()
        let archivedTurnIds: readonly number[] = []
        try {
          if (!this.engine.hasRawTurn(sessionId, record.turnId)) {
            const decision = this.engine.ingestTurn(sessionId, record)
            archivedTurnIds = decision.turnIds
            if (decision.turnIds.length > 0) this.markPending(sessionId, decision.turnIds)
          }
          this.persistSnapshot(sessionId)
        } catch (error: unknown) {
          this.warn(`index-context: turn ingestion failed for session ${sessionId}: ${String(error)}`)
        }
        return {
          ingestedTurnId: record.turnId,
          archivedTurnIds,
          pendingCheckpointTurns: this.pendingTurns(sessionId),
        }
      }
      default:
        return { archivedTurnIds: [], pendingCheckpointTurns: [] }
    }
  }

  /**
   * Adopt turns rebuilt from a host event log that were never live-ingested
   * (an interrupted turn without `turn/end`, or a turn from before mount).
   */
  adoptMissingTurns(sessionId: string, events: readonly TurnEventInput[], options: { includeOpenTurn?: boolean } = {}): number[] {
    const records = collectTurns(sessionId, events)
    const missing = records.filter(record => {
      if (this.engine.hasRawTurn(sessionId, record.turnId)) return false
      if (record.partial === true && !hasContent(record)) return false
      return options.includeOpenTurn === true || record.partial !== true
    })
    if (missing.length === 0) return []
    const adopted = this.engine.adoptTurns(sessionId, missing)
    if (adopted.length > 0) this.markPending(sessionId, adopted)
    return adopted
  }

  // ─────────────────────── Tool output guard ───────────────────────

  /**
   * Intercept one tool output: archive it to disk when it exceeds the
   * configured byte budget, unless the tool is one of the transient read tools.
   * @returns `archived: false` with the original text when untouched; otherwise
   * the compact placeholder text the host should show the model instead.
   */
  async guardToolOutput(
    sessionId: string,
    input: { readonly toolName: string; readonly callId: string; readonly text: string },
  ): Promise<{ readonly archived: boolean; readonly content: string }> {
    if (TRANSIENT_READ_TOOLS.has(input.toolName)) return { archived: false, content: input.text }
    const bytes = Buffer.byteLength(input.text, 'utf8')
    if (bytes <= this.config.toolOutputMaxBytes) return { archived: false, content: input.text }
    await this.ensureState(sessionId)
    const decision = await this.serialize(sessionId, () => this.engine.ingestToolOutput(sessionId, input))
    if (!decision.archived) return { archived: false, content: input.text }
    this.persistSnapshot(sessionId)
    return { archived: true, content: decision.content }
  }

  // ─────────────────────── Pending freeze projection ───────────────────────

  /** Mark newly frozen turns as waiting for a surface checkpoint. */
  private markPending(sessionId: string, turnIds: readonly number[]): void {
    if (turnIds.length === 0) return
    let set = this.pendingArchived.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.pendingArchived.set(sessionId, set)
    }
    for (const turnId of turnIds) set.add(turnId)
  }

  /** Whether one session has an unprojected freeze batch. */
  hasPending(sessionId: string): boolean {
    return (this.pendingArchived.get(sessionId)?.size ?? 0) > 0
  }

  /** Pending turn ids waiting for the next checkpoint, ascending. */
  pendingTurns(sessionId: string): number[] {
    return [...(this.pendingArchived.get(sessionId) ?? [])].sort((a, b) => a - b)
  }

  /**
   * Build the append-only checkpoint instruction for the pending freeze batch.
   * Returns undefined when nothing is pending.
   */
  flushPending(sessionId: string): CheckpointInstruction | undefined {
    const pending = this.pendingArchived.get(sessionId)
    if (pending === undefined || pending.size === 0) return undefined
    const turnIds = [...pending].sort((a, b) => a - b)
    const text = this.engine.renderBatchCheckpoint(sessionId, turnIds)
    this.pendingArchived.delete(sessionId)
    return { kind: 'checkpoint', reason: 'freeze', text, turnIds, replaceAllArchived: false }
  }

  /**
   * Collision pack (`context-overflow` or manual `/compact`): adopt everything
   * still in the host log, pack earlier turns into one library while keeping
   * the interrupted open turn's summary resident, and return one merged
   * checkpoint instruction replacing the archived prefix.
   */
  pack(sessionId: string, options: {
    readonly logEvents?: readonly TurnEventInput[]
    readonly includeOpenTurn?: boolean
    readonly reason: 'overflow' | 'manual'
  } = { reason: 'manual' }): PackResult {
    const openTurn = options.logEvents === undefined ? undefined : openTurnOf(options.logEvents)
    if (options.logEvents !== undefined) {
      this.adoptMissingTurns(sessionId, options.logEvents, { includeOpenTurn: options.includeOpenTurn === true })
    }
    const packed = this.engine.packLibrary(
      sessionId,
      openTurn === undefined ? {} : { keepResidentTurnIds: [openTurn] },
    )
    if (packed.archivedTurnIds.length > 0) this.markPending(sessionId, packed.archivedTurnIds)
    const checkpoint = this.buildCollisionCheckpoint(sessionId, options.reason)
    this.pendingArchived.delete(sessionId)
    if (checkpoint === undefined) return { compacted: false, retry: false }
    return { compacted: true, retry: options.reason === 'overflow', checkpoint }
  }

  private buildCollisionCheckpoint(sessionId: string, reason: 'overflow' | 'manual'): CheckpointInstruction | undefined {
    if (!this.engine.hasSession(sessionId)) return undefined
    // The checkpoint carries the merged library plus any resident interrupted
    // turn's summary; every archived turn's surface nodes are replaced.
    const archived = this.engine.archivedTurns(sessionId)
    if (archived.length === 0) return undefined
    return {
      kind: 'checkpoint',
      reason,
      text: this.engine.renderCheckpoint(sessionId),
      turnIds: archived,
      replaceAllArchived: true,
    }
  }

  // ─────────────────────── Transient read-back folding ───────────────────────

  /**
   * Compute the placeholder instructions for transient read tool results from
   * earlier turns. The host replaces each listed `tool/result` node on its
   * surface; the raw log stays untouched. Idempotent per callId.
   */
  foldableReads(sessionId: string, beforeTurn: number, readResults: readonly ReadResultRef[]): FoldReadInstruction[] {
    const instructions: FoldReadInstruction[] = []
    for (const entry of readResults) {
      if (entry.turnId >= beforeTurn) continue
      if (entry.toolName === undefined || !TRANSIENT_READ_TOOLS.has(entry.toolName)) continue
      if (entry.callId === undefined) continue
      const key = `${sessionId}\u0000${entry.callId}`
      if (this.foldedReads.has(key)) continue
      this.foldedReads.add(key)
      instructions.push({
        kind: 'fold-read',
        turnId: entry.turnId,
        callId: entry.callId,
        toolName: entry.toolName,
        text: this.engine.foldPlaceholder(entry.toolName, entry.turnId),
      })
    }
    return instructions
  }

  // ─────────────────────── Step lifecycle ───────────────────────

  /**
   * Called before each model step. Produces (in order) the fold instructions
   * for earlier transient read results and the checkpoint instruction for a
   * pending freeze batch. Nothing proactive happens here: a collision pack only
   * runs on an explicit overflow or manual call.
   */
  beforeStep(sessionId: string, options: {
    readonly turn: number
    readonly readResults?: readonly ReadResultRef[]
  }): BeforeStepResult {
    const folds = options.readResults === undefined
      ? []
      : this.foldableReads(sessionId, options.turn, options.readResults)
    const checkpoint = this.flushPending(sessionId)
    const instructions: SurfaceInstruction[] = [...folds]
    if (checkpoint !== undefined) instructions.push(checkpoint)
    return {
      instructions,
      folds,
      ...checkpoint === undefined ? {} : { checkpoint },
    }
  }

  /**
   * Handle a provider context-window overflow: adopt what is still in the host
   * log, pack earlier turns into one library (the interrupted open turn's
   * summary stays resident), and return the merged checkpoint + `retry`.
   */
  handleOverflow(sessionId: string, logEvents?: readonly TurnEventInput[]): PackResult {
    return this.pack(sessionId, {
      ...logEvents === undefined ? {} : { logEvents },
      includeOpenTurn: true,
      reason: 'overflow',
    })
  }

  /** Handle an explicit manual compaction request (e.g. `/compact`). */
  compactNow(sessionId: string, logEvents?: readonly TurnEventInput[]): PackResult {
    return this.pack(sessionId, {
      ...logEvents === undefined ? {} : { logEvents },
      includeOpenTurn: true,
      reason: 'manual',
    })
  }

  // ─────────────────────── Disposal & unload ───────────────────────

  /** Flush one session (if in memory) and drop all its in-memory bookkeeping. */
  disposeSession(sessionId: string): void {
    const timer = this.persistTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.persistTimers.delete(sessionId)
    }
    this.engine.evictSession(sessionId)
    this.trackers.delete(sessionId)
    this.stateReady.delete(sessionId)
    this.gates.delete(sessionId)
    this.pendingArchived.delete(sessionId)
  }

  /** Flush every in-memory session and await all queued snapshot writes. */
  async flushAll(): Promise<void> {
    for (const timer of this.persistTimers.values()) clearTimeout(timer)
    this.persistTimers.clear()
    for (const sessionId of this.engine.sessionIds()) void this.flushSession(sessionId)
    await Promise.all([...this.snapshotWrites])
  }

  /** Unload the runtime: flush everything and clear all in-memory bookkeeping. */
  async unload(): Promise<void> {
    await this.flushAll()
    this.trackers.clear()
    this.stateReady.clear()
    this.gates.clear()
    this.pendingArchived.clear()
    this.foldedReads.clear()
  }

  // ─────────────────────── Prompt & tools ───────────────────────

  /** System prompt section text (grounding rule + `<turn_index>` contract). */
  systemPromptText(): string {
    return renderIndexContextPrompt(this.config.indexMaxChars, this.config.strictGrounding)
  }

  /** The three host-neutral model-facing retrieval tools bound to this runtime. */
  tools(): AdapterToolSpec[] {
    const openLibrary: AdapterToolSpec = {
      name: 'open_library',
      description: '展开并查阅指定记忆库内的全部单轮摘要及回读权重。重要规则：每当遇到上下文中未明示、已折叠或任何不确定的历史背景、架构决策、代码路径、配置细节或先前约定时，必须优先调用本工具翻阅自己索引库中的相关内容核实，严禁凭借模糊印象猜测或脑补。',
      parameters: {
        type: 'object',
        properties: {
          library_id: { type: 'string', description: 'The library id printed in the resident <library_index> block (e.g. "lib_1-8").' },
        },
        required: ['library_id'],
        additionalProperties: false,
      },
      execute: (sessionId, rawArgs) => {
        const args = asRecord(rawArgs)
        const libraryId = typeof args.library_id === 'string' ? args.library_id.trim() : ''
        const result = this.engine.openLibrary(sessionId, { libraryId })
        return { found: result.libraryId !== undefined, text: result.text }
      },
    }

    const getTurnRaw: AdapterToolSpec = {
      name: 'get_turn_raw',
      description: '按轮次 ID 读取底层无损保存的完整历史对话原文与工具调用记录。重要规则：当索引摘要信息不足，或遇到任何不确定的具体实现细节、原话、报错日志与参数时，必须优先调用本工具核对原文证据，严禁猜测或编造。读取内容仅在当前轮次有效。',
      parameters: {
        type: 'object',
        properties: {
          turn_id: { type: 'integer', description: 'The 1-based turn number shown in a <turn_summary turn="N"> tag or a library listing.' },
          offset: { type: 'integer', description: 'Optional 1-based line to continue from, printed by a previous call as "next starts at line N". Omit to read from line 1.' },
        },
        required: ['turn_id'],
        additionalProperties: false,
      },
      execute: (sessionId, rawArgs) => {
        const args = asRecord(rawArgs)
        const turnId = typeof args.turn_id === 'number' && Number.isSafeInteger(args.turn_id) ? args.turn_id : Number(args.turn_id)
        if (!Number.isSafeInteger(turnId) || turnId <= 0) {
          return { found: false, text: 'turn_id must be a positive integer.' }
        }
        const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
        const page = this.engine.getTurnRaw(sessionId, turnId, { offset, limit: DEFAULT_READ_LINES })
        if (page === undefined) {
          return {
            found: false,
            text: `Turn ${turnId} does not exist in this session's cold ledger. Turns still in the active hot window are already verbatim in your context.`,
          }
        }
        const header = `[turn ${page.turnId} raw | lines ${page.offset}-${page.offset + Math.max(0, page.returnedLines - 1)} of ${page.totalLines}]`
        const footer = page.nextOffset === null
          ? 'End of turn.'
          : `More raw lines exist: call get_turn_raw with turn_id=${page.turnId} and offset=${page.nextOffset}.`
        return {
          found: true,
          text: [header, page.text.length > 0 ? page.text : '(no lines on this page)', footer].join('\n'),
        }
      },
    }

    const readArchivedOutput: AdapterToolSpec = {
      name: 'read_archived_output',
      description: 'Page through an oversized tool output that was truncated and archived to disk (identified by archive_id from the [tool output archived ...] placeholder). Supports offset/limit line pagination and an optional keyword filter that returns matching lines with their line numbers. Use it instead of guessing omitted output.',
      parameters: {
        type: 'object',
        properties: {
          archive_id: { type: 'string', description: 'The archive_id printed in the archive placeholder.' },
          offset: { type: 'integer', description: '1-based first line (or first keyword match) to return. Defaults to 1.' },
          limit: { type: 'integer', description: 'Maximum lines to return. Defaults to 80; clamped to 300.' },
          keyword: { type: 'string', description: 'Optional case-insensitive substring; returns matching lines only.' },
        },
        required: ['archive_id'],
        additionalProperties: false,
      },
      execute: async (_sessionId, rawArgs) => {
        const args = asRecord(rawArgs)
        const archiveId = typeof args.archive_id === 'string' ? args.archive_id.trim() : ''
        const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER)
        const limit = clampInt(args.limit, DEFAULT_ARCHIVE_LINES, 1, MAX_READ_LINES)
        const keyword = typeof args.keyword === 'string' ? args.keyword : undefined
        const result = await this.engine.readArchivedOutput(archiveId, {
          offset,
          limit,
          ...keyword === undefined ? {} : { keyword },
        })
        if (result === undefined) {
          return {
            found: false,
            text: `Archive "${archiveId}" was not found for this host. Only archive_id values printed in [tool output archived ...] placeholders can be read; do not invent content for missing archives.`,
          }
        }
        return { found: true, text: result.text }
      },
    }

    return [openLibrary, getTurnRaw, readArchivedOutput]
  }

  /** Hand the system prompt and tool definitions to the host hooks once. */
  mount(): AdapterToolSpec[] {
    const tools = this.tools()
    this.host?.setSystemPrompt?.(this.systemPromptText())
    this.host?.registerTools?.(tools)
    return tools
  }
}

/** Whether a turn's final assistant text carries a `<turn_index>` block (for hosts hiding tags). */
export function assistantTextHasTurnIndex(text: string): boolean {
  return extractTurnIndex(text, Number.MAX_SAFE_INTEGER) !== undefined
}

export type { AdapterToolResult }
