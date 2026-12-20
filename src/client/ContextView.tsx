/**
 * Index-library view for the active Session: context composition on the left
 * (four-part ring and status rows) and the index tree on the right.
 *
 * Tree shape:
 * - 库索引 (each library): 索引全文 + 轮索引 → turns folded into the library
 * - 轮索引 (resident frozen summaries not folded into a library)
 * - 热窗口 (hot turns: index generated, not yet switched into use)
 *
 * Every turn index opens to three things: 索引全文, 上下文 (loaded on demand)
 * and 落盘工具输出 (loaded on demand; each output opens its full text).
 *
 * Polls `GET api/index-library-context-mechanism/state?sessionId=…` every two seconds while
 * mounted; turn detail and legacy archive text (compatibility display) load on demand.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent, ReactElement, ReactNode } from 'react'

interface UiTurnNode {
  readonly turnId: number
  readonly text: string
  readonly chars: number
  readonly recallCount: number
  readonly archived: boolean
  readonly archiveCount: number
}

interface UiLibraryNode {
  readonly id: string
  readonly name: string
  readonly indexText: string
  readonly from: number
  readonly to: number
  readonly count: number
  readonly recallCount: number
  readonly turns: readonly UiTurnNode[]
}

interface UiTurnGroup {
  readonly count: number
  readonly from: number | null
  readonly to: number | null
  readonly turns: readonly UiTurnNode[]
}

interface UiArchiveRef {
  readonly archiveId: string
  readonly toolName: string
  readonly bytes: number
  readonly lines: number
}

interface UiTurnDetail {
  readonly turnId: number
  readonly context: string
  readonly archives: readonly UiArchiveRef[]
}

interface UiArchiveContent extends UiArchiveRef {
  readonly text: string
}

interface UiState {
  readonly sessionId: string
  readonly occupancy: {
    readonly usedTokens: number
    readonly contextWindow: number
    readonly percent: number
  } | null
  readonly parts: {
    readonly systemTools: number
    readonly libraryIndex: number
    readonly turnIndex: number
    readonly fullContent: number
  }
  readonly stats: {
    readonly archivedTurns: number
    readonly nextCompactionIn: number | null
    readonly indexMaxChars: number
    readonly hotWindowSize: number
    readonly hotWindowTurns: number
    readonly hotTurnsInWindow: number
    readonly mode: 'freeze' | 'rolling'
  }
  readonly tree: {
    readonly libraries: readonly UiLibraryNode[]
    readonly resident: UiTurnGroup
    readonly hot: UiTurnGroup
  }
}

type Loadable<T> =
  | { readonly status: 'idle' | 'loading' | 'error' }
  | { readonly status: 'ready'; readonly value: T }

const RADIUS = 89
const STROKE_WIDTH = 38
const CIRCUMFERENCE = 2 * Math.PI * RADIUS
const GAP = 2
const POLL_MS = 2000

const STYLES = `
.ic-ctx { --ic-blue: #257de0; --ic-orange: #f47230; --ic-aqua: #00b894; --ic-yellow: #f2a600; --ic-track: #e9e9e9; }
body[data-ds-dark-theme] .ic-ctx { --ic-blue: #338ced; --ic-orange: #e76624; --ic-aqua: #00a888; --ic-yellow: #d28e05; --ic-track: #303030; }
.ic-ctx-seg { transition: opacity .12s; }
.ic-ctx-seg:hover { opacity: .82; }
.ic-ctx-page { display: flex; gap: 16px; align-items: flex-start; width: 100%; max-width: 1040px; }
.ic-ctx-card { box-sizing: border-box; border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.ic-ctx-left { flex: 0 0 288px; padding: 16px 18px 14px; }
.ic-ctx-right { flex: 1 1 auto; min-width: 0; padding: 16px 18px 14px; }
.ic-ctx-head { display: flex; align-items: baseline; gap: 8px; }
.ic-ctx-title { margin: 0; font-size: 15px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.ic-ctx-note { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.ic-ctx-legend { margin-top: 10px; display: flex; flex-direction: column; }
.ic-ctx-legend-row { display: flex; align-items: center; gap: 8px; height: 26px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.ic-ctx-swatch { flex: none; width: 10px; height: 10px; border-radius: 2px; }
.ic-ctx-pct { margin-left: auto; min-width: 34px; text-align: right; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.ic-ctx-amount { min-width: 40px; text-align: right; font-variant-numeric: tabular-nums; }
.ic-ctx-rule { border: none; border-top: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2); margin: 8px 0; }
.ic-ctx-stats { display: flex; flex-direction: column; }
.ic-ctx-stat { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 5px 0; font-size: 13px; }
.ic-ctx-stat + .ic-ctx-stat { border-top: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2); }
.ic-ctx-stat-label { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.ic-ctx-stat-value { font-weight: 500; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.ic-tree { margin-top: 10px; font-size: 13px; }
.ic-tree details { margin: 0; }
.ic-tree summary { display: flex; align-items: center; gap: 6px; list-style: none; cursor: pointer; padding: 4px 6px; margin: 0 -6px; border-radius: 6px; color: var(--dsw-alias-label-primary); line-height: 20px; }
.ic-tree summary::-webkit-details-marker { display: none; }
.ic-tree summary:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ic-tree summary::before { content: ''; flex: none; width: 0; height: 0; border-left: 4px solid var(--dsw-alias-label-tertiary); border-top: 3.5px solid transparent; border-bottom: 3.5px solid transparent; transition: transform .1s ease; }
.ic-tree details[open] > summary::before { transform: rotate(90deg); }
.ic-tree-icon { flex: none; display: inline-flex; color: var(--dsw-alias-label-tertiary); }
.ic-tree-name { flex: none; white-space: nowrap; font-weight: 500; color: var(--dsw-alias-label-primary); }
.ic-tree-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.ic-tree-meta { flex: none; margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ic-tree-id { flex: none; min-width: 52px; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ic-tree-children { margin: 1px 0 4px 12px; padding-left: 12px; border-left: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2); }
.ic-tree-more { padding: 3px 6px; margin: 0 -6px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.ic-tree-empty { padding: 4px 0; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.ic-pane { box-sizing: border-box; height: 200px; margin: 2px 0 6px; padding: 8px 10px; overflow: auto; border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2); border-radius: 8px; background: rgba(127, 127, 127, 0.08); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; font-variant-numeric: tabular-nums; }
@media (max-width: 760px) {
  .ic-ctx-page { flex-direction: column; }
  .ic-ctx-left { flex: none; width: 100%; }
}
`

const PART_DEFS = [
  { id: 'system', label: '系统提示 + 工具定义', color: 'var(--ic-yellow)' },
  { id: 'library', label: '库索引', color: 'var(--ic-aqua)' },
  { id: 'turns', label: '轮索引', color: 'var(--ic-orange)' },
  { id: 'full', label: '全量内容', color: 'var(--ic-blue)' },
] as const

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 100_000) return `${Math.round(value / 1000)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(value))
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function rangeLabel(from: number | null, to: number | null): string {
  if (from === null || to === null) return ''
  return from === to ? `turn ${from}` : `turns ${from}-${to}`
}

function turnMeta(turn: UiTurnNode): string {
  return turn.recallCount > 0 ? `${turn.chars} 字 · 回读 ${turn.recallCount}` : `${turn.chars} 字`
}

function FolderIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  )
}

function DocIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 3h7l4 4v14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M14 3v4h4" />
    </svg>
  )
}

/** Load a URL lazily the first time `load()` is called; a failure can be retried by reopening. */
function useLazyJson<T>(url: string): readonly [Loadable<T>, () => void] {
  const [state, setState] = useState<Loadable<T>>({ status: 'idle' })
  const phase = useRef<'idle' | 'loading' | 'ready' | 'error'>('idle')
  useEffect(() => {
    phase.current = 'idle'
    setState({ status: 'idle' })
  }, [url])
  const load = useCallback((): void => {
    if (phase.current === 'loading' || phase.current === 'ready') return
    phase.current = 'loading'
    setState({ status: 'loading' })
    void fetch(url, { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return await response.json() as T
      })
      .then(value => {
        phase.current = 'ready'
        setState({ status: 'ready', value })
      })
      .catch(() => {
        phase.current = 'error'
        setState({ status: 'error' })
      })
  }, [url])
  return [state, load] as const
}

/** Call `load()` when a click is about to open the `<details>` whose handler this is. */
function openOnClick(load: () => void): (event: MouseEvent<HTMLElement>) => void {
  return (event) => {
    const details = event.currentTarget
    if (details instanceof HTMLDetailsElement && !details.open) load()
  }
}

function TextPane({ text }: { text: string }): ReactElement {
  return <pre className="ic-pane">{text}</pre>
}

function Folder(props: {
  readonly name: string
  readonly text?: string
  readonly meta: string
  readonly open?: boolean
  readonly children: ReactNode
}): ReactElement {
  return (
    <details className="ic-tree-folder" open={props.open}>
      <summary>
        <span className="ic-tree-icon"><FolderIcon /></span>
        <span className="ic-tree-name">{props.name}</span>
        {props.text === undefined || props.text.length === 0 ? null : <span className="ic-tree-text">{props.text}</span>}
        <span className="ic-tree-meta">{props.meta}</span>
      </summary>
      <div className="ic-tree-children">{props.children}</div>
    </details>
  )
}

function FullTextItem({ meta, text }: { readonly meta: string; readonly text: string }): ReactElement {
  return (
    <details className="ic-tree-item">
      <summary>
        <span className="ic-tree-icon"><DocIcon /></span>
        <span className="ic-tree-name">索引全文</span>
        {meta.length === 0 ? null : <span className="ic-tree-meta">{meta}</span>}
      </summary>
      <div className="ic-tree-children">
        <TextPane text={text} />
      </div>
    </details>
  )
}

function ContextItem(props: {
  readonly detail: Loadable<UiTurnDetail>
  readonly load: () => void
}): ReactElement {
  const { detail, load } = props
  return (
    <details className="ic-tree-item" onClick={openOnClick(load)}>
      <summary>
        <span className="ic-tree-icon"><DocIcon /></span>
        <span className="ic-tree-name">上下文</span>
      </summary>
      <div className="ic-tree-children">
        {detail.status === 'ready'
          ? (detail.value.context.length === 0
            ? <div className="ic-tree-empty">无上下文记录</div>
            : <TextPane text={detail.value.context} />)
          : <div className="ic-tree-empty">{detail.status === 'error' ? '读取失败' : '读取中…'}</div>}
      </div>
    </details>
  )
}

function ArchiveItem(props: {
  readonly sessionId: string
  readonly archive: UiArchiveRef
}): ReactElement {
  const { sessionId, archive } = props
  const url = `api/index-library-context-mechanism/archive?sessionId=${encodeURIComponent(sessionId)}&archiveId=${encodeURIComponent(archive.archiveId)}`
  const [content, load] = useLazyJson<UiArchiveContent>(url)
  return (
    <details className="ic-tree-item" onClick={openOnClick(load)}>
      <summary title={archive.archiveId}>
        <span className="ic-tree-icon"><DocIcon /></span>
        <span className="ic-tree-name">{archive.toolName}</span>
        <span className="ic-tree-text">{archive.archiveId}</span>
        <span className="ic-tree-meta">{formatBytes(archive.bytes)} · {archive.lines} 行</span>
      </summary>
      <div className="ic-tree-children">
        {content.status === 'ready'
          ? <TextPane text={content.value.text} />
          : <div className="ic-tree-empty">{content.status === 'error' ? '读取失败' : '读取中…'}</div>}
      </div>
    </details>
  )
}

function ArchiveListItem(props: {
  readonly sessionId: string
  readonly detail: Loadable<UiTurnDetail>
  readonly archiveCount: number
  readonly load: () => void
}): ReactElement {
  const { sessionId, detail, archiveCount, load } = props
  return (
    <details className="ic-tree-item" onClick={openOnClick(load)}>
      <summary>
        <span className="ic-tree-icon"><DocIcon /></span>
        <span className="ic-tree-name">落盘工具输出</span>
        <span className="ic-tree-meta">{archiveCount} 项</span>
      </summary>
      <div className="ic-tree-children">
        {detail.status === 'ready'
          ? (detail.value.archives.length === 0
            ? <div className="ic-tree-empty">无落盘工具输出</div>
            : detail.value.archives.map(archive => (
              <ArchiveItem key={archive.archiveId} sessionId={sessionId} archive={archive} />
            )))
          : <div className="ic-tree-empty">{detail.status === 'error' ? '读取失败' : '读取中…'}</div>}
      </div>
    </details>
  )
}

function TurnNode(props: { readonly sessionId: string; readonly turn: UiTurnNode }): ReactElement {
  const { sessionId, turn } = props
  const url = `api/index-library-context-mechanism/turn?sessionId=${encodeURIComponent(sessionId)}&turn=${turn.turnId}`
  const [detail, loadDetail] = useLazyJson<UiTurnDetail>(url)
  return (
    <details className="ic-tree-turn">
      <summary>
        <span className="ic-tree-id">turn {turn.turnId}</span>
        <span className="ic-tree-text">{turn.text}</span>
        <span className="ic-tree-meta">{turnMeta(turn)}</span>
      </summary>
      <div className="ic-tree-children">
        <FullTextItem meta={`${turn.chars} 字`} text={turn.text} />
        <ContextItem detail={detail} load={loadDetail} />
        <ArchiveListItem sessionId={sessionId} detail={detail} archiveCount={turn.archiveCount} load={loadDetail} />
      </div>
    </details>
  )
}

function TurnList(props: {
  readonly sessionId: string
  readonly group: { readonly count: number; readonly turns: readonly UiTurnNode[] }
}): ReactElement {
  const hidden = props.group.count - props.group.turns.length
  return (
    <>
      {props.group.turns.map(turn => <TurnNode key={turn.turnId} sessionId={props.sessionId} turn={turn} />)}
      {hidden > 0 ? <div className="ic-tree-more">… 还有 {hidden} 轮</div> : null}
    </>
  )
}

export function ContextView({ sessionId }: { sessionId?: string }): ReactElement {
  const [state, setState] = useState<UiState | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (sessionId === undefined || sessionId.length === 0) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    setState(null)
    setError(null)
    const tick = async (): Promise<void> => {
      controller = new AbortController()
      try {
        const response = await fetch(`api/index-library-context-mechanism/state?sessionId=${encodeURIComponent(sessionId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const next = await response.json() as UiState
        if (disposed) return
        setState(next)
        setError(null)
      } catch (reason) {
        if (disposed) return
        if (reason instanceof DOMException && reason.name === 'AbortError') return
        setError(reason instanceof Error ? reason.message : String(reason))
      }
      if (!disposed) timer = setTimeout(() => { void tick() }, POLL_MS)
    }
    void tick()
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      controller?.abort()
    }
  }, [sessionId])

  const pageStyle = {
    display: 'flex',
    justifyContent: 'center',
    boxSizing: 'border-box',
    padding: '24px 24px calc(var(--dsh-composer-height, 152px) + 24px)',
  } as const

  if (sessionId === undefined || sessionId.length === 0) {
    return <div className="ic-ctx" style={pageStyle}><style>{STYLES}</style></div>
  }

  if (state === null) {
    return (
      <div className="ic-ctx" style={pageStyle}>
        <style>{STYLES}</style>
        <div className="ic-ctx-card" style={{ padding: '14px 18px', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
          {error === null ? '读取中…' : '读取失败，稍后重试'}
        </div>
      </div>
    )
  }

  const { tree, stats, occupancy } = state
  const rawParts = [
    { ...PART_DEFS[0], raw: state.parts.systemTools },
    { ...PART_DEFS[1], raw: state.parts.libraryIndex },
    { ...PART_DEFS[2], raw: state.parts.turnIndex },
    { ...PART_DEFS[3], raw: state.parts.fullContent },
  ]
  const rawTotal = rawParts.reduce((sum, part) => sum + part.raw, 0)
  const window = occupancy?.contextWindow ?? null
  const used = window !== null
    ? Math.min(occupancy?.usedTokens ?? rawTotal, window)
    : (occupancy?.usedTokens ?? rawTotal)
  const scale = rawTotal > 0 ? used / rawTotal : 0
  const slices = rawParts.map(part => ({ ...part, tokens: part.raw * scale }))
  const remaining = window === null ? 0 : Math.max(0, window - used)
  const ringTotal = window ?? (used + remaining)
  const totalForPercent = ringTotal > 0 ? ringTotal : 1

  let cursor = 0
  const arcs = slices.map(slice => {
    const share = slice.tokens / totalForPercent
    const start = cursor
    cursor += share
    return {
      ...slice,
      share,
      dash: Math.max(share * CIRCUMFERENCE - GAP, 0.01),
      offset: -(start * CIRCUMFERENCE + GAP / 2),
    }
  })
  const trackShare = remaining / totalForPercent
  const trackDash = Math.max(trackShare * CIRCUMFERENCE - GAP, 0.01)
  const trackOffset = -(cursor * CIRCUMFERENCE + GAP / 2)

  const percentOf = (tokens: number): number => Math.round((tokens / totalForPercent) * 100)
  const occupancyPercent = occupancy?.percent
    ?? (window !== null && window > 0 ? Math.min(100, Math.round((used / window) * 100)) : null)
  const usedLabel = formatTokens(Math.round(used))
  const noteText = `${tree.libraries.length} 个库 · ${stats.archivedTurns} 轮 · ${stats.hotTurnsInWindow} 轮在窗`
  const statRows = [
    { label: '已压缩轮次', value: `${stats.archivedTurns} 轮` },
    { label: '距下次压缩', value: stats.nextCompactionIn === null ? '—' : `${stats.nextCompactionIn} 轮` },
    { label: '索引字数上限', value: `${stats.indexMaxChars} 字` },
    { label: '热窗口大小', value: `${stats.hotWindowSize} 轮` },
  ]
  const hasTree = tree.libraries.length > 0 || tree.resident.count > 0 || tree.hot.count > 0

  return (
    <div className="ic-ctx" style={pageStyle}>
      <style>{STYLES}</style>
      <div className="ic-ctx-page">
        <section className="ic-ctx-card ic-ctx-left" aria-label="上下文组成">
          <header className="ic-ctx-head">
            <h3 className="ic-ctx-title">上下文组成</h3>
          </header>

          <svg
            viewBox="0 0 240 240"
            width="100%"
            role="img"
            aria-label={`上下文组成圆环：已用 ${occupancyPercent === null ? usedLabel : `${occupancyPercent}%`}`}
            style={{ display: 'block', maxWidth: 220, margin: '8px auto 0' }}
          >
            {remaining > 0 && (
              <circle
                cx="120"
                cy="120"
                r={RADIUS}
                fill="none"
                strokeWidth={STROKE_WIDTH}
                style={{ stroke: 'var(--ic-track)' }}
                strokeDasharray={`${trackDash} ${CIRCUMFERENCE}`}
                strokeDashoffset={trackOffset}
                transform="rotate(-90 120 120)"
              />
            )}
            {arcs.filter(arc => arc.share > 0).map(arc => (
              <circle
                key={arc.id}
                cx="120"
                cy="120"
                r={RADIUS}
                fill="none"
                strokeWidth={STROKE_WIDTH}
                className="ic-ctx-seg"
                style={{ stroke: arc.color }}
                strokeDasharray={`${arc.dash} ${CIRCUMFERENCE}`}
                strokeDashoffset={arc.offset}
                transform="rotate(-90 120 120)"
              >
                <title>{`${arc.label} ${formatTokens(arc.tokens)} · ${percentOf(arc.tokens)}%`}</title>
              </circle>
            ))}
            <text
              x="120"
              y="130"
              textAnchor="middle"
              style={{ fill: 'var(--dsw-alias-label-primary)', fontSize: 40, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}
            >
              {occupancyPercent === null ? '—' : `${occupancyPercent}%`}
            </text>
            <text
              x="120"
              y="154"
              textAnchor="middle"
              style={{ fill: 'var(--dsw-alias-label-tertiary)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}
            >
              {window === null ? usedLabel : `${usedLabel} / ${formatTokens(window)}`}
            </text>
          </svg>

          <div className="ic-ctx-legend">
            {arcs.map(arc => (
              <div key={arc.id} className="ic-ctx-legend-row">
                <span className="ic-ctx-swatch" style={{ background: arc.color }} />
                <span>{arc.label}</span>
                <span className="ic-ctx-pct">{percentOf(arc.tokens)}%</span>
                <span className="ic-ctx-amount">{formatTokens(arc.tokens)}</span>
              </div>
            ))}
            <hr className="ic-ctx-rule" />
            <div className="ic-ctx-legend-row" style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
              <span className="ic-ctx-swatch" style={{ background: 'var(--ic-track)' }} />
              <span>剩余</span>
              <span className="ic-ctx-pct">{percentOf(remaining)}%</span>
              <span className="ic-ctx-amount">{formatTokens(remaining)}</span>
            </div>
          </div>

          <hr className="ic-ctx-rule" />

          <div className="ic-ctx-stats">
            {statRows.map(stat => (
              <div key={stat.label} className="ic-ctx-stat">
                <span className="ic-ctx-stat-label">{stat.label}</span>
                <span className="ic-ctx-stat-value">{stat.value}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="ic-ctx-card ic-ctx-right" aria-label="索引库">
          <header className="ic-ctx-head">
            <h3 className="ic-ctx-title">索引库</h3>
            <span className="ic-ctx-note">{noteText}</span>
          </header>

          <div className="ic-tree">
            {tree.libraries.map(library => (
              <Folder
                key={`library:${library.id}`}
                open
                name={library.id}
                text={library.name}
                meta={`${library.count} 轮`}
              >
                <FullTextItem
                  meta={library.recallCount > 0 ? `回读 ${library.recallCount}` : ''}
                  text={library.indexText}
                />
                <Folder
                  open
                  name="轮索引"
                  meta={`${rangeLabel(library.from, library.to)} · ${library.count} 条`}
                >
                  <TurnList sessionId={sessionId} group={library} />
                </Folder>
              </Folder>
            ))}
            {tree.resident.count > 0 && (
              <Folder
                open
                name="轮索引"
                meta={`${rangeLabel(tree.resident.from, tree.resident.to)} · ${tree.resident.count} 条`}
              >
                <TurnList sessionId={sessionId} group={tree.resident} />
              </Folder>
            )}
            {tree.hot.count > 0 && (
              <Folder
                open
                name="热窗口"
                meta={`${rangeLabel(tree.hot.from, tree.hot.to)} · ${tree.hot.count} 轮`}
              >
                <TurnList sessionId={sessionId} group={tree.hot} />
              </Folder>
            )}
            {!hasTree && <div className="ic-tree-empty">暂无索引记录</div>}
          </div>
        </section>
      </div>
    </div>
  )
}
