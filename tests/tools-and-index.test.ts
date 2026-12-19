/**
 * Model-authored turn indexing, plugin-level hard truncation, fallback
 * extractor, `<turn_index>` projection stripping, and the minimal two-tool
 * model schema at the plugin level. Native-first output handling lives in
 * `output-fallback.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import { renderTurnSummaryTag } from '../src/core/summarizer.js'
import {
  appendUserMessage,
  beginTurn,
  derivedText,
  executeTool,
  finishTurn,
  mountHarness,
  runPreStep,
  simulateTurn,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

describe('model-authored index: <turn_index> parsing and fallback at plugin level', () => {
  it('stores the model-authored summary as the immutable Tier-2 entry and strips the tag from projection', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 200 }, 'index-session')
    const { ctx, session } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, harness.agent, 1, {
      userText: 'refactor the auth middleware',
      reply: 'Refactored auth middleware to refresh tokens.\n<turn_index>auth middleware refactor; changed src/auth.ts and src/token.ts</turn_index>',
    })
    // The strip record is appended asynchronously after the turn/end commit.
    await new Promise(resolve => setTimeout(resolve, 10))

    // The surface projection hides the tag; the raw log keeps it verbatim.
    const projected = derivedText(session)
    expect(projected).toContain('Refactored auth middleware to refresh tokens.')
    expect(projected).not.toContain('<turn_index>')
    const rawAssistant = session.snapshotEvents().find(event => event.type === 'assistant/message')
    const rawText = rawAssistant?.type === 'assistant/message'
      ? rawAssistant.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
      : ''
    expect(rawText).toContain('<turn_index>auth middleware refactor; changed src/auth.ts and src/token.ts</turn_index>')

    // A second turn archives turn 1 (rolling, hotWindowTurns=1).
    await simulateTurn(ctx, harness.agent, 2, { reply: 'next <turn_index>second summary</turn_index>' })
    expect(compaction.currentEngine.archivedTurns('index-session')).toEqual([1])
    const summary = compaction.currentEngine.summaryOf('index-session', 1)
    expect(summary?.source).toBe('model')
    expect(summary?.text).toBe('auth middleware refactor; changed src/auth.ts and src/token.ts')
    expect(summary?.archived).toBe(true)
    // The frozen tag is exactly the immutable render of that text.
    expect(compaction.currentEngine.renderImmutableSummaries('index-session'))
      .toContain(renderTurnSummaryTag(1, 'auth middleware refactor; changed src/auth.ts and src/token.ts'))
  })

  it('falls back silently to the deterministic extractor when the model omitted <turn_index>', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 200 }, 'fallback-session')
    const { ctx } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, harness.agent, 1, {
      userText: 'debug the flaky login test',
      tools: [{ name: 'grep', callId: 'call-grep', arguments: '{"pattern":"login"}', output: 'login.spec.ts:10' }],
      reply: 'Fixed the race condition in login.spec.ts setup.',
    })
    await simulateTurn(ctx, harness.agent, 2, { reply: 'ok <turn_index>second</turn_index>' })
    const summary = compaction.currentEngine.summaryOf('fallback-session', 1)
    expect(summary?.source).toBe('fallback')
    expect(summary?.text).toContain('Topic: debug the flaky login test')
    expect(summary?.text).toContain('Tools: grep')
    expect(summary?.text).toContain('Outcome:')
    // The index chain is not broken: the fallback summary is the immutable Tier-2 entry.
    expect(compaction.currentEngine.renderImmutableSummaries('fallback-session')).toContain('<turn_summary turn="1">')
    expect(compaction.currentEngine.archivedTurns('fallback-session')).toEqual([1])
  })

  it('hard-truncates an over-long model <turn_index> at indexMaxChars', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 32 }, 'truncate-session')
    const { ctx } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const longIndex = 'very long model index '.repeat(20)
    await simulateTurn(ctx, harness.agent, 1, { reply: `done <turn_index>${longIndex}</turn_index>` })
    await simulateTurn(ctx, harness.agent, 2, { reply: 'next <turn_index>next</turn_index>' })
    const summary = compaction.currentEngine.summaryOf('truncate-session', 1)
    expect(summary?.archived).toBe(true)
    expect(summary?.source).toBe('model')
    expect(Array.from(summary?.text ?? '').length).toBe(32)
    expect(summary?.chars).toBe(32)
    expect(longIndex.startsWith(summary?.text ?? '')).toBe(true)
  })

  it('hotWindowTurns controls exactly when auto-archival triggers and the two modes differ on the same trace', async () => {
    const trace = (turns: number) => Array.from({ length: turns }, (_, index) => ({
      userText: `request ${index + 1}`,
      reply: `r${index + 1} <turn_index>summary ${index + 1}</turn_index>`,
    }))

    // freeze mode, hotWindowTurns=3 -> capacity 2n = 6: no archive through turn 5;
    // turn 6 freezes turns 1-3 in one batch and leaves 4-6 hot.
    const freeze = await boot({ mode: 'freeze', hotWindowTurns: 3, indexMaxChars: 160 }, 'freeze-mode')
    const freezeEngine = (freeze.ctx.compaction as IndexContextCompactionEngine).currentEngine
    for (let turn = 1; turn <= 5; turn += 1) {
      await simulateTurn(freeze.ctx, freeze.agent, turn, trace(5)[turn - 1] as never)
      expect(freezeEngine.archivedTurns('freeze-mode')).toEqual([])
    }
    await simulateTurn(freeze.ctx, freeze.agent, 6, trace(6)[5] as never)
    expect(freezeEngine.archivedTurns('freeze-mode')).toEqual([1, 2, 3])
    expect(freezeEngine.hotTurns('freeze-mode')).toEqual([4, 5, 6])

    // rolling mode, hotWindowTurns=3: turn 4 archives only turn 1 (one-at-a-time sliding).
    const rolling = await boot({ mode: 'rolling', hotWindowTurns: 3, indexMaxChars: 160 }, 'rolling-mode')
    const rollingEngine = (rolling.ctx.compaction as IndexContextCompactionEngine).currentEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(rolling.ctx, rolling.agent, turn, trace(3)[turn - 1] as never)
      expect(rollingEngine.archivedTurns('rolling-mode')).toEqual([])
    }
    await simulateTurn(rolling.ctx, rolling.agent, 4, trace(4)[3] as never)
    expect(rollingEngine.archivedTurns('rolling-mode')).toEqual([1])
    expect(rollingEngine.hotTurns('rolling-mode')).toEqual([2, 3, 4])
  })
})

describe('turn_index projection: plugin-owned @messageProjection', () => {
  it('strips tags from every tagged assistant message and preserves message identity', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'projection-session')
    const { ctx, session } = harness
    beginTurn(session, 1)
    appendUserMessage(session, 'first')
    finishTurn(session, 1, 1, 'answer one <turn_index>index one</turn_index>')
    beginTurn(session, 2)
    appendUserMessage(session, 'second')
    finishTurn(session, 2, 1, 'plain answer two without tags')
    beginTurn(session, 3)
    appendUserMessage(session, 'third')
    finishTurn(session, 3, 1, 'answer three <turn_index>index three</turn_index>')
    await new Promise(resolve => setTimeout(resolve, 10))

    const messages = session.deriveMessages()
    const assistantTexts = messages
      .filter(message => message.role === 'assistant')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(assistantTexts).toEqual(['answer one', 'plain answer two without tags', 'answer three'])
    // Message identities and count are unchanged by the projection.
    const eventAssistantSeqs = session.snapshotEvents()
      .filter(event => event.type === 'assistant/message')
      .map(event => event.seq)
    for (const seq of eventAssistantSeqs) {
      const event = session.eventAt(seq)
      const derived = session.deriveEventMessage(event as never)
      expect(derived?.id).toBe(event?.type === 'assistant/message' ? event.data.message.id : undefined)
      expect(derived?.content.map(block => block.type === 'text' ? block.text : '').join('')).not.toContain('<turn_index>')
    }
    // The raw log is untouched: all three original assistant texts still contain their tags.
    const rawTexts = session.snapshotEvents()
      .filter(event => event.type === 'assistant/message')
      .map(event => event.type === 'assistant/message'
        ? event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        : '')
    expect(rawTexts.filter(text => text.includes('<turn_index>'))).toHaveLength(2)
    void ctx
  })
})

describe('plugin model tools: only open_library and get_turn_raw', () => {
  it('registers no archive reader and keeps get_turn_raw argument and not-found contracts', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'tool-contract-session')
    const { ctx, agent } = harness
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['get_turn_raw', 'open_library'])
    expect(ctx.tools.get('read_archived_output')).toBeUndefined()

    const badArgs = await executeTool(ctx, agent, 'get_turn_raw', {}, 'call-bad-args')
    expect(badArgs.isError).toBe(true)

    const notFound = await executeTool(ctx, agent, 'get_turn_raw', { turn_id: 999 }, 'call-not-found')
    expect(notFound.isError).toBe(false)
    expect(notFound.text).toContain('does not exist')
  })

  it('leaves standalone non-native calls untouched because there is no agent session', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 512 }, 'no-agent-session')
    const { ctx } = harness
    ctx.tools.register({
      name: 'big_standalone',
      description: 'big output',
      parameters: { type: 'object', properties: {}, additionalProperties: true } as never,
      output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'X'.repeat(5000),
    } as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    const result = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'standalone-1' as never, name: 'big_standalone', arguments: '{}' }],
      signal: new AbortController().signal,
    })
    const text = result.results[0]?.result.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(text).toBe('X'.repeat(5000))
    expect(text).not.toContain('[tool output spilled:')
  })
})
