/**
 * Prompts injected through `ctx.systemPrompt`: the strict grounding rule and
 * the model-authored `<turn_index>` output contract.
 *
 * @module index-library-context/core/prompt
 */
import { TURN_INDEX_CLOSE, TURN_INDEX_OPEN } from './summarizer.js'

/** Name of the system prompt section registered by the plugin. */
export const PROMPT_SECTION_NAME = 'index-context:grounding'

/**
 * Render the model-facing output contract for immutable turn indexes.
 * @param indexMaxChars - configured hard character limit.
 * @returns system prompt section text.
 */
export function renderTurnIndexContract(indexMaxChars: number): string {
  return [
    '## Turn Index Contract (mandatory)',
    '',
    'After every tool call, code edit, and report in a turn is completely finished — and immediately before you end your final reply for that turn — you MUST append one machine-parseable index block at the very end of your reply:',
    '',
    `${TURN_INDEX_OPEN}...${TURN_INDEX_CLOSE}`,
    '',
    'Rules:',
    `- The text inside ${TURN_INDEX_OPEN}...${TURN_INDEX_CLOSE} is this turn's immutable Tier-1 summary: core topic, key changes/conclusions, and hard anchors such as file paths, core function/class names, error codes, commands, and the final conclusion.`,
    `- Hard limit: at most ${indexMaxChars} characters. Anything longer is hard-truncated by the harness.`,
    '- Keep it on a single compact line when possible. Do not wrap the tag in code fences.',
    `- Put nothing after ${TURN_INDEX_CLOSE}: it must be the final content of the turn.`,
    '- This index becomes the only surviving detail once the turn leaves the hot window. If you omit the tag, a lower-quality deterministic fallback is used.',
  ].join('\n')
}

/**
 * Render the non-negotiable anti-hallucination / grounding rule.
 * @returns system prompt section text.
 */
export function renderGroundingRule(): string {
  return [
    '## Strict Grounding Rule (non-negotiable)',
    '',
    'Earlier turns outside the active hot window survive only as immutable Tier-1 turn summaries; many of them are folded into Tier-2 libraries whose library names are resident in the prefix. Full raw records live in the lossless cold ledger.',
    'You MUST NOT guess, reconstruct from memory, or fabricate forgotten code, file paths, command flags, parameters, error messages, stack traces, or tool outputs.',
    'If a detail is not shown verbatim in the current hot window or in a resident summary:',
    '- call `open_library` with the `library_id` resident in the `<library_index>` block to expand that library and read every Tier-1 turn summary inside it;',
    '- call `get_turn_raw` with the `turn_id` to read the lossless raw messages and tool calls of one turn;',
    '- call `read_archived_output` with the `archive_id` (optional `offset` / `limit` / `keyword`) to page through an oversized tool output archived to disk.',
    'State only details you have verified directly in the current context or through those tools. If a record does not exist, say so instead of inventing it.',
  ].join('\n')
}

/** Combined system prompt section text for the plugin. */
export function renderIndexContextPrompt(indexMaxChars: number, strictGrounding = true): string {
  const contract = renderTurnIndexContract(indexMaxChars)
  return strictGrounding ? [renderGroundingRule(), '', contract].join('\n') : contract
}
