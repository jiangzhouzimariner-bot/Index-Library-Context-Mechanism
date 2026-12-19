/**
 * Cordis plugin adapter for DeepSeek Harness (`dsh`).
 *
 * Exports the standard plugin shape (`name`, `inject`, `Config`, `apply`) and
 * wires the pure indexed-context engine into dsh services:
 * - `ctx.compaction` (an `IndexContextCompactionEngine`, replaces `compaction-basic`)
 * - `ctx.systemPrompt` (strict grounding + `<turn_index>` contract)
 * - `ctx.tools` (`open_library`, `get_turn_raw`, `read_archived_output`)
 * - `tools/post-execute` waterfall (DSH compatibility: oversized tool output -> disk)
 * - `session/event` listeners (lossless turn ingestion; a compaction checkpoint is
 *   never ingested as user input; retrieval calls are recorded as read-backs)
 * - `agent/pre-step` (transient read folding, pending freeze-batch projection)
 * - `agent/request-error` (context-overflow recovery: adopt every turn still
 *   injected, then weighted-pack the library)
 * - `sessions.registerMessageProjection` (`<turn_index>` tag stripping in projection)
 *
 * Every registration goes through Cordis effects or disposers so unloading the
 * plugin leaves no residue. Surface rewrites use the official
 * `compaction/prune` + `SurfaceOp` replace protocol; the append-only raw log
 * is never modified.
 *
 * @module dsh-plugin-index-context/plugin/index
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-token-meter'
import { ToolOutputArchive } from '../core/archive.js'
import { IndexContextEngine } from '../core/engine.js'
import { PROMPT_SECTION_NAME, renderIndexContextPrompt } from '../core/prompt.js'
import { extractTurnIndex } from '../core/summarizer.js'
import { createRawTurnBuilder, finalizeRawTurn } from '../core/turn.js'
import type { RawTurnBuilder } from '../core/turn.js'
import { createLiveIndexContextOptions } from '../core/types.js'
import type { RawTurnRecord, ResolvedIndexContextOptions } from '../core/types.js'
import { IndexContextCompactionEngine } from './compaction.js'
import { TOOL_OUTPUT_MAX_BYTES, readConfig, readOptionalText } from './config.js'
import type { Config as IndexContextConfig, RuntimeConfig } from './config.js'
import { foldTransientReads } from './folding.js'
import { createStripTurnIndexProjection, STRIP_RECORD_TYPE } from './projection.js'
import { createIndexContextTools } from './tools.js'
import { collectIndexContextTurnDetail, collectIndexContextUiState, readIndexContextArchive } from './ui-state.js'

export { Config } from './config.js'
export type { Config as IndexContextConfig } from './config.js'

/** Cordis plugin name used in loader diagnostics. */
export const name = 'index-context'

/** Required dsh services. `compaction` is provided by this plugin itself. */
export const inject: string[] = ['sessions', 'tools', 'systemPrompt']

/** Snapshot file name written inside the per-session archive directory. */
const SNAPSHOT_NAME = 'index-session.json'

/**
 * Build a live options view over the plugin Config. Cordis resolves every
 * schema field to a volatile reference; each engine option read calls `.get()`
 * so settings edits take effect without remounting the plugin.
 */
function toOptions(config: RuntimeConfig): ResolvedIndexContextOptions {
  return createLiveIndexContextOptions(() => ({
    mode: readConfig(config.mode, 'freeze'),
    hotWindowTurns: readConfig(config.hotWindowTurns, 4),
    indexMaxChars: readConfig(config.indexMaxChars, 200),
    toolOutputMaxBytes: TOOL_OUTPUT_MAX_BYTES,
    maxSessions: readConfig(config.maxSessions, 32),
  }))
}

/** Per-session ingestion bookkeeping kept outside the pure engine. */
interface SessionTracker {
  builder?: RawTurnBuilder
  lastTurn?: RawTurnRecord
  /** Seq of the open turn's `turn/start` event; bounds the per-turn tag scan. */
  turnStartSeq?: number
  /** callId -> tool name for every tool call seen in this session. */
  callNames: Map<string, string>
  /** Turns this open turn has read back, captured from retrieval tool calls. */
  recalledTurnIds: number[]
  /** callId -> turn_id requested via get_turn_raw during the open turn. */
  rawCalls: Map<string, number>
}

/** Minimal shape of a dsh Agent used by the adapter (structural, no runtime import). */
interface AgentLike {
  readonly session?: Session
  readonly options?: { readonly provider?: string; readonly model?: string }
}

/** Minimal shape of the Host connection's exact Fetch-route registry. */
interface ConnectionRouteLike {
  readonly fetch: {
    register(route: {
      path: string
      methods: string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => Promise<void>
  }
}

/** Root data directory for per-session engine snapshots and tool-output archives. */
function defaultDataRoot(): string {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv !== undefined && fromEnv.length > 0) return `${fromEnv}/plugins/index-context`
  const home = process.env.USERPROFILE ?? process.env.HOME ?? process.cwd()
  return `${home}/.dsh/plugins/index-context`
}

/**
 * Mount the indexed-context plugin on one Cordis context.
 * @param ctx - plugin context carrying `sessions`, `tools`, `systemPrompt`.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: IndexContextConfig = {}): void {
  // Cordis passes the schema's resolved RuntimeConfig (volatile references);
  // a plain Config object also works because readConfig tolerates plain values.
  const runtimeConfig = config as unknown as RuntimeConfig
  const options = toOptions(runtimeConfig)
  const archive = new ToolOutputArchive(`${defaultDataRoot()}/archive`)
  const warn = (message: string): void => {
    try {
      ctx.logger.warn(message)
    } catch {
      // Logging must never break the plugin.
    }
  }
  // Snapshot writes can be started from three places (debounced persist, eviction,
  // unload flush). Track every in-flight write so unload can await them before the
  // plugin (and its archive) goes away.
  const snapshotWrites = new Set<Promise<void>>()
  const trackSnapshotWrite = (sessionId: string, write: Promise<unknown>): Promise<void> => {
    const tracked = write.then(() => undefined, (error: unknown) => {
      warn(`index-context: failed to write session snapshot for ${sessionId}: ${String(error)}`)
    })
    snapshotWrites.add(tracked)
    void tracked.finally(() => { snapshotWrites.delete(tracked) })
    return tracked
  }
  // An evicted session hands its compact snapshot here so memory stays bounded
  // while the session can still be restored from disk on its next event.
  const engine = new IndexContextEngine(options, archive, snapshot => {
    void trackSnapshotWrite(snapshot.sessionId, archive.writeSessionSnapshot(snapshot.sessionId, SNAPSHOT_NAME, snapshot))
  })

  // `CompactionEngine` extends Cordis `Service`, so construction provides
  // `ctx.compaction` on this plugin's fiber and unload removes it automatically.
  const compactEngine = new IndexContextCompactionEngine(ctx, engine, options, () => ({
    provider: readOptionalText(runtimeConfig.librarySummaryProvider),
    model: readOptionalText(runtimeConfig.librarySummaryModel),
  }))

  // The plugin ships its own configuration page on the Plugins page; tell an
  // optional Settings service not to offer a schema-generated page for the
  // same entry.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  // Strict grounding + <turn_index> output contract. The text is evaluated on
  // every assembly so live settings edits update the prompt.
  ctx.effect(() => ctx.systemPrompt.section({
    name: PROMPT_SECTION_NAME,
    order: 250,
    text: () => renderIndexContextPrompt(
      readConfig(runtimeConfig.indexMaxChars, 200),
      readConfig(runtimeConfig.strictGrounding, true),
    ),
    interpolate: false,
  }), 'index-context system prompt section')

  // Hide <turn_index> blocks from model-visible projected assistant messages
  // without touching the append-only raw log. `registerMessageProjection`'s
  // disposer is bound to this plugin's fiber, so unload is automatic.
  const projectionType = String(STRIP_RECORD_TYPE)
  if (!ctx.sessions.messageProjections.some(item => String(item.type) === projectionType)) {
    ctx.sessions.registerMessageProjection(createStripTurnIndexProjection())
  }

  // ────────────────────────────── Tools ──────────────────────────────

  for (const tool of createIndexContextTools(engine)) {
    ctx.effect(() => ctx.tools.register(tool), `index-context tool ${tool.name}`)
  }

  // ─────────────────────── Per-session state helpers ───────────────────────

  const trackers = new Map<string, SessionTracker>()
  const stateReady = new Map<string, Promise<void>>()
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Per-session serialization chains so one slow archive write never blocks another session. */
  const gates = new Map<string, Promise<unknown>>()

  const trackerOf = (sessionId: string): SessionTracker => {
    let tracker = trackers.get(sessionId)
    if (tracker === undefined) {
      tracker = { recalledTurnIds: [], rawCalls: new Map(), callNames: new Map() }
      trackers.set(sessionId, tracker)
    }
    return tracker
  }

  const writeSnapshotNow = (sessionId: string): Promise<void> => {
    const snapshot = engine.snapshotSession(sessionId)
    if (snapshot === undefined) return Promise.resolve()
    return trackSnapshotWrite(sessionId, archive.writeSessionSnapshot(sessionId, SNAPSHOT_NAME, snapshot))
  }

  const persistSnapshot = (sessionId: string): void => {
    if (persistTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      persistTimers.delete(sessionId)
      void writeSnapshotNow(sessionId)
    }, 50)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
    persistTimers.set(sessionId, timer)
  }

  const ensureState = (sessionId: string): Promise<void> => {
    if (engine.hasSession(sessionId)) return Promise.resolve()
    let ready = stateReady.get(sessionId)
    if (ready === undefined) {
      ready = (async () => {
        const snapshot = await archive.readSessionSnapshot(sessionId, SNAPSHOT_NAME)
        if (snapshot !== undefined) engine.restoreSession(snapshot)
      })()
      stateReady.set(sessionId, ready)
    }
    return ready.finally(() => {
      // Drop the memoized promise so a session that gets evicted later can be
      // restored from disk again on its next event.
      if (stateReady.get(sessionId) === ready) stateReady.delete(sessionId)
    })
  }

  const serialize = async <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const previous = gates.get(sessionId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tail = next.then(() => undefined, () => undefined)
    gates.set(sessionId, tail)
    try {
      return await next
    } finally {
      if (gates.get(sessionId) === tail) gates.delete(sessionId)
    }
  }

  // ─────────────────────── Browser view state routes ───────────────────────
  // Exact Fetch routes on the shared /api channel (the connection service owns
  // authentication and the Host/Origin trust fence). Optional: hosts without
  // a browser never mount these routes.

  ctx.inject(['connection'], (scoped) => {
    const connection = (scoped as unknown as { connection: ConnectionRouteLike }).connection
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
    const register = (path: string, handler: (params: URLSearchParams) => Promise<Response>): void => {
      scoped.effect(() => connection.fetch.register({
        path,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            return await handler(new URL(request.url).searchParams)
          } catch (error) {
            warn(`index-context: ${path} failed: ${String(error)}`)
            return json({ error: 'internal error' }, 500)
          }
        },
      }), `index-context: ${path}`)
    }
    register('/api/index-context/state', async (params) => {
      const sessionId = params.get('sessionId')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      await ensureState(sessionId)
      const state = await collectIndexContextUiState(ctx, engine, sessionId)
      return state === undefined ? json({ error: 'session not found' }, 404) : json(state)
    })
    register('/api/index-context/turn', async (params) => {
      const sessionId = params.get('sessionId')
      const rawTurn = params.get('turn')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      const turnId = rawTurn !== null && /^\d+$/.test(rawTurn) ? Number(rawTurn) : Number.NaN
      if (!Number.isSafeInteger(turnId) || turnId < 1) return json({ error: 'invalid turn' }, 400)
      const detail = await collectIndexContextTurnDetail(ctx, archive, sessionId, turnId)
      return detail === undefined ? json({ error: 'turn not found' }, 404) : json(detail)
    })
    register('/api/index-context/archive', async (params) => {
      const sessionId = params.get('sessionId')
      const archiveId = params.get('archiveId')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      if (archiveId === null || archiveId.length === 0) return json({ error: 'missing archiveId' }, 400)
      const content = await readIndexContextArchive(archive, sessionId, archiveId)
      return content === undefined ? json({ error: 'archive not found' }, 404) : json(content)
    })
  })

  // ─────────────────────── Tool output truncation interceptor ───────────────────────
  // DSH compatibility layer: native harnesses truncate oversized tool output
  // themselves. Under dsh the plugin does it, archiving the payload to disk.

  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    const agent = (exec as { agent?: AgentLike }).agent
    const session = agent?.session
    if (session === undefined) return next()
    if (exec.name === 'read_archived_output') return next()
    const wireText = extractTextContent(result.content)
    const utf8Bytes = Buffer.byteLength(wireText, 'utf8')
    if (utf8Bytes <= options.toolOutputMaxBytes) return next()
    const sessionId = String(session.id)
    await ensureState(sessionId)
    const decision = await serialize(sessionId, () => engine.ingestToolOutput(sessionId, {
      toolName: exec.name,
      callId: String(exec.callId),
      text: wireText,
    }))
    if (!decision.archived) return next()
    persistSnapshot(sessionId)
    const content: ContentBlock[] = [{ type: 'text', text: decision.content }]
    return { kind: 'accept', content }
  }), 'index-context tool output interceptor')

  // ─────────────────────── Turn ingestion (synchronous, memory-only) ───────────────────────

  /** Find assistant message seqs of a turn whose text contains a `<turn_index>` block. */
  const taggedAssistantSeqs = (session: Session, turnId: number, fromSeq: number | undefined): number[] => {
    const events = fromSeq === undefined
      ? session.snapshotEvents()
      : session.snapshotEvents(SessionLogOffset(fromSeq))
    const seqs: number[] = []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index] as SessionEvent
      if (event.type !== 'assistant/message') continue
      if (event.data.turn !== turnId) continue
      const text = extractTextContent(event.data.message.content)
      if (extractTurnIndex(text, Number.MAX_SAFE_INTEGER) === undefined) continue
      seqs.push(event.seq)
    }
    seqs.sort((a, b) => a - b)
    return seqs
  }

  /** Append one ignorable `plugin:index-context/strip` record for the captured message seqs. */
  const appendStripRecord = (session: Session, seqs: readonly number[]): void => {
    if (seqs.length === 0) return
    try {
      appendPluginRecord(session, STRIP_RECORD_TYPE, { seqs })
    } catch {
      // Plugin records are ignorable metadata; failing to record one must not break anything.
    }
  }

  ctx.effect(() => ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const sessionId = String(session.id)
    const tracker = trackerOf(sessionId)
    switch (event.type) {
      case 'turn/start': {
        tracker.builder = createRawTurnBuilder(sessionId, event.data.turn)
        tracker.builder.startedAt = event.time
        tracker.turnStartSeq = event.seq
        tracker.recalledTurnIds = []
        tracker.rawCalls.clear()
        break
      }
      case 'user/message': {
        const builder = tracker.builder
        if (builder === undefined) break
        // Compaction checkpoints are surface replacements of archived history, not
        // user input; recording one would make the next turn's summary quote the
        // checkpoint that replaced the previous one.
        if (isCompactCheckpointSource(event.data.source)) break
        const text = extractTextContent(event.data.content)
        if (text.length === 0) break
        builder.userText = builder.userText === undefined || builder.userText.length === 0
          ? text
          : `${builder.userText}\n${text}`
        builder.transcript.push({ role: 'user', text })
        break
      }
      case 'tool/call': {
        const builder = tracker.builder
        if (builder === undefined) break
        const callId = String(event.data.callId)
        tracker.callNames.set(callId, event.data.name)
        builder.toolCalls.push({ callId, name: event.data.name, arguments: event.data.arguments })
        builder.transcript.push({ role: 'tool-call', text: event.data.arguments, toolName: event.data.name, callId })
        // Mechanically capture which historical turn this turn read back: the
        // summary it freezes starts with `[Recalled: Turn N]`, written by code.
        if (event.data.name === 'get_turn_raw') {
          try {
            const parsed = JSON.parse(event.data.arguments) as { turn_id?: unknown }
            if (typeof parsed.turn_id === 'number' && Number.isSafeInteger(parsed.turn_id) && parsed.turn_id > 0) {
              tracker.rawCalls.set(callId, parsed.turn_id)
            }
          } catch {
            // Malformed arguments never break ingestion.
          }
        }
        break
      }
      case 'tool/result': {
        const builder = tracker.builder
        if (builder === undefined) break
        const text = extractTextContent(event.data.message.content)
        const callId = String(event.data.message.source.callId)
        const call = builder.toolCalls.find(item => item.callId === callId)
        const isError = event.data.message.isError === true
        builder.toolResults.push({
          callId,
          ...call === undefined ? {} : { name: call.name },
          text,
          isError,
        })
        builder.transcript.push({
          role: 'tool-result',
          text,
          ...call === undefined ? {} : { toolName: call.name },
          callId,
          isError,
        })
        const recalled = tracker.rawCalls.get(callId)
        if (recalled !== undefined && !isError) tracker.recalledTurnIds.push(recalled)
        break
      }
      case 'assistant/message': {
        const builder = tracker.builder
        if (builder === undefined) break
        const text = extractTextContent(event.data.message.content)
        if (text.trim().length > 0) {
          builder.assistantTexts.push(text)
          builder.transcript.push({ role: 'assistant', text })
        }
        break
      }
      case 'turn/end': {
        const builder = tracker.builder
        const turnStartSeq = tracker.turnStartSeq
        tracker.builder = undefined
        tracker.turnStartSeq = undefined
        if (builder === undefined) break
        builder.endedAt = event.time
        builder.recalledTurnIds = [...new Set(tracker.recalledTurnIds)].sort((a, b) => a - b)
        if (builder.assistantTexts.length > 0) {
          builder.finalAssistantText = builder.assistantTexts[builder.assistantTexts.length - 1]
        }
        const record = finalizeRawTurn(builder)
        tracker.recalledTurnIds = []
        tracker.rawCalls.clear()
        // Capture the strip targets for THIS turn only (bounded to the events
        // since this turn's start), before another turn can overwrite state.
        const stripSeqs = taggedAssistantSeqs(session, record.turnId, turnStartSeq)
        try {
          if (!engine.hasRawTurn(sessionId, record.turnId)) {
            const decision = engine.ingestTurn(sessionId, record)
            if (decision.turnIds.length > 0) compactEngine.markPending(sessionId, decision.turnIds)
          }
          persistSnapshot(sessionId)
        } catch (error: unknown) {
          // Ingestion failures must never break the end of a turn, but log them once.
          warn(`index-context: turn ingestion failed for session ${sessionId}: ${String(error)}`)
        }
        // A session append cannot reenter the publication of another append, so the
        // ignorable strip record is written on a microtask after the turn/end commit.
        if (stripSeqs.length > 0) {
          queueMicrotask(() => {
            void ensureState(sessionId).then(() => { appendStripRecord(session, stripSeqs) }).catch(() => {})
          })
        }
        break
      }
      default:
        break
    }
  }), 'index-context turn ingestion')

  // ─────────────────────── Pre-step: fold, project ───────────────────────
  // There is no proactive percentage trigger: a normal step only folds earlier
  // transient reads and projects a freeze batch that the window rotation
  // already decided. Compaction runs on a provider overflow or `/compact`.

  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    if (signal.aborted) return next()
    const session = agent.session
    const sessionId = String(session.id)
    await ensureState(sessionId)
    try {
      // 0) Backfill missing Tier-1 summaries (interrupted/cut-off turns) first,
      // before the window rotation can freeze a pending fallback summary.
      if (step === 1) await compactEngine.backfillMissingSummaries(session, agent.options, signal)
      if (signal.aborted) return next()
      const price = (message: Parameters<IndexContextCompactionEngine['priceMessage']>[0]): number => compactEngine.priceMessage(message)
      // 1) Fold transient read-backs from earlier turns into compact placeholders.
      if (turn > 1) foldTransientReads(session, engine, turn, price, trackers.get(sessionId)?.callNames)
      // 2) Project any pending freeze batch into a durable surface checkpoint.
      compactEngine.flushPending(session, signal)
    } catch (error: unknown) {
      // Pre-step housekeeping is best-effort; log the failure and continue the step.
      if (!signal.aborted) warn(`index-context: pre-step housekeeping failed for session ${sessionId}: ${String(error)}`)
    }
    return next()
  }), 'index-context pre-step')

  // ─────────────────────── Context overflow recovery ───────────────────────

  ctx.effect(() => ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
    if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
    const session = agent.session
    const sessionId = String(session.id)
    await ensureState(sessionId)
    try {
      const result = await compactEngine.compactIfNeeded({
        session,
        options: {
          ...agent.options?.provider === undefined ? {} : { provider: agent.options.provider },
          ...agent.options?.model === undefined ? {} : { model: agent.options.model },
        },
      }, 'context-overflow', signal)
      if (result !== null) return { kind: 'retry' as const }
    } catch (error: unknown) {
      // Fall through to default handling.
      warn(`index-context: overflow recovery failed for session ${sessionId}: ${String(error)}`)
    }
    return next()
  }), 'index-context overflow recovery')

  // ─────────────────────── Session disposal: free memory ───────────────────────
  // A disposed session is no longer live in the store; flush its snapshot through
  // the eviction path and drop every per-session bookkeeping entry.

  ctx.effect(() => ctx.on('session/disposed', (session: Session) => {
    const sessionId = String(session.id)
    const timer = persistTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      persistTimers.delete(sessionId)
    }
    // evictSession() hands the compact snapshot to onEvict, which writes it to disk.
    engine.evictSession(sessionId)
    trackers.delete(sessionId)
    stateReady.delete(sessionId)
    gates.delete(sessionId)
    compactEngine.clearPending(sessionId)
  }), 'index-context session disposal')

  // ─────────────────────── Unload cleanup ───────────────────────

  ctx.effect(() => async () => {
    for (const timer of persistTimers.values()) clearTimeout(timer)
    persistTimers.clear()
    for (const sessionId of engine.sessionIds()) void writeSnapshotNow(sessionId)
    // Await every queued/flushed snapshot write so a reload or test teardown
    // never observes a half-written session file.
    await Promise.all([...snapshotWrites])
    trackers.clear()
    stateReady.clear()
    gates.clear()
  }, 'index-context unload cleanup')
}

// Keeps the Agent type referenced for declaration emit without a runtime import.
export type { Agent }
