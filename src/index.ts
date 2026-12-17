/**
 * Package entry: the Cordis plugin (`name`, `inject`, `Config`, `apply`).
 *
 * @module dsh-plugin-index-context
 */
export { name, inject, Config, apply } from './plugin/index.js'
export type { IndexContextConfig } from './plugin/index.js'
export { TOOL_OUTPUT_MAX_BYTES, OVERFLOW_KEEP_TURNS } from './plugin/config.js'
export { IndexContextEngine } from './core/engine.js'
export { ToolOutputArchive } from './core/archive.js'
export { IndexContextCompactionEngine } from './plugin/compaction.js'
export { createIndexContextTools } from './plugin/tools.js'
export { foldTransientReads, FOLDED_PREFIX } from './plugin/folding.js'
export { createStripTurnIndexProjection, STRIP_RECORD_TYPE } from './plugin/projection.js'
export * from './core/index.js'
