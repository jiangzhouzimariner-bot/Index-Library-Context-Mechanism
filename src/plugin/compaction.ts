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
 * A new archive batch only replaces the newly archived hot turns; earlier
 * checkpoint nodes stay untouched on the surface, so every frozen summary tag
 * remains byte-identical in the prompt prefix (KV Cache friendly).
 *
 * @module dsh-plugin-index-context/plugin/compaction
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
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { IndexContextEngine } from '../core/engine.js'
import type { ArchiveReason, ResolvedIndexContextOptions } from '../core/types.js'

/** Pressure threshold fraction of the routed context window. */
const PRESSURE_THRESHOLD_RATIO = 0.8

/** Fallback char threshold when no token meter / context window is available (~45k tokens). */
const FALLBACK_CHAR_THRESHOLD = 180_000

/** Compute the owning turn of each event sequence by scanning turn boundaries. */
export function computeTurnOfSeq(events: readonly SessionEvent[]): Map<number, number> {
  const turnOfSeq = new Map<number, number>()
  let current: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') current = event.data.turn
    if (current !== null) turnOfSeq.set(event.seq, current)
    if (event.type === 'turn/end') {
      turnOfSeq.set(event.seq, event.data.turn)
      current = null
    }
  }
  return turnOfSeq
}

/** Find the open turn number from the current event log, or null between turns. */
export function findOpenTurn(events: readonly SessionEvent[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEvent
    if (event.type === 'turn/end') return null
    if (event.type === 'turn/start') return event.data.turn
  }
  return null
}

/** Deterministic local heuristic token estimate (content chars / 4 + role overhead). */
export function heuristicMessageTokens(content: readonly ContentBlock[]): number {
  const text = extractTextContent(content)
  return Math.ceil(Array.from(text).length / 4) + 4
}

/** Session-isolated indexed-context compaction service (`ctx.compaction`). */
export class IndexContextCompactionEngine extends CompactionEngine {
  private engine: IndexContextEngine
  private options: ResolvedIndexContextOptions
  /** Archived turns per session that are not yet projected into a surface checkpoint. */
  private readonly pendingArchived = new Map<string, Set<number>>()

  constructor(ctx: Context, engine: IndexContextEngine, options: ResolvedIndexContextOptions) {
    super(ctx)
    this.engine = engine
    this.options = options
  }

  /** Replace the engine/options after a plugin config reload. */
  reconfigure(engine: IndexContextEngine, options: ResolvedIndexContextOptions): void {
    this.engine = engine
    this.options = options
  }

  /** Read the current engine instance (used by the plugin adapter). */
  get currentEngine(): IndexContextEngine {
    return this.engine
  }

  /** Read the current resolved options. */
  get currentOptions(): ResolvedIndexContextOptions {
    return this.options
  }

  /** Mark newly archived turns as waiting for a surface checkpoint. */
  markPending(sessionId: string, turnIds: readonly number[]): void {
    if (turnIds.length === 0) return
    let set = this.pendingArchived.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.pendingArchived.set(sessionId, set)
    }
    for (const turnId of turnIds) set.add(turnId)
  }

  /** Whether one session has an unprojected archive batch. */
  hasPending(sessionId: string): boolean {
    return (this.pendingArchived.get(sessionId)?.size ?? 0) > 0
  }

  /** Use the singleton token meter when mounted. */
  private meter(): {
    estimateMessage(message: Message): number
    measure(session: Session): { nodes: readonly { seq: SessionSeq; heuristicTokens: number }[]; totalTokens?: number }
    contextPressure(session: Session): { pressureTokens?: number; contextWindow?: number }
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
   * Whether automatic pressure compaction should run for one session.
   * Uses `ctx.tokenMeter.contextPressure` when available; otherwise a deterministic
   * character heuristic over the derived message surface.
   */
  private pressureExceeded(session: Session): boolean {
    const meter = this.meter()
    if (meter !== undefined) {
      try {
        const pressure = meter.contextPressure(session)
        if (pressure.contextWindow !== undefined && pressure.contextWindow > 0 && pressure.pressureTokens !== undefined) {
          return pressure.pressureTokens >= pressure.contextWindow * PRESSURE_THRESHOLD_RATIO
        }
      } catch {
        // fall through to the char heuristic
      }
    }
    let chars = 0
    for (const message of session.deriveMessages()) chars += extractTextContent(message.content).length
    return chars >= FALLBACK_CHAR_THRESHOLD
  }

  /**
   * Automatic compaction entry (pressure at step boundaries / provider overflow recovery).
   * One-shot archives every hot turn (except the newest `overflowKeepTurns`, 0) and
   * replaces the archived surface prefix with a durable checkpoint message.
   */
  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    const session = agent.session
    if (trigger === 'pressure' && !this.pressureExceeded(session)) return null
    const reason: ArchiveReason = trigger === 'context-overflow' ? 'overflow' : 'pressure'
    const outcome = this.engine.overflow(String(session.id), reason, this.options.overflowKeepTurns)
    if (outcome.archivedTurnIds.length > 0) this.markPending(String(session.id), outcome.archivedTurnIds)
    return this.flushPending(session, signal)
  }

  /**
   * Explicit `/compact` entry: idle-session one-shot archive plus a durability flush.
   * @throws {@link ManualCompactionError} when the agent is busy or the transaction fails.
   */
  override async compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return await agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const session = agent.session
          const outcome = this.engine.overflow(String(session.id), 'manual', this.options.overflowKeepTurns)
          if (outcome.archivedTurnIds.length > 0) this.markPending(String(session.id), outcome.archivedTurnIds)
          const result = this.flushPending(session, operationSignal, sourceCommandId)
          if (result !== null) await this.ctx.sessions.flush(session)
          return result
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: error })
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      if (error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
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
    const events = session.snapshotEvents()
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
    const owner = findOpenTurn(events)
    if (owner === null) throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
    const turnOfSeq = computeTurnOfSeq(events)
    const covered = new Set<number>()
    for (let index = startIdx; index <= endIdx; index += 1) {
      const seq = nodes[index] as SessionSeq
      const turn = turnOfSeq.get(seq)
      if (turn !== undefined) covered.add(turn)
    }
    const sessionId = String(session.id)
    if (covered.size > 0) {
      const outcome = this.engine.archiveTurns(sessionId, [...covered], 'region')
      if (outcome.archivedTurnIds.length > 0) this.markPending(sessionId, outcome.archivedTurnIds)
    }
    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    const checkpointText = this.engine.renderCheckpoint(sessionId)
    return this.commitCheckpoint(session, shadowedSeqs, checkpointText, { owner, signal })
  }

  /**
   * Replace the pending archived surface prefix of a session with a fresh durable
   * checkpoint. Earlier checkpoint nodes are never rewritten.
   * @returns the compaction result, or null when nothing is pending or no balanced range exists.
   */
  flushPending(session: Session, signal?: AbortSignal, sourceCommandId?: CommandId): CompactionResult | null {
    const sessionId = String(session.id)
    const pending = this.pendingArchived.get(sessionId)
    if (pending === undefined || pending.size === 0) return null
    signal?.throwIfAborted()
    const events = session.snapshotEvents()
    const turnOfSeq = computeTurnOfSeq(events)
    const nodes = [...session.surface.nodes]
    if (nodes.length === 0) return null
    let startIdx = 0
    const headEvent = session.eventAt(nodes[0] as SessionSeq)
    if (headEvent?.type === 'system/message') startIdx = 1
    // The newly archived turns occupy the front of the hot window on the surface.
    // Find the first and last surface node whose turn is still pending. Existing
    // checkpoint nodes are never rewritten (byte-stable prefix) and are skipped.
    let first = -1
    let last = -1
    for (let index = startIdx; index < nodes.length; index += 1) {
      const seq = nodes[index] as SessionSeq
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)) continue
      const turn = turnOfSeq.get(seq)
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
      const turn = turnOfSeq.get(seq)
      if (turn !== undefined && pending.has(turn)) pendingTurns.add(turn)
    }
    if (pendingTurns.size === 0) {
      this.pendingArchived.delete(sessionId)
      return null
    }
    const checkpointText = this.engine.renderBatchCheckpoint(sessionId, [...pendingTurns])
    const owner = findOpenTurn(events)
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
    options: { readonly owner: number | null; readonly sourceCommandId?: CommandId; readonly signal?: AbortSignal },
  ): CompactionResult {
    const summary: ContentBlock[] = [{ type: 'text', text: checkpointText }]
    const header = session.requestHeader()
    const provider = header?.config.provider ?? 'index-context'
    const model = header?.config.model ?? 'deterministic-index-context'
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

  /** Context-window overflow code re-exported for the plugin's request-error listener. */
  static get overflowCode(): typeof CONTEXT_WINDOW_EXCEEDED_CODE {
    return CONTEXT_WINDOW_EXCEEDED_CODE
  }
}

/** Whether a surface node is a checkpoint message written by this engine. */
export function isIndexCheckpointEvent(event: SessionEvent | undefined): boolean {
  return event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)
}
