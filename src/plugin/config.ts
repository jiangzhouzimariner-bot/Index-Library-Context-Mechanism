/**
 * Plugin configuration schema: window/memory knobs, the grounding switch, and maxSessions.
 *
 * @module dsh-plugin-index-context/plugin/config
 */
import z from '@deepseek-ai/schemastery'
import type { IndexMode } from '../core/types.js'

/** User-facing plugin configuration (all fields optional; defaults come from the schema). */
export interface Config {
  /**
   * `freeze` (default) keeps the prompt prefix byte-stable for KV Cache hits:
   * the hot window fills to `2n` turns; when turn `2n` completes the oldest `n`
   * freeze in one shot (and every `n` turns after). `rolling` slides the window
   * every turn, which necessarily causes a big drop in prefix cache hit rate.
   */
  mode?: IndexMode
  /**
   * Verbatim hot-window size `n`. In `freeze` mode the window holds up to `2n`
   * turns and archives the oldest `n` at the end of turn `2n`.
   */
  hotWindowTurns?: number
  /** Hard character limit for one immutable Tier-1 turn summary produced from `<turn_index>`. */
  indexMaxChars?: number
  /**
   * Inject the strict anti-hallucination rule into the system prompt.
   * Set to `false` to keep only the `<turn_index>` contract.
   */
  strictGrounding?: boolean
  /**
   * Maximum number of session states kept in memory at once. The oldest
   * session is evicted (its snapshot is persisted to disk) when a new session
   * would exceed the cap. Defaults to 32.
   */
  maxSessions?: number
}

/** Schemastery schema (Cordis validates plugin config against this). */
export const Config: z<Config> = z.object({
  mode: z
    .union([z.const('freeze'), z.const('rolling')])
    .default('freeze')
    .description('Window rhythm: "freeze" (default, KV-cache friendly: fill to 2n turns; when turn 2n completes, freeze the oldest n) or "rolling" (slide one turn at a time; this necessarily causes a big drop in KV cache hit rate).'),
  hotWindowTurns: z
    .number()
    .min(1)
    .step(1)
    .default(4)
    .description('Verbatim hot-window size n. In freeze mode the window holds up to 2n turns and freezes the oldest n at the end of turn 2n.'),
  indexMaxChars: z
    .number()
    .min(16)
    .step(1)
    .default(200)
    .description('Hard character limit for one immutable Tier-1 turn summary; longer <turn_index> text is truncated.'),
  strictGrounding: z
    .boolean()
    .default(true)
    .description('Inject the strict anti-hallucination rule (read the cold ledger instead of guessing). Set false to keep only the <turn_index> contract.'),
  maxSessions: z
    .number()
    .min(1)
    .step(1)
    .default(32)
    .description('Maximum number of session states kept in memory at once; the oldest session is evicted to disk when a new one would exceed the cap.'),
})

/** Constant DSH compatibility-layer threshold for tool output archiving (2 KiB). */
export const TOOL_OUTPUT_MAX_BYTES = 2048
