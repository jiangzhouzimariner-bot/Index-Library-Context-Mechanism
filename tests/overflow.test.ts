/**
 * Overflow / compaction ("撞线兜底") tests.
 *
 * v1.0.0 rule: there is no percentage-based proactive pressure trigger. The
 * only background work is the freeze-window rotation (`2n`). A collision —
 * a provider context-window overflow or an explicit `/compact` — does:
 *
 * 1. adopt every turn still present in the log (including an interrupted one);
 * 2. pack every earlier Tier-1 summary, plus any existing Tier-2 library, into
 *    ONE new Tier-2 library (libraries merge sideways, there is no parent directory);
 * 3. keep the interrupted open turn's Tier-1 summary resident in the checkpoint;
 * 4. turn earlier hot turns into Tier-1 summaries and fold them into the library.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  appendUserMessage,
  beginTurn,
  derivedText,
  executeToolStep,
  finishTurn,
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

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

/** Build a long assistant reply that is mostly noise + a model-authored index tag. */
function longReply(turn: number): string {
  return `analysis ${turn}: ${'lorem ipsum dolor sit amet '.repeat(120)} <turn_index>turn ${turn} condensed outcome</turn_index>`
}

describe('overflow: request-error collision packs earlier turns into one library', () => {
  it('archives every hot turn at once, collapses the surface, and returns retry', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'overflow-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    // Six hot turns, none archived yet (hotWindowTurns=10).
    for (let turn = 1; turn <= 6; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `request ${turn} ${'x'.repeat(400)}`, reply: longReply(turn) })
    }
    expect(compaction.currentEngine.hotTurns('overflow-session')).toEqual([1, 2, 3, 4, 5, 6])
    expect(compaction.currentEngine.archivedTurns('overflow-session')).toEqual([])
    const beforeText = derivedText(session)
    const beforeChars = beforeText.length
    const beforeMessages = session.deriveMessages().length
    expect(beforeChars).toBeGreaterThan(20_000)

    // Turn 7 starts; provider reports a context overflow.
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    const action = await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')
    expect(action).toEqual({ kind: 'retry' })

    // One-shot: the entire hot window (turns 1-6) is archived at once.
    expect(compaction.currentEngine.archivedTurns('overflow-session')).toEqual([1, 2, 3, 4, 5, 6])
    expect(compaction.currentEngine.hotTurns('overflow-session')).toEqual([])
    expect(compaction.hasPending('overflow-session')).toBe(false)

    // Every Tier-1 summary was packed into ONE Tier-2 library.
    const libraries = compaction.currentEngine.libraries('overflow-session')
    expect(libraries).toHaveLength(1)
    expect(libraries[0]?.libraryId).toBe('lib_1-6')
    expect(libraries[0]?.from).toBe(1)
    expect(libraries[0]?.to).toBe(6)
    expect(libraries[0]?.turnIds).toEqual([1, 2, 3, 4, 5, 6])

    // The model-visible surface is a single compact checkpoint + the open turn boundary.
    const afterMessages = session.deriveMessages()
    expect(afterMessages.length).toBeLessThan(beforeMessages)
    expect(afterMessages[0]?.role).toBe('user')
    const checkpointText = afterMessages[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(checkpointText).toContain('<index_context_checkpoint>')
    expect(checkpointText).toContain('<library_index>')
    expect(checkpointText).toContain('lib_1-6 · turns 1-6 ·')
    // The folded Tier-1 tags left the prefix.
    expect(checkpointText).not.toContain('<turn_summary turn="1">')

    const afterText = derivedText(session)
    expect(afterText.length).toBeLessThan(beforeChars / 5)

    // Cold ledger is zero-loss: every raw turn is still retrievable in full.
    for (let turn = 1; turn <= 6; turn += 1) {
      expect(compaction.currentEngine.hasRawTurn('overflow-session', turn)).toBe(true)
      const raw = compaction.currentEngine.getTurnRaw('overflow-session', turn, { offset: 1, limit: 1000 })
      expect(raw?.text).toContain(`request ${turn}`)
      expect(raw?.text).toContain(`analysis ${turn}:`)
      expect(raw?.text).toContain('lorem ipsum dolor sit amet')
    }
  })

  it('repeated collisions merge libraries sideways; a drained pending set is a no-op', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'overflow-repeat')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    const reply = (turn: number) => `r${turn} ${'noise '.repeat(80)} <turn_index>outcome ${turn}</turn_index>`
    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn} ${'y'.repeat(300)}`, reply: reply(turn) })
    }
    // Trigger 1: archives turns 1-4 and packs them into lib_1-4.
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.archivedTurns('overflow-repeat')).toEqual([1, 2, 3, 4])
    expect(compaction.currentEngine.libraries('overflow-repeat').map(item => item.libraryId)).toEqual(['lib_1-4'])
    const surfaceAfterFirst = [...session.surface.nodes]
    const sizesAfterFirst = derivedText(session).length

    // Trigger 2 immediately after: nothing new to archive, no new checkpoint node.
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toBeUndefined()
    expect([...session.surface.nodes]).toEqual(surfaceAfterFirst)
    expect(derivedText(session).length).toBe(sizesAfterFirst)

    // More turns arrive (5, 6), then overflow again: only turns 5-6 are new.
    finishTurn(session, 5, 1, reply(5))
    await simulateTurn(ctx, agent, 6, { userText: `q 6 ${'y'.repeat(300)}`, reply: reply(6) })
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.archivedTurns('overflow-repeat')).toEqual([1, 2, 3, 4, 5, 6])
    expect(compaction.currentEngine.hotTurns('overflow-repeat')).toEqual([])

    // Libraries merge sideways into ONE library covering turns 1-6.
    const libraries = compaction.currentEngine.libraries('overflow-repeat')
    expect(libraries).toHaveLength(1)
    expect(libraries[0]?.libraryId).toBe('lib_1-6')
    expect(libraries[0]?.turnIds).toEqual([1, 2, 3, 4, 5, 6])

    // The collision replaces the whole archived prefix with ONE merged
    // checkpoint: the stale lib_1-4 node is folded away, so the surface holds
    // exactly one checkpoint node carrying the merged lib_1-6.
    const nodes = [...session.surface.nodes]
    const checkpointNode = nodes
      .map(seq => session.eventAt(seq))
      .find(event => event?.type === 'user/message')
    expect(checkpointNode?.type).toBe('user/message')
    const mergedText = checkpointNode?.type === 'user/message'
      ? checkpointNode.data.content.map(block => block.type === 'text' ? block.text : '').join('')
      : ''
    expect(mergedText).toContain('lib_1-6 · turns 1-6 ·')
    expect(mergedText).not.toContain('lib_1-4')
    const checkpointNodes = nodes
      .map(seq => session.eventAt(seq))
      .filter(event => event?.type === 'user/message' && String((event.data.source as { kind?: string }).kind) === 'compact-checkpoint')
    expect(checkpointNodes).toHaveLength(1)

    // Zero-loss across both triggers: all six raw turns are still in the cold ledger.
    for (let turn = 1; turn <= 6; turn += 1) {
      expect(compaction.currentEngine.hasRawTurn('overflow-repeat', turn)).toBe(true)
    }
    expect(compaction.currentEngine.ledgerSize('overflow-repeat')).toBe(6)
  })

  it('ignores request errors that are not context-window overflows', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10 }, 'overflow-other')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>one</turn_index>' })
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    expect(await runRequestError(ctx, agent, 'RATE_LIMITED')).toBeUndefined()
    expect(compaction.currentEngine.archivedTurns('overflow-other')).toEqual([])
    expect(compaction.currentEngine.hotTurns('overflow-other')).toEqual([1])
  })
})

describe('overflow: manual /compact via compactNow', () => {
  it('packs the hot window into one library under runMaintenance and returns a CompactionResult', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'manual-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 5; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `manual request ${turn} ${'z'.repeat(2000)}`,
        reply: `r${turn} ${'noise '.repeat(100)} <turn_index>manual summary ${turn}</turn_index>`,
      })
    }
    expect(compaction.currentEngine.hotTurns('manual-session')).toEqual([1, 2, 3, 4, 5])
    const before = derivedText(session).length

    // Idle-agent manual compaction (the real signature with signal + optional command id).
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(result?.summarySeq).toBeGreaterThan(result?.startSeq ?? -1)
    expect(result?.endSeq).toBeGreaterThan(result?.summarySeq ?? -1)
    expect(result?.shadowedSeqs.length).toBeGreaterThan(0)
    expect(result?.shadowedTokenCount).toBeGreaterThan(0)
    const summaryText = result?.summary.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(summaryText).toContain('<library_index>')
    expect(summaryText).toContain('lib_1-5 · turns 1-5 ·')

    // The hot window is empty; the surface collapsed.
    expect(compaction.currentEngine.hotTurns('manual-session')).toEqual([])
    expect(compaction.currentEngine.libraries('manual-session')).toHaveLength(1)
    expect(derivedText(session).length).toBeLessThan(before / 2)

    // Durable protocol events exist in the append-only log, in order.
    const types = session.snapshotEvents().map(event => String(event.type))
    const startIdx = types.lastIndexOf('compaction/start')
    const summaryIdx = types.lastIndexOf('compaction/summary')
    const endIdx = types.lastIndexOf('compaction/end')
    expect(startIdx).toBeGreaterThan(-1)
    expect(summaryIdx).toBeGreaterThan(startIdx)
    expect(endIdx).toBeGreaterThan(summaryIdx)
    // Immediately after compaction/end there is nothing left to compact.
    const again = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(again).toBeNull()

    // All five raw turns survive in the cold ledger.
    expect(compaction.currentEngine.ledgerSize('manual-session')).toBe(5)
  })

  it('compactNow rejects as busy when runMaintenance throws and returns null when nothing is hot', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10 }, 'manual-busy')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    // Empty hot window: returns null.
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).toBeNull()
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>one</turn_index>' })
    const busyAgent = {
      session,
      options: agent.options,
      runMaintenance: () => { throw new Error('agent is busy') },
    }
    await expect(compaction.compactNow(busyAgent as never, new AbortController().signal)).rejects.toMatchObject({ code: 'busy' })
  })
})

describe('overflow: explicit region compaction', () => {
  it('compacts a validated inclusive span inside an open turn', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'region-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `region request ${turn}`, reply: `r${turn} <turn_index>region summary ${turn}</turn_index>` })
    }
    beginTurn(session, 5)
    const nodes = [...session.surface.nodes].filter(seq => seq > 1)
    expect(nodes.length).toBeGreaterThanOrEqual(4)
    const start = nodes[0] as never
    const end = nodes[nodes.length - 1] as never
    const result = await compaction.compactRegion(start, end, { session, options: agent.options } as never)
    expect(result.shadowedSeqs.length).toBe(nodes.length)
    expect(result.summary.map(block => block.type === 'text' ? block.text : '').join('')).toContain('<turn_summary turn="4">')
    expect(compaction.currentEngine.archivedTurns('region-session')).toEqual([1, 2, 3, 4])

    // Invalid spans throw explicit errors.
    await expect(compaction.compactRegion(999999 as never, 999999 as never, { session, options: agent.options } as never)).rejects.toThrow(/not found in surface/)
  })
})

describe('overflow: no proactive 80% pressure compaction', () => {
  it('a huge single turn at 80%+ pressure does not proactively pack the library or rewrite the prefix', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'pressure-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'tiny <turn_index>tiny</turn_index>' })
    const prefixBefore = compaction.currentEngine.renderCheckpoint('pressure-session')
    // A huge single reply (~200k chars) far exceeds any old pressure threshold,
    // yet the pre-step of the next turn must NOT compact.
    await simulateTurn(ctx, agent, 2, { userText: 'big', reply: `huge ${'w'.repeat(200_000)} <turn_index>huge turn two</turn_index>` })
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    expect(compaction.currentEngine.archivedTurns('pressure-session')).toEqual([])
    expect(compaction.currentEngine.hotTurns('pressure-session')).toEqual([1, 2])
    expect(compaction.currentEngine.libraries('pressure-session')).toEqual([])
    expect(compaction.currentEngine.renderCheckpoint('pressure-session')).toBe(prefixBefore)
    // Even compactIfNeeded('pressure') is a no-op: only a real overflow compacts.
    const result = await compaction.compactIfNeeded({ session, options: agent.options } as never, 'pressure', new AbortController().signal)
    expect(result).toBeNull()
    expect(compaction.currentEngine.archivedTurns('pressure-session')).toEqual([])
  })
})

describe('overflow: executeToolStep helper sanity (used above)', () => {
  it('a tool step inside an open turn is balanced for compaction', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10 }, 'balanced-session')
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'run tool')
    const outcome = await executeToolStep(ctx, agent, 1, 1, 'call-1', 'read_archived_output', { archive_id: 'arc_000000000000_000000' })
    expect(outcome.isError).toBe(false)
    finishTurn(session, 1, 2, 'done <turn_index>tool call done</turn_index>')
    expect(session.surface.nodes.length).toBeGreaterThan(0)
  })
})

describe('overflow: a turn still in the context is always indexed first', () => {
  /**
   * An interrupted turn has no `turn/end`, so the live ingestion listener never
   * produced a record for it. Its messages are still injected into the context,
   * which means the archive pass has to recover it before the surface span is
   * replaced — otherwise a checkpoint silently destroys it.
   */
  it('archives an interrupted open turn instead of dropping it', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'interrupted-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `closed request ${turn} ${'c'.repeat(200)}`,
        reply: `r${turn} <turn_index>closed summary ${turn}</turn_index>`,
      })
    }
    expect(compaction.currentEngine.hotTurns('interrupted-session')).toEqual([1, 2, 3])

    // Turn 4 starts, receives real content, and is interrupted before turn/end.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    appendUserMessage(session, `INTERRUPTED request 4 ${'i'.repeat(3000)}`)
    session.append('assistant/message', {
      turn: 4,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `partial answer 4 ${'p'.repeat(2000)}` }],
        source: { kind: 'assistant' },
        id: '44444444-4444-4444-8444-444444444444',
      },
      stream: [],
    } as never, { surfaceOp: 'append' })

    // The live listener never saw a turn/end, so the turn is not in the ledger yet.
    expect(compaction.currentEngine.hasRawTurn('interrupted-session', 4)).toBe(false)
    expect(derivedText(session)).toContain('INTERRUPTED request 4')

    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    // It joined the archive with the rest of the window.
    expect(compaction.currentEngine.archivedTurns('interrupted-session')).toEqual([1, 2, 3, 4])
    expect(compaction.currentEngine.hotTurns('interrupted-session')).toEqual([])
    expect(compaction.currentEngine.hasRawTurn('interrupted-session', 4)).toBe(true)

    // Zero loss: the interrupted content is readable verbatim from the cold ledger.
    const raw = compaction.currentEngine.getTurnRaw('interrupted-session', 4, { offset: 1, limit: 1000 })
    expect(raw?.text).toContain('INTERRUPTED request 4')
    expect(raw?.text).toContain('partial answer 4')
    expect(raw?.text).toContain('i'.repeat(3000))

    // Earlier turns go into the library; the interrupted turn's summary stays resident.
    const libraries = compaction.currentEngine.libraries('interrupted-session')
    expect(libraries).toHaveLength(1)
    expect(libraries[0]?.libraryId).toBe('lib_1-3')
    expect(libraries[0]?.turnIds).toEqual([1, 2, 3])
    const text = derivedText(session)
    expect(text).toContain('lib_1-3 · turns 1-3')
    expect(text).not.toContain('lib_1-4')
    expect(text).toContain('<turn_summary turn="4">')
    expect(text).toContain('(turn was interrupted before it finished)')
    expect(text).not.toContain('<turn_summary turn="1">')
    expect(text).not.toContain('i'.repeat(3000))
    expect(text).not.toContain('p'.repeat(2000))
    expect(text.length).toBeLessThan(5_000)
    // The resident summary is not a library member; its raw record stays pageable.
    const opened = compaction.currentEngine.openLibrary('interrupted-session', { libraryId: 'lib_1-3' })
    expect([...opened.matchedTurnIds].sort((a, b) => a - b)).toEqual([1, 2, 3])
    const summary = compaction.currentEngine.summaryOf('interrupted-session', 4)
    expect(summary?.text).toContain('(turn was interrupted before it finished)')
  })

  it('marks a recovered interrupted summary so it is not read as a completed outcome', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'partial-mark-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first request', reply: 'done <turn_index>first summary</turn_index>' })
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'half finished request')
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'half an answer' }],
        source: { kind: 'assistant' },
        id: '22222222-2222-4222-8222-222222222222',
      },
      stream: [],
    } as never, { surfaceOp: 'append' })

    await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')

    const summary = compaction.currentEngine.summaryOf('partial-mark-session', 2)
    expect(summary).toBeDefined()
    expect(summary?.text).toContain('half finished request')
    expect(summary?.text).toContain('interrupted')
    // Turn 1 is folded into the library; the interrupted turn 2 stays resident.
    expect(derivedText(session)).toContain('lib_1-1 · turns 1-1')
    expect(derivedText(session)).toContain('<turn_summary turn="2">')
  })

  it('never lets a checkpoint message be ingested as user text', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 }, 'checkpoint-source-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const reply = (turn: number) => `r${turn} <turn_index>summary ${turn}</turn_index>`

    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn} ${'z'.repeat(300)}`, reply: reply(turn) })
    }
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')
    finishTurn(session, 4, 1, reply(4))
    await simulateTurn(ctx, agent, 5, { userText: `q 5 ${'z'.repeat(300)}`, reply: reply(5) })
    beginTurn(session, 6)
    await runPreStep(ctx, agent, 6)
    await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')

    // Turn 4 and 5 summaries must describe their own turns, not the checkpoint
    // that replaced turns 1-3 on the surface.
    for (const turn of [4, 5]) {
      const summary = compaction.currentEngine.summaryOf('checkpoint-source-session', turn)
      expect(summary?.text).toContain(`summary ${turn}`)
      expect(summary?.text).not.toContain('<index_context_checkpoint>')
      expect(summary?.text).not.toContain('<library_index>')
    }
  })

  it('does not archive a turn that opened but recorded nothing', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'empty-open-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn}`, reply: `r${turn} <turn_index>s${turn}</turn_index>` })
    }
    // Turn 4 opens and records nothing; it occupies no context.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    expect(compaction.currentEngine.archivedTurns('empty-open-session')).toEqual([1, 2, 3])
    expect(compaction.currentEngine.hasRawTurn('empty-open-session', 4)).toBe(false)
  })

  it('recovers a turn that ended before the plugin could ingest it', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'missed-turn-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { userText: 'first', reply: 'one <turn_index>s1</turn_index>' })
    await simulateTurn(ctx, agent, 2, { userText: 'second', reply: 'two <turn_index>s2</turn_index>' })

    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')
    // Everything on the surface is indexed, so nothing is silently dropped.
    for (const turn of [1, 2]) {
      expect(compaction.currentEngine.hasRawTurn('missed-turn-session', turn)).toBe(true)
    }
    expect(compaction.currentEngine.archivedTurns('missed-turn-session')).toEqual([1, 2])
  })
})

describe('overflow: weighted pack carries recall weights and folds every hot turn', () => {
  it('renders [库内回读权重: ...] from disk recall_count and packs old libraries sideways', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 140 }, 'weighted-pack')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `r${turn} <turn_index>summary ${turn}</turn_index>`,
      })
    }
    // First collision: turns 1-4 become lib_1-4.
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.libraries('weighted-pack').map(item => item.libraryId)).toEqual(['lib_1-4'])

    // Read turns 2 and 3 back while turn 5 is open.
    await executeToolStep(ctx, agent, 5, 1, 'call-r2', 'get_turn_raw', { turn_id: 2 })
    await executeToolStep(ctx, agent, 5, 2, 'call-r3', 'get_turn_raw', { turn_id: 3 })
    await executeToolStep(ctx, agent, 5, 3, 'call-r2b', 'get_turn_raw', { turn_id: 2 })
    finishTurn(session, 5, 4, 'r5 <turn_index>summary 5</turn_index>')
    await simulateTurn(ctx, agent, 6, { userText: 'request 6', reply: 'r6 <turn_index>summary 6</turn_index>' })

    // The pack prompt carries the mechanical weights from disk, most recalled first.
    const weights = compaction.currentEngine.renderPackWeights('weighted-pack')
    expect(weights.startsWith('[库内回读权重: ')).toBe(true)
    expect(weights).toContain('Turn 2 (被回读 2次)')
    expect(weights).toContain('Turn 3 (被回读 1次)')
    expect(weights.indexOf('Turn 2')).toBeLessThan(weights.indexOf('Turn 3'))

    // Second collision: the old lib_1-4 merges sideways with turns 5-6 into one library.
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    const libraries = compaction.currentEngine.libraries('weighted-pack')
    expect(libraries).toHaveLength(1)
    expect(libraries[0]?.libraryId).toBe('lib_1-6')
    expect(libraries[0]?.turnIds).toEqual([1, 2, 3, 4, 5, 6])
    expect(compaction.currentEngine.hotTurns('weighted-pack')).toEqual([])
    // Every hot turn became a Tier-1 summary; nothing is left only on the surface.
    expect(compaction.currentEngine.archivedTurns('weighted-pack')).toEqual([1, 2, 3, 4, 5, 6])
    // Zero loss: every raw turn is still readable.
    for (let turn = 1; turn <= 6; turn += 1) {
      const raw = compaction.currentEngine.getTurnRaw('weighted-pack', turn, { offset: 1, limit: 200 })
      expect(raw?.text).toContain(`[turn ${turn}]`)
    }
  })
})

describe('overflow: a folded Tier-1 summary never reappears as a standalone tag', () => {
  it('a second collision checkpoint carries only the merged library, not folded tags', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'folded-tag-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn} ${'y'.repeat(200)}`, reply: `r${turn} <turn_index>outcome ${turn}</turn_index>` })
    }
    // First collision: turns 1-4 freeze and pack into lib_1-4.
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    finishTurn(session, 5, 1, 'r5 <turn_index>outcome 5</turn_index>')
    await simulateTurn(ctx, agent, 6, { userText: 'q 6', reply: 'r6 <turn_index>outcome 6</turn_index>' })
    // Second collision: turns 5-6 join and old lib_1-4 merges sideways into lib_1-6.
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    const nodes = [...session.surface.nodes]
    const checkpointTexts = nodes
      .map(seq => session.eventAt(seq))
      .filter(event => event?.type === 'user/message')
      .map(event => event.type === 'user/message'
        ? event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
        : '')
      .filter(text => text.includes('<index_context_checkpoint>'))
    // The second collision folds the stale checkpoint away: the surface holds
    // exactly ONE merged checkpoint carrying lib_1-6 and no stale lib_1-4.
    expect(checkpointTexts).toHaveLength(1)
    expect(checkpointTexts[0]).toContain('lib_1-6 · turns 1-6 ·')
    expect(checkpointTexts[0]).not.toContain('<turn_summary')
    expect(checkpointTexts[0]).not.toContain('lib_1-4')
  })
})

describe('overflow: collision replaces stale checkpoint nodes and works without pending', () => {
  it('a collision folds every earlier checkpoint node into ONE merged checkpoint', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 2, indexMaxChars: 120 }, 'merge-nodes')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const reply = (t: number) => `done ${t} <turn_index>summary ${t}</turn_index>`

    // n=2 -> capacity 2n = 4: turn 4 freezes 1-2 (C1), turn 6 freezes 3-4 (C2).
    for (let turn = 1; turn <= 6; turn += 1) {
      beginTurn(session, turn)
      await runPreStep(ctx, agent, turn)
      finishTurn(session, turn, 1, reply(turn))
    }
    // Turn 7 pre-step projects the second freeze batch (C2).
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    const checkpointNodesBefore = [...session.surface.nodes]
      .map(seq => session.eventAt(seq))
      .filter(event => event?.type === 'user/message')
    expect(checkpointNodesBefore.length).toBe(2)

    // Collision on turn 7: every summary is packed into lib_1-6; old nodes are folded away.
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    const nodes = [...session.surface.nodes]
    const checkpoints = nodes
      .map(seq => session.eventAt(seq))
      .filter(event => event?.type === 'user/message')
    expect(checkpoints).toHaveLength(1)
    const text = checkpoints[0]?.type === 'user/message'
      ? checkpoints[0].data.content.map(block => block.type === 'text' ? block.text : '').join('')
      : ''
    expect(text).toContain('lib_1-6 · turns 1-6 ·')
    expect(text).not.toContain('<turn_summary')
    // The stale library is gone: open_library on it explains the known library.
    const stale = compaction.currentEngine.openLibrary('merge-nodes', { libraryId: 'lib_1-4' })
    expect(stale.libraryId).toBeUndefined()
    expect(stale.text).toContain('Unknown library_id')
    expect(stale.text).toContain('lib_1-6')
  })

  it('/compact works when the surface is already a single merged checkpoint (no hot turns, no pending)', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'compact-idle')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn}`, reply: `r${turn} <turn_index>s${turn}</turn_index>` })
    }
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    // Now everything is folded into lib_1-3 and one checkpoint node.
    expect(compaction.currentEngine.libraries('compact-idle').map(item => item.libraryId)).toEqual(['lib_1-3'])
    const surfaceBefore = [...session.surface.nodes]

    // `/compact` with nothing hot or pending is a no-op (already one merged node).
    const idle = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(idle).toBeNull()
    expect([...session.surface.nodes]).toEqual(surfaceBefore)
  })

  it('/compact repacks when only a stale single non-merged node remains', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'compact-repack')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    // freeze a batch, producing a Tier-1 summary node, then `/compact` with no new turns.
    for (let turn = 1; turn <= 2; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn}`, reply: `r${turn} <turn_index>s${turn}</turn_index>` })
    }
    compaction.currentEngine.overflow('compact-repack', 'manual', 0)
    compaction.markPending('compact-repack', [1, 2])
    compaction.flushPending(session)
    expect(session.deriveMessages().some(m => m.role === 'user')).toBe(true)

    // `/compact` now packs the summaries into a library even though nothing is hot.
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(compaction.currentEngine.libraries('compact-repack').map(item => item.libraryId)).toEqual(['lib_1-2'])
    const text = derivedText(session)
    expect(text).toContain('lib_1-2 · turns 1-2 ·')
    expect(text).not.toContain('<turn_summary')
  })
})
