/**
 * Transient read-back folding tests (emulated `ephemeral`).
 *
 * The three built-in retrieval tools (`open_library`, `get_turn_raw`,
 * `read_archived_output`) are transient: their big results are folded to a
 * compact placeholder via the official `compaction/prune` + `SurfaceOp replace`
 * protocol at the next turn's pre-step, so read-backs never bloat the hot
 * window. The append-only raw log keeps the original tool results, and the
 * read-back weight boost stays recorded.
 */
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { FOLDED_PREFIX } from '../src/plugin/folding.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  derivedText,
  executeTool,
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

/** Register a mock tool that returns a giant output through the real pipeline. */
function registerBigTool(ctx: PluginTestHarness['ctx']): void {
  ctx.tools.register({
    name: 'big_tool',
    description: 'Returns an oversized payload',
    parameters: { type: 'object', properties: {}, additionalProperties: true } as never,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => `BIG-HEAD ${Array.from({ length: 120 }, (_, i) => `log line ${i + 1}: ${'payload '.repeat(8)}`).join('\n')} BIG-TAIL`,
  } as never)
  ctx.tools.register({
    name: 'small_tool',
    description: 'Returns a tiny payload',
    parameters: { type: 'object', properties: {}, additionalProperties: true } as never,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => 'tiny-ok',
  } as never)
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

describe('transient folding: read_archived_output pagination and folding', () => {
  it('archives big tool output to disk, serves paginated reads, and folds the read-back next turn', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'archive-fold', registerBigTool)
    const { ctx, session, agent } = harness

    // Turn 1: call big_tool through the real pipeline -> truncated + archived.
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'dump the logs')
    const big = await executeToolStep(ctx, agent, 1, 1, 'call-big', 'big_tool', {})
    expect(big.isError).toBe(false)
    expect(big.text).toContain('[tool output archived: tool=big_tool;')
    expect(big.text).toContain('archive_id=arc_')
    expect(big.text).toContain('Head preview:')
    expect(big.text).toContain('Tail preview:')
    expect(big.text).toContain('read_archived_output')
    const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(big.text)?.[1] ?? ''
    expect(archiveId).toMatch(/^arc_/)

    // The model-visible tool result on the surface is the compact placeholder.
    const surfaceTool = session.deriveMessages().find(message => message.role === 'tool')
    const surfaceText = surfaceTool?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(surfaceText.length).toBeLessThan(2048)
    expect(surfaceText).toContain('archive_id=' + archiveId)

    // A small tool output is passed through untouched.
    const small = await executeToolStep(ctx, agent, 1, 2, 'call-small', 'small_tool', {})
    expect(small.isError).toBe(false)
    expect(small.text).toBe('tiny-ok')

    // The full original payload is on disk under the per-session archive directory.
    const dshHome = process.env.DSH_HOME as string
    const archiveDir = join(dshHome, 'plugins', 'index-context', 'archive')
    expect(existsSync(archiveDir)).toBe(true)
    const archived = session.deriveMessages()
    void archived

    finishTurn(session, 1, 3, 'dumped <turn_index>dumped 120 log lines; archived for paging</turn_index>')

    // Turn 2: read the archive in pages via read_archived_output.
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    appendUserMessage(session, 'show lines 10-14')
    const page1 = await executeToolStep(ctx, agent, 2, 1, 'call-page1', 'read_archived_output', { archive_id: archiveId, offset: 10, limit: 5 })
    expect(page1.isError).toBe(false)
    expect(page1.text).toContain('Lines 10-14 of 120')
    expect(page1.text).toContain('log line 10:')
    expect(page1.text).toContain('offset=15')
    const keyword = await executeToolStep(ctx, agent, 2, 2, 'call-kw', 'read_archived_output', { archive_id: archiveId, keyword: 'log line 77' })
    expect(keyword.isError).toBe(false)
    expect(keyword.text).toContain('Keyword "log line 77" matches')
    // Unknown archive id: explicit not-found text, never invented content.
    const missing = await executeToolStep(ctx, agent, 2, 3, 'call-missing', 'read_archived_output', { archive_id: 'arc_000000000000_000000' })
    expect(missing.isError).toBe(false)
    expect(missing.text).toContain('was not found')
    finishTurn(session, 2, 4, 'here you go <turn_index>paged archived logs for turn 1</turn_index>')

    // Turn 3 pre-step: the three read_archived_output results fold into placeholders.
    beginTurn(session, 3)
    await runPreStep(ctx, agent, 3)
    const toolTexts = session.deriveMessages().filter(message => message.role === 'tool')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    const foldedReads = toolTexts.filter(text => text.includes(FOLDED_PREFIX))
    expect(foldedReads.length).toBe(3)
    expect(foldedReads.every(text => text.includes('read_archived_output'))).toBe(true)
    expect(foldedReads.every(text => text.includes('(turn 2)'))).toBe(true)
    // The original turn-1 big_tool placeholder is NOT a transient tool, so it is not folded.
    expect(toolTexts.some(text => text.includes('[tool output archived:'))).toBe(true)
    // No archived page content remains on the visible surface.
    expect(toolTexts.join('\n')).not.toContain('Keyword "log line 77" matches')
    // The raw log still holds the full paged reads.
    const rawToolResults = session.snapshotEvents()
      .filter(event => event.type === 'tool/result')
      .map(event => JSON.stringify(event))
    expect(rawToolResults.some(text => text.includes('Keyword \\"log line 77\\" matches') || text.includes('Keyword "log line 77" matches'))).toBe(true)
  })

  it('archive ids are content distinct per call and stored under a session-isolated directory', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'isolated/a', registerBigTool)
    const { ctx, session, agent } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'dump')
    const first = await executeToolStep(ctx, agent, 1, 1, 'call-a', 'big_tool', {})
    const second = await executeToolStep(ctx, agent, 1, 2, 'call-b', 'big_tool', {})
    const idA = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(first.text)?.[1]
    const idB = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(second.text)?.[1]
    expect(idA).toBeTruthy()
    expect(idB).toBeTruthy()
    expect(idA).not.toBe(idB)
    // The session segment for a hostile-ish id has no path separators.
    const dshHome = process.env.DSH_HOME as string
    const archiveDir = join(dshHome, 'plugins', 'index-context', 'archive')
    const isolated = ctx.compaction as IndexContextCompactionEngine
    const dir = isolated.currentEngine.archive.sessionDir('isolated/a')
    expect(dir.startsWith(archiveDir)).toBe(true)
    expect(dir).not.toContain('isolated/a')
    void readFileSync
    void closeSync
    void openSync
    void rmSync
    finishTurn(session, 1, 3, 'ok <turn_index>ok</turn_index>')
  })

  it('read_archived_output results over 2 KiB are NOT re-archived (exempt tool)', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 5 }, 'exempt-session', registerBigTool)
    const { ctx, agent, session } = harness
    beginTurn(session, 1)
    await runPreStep(ctx, agent, 1)
    appendUserMessage(session, 'dump')
    const big = await executeToolStep(ctx, agent, 1, 1, 'call-big', 'big_tool', {})
    const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(big.text)?.[1] ?? ''
    finishTurn(session, 1, 2, 'dumped <turn_index>dumped</turn_index>')

    // Direct call through the generic helper with a huge limit -> result exceeds 2 KiB.
    beginTurn(session, 2)
    await runPreStep(ctx, agent, 2)
    const result = await executeTool(ctx, agent, 'read_archived_output', { archive_id: archiveId, offset: 1, limit: 200 }, 'call-big-read', { turn: 2, step: 1 })
    expect(result.isError).toBe(false)
    expect(result.text.length).toBeGreaterThan(2048)
    // Not recursively archived: the output contains the archive page, not a new archive placeholder.
    expect(result.text).not.toContain('[tool output archived:')
    expect(result.text).toContain('Lines 1-120 of 120')
  })
})

describe('transient folding: stored get_turn_raw beyond 2 KiB is still exempt from archive', () => {
  it('builds a huge cold-ledger turn and pages it without recursive archiving', async () => {
    const harness = await boot({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 }, 'huge-raw')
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
    expect(first.text).not.toContain('[tool output archived:')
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
  })
})
