/**
 * Pure turn ingestion and raw-ledger helpers.
 *
 * @module index-library-context/core/turn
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
  /** Set when the turn never received a `turn/end` and was rebuilt from the log. */
  partial?: true
  /** Turns this turn read back through a retrieval tool (captured mechanically). */
  recalledTurnIds?: number[]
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
    ...builder.partial === true ? { partial: true } : {},
    ...builder.recalledTurnIds === undefined || builder.recalledTurnIds.length === 0
      ? {}
      : { recalledTurnIds: Object.freeze([...new Set(builder.recalledTurnIds)].sort((a, b) => a - b)) },
  })
}

/**
 * One normalized event fact the pure reducer needs.
 *
 * A host adapter converts its own session events into this shape so `src/core`
 * never imports a harness runtime type, while live ingestion and log rebuilds
 * share the exact same semantics.
 */
export interface TurnEventInput {
  readonly type: 'turn/start' | 'turn/end' | 'user/message' | 'assistant/message' | 'tool/call' | 'tool/result'
  /** Owning turn, when the event carries one (`turn/start`, `turn/end`, `assistant/message`, `tool/result`). */
  readonly turn?: number
  /** Extracted text content. */
  readonly text?: string
  readonly callId?: string
  readonly toolName?: string
  readonly isError?: boolean
  readonly time?: number
}

/**
 * Apply one normalized event to a turn builder. Shared by live ingestion and
 * cold-ledger rebuilds so both produce byte-identical records.
 * @param builder - mutable turn under construction.
 * @param event - normalized event fact.
 */
export function applyTurnEvent(builder: RawTurnBuilder, event: TurnEventInput): void {
  switch (event.type) {
    case 'user/message': {
      const text = event.text ?? ''
      if (text.length === 0) return
      builder.userText = builder.userText === undefined || builder.userText.length === 0
        ? text
        : `${builder.userText}\n${text}`
      builder.transcript.push({ role: 'user', text })
      return
    }
    case 'tool/call': {
      const callId = event.callId ?? ''
      const name = event.toolName ?? ''
      const args = event.text ?? ''
      builder.toolCalls.push({ callId, name, arguments: args })
      builder.transcript.push({ role: 'tool-call', text: args, toolName: name, callId })
      return
    }
    case 'tool/result': {
      const callId = event.callId ?? ''
      const text = event.text ?? ''
      const call = builder.toolCalls.find(item => item.callId === callId)
      const isError = event.isError === true
      builder.toolResults.push({
        callId,
        ...call === undefined ? {} : { name: call.name },
        text,
        isError,
      })
      builder.transcript.push({
        role: 'tool-result',
        text,
        ...call === undefined ? {} : { toolName: call.name },
        callId,
        isError,
      })
      // A successful `get_turn_raw` call is a mechanical read-back: its target
      // turn id goes into the read-back anchor. Same rule as the live adapter.
      if (call?.name === 'get_turn_raw' && !isError) {
        try {
          const parsed = JSON.parse(call.arguments) as { turn_id?: unknown }
          if (typeof parsed.turn_id === 'number' && Number.isSafeInteger(parsed.turn_id) && parsed.turn_id > 0) {
            builder.recalledTurnIds = [...(builder.recalledTurnIds ?? []), parsed.turn_id]
          }
        } catch {
          // Malformed arguments never break the reducer.
        }
      }
      return
    }
    case 'assistant/message': {
      const text = event.text ?? ''
      if (text.trim().length === 0) return
      builder.assistantTexts.push(text)
      builder.transcript.push({ role: 'assistant', text })
      return
    }
    default:
      return
  }
}

/**
 * Rebuild one turn's record from a normalized event log.
 *
 * Two cases need this:
 * - a turn interrupted by a provider context overflow, a cancellation, or a
 *   crash never received a `turn/end`, so live ingestion never produced a
 *   record for it while its messages are still on the model-visible surface;
 * - a turn that ended before the plugin was mounted (or before its state was
 *   restored) has no engine record at all.
 *
 * Either way the content is currently injected into the context, so an archive
 * pass that only walks already-ingested turns would leave it behind and let a
 * later checkpoint overwrite it.
 *
 * @param sessionId - owning session.
 * @param turnId - 1-based turn to rebuild.
 * @param events - normalized events in log order.
 * @returns the record (`partial` when the turn never ended), or undefined when the turn is absent.
 */
export function collectTurn(
  sessionId: string,
  turnId: number,
  events: readonly TurnEventInput[],
): RawTurnRecord | undefined {
  const builder = createRawTurnBuilder(sessionId, turnId)
  let open = false
  let ended = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      if (event.turn === turnId) {
        open = true
        if (event.time !== undefined) builder.startedAt = event.time
        continue
      }
      // Another turn started: this one can no longer receive events.
      if (open) break
      continue
    }
    if (event.type === 'turn/end') {
      if (event.turn === turnId) {
        ended = true
        if (event.time !== undefined) builder.endedAt = event.time
        break
      }
      if (open) break
      continue
    }
    if (!open) continue
    // Only events the owning turn stamped, or unscoped surface events that
    // belong to whatever turn is open, may join this record.
    if (event.turn !== undefined && event.turn !== turnId) continue
    applyTurnEvent(builder, event)
  }
  if (!open) return undefined
  if (!ended) builder.partial = true
  if (builder.assistantTexts.length > 0) {
    builder.finalAssistantText = builder.assistantTexts[builder.assistantTexts.length - 1]
  }
  return finalizeRawTurn(builder)
}

/**
 * Rebuild every turn present in the log, in ascending order.
 * @param sessionId - owning session.
 * @param events - normalized events in log order.
 * @returns one record per `turn/start` seen.
 */
export function collectTurns(sessionId: string, events: readonly TurnEventInput[]): RawTurnRecord[] {
  const turnIds: number[] = []
  for (const event of events) {
    if (event.type !== 'turn/start' || event.turn === undefined) continue
    if (!turnIds.includes(event.turn)) turnIds.push(event.turn)
  }
  const records: RawTurnRecord[] = []
  for (const turnId of turnIds.sort((a, b) => a - b)) {
    const record = collectTurn(sessionId, turnId, events)
    if (record !== undefined) records.push(record)
  }
  return records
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
 */export function parseTurnRange(raw: string | undefined): { start: number; end: number } | undefined {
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
