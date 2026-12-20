/**
 * Regression tests for the generic runtime lifecycle: hydration, persistence,
 * overflow completion, hooks, scoping, and cleanup.
 */
import { describe, expect, it } from 'vitest'
import { IndexContextRuntime } from '../src/adapter/runtime.js'
import type { AdapterTurnEvent, IndexContextHost } from '../src/adapter/types.js'
import { cleanupTempDir, makeTempDir } from './helpers.js'

function newRuntime(root: string, config: Record<string, unknown> = {}, host?: IndexContextHost): IndexContextRuntime {
  return new IndexContextRuntime({ dataDir: root, ...config }, host === undefined ? {} : { host })
}

async function runTurn(rt: IndexContextRuntime, sessionId: string, turn: number, options: {
  userText?: string
  reply?: string
  tools?: readonly { callId: string; name: string; arguments: string; output: string; isError?: boolean }[]
} = {}): Promise<Awaited<ReturnType<IndexContextRuntime['ingestEvent']>>> {
  await rt.ingestEvent(sessionId, { type: 'turn/start', turn, time: turn * 1000 } as AdapterTurnEvent)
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

describe('IndexContextRuntime: hydration and persistence', () => {
  it('restores persisted state automatically in ingestEvent, tools, beforeStep, and packs', async () => {
    const root = makeTempDir()
    try {
      const first = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      await runTurn(first, 's', 1, { reply: 'one <turn_index>idx one</turn_index>' })
      await runTurn(first, 's', 2, { reply: 'two <turn_index>idx two</turn_index>' })
      await first.unload()
      expect(first.engine.hasSession('s')).toBe(false)

      const second = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      const rawTool = second.tools().find(tool => tool.name === 'get_turn_raw')
      const page = await rawTool?.execute('s', { turn_id: 1 })
      expect(page?.found).toBe(true)
      expect(second.engine.archivedTurns('s')).toEqual([1])
      await runTurn(second, 's', 3)
      expect(second.engine.ledgerSize('s')).toBe(3)
      expect(second.engine.archivedTurns('s')).toEqual([1, 2])
      await second.unload()

      const third = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      const step = await third.beforeStep('s', { turn: 4 })
      expect(step.instructions).toEqual([])
      expect(third.engine.ledgerSize('s')).toBe(3)
      await third.unload()

      const fourth = newRuntime(root, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 })
      const packed = await fourth.compactNow('s')
      expect(packed.compacted).toBe(true)
      expect(fourth.engine.ledgerSize('s')).toBe(3)
      await fourth.unload()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('persists collision packs and get_turn_raw recall bumps to disk', async () => {
    const root = makeTempDir()
    try {
      const first = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
      await runTurn(first, 's', 1, { reply: 'one <turn_index>idx one</turn_index>' })
      await runTurn(first, 's', 2, { reply: 'two <turn_index>idx two</turn_index>' })
      const packed = await first.handleOverflow('s')
      expect(packed.compacted).toBe(true)
      expect(packed.checkpoint?.text).toContain('lib_1-2')

      const second = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
      await second.ensureState('s')
      expect(second.engine.libraries('s').map(library => library.libraryId)).toEqual(['lib_1-2'])
      expect(second.engine.archivedTurns('s')).toEqual([1, 2])
      const rawTool = second.tools().find(tool => tool.name === 'get_turn_raw')
      expect((await rawTool?.execute('s', { turn_id: 1 }))?.found).toBe(true)

      const third = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 })
      await third.ensureState('s')
      expect(third.engine.recallCount('s', 1)).toBe(1)
      expect(third.engine.libraries('s')).toHaveLength(1)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('serializes a completed open turn after overflow and recovers live partial turns without logEvents', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 })
      await runTurn(rt, 's', 1)
      await runTurn(rt, 's', 2)
      await rt.ingestEvent('s', { type: 'turn/start', turn: 3 })
      await rt.ingestEvent('s', { type: 'user/message', text: 'interrupted request 3' })
      await rt.ingestEvent('s', { type: 'assistant/message', turn: 3, text: 'partial answer 3' })

      const overflow = await rt.handleOverflow('s')
      expect(overflow.compacted).toBe(true)
      expect(overflow.retry).toBe(true)
      expect(overflow.checkpoint?.text).toContain('<turn_summary turn="3">')
      expect(overflow.checkpoint?.text).toContain('(turn was interrupted before it finished)')
      expect(rt.engine.getTurnRaw('s', 3, { offset: 1, limit: 100 })?.text).toContain('partial answer 3')

      await rt.ingestEvent('s', { type: 'assistant/message', turn: 3, text: 'final answer after retry <turn_index>final index</turn_index>' })
      await rt.ingestEvent('s', { type: 'turn/end', turn: 3 })
      const raw = rt.engine.getTurnRaw('s', 3, { offset: 1, limit: 100 })?.text ?? ''
      expect(raw).toContain('partial answer 3')
      expect(raw).toContain('final answer after retry')

      const second = await rt.handleOverflow('s')
      expect(second.compacted).toBe(true)
      expect(second.checkpoint?.text).not.toContain('(turn was interrupted before it finished)')
      const repeat = await rt.handleOverflow('s')
      expect(repeat.compacted).toBe(false)
      expect(repeat.retry).toBe(false)
      expect(repeat.checkpoint).toBeUndefined()
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: host hooks and repeated packs', () => {
  it('omits the main-model turn-index contract when a summarizeTurn hook is mounted', async () => {
    const root = makeTempDir()
    try {
      let prompt = ''
      const rt = newRuntime(root, { hotWindowTurns: 10, strictGrounding: true }, {
        setSystemPrompt: text => { prompt = text },
        summarizeTurn: async () => undefined,
      })
      rt.mount()
      expect(prompt).toContain('Strict Grounding Rule')
      expect(prompt).not.toContain('Turn Index Contract')
      expect(prompt).not.toContain('<turn_index>')
      await rt.unload()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('asks the summarizeTurn hook to write every pending Tier-1 summary when the contract is off', async () => {
    const root = makeTempDir()
    try {
      const calls: number[] = []
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, {
        summarizeTurn: async ({ turn }) => {
          calls.push(turn.turnId)
          return `model summary ${turn.turnId}`
        },
      })
      expect(rt.systemPromptText()).not.toContain('<turn_index>')
      await runTurn(rt, 's', 1, { reply: 'reply one without a tag' })
      expect(rt.engine.summaryOf('s', 1)?.source).toBe('fallback')
      await rt.beforeStep('s', { turn: 2 })
      expect(calls).toEqual([1])
      expect(rt.engine.summaryOf('s', 1)).toMatchObject({ text: 'model summary 1', source: 'model' })

      await runTurn(rt, 's', 2, { reply: 'reply two without a tag' })
      await rt.beforeStep('s', { turn: 3 })
      expect(calls).toEqual([1, 2])
      expect(rt.engine.summaryOf('s', 2)).toMatchObject({ text: 'model summary 2', source: 'model' })
      expect(rt.engine.fallbackPendingTurns('s')).toEqual([])
    } finally {
      cleanupTempDir(root)
    }
  })

  it('backfills a missing Tier-1 summary at beforeStep with the host callback', async () => {
    const root = makeTempDir()
    try {
      const calls: number[] = []
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, {
        summarizeTurn: async ({ turn }) => {
          calls.push(turn.turnId)
          return '  Model backfilled turn 1 summary  '
        },
      })
      await runTurn(rt, 's', 1, { reply: 'partial answer without a tag' })
      expect(rt.engine.summaryOf('s', 1)?.source).toBe('fallback')
      await rt.beforeStep('s', { turn: 2 })
      expect(calls).toEqual([1])
      expect(rt.engine.summaryOf('s', 1)).toMatchObject({
        text: 'Model backfilled turn 1 summary',
        source: 'model',
      })
      expect(rt.engine.fallbackPendingTurns('s')).toEqual([])
    } finally {
      cleanupTempDir(root)
    }
  })

  it('uses a model-written library index once and keeps repeated compactNow as a no-op', async () => {
    const root = makeTempDir()
    try {
      let calls = 0
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, {
        summarizeLibrary: async ({ from, to, members }) => {
          calls += 1
          expect(from).toBe(1)
          expect(to).toBe(2)
          expect(members.map(member => member.turnId)).toEqual([1, 2])
          return '  Model   library index  '
        },
      })
      await runTurn(rt, 's', 1)
      await runTurn(rt, 's', 2)
      const first = await rt.compactNow('s')
      expect(first.compacted).toBe(true)
      expect(first.checkpoint?.text).toContain('Model library index')
      expect(rt.engine.libraries('s')[0]).toMatchObject({ name: 'Model library index', source: 'model' })
      expect(calls).toBe(1)
      const again = await rt.compactNow('s')
      expect(again.compacted).toBe(false)
      expect(again.retry).toBe(false)
      expect(calls).toBe(1)
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: tool scoping, anchors, and event ownership', () => {
  it('denies cross-session read_archived_output', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10 })
      const big = await rt.guardToolOutput('session-A', { toolName: 'bash', callId: 'c1', text: 'secret-A '.repeat(500) })
      expect(big.archived).toBe(true)
      const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(big.content)?.[1] as string
      const tool = rt.tools().find(item => item.name === 'read_archived_output')
      expect((await tool?.execute('session-B', { archive_id: archiveId }))?.found).toBe(false)
      expect((await tool?.execute('session-A', { archive_id: archiveId }))?.found).toBe(true)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('canonicalizes string turn_id for recall anchors and ignores not-found reads', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 })
      await runTurn(rt, 's', 1, { reply: 'one <turn_index>one</turn_index>' })
      const rawTool = rt.tools().find(item => item.name === 'get_turn_raw')
      expect((await rawTool?.execute('s', { turn_id: '1' }))?.found).toBe(true)
      await runTurn(rt, 's', 2, {
        tools: [{ callId: 'raw-1', name: 'get_turn_raw', arguments: '{"turn_id":"1"}', output: 'raw one' }],
        reply: 'resumed <turn_index>resumed turn 2</turn_index>',
      })
      expect(rt.engine.summaryOf('s', 2)?.text.startsWith('[回读: Turn 1] ')).toBe(true)
      await runTurn(rt, 's', 3, {
        tools: [{ callId: 'raw-missing', name: 'get_turn_raw', arguments: '{"turn_id":999}', output: "Turn 999 does not exist in this session's cold ledger." }],
        reply: 'missing <turn_index>missing turn 3</turn_index>',
      })
      const summary = rt.engine.summaryOf('s', 3)
      expect(summary?.recalledTurnIds).toEqual([])
      expect(summary?.text).not.toContain('[回读:')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('filters mismatched event turns and adopts a previous open builder as partial on a new turn/start', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 200 })
      await rt.ingestEvent('s', { type: 'turn/start', turn: 1 })
      await rt.ingestEvent('s', { type: 'user/message', text: 'request 1' })
      await rt.ingestEvent('s', { type: 'assistant/message', turn: 2, text: 'WRONG TURN EVENT' })
      await rt.ingestEvent('s', { type: 'assistant/message', turn: 1, text: 'answer 1 <turn_index>one</turn_index>' })
      await rt.ingestEvent('s', { type: 'turn/end', turn: 1 })
      expect(rt.engine.getTurnRaw('s', 1, { offset: 1, limit: 100 })?.text).not.toContain('WRONG TURN EVENT')

      await rt.ingestEvent('s', { type: 'turn/start', turn: 2 })
      await rt.ingestEvent('s', { type: 'user/message', text: 'interrupted turn 2' })
      await rt.ingestEvent('s', { type: 'assistant/message', turn: 2, text: 'partial answer 2' })
      await runTurn(rt, 's', 3)
      expect(rt.engine.hasRawTurn('s', 2)).toBe(true)
      expect(rt.engine.isPartialTurn('s', 2)).toBe(true)
      expect(rt.engine.getTurnRaw('s', 2, { offset: 1, limit: 100 })?.text).toContain('partial answer 2')
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: dispose, eviction, host mount, and cleanup', () => {
  it('disposeSession waits for in-flight guard work and never overwrites the snapshot with an empty state', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10 })
      await runTurn(rt, 's', 1)
      const guard = rt.guardToolOutput('s', { toolName: 'bash', callId: 'big', text: 'x'.repeat(8000) })
      await rt.disposeSession('s')
      await guard
      expect(rt.engine.hasSession('s')).toBe(false)
      const next = newRuntime(root, { mode: 'freeze', hotWindowTurns: 10 })
      await next.ensureState('s')
      expect(next.engine.ledgerSize('s')).toBe(1)
      expect(next.engine.getTurnRaw('s', 1, { offset: 1, limit: 20 })?.text).toContain('request 1')
      await next.unload()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('keeps and restores a pending freeze batch across maxSessions eviction', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { maxSessions: 1, mode: 'freeze', hotWindowTurns: 2, indexMaxChars: 120 })
      for (let turn = 1; turn <= 4; turn += 1) await runTurn(rt, 'A', turn)
      expect(rt.pendingTurns('A')).toEqual([1, 2])
      expect(rt.engine.hotTurns('A')).toEqual([3, 4])
      await runTurn(rt, 'B', 1)
      expect(rt.engine.hasSession('A')).toBe(false)
      const step = await rt.beforeStep('A', { turn: 5 })
      expect(step.checkpoint?.turnIds).toEqual([1, 2])
      expect(step.checkpoint?.text).toContain('<turn_summary turn="1">')
      expect(rt.engine.hasSession('A')).toBe(true)
      await rt.unload()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('calls host.setSystemPrompt once on mount and clears engine sessions on unload', async () => {
    const root = makeTempDir()
    try {
      let prompts = 0
      const rt = newRuntime(root, { hotWindowTurns: 10 }, {
        setSystemPrompt: () => { prompts += 1 },
        registerTools: () => {},
      })
      rt.mount()
      expect(prompts).toBe(1)
      await runTurn(rt, 's', 1)
      await rt.unload()
      expect(rt.engine.hasSession('s')).toBe(false)
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextRuntime: raw paging and guarded-output losslessness', () => {
  it('pages a long raw turn with continuation offsets', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10, indexMaxChars: 160 })
      const longUser = Array.from({ length: 150 }, (_, index) => `request line ${index + 1}`).join('\n')
      await runTurn(rt, 's', 1, { userText: longUser, reply: 'done <turn_index>long turn done</turn_index>' })
      const rawTool = rt.tools().find(tool => tool.name === 'get_turn_raw')
      const first = await rawTool?.execute('s', { turn_id: 1 })
      expect(first?.found).toBe(true)
      expect(first?.text).toContain('lines 1-120 of')
      expect(first?.text).toContain('offset=121')
      expect(first?.text).toContain('request line 1')
      const second = await rawTool?.execute('s', { turn_id: 1, offset: 121 })
      expect(second?.found).toBe(true)
      expect(second?.text).toContain('lines 121-')
      expect(second?.text).toContain('request line 150')
      expect(second?.text).toContain('End of turn.')
      expect(rt.engine.recallCount('s', 1)).toBe(2)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('keeps a guarded oversized tool output lossless in the raw turn record', async () => {
    const root = makeTempDir()
    try {
      const rt = newRuntime(root, { hotWindowTurns: 10, indexMaxChars: 160 })
      const bigOutput = Array.from({ length: 80 }, (_, index) => `row ${index + 1}: ${'data '.repeat(15)}`).join('\n')
      const guarded = await rt.guardToolOutput('s', { toolName: 'bash', callId: 'call-big', text: bigOutput })
      expect(guarded.archived).toBe(true)
      const archiveId = /archive_id=(arc_[a-f0-9]{12}_[a-f0-9]{6})/.exec(guarded.content)?.[1] as string
      await runTurn(rt, 's', 1, {
        tools: [{ callId: 'call-big', name: 'bash', arguments: '{}', output: bigOutput }],
        reply: 'dumped <turn_index>ran dump</turn_index>',
      })
      const rawTool = rt.tools().find(tool => tool.name === 'get_turn_raw')
      const raw = await rawTool?.execute('s', { turn_id: 1, offset: 1, limit: 500 })
      expect(raw?.found).toBe(true)
      expect(raw?.text).toContain('row 80:')
      const archiveTool = rt.tools().find(tool => tool.name === 'read_archived_output')
      const page = await archiveTool?.execute('s', { archive_id: archiveId, keyword: 'row 77' })
      expect(page?.found).toBe(true)
      expect(page?.text).toContain('row 77:')
    } finally {
      cleanupTempDir(root)
    }
  })
})
