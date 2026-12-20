/**
 * Cordis `ctx.compaction` implementation backed by the two-tier indexed context engine.
 *
 * Replaces `@deepseek-ai/dsh-compaction-basic` (disable that bundle row in the
 * profile patch). Every replacement follows the durable dsh compaction
 * protocol so the surface fold and `ctx.tokenMeter` replay stay exact:
 *
 *   compaction/start (log-only)
 *   compaction/summary (log-only; shadow price of the replaced range)
 *   user/message with `surfaceOp: { op: 'replace', startSeq, endSeq }`
 *   compaction/end (log-only)
 *
 * There is no percentage-based pressure trigger: compaction runs only when the
 * provider reports a context-window overflow or when the user runs `/compact`.
 * A regular freeze batch is projected incrementally as append-only Turn-1
 * summaries; a collision packs earlier turns into one Tier-2 library and keeps
 * the interrupted turn's summary resident.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/compaction
 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import {
  CompactionEngine,
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import type {
  CompactionAgentContext,
  CompactionResult,
  CompactionTrigger,
  ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { IndexContextEngine } from '../core/engine.js'
import { collectTurns } from '../core/turn.js'
import type { TurnEventInput } from '../core/turn.js'
import type { LibraryRecord, RawTurnRecord, ResolvedIndexContextOptions } from '../core/types.js'
import { summarizeLibraryIndex } from './library-summary.js'
import type { LibrarySummaryMember } from './library-summary.js'
import { PACK_RECORD_TYPE } from './projection.js'
import { collectTurnModelContext, summarizeTurnIndex } from './turn-summary.js'

/**
 * Project dsh `SessionEvent`s onto the pure reducer's normalized facts.
 *
 * The cold-ledger rebuild in `src/core` must not import dsh runtime types, so
 * the adapter flattens each event into the few fields the reducer reads. Both
 * live ingestion and archive-time rebuilds run through the same reducer, which
 * is what makes a rebuilt record byte-identical to a live one.
 *
 * @param events - session log in append order.
 * @returns normalized events, in the same order.
 */
export function normalizeSessionEvents(events: readonly SessionEvent[]): TurnEventInput[] {
  const normalized: TurnEventInput[] = []
  for (const event of events) {
    // Surface replacements (folded transient reads, compaction checkpoints)
    // shadow existing nodes instead of appending new turn content.
    if (isReplacementSurfaceEvent(event)) continue
    switch (event.type) {
      case 'turn/start':
        normalized.push({ type: 'turn/start', turn: event.data.turn, time: event.time })
        break
      case 'turn/end':
        normalized.push({ type: 'turn/end', turn: event.data.turn, time: event.time })
        break
      case 'user/message':
        // A compaction checkpoint is a replacement of archived history, not user
        // input: folding it into a turn record would make the next summary quote
        // the checkpoint that replaced the previous one.
        if (isCompactCheckpointSource(event.data.source)) break
        normalized.push({ type: 'user/message', text: extractTextContent(event.data.content) })
        break
      case 'assistant/message':
        normalized.push({
          type: 'assistant/message',
          turn: event.data.turn,
          text: extractTextContent(event.data.message.content),
        })
        break
      case 'tool/call':
        normalized.push({
          type: 'tool/call',
          turn: event.data.turn,
          callId: String(event.data.callId),
          toolName: event.data.name,
          text: event.data.arguments,
        })
        break
      case 'tool/result':
        normalized.push({
          type: 'tool/result',
          turn: event.data.turn,
          callId: String(event.data.message.source.callId),
          text: extractTextContent(event.data.message.content),
          isError: event.data.message.isError === true,
        })
        break
      default:
        break
    }
  }
  return normalized
}

/**
 * Resolve the owning turn of one surface node without materializing the full log.
 *
 * Assistant and tool-result events carry their turn directly; other message
 * events walk back to the nearest turn boundary. Results are memoized per node
 * seq when a cache is supplied.
 */
function turnOfSurfaceNode(
  session: Session,
  seq: SessionSeq,
  cache?: Map<number, number | undefined>,
): number | undefined {
  if (cache?.has(seq)) return cache.get(seq)
  const event = session.eventAt(seq)
  let turn: number | undefined
  if (event?.type === 'assistant/message' || event?.type === 'tool/result'
    || event?.type === 'turn/start' || event?.type === 'turn/end') {
    turn = event.data.turn
  } else if (event !== undefined) {
    for (let cursor = Number(seq) - 1; cursor >= 0; cursor -= 1) {
      const prior = session.eventAt(cursor as SessionSeq)
      if (prior?.type === 'turn/start') {
        turn = prior.data.turn
        break
      }
      if (prior?.type === 'turn/end') break
    }
  }
  cache?.set(seq, turn)
  return turn
}

/** Find the open turn by walking back from the log tail (no full snapshot copy). */
function findOpenTurnInSession(session: Session): number | null {
  for (let cursor = Number(session.seq) - 1; cursor >= 0; cursor -= 1) {
    const event = session.eventAt(cursor as SessionSeq)
    if (event?.type === 'turn/end') return null
    if (event?.type === 'turn/start') return event.data.turn
  }
  return null
}

/** Deterministic local heuristic token estimate (content chars / 4 + role overhead). */
function heuristicMessageTokens(content: readonly ContentBlock[]): number {
  const text = extractTextContent(content)
  return Math.ceil(Array.from(text).length / 4) + 4
}

/**
 * Whether a rebuilt turn recorded anything the model could have seen.
 *
 * A turn interrupted between `turn/start` and its first message occupies no
 * context, so archiving it would only add an empty summary to the index.
 * @param record - rebuilt turn record.
 */
function hasContent(record: RawTurnRecord): boolean {
  return record.userText.length > 0
    || record.assistantTexts.length > 0
    || record.toolCalls.length > 0
    || record.toolResults.length > 0
}

/** Configured provider/model override for one auxiliary summary call; empty fields follow the session route. */
export interface SummaryRouteOverride {
  readonly provider?: string | undefined
  readonly model?: string | undefined
}

/** Configured route override for the Tier-2 library index; empty fields follow the session route. */
export type LibrarySummaryRoute = SummaryRouteOverride

/** Configured route override for Tier-1 turn summaries; empty fields follow the session route. */
export type TurnSummaryRoute = SummaryRouteOverride

/** Route overrides for both auxiliary summary kinds. */
export interface SummaryRoutes {
  readonly library?: LibrarySummaryRoute
  readonly turn?: TurnSummaryRoute
}

/** Adapter hooks injected by the plugin: restore lazy state and persist snapshots after mutations. */
export interface CompactionHooks {
  readonly ensureState?: (sessionId: string) => Promise<void>
  readonly persistSnapshot?: (sessionId: string) => Promise<void>
}

interface EffectiveSummaryRoute {
  readonly provider: string
  readonly model: string
}

interface LibraryIndexOutcome {
  readonly name?: string
  readonly route?: EffectiveSummaryRoute
}

/** Pick the first non-empty trimmed candidate. */
function firstNonEmpty(...candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    const value = candidate?.trim()
    if (value !== undefined && value.length > 0) return value
  }
  return undefined
}

/** Session-isolated indexed-context compaction service (`ctx.compaction`). */
export class IndexContextCompactionEngine extends CompactionEngine {
  private engine: IndexContextEngine
  private options: ResolvedIndexContextOptions
  private readonly summaryRoutes: () => SummaryRoutes
  /** Archived turns per session that are not yet projected into a surface checkpoint. */
  private readonly pendingArchived = new Map<string, Set<number>>()

  constructor(
    ctx: Context,
    engine: IndexContextEngine,
    options: ResolvedIndexContextOptions,
    summaryRoutes: () => SummaryRoutes = () => ({}),
    hooks: CompactionHooks = {},
  ) {
    super(ctx)
    this.engine = engine
    this.options = options
    this.summaryRoutes = summaryRoutes
    this.hooks = hooks
  }

  private readonly hooks: CompactionHooks

  /** Restore a lazy session snapshot before touching engine state. */
  private async ensureState(session: Session): Promise<void> {
    await this.hooks.ensureState?.(String(session.id))
  }

  /** Persist the session snapshot after an engine mutation. */
  private async persist(sessionId: string): Promise<void> {
    await this.hooks.persistSnapshot?.(sessionId)
  }

  /** Read the current engine instance (used by the plugin adapter). */
  get currentEngine(): IndexContextEngine {
    return this.engine
  }

  /** Read the current resolved options. */
  get currentOptions(): ResolvedIndexContextOptions {
    return this.options
  }

  /** Mark newly frozen turns as waiting for a surface checkpoint. */
  markPending(sessionId: string, turnIds: readonly number[]): void {
    if (turnIds.length === 0) return
    let set = this.pendingArchived.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.pendingArchived.set(sessionId, set)
    }
    for (const turnId of turnIds) set.add(turnId)
  }

  /** Drop the pending-freeze marker for a session that is being disposed. */
  clearPending(sessionId: string): void {
    this.pendingArchived.delete(sessionId)
  }

  /** Whether one session has an unprojected freeze batch. */
  hasPending(sessionId: string): boolean {
    return (this.pendingArchived.get(sessionId)?.size ?? 0) > 0
  }

  /**
   * Adopt every turn the session log contains but the engine never ingested.
   *
   * Compaction replaces a span of the model-visible surface with a checkpoint,
   * so anything still sitting in that span must be in the cold ledger first —
   * otherwise it is destroyed. Live ingestion only fires on `turn/end`, which
   * means two kinds of turn can be missing:
   *
   * - a turn that ended normally before this plugin mounted (or before its
   *   state was restored) — always safe to adopt;
   * - a turn that never ended: interrupted by a provider overflow, a
   *   cancellation, or a crash. `includeOpenTurn` decides whether it joins the
   *   archive.
   *
   * A turn that opened but recorded nothing is skipped: it occupies no context,
   * so archiving it would only pollute the index with an empty summary.
   *
   * @param session - session about to be compacted.
   * @param options.includeOpenTurn - also adopt a turn that never received `turn/end`.
   * @returns the adopted turn ids, ascending.
   */
  adoptMissingTurns(session: Session, options: { readonly includeOpenTurn?: boolean } = {}): number[] {
    const sessionId = String(session.id)
    const records = collectTurns(sessionId, normalizeSessionEvents(session.snapshotEvents()))
    const missing = records.filter(record => {
      if (this.engine.hasRawTurn(sessionId, record.turnId)) return false
      if (record.partial === true && !hasContent(record)) return false
      return options.includeOpenTurn === true || record.partial !== true
    })
    if (missing.length === 0) return []
    return this.engine.adoptTurns(sessionId, missing)
  }

  /** Use the singleton token meter when mounted. */
  private meter(): {
    estimateMessage(message: Message): number
    measure(session: Session): { nodes: readonly { seq: SessionSeq; heuristicTokens: number }[]; totalTokens?: number }
  } | undefined {
    const meter = this.ctx.get('tokenMeter')
    return meter === undefined ? undefined : meter
  }

  /** Estimate the fixed-heuristic price of one message. */
  priceMessage(message: Message): number {
    const meter = this.meter()
    if (meter !== undefined) {
      try {
        return meter.estimateMessage(message)
      } catch {
        // fall through to the deterministic local estimate
      }
    }
    return heuristicMessageTokens(message.content)
  }

  /** Price the shadowed surface nodes for the `compaction/summary` metering event. */
  private priceShadowed(session: Session, shadowedSeqs: readonly SessionSeq[]): number {
    const meter = this.meter()
    if (meter !== undefined) {
      try {
        const measurement = meter.measure(session)
        const priceBySeq = new Map<number, number>()
        for (const node of measurement.nodes) priceBySeq.set(node.seq, node.heuristicTokens)
        let total = 0
        for (const seq of shadowedSeqs) total += priceBySeq.get(seq) ?? 0
        return total
      } catch {
        // fall through to local pricing
      }
    }
    let total = 0
    for (const seq of shadowedSeqs) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      const message = session.deriveEventMessage(event)
      if (message !== null) total += heuristicMessageTokens(message.content)
    }
    return total
  }

  /**
   * Collision fallback, step 1 + step 2: weighted library pack plus raw-to-summary.
   *
   * Only a provider overflow (or `/compact`) reaches here. Every earlier
   * Tier-1 summary — including the ones already folded into an older library —
   * is merged sideways into one Tier-2 library, guided by the disk
   * `recall_count`. The interrupted open turn's Tier-1 summary stays resident
   * in the checkpoint instead of being folded into the library, so the model
   * can continue after the retry.
   *
   * There is deliberately no percentage-based background trigger: the prefix
   * changes only when the window genuinely overflows.
   */
  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    // No proactive pressure compaction: only a real provider overflow compacts.
    if (trigger !== 'context-overflow') return null
    const session = agent.session
    const sessionId = String(session.id)
    await this.ensureState(session)
    // The open turn is being abandoned, so it must be adopted and summarised too.
    // Its summary stays resident in the checkpoint; earlier turns go into the library.
    const openTurn = findOpenTurnInSession(session)
    const adopted = this.adoptMissingTurns(session, { includeOpenTurn: true })
    if (adopted.length > 0) this.markPending(sessionId, adopted)
    // Write every pending Tier-1 summary (interrupted/cut-off turns, including
    // the adopted open turn) before the pack freezes them.
    await this.summarizePendingTurns(session, agent.options, signal)
    signal.throwIfAborted()
    const keepResident = openTurn === null ? [] : [openTurn]
    // Ask the routed model for the Tier-2 library index first; a failed or
    // unavailable call falls back to the deterministic digest inside packLibrary.
    const library = await this.libraryIndexName(session, agent, keepResident, signal)
    signal.throwIfAborted()
    const packed = this.engine.packLibrary(sessionId, {
      ...keepResident.length === 0 ? {} : { keepResidentTurnIds: keepResident },
      ...library.name === undefined ? {} : { libraryName: library.name },
    })
    this.markPending(sessionId, packed.archivedTurnIds)
    const result = this.collisionFlush(session, packed, {
      signal,
      ...library.route === undefined ? {} : { summaryRoute: library.route },
    })
    await this.persist(sessionId)
    return result
  }

  /**
   * Explicit `/compact` entry: idle-session weighted pack plus a durability flush.
   * @throws {@link ManualCompactionError} when the agent is busy or the transaction fails.
   */
  override async compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    let taskStarted = false
    try {
      return await agent.runMaintenance(async (agentSignal) => {
        taskStarted = true
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const session = agent.session
          const sessionId = String(session.id)
          await this.ensureState(session)
          // `/compact` must fold everything the model currently sees, including an
          // interrupted turn that never reached the live ingestion path. The
          // interrupted turn's summary stays resident; earlier turns go into the library.
          const openTurn = findOpenTurnInSession(session)
          const adopted = this.adoptMissingTurns(session, { includeOpenTurn: true })
          if (adopted.length > 0) this.markPending(sessionId, adopted)
          // Write every pending Tier-1 summary before the pack freezes them.
          await this.summarizePendingTurns(session, agent.options, operationSignal)
          operationSignal.throwIfAborted()
          const keepResident = openTurn === null ? [] : [openTurn]
          // Ask the routed model for the Tier-2 library index first; a failed or
          // unavailable call falls back to the deterministic digest inside packLibrary.
          const library = await this.libraryIndexName(session, agent, keepResident, operationSignal)
          operationSignal.throwIfAborted()
          const packed = this.engine.packLibrary(sessionId, {
            ...keepResident.length === 0 ? {} : { keepResidentTurnIds: keepResident },
            ...library.name === undefined ? {} : { libraryName: library.name },
          })
          this.markPending(sessionId, packed.archivedTurnIds)
          let result: CompactionResult | null
          try {
            result = this.collisionFlush(session, packed, {
              signal: operationSignal,
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              ...library.route === undefined ? {} : { summaryRoute: library.route },
            })
          } catch (error: unknown) {
            throw new ManualCompactionError('commit', 'manual compaction failed to commit the checkpoint', { cause: error })
          }
          if (result !== null) {
            try {
              await this.ctx.sessions.flush(session)
            } catch (error: unknown) {
              throw new ManualCompactionError('persistence', 'manual compaction failed to flush the session log', { cause: error })
            }
          }
          try {
            await this.persist(sessionId)
          } catch (error: unknown) {
            throw new ManualCompactionError('persistence', 'manual compaction failed to persist the index snapshot', { cause: error })
          }
          return result
        } catch (error: unknown) {
          if (error instanceof ManualCompactionError) throw error
          if (operationSignal.aborted) {
            throw new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: error })
          }
          throw error
        }
      })
    } catch (error: unknown) {
      if (error instanceof ManualCompactionError) throw error
      if (!taskStarted) {
        throw new ManualCompactionError(
          'busy',
          'manual compaction requires an idle agent with no waking queued work',
          { cause: error },
        )
      }
      throw new ManualCompactionError('summary', 'manual compaction failed to prepare the checkpoint', { cause: error })
    }
  }

  /** Log a non-fatal diagnostic without letting logging break compaction. */
  private warn(message: string): void {
    try {
      this.ctx.logger.warn(message)
    } catch {
      // Diagnostics must never break compaction.
    }
  }

  /**
   * Write Tier-1 summaries for every pending turn still holding the
   * deterministic fallback placeholder. Runs before the window rotation can
   * freeze them and before a collision pack; frozen summaries are never
   * rewritten. Each call gives the summary model that turn's complete
   * model-visible input reconstructed from the append-only log (system prompt,
   * request tool declarations, existing summaries, hot-window turns, transient
   * tool outputs, recall results). A failed or unavailable call leaves the
   * deterministic fallback in place.
   *
   * @param session - owning session.
   * @param route - agent-side provider/model fallback when the log has no route yet.
   * @param signal - optional cancellation signal; aborts propagate.
   * @returns the number of pending summaries replaced by model text.
   */
  async summarizePendingTurns(
    session: Session,
    route: { readonly provider?: string | undefined; readonly model?: string | undefined } = {},
    signal?: AbortSignal,
  ): Promise<number> {
    signal?.throwIfAborted()
    const sessionId = String(session.id)
    await this.ensureState(session)
    const turns = this.engine.fallbackPendingTurns(sessionId)
    if (turns.length === 0) return 0
    const override = this.summaryRoutes().turn
    const header = session.requestHeader()?.config
    const provider = firstNonEmpty(override?.provider, header?.provider, route.provider)
    const model = firstNonEmpty(override?.model, header?.model, route.model)
    if (provider === undefined || model === undefined) return 0
    let replaced = 0
    for (const turn of turns) {
      signal?.throwIfAborted()
      try {
        const context = collectTurnModelContext(session, turn.turnId, this.ctx.sessions.messageProjections)
        if (context.messages.length === 0) continue
        signal?.throwIfAborted()
        const text = await summarizeTurnIndex(this.ctx, {
          sessionId: session.id,
          provider,
          model,
          turn,
          messages: context.messages,
          ...context.tools === undefined ? {} : { tools: context.tools },
          ...context.toolHistory === undefined ? {} : { toolHistory: context.toolHistory },
          maxChars: this.engine.indexMaxChars,
          ...signal === undefined ? {} : { signal },
        })
        signal?.throwIfAborted()
        if (text !== undefined && this.engine.backfillPendingSummary(sessionId, turn.turnId, text)) {
          replaced += 1
        }
      } catch (error: unknown) {
        if (signal?.aborted === true) throw error
        this.warn(`index-library-context-mechanism: turn summary failed for turn ${turn.turnId}: ${String(error)}`)
      }
    }
    if (replaced > 0) await this.persist(sessionId)
    return replaced
  }

  /**
   * Ask the routed model for the Tier-2 library index text covering every
   * summary the upcoming pack folds into the library: frozen summaries plus
   * still-pending hot turns, minus the resident exception.
   *
   * @returns clean model text, or undefined when no route is available, there
   *   are no members, or the call fails; the deterministic digest is the fallback.
   * @throws the abort reason when the compaction signal is aborted.
   */
  private async libraryIndexName(
    session: Session,
    agent: CompactionAgentContext,
    keepResidentTurnIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<LibraryIndexOutcome> {
    const sessionId = String(session.id)
    const kept = new Set(keepResidentTurnIds)
    const turnIds = [...new Set([...this.engine.archivedTurns(sessionId), ...this.engine.hotTurns(sessionId)])]
      .filter(turnId => !kept.has(turnId))
      .sort((a, b) => a - b)
    const members: LibrarySummaryMember[] = []
    for (const turnId of turnIds) {
      const summary = this.engine.summaryOf(sessionId, turnId)
      if (summary === undefined) continue
      members.push({ turnId, text: summary.text, recallCount: summary.recallCount })
    }
    if (members.length === 0) return {}
    // An unchanged membership reuses the existing library record byte-for-byte;
    // never call the model (or downgrade a model-written index) on a no-op pack.
    const existing = this.engine.libraries(sessionId)
    const unchanged = existing.length === 1
      && existing[0].turnIds.length === members.length
      && existing[0].turnIds.every((turnId, index) => turnId === members[index].turnId)
    if (unchanged) return {}
    // Configured override first; then the last routed request records the
    // session's live route, and the agent's options are the fallback when the
    // log carries no request header yet.
    const override = this.summaryRoutes().library
    const route = session.requestHeader()?.config
    const provider = firstNonEmpty(override?.provider, route?.provider, agent.options.provider)
    const model = firstNonEmpty(override?.model, route?.model, agent.options.model)
    if (provider === undefined || model === undefined) return {}
    try {
      const name = await summarizeLibraryIndex(this.ctx, {
        sessionId: session.id,
        provider,
        model,
        from: members[0].turnId,
        to: members[members.length - 1].turnId,
        members,
        maxChars: this.engine.indexMaxChars,
        ...signal === undefined ? {} : { signal },
      })
      signal?.throwIfAborted()
      return name === undefined ? {} : { name, route: { provider, model } }
    } catch (error: unknown) {
      if (signal?.aborted === true) throw error
      this.warn(`index-library-context-mechanism: library index summarization failed, using deterministic digest: ${String(error)}`)
      return {}
    }
  }

  /**
   * Compact one explicit inclusive positional surface span.
   * @throws when the span is missing, reversed, unprotected, unbalanced, or outside an open turn.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: CompactionAgentContext,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    signal?.throwIfAborted()
    const session = agent.session
    const sessionId = String(session.id)
    await this.ensureState(session)
    const nodes = [...session.surface.nodes]
    const startIdx = nodes.indexOf(start)
    const endIdx = nodes.indexOf(end)
    if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
    if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
    if (startIdx > endIdx) throw new Error(`compactRegion: start seq ${start} is after end seq ${end} on the surface`)
    if (startIdx === 0) {
      const head = session.eventAt(nodes[0] as SessionSeq)
      if (head?.type === 'system/message') {
        throw new Error('compactRegion: the selected range includes the protected initial system message')
      }
    }
    if (!toolPairingBalancedBefore(session, start)) {
      throw new Error(`compactRegion: start seq ${start} is not a balanced boundary`)
    }
    if (!toolPairingBalancedAfter(session, end)) {
      throw new Error(`compactRegion: end seq ${end} is not a balanced boundary`)
    }
    const owner = findOpenTurnInSession(session)
    if (owner === null) throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
    // Make sure every covered turn is in the cold ledger and gets its model
    // summary written before it is frozen into this checkpoint.
    this.adoptMissingTurns(session, { includeOpenTurn: true })
    await this.summarizePendingTurns(session, agent.options, signal)
    signal?.throwIfAborted()
    const turnCache = new Map<number, number | undefined>()
    const covered = new Set<number>()
    for (let index = startIdx; index <= endIdx; index += 1) {
      const seq = nodes[index] as SessionSeq
      const turn = turnOfSurfaceNode(session, seq, turnCache)
      if (turn !== undefined) covered.add(turn)
    }
    const coveredIds = [...covered].sort((a, b) => a - b)
    if (coveredIds.length > 0) this.engine.archiveTurns(sessionId, coveredIds, 'region')
    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    const shadowsCheckpoint = shadowedSeqs.some(seq => {
      const event = session.eventAt(seq)
      return event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)
    })
    const checkpointText = this.engine.renderBatchCheckpoint(sessionId, coveredIds, {
      includeLibraries: shadowsCheckpoint,
    })
    const result = this.commitCheckpoint(session, shadowedSeqs, checkpointText, { owner, signal })
    const pending = this.pendingArchived.get(sessionId)
    if (pending !== undefined) {
      for (const turnId of coveredIds) pending.delete(turnId)
      if (pending.size === 0) this.pendingArchived.delete(sessionId)
    }
    await this.persist(sessionId)
    return result
  }

  /**
   * Collision flush: replace the whole archived prefix — every earlier
   * checkpoint node plus every archived turn node — with ONE merged checkpoint.
   *
   * A regular freeze batch only appends a new node and never rewrites an
   * earlier checkpoint (byte-stable prefix). A collision is different: the
   * pack has merged every non-resident Tier-1 summary into one library, so the
   * old library blocks and the old checkpoint nodes describe libraries that no
   * longer exist (`open_library("lib_1-4")` would fail after `lib_1-4` merged
   * into `lib_1-6`). They are folded into the new single checkpoint here, which
   * also carries the interrupted turn's resident Tier-1 summary when present.
   *
   * Works even when nothing is pending: `/compact` on an already-packed
   * session still replaces a stale multi-node prefix with one checkpoint.
   */
  collisionFlush(
    session: Session,
    packed: { readonly packedLibraries: readonly LibraryRecord[]; readonly weights?: string },
    options: {
      readonly signal?: AbortSignal
      readonly sourceCommandId?: CommandId
      readonly summaryRoute?: EffectiveSummaryRoute
    } = {},
  ): CompactionResult | null {
    options.signal?.throwIfAborted()
    const sessionId = String(session.id)
    const nodes = [...session.surface.nodes]
    if (nodes.length === 0) return null
    // Every turn represented in the new checkpoint: the library's folded turns
    // plus any resident interrupted-turn summary. All of their surface nodes
    // are shadowed by the merged checkpoint.
    const libraries = this.engine.libraries(sessionId)
    const archivedTurns = new Set<number>(this.engine.archivedTurns(sessionId))
    const turnCache = new Map<number, number | undefined>()
    const isCheckpoint = (seq: SessionSeq): boolean => {
      const event = session.eventAt(seq)
      return event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)
    }
    const belongsToArchived = (seq: SessionSeq): boolean => {
      const turn = turnOfSurfaceNode(session, seq, turnCache)
      return turn !== undefined && archivedTurns.has(turn)
    }
    let startIdx = 0
    const headEvent = session.eventAt(nodes[0] as SessionSeq)
    if (headEvent?.type === 'system/message') startIdx = 1
    // Find the contiguous archived prefix: old checkpoints + archived turn nodes.
    // Stop at the first node that belongs to a still-hot or open turn.
    let first = -1
    let endIdx = -1
    for (let index = startIdx; index < nodes.length; index += 1) {
      const seq = nodes[index] as SessionSeq
      const archived = isCheckpoint(seq) || belongsToArchived(seq)
      if (archived) {
        if (first === -1) first = index
        endIdx = index
        continue
      }
      if (first !== -1) break
    }
    if (first === -1 || endIdx < first) return null
    // A no-op check: one checkpoint node whose text is already the merged
    // collision checkpoint means the collision (or `/compact`) already ran;
    // otherwise a repeated trigger would rewrite the same node again and again.
    const shadowed = nodes.slice(first, endIdx + 1)
    if (shadowed.length === 1 && isCheckpoint(shadowed[0] as SessionSeq)) {
      const current = session.eventAt(shadowed[0] as SessionSeq)
      const currentText = current?.type === 'user/message'
        ? current.data.content.map(block => block.type === 'text' ? block.text : '').join('')
        : ''
      if (currentText === this.engine.renderCheckpoint(sessionId)) {
        this.pendingArchived.delete(sessionId)
        return null
      }
    }
    // Trim the tail until the range is tool-pairing balanced on both ends.
    while (endIdx >= first) {
      if (toolPairingBalancedBefore(session, nodes[first] as SessionSeq)
        && toolPairingBalancedAfter(session, nodes[endIdx] as SessionSeq)) break
      endIdx -= 1
    }
    if (endIdx < first) return null
    const shadowedSeqs = nodes.slice(first, endIdx + 1)
    const checkpointText = this.engine.renderCheckpoint(sessionId)
    const owner = findOpenTurnInSession(session)
    const result = this.commitCheckpoint(session, shadowedSeqs, checkpointText, {
      owner,
      ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
      ...options.signal === undefined ? {} : { signal: options.signal },
      ...options.summaryRoute === undefined ? {} : { summaryRoute: options.summaryRoute },
    })
    // Record the mechanical recall-weight snapshot this pack carried (the
    // `[库内回读权重: …]` line). It is ignorable metadata only: Tier-1 summaries
    // stay verbatim, the library index may be model-written (with the
    // deterministic digest as fallback), and the weights never enter the prefix.
    const merged = packed.packedLibraries[0] ?? libraries[0]
    if (merged !== undefined) {
      try {
        appendPluginRecord(session, PACK_RECORD_TYPE, {
          libraryId: merged.libraryId,
          turnIds: [...merged.turnIds],
          recallCount: merged.recallCount,
          weights: packed.weights ?? '',
        })
      } catch {
        // Plugin records are ignorable metadata; failing one must not break compaction.
      }
    }
    // The whole pending set is now folded into the new checkpoint.
    this.pendingArchived.delete(sessionId)
    return result
  }

  /**
   * Replace the pending surface range of a session with a new durable checkpoint.
   * Earlier checkpoint nodes are never rewritten.
   * @returns the compaction result, or null when nothing is pending or no balanced range exists.
   */
  flushPending(session: Session, signal?: AbortSignal, sourceCommandId?: CommandId): CompactionResult | null {
    const sessionId = String(session.id)
    const pending = this.pendingArchived.get(sessionId)
    if (pending === undefined || pending.size === 0) return null
    signal?.throwIfAborted()
    const turnCache = new Map<number, number | undefined>()
    const nodes = [...session.surface.nodes]
    if (nodes.length === 0) return null
    let startIdx = 0
    const headEvent = session.eventAt(nodes[0] as SessionSeq)
    if (headEvent?.type === 'system/message') startIdx = 1
    // The newly frozen turns occupy the front of the hot window on the surface.
    // Find the first and last surface node whose turn is still pending. Existing
    // checkpoint nodes are never rewritten (byte-stable prefix) and are skipped.
    let first = -1
    let last = -1
    for (let index = startIdx; index < nodes.length; index += 1) {
      const seq = nodes[index] as SessionSeq
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)) continue
      const turn = turnOfSurfaceNode(session, seq, turnCache)
      if (turn === undefined || !pending.has(turn)) continue
      if (first === -1) first = index
      last = index
    }
    if (first === -1 || last < first) {
      // Pending turns are not on the surface (already shadowed); just clear the marker.
      this.pendingArchived.delete(sessionId)
      return null
    }
    // Include anything between first and last, and pull the range's start left over
    // earlier non-checkpoint archived nodes when they are part of the same prefix.
    let endIdx = last
    while (endIdx >= first) {
      if (toolPairingBalancedBefore(session, nodes[first] as SessionSeq)
        && toolPairingBalancedAfter(session, nodes[endIdx] as SessionSeq)) break
      endIdx -= 1
    }
    if (endIdx < first) {
      this.pendingArchived.delete(sessionId)
      return null
    }
    const shadowedSeqs = nodes.slice(first, endIdx + 1)
    const pendingTurns = new Set<number>()
    for (let index = first; index <= endIdx; index += 1) {
      const seq = nodes[index] as SessionSeq
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)) continue
      const turn = turnOfSurfaceNode(session, seq, turnCache)
      if (turn !== undefined && pending.has(turn)) pendingTurns.add(turn)
    }
    if (pendingTurns.size === 0) {
      this.pendingArchived.delete(sessionId)
      return null
    }
    // `renderBatchCheckpoint` skips turns already folded into a library, so a
    // batch whose turns are all folded yields a library-only checkpoint and a
    // regular freeze batch yields the new Tier-1 tags. No heuristic needed.
    const checkpointText = this.engine.renderBatchCheckpoint(sessionId, [...pendingTurns])
    const owner = findOpenTurnInSession(session)
    const result = this.commitCheckpoint(session, shadowedSeqs, checkpointText, {
      owner,
      ...sourceCommandId === undefined ? {} : { sourceCommandId },
      ...signal === undefined ? {} : { signal },
    })
    for (const turn of pendingTurns) pending.delete(turn)
    if (pending.size === 0) this.pendingArchived.delete(sessionId)
    return result
  }

  /**
   * Append the durable compaction protocol for one validated shadowed range.
   */
  private commitCheckpoint(
    session: Session,
    shadowedSeqs: readonly SessionSeq[],
    checkpointText: string,
    options: {
      readonly owner: number | null
      readonly sourceCommandId?: CommandId
      readonly signal?: AbortSignal
      readonly summaryRoute?: EffectiveSummaryRoute
    },
  ): CompactionResult {
    const summary: ContentBlock[] = [{ type: 'text', text: checkpointText }]
    const provider = options.summaryRoute?.provider ?? 'index-library-context-mechanism'
    const model = options.summaryRoute?.model ?? 'deterministic-index-library-context-mechanism'
    const shadowedRange = { start: shadowedSeqs[0] as SessionSeq, end: shadowedSeqs[shadowedSeqs.length - 1] as SessionSeq }
    const shadowedTokenCount = this.priceShadowed(session, shadowedSeqs)
    const compactionId = CompactionId(randomUUID())
    const lifecycle = {
      compactionId,
      ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
      turn: options.owner,
    }
    const startEvent = session.append('compaction/start', lifecycle)
    let closed = false
    try {
      const summaryEvent = session.append('compaction/summary', {
        compactionId,
        ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
        summary,
        shadowedRange,
        shadowedSeqs: [...shadowedSeqs],
        shadowedTokenCount,
        provider,
        model,
      })
      const checkpointMessage = createUserMessage({
        content: summary,
        source: compactCheckpointSource(compactionId, options.sourceCommandId),
      })
      session.append('user/message', checkpointMessage, {
        surfaceOp: { op: 'replace', startSeq: shadowedRange.start, endSeq: shadowedRange.end },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
      })
      const endEvent = session.append('compaction/end', lifecycle)
      closed = true
      return {
        compactionId,
        ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        summary,
        shadowedRange,
        shadowedSeqs: [...shadowedSeqs],
        shadowedTokenCount,
      }
    } catch (error: unknown) {
      if (!closed) {
        try {
          session.append('compaction/end', {
            ...lifecycle,
            error: error instanceof Error ? error.message : String(error),
          })
        } catch {
          // Best-effort close; preserve the original failure.
        }
      }
      throw error
    }
  }

}
