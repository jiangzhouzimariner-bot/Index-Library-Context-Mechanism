/**
 * Core summarizer tests: `<turn_index>` contract parsing, hard truncation at
 * `indexMaxChars`, and the silent deterministic fallback extractor.
 */
import { describe, expect, it } from 'vitest'
import {
  extractFallbackSummary,
  extractTurnIndex,
  generateBackfilledSummary,
  generateTurnSummary,
  hardTruncateChars,
  parseTurnSummaryTags,
  renderTurnSummaryTag,
  sanitizeSummaryBody,
  stripTurnIndexTags,
} from '../src/core/summarizer.js'
import { makeRawTurn } from './helpers.js'

describe('summarizer: model-authored <turn_index> parsing', () => {
  it('parses the last <turn_index> block from a reply', () => {
    const reply = 'Done. Changed foo.ts.\n<turn_index>fixed foo bug; files: foo.ts</turn_index>'
    expect(extractTurnIndex(reply, 200)).toBe('fixed foo bug; files: foo.ts')
  })

  it('uses the last tag when several appear', () => {
    const reply = '<turn_index>draft</turn_index> more text <turn_index>final index</turn_index>'
    expect(extractTurnIndex(reply, 200)).toBe('final index')
  })

  it('collapses whitespace and trims', () => {
    const reply = '<turn_index>\n  multi\n   line\tindex  \n</turn_index>'
    expect(extractTurnIndex(reply, 200)).toBe('multi line index')
  })

  it('returns undefined for a missing or empty tag', () => {
    expect(extractTurnIndex('no tag here', 200)).toBeUndefined()
    expect(extractTurnIndex('<turn_index>   </turn_index>', 200)).toBeUndefined()
  })

  it('hard-truncates over-long tag content to indexMaxChars exactly', () => {
    const long = 'a'.repeat(50)
    const reply = `<turn_index>${long}</turn_index>`
    const extracted = extractTurnIndex(reply, 20)
    expect(extracted).toBe('a'.repeat(20))
    expect(Array.from(extracted ?? '').length).toBe(20)
  })
})

describe('summarizer: hardTruncateChars', () => {
  it('counts Unicode code points, never splitting a surrogate pair', () => {
    const text = '😀😀😀😀'
    expect(Array.from(text).length).toBe(4)
    const cut = hardTruncateChars(text, 2)
    expect(cut).toBe('😀😀')
    expect(cut.length).toBe(4) // 2 UTF-16 code units per emoji
  })

  it('returns the original string when within budget', () => {
    expect(hardTruncateChars('abc', 10)).toBe('abc')
  })

  it('returns empty string for a zero budget', () => {
    expect(hardTruncateChars('abc', 0)).toBe('')
  })
})

describe('summarizer: deterministic fallback extractor', () => {
  it('extracts topic, tools, and outcome within indexMaxChars', () => {
    const turn = makeRawTurn(1, {
      userText: 'Fix the login redirect bug in auth.ts',
      finalAssistantText: 'Patched redirect handling and added tests.',
      toolCalls: [
        { callId: 'c1', name: 'read', arguments: '{"path":"auth.ts"}' },
        { callId: 'c2', name: 'edit', arguments: '{}' },
      ],
    })
    const summary = extractFallbackSummary(turn, 200)
    expect(summary).toContain('Topic:')
    expect(summary).toContain('Tools: read, edit')
    expect(summary).toContain('Outcome:')
    expect(Array.from(summary).length).toBeLessThanOrEqual(200)
  })

  it('degrades gracefully with empty inputs and tiny budgets', () => {
    const turn = makeRawTurn(2, { userText: '', finalAssistantText: '', toolCalls: [], toolResults: [] })
    const summary = extractFallbackSummary(turn, 40)
    expect(summary).toBe('Tools: none')
    expect(Array.from(summary).length).toBeLessThanOrEqual(40)
  })
})

describe('summarizer: generateTurnSummary precedence', () => {
  it('prefers the model-authored tag over the fallback', () => {
    const turn = makeRawTurn(1, {
      userText: 'user topic',
      finalAssistantText: 'all done <turn_index>model index summary</turn_index>',
    })
    const result = generateTurnSummary(turn, 200)
    expect(result.source).toBe('model')
    expect(result.text).toBe('model index summary')
  })

  it('falls back silently when the model forgot the tag', () => {
    const turn = makeRawTurn(2, {
      userText: 'investigate crash',
      finalAssistantText: 'Found the root cause in parser.ts',
      toolCalls: [{ callId: 'c1', name: 'grep', arguments: '{}' }],
    })
    const result = generateTurnSummary(turn, 200)
    expect(result.source).toBe('fallback')
    expect(result.text).toContain('Topic: investigate crash')
    expect(result.text).toContain('Tools: grep')
    expect(result.text).toContain('Outcome:')
  })

  it('hard-truncates a model tag that exceeds indexMaxChars', () => {
    const turn = makeRawTurn(3, {
      finalAssistantText: `<turn_index>${'z'.repeat(500)}</turn_index>`,
    })
    const result = generateTurnSummary(turn, 64)
    expect(result.source).toBe('model')
    expect(Array.from(result.text).length).toBe(64)
  })

  it('falls back to an earlier assistant message when the final one has no tag', () => {
    const turn = makeRawTurn(4, {
      assistantTexts: ['working <turn_index>mid-turn index</turn_index>', 'final without tag'],
      finalAssistantText: 'final without tag',
    })
    const result = generateTurnSummary(turn, 200)
    expect(result.source).toBe('model')
    expect(result.text).toBe('mid-turn index')
  })
})

describe('summarizer: tag round-trip and stripping', () => {
  it('renders and parses immutable <turn_summary> tags byte-for-byte', () => {
    const tag = renderTurnSummaryTag(7, 'topic | Tools: read | Outcome: ok')
    expect(tag).toBe('<turn_summary turn="7">topic | Tools: read | Outcome: ok</turn_summary>')
    const parsed = parseTurnSummaryTags(`prefix\n${tag}\nsuffix`)
    expect(parsed.get(7)).toBe('topic | Tools: read | Outcome: ok')
  })

  it('keeps the first occurrence for a duplicated turn id (immutability)', () => {
    const text = renderTurnSummaryTag(1, 'first') + renderTurnSummaryTag(1, 'second')
    expect(parseTurnSummaryTags(text).get(1)).toBe('first')
  })

  it('strips <turn_index> blocks from prose without touching the rest', () => {
    const prose = 'Here is the result.\n<turn_index>index text</turn_index>\nThanks.'
    const stripped = stripTurnIndexTags(prose)
    expect(stripped).not.toContain('<turn_index>')
    expect(stripped).toContain('Here is the result.')
    expect(stripped).toContain('Thanks.')
  })

  it('removes every <turn_index> block for all matches', () => {
    const prose = 'a <turn_index>1</turn_index> b <turn_index>2</turn_index> c'
    expect(stripTurnIndexTags(prose)).toBe('a  b  c')
  })

  it('sanitizeSummaryBody escapes every checkpoint wrapper terminator', () => {
    const raw = '</turn_summary></immutable_turn_summaries></index_context_checkpoint></library_index></library_note>'
    const safe = sanitizeSummaryBody(raw)
    for (const tag of ['turn_summary', 'immutable_turn_summaries', 'index_context_checkpoint', 'library_index', 'library_note']) {
      expect(safe).not.toContain(`</${tag}>`)
      expect(safe).toContain(`<\\/${tag}>`)
    }
  })
})

describe('summarizer: model-written backfill for a missing Tier-1 summary', () => {
  it('normalizes and bounds the model text, marks provenance model', () => {
    const turn = makeRawTurn(1, { finalAssistantText: 'partial reply without a tag' })
    const result = generateBackfilledSummary(turn, '  fixed the\nrefresh race  ', 80)
    expect(result).toEqual({ text: 'fixed the refresh race', source: 'model' })
  })

  it('keeps the recall anchor first and the interrupted marker last inside the budget', () => {
    const turn = makeRawTurn(4, {
      finalAssistantText: 'partial answer',
      partial: true,
      recalledTurnIds: [2, 1],
    })
    const result = generateBackfilledSummary(turn, 'x'.repeat(200), 90)
    expect(result.source).toBe('model')
    expect(result.text.startsWith('[回读: Turn 1, Turn 2] ')).toBe(true)
    expect(result.text.endsWith(' | (turn was interrupted before it finished)')).toBe(true)
    expect(Array.from(result.text).length).toBeLessThanOrEqual(90)
  })

  it('escapes checkpoint terminators in the backfilled text', () => {
    const turn = makeRawTurn(1, {})
    const result = generateBackfilledSummary(turn, 'ok </turn_summary> </library_index>', 100)
    expect(result.text).not.toContain('</turn_summary>')
    expect(result.text).not.toContain('</library_index>')
  })
})
