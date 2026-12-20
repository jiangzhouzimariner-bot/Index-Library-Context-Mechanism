/**
 * The plugin-owned `@messageProjection` definition that hides the
 * `<turn_index>...</turn_index>` output contract block from historical
 * assistant messages in the model-visible projection.
 *
 * The append-only raw session log is never modified: the projection returns a
 * changed immutable copy of the message (same identity) keyed by its original
 * event sequence, exactly like dsh's own `image/offload` projection.
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/projection
 */
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionMessageProjection, SessionSeq } from '@deepseek-ai/dsh-session'
import { stripTurnIndexTags } from '../core/summarizer.js'

/** Plugin record type that requests tag stripping for listed assistant message seqs. */
export const STRIP_RECORD_TYPE = 'plugin:index-library-context-mechanism/strip' as const

/** Payload stored in one `plugin:index-library-context-mechanism/strip` record. */
export interface StripRecordData {
  /** Event sequences of assistant messages whose `<turn_index>` tags should be hidden. */
  readonly seqs: readonly number[]
}

/** Plugin record type that records the mechanical recall weights a pack used. */
export const PACK_RECORD_TYPE = 'plugin:index-library-context-mechanism/pack' as const

/** Payload stored in one `plugin:index-library-context-mechanism/pack` record. */
export interface PackRecordData {
  /** Library id produced by the pack. */
  readonly libraryId: string
  /** Turn ids folded into the library, ascending. */
  readonly turnIds: readonly number[]
  /** Total recall count of the folded turns. */
  readonly recallCount: number
  /** The `[库内回读权重: …]` line the pack carried, empty when nothing was recalled. */
  readonly weights: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:index-library-context-mechanism/strip': StripRecordData
    'plugin:index-library-context-mechanism/pack': PackRecordData
  }
}

/** Extract the message of a message-producing event, when it has one. */
function messageOf(event: SessionEvent | undefined): Message | undefined {
  if (event === undefined) return undefined
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
      return event.data.message
    case 'tool/result':
      return event.data.message
    default:
      return undefined
  }
}

/** Return new content with `<turn_index>` blocks removed from text blocks, or undefined when unchanged. */
function stripMessageContent(content: readonly ContentBlock[]): ContentBlock[] | undefined {
  let changed = false
  const next: ContentBlock[] = []
  for (const block of content) {
    if (block.type !== 'text') {
      next.push(block)
      continue
    }
    if (!/<turn_index>[\s\S]*?<\/turn_index>/i.test(block.text)) {
      next.push(block)
      continue
    }
    const cleaned = stripTurnIndexTags(block.text)
    changed = true
    if (cleaned.length > 0) next.push({ type: 'text', text: cleaned })
  }
  return changed ? next : undefined
}

/** Whether the text content of a message contains a `<turn_index>` block. */
export function messageHasTurnIndex(message: Pick<Message, 'content'>): boolean {
  for (const block of message.content) {
    if (block.type !== 'text') continue
    if (/<turn_index>[\s\S]*?<\/turn_index>/i.test(block.text)) return true
  }
  return false
}

let sharedStripTurnIndexProjection: SessionMessageProjection | undefined

/**
 * Build the pure message-projection definition for `plugin:index-library-context-mechanism/strip`.
 * It preserves every message identity and only replaces text content copies.
 * The stateless definition is shared across plugin reloads so live sessions
 * whose cached surface already referenced it remain valid.
 */
export function createStripTurnIndexProjection(): SessionMessageProjection {
  sharedStripTurnIndexProjection ??= {
    // The record type is an ignorable plugin record; the runtime matches by string.
    type: STRIP_RECORD_TYPE as unknown as SessionMessageProjection['type'],
    project(event, context) {
      const raw = event.data as unknown
      const rawSeqs = Array.isArray((raw as { seqs?: unknown } | undefined)?.seqs)
        ? (raw as { seqs: unknown[] }).seqs
        : []
      const updates = new Map<SessionSeq, Message>()
      for (const value of rawSeqs) {
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) continue
        const key = value as SessionSeq
        if (updates.has(key)) continue
        const existing = context.messages.get(key)
          ?? messageOf(context.events.find(item => item.seq === key))
        if (existing === undefined) continue
        const content = stripMessageContent(existing.content)
        if (content === undefined) continue
        updates.set(key, freezeMessage({ ...existing, content }))
      }
      return updates
    },
  }
  return sharedStripTurnIndexProjection
}
