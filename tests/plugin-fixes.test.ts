/**
 * Regression tests for the DSH plugin audit fixes: replacement-event
 * filtering, partial-turn completion, hydration/persistence, compaction
 * restore/region behavior, cross-session archive scoping, config bounds, and
 * historical projection strip backfill.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as plugin from '../src/index.js'
import { sessionArchiveSegment } from '../src/core/archive.js'
import { IndexContextCompactionEngine, normalizeSessionEvents } from '../src/plugin/compaction.js'
import { Config as ConfigSchema } from '../src/plugin/config.js'
import {
  appendTurn,
  appendUserMessage,
  beginTurn,
  derivedText,
  executeTool,
  finishTurn,
  mountHarness,
  runPreStep,
  runRequestError,
  simulateTurn,
  type PluginTestHarness,
  type TestAgent,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []
const detachers: (() => void)[] = []

afterEach(async () => {
  while (detachers.length > 0) detachers.pop()?.()
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

async function addSession(harness: PluginTestHarness, sessionId: string): Promise<{ session: PluginTestHarness['session']; agent: TestAgent }> {
  const data = await harness.ctx.sessionData.create(SessionId(sessionId), { createdAt: 1 }, {})
  const session = harness.ctx.sessions.prepare(data, { mode: 'create' })
  const detach = harness.ctx.sessions.enter(session)
  detachers.push(detach)
  harness.ctx.sessions.announce(session)
  const agent: TestAgent = {
    id: String(session.id),
    session,
    options: harness.agent.options,
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => task(new AbortController().signal),
  }
  return { session, agent }
}

describe('plugin fixes: replacement events and partial completion', () => {
  it('does not ingest folded surface replacements into live turns or rebuilt records', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'replacement-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, {
      userText: 'request one',
      tools: [{ name: 'get_turn_raw', callId: 'call-fold-1', arguments: '{"turn_id":1}', output: 'full raw result' }],
      reply: 'one <turn_index>one</turn_index>',
    })
    // Turn 2 pre-step folds turn 1's transient get_turn_raw result with a
    // surface replacement while turn 2's builder is open.
    await simulateTurn(ctx, agent, 2, { userText: 'request two', reply: 'two <turn_index>two</turn_index>' })

    const rawLog = session.snapshotEvents()
    const normalized = normalizeSessionEvents(rawLog)
    const rawToolResults = rawLog.filter(event => event.type === 'tool/result')
    const normalizedTurnOne = normalized.filter(event => event.type === 'tool/result' && event.turn === 1)
    expect(rawToolResults.length).toBeGreaterThan(normalizedTurnOne.length)
    expect(normalizedTurnOne).toHaveLength(1)

    const rawTurn2 = compaction.currentEngine.getTurnRaw('replacement-session', 2, { offset: 1, limit: 100 })?.text ?? ''
    expect(rawTurn2).not.toContain('ephemeral read folded')
    expect(rawTurn2).not.toContain('call-fold-1')
    expect(rawTurn2).toContain('request two')
  })

  it('merges post-retry content into the partial interrupted turn record', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'partial-complete')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>one</turn_index>' })
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'interrupted request 2')
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'PARTIAL ANSWER BEFORE OVERFLOW' }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.isPartialTurn('partial-complete', 2)).toBe(true)
    expect(compaction.currentEngine.summaryOf('partial-complete', 2)?.text).toContain('(turn was interrupted before it finished)')

    // The retry finishes the same turn.
    finishTurn(session, 2, 2, 'FINAL ANSWER AFTER RETRY <turn_index>completed outcome</turn_index>')

    const raw = compaction.currentEngine.getTurnRaw('partial-complete', 2, { offset: 1, limit: 100 })?.text ?? ''
    expect(raw).toContain('PARTIAL ANSWER BEFORE OVERFLOW')
    expect(raw).toContain('FINAL ANSWER AFTER RETRY')
    expect(compaction.currentEngine.isPartialTurn('partial-complete', 2)).toBe(false)
  })
})

describe('plugin fixes: hydration, eviction, and compaction recovery', () => {
  it('restores an evicted session before ingesting its open turn completion', async () => {
    const harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 10, maxSessions: 1, indexMaxChars: 120 }, { sessionId: 'evict-a' })
    harnesses.push(harness)
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'a1 <turn_index>a1</turn_index>' })
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'a2 request')

    const other = await addSession(harness, 'evict-b')
    appendTurn(other.session, 1, { reply: 'b1 <turn_index>b1</turn_index>' })
    expect(compaction.currentEngine.hasSession('evict-a')).toBe(false)

    finishTurn(session, 2, 1, 'a2 answer <turn_index>a2</turn_index>')
    // A pre-step awaits the ordered session queue before reading state.
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)

    expect(compaction.currentEngine.ledgerSize('evict-a')).toBe(2)
    expect(compaction.currentEngine.hasRawTurn('evict-a', 1)).toBe(true)
    expect(compaction.currentEngine.getTurnRaw('evict-a', 1, { offset: 1, limit: 100 })?.text).toContain('a1')
    expect(compaction.currentEngine.getTurnRaw('evict-a', 2, { offset: 1, limit: 100 })?.text).toContain('a2 answer')
  })

  it('recovers a turn that ended after the plugin was reloaded mid-turn', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'midturn-reload')
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'midturn request')
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'partial before reload' }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    await harness.updateConfig({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 })
    finishTurn(session, 1, 2, 'answer after reload <turn_index>recovered</turn_index>')
    await new Promise(resolve => setTimeout(resolve, 30))

    const compaction = ctx.compaction as IndexContextCompactionEngine
    const raw = compaction.currentEngine.getTurnRaw('midturn-reload', 1, { offset: 1, limit: 100 })?.text ?? ''
    expect(raw).toContain('midturn request')
    expect(raw).toContain('answer after reload')
  })

  it('restores and persists state when /compact runs before any pre-step', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'reload-compact')
    const { ctx, session, agent } = harness
    const before = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>two</turn_index>' })
    before.currentEngine.readBack('reload-compact', 1)

    await harness.updateConfig({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
    const after = ctx.compaction as IndexContextCompactionEngine
    expect(after).not.toBe(before)
    expect(after.currentEngine.hasSession('reload-compact')).toBe(false)

    const result = await after.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(after.currentEngine.libraries('reload-compact')[0]).toMatchObject({ libraryId: 'lib_1-2' })
    expect(after.currentEngine.recallCount('reload-compact', 1)).toBe(1)

    const snapshotPath = join(
      process.env.DSH_HOME as string,
      'plugins',
      'index-context',
      'archive',
      sessionArchiveSegment('reload-compact'),
      'index-session.json',
    )
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      libraries?: { libraryId?: string }[]
      recall?: { turnId: number; count: number }[]
    }
    expect(snapshot.libraries?.[0]?.libraryId).toBe('lib_1-2')
    expect(snapshot.recall?.find(item => item.turnId === 1)?.count).toBe(1)
  })

  it('restores lazy state and adopts turns before compactRegion', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'reload-region')
    const { ctx, session, agent } = harness
    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `region request ${turn}`, reply: `r${turn} <turn_index>region summary ${turn}</turn_index>` })
    }
    await harness.updateConfig({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
    const after = ctx.compaction as IndexContextCompactionEngine
    expect(after.currentEngine.hasSession('reload-region')).toBe(false)

    beginTurn(session, 5)
    const nodes = [...session.surface.nodes].filter(seq => seq > 1)
    const result = await after.compactRegion(nodes[0] as never, nodes[nodes.length - 1] as never, { session, options: agent.options } as never)
    const text = result.summary.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('<turn_summary turn="4">')
    expect(after.currentEngine.archivedTurns('reload-region')).toEqual([1, 2, 3, 4])
  })

  it('does not duplicate a library block or leave pending markers on a partial compactRegion', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'region-partial')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `base request ${turn}`, reply: `r${turn} <turn_index>base summary ${turn}</turn_index>` })
    }
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).not.toBeNull()
    expect(compaction.currentEngine.libraries('region-partial').map(item => item.libraryId)).toEqual(['lib_1-3'])

    await simulateTurn(ctx, agent, 4, { userText: 'later request 4', reply: 'r4 <turn_index>later summary 4</turn_index>' })
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    const nodes = [...session.surface.nodes]
    const checkpointSeq = nodes.find((seq) => {
      const event = session.eventAt(seq)
      return event?.type === 'user/message' && String((event.data.source as { kind?: string }).kind) === 'compact-checkpoint'
    }) as number
    const later = nodes.filter(seq => seq > checkpointSeq)
    const result = await compaction.compactRegion(later[0] as never, later[later.length - 1] as never, { session, options: agent.options } as never)
    const text = result.summary.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('<turn_summary turn="4">')
    expect(text).not.toContain('<library_index>')
    expect(compaction.hasPending('region-partial')).toBe(false)
    // The earlier library checkpoint remains untouched and openable.
    expect(derivedText(session)).toContain('lib_1-3 · turns 1-3')
    expect(compaction.currentEngine.openLibrary('region-partial', { libraryId: 'lib_1-3' }).text).toContain('Library lib_1-3')
  })

  it('backfills strip records for historical tagged assistant messages on reload', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'projection-backfill')
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'historical question')
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'historical answer <turn_index>historical index</turn_index>' }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    // No turn/end yet, so no live strip record exists. Reloading the plugin
    // scans the existing log and writes the missing strip record.
    await harness.updateConfig({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(derivedText(session)).toContain('historical answer')
    expect(derivedText(session)).not.toContain('<turn_index>')
  })
})

describe('plugin fixes: scoping, config bounds, and archive failure fallback', () => {
  it('denies cross-session read_archived_output', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10 }, 'scope-a')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const decision = await compaction.currentEngine.ingestToolOutput('scope-a', {
      toolName: 'bash',
      callId: 'call-secret',
      text: 'secret payload '.repeat(400),
    })
    const archiveId = decision.archive?.archiveId as string
    expect((await executeTool(ctx, agent, 'read_archived_output', { archive_id: archiveId })).text).toContain('secret payload')
    const other = await addSession(harness, 'scope-b')
    const foreign = await executeTool(ctx, other.agent, 'read_archived_output', { archive_id: archiveId })
    expect(foreign.isError).toBe(false)
    expect(foreign.text).toContain('was not found')
    expect(foreign.text).not.toContain('secret payload')
  })

  it('Config rejects numeric values above the core bounds', () => {
    expect(() => ConfigSchema({ hotWindowTurns: 10001 })).toThrow()
    expect(() => ConfigSchema({ indexMaxChars: 100001 })).toThrow()
    expect(() => ConfigSchema({ maxSessions: 100001 })).toThrow()
    expect(() => ConfigSchema({ hotWindowTurns: 10000, indexMaxChars: 100000, maxSessions: 100000 })).not.toThrow()
  })

  it('returns the original tool output when disk archiving fails', async () => {
    const harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 5 }, {
      sessionId: 'archive-fail',
      registerTools: (toolCtx) => {
        toolCtx.tools.register({
          name: 'emit_bytes',
          description: 'Emits a payload of a requested byte size',
          parameters: { type: 'object', properties: { bytes: { type: 'integer', required: true } }, additionalProperties: false } as never,
          output: {
            schema: { type: 'string' },
            render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
          },
          execute: async (args: unknown) => 'z'.repeat(Number((args as { bytes?: number }).bytes ?? 0)),
        } as never)
      },
    })
    harnesses.push(harness)
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const archive = compaction.currentEngine.archive as unknown as { archive: (input: unknown) => Promise<unknown> }
    archive.archive = async () => { throw new Error('disk full') }
    await new Promise(resolve => setTimeout(resolve, 10))
    const result = await executeTool(ctx, agent, 'emit_bytes', { bytes: 3000 }, 'call-archive-fail')
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.text, 'utf8')).toBeGreaterThanOrEqual(3000)
    expect(result.text).not.toContain('[tool output archived')
  })
})
