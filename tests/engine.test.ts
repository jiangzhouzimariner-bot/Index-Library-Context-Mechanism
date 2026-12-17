/**
 * Pure engine tests for the two-tier indexed context state machine.
 */
import { describe, expect, it } from 'vitest'
import { IndexContextEngine, TRANSIENT_READ_TOOLS } from '../src/core/engine.js'
import { ToolOutputArchive } from '../src/core/archive.js'
import { resolveIndexContextOptions } from '../src/core/types.js'
import type { IndexContextOptions } from '../src/core/types.js'
import { makeTempDir, cleanupTempDir, makeRawTurn } from './helpers.js'

function newEngine(options: IndexContextOptions, root?: string): IndexContextEngine {
  return new IndexContextEngine(options, new ToolOutputArchive(root ?? makeTempDir()))
}

describe('IndexContextEngine: option resolution', () => {
  it('applies documented defaults', () => {
    const resolved = resolveIndexContextOptions()
    expect(resolved.mode).toBe('freeze')
    expect(resolved.freezeTurns).toBe(4)
    expect(resolved.indexMaxChars).toBe(200)
    expect(resolved.toolOutputMaxBytes).toBe(2048)
  })

  it('rejects invalid mode and out-of-range numbers', () => {
    expect(() => resolveIndexContextOptions({ mode: 'weird' as never })).toThrow(/mode must be/)
    expect(() => resolveIndexContextOptions({ freezeTurns: -1 })).toThrow(/freezeTurns/)
    expect(() => resolveIndexContextOptions({ indexMaxChars: 4 })).toThrow(/indexMaxChars/)
    expect(() => resolveIndexContextOptions({ toolOutputMaxBytes: 10 })).toThrow(/toolOutputMaxBytes/)
  })
})

describe('IndexContextEngine: cold ledger and raw turns', () => {
  it('keeps every raw turn losslessly and paginates get_turn_raw', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 1, mode: 'rolling' }, root)
      engine.ingestTurn('s1', makeRawTurn(1, {
        userText: 'first request',
        toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
        toolResults: [{ callId: 'c1', name: 'read', text: 'file content line', isError: false }],
        finalAssistantText: 'answer <turn_index>turn one index</turn_index>',
      }))
      engine.ingestTurn('s1', makeRawTurn(2, { finalAssistantText: 'second <turn_index>turn two index</turn_index>' }))
      expect(engine.hasRawTurn('s1', 1)).toBe(true)
      expect(engine.ledgerSize('s1')).toBe(2)
      const page = engine.getTurnRaw('s1', 1, { offset: 1, limit: 3 })
      expect(page).toBeDefined()
      expect(page?.offset).toBe(1)
      expect(page?.returnedLines).toBe(3)
      expect(page?.nextOffset).toBe(4)
      expect(page?.text).toContain('[turn 1]')
      // Reading a non-existent turn returns undefined.
      expect(engine.getTurnRaw('s1', 99)).toBeUndefined()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('rejects duplicate or invalid turn ids (raw turns are immutable)', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      engine.ingestTurn('s1', makeRawTurn(1))
      expect(() => engine.ingestTurn('s1', makeRawTurn(1))).toThrow(/immutable/)
      expect(() => engine.ingestTurn('s1', makeRawTurn(0))).toThrow(/positive integer/)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('isolates sessions by sessionId', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      engine.ingestTurn('a', makeRawTurn(1, { finalAssistantText: 'A <turn_index>alpha</turn_index>' }))
      engine.ingestTurn('b', makeRawTurn(1, { finalAssistantText: 'B <turn_index>beta</turn_index>' }))
      engine.overflow('b', 'overflow', 0)
      expect(engine.archivedTurns('a')).toEqual([])
      expect(engine.archivedTurns('b')).toEqual([1])
      expect(engine.summaryOf('b', 1)?.text).toBe('beta')
      expect(engine.summaryOf('a', 1)?.text).toBe('alpha')
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: freeze vs rolling archive rhythm', () => {
  it('freeze mode keeps the hot window untouched until freezeTurns is exceeded, then batch-archives', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'freeze', freezeTurns: 3 }, root)
      for (let turn = 1; turn <= 3; turn += 1) {
        const decision = engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>idx ${turn}</turn_index>` }))
        expect(decision.turnIds).toEqual([])
      }
      expect(engine.hotTurns('s')).toEqual([1, 2, 3])
      // Turn 4 exceeds the threshold: turns 1-3 freeze in one shot; only the newest stays hot.
      const decision = engine.ingestTurn('s', makeRawTurn(4, { finalAssistantText: '<turn_index>idx 4</turn_index>' }))
      expect(decision.reason).toBe('freeze')
      expect(decision.turnIds).toEqual([1, 2, 3])
      expect(engine.hotTurns('s')).toEqual([4])
      expect(engine.archivedTurns('s')).toEqual([1, 2, 3])
    } finally {
      cleanupTempDir(root)
    }
  })

  it('rolling mode archives the oldest turn on every turn past the window', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'rolling', freezeTurns: 2 }, root)
      expect(engine.ingestTurn('s', makeRawTurn(1, { finalAssistantText: '<turn_index>one</turn_index>' })).turnIds).toEqual([])
      expect(engine.ingestTurn('s', makeRawTurn(2, { finalAssistantText: '<turn_index>two</turn_index>' })).turnIds).toEqual([])
      expect(engine.hotTurns('s')).toEqual([1, 2])
      const d3 = engine.ingestTurn('s', makeRawTurn(3, { finalAssistantText: '<turn_index>three</turn_index>' }))
      expect(d3).toEqual({ turnIds: [1], reason: 'rolling' })
      expect(engine.hotTurns('s')).toEqual([2, 3])
      const d4 = engine.ingestTurn('s', makeRawTurn(4, { finalAssistantText: '<turn_index>four</turn_index>' }))
      expect(d4).toEqual({ turnIds: [2], reason: 'rolling' })
      expect(engine.hotTurns('s')).toEqual([3, 4])
      expect(engine.archivedTurns('s')).toEqual([1, 2])
    } finally {
      cleanupTempDir(root)
    }
  })

  it('freezeTurns = 0 never auto-archives', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'freeze', freezeTurns: 0 }, root)
      for (let turn = 1; turn <= 6; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn))
      }
      expect(engine.hotTurns('s')).toEqual([1, 2, 3, 4, 5, 6])
      expect(engine.archivedTurns('s')).toEqual([])
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: overflow one-shot archive', () => {
  it('archives the whole hot window at once and drops the context size', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'freeze', freezeTurns: 10, indexMaxChars: 120 }, root)
      for (let turn = 1; turn <= 6; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, {
          userText: `long user request number ${turn} `.repeat(20),
          finalAssistantText: `long reply ${turn} `.repeat(30) + `<turn_index>compact summary ${turn}</turn_index>`,
        }))
      }
      expect(engine.hotTurns('s')).toHaveLength(6)
      const outcome = engine.overflow('s', 'overflow', 0)
      expect(outcome.archivedTurnIds).toEqual([1, 2, 3, 4, 5, 6])
      expect(outcome.hotTurnIds).toEqual([])
      expect(engine.ledgerSize('s')).toBe(6)
      expect(engine.archivedTurns('s')).toEqual([1, 2, 3, 4, 5, 6])
      const checkpoint = engine.renderCheckpoint('s')
      expect(checkpoint.length).toBeLessThan(6000)
      expect(checkpoint.match(/<turn_summary /g)).toHaveLength(6)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('keeps the newest keepTurns and is idempotent on repeated calls', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 10 }, root)
      for (let turn = 1; turn <= 5; turn += 1) engine.ingestTurn('s', makeRawTurn(turn))
      const first = engine.overflow('s', 'pressure', 1)
      expect(first.archivedTurnIds).toEqual([1, 2, 3, 4])
      expect(engine.hotTurns('s')).toEqual([5])
      const second = engine.overflow('s', 'pressure', 1)
      expect(second.archivedTurnIds).toEqual([])
      expect(engine.hotTurns('s')).toEqual([5])
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: bidirectional mechanical weights', () => {
  it('boosts an archived turn on read-back and caps at maxWeight', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 2, maxWeight: 3 }, root)
      for (let turn = 1; turn <= 4; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>idx ${turn}</turn_index>` }))
      }
      expect(engine.archivedTurns('s')).toContain(1)
      expect(engine.summaryOf('s', 1)?.weight).toBe(1)
      const boosted = engine.getTurnRaw('s', 1, { offset: 1, limit: 5 })
      expect(boosted).toBeDefined()
      expect(engine.summaryOf('s', 1)?.weight).toBe(2)
      expect(engine.summaryOf('s', 1)?.readCount).toBe(1)
      engine.readBack('s', 1)
      engine.readBack('s', 1)
      expect(engine.summaryOf('s', 1)?.weight).toBe(3)
      expect(engine.summaryOf('s', 1)?.readCount).toBe(3)
      engine.readBack('s', 1)
      expect(engine.summaryOf('s', 1)?.weight).toBe(3) // capped
    } finally {
      cleanupTempDir(root)
    }
  })

  it('never boosts a turn that is not archived', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 10 }, root)
      engine.ingestTurn('s', makeRawTurn(1))
      expect(engine.readBack('s', 1)).toBeUndefined()
      engine.getTurnRaw('s', 1)
      expect(engine.summaryOf('s', 1)?.weight).toBe(0)
      expect(engine.summaryOf('s', 1)?.archived).toBe(false)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('decays untouched archived turns deterministically after the grace window', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'rolling', freezeTurns: 1, decayGraceTurns: 2, initialWeight: 2, maxWeight: 5 }, root)
      engine.ingestTurn('s', makeRawTurn(1, { finalAssistantText: '<turn_index>one</turn_index>' })) // hot [1]
      engine.ingestTurn('s', makeRawTurn(2, { finalAssistantText: '<turn_index>two</turn_index>' })) // archives 1; hot [2]
      engine.ingestTurn('s', makeRawTurn(3, { finalAssistantText: '<turn_index>three</turn_index>' })) // 1 idles 1; archives 2
      expect(engine.summaryOf('s', 1)?.weight).toBe(2) // still within grace
      engine.ingestTurn('s', makeRawTurn(4, { finalAssistantText: '<turn_index>four</turn_index>' })) // 1 idles 2
      expect(engine.summaryOf('s', 1)?.weight).toBe(2)
      engine.ingestTurn('s', makeRawTurn(5, { finalAssistantText: '<turn_index>five</turn_index>' })) // 1 idles 3 -> decay
      expect(engine.summaryOf('s', 1)?.weight).toBe(1)
      engine.ingestTurn('s', makeRawTurn(6, { finalAssistantText: '<turn_index>six</turn_index>' })) // idle 1
      engine.ingestTurn('s', makeRawTurn(7, { finalAssistantText: '<turn_index>seven</turn_index>' })) // idle 2
      engine.ingestTurn('s', makeRawTurn(8, { finalAssistantText: '<turn_index>eight</turn_index>' })) // idle 3 -> 0
      expect(engine.summaryOf('s', 1)?.weight).toBe(0)
      // Decayed turns sink out of the Tier-1 directory highlights...
      const volumes = engine.libraryVolumes('s')
      const volumeOne = volumes[0]
      expect(volumeOne?.highlights.some(highlight => highlight.turnId === 1)).toBe(false)
      // ...but stay fully retrievable and searchable.
      expect(engine.getTurnRaw('s', 1)).toBeDefined()
      const opened = engine.openLibrary('s', { keyword: 'one' })
      expect(opened.matchedTurnIds).toContain(1)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('a read-back resets the idle counter so the boosted turn does not decay immediately', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'rolling', freezeTurns: 1, decayGraceTurns: 2 }, root)
      engine.ingestTurn('s', makeRawTurn(1))
      engine.ingestTurn('s', makeRawTurn(2)) // archives 1, weight 1
      engine.getTurnRaw('s', 1) // weight 2, idle reset
      engine.ingestTurn('s', makeRawTurn(3))
      engine.ingestTurn('s', makeRawTurn(4))
      expect(engine.summaryOf('s', 1)?.weight).toBe(2)
      engine.ingestTurn('s', makeRawTurn(5))
      expect(engine.summaryOf('s', 1)?.weight).toBe(1)
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: Tier-1 directory and Tier-2 immutable summaries', () => {
  it('filters open_library by keyword and turn_range', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 10, volumeSize: 3 }, root)
      for (let turn = 1; turn <= 7; turn += 1) {
        const topic = turn === 4 ? 'database migration rollback' : `topic number ${turn}`
        engine.ingestTurn('s', makeRawTurn(turn, {
          toolCalls: [{ callId: `c${turn}`, name: turn === 5 ? 'edit' : 'read', arguments: '{}' }],
          finalAssistantText: `done <turn_index>${topic}</turn_index>`,
        }))
      }
      engine.overflow('s', 'manual', 0)
      const all = engine.openLibrary('s')
      expect(all.matchedTurnIds).toEqual([1, 2, 3, 4, 5, 6, 7])
      expect(all.text).toContain('v1 · turns 1-3')
      expect(all.text).toContain('v2 · turns 4-6')
      expect(all.text).toContain('v3 · turns 7-7')
      const byKeyword = engine.openLibrary('s', { keyword: 'migration' })
      expect(byKeyword.matchedTurnIds).toEqual([4])
      const byTool = engine.openLibrary('s', { keyword: 'edit' })
      expect(byTool.matchedTurnIds).toEqual([5])
      const byRange = engine.openLibrary('s', { turnRange: '2-5' })
      expect(byRange.matchedTurnIds).toEqual([2, 3, 4, 5])
      const empty = engine.openLibrary('s', { keyword: 'no-such-topic' })
      expect(empty.matchedTurnIds).toEqual([])
      expect(empty.text).toContain('Matched archived turns: 0')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('lists high-weight turns first inside a volume', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ freezeTurns: 10, volumeSize: 5, initialWeight: 1 }, root)
      for (let turn = 1; turn <= 4; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>idx ${turn}</turn_index>` }))
      }
      engine.overflow('s', 'manual', 0)
      engine.readBack('s', 2)
      engine.readBack('s', 2)
      engine.readBack('s', 2)
      const volume = engine.libraryVolumes('s')[0]
      expect(volume?.highlights[0]?.turnId).toBe(2)
      expect(volume?.highlights[0]?.weight).toBe(4)
    } finally {
      cleanupTempDir(root)
    }
  })

  it('empty session library is explicit and libraryVolumes is empty', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      const opened = engine.openLibrary('unknown')
      expect(opened.matchedTurnIds).toEqual([])
      expect(opened.text).toContain('Library is empty')
      expect(engine.libraryVolumes('unknown')).toEqual([])
      expect(engine.archivedTurns('unknown')).toEqual([])
      expect(engine.hotTurns('unknown')).toEqual([])
      expect(engine.listSummaries('unknown')).toEqual([])
      expect(engine.ledgerSize('unknown')).toBe(0)
      expect(engine.hasSession('unknown')).toBe(false)
      expect(engine.renderImmutableSummaries('unknown')).toBe('')
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: tool output truncation to disk and archive reads', () => {
  it('archives outputs larger than the threshold and keeps a compact placeholder', async () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      const big = Array.from({ length: 120 }, (_, i) => `line ${i + 1}: ${'payload '.repeat(12)}`).join('\n')
      expect(Buffer.byteLength(big, 'utf8')).toBeGreaterThan(2048)
      const decision = await engine.ingestToolOutput('s-tool', { toolName: 'bash', callId: 'c1', text: big })
      expect(decision.archived).toBe(true)
      const archiveId = decision.archive?.archiveId
      expect(archiveId).toMatch(/^arc_[a-f0-9]{12}_[a-f0-9]{6}$/)
      expect(decision.content).toContain('archive_id=')
      expect(decision.content).toContain(archiveId as string)
      expect(decision.content).toContain(`bytes=${Buffer.byteLength(big, 'utf8')}`)
      expect(decision.content).toContain('read_archived_output')
      // The model-facing placeholder is drastically smaller than the original.
      expect(Buffer.byteLength(decision.content, 'utf8')).toBeLessThan(2048)
      // Full original text lives on disk, isolated per session.
      expect(decision.archive?.path).toContain('s-tool')
      const page = await engine.readArchivedOutput(archiveId as string, { offset: 1, limit: 4 })
      expect(page?.page.totalLines).toBe(120)
      expect(page?.page.returnedLines).toBe(4)
      expect(page?.page.nextOffset).toBe(5)
      expect(page?.text).toContain('line 1:')
      expect(page?.meta.toolName).toBe('bash')
      const tail = await engine.readArchivedOutput(archiveId as string, { offset: 119, limit: 10 })
      expect(tail?.page.returnedLines).toBe(2)
      expect(tail?.page.nextOffset).toBeNull()
      const keyword = await engine.readArchivedOutput(archiveId as string, { keyword: 'line 42:' })
      expect(keyword?.page.totalMatches).toBe(1)
      expect(keyword?.page.text).toContain('line 42:')
      expect(keyword?.page.text).toContain('42: line 42:') // 1-based original line number prefix
    } finally {
      cleanupTempDir(root)
    }
  })

  it('leaves outputs at or under the threshold untouched', async () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      const small = 'x'.repeat(2048)
      const decision = await engine.ingestToolOutput('s', { toolName: 'read', callId: 'c1', text: small })
      expect(decision.archived).toBe(false)
      expect(decision.content).toBe(small)
      expect(decision.archive).toBeUndefined()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('never archives transient read-back tools (no recursive archiving)', async () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      for (const tool of TRANSIENT_READ_TOOLS) {
        const text = 'y'.repeat(5000)
        const decision = await engine.ingestToolOutput('s', { toolName: tool, callId: 'c1', text })
        expect(decision.archived).toBe(false)
        expect(decision.content).toBe(text)
      }
    } finally {
      cleanupTempDir(root)
    }
  })

  it('unknown archive ids and unsafe ids return undefined', async () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      expect(await engine.readArchivedOutput('arc_000000000000_000000')).toBeUndefined()
      expect(await engine.readArchivedOutput('../../etc/passwd')).toBeUndefined()
      expect(await engine.readArchivedOutput('arc_zzzzzzzzzzzz_zzzzzz')).toBeUndefined()
    } finally {
      cleanupTempDir(root)
    }
  })

  it('isolates archived payloads by session id on disk', async () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      const first = await engine.ingestToolOutput('session/a', { toolName: 'bash', callId: 'c1', text: 'A'.repeat(3000) })
      const second = await engine.ingestToolOutput('session/b', { toolName: 'bash', callId: 'c2', text: 'B'.repeat(3000) })
      expect(first.archive?.path).not.toBe(second.archive?.path)
      expect(engine.archive.sessionDir('session/a')).not.toBe(engine.archive.sessionDir('session/b'))
      const page = await engine.readArchivedOutput(first.archive?.archiveId as string, { offset: 1, limit: 1 })
      expect(page?.page.text).toBe('A'.repeat(3000))
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: snapshot persistence', () => {
  it('round-trips a session snapshot through JSON and never overwrites existing state', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({ mode: 'rolling', freezeTurns: 2, indexMaxChars: 80 }, root)
      for (let turn = 1; turn <= 5; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>idx ${turn}</turn_index>` }))
      }
      engine.readBack('s', 1)
      const snapshot = JSON.parse(JSON.stringify(engine.snapshotSession('s')))
      const restored = newEngine({ mode: 'rolling', freezeTurns: 2, indexMaxChars: 80 }, root)
      expect(restored.restoreSession(snapshot)).toBe(true)
      expect(restored.hotTurns('s')).toEqual(engine.hotTurns('s'))
      expect(restored.archivedTurns('s')).toEqual(engine.archivedTurns('s'))
      expect(restored.summaryOf('s', 1)?.weight).toBe(engine.summaryOf('s', 1)?.weight)
      expect(restored.renderCheckpoint('s')).toBe(engine.renderCheckpoint('s'))
      // A second restore into a session that already exists is refused.
      expect(restored.restoreSession(snapshot)).toBe(false)
      // Malformed snapshots are refused.
      expect(restored.restoreSession(null)).toBe(false)
      expect(restored.restoreSession({ version: 2 })).toBe(false)
      expect(restored.restoreSession({ version: 1, sessionId: 'x', turns: 'no', hot: [], summaries: [] })).toBe(false)
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('IndexContextEngine: transient read tracking', () => {
  it('records transient read observations and filters by turn', () => {
    const root = makeTempDir()
    try {
      const engine = newEngine({}, root)
      engine.recordTransientRead('s', { turnId: 3, toolName: 'open_library' })
      engine.recordTransientRead('s', { turnId: 5, toolName: 'get_turn_raw', ordinal: 42 })
      expect(engine.transientReadsBefore('s', 4)).toHaveLength(1)
      expect(engine.transientReadsBefore('s', 6)).toHaveLength(2)
      expect(engine.transientReadsBefore('s', 1)).toHaveLength(0)
      expect(engine.foldPlaceholder('open_library', 3)).toContain('open_library')
      expect(engine.foldPlaceholder('get_turn_raw')).toContain('get_turn_raw')
    } finally {
      cleanupTempDir(root)
    }
  })
})
