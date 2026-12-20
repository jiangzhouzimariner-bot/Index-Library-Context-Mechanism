/**
 * Replay-safe surface folding passes that emulate `ephemeral` read-backs.
 *
 * The transient read-back folding uses the official `compaction/prune` +
 * `SurfaceOp` replace protocol on `tool/result` nodes, so:
 * - the append-only raw session log keeps every original event untouched;
 * - a replaying `foldSurface` and `ctx.tokenMeter` stay exact (the shadow
 *   price is recorded immediately before each replacement);
 * - no custom event type is involved.
 *
 * (`<turn_index>` tag hiding is handled separately by the plugin-owned
 * `@messageProjection` definition, because dsh only allows `tool/result`
 * content rewrites through surface replacement.)
 *
 * @module dsh-plugin-index-library-context-mechanism/plugin/folding
 */
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { Message, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Session } from '@deepseek-ai/dsh-session'
import type { IndexContextEngine } from '../core/engine.js'
import { TRANSIENT_READ_TOOLS } from '../core/engine.js'

/** Prefix that marks an already-folded transient tool result. */
export const FOLDED_PREFIX = '[ephemeral read folded'

/** Structural price of one message, using the token meter when mounted. */
export type MessagePricer = (message: Message) => number

/**
 * Fold historical transient read-back results (turns before `currentTurn`) into
 * compact placeholders via `compaction/prune` + `tool/result` surface replacement.
 * The raw event log keeps the original tool results; only the model-visible surface changes.
 * @param session - session whose current surface is rewritten.
 * @param engine - indexed-context engine used for the placeholder text.
 * @param currentTurn - the turn that is about to start; only earlier turns fold.
 * @param price - message pricing for the shadow-price event.
 * @param callNames - optional session-wide cache of `callId -> tool name`.
 *   When supplied the event log is not rescanned; a cache miss falls back to
 *   one log scan and fills the cache for later turns.
 * @returns number of folded tool results.
 */
export function foldTransientReads(
  session: Session,
  engine: IndexContextEngine,
  currentTurn: number,
  price: MessagePricer,
  callNames?: Map<string, string>,
): number {
  let fallbackNames: Map<string, string> | undefined
  const nameOf = (callId: string): string | undefined => {
    const cached = callNames?.get(callId)
    if (cached !== undefined) return cached
    if (fallbackNames === undefined) {
      fallbackNames = new Map<string, string>()
      for (const event of session.snapshotEvents()) {
        if (event.type === 'tool/call') {
          const id = String(event.data.callId)
          fallbackNames.set(id, event.data.name)
          callNames?.set(id, event.data.name)
        }
      }
    }
    return fallbackNames.get(callId)
  }
  const nodes = [...session.surface.nodes]
  let folded = 0
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    if (event.data.turn >= currentTurn) continue
    const message = event.data.message
    const toolName = nameOf(String(message.source.callId))
    if (toolName === undefined || !TRANSIENT_READ_TOOLS.has(toolName)) continue
    const text = extractTextContent(message.content)
    if (text.startsWith(FOLDED_PREFIX)) continue
    const placeholder = engine.foldPlaceholder(toolName, event.data.turn)
    const messagePrice = safePrice(price, message)
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: messagePrice,
    })
    const replacement = freezeMessage<ToolResultMessage>({
      ...message,
      content: [{ type: 'text', text: placeholder }],
    })
    session.append('tool/result', {
      ...event.data,
      message: replacement,
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    folded += 1
  }
  return folded
}

function safePrice(price: MessagePricer, message: Message): number {
  try {
    const value = price(message)
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  } catch {
    return 0
  }
}
