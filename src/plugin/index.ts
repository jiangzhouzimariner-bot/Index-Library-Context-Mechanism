/**
 * Cordis plugin adapter for DeepSeek Harness (`dsh`).
 *
 * Exports the standard plugin shape (`name`, `inject`, `Config`, `apply`) and
 * wires the pure indexed-context engine into dsh services:
 * - `ctx.compaction` (an `IndexContextCompactionEngine`, replaces `compaction-basic`)
 * - `ctx.systemPrompt` (strict grounding + `<turn_index>` contract)
 * - `ctx.tools` (`open_library`, `get_turn_raw`, `read_archived_output`)
 * - `tools/post-execute` waterfall (oversized tool output truncation to disk)
 * - `session/event` listeners (lossless turn ingestion; a compaction checkpoint is
 *   never ingested as user input)
 * - `agent/pre-step` (transient read folding, pending checkpoint projection,
 *   automatic pressure compaction)
 * - `agent/request-error` (context-overflow recovery: every turn still injected
 *   is adopted into the cold ledger before the surface span is replaced, so an
 *   interrupted turn that never emitted `turn/end` is indexed rather than lost)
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
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-token-meter'
import { ToolOutputArchive } from '../core/archive.js'
import { IndexContextEngine } from '../core/engine.js'
import { PROMPT_SECTION_NAME, renderIndexContextPrompt } from '../core/prompt.js'
import { extractTurnIndex } from '../core/summarizer.js'
import { createRawTurnBuilder, finalizeRawTurn } from '../core/turn.js'
import type { RawTurnBuilder } from '../core/turn.js'
import type { RawTurnRecord, ResolvedIndexContextOptions } from '../core/types.js'
import { IndexContextCompactionEngine } from './compaction.js'
import {
  DECAY_GRACE_TURNS,
  INITIAL_WEIGHT,
  MAX_WEIGHT,
  OVERFLOW_KEEP_TURNS,
  TOOL_OUTPUT_MAX_BYTES,
  VOLUME_SIZE,
} from './config.js'
import type { Config as IndexContextConfig } from './config.js'
import { foldTransientReads } from './folding.js'
import { createStripTurnIndexProjection, STRIP_RECORD_TYPE } from './projection.js'
import { createIndexContextTools } from './tools.js'

export { Config } from './config.js'
export type { Config as IndexContextConfig } from './config.js'

/** Cordis plugin name used in loader diagnostics. */
export const name = 'index-context'

/** Required dsh services. `compaction` is provided by this plugin itself. */
export const inject: string[] = ['sessions', 'tools', 'systemPrompt']

/** Snapshot file name written inside the per-session archive directory. */
const SNAPSHOT_NAME = 'index-session.json'

/** Resolve the engine's dependency-free options from the public plugin Config. */
function toOptions(config: IndexContextConfig): ResolvedIndexContextOptions {
  return {
    mode: config.mode ?? 'freeze',
    // `hotWindowTurns` is the user-facing name of the engine's hot-window /
    // freeze-batch threshold.
    freezeTurns: config.hotWindowTurns ?? 4,
    overflowKeepTurns: config.overflowKeepTurns ?? OVERFLOW_KEEP_TURNS,
    indexMaxChars: config.indexMaxChars ?? 200,
    toolOutputMaxBytes: TOOL_OUTPUT_MAX_BYTES,
    decayGraceTurns: DECAY_GRACE_TURNS,
    maxWeight: MAX_WEIGHT,
    initialWeight: INITIAL_WEIGHT,
    volumeSize: VOLUME_SIZE,
  }
}

/** Per-session ingestion bookkeeping kept outside the pure engine. */
interface SessionTracker {
  builder?: RawTurnBuilder
  lastTurn?: RawTurnRecord
}

/** Minimal shape of a dsh Agent used by the adapter (structural, no runtime import). */
interface AgentLike {
  readonly session?: Session
  readonly options?: { readonly provider?: string; readonly model?: string }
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
  const options = toOptions(config)
  const engine = new IndexContextEngine(options, new ToolOutputArchive(`${defaultDataRoot()}/archive`))

  // `CompactionEngine` extends Cordis `Service`, so construction provides
  // `ctx.compaction` on this plugin's fiber and unload removes it automatically.
  const compactEngine = new IndexContextCompactionEngine(ctx, engine, options)

  // Strict grounding + <turn_index> output contract.
  ctx.effect(() => ctx.systemPrompt.section({
    name: PROMPT_SECTION_NAME,
    order: 250,
    text: renderIndexContextPrompt(options.indexMaxChars, config.strictGrounding ?? true),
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
  let gate: Promise<unknown> = Promise.resolve()

  const trackerOf = (sessionId: string): SessionTracker => {
    let tracker = trackers.get(sessionId)
    if (tracker === undefined) {
      tracker = {}
      trackers.set(sessionId, tracker)
    }
    return tracker
  }

  const writeSnapshotNow = (sessionId: string): void => {
    const snapshot = engine.snapshotSession(sessionId)
    if (snapshot === undefined) return
    void engine.archive.writeSessionSnapshot(sessionId, SNAPSHOT_NAME, snapshot).catch(() => {})
  }

  const persistSnapshot = (sessionId: string): void => {
    if (persistTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      persistTimers.delete(sessionId)
      writeSnapshotNow(sessionId)
    }, 50)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
    persistTimers.set(sessionId, timer)
  }

  const ensureState = (sessionId: string): Promise<void> => {
    let ready = stateReady.get(sessionId)
    if (ready === undefined) {
      ready = (async () => {
        if (engine.hasSession(sessionId)) return
        const snapshot = await engine.archive.readSessionSnapshot(sessionId, SNAPSHOT_NAME)
        if (snapshot !== undefined) engine.restoreSession(snapshot)
      })()
      stateReady.set(sessionId, ready)
    }
    return ready
  }

  const serialize = async <T>(work: () => Promise<T>): Promise<T> => {
    const next = gate.then(work, work)
    gate = next.then(() => undefined, () => undefined)
    return next
  }

  // ─────────────────────── Tool output truncation interceptor ───────────────────────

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
    const decision = await serialize(() => engine.ingestToolOutput(sessionId, {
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
  const taggedAssistantSeqs = (session: Session, turnId: number): number[] => {
    const events = session.snapshotEvents()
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
        builder.toolCalls.push({ callId, name: event.data.name, arguments: event.data.arguments })
        builder.transcript.push({ role: 'tool-call', text: event.data.arguments, toolName: event.data.name, callId })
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
        tracker.builder = undefined
        if (builder === undefined) break
        builder.endedAt = event.time
        if (builder.assistantTexts.length > 0) {
          builder.finalAssistantText = builder.assistantTexts[builder.assistantTexts.length - 1]
        }
        const record = finalizeRawTurn(builder)
        // Capture the strip targets synchronously for THIS turn before another
        // turn/end can overwrite any tracker state.
        const stripSeqs = taggedAssistantSeqs(session, record.turnId)
        try {
          if (!engine.hasRawTurn(sessionId, record.turnId)) {
            const decision = engine.ingestTurn(sessionId, record)
            if (decision.turnIds.length > 0) compactEngine.markPending(sessionId, decision.turnIds)
          }
          persistSnapshot(sessionId)
        } catch {
          // Ingestion failures must never break the end of a turn.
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

  // ─────────────────────── Pre-step: fold, project, pressure ───────────────────────

  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    if (signal.aborted) return next()
    const session = agent.session
    const sessionId = String(session.id)
    await ensureState(sessionId)
    try {
      const price = (message: Parameters<IndexContextCompactionEngine['priceMessage']>[0]): number => compactEngine.priceMessage(message)
      // 1) Fold transient read-backs from earlier turns into compact placeholders.
      if (turn > 1) foldTransientReads(session, engine, turn, price)
      // 2) Project any pending archive batch into a durable surface checkpoint.
      compactEngine.flushPending(session, signal)
      // 3) Automatic pressure compaction.
      await compactEngine.compactIfNeeded({
        session,
        options: {
          ...agent.options?.provider === undefined ? {} : { provider: agent.options.provider },
          ...agent.options?.model === undefined ? {} : { model: agent.options.model },
        },
      }, 'pressure', signal)
    } catch {
      // Pre-step housekeeping is best-effort; continue the step even if it fails.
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
    } catch {
      // Fall through to default handling.
    }
    return next()
  }), 'index-context overflow recovery')

  // ─────────────────────── Unload cleanup ───────────────────────

  ctx.effect(() => () => {
    for (const timer of persistTimers.values()) clearTimeout(timer)
    persistTimers.clear()
    for (const sessionId of engine.sessionIds()) writeSnapshotNow(sessionId)
    trackers.clear()
    stateReady.clear()
  }, 'index-context unload cleanup')
}

// Keeps the Agent type referenced for declaration emit without a runtime import.
export type { Agent }
