/**
 * Model-authored turn indexing, plugin-level hard truncation, fallback
 * extractor, `<turn_index>` projection stripping, and the tool-output
 * truncation + pagination contract at the plugin level.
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
  executeToolStep,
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

describe('tool output truncation + read_archived_output at plugin level', () => {
  it('auto-truncates a >2 KiB tool result, records archive metadata, and serves paged reads', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'intercept-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    // Register a tool whose UTF-8 output is just below and just above 2048 bytes.
    ctx.tools.register({
      name: 'emit_bytes',
      description: 'Emits a payload of a requested byte size',
      parameters: { type: 'object', properties: { bytes: { type: 'integer', required: true } }, additionalProperties: false } as never,
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
      },
      execute: async (args: unknown) => {
        const bytes = Number((args as { bytes?: number }).bytes ?? 0)
        if (bytes === 2048) return 'q'.repeat(bytes)
        // ASCII only. Each full line is 44 chars ("NNN:" + 40 letters); joined by '\n'
        // n full lines occupy 45*n - 1 bytes.
        const line = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'
        const fullLines = Math.floor((bytes + 1) / 45)
        const lines = Array.from({ length: fullLines }, (_, i) => `${String(i + 1).padStart(3, '0')}:${line}`)
        let text = lines.join('\n')
        const remaining = bytes - text.length
        if (remaining > 0) text += '\n' + 'x'.repeat(remaining - 1)
        return text
      },
    } as never)
    await new Promise(resolve => setTimeout(resolve, 10))

    // Exactly 2048 bytes: NOT archived (threshold is strictly greater than).
    const atLimit = await executeTool(ctx, agent, 'emit_bytes', { bytes: 2048 }, 'call-at-limit')
    expect(atLimit.isError).toBe(false)
    expect(Buffer.byteLength(atLimit.text, 'utf8')).toBe(2048)
    expect(atLimit.text).not.toContain('[tool output archived')

    // Exactly 3000 bytes (66 full lines + one partial 67th line): archived.
    const overLimit = await executeTool(ctx, agent, 'emit_bytes', { bytes: 3000 }, 'call-over-limit')
    expect(overLimit.isError).toBe(false)
    expect(overLimit.text).toContain('[tool output archived: tool=emit_bytes;')
    expect(overLimit.text).toMatch(/archive_id=arc_[a-f0-9]{12}_[a-f0-9]{6}/)
    expect(overLimit.text).toMatch(/bytes=3000/)
    const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(overLimit.text)?.[1] as string
    expect(overLimit.text.length).toBeLessThan(2048)

    // Engine recorded the archive and the raw full payload is on disk.
    const record = compaction.currentEngine.archive
    const meta = await record.readMeta(archiveId)
    expect(meta?.bytes).toBe(3000)
    expect(meta?.toolName).toBe('emit_bytes')
    expect(meta?.sessionId).toBe('intercept-session')

    // read_archived_output pagination: default limit 80, clamped max 300, optional keyword.
    const page = await executeTool(ctx, agent, 'read_archived_output', { archive_id: archiveId, offset: 2, limit: 3 }, 'call-page')
    expect(page.isError).toBe(false)
    expect(page.text).toContain('Lines 2-4 of 67')
    expect(page.text).toContain('002:abcdefghijklmnopqrstuvwxyz0123456789ABCD')
    expect(page.text).toContain('offset=5')

    // A too-large model-supplied limit is clamped to 300 lines, keeping one read bounded.
    const clamped = await executeTool(ctx, agent, 'read_archived_output', { archive_id: archiveId, offset: 1, limit: 99999 }, 'call-clamped')
    expect(clamped.isError).toBe(false)
    expect(clamped.text).toContain('Lines 1-67 of 67')
    expect(clamped.text).toContain('End of archive.')
    expect(clamped.text.length).toBeLessThan(6000)

    // Keyword filter returns matching lines with original line numbers.
    const keyword = await executeTool(ctx, agent, 'read_archived_output', { archive_id: archiveId, keyword: '010:abcdef' }, 'call-kw')
    expect(keyword.text).toContain('Keyword "010:abcdef" matches')
    expect(keyword.text).toContain('10: 010:abcdef')

    // Unknown archive id returns an explicit not-found message (no hallucinated content).
    const missing = await executeTool(ctx, agent, 'read_archived_output', { archive_id: 'arc_111111111111_222222' }, 'call-missing')
    expect(missing.isError).toBe(false)
    expect(missing.text).toContain('was not found')

    // Invalid arguments are rejected by the tool schema (turn_id missing for get_turn_raw).
    const badArgs = await executeTool(ctx, agent, 'get_turn_raw', {}, 'call-bad-args')
    expect(badArgs.isError).toBe(true)

    // get_turn_raw for a non-existent turn returns found:false with guidance.
    const notFound = await executeTool(ctx, agent, 'get_turn_raw', { turn_id: 999 }, 'call-not-found')
    expect(notFound.isError).toBe(false)
    expect(notFound.text).toContain('does not exist')

    void session
  })

  it('tool interceptor needs an agent: standalone calls are untouched', async () => {
    const harness = await boot({}, 'no-agent-session')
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
    expect(text).not.toContain('[tool output archived')
  })
})
