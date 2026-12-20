/**
 * Deterministic turn-summary extraction.
 *
 * The primary path parses the `<turn_index>...</turn_index>` block the main
 * model writes at the end of its final reply. The deterministic structured
 * extractor is a silent fallback used only when the tag is missing, and the
 * backfill composer is used after an auxiliary model writes a missing summary.
 *
 * Every code-authored fixed part — the leading read-back anchor and the
 * trailing interrupted marker — is budgeted before the body so it stays whole
 * whenever the character budget can hold it; the final text never exceeds
 * `maxChars`.
 *
 * @module index-library-context-mechanism/core/summarizer
 */
import type { RawTurnRecord } from './types.js'

/** Machine-readable wrapper the main model must emit at the end of each turn. */
export const TURN_INDEX_TAG = 'turn_index'
export const TURN_INDEX_OPEN = `<${TURN_INDEX_TAG}>`
export const TURN_INDEX_CLOSE = `</${TURN_INDEX_TAG}>`

const TURN_INDEX_PATTERN = /<turn_index>([\s\S]*?)<\/turn_index>/gi

/** Opening marker of the mechanically written read-back anchor. */
export const RECALL_ANCHOR_OPEN = '[回读:'

/** Code-authored suffix marking a summary recovered from an unfinished turn. */
export const INTERRUPTED_SUMMARY_TAG = '(turn was interrupted before it finished)'

const INTERRUPTED_MARKER_SEPARATOR = ' | '

/**
 * Truncate a string to a hard budget of Unicode code points.
 * @param text - source text.
 * @param maxChars - maximum number of code points kept.
 * @returns the prefix that fits the budget exactly.
 */
export function hardTruncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  return points.slice(0, maxChars).join('')
}

/** Collapse all whitespace runs to single spaces and trim. */
export function normalizeSummaryText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Remove every `<turn_index>...</turn_index>` block from assistant prose. */
export function stripTurnIndexTags(text: string): string {
  return text
    .replace(TURN_INDEX_PATTERN, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+(?=\n|$)/g, '\n')
    .trim()
}

/** Number of Unicode code points in a string. */
function charLength(text: string): number {
  return Array.from(text).length
}

/**
 * Render the read-back anchor a summary starts with.
 *
 * The adapter records, mechanically, which historical turns this turn read back
 * through a retrieval tool. The anchor is hard-written here — never authored by
 * the model — so the frozen summary states its own provenance.
 *
 * @param turnIds - recalled turn ids; duplicates are collapsed and sorted.
 * @returns the anchor text, or an empty string when nothing was read back.
 */
export function renderRecallAnchor(turnIds: readonly number[]): string {
  const unique = [...new Set(turnIds.filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b)
  if (unique.length === 0) return ''
  return `${RECALL_ANCHOR_OPEN} ${unique.map(id => `Turn ${id}`).join(', ')}]`
}

/**
 * Bound a read-back anchor to a code-point budget without slicing it.
 * When the full list cannot fit, the anchor names as many turns as fit and
 * ends with `… +K`, or is omitted when even the compressed form cannot fit.
 * @param turnIds - recalled turn ids.
 * @param maxChars - code-point budget for the anchor.
 * @returns complete anchor text within budget, or an empty string.
 */
function boundedRecallAnchor(turnIds: readonly number[], maxChars: number): string {
  const unique = [...new Set(turnIds.filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b)
  if (unique.length === 0 || maxChars <= 0) return ''
  const full = renderRecallAnchor(unique)
  if (charLength(full) <= maxChars) return full
  for (let take = unique.length - 1; take >= 0; take -= 1) {
    const shown = unique.slice(0, take)
    const omitted = unique.length - take
    const candidate = take === 0
      ? `${RECALL_ANCHOR_OPEN} … +${omitted}]`
      : `${RECALL_ANCHOR_OPEN} ${shown.map(id => `Turn ${id}`).join(', ')}, … +${omitted}]`
    if (charLength(candidate) <= maxChars) return candidate
  }
  return ''
}

/**
 * Extract the last `<turn_index>` block from an assistant reply.
 * @param text - final assistant reply text.
 * @param maxChars - hard character budget (code points).
 * @returns clean bounded summary text, or undefined when no usable tag exists.
 */
export function extractTurnIndex(text: string, maxChars: number): string | undefined {
  let last: string | undefined
  for (const match of text.matchAll(TURN_INDEX_PATTERN)) {
    last = match[1]
  }
  if (last === undefined) return undefined
  const clean = normalizeSummaryText(last)
  if (clean.length === 0) return undefined
  return hardTruncateChars(clean, maxChars)
}

/** Build the deterministic body (topic, tools, outcome) within one budget. */
function fallbackBody(turn: RawTurnRecord, maxChars: number): string {
  if (maxChars <= 0) return ''
  const topicSource = normalizeSummaryText(turn.userText)
  const outcomeSource = normalizeSummaryText(stripTurnIndexTags(turn.finalAssistantText))
  const tools = uniqueToolNames(turn)
  const topicBudget = Math.max(1, Math.min(72, Math.floor(maxChars * 0.35)))
  const outcomeBudget = Math.max(1, Math.floor(maxChars * 0.45))
  const topic = hardTruncateChars(topicSource, topicBudget)
  const outcome = hardTruncateChars(outcomeSource, outcomeBudget)
  const toolPart = tools.length > 0 ? `Tools: ${tools.join(', ')}` : 'Tools: none'
  const parts: string[] = []
  if (topic.length > 0) parts.push(`Topic: ${topic}`)
  parts.push(toolPart)
  if (outcome.length > 0) parts.push(`Outcome: ${outcome}`)
  return hardTruncateChars(parts.join(' | '), maxChars)
}

/**
 * Compose one summary inside a hard code-point budget.
 *
 * The trailing interrupted marker (when it fits) and a bounded leading recall
 * anchor are reserved first; the remaining budget goes to the sanitized body.
 * Fixed parts are never sliced, and the result never exceeds `maxChars`.
 */
function composeSummary(
  anchorIds: readonly number[],
  body: string,
  partial: boolean,
  maxChars: number,
): string {
  if (maxChars <= 0) return ''
  const marker = partial ? INTERRUPTED_SUMMARY_TAG : ''
  const markerLength = charLength(marker)
  let includeMarker = false
  let budget = maxChars
  if (markerLength > 0) {
    if (maxChars >= markerLength + INTERRUPTED_MARKER_SEPARATOR.length + 1) {
      includeMarker = true
      budget = maxChars - markerLength - INTERRUPTED_MARKER_SEPARATOR.length
    } else if (maxChars >= markerLength) {
      // The marker alone fits; no room for body or anchor with its separator.
      return hardTruncateChars(sanitizeSummaryBody(marker), maxChars)
    }
  }
  const cleanBody = sanitizeSummaryBody(body)
  const bodyLength = charLength(cleanBody)
  let anchor = ''
  if (anchorIds.length > 0 && budget > 0) {
    const full = renderRecallAnchor(anchorIds)
    if (charLength(full) <= budget) {
      anchor = full
    } else {
      // Try to keep some body while fitting the compressed anchor; reduce the
      // body reservation step by step before giving up on the anchor.
      const reserves = bodyLength > 0
        ? [Math.min(24, bodyLength), Math.min(8, bodyLength), 1]
        : [0]
      for (const reserve of reserves) {
        anchor = boundedRecallAnchor(anchorIds, Math.max(0, budget - reserve))
        if (anchor.length > 0) break
      }
      if (anchor.length === 0) anchor = boundedRecallAnchor(anchorIds, budget)
    }
  }
  const anchorCost = anchor.length === 0 ? 0 : charLength(anchor) + 1
  const bodyPart = hardTruncateChars(cleanBody, Math.max(0, budget - anchorCost))
  const pieces: string[] = []
  if (anchor.length > 0) pieces.push(anchor)
  if (bodyPart.length > 0) pieces.push(bodyPart)
  let composed = pieces.join(' ')
  if (includeMarker) {
    composed = composed.length > 0
      ? `${composed}${INTERRUPTED_MARKER_SEPARATOR}${INTERRUPTED_SUMMARY_TAG}`
      : INTERRUPTED_SUMMARY_TAG
  }
  return hardTruncateChars(sanitizeSummaryBody(composed), maxChars)
}

/**
 * Deterministic, zero-LLM structured fallback summary for one turn.
 * It reads only the already recorded raw turn and stays within `maxChars`.
 * @param turn - raw turn record.
 * @param maxChars - hard character budget.
 * @returns a compact one-line summary.
 */
export function extractFallbackSummary(turn: RawTurnRecord, maxChars: number): string {
  return composeSummary([], fallbackBody(turn, maxChars), turn.partial === true, maxChars)
}

/**
 * Produce the immutable summary text for a turn.
 *
 * The returned text never exceeds `maxChars` code points. The code-authored
 * read-back anchor and the interrupted marker are budgeted first and stay
 * whole whenever the budget can hold them; the body is shortened instead.
 *
 * @param turn - raw turn record.
 * @param maxChars - hard character budget.
 * @returns text and provenance.
 */
export function generateTurnSummary(
  turn: RawTurnRecord,
  maxChars: number,
): { readonly text: string; readonly source: 'model' | 'fallback' } {
  const anchorIds = turn.recalledTurnIds ?? []
  const candidates = [turn.finalAssistantText, ...turn.assistantTexts.slice().reverse()]
  for (const candidate of candidates) {
    const extracted = extractTurnIndex(candidate, maxChars)
    if (extracted !== undefined) {
      return { text: composeSummary(anchorIds, extracted, turn.partial === true, maxChars), source: 'model' }
    }
  }
  return {
    text: composeSummary(anchorIds, fallbackBody(turn, maxChars), turn.partial === true, maxChars),
    source: 'fallback',
  }
}

/**
 * Compose a model-written backfill summary for a turn whose own reply lacked a
 * usable `<turn_index>` block. The code-authored read-back anchor and, for a
 * partial turn, the interrupted marker stay inside the hard budget.
 *
 * @param turn - raw turn record.
 * @param text - model-written summary body.
 * @param maxChars - hard character budget.
 * @returns bounded summary text with `source: 'model'`.
 */
export function generateBackfilledSummary(
  turn: RawTurnRecord,
  text: string,
  maxChars: number,
): { readonly text: string; readonly source: 'model' } {
  const body = normalizeSummaryText(text)
  return {
    text: composeSummary(turn.recalledTurnIds ?? [], body, turn.partial === true, maxChars),
    source: 'model',
  }
}

/**
 * Re-bound a persisted summary to a smaller character budget while keeping its
 * code-authored leading recall anchor and trailing interrupted marker whole
 * whenever they fit. The body is shortened first; output stays within budget.
 *
 * @param text - persisted summary text.
 * @param maxChars - current hard character budget.
 * @returns sanitized, bounded summary text.
 */
export function truncateSummaryKeepingFixedParts(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const sanitized = sanitizeSummaryBody(text)
  if (charLength(sanitized) <= maxChars) return sanitized
  const markerSuffix = `${INTERRUPTED_MARKER_SEPARATOR}${INTERRUPTED_SUMMARY_TAG}`
  let body = text
  let partial = false
  if (body.endsWith(markerSuffix)) {
    partial = true
    body = body.slice(0, -markerSuffix.length)
  } else if (body === INTERRUPTED_SUMMARY_TAG) {
    partial = true
    body = ''
  }
  const anchorIds: number[] = []
  if (body.startsWith(RECALL_ANCHOR_OPEN)) {
    const close = body.indexOf(']')
    if (close !== -1) {
      const anchor = body.slice(0, close + 1)
      for (const match of anchor.matchAll(/Turn\s+(\d+)/g)) anchorIds.push(Number(match[1]))
      body = body.slice(close + 1).replace(/^ /, '')
    }
  }
  return composeSummary(anchorIds, body, partial, maxChars)
}

/** Make sure summary text cannot terminate the checkpoint tag that carries it. */
export function sanitizeSummaryBody(text: string): string {
  return text
    .replace(/<\/turn_summary/gi, '<\\/turn_summary')
    .replace(/<\/immutable_turn_summaries>/gi, '<\\/immutable_turn_summaries>')
    .replace(/<\/index_context_checkpoint>/gi, '<\\/index_context_checkpoint>')
    .replace(/<\/library_index>/gi, '<\\/library_index>')
    .replace(/<\/library_note>/gi, '<\\/library_note>')
}

/**
 * Extract deterministic search keywords from summary text, tool names and user prompt.
 * @param text - combined searchable text.
 * @param limit - maximum keywords.
 * @returns unique lowercase keywords in first-seen order.
 */
export function extractKeywords(text: string, limit = 12): string[] {
  const found = new Set<string>()
  const pattern = /[A-Za-z0-9_./:-]{3,}|[\u4e00-\u9fff]{2,}/g
  for (const match of text.matchAll(pattern)) {
    const token = match[0].toLowerCase()
    if (token.length > 40) continue
    found.add(token)
    if (found.size >= limit) break
  }
  return [...found]
}

/** Unique tool names used by a turn, in call order. */
export function uniqueToolNames(turn: RawTurnRecord): string[] {
  const seen = new Set<string>()
  for (const call of turn.toolCalls) seen.add(call.name)
  for (const result of turn.toolResults) {
    if (result.name !== undefined) seen.add(result.name)
  }
  return [...seen]
}

/** Build the machine-parseable, byte-stable Tier-1 summary tag for one turn. */
export function renderTurnSummaryTag(turnId: number, text: string): string {
  return `<turn_summary turn="${turnId}">${text}</turn_summary>`
}

/**
 * Parse every `<turn_summary turn="N">...</turn_summary>` block from checkpoint text.
 * @param text - durable checkpoint message text.
 * @returns turn id -> raw summary text.
 */
export function parseTurnSummaryTags(text: string): Map<number, string> {
  const found = new Map<number, string>()
  const pattern = /<turn_summary\s+turn="(\d+)"[^>]*>([\s\S]*?)<\/turn_summary>/g
  for (const match of text.matchAll(pattern)) {
    const turnId = Number(match[1])
    if (!Number.isSafeInteger(turnId) || turnId <= 0) continue
    if (!found.has(turnId)) {
      found.set(turnId, match[2].replace(/<\\\/turn_summary/gi, '</turn_summary').trim())
    }
  }
  return found
}
