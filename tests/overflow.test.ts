/**
 * Overflow / compaction ("撞线一锅端") tests.
 *
 * - `agent/request-error` with `CONTEXT_WINDOW_EXCEEDED` archives the whole hot
 *   window in one shot, replaces the archived surface prefix with one checkpoint
 *   node, drops the message count/size, and returns `{ kind: 'retry' }`.
 * - Manual `/compact` (`compaction.compactNow`) behaves the same under
 *   `runMaintenance` and flushes.
 * - Repeated triggers: once pending is drained, later triggers are no-ops until
 *   more turns arrive; when more turns arrive, only the new hot turns are
 *   archived — the cold ledger never loses a single raw turn.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  derivedText,
  executeToolStep,
  finishTurn,
  appendUserMessage,
  beginTurn,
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

describe('overflow: request-error one-shot archive', () => {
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

    // The model-visible surface is a single compact checkpoint + the open turn boundary.
    const afterMessages = session.deriveMessages()
    expect(afterMessages.length).toBeLessThan(beforeMessages)
    expect(afterMessages[0]?.role).toBe('user')
    const checkpointText = afterMessages[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(checkpointText).toContain('<index_context_checkpoint>')
    expect(checkpointText).toContain('<turn_summary turn="1">')
    expect(checkpointText).toContain('<turn_summary turn="6">')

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

  it('repeated triggers: a drained pending set is a no-op, and later triggers only archive new turns', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'overflow-repeat')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    const reply = (turn: number) => `r${turn} ${'noise '.repeat(80)} <turn_index>outcome ${turn}</turn_index>`
    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { userText: `q ${turn} ${'y'.repeat(300)}`, reply: reply(turn) })
    }
    // Trigger 1: archives turns 1-4.
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.archivedTurns('overflow-repeat')).toEqual([1, 2, 3, 4])
    const surfaceAfterFirst = [...session.surface.nodes]
    const sizesAfterFirst = derivedText(session).length

    // Trigger 2 immediately after: nothing new to archive, no new checkpoint node.
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toBeUndefined()
    expect([...session.surface.nodes]).toEqual(surfaceAfterFirst)
    expect(derivedText(session).length).toBe(sizesAfterFirst)

    // More turns arrive (5, 6), then overflow again: only turns 5-6 are archived.
    finishTurn(session, 5, 1, reply(5))
    await simulateTurn(ctx, agent, 6, { userText: `q 6 ${'y'.repeat(300)}`, reply: reply(6) })
    beginTurn(session, 7)
    await runPreStep(ctx, agent, 7)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })
    expect(compaction.currentEngine.archivedTurns('overflow-repeat')).toEqual([1, 2, 3, 4, 5, 6])
    expect(compaction.currentEngine.hotTurns('overflow-repeat')).toEqual([])

    // The first checkpoint node was not rewritten; a second checkpoint node carries turns 5-6.
    const nodes = [...session.surface.nodes]
    expect(nodes[0]).toBe(surfaceAfterFirst[0])
    const secondNode = session.eventAt(nodes[1] as never)
    expect(secondNode?.type).toBe('user/message')
    const secondText = secondNode?.type === 'user/message'
      ? secondNode.data.content.map(block => block.type === 'text' ? block.text : '').join('')
      : ''
    expect(secondText).toContain('<turn_summary turn="5">')
    expect(secondText).toContain('<turn_summary turn="6">')
    expect(secondText).not.toContain('<turn_summary turn="1">')

    // Zero-loss across both triggers: all six raw turns are still in the cold ledger.
    for (let turn = 1; turn <= 6; turn += 1) {
      expect(compaction.currentEngine.hasRawTurn('overflow-repeat', turn)).toBe(true)
    }
    // And the ledger size never decreases.
    expect(compaction.currentEngine.ledgerSize('overflow-repeat')).toBe(6)
  })

  it('overflowKeepTurns=1 keeps the newest hot turn verbatim and archives the rest', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, overflowKeepTurns: 1, indexMaxChars: 120 }, 'overflow-keep')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    for (let turn = 1; turn <= 5; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `keep request ${turn} ${'k'.repeat(300)}`,
        reply: `r${turn} ${'noise '.repeat(60)} <turn_index>keep summary ${turn}</turn_index>`,
      })
    }
    expect(compaction.currentEngine.hotTurns('overflow-keep')).toEqual([1, 2, 3, 4, 5])

    beginTurn(session, 6)
    await runPreStep(ctx, agent, 6)
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    // Everything but the newest turn moved to the cold ledger.
    expect(compaction.currentEngine.archivedTurns('overflow-keep')).toEqual([1, 2, 3, 4])
    expect(compaction.currentEngine.hotTurns('overflow-keep')).toEqual([5])
    expect(compaction.hasPending('overflow-keep')).toBe(false)

    // The checkpoint carries the archived batch only; turn 5 stays verbatim.
    const text = derivedText(session)
    expect(text).toContain('<turn_summary turn="1">')
    expect(text).toContain('<turn_summary turn="4">')
    expect(text).not.toContain('<turn_summary turn="5">')
    expect(text).toContain('keep request 5')

    // Zero loss for the archived turns.
    for (let turn = 1; turn <= 4; turn += 1) {
      expect(compaction.currentEngine.getTurnRaw('overflow-keep', turn, { offset: 1, limit: 500 })?.text).toContain(`keep request ${turn}`)
    }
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
  it('archives the hot window under runMaintenance and returns a CompactionResult', async () => {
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
    expect(summaryText).toContain('<turn_summary turn="1">')
    expect(summaryText).toContain('<turn_summary turn="5">')

    // The hot window is empty; the surface collapsed.
    expect(compaction.currentEngine.hotTurns('manual-session')).toEqual([])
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

describe('overflow: pressure path via token meter / char heuristic', () => {
  it('does not compact a tiny session on pressure, and compacts an overflowing one', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'pressure-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, agent, 1, { reply: 'tiny <turn_index>tiny</turn_index>' })
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    // Small text, no pressure -> nothing archived.
    expect(compaction.currentEngine.archivedTurns('pressure-session')).toEqual([])
    finishTurn(session, 2, 1, 'r2 <turn_index>two</turn_index>')

    // A huge single reply (~200k chars) exceeds the local char fallback threshold.
    await simulateTurn(ctx, agent, 3, { userText: 'big', reply: `huge ${'w'.repeat(200_000)} <turn_index>huge turn three</turn_index>` })
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    // Pressure compaction archived the hot window.
    expect(compaction.currentEngine.archivedTurns('pressure-session')).toEqual([1, 2, 3])
    expect(compaction.currentEngine.hotTurns('pressure-session')).toEqual([])
    expect(derivedText(session)).toContain('<turn_summary turn="3">')
  })
})

describe('overflow: executeToolStep helper sanity (used above)', () => {
  it('a tool step inside an open turn is balanced for compaction', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10 }, 'balanced-session')
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'run tool')
    const outcome = await executeToolStep(ctx, agent, 1, 1, 'call-1', 'open_library', {})
    expect(outcome.isError).toBe(false)
    finishTurn(session, 1, 2, 'done <turn_index>tool call done</turn_index>')
    expect(session.surface.nodes.length).toBeGreaterThan(0)
  })
})
