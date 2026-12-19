/**
 * Mechanical recall-count tests (plugin integration level).
 *
 * v1.0.0 rule: recall never rewrites a frozen summary and never prints a score
 * into the resident prefix. The only effects of a read-back are:
 *
 * 1. the disk-side `recall_count` of the read turn increments;
 * 2. `open_library(library_id)`/`get_turn_raw` order their own output by recall;
 * 3. a pack prompt renders `[库内回读权重: ...]` from those counters;
 * 4. the next turn frozen after a read starts with a code-written `[回读: Turn N]`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  beginTurn,
  derivedText,
  executeToolStep,
  finishTurn,
  mountHarness,
  runPreStep,
  simulateTurn,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()
    await harness?.dispose()
  }
})

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

describe('mechanical recall: get_turn_raw increments the disk counter only', () => {
  it('bumps recall_count, leaves the frozen summary byte-identical, and never prints a score', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'recall-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, {
      userText: 'investigate the retry storm in worker.ts',
      reply: 'found retry storm root cause <turn_index>retry storm fix in worker.ts with backoff cap</turn_index>',
    })
    await simulateTurn(ctx, agent, 2, { reply: 'docs updated <turn_index>documentation update for readme</turn_index>' })
    await simulateTurn(ctx, agent, 3, { reply: 'tests added <turn_index>added unit test for parser</turn_index>' })
    // Rolling with hotWindowTurns=1: turns 1 and 2 are archived, turn 3 is hot.
    expect(compaction.currentEngine.archivedTurns('recall-session')).toEqual([1, 2])
    const beforeText = compaction.currentEngine.summaryOf('recall-session', 1)?.text
    const beforeCheckpoint = compaction.currentEngine.renderCheckpoint('recall-session')
    expect(compaction.currentEngine.recallCount('recall-session', 1)).toBe(0)

    // Model calls get_turn_raw for turn 1 inside a real tool step.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const prefixBeforeRead = compaction.currentEngine.renderCheckpoint('recall-session')
    const raw = await executeToolStep(ctx, agent, 4, 1, 'call-raw-1', 'get_turn_raw', { turn_id: 1 })
    expect(raw.isError).toBe(false)
    expect(raw.text).toContain('[turn 1 raw')
    expect(raw.text).toContain('USER:')
    expect(raw.text).toContain('retry storm')
    expect(raw.text).toContain('ASSISTANT:')
    // The read itself changed no byte of the resident prefix.
    expect(compaction.currentEngine.renderCheckpoint('recall-session')).toBe(prefixBeforeRead)
    finishTurn(session, 4, 2, 'continuing <turn_index>resumed retry storm work</turn_index>')

    // Recall count moved; the frozen summary text did not.
    expect(compaction.currentEngine.recallCount('recall-session', 1)).toBe(1)
    expect(compaction.currentEngine.summaryOf('recall-session', 1)?.recallCount).toBe(1)
    expect(compaction.currentEngine.summaryOf('recall-session', 1)?.text).toBe(beforeText)
    // The new checkpoint carries the same static head and every earlier summary
    // tag line byte-for-byte, in the same order, with the new tag appended.
    const afterCheckpoint = compaction.currentEngine.renderCheckpoint('recall-session')
    const headOf = (text: string): string => text.slice(0, text.indexOf('<immutable_turn_summaries>'))
    expect(headOf(afterCheckpoint)).toBe(headOf(beforeCheckpoint))
    const tagsOf = (text: string): string[] => text.split('\n').filter(line => line.startsWith('<turn_summary '))
    const beforeTags = tagsOf(beforeCheckpoint)
    const afterTags = tagsOf(afterCheckpoint)
    expect(afterTags.slice(0, beforeTags.length)).toEqual(beforeTags)
    expect(afterTags.length).toBe(beforeTags.length + 1)
    expect(beforeCheckpoint).not.toContain('[weight')
    expect(beforeCheckpoint).not.toContain('recall')
  })

  it('a successful get_turn_raw writes a code-authored [回读: Turn N] anchor into the next frozen summary', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 200 }, 'anchor-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>the retry storm root cause</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>the fix landed</turn_index>' })

    // Turn 3 reads turn 1 back, then turn 3 freezes once a 4th turn arrives.
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    const raw = await executeToolStep(ctx, agent, 3, 1, 'call-raw-1', 'get_turn_raw', { turn_id: 1 })
    expect(raw.isError).toBe(false)
    finishTurn(session, 3, 2, 'continuing <turn_index>resumed after reading the storm</turn_index>')

    // Turn 4 starts and ends so the rolling window archives turn 3.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    finishTurn(session, 4, 1, 'four <turn_index>fourth turn summary</turn_index>')

    const summary = compaction.currentEngine.summaryOf('anchor-session', 3)
    expect(summary?.archived).toBe(true)
    expect(summary?.text.startsWith('[回读: Turn 1]')).toBe(true)
    expect(summary?.recalledTurnIds).toEqual([1])
    expect(compaction.currentEngine.renderCheckpoint('anchor-session')).toContain('[回读: Turn 1] resumed after reading the storm')
  })
})

describe('mechanical recall: open_library ranks its own output by recall', () => {
  it('a read-back turn sorts first in open_library output, while the resident prefix ignores it', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'order-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>parser refactor plan alpha</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>parser rewrite beta</turn_index>' })
    await simulateTurn(ctx, agent, 3, { reply: 'three <turn_index>parser tests gamma</turn_index>' })

    // Archive and pack into a library.
    compaction.currentEngine.overflow('order-session', 'manual', 0)
    compaction.markPending('order-session', [1, 2, 3])
    compaction.flushPending(session)
    compaction.currentEngine.packLibrary('order-session')
    const beforePrefix = compaction.currentEngine.renderCheckpoint('order-session')

    // Read turn 2 several times through real get_turn_raw calls.
    for (let round = 0; round < 3; round += 1) {
      await executeToolStep(ctx, agent, 4, round + 1, `call-raw-2-${round}`, 'get_turn_raw', { turn_id: 2 })
    }
    expect(compaction.currentEngine.recallCount('order-session', 2)).toBe(3)
    // The resident prefix is byte-identical after three reads.
    expect(compaction.currentEngine.renderCheckpoint('order-session')).toBe(beforePrefix)

    // open_library ranks by recall: turn 2 first.
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    const opened = await executeToolStep(ctx, agent, 5, 1, 'call-open', 'open_library', { library_id: 'lib_1-3' })
    expect(opened.isError).toBe(false)
    expect(opened.text).toContain('Library lib_1-3 · turns 1-3')
    expect(opened.text).toContain('most recalled first')
    expect(opened.text).toContain('recalled 3x')
    expect(opened.text.indexOf('turn 2')).toBeLessThan(opened.text.indexOf('turn 1'))
    // Expanding a library is a directory lookup: it must NOT bump the per-turn
    // recall counters of every turn inside, otherwise the weight signal flattens.
    expect(compaction.currentEngine.recallCount('order-session', 1)).toBe(0)
    expect(compaction.currentEngine.recallCount('order-session', 3)).toBe(0)
    expect(compaction.currentEngine.recallCount('order-session', 2)).toBe(3)
  })

  it('pack prompt weights list the most recalled turns first', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'pack-weights')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { reply: `r${turn} <turn_index>summary ${turn}</turn_index>` })
    }
    expect(compaction.currentEngine.renderPackWeights('pack-weights')).toBe('')
    compaction.currentEngine.readBack('pack-weights', 2)
    compaction.currentEngine.readBack('pack-weights', 2)
    compaction.currentEngine.readBack('pack-weights', 3)
    const weights = compaction.currentEngine.renderPackWeights('pack-weights')
    expect(weights).toContain('Turn 2 (被回读 2次)')
    expect(weights).toContain('Turn 3 (被回读 1次)')
    expect(weights.indexOf('Turn 2')).toBeLessThan(weights.indexOf('Turn 3'))
  })
})

describe('mechanical recall: tool outputs feed the cold ledger too', () => {
  it('a giant native tool output is kept losslessly in the raw turn record', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'raw-tool-session')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    const bigOutput = Array.from({ length: 80 }, (_, i) => `row ${i + 1}: ${'data '.repeat(15)}`).join('\n')
    await simulateTurn(ctx, agent, 1, {
      tools: [{ name: 'bash', callId: 'call-big-1', arguments: '{"cmd":"dump"}', output: bigOutput }],
      reply: 'dumped <turn_index>ran dump producing 80 rows</turn_index>',
    })
    await simulateTurn(ctx, agent, 2, { reply: 'next <turn_index>turn 2</turn_index>' })
    const raw = compaction.currentEngine.getTurnRaw('raw-tool-session', 1, { offset: 1, limit: 500 })
    expect(raw?.text).toContain('row 80:')
    expect(derivedText(harness.session)).toContain('next')
    expect(derivedText(harness.session)).not.toContain('<turn_index>')
  })
})

describe('mechanical recall: anchor survives a full-budget archive', () => {
  it('get_turn_raw on turn 1 puts [回读: Turn 1] at the front of a full-length frozen summary', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 64 }, 'anchor-budget')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>short topic one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>short topic two</turn_index>' })

    // Turn 3 reads turn 1 back and writes a model tag that exactly fills the budget.
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    await executeToolStep(ctx, agent, 3, 1, 'call-raw-1', 'get_turn_raw', { turn_id: 1 })
    finishTurn(session, 3, 2, `continuing <turn_index>${'x'.repeat(64)}</turn_index>`)
    // Turn 4 lets the rolling window archive turn 3.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    finishTurn(session, 4, 1, 'four <turn_index>four</turn_index>')

    const summary = compaction.currentEngine.summaryOf('anchor-budget', 3)
    expect(summary?.archived).toBe(true)
    // The bottom [回读: Turn 1] anchor is intact in front of the bounded body.
    expect(summary?.text.startsWith('[回读: Turn 1]')).toBe(true)
    expect(Array.from(summary?.text ?? '').length).toBeLessThanOrEqual(64)
    expect(compaction.currentEngine.renderCheckpoint('anchor-budget')).toContain('[回读: Turn 1]')
  })
})
