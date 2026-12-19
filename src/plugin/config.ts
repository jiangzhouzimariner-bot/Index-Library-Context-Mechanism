/**
 * Plugin configuration schema: window/memory knobs, the grounding switch,
 * maxSessions, and the Tier-2 library-summary model override.
 *
 * Every field is a schemastery volatile field: at runtime the plugin receives
 * a stable `Volatile` reference per field and reads `.get()` at operation
 * time, so edits made through the UI settings page take effect without
 * remounting the plugin.
 *
 * @module dsh-plugin-index-context/plugin/config
 */
import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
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
  /**
   * Hard character limit for one immutable Tier-1 turn summary produced from
   * `<turn_index>` and for the model-written Tier-2 library index line.
   */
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
  /**
   * Provider for the auxiliary model call that writes the Tier-2 library index
   * at pack time. Leave unset (or empty) to follow the session's current route.
   */
  librarySummaryProvider?: string
  /**
   * Model id for the auxiliary model call that writes the Tier-2 library index
   * at pack time. Leave unset (or empty) to follow the session's current route.
   */
  librarySummaryModel?: string
}

/** Resolved configuration delivered to `apply`: every field is a live reference to the current value. */
export interface RuntimeConfig {
  mode: Volatile<IndexMode>
  hotWindowTurns: Volatile<number>
  indexMaxChars: Volatile<number>
  strictGrounding: Volatile<boolean>
  maxSessions: Volatile<number>
  librarySummaryProvider: Volatile<string | undefined>
  librarySummaryModel: Volatile<string | undefined>
}

/** Schemastery schema (Cordis validates plugin config against this). */
export const Config: z<Config, RuntimeConfig> = z.object({
  mode: z
    .union([z.const('freeze'), z.const('rolling')])
    .default('freeze')
    .description('Window rhythm: "freeze" (default, KV-cache friendly: fill to 2n turns; when turn 2n completes, freeze the oldest n) or "rolling" (slide one turn at a time; this necessarily causes a big drop in KV cache hit rate).')
    .volatile(),
  hotWindowTurns: z
    .number()
    .min(1)
    .max(10000)
    .step(1)
    .default(4)
    .description('Verbatim hot-window size n. In freeze mode the window holds up to 2n turns and freezes the oldest n at the end of turn 2n.')
    .volatile(),
  indexMaxChars: z
    .number()
    .min(16)
    .max(100000)
    .step(1)
    .default(200)
    .description('Hard character limit for one immutable Tier-1 turn summary and the model-written Tier-2 library index line.')
    .volatile(),
  strictGrounding: z
    .boolean()
    .default(true)
    .description('Inject the strict anti-hallucination rule (read the cold ledger instead of guessing). Set false to keep only the <turn_index> contract.')
    .volatile(),
  maxSessions: z
    .number()
    .min(1)
    .max(100000)
    .step(1)
    .default(32)
    .description('Maximum number of session states kept in memory at once; the oldest session is evicted to disk when a new one would exceed the cap.')
    .volatile(),
  librarySummaryProvider: z
    .string()
    .description('Provider for the auxiliary call that writes the Tier-2 library index at pack time. Leave empty to follow the session route.')
    .volatile(),
  librarySummaryModel: z
    .string()
    .description('Model id for the auxiliary call that writes the Tier-2 library index at pack time. Leave empty to follow the session route.')
    .volatile(),
})

/**
 * Read the current value of a configuration field. Normal runtime configs
 * carry volatile references; plain values are tolerated for direct `apply`
 * callers that bypass Cordis schema resolution.
 * @param field - volatile reference or plain value.
 * @param fallback - value used when the field resolves to `undefined`.
 * @returns the current plain value.
 */
export function readConfig<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== undefined && typeof field === 'object' && field !== null && typeof (field as Volatile<T>).get === 'function') {
    const value = (field as Volatile<T>).get() as T | undefined
    return value === undefined ? fallback : value
  }
  return (field as T | undefined) ?? fallback
}

/**
 * Read an optional string field, trimming whitespace and treating an empty
 * string as unset.
 * @param field - volatile reference or plain value.
 * @returns the trimmed non-empty text, or `undefined`.
 */
export function readOptionalText(field: Volatile<string | undefined> | string | undefined): string | undefined {
  const raw = readConfig<string | undefined>(field, undefined)
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** Constant DSH compatibility-layer threshold for tool output archiving (2 KiB). */
export const TOOL_OUTPUT_MAX_BYTES = 2048
