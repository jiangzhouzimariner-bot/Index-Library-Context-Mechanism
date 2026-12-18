/**
 * Pure text views rendered by the engine: the byte-locked resident checkpoint,
 * the Tier-2 library block, Tier-1 immutable turn-summary tags, and compact
 * placeholders for archived or folded tool outputs.
 *
 * The resident checkpoint has a fixed, strictly ordered layout. Everything
 * before the hot window is append-only: the same archived turns always render
 * to the same bytes, and a later batch only ever extends the previous text.
 *
 *   <index_context_checkpoint>
 *   <library_index>             ← Tier-2 libraries (replaced only by a repack)
 *   <immutable_turn_summaries>  ← Tier-1 summaries, ascending turn_id, append-only
 *   <library_note>              ← static guidance, never varies
 *   </index_context_checkpoint>
 *
 * No dynamic statistic (`archived turns: N`, `range`, `updated_at`, `[weight N]`)
 * may appear before the summaries: any of them would change bytes that a KV
 * cache has already stored.
 *
 * @module index-library-context/core/views
 */
import { renderTurnSummaryTag } from './summarizer.js'
import type { ArchivePage, LibraryRecord, TurnSummary } from './types.js'

/** One Tier-1 summary entry as rendered into the immutable block. */
export interface ImmutableSummaryView {
  readonly turnId: number
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly frozenTag: string
}

/** Static opening marker of the resident checkpoint. Zero dynamic fields. */
export const CHECKPOINT_OPEN = '<index_context_checkpoint>'
/** Static closing marker of the resident checkpoint. */
export const CHECKPOINT_CLOSE = '</index_context_checkpoint>'
/** Static opening marker of the Tier-2 library block. */
export const LIBRARY_OPEN = '<library_index>'
/** Static closing marker of the Tier-2 library block. */
export const LIBRARY_CLOSE = '</library_index>'
/** Static opening marker of the Tier-1 immutable summary block. */
export const SUMMARIES_OPEN = '<immutable_turn_summaries>'
/** Static closing marker of the Tier-1 immutable summary block. */
export const SUMMARIES_CLOSE = '</immutable_turn_summaries>'
/** Static opening marker of the fixed guidance note. */
export const NOTE_OPEN = '<library_note>'
/** Static closing marker of the fixed guidance note. */
export const NOTE_CLOSE = '</library_note>'

/** Fixed guidance text: never varies with the archive state. */
export const CHECKPOINT_NOTE = [
  'Turns above were archived from the active hot window; each tag is a frozen Tier-1 summary that is never rewritten.',
  'Full lossless raw records stay in the cold ledger: call `get_turn_raw` with a turn id, or `open_library` with a library id, to verify details before answering.',
  'Turns after this checkpoint remain verbatim below.',
].join('\n')

/** Render a single immutable Tier-1 summary tag line (text already sanitized by summarize). */
export function renderFrozenSummaryTag(turnId: number, text: string): string {
  return renderTurnSummaryTag(turnId, text)
}

/** Shorten one summary text for a library digest. */
export function condenseSummaryText(text: string, budget: number): string {
  const points = Array.from(text.trim())
  if (points.length <= budget) return points.join('')
  return `${points.slice(0, Math.max(1, budget - 1)).join('')}…`
}

/**
 * Render the Tier-2 library block.
 *
 * Each line is `<library_id> · turns <from>-<to> · <name>`. It carries no
 * running total and no weight, so only a repack can change it.
 * @param libraries - libraries in ascending order.
 * @returns the library block body, or an empty string when there is no library.
 */
export function renderLibraryBlock(libraries: readonly LibraryRecord[]): string {
  if (libraries.length === 0) return ''
  return libraries
    .map(library => `${library.libraryId} · turns ${library.from}-${library.to} · ${escapeCheckpointMarker(library.name)}`)
    .join('\n')
}

/**
 * Render the complete resident checkpoint text.
 *
 * @param checkpoint - libraries and Tier-1 summaries to render.
 * @returns the byte-stable checkpoint body.
 */
export function renderCheckpointText(checkpoint: {
  readonly libraries: readonly LibraryRecord[]
  readonly summaries: readonly ImmutableSummaryView[]
}): string {
  const libraryBlock = renderLibraryBlock(checkpoint.libraries)
  const summaryLines = checkpoint.summaries
    .map(summary => escapeCheckpointMarker(summary.frozenTag))
    .join('\n')
  const lines: string[] = [CHECKPOINT_OPEN]
  if (libraryBlock.length > 0) {
    lines.push(LIBRARY_OPEN, libraryBlock, LIBRARY_CLOSE)
  }
  if (summaryLines.length > 0) {
    lines.push(SUMMARIES_OPEN, summaryLines, SUMMARIES_CLOSE)
  }
  lines.push(NOTE_OPEN, CHECKPOINT_NOTE, NOTE_CLOSE, CHECKPOINT_CLOSE)
  return lines.join('\n')
}

/** Escape a marker that could break out of the checkpoint wrapper. */
export function escapeCheckpointMarker(text: string): string {
  return text
    .replace(/<\/index_context_checkpoint>/gi, '<\\/index_context_checkpoint>')
    .replace(/<\/library_index>/gi, '<\\/library_index>')
    .replace(/<\/immutable_turn_summaries>/gi, '<\\/immutable_turn_summaries>')
    .replace(/<\/library_note>/gi, '<\\/library_note>')
}

/**
 * Build the compact placeholder that replaces an oversized tool output.
 * @param input - archive reference and preview content.
 * @returns replacement content text for the model.
 */
export function renderArchivePlaceholder(input: {
  readonly archiveId: string
  readonly toolName: string
  readonly bytes: number
  readonly lines: number
  readonly head: string
  readonly tail: string
}): string {
  const parts: string[] = []
  parts.push(`[tool output archived: tool=${input.toolName}; archive_id=${input.archiveId}; bytes=${input.bytes}; lines=${input.lines}]`)
  parts.push('Head preview:')
  parts.push(input.head.length > 0 ? escapeCheckpointMarker(input.head) : '(empty)')
  if (input.tail.length > 0) {
    parts.push('Tail preview:')
    parts.push(escapeCheckpointMarker(input.tail))
  }
  parts.push('The middle was truncated and saved verbatim to disk. Call `read_archived_output` with {"archive_id":"' + input.archiveId + '","offset":1,"limit":80} to page through the full output (optional "keyword" for local lookup). Do not guess omitted content.')
  return parts.join('\n')
}

/**
 * Split text into head/tail previews measured in bytes, never splitting a code point.
 * @param text - complete tool output text.
 * @param headBytes - byte budget for the head preview.
 * @param tailBytes - byte budget for the tail preview.
 */
export function buildPreview(text: string, headBytes: number, tailBytes: number): { head: string; tail: string } {
  const points = Array.from(text)
  const encoder = new TextEncoder()
  const headChars: string[] = []
  let headUsed = 0
  let headIndex = 0
  for (; headIndex < points.length; headIndex += 1) {
    const ch = points[headIndex] as string
    const size = encoder.encode(ch).length
    if (headUsed + size > headBytes) break
    headChars.push(ch)
    headUsed += size
  }
  const tailChars: string[] = []
  let tailUsed = 0
  let tailIndex = points.length - 1
  for (; tailIndex >= headIndex; tailIndex -= 1) {
    const ch = points[tailIndex] as string
    const size = encoder.encode(ch).length
    if (tailUsed + size > tailBytes) break
    tailChars.push(ch)
    tailUsed += size
  }
  tailChars.reverse()
  return { head: headChars.join(''), tail: tailChars.join('') }
}

/**
 * Placeholder that replaces a historical transient read-back tool result once
 * its turn leaves the active hot window.
 * @param input - tool identity and what was folded.
 */
export function renderFoldedReadPlaceholder(input: {
  readonly toolName: string
  readonly turnId?: number
  readonly detail?: string
}): string {
  const turnPart = input.turnId === undefined ? '' : ` (turn ${input.turnId})`
  const detailPart = input.detail === undefined || input.detail.length === 0 ? '' : ` ${input.detail}`
  return `[ephemeral read folded${turnPart}: ${input.toolName} result collapsed after the turn ended to keep the hot window small; recall_count was retained on disk.${detailPart} Call the tool again if you need that data.]`
}

/** Render one raw archive page as model-facing text. */
export function renderArchivePageText(page: ArchivePage, meta: { toolName: string; bytes: number; lines: number }): string {
  const header = `[archived tool output ${page.archiveId} · tool=${meta.toolName} · bytes=${meta.bytes} · lines=${meta.lines}]`
  const range = page.keyword === undefined
    ? `Lines ${page.offset}-${page.offset + Math.max(0, page.returnedLines - 1)} of ${page.totalLines}`
    : `Keyword "${page.keyword}" matches — page offset ${page.offset}, showing ${page.returnedLines} of ${page.totalMatches ?? 0} matches (${page.totalLines} total lines)`
  const next = page.nextOffset === null ? 'End of archive.' : `More: call read_archived_output with offset=${page.nextOffset}, limit=${page.limit}.`
  return [header, range, page.text.length > 0 ? page.text : '(no lines on this page)', next].join('\n')
}

/**
 * Rank summaries for a read-side view: most recalled first, then newest.
 *
 * This ordering is applied only to tool output. It must never reach the
 * resident prefix, where the order is fixed by `turn_id`.
 * @param summaries - summaries to rank.
 * @returns a new, sorted array.
 */
export function sortByRecall(summaries: readonly TurnSummary[]): TurnSummary[] {
  return [...summaries].sort((a, b) => b.recallCount - a.recallCount || b.turnId - a.turnId)
}
