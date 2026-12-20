/**
 * Shared one-shot auxiliary LLM request for plugin-generated summaries
 * (Tier-2 library index and Tier-1 turn summaries).
 *
 * Streams through `ctx.llm.stream()` with an explicit purpose tag, never enters
 * the Session log, and returns undefined when the service/route is unavailable,
 * the stream fails to stop cleanly, or the model produced no usable text.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/auxiliary-llm
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { hardTruncateChars, normalizeSummaryText, sanitizeSummaryBody } from '../core/summarizer.js'

/** Inputs for one auxiliary summary request. */
export interface AuxiliarySummaryRequest {
  readonly purpose: 'index-library-context-mechanism-library' | 'index-library-context-mechanism-turn-summary'
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  /** Exact request messages; one-shot callers usually pass one user message. */
  readonly messages: readonly RequestMessage[]
  /** System slot for one-shot callers; turn summaries keep it inside `messages`. */
  readonly system?: string
  /** Tool declarations exposed to the model, when the caller mirrors a model prefix. */
  readonly tools?: readonly ToolSchema[]
  /** Session-folded tool history for the same prefix, when available. */
  readonly toolHistory?: ToolHistory
  readonly maxChars: number
  readonly signal?: AbortSignal
}

/**
 * Stream one auxiliary summary request and return sanitized bounded text.
 * @param ctx - host plugin context providing the optional `llm` service.
 * @param request - route, prompt/messages, tools, purpose, and character budget.
 * @returns sanitized single-line text, or undefined when unavailable/empty.
 */
export async function summarizeAuxiliaryText(
  ctx: Context,
  request: AuxiliarySummaryRequest,
): Promise<string | undefined> {
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  const options: GenerateOptions = {
    provider: request.provider,
    model: request.model,
    messages: [...request.messages],
    ...(request.system === undefined ? {} : { system: request.system }),
    ...(request.tools === undefined || request.tools.length === 0 ? {} : { tools: [...request.tools] }),
    ...(request.toolHistory === undefined ? {} : { toolHistory: request.toolHistory }),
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
