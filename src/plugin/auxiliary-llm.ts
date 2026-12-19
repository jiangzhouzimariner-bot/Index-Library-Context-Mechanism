/**
 * Shared one-shot auxiliary LLM request for plugin-generated summaries
 * (Tier-2 library index and missing Tier-1 turn backfill).
 *
 * Streams through `ctx.llm.stream()` with an explicit purpose tag, never enters
 * the Session log, and returns undefined when the service/route is unavailable,
 * the stream fails to stop cleanly, or the model produced no usable text.
 *
 * @module dsh-plugin-index-context/plugin/auxiliary-llm
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { hardTruncateChars, normalizeSummaryText, sanitizeSummaryBody } from '../core/summarizer.js'

/** Inputs for one auxiliary summary request. */
export interface AuxiliarySummaryRequest {
  readonly purpose: 'index-context-library' | 'index-context-turn-backfill'
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  readonly system: string
  readonly userText: string
  readonly maxChars: number
  readonly signal?: AbortSignal
}

/**
 * Stream one auxiliary summary request and return sanitized bounded text.
 * @param ctx - host plugin context providing the optional `llm` service.
 * @param request - route, prompt, purpose, and character budget.
 * @returns sanitized single-line text, or undefined when unavailable/empty.
 */
export async function summarizeAuxiliaryText(
  ctx: Context,
  request: AuxiliarySummaryRequest,
): Promise<string | undefined> {
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  const message: RequestMessage = {
    role: 'user',
    content: [{ type: 'text', text: request.userText }],
  }
  const options: GenerateOptions = {
    provider: request.provider,
    model: request.model,
    system: request.system,
    messages: [message],
    sessionId: request.sessionId,
    purpose: request.purpose,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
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
  return hardTruncateChars(sanitizeSummaryBody(clean), request.maxChars)
}
