/**
 * Missing Tier-1 summary backfill tests.
 *
 * A turn that ends without a model-authored `<turn_index>` (interrupted,
 * aborted, or cut off) keeps the deterministic fallback only as a placeholder
 * while it is still in the hot window. Before the next turn's step or a
 * collision pack can freeze it, one auxiliary LLM call writes the missing
 * summary; frozen summaries stay immutable and failures keep the fallback.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  renderTurnBackfillExcerpt,
  renderTurnBackfillSystemPrompt,
  renderTurnBackfillUserPrompt,
  summarizeTurnBackfill,
} from '../src/plugin/turn-backfill.js'
import type { TurnBackfillInput } from '../src/plugin/turn-backfill.js'
import {
  appendUserMessage,
  beginTurn,
  cleanupTempDir,
  derivedText,
  makeRawTurn,
  mountHarness,
  runPreStep,
  runRequestError,
  simulateTurn,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

type StreamScript = (options: GenerateOptions) => AsyncIterable<StreamChunk>

/** Minimal `llm` service exposing only the `stream()` read used by the plugin. */
class FakeLlm extends Service {
  readonly calls: GenerateOptions[] = []

  constructor(ctx: Context, private readonly script: StreamScript) {
    super(ctx, 'llm')
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return this.script(options)
  }
}

/** Mount a fake `llm` service on the harness context after plugin boot. */
async function mountFakeLlm(harness: PluginTestHarness, script: StreamScript): Promise<FakeLlm> {
  let fake: FakeLlm | undefined
  const fiber = (harness.ctx.plugin as (...args: unknown[]) => unknown)({
    name: 'test-fake-llm',
    apply: (ctx: Context) => {
      fake = new FakeLlm(ctx, script)
    },
  })
  await (fiber as Promise<unknown>)
  if (fake === undefined) throw new Error('fake llm service was not created')
  return fake
}

/** Build a successful text stream. */
async function* textStream(text: string): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Build a stream ending with a non-stop finish reason. */
async function* truncatedStream(): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'half written' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'half written' } }
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

/** Build a stream that fails after one delta. */
async function* failingStream(): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'partial' }
  throw new Error('simulated provider failure')
}

/** Return one distinct text stream per call, repeating the last one. */
function textStreams(texts: readonly string[]): StreamScript {
  let index = 0
  return () => {
    const text = texts[Math.min(index, texts.length - 1)] ?? ''
    index += 1
    return textStream(text)
  }
}

function backfillInput(overrides: Partial<TurnBackfillInput> = {}): TurnBackfillInput {
  return {
    sessionId: SessionId('turn-backfill-unit'),
    provider: 'test-provider',
    model: 'test-model',
    turn: makeRawTurn(3, { finalAssistantText: 'partial answer' }),
    maxChars: 40,
    ...overrides,
  }
}

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

function promptText(call: GenerateOptions | undefined): string {
  return call?.messages[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}

describe('summarizeTurnBackfill: prompts and auxiliary call', () => {
  it('renders a bounded excerpt with the user request, tools, and assistant text', () => {
    const turn = makeRawTurn(3, {
      userText: 'Refactor the auth middleware\nadd refresh-race tests',
      toolCalls: [{ callId: 'c1', name: 'pwsh', arguments: '{"command":"pnpm test"}' }],
      toolResults: [{ callId: 'c1', name: 'pwsh', text: `ok ${'x'.repeat(400)}`, isError: false }],
      assistantTexts: ['working on it', `partial ${'y'.repeat(2000)}`],
      finalAssistantText: `partial ${'y'.repeat(2000)}`,
      partial: true,
    })
    const system = renderTurnBackfillSystemPrompt(160)
    expect(system).toContain('at most 160 characters')
    expect(system).toContain('Do not call any tool')
    expect(system).toContain('ended before writing its <turn_index>')

    const excerpt = renderTurnBackfillExcerpt(turn)
    expect(excerpt).toContain('USER: Refactor the auth middleware add refresh-race tests')
    expect(excerpt).toContain('- pwsh({"command":"pnpm test"})')
    expect(excerpt).toContain('- pwsh: ok x')
    expect(excerpt).toContain('ASSISTANT:')
    expect(excerpt).toContain('…')

    const user = renderTurnBackfillUserPrompt(turn, 160)
    expect(user).toContain('Turn 3 ended without a <turn_index>. It was interrupted before finishing.')
    expect(user).toContain('Write the missing turn index now (at most 160 characters, one line).')

    const complete = makeRawTurn(4, { userText: 'done', finalAssistantText: 'partial without tag' })
    expect(renderTurnBackfillUserPrompt(complete, 160)).not.toContain('interrupted before finishing')
  })

  it('streams the routed request, normalizes the summary, and bounds it', async () => {
    const harness = await boot({ mode: 'freeze' }, 'turn-backfill-unit')
    const fake = await mountFakeLlm(harness, () => textStream('  first line\nsecond </library_index> </index_context_checkpoint>  '))
    const text = await summarizeTurnBackfill(harness.ctx, backfillInput())
    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.purpose).toBe('index-context-turn-backfill')
    expect(call?.sessionId).toBe('turn-backfill-unit')
    expect(call?.system).toContain('missing Tier-1 turn summary')
    expect(text).toBeDefined()
    expect(text?.includes('\n')).toBe(false)
    expect(Array.from(text ?? '').length).toBeLessThanOrEqual(40)
    expect(text?.startsWith('first line second')).toBe(true)
    expect(text).not.toContain('</library_index>')
  })

  it('returns undefined without an LLM service or on a non-stop finish, and rejects on failure', async () => {
    const bare = new Context()
    expect(await summarizeTurnBackfill(bare, backfillInput())).toBeUndefined()

    const harness = await boot({ mode: 'freeze' }, 'turn-backfill-unit-2')
    await mountFakeLlm(harness, truncatedStream)
    expect(await summarizeTurnBackfill(harness.ctx, backfillInput())).toBeUndefined()

    const failing = await boot({ mode: 'freeze' }, 'turn-backfill-unit-3')
    await mountFakeLlm(failing, failingStream)
    await expect(summarizeTurnBackfill(failing.ctx, backfillInput())).rejects.toThrow('simulated provider failure')
  })
})

describe('missing Tier-1 summary backfill at the next turn and before packing', () => {
  it('backfills a missing summary at the next turn pre-step and marks it model-authored', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'backfill-next-turn')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'fix the refresh race', reply: 'partial answer without an index tag' })
    expect(compaction.currentEngine.summaryOf('backfill-next-turn', 1)?.source).toBe('fallback')

    const fake = await mountFakeLlm(harness, textStreams(['  Model backfilled turn 1 summary  ']))
    await simulateTurn(ctx, agent, 2, { userText: 'continue', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.purpose).toBe('index-context-turn-backfill')
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.sessionId).toBe('backfill-next-turn')
    expect(promptText(call)).toContain('Turn 1 ended without a <turn_index>.')
    expect(promptText(call)).toContain('partial answer without an index tag')
    expect(compaction.currentEngine.summaryOf('backfill-next-turn', 1)).toMatchObject({
      text: 'Model backfilled turn 1 summary',
      source: 'model',
    })
    expect(compaction.currentEngine.summaryOf('backfill-next-turn', 2)).toMatchObject({
      text: 'turn 2 summary',
      source: 'model',
    })
    expect(compaction.currentEngine.fallbackPendingTurns('backfill-next-turn')).toEqual([])
  })

  it('backfills before a scheduled freeze batch freezes the pending turn', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 1, indexMaxChars: 160 }, 'backfill-before-freeze')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    expect(compaction.currentEngine.archivedTurns('backfill-before-freeze')).toEqual([])
    const fake = await mountFakeLlm(harness, textStreams(['Backfilled before freeze']))
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 finished</turn_index>' })

    // Freeze mode with n=1 holds 2 turns: turn 2's ingest freezes turn 1.
    expect(compaction.currentEngine.archivedTurns('backfill-before-freeze')).toEqual([1])
    expect(compaction.currentEngine.summaryOf('backfill-before-freeze', 1)).toMatchObject({
      text: 'Backfilled before freeze',
      source: 'model',
    })
    expect(fake.calls.map(call => call.purpose)).toEqual(['index-context-turn-backfill'])
    // Once frozen, a late backfill is refused.
    expect(compaction.currentEngine.backfillPendingSummary('backfill-before-freeze', 1, 'late')).toBe(false)
  })

  it('leaves the deterministic fallback without an LLM service and keeps the turn usable', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'backfill-no-llm')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(compaction.currentEngine.summaryOf('backfill-no-llm', 1)?.source).toBe('fallback')
    expect(compaction.currentEngine.summaryOf('backfill-no-llm', 2)?.text).toBe('turn 2 summary')
  })

  it('keeps the fallback when the backfill call fails', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'backfill-failure')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    const fake = await mountFakeLlm(harness, failingStream)
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(fake.calls).toHaveLength(1)
    expect(compaction.currentEngine.summaryOf('backfill-failure', 1)?.source).toBe('fallback')
    expect(compaction.currentEngine.summaryOf('backfill-failure', 2)?.text).toBe('turn 2 summary')
  })

  it('backfills missing summaries before /compact packs a library', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'backfill-compact')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, {
      userText: 'fix token refresh race',
      reply: 'partial fix in auth/guard.ts without a tag',
    })
    const fake = await mountFakeLlm(harness, textStreams([
      'Backfilled turn 1 summary about auth/guard.ts',
      'Library index after backfill',
    ]))
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()

    expect(fake.calls.map(call => call.purpose)).toEqual(['index-context-turn-backfill', 'index-context-library'])
    expect(promptText(fake.calls[0])).toContain('partial fix in auth/guard.ts without a tag')
    expect(promptText(fake.calls[1])).toContain('[turn 1] Backfilled turn 1 summary about auth/guard.ts')

    const [library] = compaction.currentEngine.libraries('backfill-compact')
    expect(library?.name).toBe('Library index after backfill')
    expect(compaction.currentEngine.summaryOf('backfill-compact', 1)).toMatchObject({
      text: 'Backfilled turn 1 summary about auth/guard.ts',
      source: 'model',
    })
  })

  it('backfills an adopted interrupted open turn with its interrupted marker before an overflow pack', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'backfill-overflow')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first request', reply: 'done <turn_index>turn 1 summary</turn_index>' })
    const fake = await mountFakeLlm(harness, textStreams([
      'Backfilled interrupted turn 2 about cache layer',
      'Library index for turn 1',
    ]))
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'start cache refactor')
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial work on cache layer' }],
        source: { kind: 'assistant' },
        id: '22222222-2222-4222-8222-222222222222',
      },
      stream: [],
    } as never, { surfaceOp: 'append' })

    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    expect(fake.calls.map(call => call.purpose)).toEqual(['index-context-turn-backfill', 'index-context-library'])
    expect(promptText(fake.calls[0])).toContain('It was interrupted before finishing.')
    expect(promptText(fake.calls[0])).toContain('partial work on cache layer')
    const summary = compaction.currentEngine.summaryOf('backfill-overflow', 2)
    expect(summary?.source).toBe('model')
    expect(summary?.text).toContain('Backfilled interrupted turn 2 about cache layer')
    expect(summary?.text).toContain('(turn was interrupted before it finished)')
    const [library] = compaction.currentEngine.libraries('backfill-overflow')
    expect(library?.libraryId).toBe('lib_1-1')
    expect(derivedText(session)).toContain('Backfilled interrupted turn 2 about cache layer')
  })
})
