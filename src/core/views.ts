/**
 * Pure text views rendered by the engine: Tier-1 library directory, Tier-2
 * immutable summary blocks, the durable checkpoint message body, and compact
 * placeholders for archived or folded tool outputs.
 *
 * @module dsh-plugin-index-context/core/views
 */
import { renderTurnSummaryTag } from './summarizer.js'
import type { ArchivePage, ArchiveReason, LibraryVolume, TurnSummary } from './types.js'

/** One Tier-2 summary entry has these immutable content fields. */
export interface ImmutableSummaryView {
  readonly turnId: number
  readonly text: string
  readonly source: 'model' | 'fallback'
  readonly frozenTag: string
}

/** Render a single immutable Tier-2 summary tag line. */
export function renderFrozenSummaryTag(turnId: number, text: string): string {
  return renderTurnSummaryTag(turnId, text)
}

/** Shorten one summary text for the low-token Tier-1 directory. */
export function condenseSummaryText(text: string, budget: number): string {
  const points = Array.from(text.trim())
  if (points.length <= budget) return points.join('')
  return `${points.slice(0, Math.max(1, budget - 1)).join('')}…`
}

/**
 * Render the Tier-1 library directory: volume ranges plus the highest-weight
 * key points. Deterministic for one weight snapshot.
 * @param volumes - grouped archived turns.
 * @param totalArchived - number of archived turns.
 * @param totalHot - number of turns still retained in the hot window.
 */
export function renderLibraryDirectory(
  volumes: readonly LibraryVolume[],
  totalArchived: number,
  totalHot: number,
): string {
  const lines: string[] = []
  lines.push(`Library directory (archived turns: ${totalArchived}, active hot turns: ${totalHot})`)
  if (volumes.length === 0) {
    lines.push('(empty — no turn has been archived yet; recent turns remain verbatim in the active hot window)')
    return lines.join('\n')
  }
  for (const volume of volumes) {
    lines.push(`v${volume.volume} · turns ${volume.from}-${volume.to} · topic: ${volume.topic}`)
    for (const highlight of volume.highlights) {
      lines.push(`  [weight ${highlight.weight}] turn ${highlight.turnId}: ${highlight.text}`)
    }
  }
  return lines.join('\n')
}

/**
 * Render the full durable checkpoint text carried by the compaction
 * replacement message. Tier-2 tags are byte-identical to their frozen form.
 * @param checkpoint - structured pieces of the checkpoint.
 */
export function renderCheckpointText(checkpoint: {
  readonly volumes: readonly LibraryVolume[]
  readonly totalArchived: number
  readonly totalHot: number
  readonly summaries: readonly ImmutableSummaryView[]
}): string {
  const directory = renderLibraryDirectory(checkpoint.volumes, checkpoint.totalArchived, checkpoint.totalHot)
  const summaryLines = checkpoint.summaries.map(summary => summary.frozenTag).join('\n')
  return [
    '<index_context_checkpoint>',
    '<library_index>',
    directory,
    '</library_index>',
    '<immutable_turn_summaries>',
    summaryLines,
    '</immutable_turn_summaries>',
    'Turns covered by the immutable summaries above were archived from the hot window. Full lossless raw records stay in the cold ledger; call `get_turn_raw` (by turn_id) or `open_library` to verify details. Turns after them remain verbatim below.',
    '</index_context_checkpoint>',
  ].join('\n')
}

/** Escape a marker that could break out of the checkpoint wrapper. */
export function escapeCheckpointMarker(text: string): string {
  return text.replace(/<\/index_context_checkpoint>/gi, '<\\/index_context_checkpoint>')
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
  return `[ephemeral read folded${turnPart}: ${input.toolName} result collapsed after the turn ended to keep the hot window small; read-back weight was retained.${detailPart} Call the tool again if you need that data.]`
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

/** Render the reason tag for logs. */
export function reasonLabel(reason: ArchiveReason): string {
  return reason
}

/** Sort summaries by mechanical weight (desc), then newest turn first. */
export function sortByPriority(summaries: readonly TurnSummary[]): TurnSummary[] {
  return [...summaries].sort((a, b) => b.weight - a.weight || b.turnId - a.turnId)
}
