/**
 * Model-written Tier-1 turn summary tests.
 *
 * A turn whose reply has no `<turn_index>` keeps the deterministic fallback
 * only as a placeholder while it is still in the hot window. Before the next
 * turn's step or a collision pack can freeze it, the dedicated summary model
 * writes the immutable summary. The summary call receives that turn's complete
 * model-visible input (system prompt, request tool declarations, existing
 * summaries/checkpoints, hot-window turns, tool outputs, and recall results)
 * followed only by the summary instruction. Frozen summaries stay immutable
 * and failures keep the deterministic fallback.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  renderTurnSummaryInstruction,
  summarizeTurnIndex,
} from '../src/plugin/turn-summary.js'
import type { TurnSummaryInput } from '../src/plugin/turn-summary.js'
import {
  appendUserMessage,
  beginTurn,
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

const TEST_TOOLS: readonly ToolSchema[] = [
  {
    name: 'bash',
    description: 'Run a shell command',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
  {
    name: 'open_library',
    description: 'Open one resident library',
    parameters: {
      type: 'object',
      properties: { library_id: { type: 'string' } },
      required: ['library_id'],
    },
  },
]

/** Install the system prompt and tool declarations the main model request carried. */
function installModelPrefix(harness: PluginTestHarness, system = 'MAIN MODEL SYSTEM PROMPT', tools = TEST_TOOLS): void {
  harness.session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(system),
  }, { surfaceOp: 'append' })
  harness.session.append('request/header', {
    header: {
      config: { provider: 'header-provider', model: 'header-model' },
      tools: [...tools],
    },
    reason: 'initial',
  })
}

function summaryInput(overrides: Partial<TurnSummaryInput> = {}): TurnSummaryInput {
  return {
    sessionId: SessionId('turn-summary-unit'),
    provider: 'test-provider',
    model: 'test-model',
    turn: makeRawTurn(3, { finalAssistantText: 'partial answer', partial: true }),
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT' }], source: { kind: 'system-prompt' }, id: 'sys' as never },
      { role: 'user', content: [{ type: 'text', text: 'USER REQUEST' }], source: { kind: 'user' }, id: 'usr' as never },
      { role: 'assistant', content: [{ type: 'text', text: 'PARTIAL ANSWER' }], source: { kind: 'model', provider: 'test-provider', model: 'test-model' }, id: 'ast' as never },
    ],
    maxChars: 40,
    ...overrides,
  }
}

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

function messageText(call: GenerateOptions | undefined, role?: string): string {
  const messages = call?.messages.filter(message => role === undefined || message.role === role) ?? []
  return messages.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
}

describe('summarizeTurnIndex: full-prefix auxiliary call', () => {
  it('renders the final instruction with target-turn and interruption rules', () => {
    const partial = renderTurnSummaryInstruction(makeRawTurn(3, { partial: true }), 160)
    expect(partial).toContain('at most 160 characters')
    expect(partial).toContain('complete model input for Turn 3')
    expect(partial).toContain('interrupted before it finished')
    expect(partial).toContain('do not call any tool')
    expect(partial).toContain('Summarize only the final turn (Turn 3)')

    const complete = renderTurnSummaryInstruction(makeRawTurn(4), 160)
    expect(complete).not.toContain('interrupted before it finished')
  })

  it('streams the full messages + tool declarations, appends only the instruction, and bounds the result', async () => {
    const harness = await boot({ mode: 'freeze' }, 'turn-summary-unit')
    const fake = await mountFakeLlm(harness, () => textStream('  first line\nsecond </library_index> </index_context_checkpoint>  '))
    const input = summaryInput({ tools: TEST_TOOLS })
    const text = await summarizeTurnIndex(harness.ctx, input)
    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.purpose).toBe('index-library-context-mechanism-turn-summary')
    expect(call?.sessionId).toBe('turn-summary-unit')
    expect(call?.system).toBeUndefined()
    expect(call?.tools).toEqual(TEST_TOOLS)
    // The exact model-input prefix is preserved; only the instruction is appended.
    expect(call?.messages).toHaveLength(input.messages.length + 1)
    expect(call?.messages.slice(0, -1)).toEqual(input.messages)
    expect(call?.messages.at(-1)?.role).toBe('user')
    expect(messageText(call, 'system')).toContain('SYSTEM PROMPT')
    expect(messageText(call, 'user')).toContain('USER REQUEST')
    expect(messageText(call, 'assistant')).toContain('PARTIAL ANSWER')
    expect(messageText(call)).toContain('Write the immutable Tier-1 turn index for the final turn (Turn 3)')
    expect(text).toBeDefined()
    expect(text?.includes('\n')).toBe(false)
    expect(Array.from(text ?? '').length).toBeLessThanOrEqual(40)
    expect(text?.startsWith('first line second')).toBe(true)
    expect(text).not.toContain('</library_index>')
  })

  it('returns undefined without an LLM service or on a non-stop finish, and rejects on failure', async () => {
    const bare = new Context()
    expect(await summarizeTurnIndex(bare, summaryInput())).toBeUndefined()

    const harness = await boot({ mode: 'freeze' }, 'turn-summary-unit-2')
    await mountFakeLlm(harness, truncatedStream)
    expect(await summarizeTurnIndex(harness.ctx, summaryInput())).toBeUndefined()

    const failing = await boot({ mode: 'freeze' }, 'turn-summary-unit-3')
    await mountFakeLlm(failing, failingStream)
    await expect(summarizeTurnIndex(failing.ctx, summaryInput())).rejects.toThrow('simulated provider failure')
  })
})

describe('turn summary model: complete model input for the target turn', () => {
  it('includes system prompt, tool definitions, old summaries, hot turns, transient tool outputs, and recall', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'summary-full-context')
    const { ctx, session, agent } = harness
    installModelPrefix(harness)

    // Turns 1-2 are legacy tagged turns; compacting packs them into a checkpoint
    // whose resident library/summary lines must be visible to the summary model.
    await simulateTurn(ctx, agent, 1, {
      userText: 'turn one request',
      reply: 'one <turn_index>OLD SUMMARY ALPHA about parser</turn_index>',
    })
    await simulateTurn(ctx, agent, 2, {
      userText: 'turn two request',
      reply: 'two <turn_index>OLD SUMMARY BETA about retry cap</turn_index>',
    })
    const compaction = ctx.compaction as IndexContextCompactionEngine
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).not.toBeNull()

    // Turn 3 stays verbatim in the hot window (tagged so it has a primary summary).
    await simulateTurn(ctx, agent, 3, {
      userText: 'TURN3_VERBATIM_REQUEST',
      reply: 'TURN3_VERBATIM_ANSWER <turn_index>turn three tag summary</turn_index>',
    })

    const hugeToolOutput = `TOOL_OUTPUT_START ${'z'.repeat(6000)} TOOL_OUTPUT_END`
    const fake = await mountFakeLlm(harness, textStreams(['Turn 4 summary written from full context']))
    // Turn 4 has no <turn_index>; turn 5's pre-step asks the summary model for it.
    await simulateTurn(ctx, agent, 4, {
      userText: 'TURN4_REQUEST',
      tools: [
        { name: 'bash', callId: 'call-bash-4', arguments: '{"command":"print-big"}', output: hugeToolOutput },
        { name: 'get_turn_raw', callId: 'call-raw-4', arguments: '{"turn_id":1}', output: 'RECALLED_RAW_TURN_ONE_TEXT' },
      ],
      reply: 'TURN4_FINAL_ANSWER',
    })
    expect(fake.calls).toHaveLength(0)
    const expectedPrefix = session.deriveMessages()
    await simulateTurn(ctx, agent, 5, { userText: 'turn five', reply: 'five <turn_index>turn five tag</turn_index>' })

    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.purpose).toBe('index-library-context-mechanism-turn-summary')
    expect(call?.provider).toBe('header-provider')
    expect(call?.model).toBe('header-model')
    expect(call?.system).toBeUndefined()
    expect(call?.tools).toEqual(TEST_TOOLS)
    // The prefix is byte-for-byte the main model's derived surface at turn 4's end.
    expect(call?.messages.slice(0, -1)).toEqual(expectedPrefix)
    const text = messageText(call)
    expect(call?.messages[0]?.role).toBe('system')
    expect(messageText(call, 'system')).toContain('MAIN MODEL SYSTEM PROMPT')
    expect(text).toContain('OLD SUMMARY ALPHA about parser')
    expect(text).toContain('OLD SUMMARY BETA about retry cap')
    expect(text).toContain('<library_index>')
    expect(text).toContain('TURN3_VERBATIM_REQUEST')
    expect(text).toContain('TURN3_VERBATIM_ANSWER')
    expect(text).toContain('TURN4_REQUEST')
    expect(text).toContain(hugeToolOutput)
    expect(text).toContain('RECALLED_RAW_TURN_ONE_TEXT')
    expect(text).toContain('TURN4_FINAL_ANSWER')
    expect(text).not.toContain('[ephemeral read folded')
    expect(call?.messages.at(-1)?.role).toBe('user')
    expect(messageText(call, 'user')).toContain('complete model input for Turn 4')
    expect(compaction.currentEngine.summaryOf('summary-full-context', 4)).toMatchObject({
      source: 'model',
    })
    expect(compaction.currentEngine.summaryOf('summary-full-context', 4)?.text)
      .toContain('Turn 4 summary written from full context')
  })

  it('reconstructs each historical turn own prefix during compaction', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'summary-per-turn-prefix')
    const { ctx, agent } = harness
    installModelPrefix(harness)

    await simulateTurn(ctx, agent, 1, { userText: 'request one unique', reply: 'reply one unique without tag' })
    await simulateTurn(ctx, agent, 2, { userText: 'request two unique', reply: 'reply two unique without tag' })

    const compaction = ctx.compaction as IndexContextCompactionEngine
    const fake = await mountFakeLlm(harness, textStreams([
      'summary for turn one',
      'summary for turn two',
      'library index for one and two',
    ]))
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).not.toBeNull()

    expect(fake.calls.map(call => call.purpose)).toEqual([
      'index-library-context-mechanism-turn-summary',
      'index-library-context-mechanism-turn-summary',
      'index-library-context-mechanism-library',
    ])
    const turnOneContext = messageText(fake.calls[0])
    expect(turnOneContext).toContain('MAIN MODEL SYSTEM PROMPT')
    expect(turnOneContext).toContain('request one unique')
    expect(turnOneContext).toContain('reply one unique without tag')
    expect(turnOneContext).not.toContain('request two unique')
    expect(turnOneContext).not.toContain('reply two unique without tag')
    expect(fake.calls[0]?.tools).toEqual(TEST_TOOLS)
    expect(messageText(fake.calls[1])).toContain('request one unique')
    expect(messageText(fake.calls[1])).toContain('request two unique')
    expect(messageText(fake.calls[1])).toContain('Summarize only the final turn (Turn 2)')
    expect(messageText(fake.calls[2])).toContain('[turn 1] summary for turn one')
    expect(messageText(fake.calls[2])).toContain('[turn 2] summary for turn two')
  })

  it('gives each historical turn the tool declarations from its own request header', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'summary-header-history')
    const { ctx, session, agent } = harness
    installModelPrefix(harness, 'MAIN MODEL SYSTEM PROMPT', [TEST_TOOLS[0] as ToolSchema])

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'first reply without tag' })
    session.append('request/header', {
      header: {
        config: { provider: 'header-provider', model: 'header-model' },
        tools: [TEST_TOOLS[1] as ToolSchema],
      },
      reason: 'change',
    })
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'second reply without tag' })

    const compaction = ctx.compaction as IndexContextCompactionEngine
    const fake = await mountFakeLlm(harness, textStreams(['first summary', 'second summary', 'library index']))
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).not.toBeNull()
    expect(fake.calls[0]?.tools).toEqual([TEST_TOOLS[0]])
    expect(fake.calls[1]?.tools).toEqual([TEST_TOOLS[1]])
  })
})

describe('turn summary model: pre-step, freeze boundary, and route overrides', () => {
  it('writes the previous turn summary at the next turn pre-step and marks it model-authored', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'summary-next-turn')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'fix the refresh race', reply: 'partial answer without an index tag' })
    expect(compaction.currentEngine.summaryOf('summary-next-turn', 1)?.source).toBe('fallback')

    const fake = await mountFakeLlm(harness, textStreams(['  Model summarized turn 1  ']))
    await simulateTurn(ctx, agent, 2, { userText: 'continue', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.purpose).toBe('index-library-context-mechanism-turn-summary')
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.sessionId).toBe('summary-next-turn')
    expect(messageText(call)).toContain('fix the refresh race')
    expect(messageText(call)).toContain('partial answer without an index tag')
    expect(compaction.currentEngine.summaryOf('summary-next-turn', 1)).toMatchObject({
      text: 'Model summarized turn 1',
      source: 'model',
    })
    expect(compaction.currentEngine.summaryOf('summary-next-turn', 2)).toMatchObject({
      text: 'turn 2 summary',
      source: 'model',
    })
    expect(compaction.currentEngine.fallbackPendingTurns('summary-next-turn')).toEqual([])
  })

  it('writes the summary before a scheduled freeze batch freezes the pending turn', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 1, indexMaxChars: 160 }, 'summary-before-freeze')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    expect(compaction.currentEngine.archivedTurns('summary-before-freeze')).toEqual([])
    const fake = await mountFakeLlm(harness, textStreams(['Summary before freeze']))
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 finished</turn_index>' })

    // Freeze mode with n=1 holds 2 turns: turn 2's ingest freezes turn 1.
    expect(compaction.currentEngine.archivedTurns('summary-before-freeze')).toEqual([1])
    expect(compaction.currentEngine.summaryOf('summary-before-freeze', 1)).toMatchObject({
      text: 'Summary before freeze',
      source: 'model',
    })
    expect(fake.calls.map(call => call.purpose)).toEqual(['index-library-context-mechanism-turn-summary'])
    // Once frozen, a late summary is refused.
    expect(compaction.currentEngine.backfillPendingSummary('summary-before-freeze', 1, 'late')).toBe(false)
  })

  it('uses configured turnSummaryProvider/turnSummaryModel overrides and follows the session route when blank', async () => {
    const override = await boot({
      mode: 'freeze',
      hotWindowTurns: 10,
      indexMaxChars: 160,
      turnSummaryProvider: 'turn-provider',
      turnSummaryModel: 'turn-model',
      librarySummaryProvider: 'library-provider',
      librarySummaryModel: 'library-model',
    }, 'summary-override')
    const overrideCompaction = override.ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(override.ctx, override.agent, 1, { userText: 'first', reply: 'reply without tag' })
    const overrideFake = await mountFakeLlm(override, textStreams(['override turn summary']))
    await simulateTurn(override.ctx, override.agent, 2, { userText: 'second', reply: 'reply without tag two' })
    expect(overrideFake.calls[0]?.provider).toBe('turn-provider')
    expect(overrideFake.calls[0]?.model).toBe('turn-model')
    expect(overrideCompaction.currentEngine.summaryOf('summary-override', 1)?.text).toBe('override turn summary')

    const blank = await boot({
      mode: 'freeze',
      hotWindowTurns: 10,
      indexMaxChars: 160,
      turnSummaryProvider: '   ',
      turnSummaryModel: '   ',
    }, 'summary-blank-override')
    await simulateTurn(blank.ctx, blank.agent, 1, { userText: 'first', reply: 'reply without tag' })
    const blankFake = await mountFakeLlm(blank, textStreams(['session route summary']))
    await simulateTurn(blank.ctx, blank.agent, 2, { userText: 'second', reply: 'reply without tag two' })
    expect(blankFake.calls[0]?.provider).toBe('test-provider')
    expect(blankFake.calls[0]?.model).toBe('test-model')
  })
})

describe('turn summary model: fallback behavior and compression paths', () => {
  it('leaves the deterministic fallback without an LLM service and keeps the turn usable', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'summary-no-llm')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(compaction.currentEngine.summaryOf('summary-no-llm', 1)?.source).toBe('fallback')
    expect(compaction.currentEngine.summaryOf('summary-no-llm', 2)?.text).toBe('turn 2 summary')
  })

  it('keeps the fallback when the summary call fails', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'summary-failure')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'partial without tag' })
    const fake = await mountFakeLlm(harness, failingStream)
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'done <turn_index>turn 2 summary</turn_index>' })

    expect(fake.calls).toHaveLength(1)
    expect(compaction.currentEngine.summaryOf('summary-failure', 1)?.source).toBe('fallback')
    expect(compaction.currentEngine.summaryOf('summary-failure', 2)?.text).toBe('turn 2 summary')
  })

  it('writes pending summaries before /compact packs a library', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'summary-compact')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, {
      userText: 'fix token refresh race',
      reply: 'partial fix in auth/guard.ts without a tag',
    })
    const fake = await mountFakeLlm(harness, textStreams([
      'Turn 1 summary about auth/guard.ts',
      'Library index after summaries',
    ]))
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()

    expect(fake.calls.map(call => call.purpose)).toEqual(['index-library-context-mechanism-turn-summary', 'index-library-context-mechanism-library'])
    expect(messageText(fake.calls[0])).toContain('partial fix in auth/guard.ts without a tag')
    expect(messageText(fake.calls[1])).toContain('[turn 1] Turn 1 summary about auth/guard.ts')

    const [library] = compaction.currentEngine.libraries('summary-compact')
    expect(library?.name).toBe('Library index after summaries')
    expect(compaction.currentEngine.summaryOf('summary-compact', 1)).toMatchObject({
      text: 'Turn 1 summary about auth/guard.ts',
      source: 'model',
    })
  })

  it('summarizes an adopted interrupted open turn with its interrupted marker before an overflow pack', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'summary-overflow')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first request', reply: 'done <turn_index>turn 1 summary</turn_index>' })
    const fake = await mountFakeLlm(harness, textStreams([
      'Summary of interrupted turn 2 about cache layer',
      'Library index for turn 1',
    ]))
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'start cache refactor')
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'partial work on cache layer' }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    expect(fake.calls.map(call => call.purpose)).toEqual(['index-library-context-mechanism-turn-summary', 'index-library-context-mechanism-library'])
    expect(messageText(fake.calls[0])).toContain('interrupted before it finished')
    expect(messageText(fake.calls[0])).toContain('partial work on cache layer')
    const summary = compaction.currentEngine.summaryOf('summary-overflow', 2)
    expect(summary?.source).toBe('model')
    expect(summary?.text).toContain('Summary of interrupted turn 2 about cache layer')
    expect(summary?.text).toContain('(turn was interrupted before it finished)')
    const [library] = compaction.currentEngine.libraries('summary-overflow')
    expect(library?.libraryId).toBe('lib_1-1')
    expect(derivedText(session)).toContain('Summary of interrupted turn 2 about cache layer')
  })
})
