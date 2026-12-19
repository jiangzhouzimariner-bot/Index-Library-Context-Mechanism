/**
 * Model-written backfill for a missing Tier-1 turn summary.
 *
 * A turn that ends (or is adopted) without the model's `<turn_index>` block —
 * an interrupted, aborted, or cut-off turn — keeps the deterministic fallback
 * only as a placeholder while it is still in the hot window. Before the window
 * freezes it (the next turn's pre-step) or a collision packs it, the plugin
 * asks the routed model for one compact summary from the turn's raw record.
 * The call is a one-shot auxiliary request (`purpose:
 * 'index-context-turn-backfill'`) and never enters the Session log. The
 * deterministic fallback stays when no LLM service or route is available or
 * when the call fails.
 *
 * @module dsh-plugin-index-context/plugin/turn-backfill
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { hardTruncateChars, normalizeSummaryText, sanitizeSummaryBody, stripTurnIndexTags } from '../core/summarizer.js'
import type { RawTurnRecord } from '../core/types.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'index-context-turn-backfill': true
  }
}

/** Route and inputs for one missing Tier-1 summary backfill. */
export interface TurnBackfillInput {
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  readonly turn: RawTurnRecord
  readonly maxChars: number
  readonly signal?: AbortSignal
}

const EXCERPT_LIMITS = {
  user: 1200,
  assistant: 1200,
  assistantMessages: 3,
  toolCalls: 12,
  toolArguments: 200,
  toolResults: 12,
  toolResultText: 300,
} as const

/** Clip text to a code-point budget, marking an omitted tail. */
function clipExcerpt(text: string, maxChars: number): string {
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  if (maxChars <= 1) return '…'
  return `${points.slice(0, maxChars - 1).join('')}…`
}

/**
 * Render a bounded excerpt of one turn's raw record for the backfill prompt.
 * @param turn - raw turn record.
 * @returns compact excerpt text.
 */
export function renderTurnBackfillExcerpt(turn: RawTurnRecord): string {
  const lines: string[] = []
  const user = normalizeSummaryText(turn.userText)
  lines.push(`USER: ${clipExcerpt(user, EXCERPT_LIMITS.user) || '(none)'}`)
  if (turn.toolCalls.length > 0) {
    lines.push('TOOL CALLS:')
    for (const call of turn.toolCalls.slice(-EXCERPT_LIMITS.toolCalls)) {
      lines.push(`- ${call.name}(${clipExcerpt(normalizeSummaryText(call.arguments), EXCERPT_LIMITS.toolArguments)})`)
    }
    if (turn.toolCalls.length > EXCERPT_LIMITS.toolCalls) {
      lines.push(`- … ${turn.toolCalls.length - EXCERPT_LIMITS.toolCalls} earlier calls`)
    }
  }
  if (turn.toolResults.length > 0) {
    lines.push('TOOL RESULTS:')
    for (const result of turn.toolResults.slice(-EXCERPT_LIMITS.toolResults)) {
      const label = result.name === undefined ? result.callId : result.name
      const text = clipExcerpt(normalizeSummaryText(result.text), EXCERPT_LIMITS.toolResultText)
      lines.push(`- ${label}${result.isError ? ' [ERROR]' : ''}: ${text}`)
    }
    if (turn.toolResults.length > EXCERPT_LIMITS.toolResults) {
      lines.push(`- … ${turn.toolResults.length - EXCERPT_LIMITS.toolResults} earlier results`)
    }
  }
  const assistantTexts = turn.assistantTexts
    .map(text => normalizeSummaryText(stripTurnIndexTags(text)))
    .filter(text => text.length > 0)
  const shown = assistantTexts.slice(-EXCERPT_LIMITS.assistantMessages)
  if (shown.length > 0) {
    lines.push('ASSISTANT:')
    for (const text of shown) lines.push(`- ${clipExcerpt(text, EXCERPT_LIMITS.assistant)}`)
    if (assistantTexts.length > shown.length) {
      lines.push(`- … ${assistantTexts.length - shown.length} earlier messages`)
    }
  }
  return lines.join('\n')
}

/**
 * Render the system directive for the turn-summary backfill call.
 * @param maxChars - hard character budget for the summary.
 * @returns system prompt text.
 */
export function renderTurnBackfillSystemPrompt(maxChars: number): string {
  return [
    'You backfill the missing Tier-1 turn summary for a conversation turn that ended before writing its <turn_index> (interrupted or cut off).',
    'The user message is a bounded excerpt of that turn\'s raw record.',
    '',
    'Rules:',
    '- Ground every fact in the excerpt. Never invent paths, commands, error codes, or conclusions.',
    `- Output exactly one compact line of at most ${maxChars} characters, in the dominant language of the turn.`,
    '- Lead with the turn\'s topic; then keep the key work/outcome and the strongest hard anchors: file paths, core function/class names, error codes, commands, decisions, and conclusions.',
    '- If the excerpt shows the turn was interrupted before finishing, say what was done and that it was interrupted.',
    '- Omit turn numbers, meta commentary, markdown, and quotation marks.',
    '- Output only the summary text. Do not call any tool.',
  ].join('\n')
}

/**
 * Render the user message carrying one turn's bounded raw excerpt.
 * @param turn - raw turn record.
 * @param maxChars - hard character budget for the summary.
 * @returns user prompt text.
 */
export function renderTurnBackfillUserPrompt(turn: RawTurnRecord, maxChars: number): string {
  const interruption = turn.partial === true ? ' It was interrupted before finishing.' : ''
  return [
    `Turn ${turn.turnId} ended without a <turn_index>.${interruption}`,
    'Raw turn excerpt (bounded):',
    renderTurnBackfillExcerpt(turn),
    '',
    `Write the missing turn index now (at most ${maxChars} characters, one line).`,
  ].join('\n')
}

/**
 * Ask the routed model for one missing Tier-1 summary.
 *
 * Returns undefined when the LLM service is absent, the stream ends without a
 * clean stop, or the model produced no usable text. The caller keeps the
 * deterministic fallback in that case. Cancellation is the caller's concern:
 * this function forwards `signal` and lets stream errors propagate.
 *
 * @param ctx - Host plugin context providing the optional `llm` service.
 * @param input - route, raw turn, and character budget.
 * @returns sanitized, single-line, bounded summary text, or undefined.
 */
export async function summarizeTurnBackfill(
  ctx: Context,
  input: TurnBackfillInput,
): Promise<string | undefined> {
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  const message: RequestMessage = {
    role: 'user',
    content: [{ type: 'text', text: renderTurnBackfillUserPrompt(input.turn, input.maxChars) }],
  }
  const options: GenerateOptions = {
    provider: input.provider,
    model: input.model,
    system: renderTurnBackfillSystemPrompt(input.maxChars),
    messages: [message],
    sessionId: input.sessionId,
    purpose: 'index-context-turn-backfill',
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
  const assembler = new BlockAssembler()
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  if (assembler.finish.kind !== 'stop') return undefined
  let text = ''
  for (const block of assembler.blocks()) {
    if (block.type === 'text') text += block.text
  }
  const clean = normalizeSummaryText(text)
  if (clean.length === 0) return undefined
  return hardTruncateChars(sanitizeSummaryBody(clean), input.maxChars)
}
