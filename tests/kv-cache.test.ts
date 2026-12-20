/**
 * KV Cache prefix stability tests.
 *
 * Core invariants:
 * 1. Once a turn summary is archived, its text and `<turn_summary>` tag are
 *    byte-identical forever — later turns, read-backs, and decay never rewrite it.
 * 2. In plugin `freeze` mode, each archive batch only replaces the newly archived
 *    hot turns; earlier checkpoint surface nodes keep their seq and exact bytes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { IndexContextEngine } from '../src/core/engine.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import { ToolOutputArchive } from '../src/core/archive.js'
import { renderTurnSummaryTag } from '../src/core/summarizer.js'
import {
  cleanupTempDir,
  derivedText,
  executeToolStep,
  finishTurn,
  appendUserMessage,
  appendToolStep,
  beginTurn,
  makeRawTurn,
  makeTempDir,
  mountHarness,
  runPreStep,
  type PluginTestHarness,
} from './helpers.js'

describe('KV Cache stability: pure engine frozen summaries never drift', () => {
  it('old tier-2 tags stay byte-identical while many later turns archive, boost, and decay', () => {
    const root = makeTempDir()
    try {
      const engine = new IndexContextEngine({ mode: 'rolling', hotWindowTurns: 2, indexMaxChars: 120 }, new ToolOutputArchive(root))
      const snapshots = new Map<number, { text: string; tag: string }>()
      for (let turn = 1; turn <= 12; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, {
          userText: `request ${turn}`,
          finalAssistantText: `reply ${turn} <turn_index>summary for turn ${turn} with details</turn_index>`,
        }))
        // Snapshot every newly archived summary the first time it appears.
        for (const summary of engine.listSummaries('s')) {
          if (!snapshots.has(summary.turnId)) {
            snapshots.set(summary.turnId, { text: summary.text, tag: renderTurnSummaryTag(summary.turnId, summary.text) })
          }
        }
        // Exercise boosts and decay in between: they must never alter frozen text.
        if (turn === 5) engine.readBack('s', 1)
        if (turn === 7) engine.getTurnRaw('s', 2)
        if (turn === 9) engine.readBack('s', 1)
      }
      expect(snapshots.size).toBeGreaterThanOrEqual(8)
      const finalSummaries = engine.listSummaries('s')
      for (const [turnId, original] of snapshots) {
        const current = finalSummaries.find(item => item.turnId === turnId)
        expect(current?.text, `turn ${turnId} summary text drifted`).toBe(original.text)
        expect(renderTurnSummaryTag(turnId, current?.text ?? ''), `turn ${turnId} tag drifted`).toBe(original.tag)
      }
      // The full immutable block is a pure concatenation of the per-turn frozen tags.
      const block = engine.renderImmutableSummaries('s')
      for (const [turnId, original] of snapshots) {
        expect(block).toContain(original.tag)
        expect(original.tag).toBe(`<turn_summary turn="${turnId}">${original.text}</turn_summary>`)
      }
    } finally {
      cleanupTempDir(root)
    }
  })

  it('repeated renderImmutableSummaries calls return the exact same bytes', () => {
    const root = makeTempDir()
    try {
      const engine = new IndexContextEngine({ hotWindowTurns: 10 }, new ToolOutputArchive(root))
      for (let turn = 1; turn <= 5; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>稳定摘要 ${turn} 🔒</turn_index>` }))
      }
      engine.overflow('s', 'manual', 0)
      const first = engine.renderImmutableSummaries('s')
      engine.readBack('s', 3)
      engine.readBack('s', 3)
      engine.ingestTurn('s', makeRawTurn(6, { finalAssistantText: '<turn_index>turn six</turn_index>' }))
      engine.overflow('s', 'manual', 0)
      const second = engine.renderImmutableSummaries('s')
      expect(second.startsWith(first)).toBe(true)
      // The bytes of every earlier tag line are unchanged (prefix-stable append-only block).
      const firstLines = first.split('\n')
      const secondLines = second.split('\n')
      expect(secondLines.slice(0, firstLines.length)).toEqual(firstLines)
      // Unicode (Chinese + emoji) survived byte-for-byte.
      expect(second).toContain('稳定摘要 1 🔒')
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('KV Cache stability: plugin freeze mode keeps earlier checkpoint nodes untouched', () => {
  let dataHome: string
  const originalDshHome = process.env.DSH_HOME

  beforeAll(() => {
    dataHome = makeTempDir('dsh-index-library-context-mechanism-kv-')
    process.env.DSH_HOME = dataHome
  })

  afterAll(() => {
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    cleanupTempDir(dataHome)
  })

  it('each freeze batch only replaces the newly archived turns; the prior checkpoint node keeps seq and bytes', async () => {
    let harness: PluginTestHarness | undefined
    try {
      harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 2, indexMaxChars: 120 }, { sessionId: 'kv-session' })
      const { ctx, session, agent } = harness

      const reply = (turn: number) => `work done ${turn} <turn_index>turn ${turn} key result: file-${turn}.ts</turn_index>`

      // Turns 1-4 fill the hot window.
      for (const turn of [1, 2, 3, 4]) {
        beginTurn(session, turn)
        await runPreStep(ctx, agent, turn)
        appendUserMessage(session, `request ${turn}`)
        avatarStep(session, turn, reply(turn))
      }
      expect(session.deriveMessages().length).toBeGreaterThan(0)

      // Turn 4 is the 2n (=4) turn: turns 1-2 freeze at turn/end; pre-step of turn 5 projects C1.
      beginTurn(session, 5)
      await runPreStep(ctx, agent, 5)
      const nodesAfterFirstCheckpoint = [...session.surface.nodes]
      expect(nodesAfterFirstCheckpoint.length).toBeGreaterThan(0)
      const firstCheckpointSeq = nodesAfterFirstCheckpoint[0] as number
      const firstCheckpointEvent = session.eventAt(firstCheckpointSeq as never)
      expect(firstCheckpointEvent?.type).toBe('user/message')
      const firstCheckpointText = checkpointTextOf(session, firstCheckpointSeq)
      const firstCheckpointJson = JSON.stringify(firstCheckpointEvent)
      expect(firstCheckpointText).toContain('<turn_summary turn="1">')
      expect(firstCheckpointText).toContain('<turn_summary turn="2">')
      expect(firstCheckpointText).toContain('turn 1 key result: file-1.ts')
      expect(firstCheckpointText).toContain('turn 2 key result: file-2.ts')
      expect(firstCheckpointText).toContain('<index_context_checkpoint>')

      appendUserMessage(session, 'request 5')
      avatarStep(session, 5, reply(5))

      // Turns 6-7: turn 6 makes [3,4,5,6] hot, so turn 6 ingest archives turns 3-4;
      // pre-step of turn 7 projects C2.
      beginTurn(session, 6)
      await runPreStep(ctx, agent, 6)
      appendUserMessage(session, 'request 6')
      avatarStep(session, 6, reply(6))

      beginTurn(session, 7)
      await runPreStep(ctx, agent, 7)
      const nodesAfterSecondCheckpoint = [...session.surface.nodes]

      // The earlier checkpoint node is still at the front with the exact same seq and bytes.
      expect(nodesAfterSecondCheckpoint[0]).toBe(firstCheckpointSeq)
      expect(JSON.stringify(session.eventAt(firstCheckpointSeq as never))).toBe(firstCheckpointJson)

      // The new checkpoint carries only the newly frozen turns (3 and 4).
      const secondCheckpointSeq = nodesAfterSecondCheckpoint[1] as number
      const secondCheckpointEvent = session.eventAt(secondCheckpointSeq as never)
      expect(secondCheckpointEvent?.type).toBe('user/message')
      const secondCheckpointText = checkpointTextOf(session, secondCheckpointSeq)
      expect(secondCheckpointText).toContain('<turn_summary turn="3">')
      expect(secondCheckpointText).toContain('<turn_summary turn="4">')
      expect(secondCheckpointText).not.toContain('<turn_summary turn="1">')
      expect(secondCheckpointText).not.toContain('<turn_summary turn="2">')

      // The raw append-only log still holds the original turn messages untouched.
      const rawTexts = session.snapshotEvents()
        .filter(event => event.type === 'assistant/message')
        .map(event => JSON.stringify(event))
      expect(rawTexts.some(text => text.includes('turn 1 key result: file-1.ts'))).toBe(true)

      // A read-back of turn 1 bumps its disk recall counter only; it must not
      // rewrite the already-landed checkpoint node.
      const compaction = ctx.compaction as IndexContextCompactionEngine
      const recallBefore = compaction.currentEngine.recallCount('kv-session', 1)
      await executeToolStep(ctx, agent, 7, 1, 'call-read-1', 'get_turn_raw', { turn_id: 1 })
      expect(JSON.stringify(session.eventAt(firstCheckpointSeq as never))).toBe(firstCheckpointJson)
      expect(compaction.currentEngine.recallCount('kv-session', 1)).toBe(recallBefore + 1)
      expect(compaction.currentEngine.summaryOf('kv-session', 1)?.text).toBe('turn 1 key result: file-1.ts')

      await finishTurnAfterTool(session, 7, 2, `done 7 <turn_index>turn 7 summary</turn_index>`)

      // The prefix still begins with the untouched checkpoint (verified through derived text).
      const derived = derivedText(session)
      expect(derived.indexOf('<turn_summary turn="1">')).toBeLessThan(derived.indexOf('<turn_summary turn="3">'))
      expect(derived).toContain('turn 1 key result: file-1.ts')
    } finally {
      await harness?.dispose()
    }
  })
})

/** Extract the plain text of one user/message checkpoint node. */
function checkpointTextOf(session: Parameters<typeof finishTurn>[0], seq: number): string {
  const event = session.eventAt(seq as never)
  if (event?.type !== 'user/message') return ''
  return event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
}

/** Append a single-step turn's final assistant message and close the turn. */
function avatarStep(session: Parameters<typeof finishTurn>[0], turn: number, reply: string): void {
  finishTurn(session, turn, 1, reply)
}

/** Finish a turn after a tool step (step 2 is the final assistant step). */
async function finishTurnAfterTool(session: Parameters<typeof finishTurn>[0], turn: number, step: number, reply: string): Promise<void> {
  await Promise.resolve(session)
  finishTurn(session, turn, step, reply)
}

// Keep the unused import referenced for readers of this test file.
void appendToolStep

describe('KV Cache byte-locked prefix: P2.startsWith(P1) and zero weight pollution', () => {
  it('the immutable region of batch k+1 starts byte-for-byte with batch k, even after a read-back', async () => {
    let harness: PluginTestHarness | undefined
    try {
      // freeze n=2 -> capacity 2n = 4: turn 4 freezes 1-2, turn 6 freezes 3-4, ...
      harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 2, indexMaxChars: 120 }, { sessionId: 'byte-prefix' })
      const { ctx, session, agent } = harness
      const compaction = ctx.compaction as IndexContextCompactionEngine
      const reply = (turn: number) => `done ${turn} <turn_index>key result file-${turn}.ts</turn_index>`

      const runTurn = async (turn: number): Promise<void> => {
        beginTurn(session, turn)
        await runPreStep(ctx, agent, turn)
        appendUserMessage(session, `request ${turn}`)
        finishTurn(session, turn, 1, reply(turn))
      }

      // Turns 1-3 stay hot; turn 4 is the 2n turn and freezes turns 1-2 at its end.
      await runTurn(1)
      await runTurn(2)
      await runTurn(3)
      expect(compaction.currentEngine.archivedTurns('byte-prefix')).toEqual([])

      // Turn 4 reads turn 2 back three times; the read-back anchor is captured for
      // turn 4's summary, while the disk counter moves and frozen bytes do not.
      beginTurn(session, 4)
      await runPreStep(ctx, agent, 4)
      for (let round = 0; round < 3; round += 1) {
        await executeToolStep(ctx, agent, 4, round + 1, `call-read-${round}`, 'get_turn_raw', { turn_id: 2 })
      }
      expect(compaction.currentEngine.recallCount('byte-prefix', 2)).toBe(3)
      finishTurn(session, 4, 4, reply(4))
      expect(compaction.currentEngine.archivedTurns('byte-prefix')).toEqual([1, 2])
      expect(compaction.currentEngine.hotTurns('byte-prefix')).toEqual([3, 4])

      // P1: the frozen summary block of batch 1.
      const p1 = compaction.currentEngine.renderImmutableSummaries('byte-prefix')
      expect(p1).toContain('<turn_summary turn="1">')
      expect(p1).toContain('<turn_summary turn="2">')
      // The prefix carries no dynamic statistic or score.
      expect(p1).not.toContain('archived turns:')
      expect(p1).not.toContain('[weight')

      // Turn 5: pre-step projects C1; another read-back leaves the frozen bytes identical.
      beginTurn(session, 5)
      await runPreStep(ctx, agent, 5)
      await executeToolStep(ctx, agent, 5, 1, 'call-read-after-freeze', 'get_turn_raw', { turn_id: 2 })
      expect(compaction.currentEngine.recallCount('byte-prefix', 2)).toBe(4)
      expect(compaction.currentEngine.renderImmutableSummaries('byte-prefix')).toBe(p1)
      finishTurn(session, 5, 2, reply(5))

      // Turn 6 makes [3,4,5,6] hot (capacity 4), so it freezes the oldest n=2 turns -> 3 and 4.
      await runTurn(6)
      expect(compaction.currentEngine.archivedTurns('byte-prefix')).toEqual([1, 2, 3, 4])
      expect(compaction.currentEngine.hotTurns('byte-prefix')).toEqual([5, 6])

      // P2: the whole immutable region must start with P1 byte-for-byte.
      const p2 = compaction.currentEngine.renderImmutableSummaries('byte-prefix')
      expect(p2.startsWith(p1)).toBe(true)
      expect(p2).not.toContain('[weight')
      // The read-back anchor the code wrote into the new summary: turn 4 read turn 2.
      const lines = p2.split('\n')
      const turnFour = lines.find(line => line.startsWith('<turn_summary turn="4">')) ?? ''
      expect(turnFour).toContain('[回读: Turn 2]')
      expect(p1).not.toContain('[回读:')
    } finally {
      await harness?.dispose()
    }
  })

  it('freeze 2n boundary: no prefix change before 2n, one batch freeze at the end of turn 2n', async () => {
    let harness: PluginTestHarness | undefined
    try {
      // n=3 -> capacity 2n = 6: turn 6 freezes 1-3, turns 4-6 stay hot.
      harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 3, indexMaxChars: 120 }, { sessionId: 'window-2n' })
      const { ctx, session, agent } = harness
      const compaction = ctx.compaction as IndexContextCompactionEngine
      const reply = (turn: number) => `done ${turn} <turn_index>summary ${turn}</turn_index>`

      const runTurn = async (turn: number): Promise<void> => {
        beginTurn(session, turn)
        await runPreStep(ctx, agent, turn)
        appendUserMessage(session, `request ${turn}`)
        finishTurn(session, turn, 1, reply(turn))
      }

      for (let turn = 1; turn <= 5; turn += 1) {
        await runTurn(turn)
        expect(compaction.currentEngine.archivedTurns('window-2n')).toEqual([])
        expect(compaction.currentEngine.renderImmutableSummaries('window-2n')).toBe('')
      }
      expect(compaction.currentEngine.hotTurns('window-2n')).toEqual([1, 2, 3, 4, 5])

      await runTurn(6)
      expect(compaction.currentEngine.archivedTurns('window-2n')).toEqual([1, 2, 3])
      expect(compaction.currentEngine.hotTurns('window-2n')).toEqual([4, 5, 6])
      const p = compaction.currentEngine.renderImmutableSummaries('window-2n')
      expect(p).toContain('<turn_summary turn="1">')
      expect(p).toContain('<turn_summary turn="3">')
      expect(p).not.toContain('<turn_summary turn="4">')
    } finally {
      await harness?.dispose()
    }
  })
})
