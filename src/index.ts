/**
 * Package entry: the host-agnostic two-tier indexed context library.
 *
 * - `./core` — pure engine (ledger, Tier-1 summaries, Tier-2 libraries, views,
 *   archive, prompt text); zero harness dependencies.
 * - `./adapter` — host-neutral adapter runtime (normalized turn events, tool
 *   output guard, transient read folding, pending freeze batch, collision
 *   packs, the three retrieval tools) plus the `SurfaceInstruction` contract a
 *   host applies to its own surface.
 *
 * @module index-library-context
 */
export { IndexContextRuntime, resolveRuntimeConfig, defaultDataDir, SNAPSHOT_NAME, MAX_READ_LINES, DEFAULT_READ_LINES, DEFAULT_ARCHIVE_LINES, assistantTextHasTurnIndex } from './adapter/runtime.js'
export type {
  AdapterToolResult,
  AdapterToolSpec,
  AdapterTurnEvent,
  BeforeStepResult,
  CheckpointInstruction,
  FoldReadInstruction,
  IndexContextHost,
  IndexContextRuntimeConfig,
  JsonSchemaProperty,
  PackResult,
  ReadResultRef,
  ResolvedRuntimeConfig,
  SurfaceInstruction,
  TurnEventResult,
} from './adapter/types.js'
export * from './core/index.js'
