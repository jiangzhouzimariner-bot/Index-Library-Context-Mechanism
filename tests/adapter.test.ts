/**
 * Host-neutral adapter tests.
 *
 * Exercises the generic `IndexContextRuntime` end to end without any harness
 * runtime: normalized turn events, freeze-batch checkpoints, overflow and
 * manual packs, the tool-output guard, transient read folding, the three
 * retrieval tools, and snapshot persistence.
 */
import { describe, expect, it } from 'vitest'
import { IndexContextRuntime, resolveRuntimeConfig } from '../src/adapter/runtime.js'
import type { AdapterTurnEvent, IndexContextHost } from '../src/adapter/types.js'
import { makeTempDir, cleanupTempDir } from './helpers.js'

function newRuntime(root: string, config: Record<string, unknown> = {}, host?: IndexContextHost): IndexContextRuntime {
  return new IndexContextRuntime({ dataDir: root, ...config }, host === undefined ? {} : { host })
}

/** Drive one complete turn through the normalized event vocabulary. */
async function runTurn(rt: IndexContextRuntime, sessionId: string, turn: number, options: {
  userText?: string
  reply?: string
  tools?: readonly { callId: string; name: string; arguments: string; output: string; isError?: boolean }[]
} = {}): ReturnType<IndexContextRuntime['ingestEvent']> {
  const events: AdapterTurnEvent[] = [{ type: 'turn/start', turn, time: turn * 1000 }]
  await rt.ingestEvent(sessionId, events[0] as AdapterTurnEvent)
  await rt.ingestEvent(sessionId, { type: 'user/message', text: options.userText ?? `request ${turn}` })
  for (const tool of options.tools ?? []) {
    await rt.ingestEvent(sessionId, { type: 'tool/call', turn, callId: tool.callId, toolName: tool.name, text: tool.arguments })
    await rt.ingestEvent(sessionId, { type: 'tool/result', turn, callId: tool.callId, text: tool.output, isError: tool.isError === true })
  }
  await rt.ingestEvent(sessionId, {
    type: 'assistant/message',
    turn,
    text: options.reply ?? `r${turn} <turn_index>summary ${turn}</turn_index>`,
  })
  return await rt.ingestEvent(sessionId, { type: 'turn/end', turn, time: turn * 1000 + 500 })
}

describe('IndexContextRuntime: configuration and host hooks', () => {
  it('resolves defaults and hands the prompt + tools to the host', async () => {
    const root = makeTempDir()
    try {
      const resolved = resolveRuntimeConfig({ dataDir: root })
      expect(resolved.mode).toBe('freeze')
      expect(resolved.hotWindowTurns).toBe(4)
      expect(resolved.indexMaxChars).toBe(200)
      expect(resolved.strictGrounding).toBe(true)
      expect(resolved.maxSessions).toBe(32)
      expect(resolved.toolOutputMaxBytes).toBe(2048)
      expect(resolved.persistDebounceMs).toBe(50)
      expect(() => resolveRuntimeConfig({ persistDebounceMs: -1, dataDir: root })).toThrow(/persistDebounceMs/)
      expect(() => resolveRuntimeConfig({ hotWindowTurns: 0, dataDir: root })).toThrow(/hotWindowTurns/)

      let prompt = ''
      let registered: string[] = []
      const rt = newRuntime(root, {}, {
        setSystemPrompt: text => { prompt = text },
        registerTools: tools => { registered = tools.map(tool => tool.name) },
      })
      const tools = rt.mount()
      expect(prompt).toContain('<turn_index>...</turn_index>')
      expect(prompt).toContain('Strict Grounding Rule')
      expect(registered).toEqual(['open_library', 'get_turn_raw', 'read_archived_output'])
      expect(tools.map(tool => tool.name)).toEqual(['open_library', 'get_turn_raw', 'read_archived_output'])
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: turn ingestion and freeze batches', () => {
  it('freeze with n=2 ingests turns verbatim, freezes turns 1-2 at the end of turn 4 (2n), and projects one append-only checkpoint', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 2, indexMaxChars: 120 })
      expect((await runTurn(rt, 's', 1)).archivedTurnIds).toEqual([])
      expect((await runTurn(rt, 's', 2)).archivedTurnIds).toEqual([])
      expect((await runTurn(rt, 's', 3)).archivedTurnIds).toEqual([])
      expect(rt.engine.hotTurns('s')).toEqual([1, 2, 3])

      const fourth = await runTurn(rt, 's', 4)
      expect(fourth.archivedTurnIds).toEqual([1, 2])
      expect(fourth.pendingCheckpointTurns).toEqual([1, 2])
      expect(rt.engine.hotTurns('s')).toEqual([3, 4])

      const step = await rt.beforeStep('s', { turn: 5 })
      expect(step.checkpoint).toBeDefined()
      expect(step.checkpoint?.kind).toBe('checkpoint')
      expect(step.checkpoint?.reason).toBe('freeze')
      expect(step.checkpoint?.replaceAllArchived).toBe(false)
      expect(step.checkpoint?.turnIds).toEqual([1, 2])
      expect(step.checkpoint?.text).toContain('<turn_summary turn="1">')
      expect(step.checkpoint?.text).toContain('<turn_summary turn="2">')
      expect(step.checkpoint?.text).not.toContain('<turn_summary turn="3">')
      // Nothing pending anymore.
      expect((await rt.beforeStep('s', { turn: 5 })).checkpoint).toBeUndefined()
      expect(rt.hasPending('s')).toBe(false)
      await rt.unload()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('rolling archives the oldest turn past the window on every turn', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'rolling', hotWindowTurns: 2, indexMaxChars: 120 })
      expect((await runTurn(rt, 's', 1)).archivedTurnIds).toEqual([])
      expect((await runTurn(rt, 's', 2)).archivedTurnIds).toEqual([])
      expect((await runTurn(rt, 's', 3)).archivedTurnIds).toEqual([1])
      expect(rt.engine.hotTurns('s')).toEqual([2, 3])
      const checkpoint = await rt.flushPending('s')
      expect(checkpoint?.text).toContain('<turn_summary turn="1">')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('records successful get_turn_raw calls as the code-authored read-back anchor', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 200 })
      await runTurn(rt, 's', 1)
      await runTurn(rt, 's', 2)
      // Turn 3 reads turn 1 back through a successful get_turn_raw call.
      await runTurn(rt, 's', 3, {
        tools: [{ callId: 'call-raw-1', name: 'get_turn_raw', arguments: '{"turn_id":1}', output: 'raw text' }],
        reply: 'continued <turn_index>resumed after reading turn 1</turn_index>',
      })
      await runTurn(rt, 's', 4, { reply: 'four <turn_index>summary 4</turn_index>' })
      const summary = rt.engine.summaryOf('s', 3)
      expect(summary?.archived).toBe(true)
      expect(summary?.text.startsWith('[回读: Turn 1]')).toBe(true)
      expect(summary?.recalledTurnIds).toEqual([1])
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: overflow and manual packs', () => {
  it('handleOverflow adopts missed turns, packs one library, and returns retry + a replacement checkpoint', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
      await runTurn(rt, 's', 1)
      await runTurn(rt, 's', 2)
      // Turn 3 starts and is interrupted before turn/end; its content is only in the host log.
      const log: AdapterTurnEvent[] = [
        { type: 'turn/start', turn: 1 },
        { type: 'user/message', text: 'request 1' },
        { type: 'assistant/message', turn: 1, text: 'r1 <turn_index>summary 1</turn_index>' },
        { type: 'turn/end', turn: 1 },
        { type: 'turn/start', turn: 2 },
        { type: 'user/message', text: 'request 2' },
        { type: 'assistant/message', turn: 2, text: 'r2 <turn_index>summary 2</turn_index>' },
        { type: 'turn/end', turn: 2 },
        { type: 'turn/start', turn: 3 },
        { type: 'user/message', text: 'interrupted request 3' },
        { type: 'assistant/message', turn: 3, text: 'partial answer 3' },
      ]
      const result = await rt.handleOverflow('s', log)
      expect(result.compacted).toBe(true)
      expect(result.retry).toBe(true)
      expect(result.checkpoint?.replaceAllArchived).toBe(true)
      expect(result.checkpoint?.reason).toBe('overflow')
      expect(result.checkpoint?.turnIds).toEqual([1, 2, 3])
      expect(result.checkpoint?.text).toContain('<library_index>')
      expect(result.checkpoint?.text).toContain('lib_1-2 · turns 1-2')
      expect(result.checkpoint?.text).not.toContain('lib_1-3')
      // Earlier turns are folded into the library; the interrupted turn's
      // summary stays resident as an immutable Tier-1 tag.
      expect(result.checkpoint?.text).toContain('<immutable_turn_summaries>')
      expect(result.checkpoint?.text).toContain('<turn_summary turn="3">')
      expect(result.checkpoint?.text).toContain('(turn was interrupted before it finished)')
      expect(result.checkpoint?.text).not.toContain('<turn_summary turn="1">')
      expect(rt.engine.libraries('s')).toHaveLength(1)
      expect(rt.engine.libraries('s')[0]?.libraryId).toBe('lib_1-2')
      expect(rt.engine.libraries('s')[0]?.turnIds).toEqual([1, 2])
      expect(rt.engine.hasRawTurn('s', 3)).toBe(true)
      expect(rt.engine.summaryOf('s', 3)?.text).toContain('interrupted')
      const raw = rt.engine.getTurnRaw('s', 3, { offset: 1, limit: 100 })
      expect(raw?.text).toContain('interrupted request 3')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('compactNow merges libraries sideways and returns retry=false', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10, indexMaxChars: 120 })
      await runTurn(rt, 's', 1)
      await runTurn(rt, 's', 2)
      const first = await rt.compactNow('s')
      expect(first.compacted).toBe(true)
      expect(first.retry).toBe(false)
      expect(first.checkpoint?.text).toContain('lib_1-2')
      await runTurn(rt, 's', 3)
      const second = await rt.compactNow('s')
      expect(second.checkpoint?.text).toContain('lib_1-3')
      expect(rt.engine.libraries('s')).toHaveLength(1)
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: tool-output guard and transient read folding', () => {
  it('archives oversized outputs, exempts retrieval tools, and pages archived output back', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10 })
      const small = await rt.guardToolOutput('s', { toolName: 'bash', callId: 'c1', text: 'tiny' })
      expect(small).toEqual({ archived: false, content: 'tiny' })
      const bigText = Array.from({ length: 120 }, (_, i) => `line ${i + 1}: ${'payload '.repeat(10)}`).join('\n')
      const big = await rt.guardToolOutput('s', { toolName: 'bash', callId: 'c2', text: bigText })
      expect(big.archived).toBe(true)
      expect(big.content).toContain('[tool output archived: tool=bash;')
      expect(big.content).toContain('archive_id=arc_')
      expect(big.content).toContain('Head preview:')
      expect(big.content).toContain('Tail preview:')
      const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(big.content)?.[1] as string
      expect(archiveId).toMatch(/^arc_/)

      // Retrieval tools are never archived (no recursive archiving).
      const huge = 'y'.repeat(5000)
      const exempt = await rt.guardToolOutput('s', { toolName: 'get_turn_raw', callId: 'c3', text: huge })
      expect(exempt).toEqual({ archived: false, content: huge })

      const tool = rt.tools().find(item => item.name === 'read_archived_output')
      expect(tool).toBeDefined()
      const page = await tool?.execute('s', { archive_id: archiveId, offset: 2, limit: 2 })
      expect(page?.found).toBe(true)
      expect(page?.text).toContain('Lines 2-3 of 120')
      const keyword = await tool?.execute('s', { archive_id: archiveId, keyword: 'line 77' })
      expect(keyword?.text).toContain('Keyword "line 77" matches')
      const missing = await tool?.execute('s', { archive_id: 'arc_111111111111_222222' })
      expect(missing?.found).toBe(false)
      expect(missing?.text).toContain('was not found')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('beforeStep folds earlier transient read results once and never same-turn results', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10 })
      const reads = [
        { turnId: 1, callId: 'old-open', toolName: 'open_library' },
        { turnId: 1, callId: 'old-raw', toolName: 'get_turn_raw' },
        { turnId: 1, callId: 'plain', toolName: 'bash' },
        { turnId: 3, callId: 'same-turn', toolName: 'open_library' },
      ]
      const first = await rt.beforeStep('s', { turn: 3, readResults: reads })
      expect(first.folds.map(item => item.callId)).toEqual(['old-open', 'old-raw'])
      expect(first.instructions.map(item => item.kind)).toEqual(['fold-read', 'fold-read'])
      expect(first.folds[0]?.text).toContain('[ephemeral read folded (turn 1): open_library')
      expect(first.folds[0]?.text).toContain('Call the tool again if you need that data.')
      // Idempotent: already-folded call ids are skipped.
      expect((await rt.beforeStep('s', { turn: 4, readResults: reads })).folds.map(item => item.callId)).toEqual(['same-turn'])
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: tools and snapshot persistence', () => {
  it('serves open_library, get_turn_raw paging, and recall ordering', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 160 })
      await runTurn(rt, 's', 1, { reply: 'one <turn_index>parser refactor plan alpha</turn_index>' })
      await runTurn(rt, 's', 2, { reply: 'two <turn_index>parser rewrite beta</turn_index>' })
      await runTurn(rt, 's', 3, { reply: 'three <turn_index>parser tests gamma</turn_index>' })
      await rt.guardToolOutput('s', { toolName: 'bash', callId: 'big', text: 'Z'.repeat(4000) })
      const tools = Object.fromEntries(rt.tools().map(tool => [tool.name, tool]))
      const rawTool = tools.get_turn_raw
      const openTool = tools.open_library
      expect(rawTool).toBeDefined()
      expect(openTool).toBeDefined()

      const missing = await rawTool?.execute('s', { turn_id: 999 })
      expect(missing?.found).toBe(false)
      expect(missing?.text).toContain('does not exist')
      expect(await rawTool?.execute('s', {})).toMatchObject({ found: false })

      for (let round = 0; round < 3; round += 1) {
        const raw = await rawTool?.execute('s', { turn_id: 2 })
        expect(raw?.found).toBe(true)
        expect(raw?.text).toContain('USER:')
        expect(raw?.text).toContain('parser rewrite')
      }
      expect(rt.engine.recallCount('s', 2)).toBe(3)
      await rt.compactNow('s')
      const opened = await openTool?.execute('s', { library_id: 'lib_1-3' })
      expect(opened?.found).toBe(true)
      expect(opened?.text).toContain('most recalled first')
      expect(opened?.text).toContain('recalled 3x')
      expect((opened?.text ?? '').indexOf('turn 2')).toBeLessThan((opened?.text ?? '').indexOf('turn 1'))
      // Expanding a library is a directory lookup: it does not bump per-turn counters.
      expect(rt.engine.recallCount('s', 1)).toBe(0)
      const unknown = await openTool?.execute('s', { library_id: 'lib_9-9' })
      expect(unknown?.found).toBe(false)
      expect(unknown?.text).toContain('Unknown library_id')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('persists snapshots, restores lazily after dispose, and awaits writes on unload', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      await runTurn(rt, 'persist-session', 1)
      await runTurn(rt, 'persist-session', 2)
      expect(rt.engine.archivedTurns('persist-session')).toEqual([1])
      const checkpoint = rt.engine.renderCheckpoint('persist-session')
      const recall = rt.engine.recallCount('persist-session', 1)
      rt.engine.readBack('persist-session', 1)
      await rt.flushSession('persist-session')
      expect(rt.engine.hasSession('persist-session')).toBe(true)

      // Disposing flushes the snapshot through the eviction listener and frees memory.
      await rt.disposeSession('persist-session')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(rt.engine.hasSession('persist-session')).toBe(false)

      // A fresh runtime restores lazily from disk.
      const again = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      await again.ensureState('persist-session')
      expect(again.engine.hasSession('persist-session')).toBe(true)
      expect(again.engine.archivedTurns('persist-session')).toEqual([1])
      expect(again.engine.renderCheckpoint('persist-session')).toContain('<turn_summary turn="1">')
      expect(again.engine.recallCount('persist-session', 1)).toBe(recall + 1)
      expect(again.engine.renderCheckpoint('persist-session')).toBe(checkpoint)
      await again.unload()
    } finally {
      cleanupTempDir(root)
    }
  })
})
