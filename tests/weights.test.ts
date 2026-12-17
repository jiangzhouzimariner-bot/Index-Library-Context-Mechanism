/**
 * Bidirectional mechanical weight tests (plugin integration level).
 *
 * - Boost: reading an archived turn through `get_turn_raw` or a filtered
 *   `open_library` raises its read count and weight, and the library directory
 *   lists it first.
 * - Decay: archived turns that are never revisited lose weight deterministically
 *   as new turns arrive, sink out of the Tier-1 highlights, yet stay fully
 *   retrievable from the cold ledger.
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

describe('bidirectional weights: read-back boosts priority', () => {
  it('get_turn_raw boosts the archived turn and the Tier-1 directory lists it first', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'boost-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    // Turn 1: a distinctive topic that a later search will revisit.
    await simulateTurn(ctx, agent, 1, {
      userText: 'investigate the retry storm in worker.ts',
      reply: 'found retry storm root cause <turn_index>retry storm fix in worker.ts with backoff cap</turn_index>',
    })
    await simulateTurn(ctx, agent, 2, {
      userText: 'update docs',
      reply: 'docs updated <turn_index>documentation update for readme</turn_index>',
    })
    await simulateTurn(ctx, agent, 3, {
      userText: 'add unit test',
      reply: 'tests added <turn_index>added unit test for parser</turn_index>',
    })
    // Rolling with hotWindowTurns=1: turns 1 and 2 are archived, turn 3 is hot.
    expect(compaction.currentEngine.archivedTurns('boost-session')).toEqual([1, 2])
    expect(compaction.currentEngine.summaryOf('boost-session', 1)?.weight).toBe(1)

    // Before any read-back, neither archived turn stands out.
    const before = compaction.currentEngine.libraryVolumes('boost-session')[0]
    expect(before?.highlights.every(highlight => highlight.weight === 1)).toBe(true)

    // Model calls get_turn_raw for turn 1 inside turn 3 (real tool pipeline + tool step).
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const raw = await executeToolStep(ctx, agent, 4, 1, 'call-raw-1', 'get_turn_raw', { turn_id: 1, offset: 1, limit: 20 })
    expect(raw.isError).toBe(false)
    expect(raw.text).toContain('[turn 1 raw')
    expect(raw.text).toContain('USER:')
    expect(raw.text).toContain('retry storm')
    expect(raw.text).toContain('ASSISTANT:')
    finishTurn(session, 4, 2, 'continuing <turn_index>resumed retry storm work</turn_index>')

    // Mechanical boost: read count +1, weight 1 -> 2, idle reset.
    const boosted = compaction.currentEngine.summaryOf('boost-session', 1)
    expect(boosted?.readCount).toBe(1)
    expect(boosted?.weight).toBe(2)

    // The boosted turn now leads the volume highlights.
    const after = compaction.currentEngine.libraryVolumes('boost-session')[0]
    expect(after?.highlights[0]?.turnId).toBe(1)
    expect(after?.highlights[0]?.weight).toBe(2)

    // Reading the same turn again raises it further, capped at maxWeight.
    for (let index = 0; index < 6; index += 1) compaction.currentEngine.readBack('boost-session', 1)
    expect(compaction.currentEngine.summaryOf('boost-session', 1)?.weight).toBe(5)
  })

  it('a filtered open_library query boosts every matched archived turn', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'open-boost')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>parser refactor plan alpha</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>parser rewrite beta</turn_index>' })
    await simulateTurn(ctx, agent, 3, { reply: 'three <turn_index>unrelated css fix</turn_index>' })
    // turns 1,2 archived (rolling hotWindowTurns=1); turn 3 hot.
    expect(compaction.currentEngine.archivedTurns('open-boost')).toEqual([1, 2])

    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const opened = await executeToolStep(ctx, agent, 4, 1, 'call-open', 'open_library', { keyword: 'parser' })
    expect(opened.isError).toBe(false)
    expect(opened.text).toContain('Matched archived turns: 2')
    expect(opened.text).toContain('turn 1')
    expect(opened.text).toContain('turn 2')
    finishTurn(session, 4, 2, 'done <turn_index>finished turn 4</turn_index>')

    expect(compaction.currentEngine.summaryOf('open-boost', 1)?.weight).toBe(2)
    expect(compaction.currentEngine.summaryOf('open-boost', 1)?.readCount).toBe(1)
    expect(compaction.currentEngine.summaryOf('open-boost', 2)?.weight).toBe(2)
    expect(compaction.currentEngine.summaryOf('open-boost', 2)?.readCount).toBe(1)

    // An unfiltered overview (no keyword, no range) is not a read-back: no boost.
    const overview = await executeToolStep(ctx, agent, 5, 1, 'call-open-all', 'open_library', {})
    expect(overview.isError).toBe(false)
    expect(compaction.currentEngine.summaryOf('open-boost', 1)?.weight).toBe(2)
  })

  it('open_library turn_range selects and boosts only the turns in range', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'range-boost')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 4; turn += 1) {
      await simulateTurn(ctx, agent, turn, { reply: `r${turn} <turn_index>turn ${turn} summary</turn_index>` })
    }
    // turns 1-3 archived, turn 4 hot.
    beginTurn(harness.session, 5)
    await runPreStep(ctx, agent, 5)
    const opened = await executeToolStep(ctx, agent, 5, 1, 'call-range', 'open_library', { turn_range: '2-3' })
    expect(opened.text).toContain('Matched archived turns: 2')
    expect(compaction.currentEngine.summaryOf('range-boost', 2)?.weight).toBe(2)
    expect(compaction.currentEngine.summaryOf('range-boost', 3)?.weight).toBe(2)
    expect(compaction.currentEngine.summaryOf('range-boost', 1)?.weight).toBe(1)
  })
})

describe('bidirectional weights: decay sinks untouched turns', () => {
  it('a cold turn decays to weight 0, leaves the directory highlights, and is still retrievable', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'decay-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    await simulateTurn(ctx, agent, 1, {
      userText: 'cold turn one',
      reply: 'cold <turn_index>cold unique keyword zygote</turn_index>',
    })
    // Ten more untouched turns: turn 1 hits the grace window and decays to 0.
    for (let turn = 2; turn <= 11; turn += 1) {
      await simulateTurn(ctx, agent, turn, { reply: `r${turn} <turn_index>filler summary ${turn}</turn_index>` })
    }
    const cold = compaction.currentEngine.summaryOf('decay-session', 1)
    expect(cold?.archived).toBe(true)
    expect(cold?.weight).toBe(0)
    expect(cold?.idleTurns).toBeGreaterThanOrEqual(0)

    // Sinks out of the Tier-1 directory highlights...
    const volumes = compaction.currentEngine.libraryVolumes('decay-session')
    const highlighted = volumes.flatMap(volume => volume.highlights.map(highlight => highlight.turnId))
    expect(highlighted).not.toContain(1)

    // ...but the raw turn is still losslessly in the cold ledger and searchable.
    const recovered = compaction.currentEngine.getTurnRaw('decay-session', 1, { offset: 1, limit: 40 })
    expect(recovered?.text).toContain('cold unique keyword zygote')
    const found = compaction.currentEngine.openLibrary('decay-session', { keyword: 'zygote' })
    expect(found.matchedTurnIds).toEqual([1])
    // Reading it again revives the weight (0 -> 1).
    expect(compaction.currentEngine.summaryOf('decay-session', 1)?.weight).toBe(1)
  })

  it('a boosted turn stays visible far longer than an untouched sibling', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 }, 'decay-compare')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, { reply: `r${turn} <turn_index>summary ${turn}</turn_index>` })
    }
    // Turns 1 and 2 are archived. Boost turn 1 four times => weight 5.
    for (let index = 0; index < 4; index += 1) compaction.currentEngine.readBack('decay-compare', 1)
    expect(compaction.currentEngine.summaryOf('decay-compare', 1)?.weight).toBe(5)
    expect(compaction.currentEngine.summaryOf('decay-compare', 2)?.weight).toBe(1)
    // Advance 5 untouched turns: turn 2 decays to 0, turn 1 only loses some weight.
    for (let turn = 4; turn <= 8; turn += 1) {
      await simulateTurn(ctx, agent, turn, { reply: `r${turn} <turn_index>summary ${turn}</turn_index>` })
    }
    const one = compaction.currentEngine.summaryOf('decay-compare', 1)
    const two = compaction.currentEngine.summaryOf('decay-compare', 2)
    expect(two?.weight).toBe(0)
    expect(one?.weight).toBeGreaterThan(two?.weight ?? 0)
    // The prioritized directory keeps the higher-weight turn in highlights.
    const titles = compaction.currentEngine.libraryVolumes('decay-compare').flatMap(volume => volume.highlights.map(h => h.turnId))
    expect(titles).toContain(1)
    expect(titles).not.toContain(2)
  })
})

describe('bidirectional weights: tool outputs feed the cold ledger too', () => {
  it('an archived giant tool output is kept in the raw turn record', async () => {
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
    expect(derivedText(harness.session)).toContain('turn 2')
  })
})
