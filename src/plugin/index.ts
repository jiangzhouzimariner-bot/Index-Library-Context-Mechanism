/**
 * Cordis plugin adapter for DeepSeek Harness (`dsh`).
 *
 * Exports the standard plugin shape (`name`, `inject`, `Config`, `apply`) and
 * wires the pure indexed-context engine into dsh services:
 * - `ctx.compaction` (an `IndexContextCompactionEngine`, replaces `compaction-basic`)
 * - `ctx.systemPrompt` (strict grounding rule; the main model no longer writes
 *   `<turn_index>` — a dedicated summary model writes Tier-1 summaries from
 *   each turn's complete model input)
 * - `ctx.tools` (`open_library`, `get_turn_raw`) — only these two model tools
 * - `tools/post-execute` waterfall (native-first: DSH built-ins pass through;
 *   a thin configurable fallback spills only non-native custom/MCP output to a
 *   plain file readable by DSH's native `read` tool)
 * - `session/event` listeners (lossless turn ingestion; a compaction checkpoint is
 *   never ingested as user input; retrieval calls are recorded as read-backs)
 * - `agent/pre-step` (Tier-1 turn summaries, transient read folding, pending
 *   freeze-batch projection)
 * - `agent/request-error` (context-overflow recovery: adopt every turn still
 *   injected, then weighted-pack the library)
 * - `sessions.registerMessageProjection` (`<turn_index>` tag stripping in projection)
 *
 * Every registration goes through Cordis effects or disposers so unloading the
 * plugin leaves no residue. Surface rewrites use the official
 * `compaction/prune` + `SurfaceOp` replace protocol; the append-only raw log
 * is never modified.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/index
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { isReplacementSurfaceEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-token-meter'
import { sessionArchiveSegment, ToolOutputArchive } from '../core/archive.js'
import { IndexContextEngine, TRANSIENT_READ_TOOLS } from '../core/engine.js'
import { PROMPT_SECTION_NAME, renderIndexContextPrompt } from '../core/prompt.js'
import { extractTurnIndex } from '../core/summarizer.js'
import { applyTurnEvent, collectTurn, createRawTurnBuilder, finalizeRawTurn } from '../core/turn.js'
import type { RawTurnBuilder } from '../core/turn.js'
import { createLiveIndexContextOptions } from '../core/types.js'
import type { RawTurnRecord, ResolvedIndexContextOptions } from '../core/types.js'
import { IndexContextCompactionEngine, normalizeSessionEvents } from './compaction.js'
import { readConfig, readOptionalText } from './config.js'
import type { Config as IndexContextConfig, RuntimeConfig } from './config.js'
import { foldTransientReads } from './folding.js'
import {
  DEFAULT_FALLBACK_OUTPUT_MAX_BYTES,
  hasNativeSpillNotice,
  isDshNativeOutputTool,
  MAX_FALLBACK_OUTPUT_MAX_BYTES,
  MIN_FALLBACK_OUTPUT_MAX_BYTES,
  renderSpillPlaceholder,
  ToolOutputFallback,
} from './output-fallback.js'
import type { ExecutionWorldPathMapper, NativeSpillStoreLike } from './output-fallback.js'
import { createStripTurnIndexProjection, messageHasTurnIndex, STRIP_RECORD_TYPE } from './projection.js'
import { createIndexContextTools } from './tools.js'
import { collectIndexContextTurnDetail, collectIndexContextUiState, readIndexContextArchive } from './ui-state.js'

export { Config } from './config.js'
export type { Config as IndexContextConfig } from './config.js'

/** Cordis plugin name used in loader diagnostics. */
export const name = 'index-library-context-mechanism'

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
    maxSessions: readConfig(config.maxSessions, 32),
  }))
}

/** Per-session ingestion bookkeeping kept outside the pure engine. */
interface SessionTracker {
  builder?: RawTurnBuilder
  /** Seq of the open turn's `turn/start` event; bounds the per-turn tag scan. */
  turnStartSeq?: number
  /** callId -> tool name for every tool call seen in this session. */
  callNames: Map<string, string>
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

/** Root data directory for per-session engine snapshots and legacy archive display. */
function defaultDataRoot(): string {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv !== undefined && fromEnv.length > 0) return `${fromEnv}/plugins/index-library-context-mechanism`
  const home = process.env.USERPROFILE ?? process.env.HOME ?? process.cwd()
  return `${home}/.dsh/plugins/index-library-context-mechanism`
}

/** Whether an open live builder recorded anything worth adopting. */
function builderHasContent(builder: RawTurnBuilder): boolean {
  return (builder.userText ?? '').length > 0 || builder.assistantTexts.length > 0
    || builder.toolCalls.length > 0 || builder.toolResults.length > 0
}

/** Freeze the current open builder as a partial record without closing it. */
function partialRecordOf(builder: RawTurnBuilder): RawTurnRecord {
  return Object.freeze({ ...finalizeRawTurn(builder), partial: true as const })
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
  const fallbackOutput = new ToolOutputFallback({
    localRoot: () => {
      const configured = readOptionalText(runtimeConfig.fallbackSpillDirectory)
      return configured !== undefined ? resolve(configured) : join(defaultDataRoot(), 'spills')
    },
    nativeStore: () => {
      try {
        const store = (ctx as unknown as { get(name: string): unknown }).get('spillStore') as NativeSpillStoreLike | undefined
        return store !== undefined && typeof store.saveText === 'function' ? store : undefined
      } catch {
        return undefined
      }
    },
    filesystem: () => {
      try {
        return (ctx as unknown as { get(name: string): unknown }).get('fs') as ExecutionWorldPathMapper | undefined
      } catch {
        return undefined
      }
    },
  })
  const warn = (message: string): void => {
    try {
      ctx.logger.warn(message)
    } catch {
      // Logging must never break the plugin.
    }
  }
  // Snapshot writes can be started from several places (debounced persist,
  // eviction, compaction, unload flush). Track every in-flight write so lazy
  // restore and unload can await it before reading or tearing down the archive.
  const snapshotWrites = new Set<Promise<void>>()
  const latestSnapshotWrite = new Map<string, Promise<void>>()
  const trackSnapshotWrite = (sessionId: string, write: Promise<unknown>): Promise<void> => {
    const tracked = write.then(() => undefined, (error: unknown) => {
      warn(`index-library-context-mechanism: failed to write session snapshot for ${sessionId}: ${String(error)}`)
    })
    snapshotWrites.add(tracked)
    latestSnapshotWrite.set(sessionId, tracked)
    void tracked.finally(() => {
      snapshotWrites.delete(tracked)
      if (latestSnapshotWrite.get(sessionId) === tracked) latestSnapshotWrite.delete(sessionId)
    })
    return tracked
  }
  // An evicted session hands its compact snapshot here so memory stays bounded
  // while the session can still be restored from disk on its next event.
  const engine = new IndexContextEngine(options, archive, snapshot => {
    void trackSnapshotWrite(snapshot.sessionId, archive.writeSessionSnapshot(snapshot.sessionId, SNAPSHOT_NAME, snapshot))
  })

  // ─────────────────────── Per-session state helpers ───────────────────────

  const trackers = new Map<string, SessionTracker>()
  const stateReady = new Map<string, Promise<void>>()
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Ordered per-session mutation queue (event ingestion and snapshot restore). */
  const eventQueues = new Map<string, Promise<void>>()
  let disposed = false

  const trackerOf = (sessionId: string): SessionTracker => {
    let tracker = trackers.get(sessionId)
    if (tracker === undefined) {
      tracker = { callNames: new Map() }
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

  const snapshotExists = (sessionId: string): boolean => {
    try {
      return existsSync(join(archive.rootDir, sessionArchiveSegment(sessionId), SNAPSHOT_NAME))
    } catch {
      return false
    }
  }

  /** Raw restore path; callers inside the session queue use this directly. */
  const engineEnsure = async (sessionId: string): Promise<void> => {
    if (engine.hasSession(sessionId)) return
    let ready = stateReady.get(sessionId)
    if (ready === undefined) {
      ready = (async () => {
        const pendingWrite = latestSnapshotWrite.get(sessionId)
        if (pendingWrite !== undefined) await pendingWrite.catch(() => {})
        const snapshot = await archive.readSessionSnapshot(sessionId, SNAPSHOT_NAME)
        if (snapshot !== undefined) engine.restoreSession(snapshot)
      })()
      stateReady.set(sessionId, ready)
    }
    await ready.finally(() => {
      // Drop the memoized promise so a session that gets evicted later can be
      // restored from disk again on its next event.
      if (stateReady.get(sessionId) === ready) stateReady.delete(sessionId)
    })
  }

  const sessionIdle = (sessionId: string): Promise<void> => eventQueues.get(sessionId) ?? Promise.resolve()

  const enqueueSession = <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const previous = eventQueues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tail = next.then(() => undefined, () => undefined)
    eventQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (eventQueues.get(sessionId) === tail) eventQueues.delete(sessionId)
    })
    return next
  }

  /** Restore one session snapshot after all queued mutations settle. */
  const ensureState = async (sessionId: string): Promise<void> => {
    await sessionIdle(sessionId)
    await engineEnsure(sessionId)
  }

  // `CompactionEngine` extends Cordis `Service`, so construction provides
  // `ctx.compaction` on this plugin's fiber and unload removes it automatically.
  const compactEngine = new IndexContextCompactionEngine(
    ctx,
    engine,
    options,
    () => ({
      turn: {
        provider: readOptionalText(runtimeConfig.turnSummaryProvider),
        model: readOptionalText(runtimeConfig.turnSummaryModel),
      },
      library: {
        provider: readOptionalText(runtimeConfig.librarySummaryProvider),
        model: readOptionalText(runtimeConfig.librarySummaryModel),
      },
    }),
    {
      ensureState: sessionId => ensureState(sessionId),
      persistSnapshot: sessionId => writeSnapshotNow(sessionId),
    },
  )

  const shouldIngestRecord = (sessionId: string, record: RawTurnRecord): boolean => {
    if (!engine.hasRawTurn(sessionId, record.turnId)) return true
    return record.partial !== true && engine.isPartialTurn(sessionId, record.turnId)
  }

  const ingestLoaded = (sessionId: string, record: RawTurnRecord): void => {
    try {
      if (shouldIngestRecord(sessionId, record)) {
        const decision = engine.ingestTurn(sessionId, record)
        if (decision.turnIds.length > 0) compactEngine.markPending(sessionId, decision.turnIds)
      }
      persistSnapshot(sessionId)
    } catch (error: unknown) {
      warn(`index-library-context-mechanism: turn ingestion failed for session ${sessionId}: ${String(error)}`)
    }
  }

  /**
   * Ingest one finalized turn record. A brand-new session with no persisted
   * snapshot stays synchronous (the historical fast path); a reloaded or
   * evicted session is restored from disk first on the ordered session queue so
   * an old snapshot can never be overwritten by an empty state.
   */
  const scheduleIngest = (sessionId: string, record: RawTurnRecord): void => {
    const canSync = !eventQueues.has(sessionId) && !latestSnapshotWrite.has(sessionId)
      && (engine.hasSession(sessionId) || !snapshotExists(sessionId))
    if (canSync) {
      ingestLoaded(sessionId, record)
      return
    }
    void enqueueSession(sessionId, async () => {
      try {
        await engineEnsure(sessionId)
      } catch (error: unknown) {
        warn(`index-library-context-mechanism: session restore failed for session ${sessionId}: ${String(error)}`)
        return
      }
      ingestLoaded(sessionId, record)
    }).catch(() => {})
  }

  // The plugin ships its own configuration page on the Plugins page; tell an
  // optional Settings service not to offer a schema-generated page for the
  // same entry.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  // Strict grounding rule. The text is evaluated on every assembly so live
  // settings edits update the prompt. Tier-1 summaries are written by the
  // dedicated summary model, so the main model gets no <turn_index> contract.
  ctx.effect(() => ctx.systemPrompt.section({
    name: PROMPT_SECTION_NAME,
    order: 250,
    text: () => renderIndexContextPrompt(
      readConfig(runtimeConfig.indexMaxChars, 200),
      readConfig(runtimeConfig.strictGrounding, true),
      { archiveReader: false, turnIndexContract: false },
    ),
    interpolate: false,
  }), 'index-library-context-mechanism system prompt section')

  // Hide legacy <turn_index> blocks from model-visible projected assistant
  // messages without touching the append-only raw log. `registerMessageProjection`'s
  // disposer is bound to this plugin's fiber, so unload is automatic.
  const projectionType = String(STRIP_RECORD_TYPE)
  if (!ctx.sessions.messageProjections.some(item => String(item.type) === projectionType)) {
    ctx.sessions.registerMessageProjection(createStripTurnIndexProjection())
  }

  // ────────────────────────────── Tools ──────────────────────────────

  for (const tool of createIndexContextTools(engine)) {
    ctx.effect(() => ctx.tools.register(tool), `index-library-context-mechanism tool ${tool.name}`)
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
            warn(`index-library-context-mechanism: ${path} failed: ${String(error)}`)
            return json({ error: 'internal error' }, 500)
          }
        },
      }), `index-library-context-mechanism: ${path}`)
    }
    register('/api/index-library-context-mechanism/state', async (params) => {
      const sessionId = params.get('sessionId')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      await ensureState(sessionId)
      const state = await collectIndexContextUiState(ctx, engine, sessionId)
      return state === undefined ? json({ error: 'session not found' }, 404) : json(state)
    })
    register('/api/index-library-context-mechanism/turn', async (params) => {
      const sessionId = params.get('sessionId')
      const rawTurn = params.get('turn')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      const turnId = rawTurn !== null && /^\d+$/.test(rawTurn) ? Number(rawTurn) : Number.NaN
      if (!Number.isSafeInteger(turnId) || turnId < 1) return json({ error: 'invalid turn' }, 400)
      const detail = await collectIndexContextTurnDetail(ctx, archive, sessionId, turnId)
      return detail === undefined ? json({ error: 'turn not found' }, 404) : json(detail)
    })
    register('/api/index-library-context-mechanism/archive', async (params) => {
      const sessionId = params.get('sessionId')
      const archiveId = params.get('archiveId')
      if (sessionId === null || sessionId.length === 0) return json({ error: 'missing sessionId' }, 400)
      if (archiveId === null || archiveId.length === 0) return json({ error: 'missing archiveId' }, 400)
      const content = await readIndexContextArchive(archive, sessionId, archiveId)
      return content === undefined ? json({ error: 'archive not found' }, 404) : json(content)
    })
  })

  // ─────────────────── Native-first tool output post-processing ───────────────────
  // DSH built-ins already manage their own output (bash/pwsh spill files,
  // read offset/limit/byte caps, web_fetch caps, bounded search/job output).
  // Their results are never rewritten here. Only a non-native (custom/MCP)
  // local text result above the configurable threshold is spilled: through
  // ctx.spillStore when mounted, else a private plugin file. The placeholder
  // is just path + head/tail preview; DSH's native read tool does retrieval.

  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    // A canonical-value replacement belongs to whichever policy produced it;
    // this thin fallback only ever replaces already-rendered text content.
    const accept = decision as Extract<PostToolDecision, { kind: 'accept'; value?: undefined }>
    if (Object.hasOwn(accept, 'value')) return accept
    if (readConfig(runtimeConfig.fallbackOutputEnabled, true) !== true) return decision
    const agent = (exec as { agent?: AgentLike }).agent
    const session = agent?.session
    if (session === undefined) return decision
    // A non-local execution target cannot read a host-written spill file.
    const host = (exec as { host?: unknown }).host
    if (host !== undefined && host !== null) return decision
    if (isDshNativeOutputTool(exec.name) || TRANSIENT_READ_TOOLS.has(exec.name)) return decision
    const content: readonly ContentBlock[] = accept.content ?? result.content
    // Preserve mixed/image results untouched; the fallback is text-only.
    if (!content.every(block => block.type === 'text')) return decision
    const wireText = extractTextContent(content as ContentBlock[])
    const utf8Bytes = Buffer.byteLength(wireText, 'utf8')
    const configuredMax = readConfig(runtimeConfig.fallbackOutputMaxBytes, DEFAULT_FALLBACK_OUTPUT_MAX_BYTES)
    const maxBytes = Number.isFinite(configuredMax)
      ? Math.min(MAX_FALLBACK_OUTPUT_MAX_BYTES, Math.max(MIN_FALLBACK_OUTPUT_MAX_BYTES, Math.trunc(configuredMax)))
      : DEFAULT_FALLBACK_OUTPUT_MAX_BYTES
    if (utf8Bytes <= maxBytes) return decision
    // DSH's native spill-policy may already have bounded this custom/MCP result.
    if (hasNativeSpillNotice(wireText)) return decision
    const sessionId = String(session.id)
    try {
      const saved = await fallbackOutput.save({
        sessionId,
        toolName: exec.name,
        callId: String(exec.callId),
        text: wireText,
      })
      const rendered = renderSpillPlaceholder({
        toolName: exec.name,
        text: wireText,
        bytes: utf8Bytes,
        lines: wireText.length === 0 ? 0 : wireText.split('\n').length,
        location: saved.location,
        ...saved.retrievalHint === undefined ? {} : { retrievalHint: saved.retrievalHint },
        maxBytes,
      })
      if (rendered === undefined) return accept
      return { ...accept, content: [{ type: 'text', text: rendered }] }
    } catch (error: unknown) {
      // The fallback is best-effort: disk/spill failures must never hide the
      // original result or turn a successful tool call into an error.
      warn(`index-library-context-mechanism: non-native tool output spill failed for session ${sessionId}: ${String(error)}`)
      return accept
    }
  }), 'index-library-context-mechanism native-first tool output fallback')

  // ─────────────────────── Turn ingestion ───────────────────────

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

  /** Append one ignorable `plugin:index-library-context-mechanism/strip` record for the captured message seqs. */
  const appendStripRecord = (session: Session, seqs: readonly number[]): void => {
    if (seqs.length === 0) return
    try {
      appendPluginRecord(session, STRIP_RECORD_TYPE, { seqs })
    } catch {
      // Plugin records are ignorable metadata; failing to record one must not break anything.
    }
  }

  // Historical assistant messages (turns before mount or from a resumed
  // session) also need strip records so their <turn_index> blocks stay hidden.
  const scannedStripSessions = new Set<string>()
  const scheduleStripBackfill = (session: Session): void => {
    const sessionId = String(session.id)
    if (scannedStripSessions.has(sessionId)) return
    scannedStripSessions.add(sessionId)
    queueMicrotask(() => {
      if (disposed) return
      try {
        const events = session.snapshotEvents()
        const covered = new Set<number>()
        for (const event of events) {
          if (String(event.type) !== projectionType || event.ignorable !== true) continue
          const rawSeqs = (event.data as { seqs?: unknown }).seqs
          if (!Array.isArray(rawSeqs)) continue
          for (const seq of rawSeqs) if (typeof seq === 'number') covered.add(seq)
        }
        const seqs = events
          .filter(event => event.type === 'assistant/message' && messageHasTurnIndex(event.data.message) && !covered.has(event.seq))
          .map(event => event.seq)
        appendStripRecord(session, seqs)
      } catch (error: unknown) {
        warn(`index-library-context-mechanism: strip-record backfill failed for session ${sessionId}: ${String(error)}`)
      }
    })
  }

  ctx.effect(() => ctx.on('session/created', (session: Session) => {
    scheduleStripBackfill(session)
  }), 'index-library-context-mechanism strip record backfill')
  for (const session of ctx.sessions.list()) scheduleStripBackfill(session)

  ctx.effect(() => ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const sessionId = String(session.id)
    const tracker = trackerOf(sessionId)
    if (event.type === 'turn/start') {
      const previous = tracker.builder
      if (previous !== undefined && previous.turnId !== event.data.turn && builderHasContent(previous)) {
        // A new turn started before the previous one closed: keep its partial
        // content in the cold ledger instead of dropping it.
        scheduleIngest(sessionId, partialRecordOf(previous))
      }
      tracker.builder = createRawTurnBuilder(sessionId, event.data.turn)
      tracker.builder.startedAt = event.time
      tracker.turnStartSeq = event.seq
      return
    }
    if (event.type === 'turn/end') {
      const turnId = event.data.turn
      const builder = tracker.builder
      const turnStartSeq = tracker.turnStartSeq
      tracker.builder = undefined
      tracker.turnStartSeq = undefined
      let record: RawTurnRecord | undefined
      let stripFrom = turnStartSeq
      if (builder !== undefined && builder.turnId === turnId) {
        builder.endedAt = event.time
        record = finalizeRawTurn(builder)
      } else {
        // The plugin mounted mid-turn or the builder was otherwise absent:
        // rebuild this turn from the append-only session log.
        stripFrom = undefined
        try {
          record = collectTurn(sessionId, turnId, normalizeSessionEvents(session.snapshotEvents()))
        } catch (error: unknown) {
          warn(`index-library-context-mechanism: turn recovery failed for session ${sessionId}: ${String(error)}`)
        }
      }
      if (record !== undefined) {
        const stripSeqs = taggedAssistantSeqs(session, record.turnId, stripFrom)
        scheduleIngest(sessionId, record)
        // A session append cannot reenter the publication of another append, so the
        // ignorable strip record is written on a microtask after the turn/end commit.
        if (stripSeqs.length > 0) {
          queueMicrotask(() => { appendStripRecord(session, stripSeqs) })
        }
      }
      return
    }
    // Surface replacements shadow history; they are never new turn content.
    if (isReplacementSurfaceEvent(event)) return
    const builder = tracker.builder
    if (builder === undefined) return
    switch (event.type) {
      case 'user/message': {
        // Compaction checkpoints are surface replacements of archived history, not
        // user input; recording one would make the next turn's summary quote the
        // checkpoint that replaced the previous one.
        if (isCompactCheckpointSource(event.data.source)) return
        applyTurnEvent(builder, { type: 'user/message', text: extractTextContent(event.data.content) })
        return
      }
      case 'tool/call': {
        if (event.data.turn !== builder.turnId) return
        const callId = String(event.data.callId)
        tracker.callNames.set(callId, event.data.name)
        applyTurnEvent(builder, {
          type: 'tool/call',
          turn: event.data.turn,
          callId,
          toolName: event.data.name,
          text: event.data.arguments,
        })
        return
      }
      case 'tool/result': {
        if (event.data.turn !== builder.turnId) return
        applyTurnEvent(builder, {
          type: 'tool/result',
          turn: event.data.turn,
          callId: String(event.data.message.source.callId),
          text: extractTextContent(event.data.message.content),
          isError: event.data.message.isError === true,
        })
        return
      }
      case 'assistant/message': {
        if (event.data.turn !== builder.turnId) return
        applyTurnEvent(builder, {
          type: 'assistant/message',
          turn: event.data.turn,
          text: extractTextContent(event.data.message.content),
        })
        return
      }
      default:
        return
    }
  }), 'index-library-context-mechanism turn ingestion')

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
      // 0) Write Tier-1 summaries for pending turns (normally the previous
      // turn) from each turn's complete model input, before the window
      // rotation can freeze a pending fallback summary.
      if (step === 1) await compactEngine.summarizePendingTurns(session, agent.options, signal)
      if (signal.aborted) return next()
      const price = (message: Parameters<IndexContextCompactionEngine['priceMessage']>[0]): number => compactEngine.priceMessage(message)
      // 1) Fold transient read-backs from earlier turns into compact placeholders.
      if (turn > 1) foldTransientReads(session, engine, turn, price, trackers.get(sessionId)?.callNames)
      // 2) Project any pending freeze batch into a durable surface checkpoint.
      compactEngine.flushPending(session, signal)
    } catch (error: unknown) {
      // Pre-step housekeeping is best-effort; log the failure and continue the step.
      if (!signal.aborted) warn(`index-library-context-mechanism: pre-step housekeeping failed for session ${sessionId}: ${String(error)}`)
    }
    return next()
  }), 'index-library-context-mechanism pre-step')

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
      warn(`index-library-context-mechanism: overflow recovery failed for session ${sessionId}: ${String(error)}`)
    }
    return next()
  }), 'index-library-context-mechanism overflow recovery')

  // ─────────────────────── Session disposal: free memory ───────────────────────
  // A disposed session is no longer live in the store; let queued mutations
  // settle, then flush its snapshot through the eviction path and drop every
  // per-session bookkeeping entry.

  ctx.effect(() => ctx.on('session/disposed', (session: Session) => {
    const sessionId = String(session.id)
    const clearTimer = (): void => {
      const timer = persistTimers.get(sessionId)
      if (timer !== undefined) {
        clearTimeout(timer)
        persistTimers.delete(sessionId)
      }
    }
    clearTimer()
    const cleanup = (): void => {
      clearTimer()
      // evictSession() hands the compact snapshot to onEvict, which writes it to disk.
      engine.evictSession(sessionId)
      trackers.delete(sessionId)
      stateReady.delete(sessionId)
      compactEngine.clearPending(sessionId)
      scannedStripSessions.delete(sessionId)
    }
    if (eventQueues.has(sessionId)) {
      void enqueueSession(sessionId, async () => { cleanup() }).catch(() => {})
    } else {
      cleanup()
    }
  }), 'index-library-context-mechanism session disposal')

  // ─────────────────────── Unload cleanup ───────────────────────

  ctx.effect(() => async () => {
    disposed = true
    for (const timer of persistTimers.values()) clearTimeout(timer)
    persistTimers.clear()
    // Let every queued ingestion/archive mutation settle before the final flush.
    await Promise.all([...eventQueues.values()].map(queue => queue.catch(() => {})))
    for (const sessionId of engine.sessionIds()) void writeSnapshotNow(sessionId)
    // Await every queued/flushed snapshot write so a reload or test teardown
    // never observes a half-written session file.
    await Promise.all([...snapshotWrites])
    trackers.clear()
    stateReady.clear()
    eventQueues.clear()
    scannedStripSessions.clear()
  }, 'index-library-context-mechanism unload cleanup')
}

// Keeps the Agent type referenced for declaration emit without a runtime import.
export type { Agent }
