/**
 * Plugin configuration schema: the user-facing knobs of the indexed context plugin.
 *
 * @module dsh-plugin-index-context/plugin/config
 */
import z from '@deepseek-ai/schemastery'
import type { IndexMode } from '../core/types.js'

/** User-facing plugin configuration (all fields optional; defaults come from the schema). */
export interface Config {
  /**
   * `freeze` (default) archives in batches so the prompt prefix stays byte-stable
   * for KV Cache hits; `rolling` archives the oldest turn every turn and keeps
   * the hot window flat (sacrificing part of the prefix cache hits).
   */
  mode?: IndexMode
  /**
   * Number of recent turns kept verbatim in the hot window. In `freeze` mode it
   * is also the batch threshold: once the window exceeds it, the accumulated
   * turns are frozen in one shot.
   */
  hotWindowTurns?: number
  /**
   * Newest hot turns kept verbatim when context pressure or `/compact` forces a
   * one-shot archive. `0` (default) archives the whole window.
   */
  overflowKeepTurns?: number
  /** Hard character limit for one immutable turn summary produced from `<turn_index>`. */
  indexMaxChars?: number
  /**
   * Inject the non-negotiable anti-hallucination rule into the system prompt.
   * Set to `false` to keep only the `<turn_index>` contract.
   */
  strictGrounding?: boolean
}

/** Schemastery schema (Cordis validates plugin config against this). */
export const Config: z<Config> = z.object({
  mode: z
    .union([z.const('freeze'), z.const('rolling')])
    .default('freeze')
    .description('Archival rhythm: "freeze" (default, KV-cache friendly batch freeze) or "rolling" (slide one turn at a time; sacrifices some prefix cache hits).'),
  hotWindowTurns: z
    .number()
    .min(0)
    .step(1)
    .default(4)
    .description('How many recent turns stay verbatim in the hot window; in freeze mode exceeding this threshold batch-archives the accumulated turns.'),
  overflowKeepTurns: z
    .number()
    .min(0)
    .step(1)
    .default(0)
    .description('Newest hot turns kept verbatim when context pressure or /compact triggers a one-shot archive. 0 archives the whole window.'),
  indexMaxChars: z
    .number()
    .min(16)
    .step(1)
    .default(200)
    .description('Hard character limit for the single-turn immutable index summary; longer <turn_index> text is truncated.'),
  strictGrounding: z
    .boolean()
    .default(true)
    .description('Inject the non-negotiable anti-hallucination rule (read the cold ledger instead of guessing). Set false to keep only the <turn_index> contract.'),
})

/** Constant internal compatibility-layer threshold for tool output archiving (2 KiB). */
export const TOOL_OUTPUT_MAX_BYTES = 2048

/** Default overflow retention (all but the newest 0 turns are archived in one shot). */
export const OVERFLOW_KEEP_TURNS = 0

/** Constant decay grace period in turns before a cold summary loses weight. */
export const DECAY_GRACE_TURNS = 2

/** Constant upper bound of mechanical weight. */
export const MAX_WEIGHT = 5

/** Constant initial mechanical weight for a freshly archived turn. */
export const INITIAL_WEIGHT = 1

/** Constant turns per Tier-1 library volume. */
export const VOLUME_SIZE = 5
