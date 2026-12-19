/**
 * Model-written Tier-2 library index.
 *
 * When the index-context compaction engine packs a library (context overflow
 * or `/compact`), it asks the conversation's own model to condense the member
 * Tier-1 summaries into one library index line. The deterministic
 * highest-recall digest stays as the fallback when no LLM service or route is
 * available, or when the auxiliary call fails: compaction must still free the
 * context window.
 *
 * The call goes through `ctx.llm.stream()` as one-shot auxiliary request
 * (`purpose: 'index-context-library'`) and never enters the Session log; only
 * the bounded, sanitized index text is stored on the library record.
 *
 * @module dsh-plugin-index-context/plugin/library-summary
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { hardTruncateChars, normalizeSummaryText, sanitizeSummaryBody } from '../core/summarizer.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'index-context-library': true
  }
}

/** One member Tier-1 summary offered to the library-index summarizer. */
export interface LibrarySummaryMember {
  readonly turnId: number
  readonly text: string
  readonly recallCount: number
}

/** Route and inputs for one model-written library index. */
export interface LibraryIndexSummaryInput {
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  readonly from: number
  readonly to: number
  readonly members: readonly LibrarySummaryMember[]
  readonly maxChars: number
  readonly signal?: AbortSignal
}

/**
 * Render the system directive for the library-index summarizer.
 * @param maxChars - hard character budget for the index line.
 * @returns system prompt text.
 */
export function renderLibraryIndexSystemPrompt(maxChars: number): string {
  return [
    'You write the Tier-2 library index for a long-term memory plugin.',
    'A library folds a contiguous range of older conversation turns. Only one line — its library index — stays resident in future prompts; the member Tier-1 turn summaries are provided in the user message.',
    '',
    'Rules:',
    '- Ground every fact in the provided Tier-1 turn summaries. Never invent paths, commands, error codes, or conclusions.',
    `- Output exactly one compact line of at most ${maxChars} characters, in the dominant language of the summaries.`,
    '- Lead with the shared theme; then keep the strongest recall anchors: key entities, file paths, core function/class names, error codes, commands, decisions, and conclusions.',
    '- Prefer facts a future reader would search for. Omit turn numbers, the library id, meta commentary, markdown, and quotation marks.',
    '- If the turns do not share one theme, name the range briefly and list its main topics in order of importance.',
    '- Output only the index text. Do not call any tool.',
  ].join('\n')
}

/**
 * Render the user message carrying the member Tier-1 summaries.
 * @param input - library range and member summaries.
 * @returns user prompt text.
 */
export function renderLibraryIndexUserPrompt(input: LibraryIndexSummaryInput): string {
  const lines = [
    `Library range: turns ${input.from}-${input.to} (${input.members.length} turns).`,
    'Tier-1 turn summaries (ascending turn id):',
  ]
  for (const member of input.members) {
    const recall = member.recallCount > 0 ? ` | recalled ${member.recallCount}x` : ''
    lines.push(`[turn ${member.turnId}${recall}] ${member.text}`)
  }
  lines.push('', `Write the library index line now (at most ${input.maxChars} characters, one line).`)
  return lines.join('\n')
}

/**
 * Ask the routed model for one library index line.
 *
 * Returns undefined when the LLM service is absent, the stream ends without a
 * clean stop, or the model produced no usable text. The caller supplies the
 * deterministic fallback in that case. Cancellation is the caller's concern:
 * this function forwards `signal` and lets stream errors propagate.
 *
 * @param ctx - Host plugin context providing the optional `llm` service.
 * @param input - route, range, member summaries, and character budget.
 * @returns sanitized, single-line, bounded index text, or undefined.
 */
export async function summarizeLibraryIndex(
  ctx: Context,
  input: LibraryIndexSummaryInput,
): Promise<string | undefined> {
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  const message: RequestMessage = {
    role: 'user',
    content: [{ type: 'text', text: renderLibraryIndexUserPrompt(input) }],
  }
  const options: GenerateOptions = {
    provider: input.provider,
    model: input.model,
    system: renderLibraryIndexSystemPrompt(input.maxChars),
    messages: [message],
    sessionId: input.sessionId,
    purpose: 'index-context-library',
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
