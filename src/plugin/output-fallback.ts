/**
 * Thin, opt-in-style safety net for non-native tool output (custom tools and
 * MCP tools). DSH's own tools already bound their output (bash/pwsh spill
 * files, read offset/limit windows, web_fetch caps, bounded search results),
 * so the adapter never touches those results.
 *
 * When a non-native local text result exceeds the configured byte threshold:
 * - if DSH's native `ctx.spillStore` backend is mounted, the complete text is
 *   saved through its public `saveText()` API and its locator/hint are used;
 * - otherwise a private session-scoped file is written below the plugin data
 *   root (or the configured `fallbackSpillDirectory`).
 *
 * The model receives the file location plus a bounded head/tail preview and is
 * told to page through it with DSH's native `read` tool (offset/limit). There
 * is no archive id and no plugin-owned reader. Any storage failure leaves the
 * original tool result untouched.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/output-fallback
 */
import { randomBytes } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { sessionArchiveSegment } from '../core/archive.js'

/** Default byte threshold above which non-native tool output is spilled (64 KiB). */
export const DEFAULT_FALLBACK_OUTPUT_MAX_BYTES = 64 * 1024
/** Lower schema bound for `fallbackOutputMaxBytes`. */
export const MIN_FALLBACK_OUTPUT_MAX_BYTES = 512
/** Upper schema bound for `fallbackOutputMaxBytes`. */
export const MAX_FALLBACK_OUTPUT_MAX_BYTES = 16 * 1024 * 1024
/** Upper bound on the combined head+tail preview written into the placeholder. */
export const MAX_FALLBACK_PREVIEW_BYTES = 4096

/** First-line marker of the plugin's non-native fallback placeholder. */
export const SPILL_PLACEHOLDER_PREFIX = '[tool output spilled:'

/**
 * DSH 0.3.0-rc.3 built-in tools that already own their model-facing output:
 * - `bash` / `pwsh`: bounded in-memory tail + full-output spill paths;
 * - `read`: native offset/limit plus readMaxBytes/readLimit/readMaxLineLength;
 * - `read_image`: attachment envelope, never a giant text payload;
 * - `web_fetch` / `web_search`: the web tool caps rendered output/summaries;
 * - `grep` / `glob`: fs-search bounds inline match/path output;
 * - `job_output`: bounded ring delta naming the native spill files;
 * - `terminal_read`: bounded terminal output;
 * - `run_code`: DSH's reserved native program transport (its own dispatch
 *   log/output handling belongs to the native registry and spill policy);
 * - session query tools: capped/paginated result sets.
 */
export const DSH_NATIVE_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'read',
  'read_image',
  'web_fetch',
  'web_search',
  'grep',
  'glob',
  'job_output',
  'terminal_read',
  'run_code',
  'session_search',
  'session_trace',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
])

/** Whether DSH already manages this built-in tool's output. */
export function isDshNativeOutputTool(toolName: string): boolean {
  return DSH_NATIVE_OUTPUT_TOOLS.has(toolName)
}

/**
 * Whether a result already carries a DSH native spill-policy notice. Such a
 * result has already been saved by the native backend and must not be wrapped
 * a second time (the native notice includes the path and read guidance).
 */
export function hasNativeSpillNotice(text: string): boolean {
  return text.includes(' Full formatted result stored at: ')
    || text.includes('[output truncated; full output: ')
    || text.includes('[some output was dropped from memory; full output: ')
}

/** Subset of DSH's `ctx.spillStore` service used by the fallback. */
export interface NativeSpillStoreLike {
  saveText(input: {
    readonly owner: { readonly sessionId: string }
    readonly source: {
      readonly kind: 'tool'
      readonly toolName: string
      readonly callId: string
      readonly label: string
    }
    readonly suggestedName: string
    readonly content: string
  }): Promise<{
    readonly locator: string
    readonly bytes?: number
    readonly retrievalHint?: string
  }>
}

/** Subset of DSH's `ctx.fs` path mapping used for host-written spill files. */
export interface ExecutionWorldPathMapper {
  processPathFromHostPath?(hostPath: string): string | undefined
}

/** One spill request. */
export interface ToolOutputSpillInput {
  readonly sessionId: string
  readonly toolName: string
  readonly callId: string
  readonly text: string
}

/** Where the complete text was stored and how the model should retrieve it. */
export interface ToolOutputSpillLocation {
  readonly location: string
  readonly retrievalHint?: string
  readonly backend: 'dsh-spill-store' | 'plugin-local'
}

/** Dependencies of {@link ToolOutputFallback}; all optional except the local root. */
export interface ToolOutputFallbackOptions {
  /** Root used only when no DSH native spill backend is mounted. */
  readonly localRoot: string | (() => string)
  readonly nativeStore?: () => NativeSpillStoreLike | undefined
  readonly filesystem?: () => ExecutionWorldPathMapper | undefined
}

const DEFAULT_RETRIEVAL_HINT = 'Use the native read tool with offset and limit to page through this file.'

/** Slice the first at most `maxBytes` UTF-8 bytes without splitting a code point. */
function utf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  // Continuation bytes are 10xxxxxx; move back to the code point start.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/** Slice the last at most `maxBytes` UTF-8 bytes without splitting a code point. */
function utf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1
  return bytes.subarray(start).toString('utf8')
}

/**
 * Render the model-facing placeholder: location, guidance, and a bounded
 * head/tail preview. Returns undefined when the placeholder could not be made
 * smaller than the original output (for example a pathologically long path),
 * so the caller can keep the original result.
 */
export function renderSpillPlaceholder(input: {
  readonly toolName: string
  readonly text: string
  readonly bytes: number
  readonly lines: number
  readonly location: string
  readonly retrievalHint?: string
  readonly maxBytes: number
}): string | undefined {
  const toolName = input.toolName.length > 64 ? `${input.toolName.slice(0, 63)}…` : input.toolName
  const previewBudget = Math.min(MAX_FALLBACK_PREVIEW_BYTES, Math.floor(input.maxBytes / 4))
  let headBytes = Math.ceil(previewBudget * 0.6)
  let tailBytes = Math.floor(previewBudget * 0.4)
  const hint = input.retrievalHint?.trim() || DEFAULT_RETRIEVAL_HINT
  const render = (headBudget: number, tailBudget: number): string => {
    const head = utf8Head(input.text, headBudget)
    const tail = utf8Tail(input.text, tailBudget)
    const parts = [
      `${SPILL_PLACEHOLDER_PREFIX} tool=${toolName}; bytes=${input.bytes}; lines=${input.lines}]`,
      `Full output file: ${input.location}`,
      hint,
    ]
    if (head.length > 0) parts.push(`First bytes:\n${head}`)
    if (tail.length > 0) parts.push(`Last bytes:\n${tail}`)
    parts.push('Read omitted content with the native read tool using this path and offset/limit; do not guess it.')
    return parts.join('\n\n')
  }
  // Never grow the model-visible payload: target at most both the configured
  // ceiling and one byte less than the original.
  const target = Math.min(input.maxBytes, input.bytes - 1)
  let rendered = render(headBytes, tailBytes)
  while (Buffer.byteLength(rendered, 'utf8') > target && (headBytes > 0 || tailBytes > 0)) {
    if (headBytes >= tailBytes) headBytes = Math.floor(headBytes / 2)
    else tailBytes = Math.floor(tailBytes / 2)
    rendered = render(headBytes, tailBytes)
  }
  return Buffer.byteLength(rendered, 'utf8') <= target ? rendered : undefined
}

/** Storage adapter for non-native tool output. */
export class ToolOutputFallback {
  private readonly options: ToolOutputFallbackOptions

  /** @param options - local spill root and optional native service getters. */
  constructor(options: ToolOutputFallbackOptions) {
    this.options = options
  }

  /**
   * Persist the complete output. Native `ctx.spillStore.saveText()` is always
   * preferred when mounted; otherwise write a private local file. Rejections
   * are real failures and are left to the caller to degrade to inline output.
   */
  async save(input: ToolOutputSpillInput): Promise<ToolOutputSpillLocation> {
    const native = this.options.nativeStore?.()
    if (native !== undefined && typeof native.saveText === 'function') {
      const ref = await native.saveText({
        owner: { sessionId: input.sessionId },
        source: { kind: 'tool', toolName: input.toolName, callId: input.callId, label: 'result' },
        suggestedName: `${input.toolName}.txt`,
        content: input.text,
      })
      if (typeof ref.locator !== 'string' || ref.locator.length === 0) {
        throw new Error('spillStore.saveText returned an empty locator')
      }
      return {
        location: ref.locator,
        ...typeof ref.retrievalHint === 'string' && ref.retrievalHint.length > 0
          ? { retrievalHint: ref.retrievalHint }
          : {},
        backend: 'dsh-spill-store',
      }
    }
    return await this.writeLocal(input)
  }

  private async writeLocal(input: ToolOutputSpillInput): Promise<ToolOutputSpillLocation> {
    const configuredRoot = typeof this.options.localRoot === 'function' ? this.options.localRoot() : this.options.localRoot
    const root = resolve(configuredRoot)
    const dir = join(root, sessionArchiveSegment(input.sessionId))
    const safeTool = input.toolName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'tool'
    const file = join(dir, `${safeTool}-${randomBytes(8).toString('hex')}.txt`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await writeFile(file, input.text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    } catch (error: unknown) {
      await unlink(file).catch(() => {})
      throw error
    }
    // Map the host path into the filesystem execution world the native read
    // tool addresses. Local/sandboxed local backends return the absolute host
    // path; a backend that cannot address it makes the fallback bail out.
    const fs = this.options.filesystem?.()
    let location = file
    if (fs !== undefined && typeof fs.processPathFromHostPath === 'function') {
      const mapped = fs.processPathFromHostPath(file)
      if (typeof mapped !== 'string' || mapped.length === 0) {
        await unlink(file).catch(() => {})
        throw new Error(`filesystem execution world cannot address spill file ${file}`)
      }
      location = mapped
    }
    return { location, retrievalHint: DEFAULT_RETRIEVAL_HINT, backend: 'plugin-local' }
  }
}
