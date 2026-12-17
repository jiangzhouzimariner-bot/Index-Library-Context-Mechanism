/**
 * Pure turn ingestion and raw-ledger helpers.
 *
 * @module dsh-plugin-index-context/core/turn
 */
import type { RawTranscriptEntry, RawTurnRecord } from './types.js'

/** Mutable builder converted to an immutable {@link RawTurnRecord}. */
export interface RawTurnBuilder {
  sessionId: string
  turnId: number
  userText?: string
  assistantTexts: string[]
  finalAssistantText?: string
  toolCalls: { callId: string; name: string; arguments: string }[]
  toolResults: { callId: string; name?: string; text: string; isError: boolean }[]
  transcript: RawTranscriptEntry[]
  startedAt?: number
  endedAt?: number
}

/**
 * Create an empty raw turn builder.
 * @param sessionId - owning session.
 * @param turnId - 1-based turn number.
 */
export function createRawTurnBuilder(sessionId: string, turnId: number): RawTurnBuilder {
  return {
    sessionId,
    turnId,
    assistantTexts: [],
    toolCalls: [],
    toolResults: [],
    transcript: [],
  }
}

/** Freeze a builder into a detached immutable record. */
export function finalizeRawTurn(builder: RawTurnBuilder): RawTurnRecord {
  const finalAssistantText = builder.finalAssistantText
    ?? builder.assistantTexts[builder.assistantTexts.length - 1]
    ?? ''
  return Object.freeze({
    sessionId: builder.sessionId,
    turnId: builder.turnId,
    userText: builder.userText ?? '',
    assistantTexts: Object.freeze([...builder.assistantTexts]),
    finalAssistantText,
    toolCalls: Object.freeze(builder.toolCalls.map(call => Object.freeze({ ...call }))),
    toolResults: Object.freeze(builder.toolResults.map(result => Object.freeze({ ...result }))),
    transcript: Object.freeze(builder.transcript.map(entry => Object.freeze({ ...entry }))),
    ...builder.startedAt === undefined ? {} : { startedAt: builder.startedAt },
    ...builder.endedAt === undefined ? {} : { endedAt: builder.endedAt },
  })
}

/** Flatten a raw turn record into the lossless, line-addressable cold-ledger text. */
export function renderRawTurnText(turn: RawTurnRecord): string {
  const lines: string[] = []
  lines.push(`[turn ${turn.turnId}]`)
  if (turn.userText.length > 0) {
    lines.push('USER:')
    lines.push(...turn.userText.split('\n'))
  }
  for (const call of turn.toolCalls) {
    lines.push(`TOOL CALL ${call.name} (${call.callId}):`)
    const argumentLines = call.arguments.split('\n')
    for (const argumentLine of argumentLines) lines.push(`  ${argumentLine}`)
  }
  for (const result of turn.toolResults) {
    const label = result.name === undefined ? result.callId : `${result.name} (${result.callId})`
    lines.push(`TOOL RESULT ${label}${result.isError ? ' [ERROR]' : ''}:`)
    lines.push(...result.text.split('\n'))
  }
  if (turn.assistantTexts.length > 0) {
    lines.push('ASSISTANT:')
    for (const text of turn.assistantTexts) {
      lines.push(...text.split('\n'))
      lines.push('---')
    }
  }
  return lines.join('\n')
}

/**
 * Paginate a multi-line text by 1-based line offset.
 * @param text - full text.
 * @param offset - 1-based first line to return (clamped to 1).
 * @param limit - positive maximum number of lines.
 * @returns addressed page.
 */
export function paginateLines(
  text: string,
  offset: number,
  limit: number,
): { text: string; offset: number; limit: number; totalLines: number; returnedLines: number; nextOffset: number | null } {
  const lines = text.length === 0 ? [] : text.split('\n')
  const totalLines = lines.length
  const safeOffset = Math.max(1, Math.min(Math.trunc(offset) || 1, Math.max(1, totalLines)))
  const safeLimit = Math.max(1, Math.trunc(limit) || 1)
  const startIndex = safeOffset - 1
  const slice = lines.slice(startIndex, startIndex + safeLimit)
  const nextOffset = startIndex + slice.length < totalLines ? safeOffset + slice.length : null
  return {
    text: slice.join('\n'),
    offset: safeOffset,
    limit: safeLimit,
    totalLines,
    returnedLines: slice.length,
    nextOffset,
  }
}

/**
 * Parse a `turn_range` expression such as `3`, `2-5`, `2..5`, or `2:5`.
 * @param raw - caller expression.
 * @returns inclusive [start, end], or undefined when malformed.
 */
export function parseTurnRange(raw: string | undefined): { start: number; end: number } | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const single = /^(\d+)$/.exec(trimmed)
  if (single !== null) {
    const value = Number(single[1])
    return value > 0 ? { start: value, end: value } : undefined
  }
  const range = /^(\d+)\s*(?:-|\.\.|:)\s*(\d+)$/.exec(trimmed)
  if (range === null) return undefined
  const start = Number(range[1])
  const end = Number(range[2])
  if (start <= 0 || end <= 0) return undefined
  return start <= end ? { start, end } : { start: end, end: start }
}
