/**
 * Shared test helpers: a real Cordis context with the genuine dsh services
 * (session-data, session-store, session-projection, token-meter, system-prompt,
 * tools, native tool registry) plus helpers that append real-shaped turns.
 *
 * @module tests/helpers
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionDataService, ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData, SessionData, SessionDataReadOptions, SessionDataWriteOptions } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { checkSessionLog, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { RawTurnRecord } from '../src/core/types.js'

/** Concrete in-memory SessionDataService for tests. */
export class ArrayDataService extends SessionDataService {
  protected override async createData(header: SessionHeader): Promise<SessionData> {
    const log = checkSessionLog(header.id, header, [], SessionLogOffset(0), 'snapshot')
    return new ArraySessionData(log, this)
  }

  override open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  override open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  override async open(id: SessionId, _options: SessionDataReadOptions | SessionDataWriteOptions): Promise<ReadonlySessionData> {
    throw new Error(`ArrayDataService.open(${String(id)}) is not supported in tests`)
  }
}

/** Minimal structural agent shape the plugin understands. */
export interface TestAgent {
  readonly id: string
  readonly session: Session
  readonly options: { readonly provider: string; readonly model: string }
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface PluginTestHarness {
  readonly ctx: Context
  readonly session: Session
  readonly agent: TestAgent
  readonly detach: () => void
  /** Hot-reload the plugin with a new candidate config through the real fiber. */
  updateConfig(config: Record<string, unknown>): Promise<void>
  dispose(): Promise<void>
}

/** Fresh temporary directory removed by {@link cleanupTempDir}. */
export function makeTempDir(prefix = 'dsh-index-library-context-mechanism-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Remove a temp directory produced by {@link makeTempDir}.
 *
 * The plugin persists its engine snapshot with a 50 ms debounce and flushes on
 * unload, so a pending async write can race a synchronous `rmSync` and leave
 * the directory non-empty (ENOTEMPTY/EBUSY). Retry briefly instead of failing
 * the test on that cleanup race.
 */
export function cleanupTempDir(dir: string): void {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error: unknown) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
      // Short synchronous sleep (10 ms) without blocking the event loop for long.
      const wait = new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(wait, 0, 0, 10)
    }
  }
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Mount the complete real dsh service stack on a fresh Cordis context,
 * optionally register tools, then mount `pluginModule` with `pluginConfig`.
 */
export interface MountOptions {
  /** Session id for the prepared session. */
  sessionId?: string
  /** Optional extra tool registrations before the plugin loads. */
  registerTools?: (ctx: Context) => void
  /** Whether to mount the native tool registry root (default true). */
  withNativeRoot?: boolean
}

export async function mountHarness(
  plugin: unknown,
  pluginConfig: Record<string, unknown> | undefined,
  options: MountOptions = {},
): Promise<PluginTestHarness> {
  // Every harness gets an isolated DSH_HOME so persisted engine snapshots and
  // tool-output archives never leak between tests.
  const previousDshHome = process.env.DSH_HOME
  const dshHome = makeTempDir('dsh-index-library-context-mechanism-home-')
  process.env.DSH_HOME = dshHome
  const restoreDshHome = (): void => {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    cleanupTempDir(dshHome)
  }

  const ctx = new Context()
  const mount = async (p: unknown, cfg?: unknown): Promise<unknown> => {
    const fiber = (ctx.plugin as (...args: unknown[]) => unknown)(p, cfg)
    await (fiber as Promise<unknown>)
    return fiber
  }
  await mount(ArrayDataService)
  await mount(SessionStore)
  await mount(SessionProjectionRegistry)
  await mount(TokenMeter)
  await mount(SystemPrompt, {})
  await mount(ToolsService, {})
  if (options.withNativeRoot !== false) await mount(nativeRegistry)
  if (options.registerTools !== undefined) {
    const toolsFiber = ctx.plugin({
      name: 'test-extra-tools',
      inject: ['tools'],
      apply: (toolCtx: Context) => { options.registerTools?.(toolCtx) },
    })
    await toolsFiber
  }
  const pluginFiber = ctx.plugin(plugin as never, pluginConfig as never)
  await pluginFiber
  const fiberHandle = pluginFiber as unknown as {
    dispose(): Promise<void>
    update(config: unknown): unknown
  }

  const data = await ctx.sessionData.create(SessionId(options.sessionId ?? 'test-session'), { createdAt: 1 }, {})
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)

  const agent: TestAgent = {
    id: String(session.id),
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => task(new AbortController().signal),
  }

  return {
    ctx,
    session,
    agent,
    detach,
    async updateConfig(config: Record<string, unknown>): Promise<void> {
      await Promise.resolve(fiberHandle.update(config))
      await Promise.resolve(pluginFiber)
    },
    async dispose(): Promise<void> {
      detach()
      await fiberHandle.dispose()
      // Give the plugin's unload snapshot write a tick, then remove the test home.
      await new Promise(resolve => setTimeout(resolve, 10))
      restoreDshHome()
    },
  }
}

/** Build a pure `RawTurnRecord` for engine-level tests. */
export function makeRawTurn(turnId: number, overrides: Partial<RawTurnRecord> = {}): RawTurnRecord {
  const reply = overrides.finalAssistantText ?? `reply for turn ${turnId}`
  return {
    sessionId: overrides.sessionId ?? 'test-session',
    turnId,
    userText: overrides.userText ?? `user request ${turnId}`,
    assistantTexts: overrides.assistantTexts ?? [reply],
    finalAssistantText: reply,
    toolCalls: overrides.toolCalls ?? [],
    toolResults: overrides.toolResults ?? [],
    transcript: overrides.transcript ?? [],
    ...overrides,
  }
}

/** One simulated tool call of an appended turn. */
export interface SimulatedToolCall {
  readonly name: string
  readonly arguments?: string
  readonly output: string
  readonly isError?: boolean
}

/** Options for {@link appendTurn}. */
export interface AppendTurnOptions {
  readonly userText?: string
  /** Final assistant reply (often ending with a `<turn_index>` block). */
  readonly reply: string
  /** Tool calls executed inside the turn before the final reply. */
  readonly tools?: readonly SimulatedToolCall[]
}

/**
 * Begin one real-shaped turn: append `turn/start`.
 * The real loop runs `agent/pre-step` between `turn/start` and the first step.
 */
export function beginTurn(session: Session, turn: number): void {
  session.append('turn/start', { turn })
}

/** Append the user message claimed for the current step. */
export function appendUserMessage(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/** Append one tool step: assistant tool-call message, tool/call, tool/result, step boundaries. */
export function appendToolStep(
  session: Session,
  turn: number,
  step: number,
  callId: string,
  toolName: string,
  args: string,
  output: string,
  isError = false,
): void {
  session.append('step/start', { turn, step })
  session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: [
        { type: 'text', text: `calling ${toolName}` },
        { type: 'tool-call', id: callId as ToolCallId, name: toolName, arguments: args },
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step, callId: callId as ToolCallId, name: toolName, arguments: args })
  session.append('tool/result', {
    turn,
    step,
    message: createToolResultMessage({
      callId: callId as ToolCallId,
      content: [{ type: 'text', text: output }],
      isError,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
}

/** Append the final reply step of a turn and close the turn. */
export function finishTurn(session: Session, turn: number, step: number, reply: string): number {
  session.append('step/start', { turn, step })
  const final = session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: [{ type: 'text', text: reply }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return final.seq
}

/**
 * Drive one complete turn the way the real agent loop does:
 * `turn/start` → `agent/pre-step` → `user/message` → [tool steps] → final reply → `turn/end`.
 */
export async function simulateTurn(
  ctx: Context,
  agent: TestAgent,
  turn: number,
  options: {
    readonly userText?: string
    readonly tools?: readonly (SimulatedToolCall & { readonly callId?: string })[]
    readonly reply: string
  },
): Promise<number> {
  beginTurn(agent.session, turn)
  await runPreStep(ctx, agent, turn)
  appendUserMessage(agent.session, options.userText ?? `user request ${turn}`)
  let step = 1
  for (const [index, tool] of (options.tools ?? []).entries()) {
    appendToolStep(
      agent.session,
      turn,
      step,
      tool.callId ?? `call-${turn}-${index + 1}`,
      tool.name,
      tool.arguments ?? '{}',
      tool.output,
      tool.isError === true,
    )
    step += 1
  }
  return finishTurn(agent.session, turn, step, options.reply)
}

/** Append one complete, dsh-shaped turn to a real Session:
 * turn/start → user/message → [step: assistant tool-call + tool/call + tool/result] → step: final assistant → turn/end.
 * @returns the final assistant message text seq.
 */
export function appendTurn(session: Session, turn: number, options: AppendTurnOptions): number {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: options.userText ?? `user request ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })

  let step = 1
  for (const [index, tool] of (options.tools ?? []).entries()) {
    const callId = `call-${turn}-${index + 1}` as ToolCallId
    const args = tool.arguments ?? '{}'
    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      turn,
      step,
      message: createAssistantMessage({
        content: [
          { type: 'text', text: `calling ${tool.name}` },
          { type: 'tool-call', id: callId, name: tool.name, arguments: args },
        ],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step, callId, name: tool.name, arguments: args })
    session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: tool.output }],
        isError: tool.isError === true,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    step += 1
  }

  session.append('step/start', { turn, step })
  const final = session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: [{ type: 'text', text: options.reply }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return final.seq
}

/** Dispatch the `agent/pre-step` waterfall exactly like the agent loop does. */
export async function runPreStep(ctx: Context, agent: TestAgent, turn: number, step = 1): Promise<unknown> {
  const signal = new AbortController().signal
  const waterfall = (ctx as unknown as {
    waterfall: (thisArg: unknown, name: string, payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  }).waterfall.bind(ctx)
  return await waterfall(agent, 'agent/pre-step', {
    agent,
    messages: [],
    turn,
    step,
    signal,
    modelSelection: { provider: agent.options.provider, model: agent.options.model },
  }, async () => ({ kind: 'enter', messages: [] }))
}

/** Dispatch the `agent/request-error` waterfall with a context-window failure. */
export async function runRequestError(ctx: Context, agent: TestAgent, code: string): Promise<unknown> {
  const signal = new AbortController().signal
  const waterfall = (ctx as unknown as {
    waterfall: (thisArg: unknown, name: string, payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  }).waterfall.bind(ctx)
  return await waterfall(agent, 'agent/request-error', {
    agent,
    turn: 1,
    step: 1,
    provider: agent.options.provider,
    failure: { code, message: 'simulated failure' },
    retryPolicy: undefined,
    signal,
  }, async () => undefined)
}

/** Execute one tool call through the real `ctx.tools.execute()` pipeline. */
export async function executeTool(
  ctx: Context,
  agent: TestAgent,
  name: string,
  args: Record<string, unknown>,
  callId = `exec-${name}-${Math.random().toString(36).slice(2, 8)}`,
  log?: { readonly turn: number; readonly step: number },
): Promise<{ text: string; isError: boolean }> {
  const result = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId as ToolCallId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent: agent as never,
    ...log === undefined ? {} : { log },
  })
  const first = result.results[0]
  if (first === undefined) throw new Error('tool batch returned no result')
  const content = first.result.content
  const text = content.map(block => block.type === 'text' ? block.text : '').join('\n')
  return { text, isError: first.result.isError }
}

/**
 * Execute one tool call through the real pipeline as a real tool step:
 * step/start → assistant tool-call message → tools.execute (writes tool/call + tool/result) → step/end.
 */
export async function executeToolStep(
  ctx: Context,
  agent: TestAgent,
  turn: number,
  step: number,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const callArgs = JSON.stringify(args)
  agent.session.append('step/start', { turn, step })
  agent.session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: [
        { type: 'text', text: `calling ${name}` },
        { type: 'tool-call', id: callId as ToolCallId, name, arguments: callArgs },
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  const outcome = await executeTool(ctx, agent, name, args, callId, { turn, step })
  agent.session.append('step/end', { turn, step })
  return outcome
}

/** All text of one session's model-visible derived history. */
export function derivedText(session: Session): string {
  return session.deriveMessages().map(message => message.content.map(block => block.type === 'text' ? block.text : `<${block.type}>`).join('')).join('\n')
}

/** Find the last event of a given type in the session log. */
export function lastEventOfType(session: Session, type: string): SessionEvent | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event !== undefined && event.type === type) return event
  }
  return undefined
}

export { SessionId }
