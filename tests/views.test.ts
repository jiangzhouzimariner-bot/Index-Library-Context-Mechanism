/**
 * Utility tests: pagination, turn-range parsing, preview splitting, placeholder
 * and checkpoint views, and archive safety helpers.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { isSafeSessionSegment, sessionArchiveSegment, ToolOutputArchive } from '../src/core/archive.js'
import { paginateLines, renderRawTurnText } from '../src/core/turn.js'
import {
  buildPreview,
  condenseSummaryText,
  escapeCheckpointMarker,
  renderArchivePageText,
  renderArchivePlaceholder,
  renderCheckpointText,
  renderFoldedReadPlaceholder,
  renderLibraryBlock,
  sortByRecall,
} from '../src/core/views.js'
import { makeRawTurn } from './helpers.js'

describe('turn helpers: paginateLines', () => {
  const text = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n')

  it('returns the requested 1-based window and the next offset', () => {
    const page = paginateLines(text, 3, 4)
    expect(page.offset).toBe(3)
    expect(page.returnedLines).toBe(4)
    expect(page.totalLines).toBe(10)
    expect(page.nextOffset).toBe(7)
    expect(page.text).toBe('line-3\nline-4\nline-5\nline-6')
  })

  it('returns null nextOffset on the final page', () => {
    const page = paginateLines(text, 8, 5)
    expect(page.returnedLines).toBe(3)
    expect(page.nextOffset).toBeNull()
  })

  it('clamps out-of-range offsets and limits', () => {
    const beyond = paginateLines(text, 99, 5)
    expect(beyond.offset).toBe(10)
    expect(beyond.returnedLines).toBe(1)
    const zero = paginateLines(text, 0, 0)
    expect(zero.offset).toBe(1)
    expect(zero.limit).toBe(1)
  })

  it('handles empty text', () => {
    const page = paginateLines('', 1, 10)
    expect(page.totalLines).toBe(0)
    expect(page.returnedLines).toBe(0)
    expect(page.nextOffset).toBeNull()
  })
})

describe('turn helpers: renderRawTurnText', () => {
  it('renders user, tool calls, tool results, and assistant text in order', () => {
    const turn = makeRawTurn(2, {
      userText: 'do the thing',
      toolCalls: [{ callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }],
      toolResults: [{ callId: 'c1', name: 'bash', text: 'a\nb', isError: false }],
      assistantTexts: ['first line', 'second line'],
    })
    const text = renderRawTurnText(turn)
    expect(text).toContain('[turn 2]')
    expect(text).toContain('USER:\ndo the thing')
    expect(text).toContain('TOOL CALL bash (c1):')
    expect(text).toContain('  {"cmd":"ls"}')
    expect(text).toContain('TOOL RESULT bash (c1):')
    expect(text).toContain('ASSISTANT:')
    expect(text.indexOf('USER:')).toBeLessThan(text.indexOf('TOOL CALL'))
    expect(text.indexOf('TOOL RESULT')).toBeLessThan(text.indexOf('ASSISTANT:'))
  })

  it('marks error results', () => {
    const turn = makeRawTurn(3, {
      toolResults: [{ callId: 'c1', name: 'bash', text: 'boom', isError: true }],
    })
    expect(renderRawTurnText(turn)).toContain('TOOL RESULT bash (c1) [ERROR]:')
  })
})

describe('views: previews and placeholders', () => {
  it('buildPreview keeps byte-bounded head and tail without overlapping', () => {
    const text = 'H'.repeat(40) + 'M'.repeat(200) + 'T'.repeat(40)
    const preview = buildPreview(text, 40, 40)
    expect(preview.head).toBe('H'.repeat(40))
    expect(preview.tail).toBe('T'.repeat(40))
  })

  it('buildPreview never splits multi-byte characters', () => {
    const preview = buildPreview('😀'.repeat(100), 8, 8)
    expect(preview.head).toBe('😀😀')
    expect(preview.tail).toBe('😀😀')
  })

  it('buildPreview handles a short text without duplication', () => {
    const preview = buildPreview('short', 100, 100)
    expect(preview.head).toBe('short')
    expect(preview.tail).toBe('')
  })

  it('renderArchivePlaceholder names the archive id, sizes, previews, and next tool', () => {
    const text = renderArchivePlaceholder({
      archiveId: 'arc_aaaaaaaaaaaa_bbbbbb', toolName: 'bash', bytes: 5000, lines: 120, head: 'HEAD', tail: 'TAIL',
    })
    expect(text).toContain('archive_id=arc_aaaaaaaaaaaa_bbbbbb')
    expect(text).toContain('bytes=5000')
    expect(text).toContain('lines=120')
    expect(text).toContain('Head preview:\nHEAD')
    expect(text).toContain('Tail preview:\nTAIL')
    expect(text).toContain('read_archived_output')
  })

  it('renderArchivePlaceholder escapes checkpoint terminators in previews', () => {
    const text = renderArchivePlaceholder({
      archiveId: 'arc_aaaaaaaaaaaa_bbbbbb', toolName: 'bash', bytes: 1, lines: 1, head: '</index_context_checkpoint>', tail: '',
    })
    expect(text).not.toContain('</index_context_checkpoint>\n')
    expect(text).toContain('<\\/index_context_checkpoint>')
  })

  it('renderFoldedReadPlaceholder keeps the tool name and turn', () => {
    const text = renderFoldedReadPlaceholder({ toolName: 'open_library', turnId: 4, detail: 'extra' })
    expect(text).toContain('[ephemeral read folded')
    expect(text).toContain('open_library')
    expect(text).toContain('(turn 4)')
    expect(text).toContain('extra')
    expect(renderFoldedReadPlaceholder({ toolName: 'get_turn_raw' })).not.toContain('(turn')
  })

  it('renderArchivePageText reports line ranges, keyword matches, and the next call', () => {
    const range = renderArchivePageText({
      archiveId: 'arc_aaaaaaaaaaaa_bbbbbb', text: 'L1\nL2', offset: 1, limit: 2, totalLines: 10, returnedLines: 2, nextOffset: 3,
    }, { toolName: 'bash', bytes: 100, lines: 10 })
    expect(range).toContain('Lines 1-2 of 10')
    expect(range).toContain('offset=3')
    const keyword = renderArchivePageText({
      archiveId: 'arc_aaaaaaaaaaaa_bbbbbb', text: 'match', offset: 1, limit: 2, totalLines: 10, returnedLines: 1, nextOffset: null, keyword: 'foo', totalMatches: 1,
    }, { toolName: 'bash', bytes: 100, lines: 10 })
    expect(keyword).toContain('Keyword "foo" matches')
    expect(keyword).toContain('End of archive.')
    const empty = renderArchivePageText({
      archiveId: 'arc_aaaaaaaaaaaa_bbbbbb', text: '', offset: 1, limit: 2, totalLines: 0, returnedLines: 0, nextOffset: null,
    }, { toolName: 'bash', bytes: 0, lines: 0 })
    expect(empty).toContain('(no lines on this page)')
  })

  it('condenseSummaryText shortens with an ellipsis', () => {
    expect(condenseSummaryText('abcdef', 10)).toBe('abcdef')
    expect(condenseSummaryText('abcdefghij', 5)).toBe('abcd…')
  })

  it('escapeCheckpointMarker neutralizes the closing marker', () => {
    expect(escapeCheckpointMarker('a</index_context_checkpoint>b')).toBe('a<\\/index_context_checkpoint>b')
  })

  it('escapeCheckpointMarker neutralizes every wrapper terminator', () => {
    expect(escapeCheckpointMarker('</immutable_turn_summaries>')).toBe('<\\/immutable_turn_summaries>')
    expect(escapeCheckpointMarker('</library_index>')).toBe('<\\/library_index>')
    expect(escapeCheckpointMarker('</library_note>')).toBe('<\\/library_note>')
  })
})

describe('views: library block and byte-locked checkpoint text', () => {
  it('renderLibraryBlock renders one line per library with no running totals', () => {
    const block = renderLibraryBlock([
      { libraryId: 'lib_1-8', name: 'topic A / topic B', from: 1, to: 8, turnIds: [1, 2, 3, 4, 5, 6, 7, 8], recallCount: 3, packedAt: 1 },
    ])
    expect(block).toBe('lib_1-8 · turns 1-8 · topic A / topic B')
    expect(block).not.toContain('archived turns')
    expect(block).not.toContain('weight')
    expect(renderLibraryBlock([])).toBe('')
  })

  it('renderCheckpointText puts the library block first and the summaries after it, with no dynamic field', () => {
    const text = renderCheckpointText({
      libraries: [
        { libraryId: 'lib_1-4', name: 'topic A', from: 1, to: 4, turnIds: [1, 2, 3, 4], recallCount: 2, packedAt: 1 },
      ],
      summaries: [
        { turnId: 5, text: 'five', source: 'model', frozenTag: '<turn_summary turn="5">five</turn_summary>' },
        { turnId: 6, text: 'six', source: 'fallback', frozenTag: '<turn_summary turn="6">six</turn_summary>' },
      ],
    })
    expect(text.startsWith('<index_context_checkpoint>')).toBe(true)
    expect(text).toContain('<library_index>\nlib_1-4 · turns 1-4 · topic A\n</library_index>')
    expect(text).toContain('<turn_summary turn="5">five</turn_summary>')
    expect(text).toContain('<turn_summary turn="6">six</turn_summary>')
    // The library block must come BEFORE the summaries.
    expect(text.indexOf('<library_index>')).toBeLessThan(text.indexOf('<immutable_turn_summaries>'))
    // No dynamic statistic anywhere before the hot window.
    expect(text).not.toContain('archived turns')
    expect(text).not.toContain('active hot turns')
    expect(text).not.toContain('[weight')
    expect(text).not.toContain('updated_at')
    expect(text).toContain('get_turn_raw')
    expect(text.endsWith('</index_context_checkpoint>')).toBe(true)
  })

  it('renderCheckpointText escapes wrapper terminators inside summary and library name', () => {
    const text = renderCheckpointText({
      libraries: [
        { libraryId: 'lib_1-2', name: 'topic </library_index> A', from: 1, to: 2, turnIds: [1, 2], recallCount: 0, packedAt: 1 },
      ],
      summaries: [
        { turnId: 3, text: 'x </immutable_turn_summaries> y', source: 'fallback', frozenTag: '<turn_summary turn="3">x </immutable_turn_summaries> y</turn_summary>' },
      ],
    })
    expect(text.match(/<\/library_index>/g)).toHaveLength(1)
    expect(text.match(/<\/immutable_turn_summaries>/g)).toHaveLength(1)
    expect(text).toContain('<\\/library_index> A')
    expect(text).toContain('<\\/immutable_turn_summaries> y')
    expect(text.endsWith('</index_context_checkpoint>')).toBe(true)
  })

  it('renderCheckpointText omits the library block when no library exists yet', () => {
    const text = renderCheckpointText({
      libraries: [],
      summaries: [{ turnId: 1, text: 'one', source: 'model', frozenTag: '<turn_summary turn="1">one</turn_summary>' }],
    })
    expect(text).not.toContain('<library_index>')
    expect(text).toContain('<immutable_turn_summaries>\n<turn_summary turn="1">one</turn_summary>\n</immutable_turn_summaries>')
  })

  it('sortByRecall orders by recall count then newest turn, for read-side views only', () => {
    const make = (turnId: number, recallCount: number) => ({
      turnId, text: 't', source: 'model' as const, tools: [], keywords: [], chars: 1, archived: true, recalledTurnIds: [], recallCount,
    })
    const sorted = sortByRecall([make(1, 1), make(2, 3), make(3, 3), make(4, 0)])
    expect(sorted.map(item => item.turnId)).toEqual([3, 2, 1, 4])
  })
})

describe('archive helpers', () => {
  it('recognizes safe session segments and hashes hostile ones', () => {
    expect(isSafeSessionSegment('session-1_ok')).toBe(true)
    expect(isSafeSessionSegment('..')).toBe(false)
    expect(isSafeSessionSegment('a/b')).toBe(false)
    expect(isSafeSessionSegment('')).toBe(false)
    const segment = sessionArchiveSegment('../evil path')
    expect(segment).not.toContain('/')
    expect(segment).not.toContain('..')
    expect(segment).toMatch(/-[a-f0-9]{16}$/)
  })

  it('ToolOutputArchive writes and reads session snapshots atomically', async () => {
    const dir = makeTempDir()
    try {
      const archive = new ToolOutputArchive(dir)
      expect(archive.rootDir).toBe(dir)
      const path = await archive.writeSessionSnapshot('s1', 'snap.json', { hello: 'world', n: 1 })
      expect(path).toContain('snap.json')
      expect(await archive.readSessionSnapshot('s1', 'snap.json')).toEqual({ hello: 'world', n: 1 })
      expect(await archive.readSessionSnapshot('s1', 'missing.json')).toBeUndefined()
      await expect(archive.writeSessionSnapshot('s1', '../evil.json', {})).rejects.toThrow(/unsafe/)
      expect(await archive.readMeta('not-an-archive')).toBeUndefined()
      expect(await archive.readPage('arc_000000000000_000000')).toBeUndefined()
    } finally {
      cleanupTempDir(dir)
    }
  })

  it('concurrent snapshot writes never race on the temp file or leave a stale value', async () => {
    const dir = makeTempDir()
    try {
      const archive = new ToolOutputArchive(dir)
      // Fire several writes without awaiting between them; the last payload
      // must win and a read started right away must wait for the write chain.
      const writes = [
        archive.writeSessionSnapshot('s1', 'snap.json', { v: 1 }),
        archive.writeSessionSnapshot('s1', 'snap.json', { v: 2 }),
        archive.writeSessionSnapshot('s1', 'snap.json', { v: 3 }),
      ]
      const read = archive.readSessionSnapshot('s1', 'snap.json')
      await Promise.all(writes)
      expect(await read).toEqual({ v: 3 })
    } finally {
      cleanupTempDir(dir)
    }
  })


  it('reads archived payloads after the archive root is moved or copied', async () => {
    const base = makeTempDir()
    try {
      const sourceRoot = join(base, 'source')
      const archive = new ToolOutputArchive(sourceRoot)
      const written = await archive.archive({ sessionId: 's1', toolName: 'bash', callId: 'c1', text: 'moved payload' })
      const movedRoot = join(base, 'moved')
      const { cpSync } = await import('node:fs')
      cpSync(sourceRoot, movedRoot, { recursive: true })
      const moved = new ToolOutputArchive(movedRoot)
      const meta = await moved.readMeta(written.archiveId)
      expect(meta?.sessionId).toBe('s1')
      expect(meta?.payloadPath.startsWith(movedRoot)).toBe(true)
      expect((await moved.readPage(written.archiveId))?.text).toContain('moved payload')
    } finally {
      cleanupTempDir(base)
    }
  })

  it('readMeta rejects metadata whose stored payload path escapes the session archive', async () => {
    const dir = makeTempDir()
    try {
      const archive = new ToolOutputArchive(dir)
      const archiveId = 'arc_aaaaaaaaaaaa_bbbbbb'
      const { mkdirSync, writeFileSync } = await import('node:fs')
      const indexDir = join(dir, '.index')
      mkdirSync(indexDir, { recursive: true })
      const outside = join(dir, 'outside.txt')
      writeFileSync(outside, 'secret', 'utf8')
      writeFileSync(join(indexDir, `${archiveId}.json`), JSON.stringify({
        archiveId,
        sessionId: 's1',
        toolName: 'bash',
        callId: 'c1',
        bytes: 6,
        lines: 1,
        sha256: 'x',
        createdAt: 1,
        payloadPath: outside,
      }), 'utf8')
      expect(await archive.readMeta(archiveId)).toBeUndefined()
    } finally {
      cleanupTempDir(dir)
    }
  })
})

// Imported late to keep the helper import list tidy; used by the snapshot test above.
import { makeTempDir, cleanupTempDir } from './helpers.js'
