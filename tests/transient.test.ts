/**
 * Transient read-back folding tests (emulated `ephemeral`).
 *
 * The two plugin retrieval tools (`open_library`, `get_turn_raw`) are
 * transient: their big results are folded to a compact placeholder via the
 * official `compaction/prune` + `SurfaceOp replace`
 * protocol at the next turn's pre-step, so read-backs never bloat the hot
 * window. The append-only raw log keeps the original tool results, and the
 * read-back weight boost stays recorded.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { FOLDED_PREFIX } from '../src/plugin/folding.js'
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
import type { ToolCallId } from '@deepseek-ai/dsh-llm'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

async function boot(config: Record<string, unknown>, sessionId: string, registerTools?: (ctx: PluginTestHarness['ctx']) => void): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId, ...registerTools === undefined ? {} : { registerTools } })
  harnesses.push(harness)
  return harness
}

describe('transient folding: open_library and get_turn_raw results fold next turn', () => {
  it('folds historical retrieval results into placeholders while keeping the raw log and boost', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 3, indexMaxChars: 160 }, 'fold-session')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine

    // Turn 1 archived manually so get_turn_raw has something to read in turn 2.
    await simulateTurn(ctx, agent, 1, { userText: 'seed turn one about cache design', reply: 'seed <turn_index>cache design baseline established</turn_index>' })
    await simulateTurn(ctx, agent, 2, { userText: 'second turn', reply: 'two <turn_index>second turn summary</turn_index>' })
    // Archive turn 1 & 2 explicitly and pack them into a library so
    // open_library has a real library_id to expand.
    compaction.currentEngine.overflow('fold-session', 'manual', 0)
    compaction.markPending('fold-session', [1, 2])
    compaction.flushPending(session)
    compaction.currentEngine.packLibrary('fold-session')
    compaction.markPending('fold-session', [1, 2])
    compaction.flushPending(session)

    // Turn 3: model calls both retrieval tools inside real tool steps.
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    appendUserMessage(session, 'review earlier work')
    const opened = await executeToolStep(ctx, agent, 3, 1, 'call-open', 'open_library', { library_id: 'lib_1-2' })
    expect(opened.isError).toBe(false)
    expect(opened.text.length).toBeGreaterThan(100)
    const raw = await executeToolStep(ctx, agent, 3, 2, 'call-raw', 'get_turn_raw', { turn_id: 1 })
    expect(raw.isError).toBe(false)
    expect(raw.text).toContain('cache design')
    finishTurn(session, 3, 3, 'reviewed <turn_index>reviewed cache design turn</turn_index>')

    // Same turn: the tool results are still full-size on the visible surface.
    const sameTurnTools = session.deriveMessages().filter(message => message.role === 'tool')
    expect(sameTurnTools.length).toBe(2)
    const sameTurnText = sameTurnTools.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
    expect(sameTurnText).not.toContain(FOLDED_PREFIX)
    expect(sameTurnText).toContain('cache design baseline')

    // Next turn's pre-step folds both retrieval results into compact placeholders.
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const foldedTools = session.deriveMessages().filter(message => message.role === 'tool')
    expect(foldedTools.length).toBe(2)
    const foldedText = foldedTools.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
    expect(foldedText.split(FOLDED_PREFIX).length - 1).toBe(2)
    expect(foldedText).toContain('[ephemeral read folded (turn 3): open_library')
    expect(foldedText).toContain('[ephemeral read folded (turn 3): get_turn_raw')
    expect(foldedText).not.toContain('cache design baseline') // big text is gone from the hot surface
    expect(foldedText.length).toBeLessThan(sameTurnText.length)

    // The raw append-only log still holds the original, full tool results.
    const rawToolResults = session.snapshotEvents()
      .filter(event => event.type === 'tool/result')
      .map(event => JSON.stringify(event))
    expect(rawToolResults.some(text => text.includes('cache design baseline'))).toBe(true)
    expect(rawToolResults.some(text => text.includes('Library lib_1-2'))).toBe(true)

    // The read-back counter was retained on disk: turn 1 recall count grew,
    // and no summary byte changed.
    const boosted = compaction.currentEngine.summaryOf('fold-session', 1)
    expect(compaction.currentEngine.recallCount('fold-session', 1)).toBeGreaterThanOrEqual(1)
    expect(boosted?.recallCount).toBe(compaction.currentEngine.recallCount('fold-session', 1))

    // Re-running pre-step in the same turn is idempotent: already folded placeholders are skipped.
    const before = [...session.surface.nodes]
    await runPreStep(ctx, agent, 4)
    expect([...session.surface.nodes]).toEqual(before)

    // The folded placeholder itself is not re-folded on turn 5.
    finishTurn(session, 4, 1, 'done <turn_index>turn four done</turn_index>')
    beginTurn(session, 5)
    await runPreStep(ctx, agent, 5)
    const stillFolded = session.deriveMessages().filter(message => message.role === 'tool')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
    expect(stillFolded.split(FOLDED_PREFIX).length - 1).toBe(2)
  })

  it('never folds a retrieval result inside the same turn it was produced', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'no-same-turn')
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'look at the library')
    const opened = await executeToolStep(ctx, agent, 1, 1, 'call-open-1', 'open_library', { library_id: 'lib_1-1' })
    expect(opened.text.length).toBeGreaterThan(0)
    // Pre-step again inside the same turn: nothing folds (the tool's turn == current turn).
    await runPreStep(ctx, agent, 1)
    const toolText = session.deriveMessages().filter(message => message.role === 'tool')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
    expect(toolText).not.toContain(FOLDED_PREFIX)
    finishTurn(session, 1, 2, 'ok <turn_index>ok</turn_index>')
  })
})

describe('transient folding: oversized plugin retrieval output is never spilled', () => {
  it('pages a huge cold-ledger turn verbatim even below the non-native fallback threshold', async () => {
    // Deliberately lower than the retrieval page: plugin tools must bypass the
    // custom/MCP-only fallback and keep their own paging contract.
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120, fallbackOutputMaxBytes: 512 }, 'huge-raw')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    // Turn 1: big tool output → recorded raw.
    const huge = Array.from({ length: 150 }, (_, i) => `entry ${i + 1}: ${'record '.repeat(10)}`).join('\n')
    await simulateTurn(ctx, agent, 1, {
      tools: [{ name: 'bash', callId: 'call-huge' as ToolCallId, arguments: '{}', output: huge }],
      reply: 'stored <turn_index>huge log captured</turn_index>',
    })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>turn two</turn_index>' })
    // Turn 1 archived (rolling hotWindowTurns=1).
    expect(compaction.currentEngine.archivedTurns('huge-raw')).toContain(1)

    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    // The minimal v1.0.0 schema takes only `turn_id`; paging is internal, and
    // the first page stays bounded while the raw content is reachable.
    const first = await executeToolStep(ctx, agent, 3, 1, 'call-raw-1', 'get_turn_raw', { turn_id: 1 })
    expect(first.isError).toBe(false)
    expect(first.text).not.toContain('[tool output spilled:')
    expect(first.text).not.toContain('Full output file:')
    expect(first.text).toContain('entry 1:')
    expect(first.text).toContain('[turn 1 raw | lines 1-')
    // The raw record is larger than one page: the footer prints the next offset.
    expect(first.text).toContain('call get_turn_raw with turn_id=1 and offset=121')
    // Passing that offset returns the continuation page, not page 1 again.
    const second = await executeToolStep(ctx, agent, 3, 2, 'call-raw-2', 'get_turn_raw', { turn_id: 1, offset: 121 })
    expect(second.isError).toBe(false)
    expect(second.text.length).toBeLessThan(10_000)
    expect(second.text).toContain('[turn 1 raw | lines 121-')
    expect(second.text).toContain('entry 121:')
    expect(second.text).not.toContain('entry 1:')
    finishTurn(session, 3, 12, 'done <turn_index>read raw turn one</turn_index>')

    // The next turn folds both plugin read-backs (and nothing else).
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const toolTexts = session.deriveMessages().filter(message => message.role === 'tool')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(toolTexts).toHaveLength(2)
    expect(toolTexts.every(text => text.startsWith(FOLDED_PREFIX))).toBe(true)
    expect(toolTexts[0]).toContain('get_turn_raw')
    expect(toolTexts.join('\n')).not.toContain('entry 121:')
  })
})
