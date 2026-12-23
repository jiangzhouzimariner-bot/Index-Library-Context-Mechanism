const SVG_NS = 'http://www.w3.org/2000/svg';

const SEGMENT_DEFS = [
  { key: 'system', label: '系统提示', color: 'var(--ca-idx-sys)', countUnit: '' },
  { key: 'tools', label: '工具定义', color: 'var(--ca-idx-tools)', countUnit: '' },
  { key: 'library', label: '库索引', color: 'var(--ca-idx-lib)', countUnit: '轮' },
  { key: 'turn_index', label: '轮索引', color: 'var(--ca-idx-turn)', countUnit: '轮' },
  { key: 'raw', label: '全量内容', color: 'var(--ca-idx-raw)', countUnit: '轮' },
];

function fmtTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1000000) return `${(num / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 100000) return `${Math.round(num / 1000)}K`;
  if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(num));
}

function fmtExact(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return '0';
  return Math.round(num).toLocaleString('en-US');
}

function allocateProportionalTokens(estimates, targetTotal) {
  const estSum = estimates.reduce((s, v) => s + v, 0);
  if (targetTotal <= 0 || estSum <= 0) {
    return estimates.slice();
  }
  const exact = estimates.map((v) => (v * targetTotal) / estSum);
  const floored = exact.map((v) => Math.floor(v));
  let rem = targetTotal - floored.reduce((s, v) => s + v, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - floored[i], est: estimates[i] }))
    .sort((a, b) => (b.frac - a.frac) || (b.est - a.est));
  for (let k = 0; k < order.length && rem > 0; k++) {
    if (order[k].est > 0) {
      floored[order[k].i] += 1;
      rem -= 1;
    }
  }
  return floored;
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function htmlEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

export function mountContextCard() {
  const root = document.getElementById('context-card-root');
  if (!root) return;

  const query = new URLSearchParams(window.location.search);
  let sessionId = (query.get('session_id') || '').trim();
  const slotId = (query.get('slot') || 'session-data.context').trim();

  let statusData = null;
  let hostSlotData = { prompt_tokens: 0, cached_tokens: 0, context_limit: 0 };
  let hotKey = '';
  let reqSeq = 0;
  let pendingReqId = '';
  let pendingCompactReqId = '';
  let compacting = false;
  let compactNotice = '';
  let refreshTimer = null;

  const arcMap = new Map();
  const stackMap = new Map();
  const legRowMap = new Map();

  function postToHost(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, '*');
    }
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  }

  function emitHeight() {
    const h = Math.ceil(root.getBoundingClientRect().height || root.scrollHeight || 0);
    if (h > 0) {
      postToHost({ type: 'craftany:plugin_resize', slotId, height: h });
    }
  }

  function setHoverKey(nextKey) {
    hotKey = nextKey || '';
    for (const { key } of SEGMENT_DEFS) {
      const arc = arcMap.get(key);
      if (arc) {
        arc.classList.toggle('is-dim', Boolean(hotKey) && hotKey !== key);
        arc.classList.toggle('is-hot', hotKey === key);
      }
      const stack = stackMap.get(key);
      if (stack) {
        stack.classList.toggle('is-dim', Boolean(hotKey) && hotKey !== key);
      }
      const row = legRowMap.get(key);
      if (row) {
        row.classList.toggle('is-hot', hotKey === key);
      }
    }
  }

  function resolvedSnapshot() {
    const st = statusData || {};
    const segs = st.segments || {};
    const estList = SEGMENT_DEFS.map((d) => Math.max(0, Number(segs[d.key]?.est_tokens || 0)));
    const actualPrompt = Number(hostSlotData.prompt_tokens || st.last_prompt_tokens || 0);
    const limit = Number(st.context_limit || hostSlotData.context_limit || 0);
    const isEstimated = actualPrompt <= 0;
    const displayTokens = actualPrompt > 0
      ? allocateProportionalTokens(estList, actualPrompt)
      : estList;
    const totalUsed = actualPrompt > 0
      ? actualPrompt
      : estList.reduce((s, v) => s + v, 0);

    const items = SEGMENT_DEFS.map((d, idx) => {
      const rawSeg = segs[d.key] || {};
      const tokens = displayTokens[idx];
      const pct = totalUsed > 0 ? Math.round((tokens / totalUsed) * 100) : 0;
      return {
        ...d,
        tokens,
        chars: Number(rawSeg.chars || 0),
        count: Number(rawSeg.count || 0),
        pct,
      };
    });

    return {
      mode: st.window_mode === 'rolling' ? 'rolling' : 'frozen',
      keepTurns: Number(st.keep_recent_turns || 4),
      summaryChars: Number(st.summary_target_chars || 200),
      triggerTurns: Number(st.compress_trigger_turns || 8),
      untilRotation: Number(st.turns_until_rotation ?? 8),
      compressedTurns: Number(st.compressed_turns || 0),
      libraryTurns: Number(st.library_turns || 0),
      turnIndexTurns: Number(st.turn_index_turns || 0),
      rawTurns: Number(st.raw_turns || 0),
      limit,
      totalUsed,
      isEstimated,
      canCompact: Boolean(st.can_compact),
      summaryModel: typeof st.summary_model === 'string' ? st.summary_model : '',
      items,
    };
  }

  function buildDonut(snap) {
    const wrap = htmlEl('div', 'ca-idx-ring-wrap');
    const size = 78;
    const cx = 39;
    const cy = 39;
    const r = 30.5;
    const circ = 2 * Math.PI * r;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${size} ${size}`,
      class: 'ca-idx-ring-svg',
    });

    svg.appendChild(svgEl('circle', {
      cx,
      cy,
      r,
      fill: 'none',
      stroke: 'var(--ca-raised, var(--ca-idx-track))',
      'stroke-width': 7.4,
    }));

    const cap = snap.limit > 0 ? Math.max(snap.limit, snap.totalUsed) : Math.max(snap.totalUsed, 1);
    const activeItems = snap.items.filter((it) => it.tokens > 0);
    const rawTotalArc = Math.min(circ, (snap.totalUsed / cap) * circ);

    if (activeItems.length > 0 && rawTotalArc > 0) {
      const gap = activeItems.length > 1 ? 1.3 : 0;
      const usableArc = Math.max(0.5, rawTotalArc - gap * activeItems.length);
      const minSegArc = 2.2;
      let arcs = activeItems.map((it) => Math.max(minSegArc, (it.tokens / Math.max(snap.totalUsed, 1)) * usableArc));
      const arcSum = arcs.reduce((s, v) => s + v, 0);
      if (arcSum > usableArc && arcSum > 0) {
        const scale = usableArc / arcSum;
        arcs = arcs.map((v) => v * scale);
      }
      let offset = 0;
      activeItems.forEach((it, idx) => {
        const segLen = arcs[idx];
        const arc = svgEl('circle', {
          cx,
          cy,
          r,
          fill: 'none',
          stroke: it.color,
          'stroke-width': 7.4,
          'stroke-dasharray': `${segLen.toFixed(2)} ${circ.toFixed(2)}`,
          'stroke-dashoffset': (-offset).toFixed(2),
          'stroke-linecap': 'butt',
          transform: `rotate(-90 ${cx} ${cy})`,
          class: `ca-idx-arc${hotKey && hotKey !== it.key ? ' is-dim' : ''}${hotKey === it.key ? ' is-hot' : ''}`,
        });
        arc.addEventListener('mouseenter', () => setHoverKey(it.key));
        arc.addEventListener('mouseleave', () => setHoverKey(''));
        arcMap.set(it.key, arc);
        svg.appendChild(arc);
        offset += segLen + gap;
      });
    }

    const pct = snap.limit > 0 ? Math.min(100, (snap.totalUsed / snap.limit) * 100) : null;
    const pctText = pct === null
      ? '—'
      : (pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`);
    const center = htmlEl('div', 'ca-idx-ring-center', pctText);

    wrap.appendChild(svg);
    wrap.appendChild(center);
    return wrap;
  }

  function render() {
    arcMap.clear();
    stackMap.clear();
    legRowMap.clear();

    const snap = resolvedSnapshot();
    const frag = document.createDocumentFragment();

    // 0. Section Header
    const sectionHead = htmlEl('div', 'ca-idx-section-head');
    const sectionTitle = htmlEl('span', 'ca-idx-section-title');
    const layersSvg = svgEl('svg', {
      width: 13,
      height: 13,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.6,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      style: 'flex:none',
    });
    layersSvg.appendChild(svgEl('path', { d: 'm12 2 10 5-10 5L2 7l10-5zM2 12l10 5 10-5M2 17l10 5 10-5' }));
    sectionTitle.appendChild(layersSvg);
    sectionTitle.appendChild(htmlEl('span', '', '索引库式上下文'));
    sectionHead.appendChild(sectionTitle);
    const sectionRight = htmlEl('div', 'ca-idx-section-right');
    if (snap.summaryModel) {
      sectionRight.appendChild(htmlEl('span', 'ca-idx-model-pill', `总结模型 ${snap.summaryModel}`));
    }
    sectionRight.appendChild(htmlEl(
      'span',
      `ca-idx-mode${snap.mode === 'rolling' ? ' is-rolling' : ''}`,
      snap.mode === 'rolling' ? '滚动窗口' : '冻结窗口',
    ));
    const compactBtn = htmlEl(
      'button',
      'ca-idx-compact-btn',
      compacting ? '压缩中…' : '手动压缩',
    );
    compactBtn.type = 'button';
    compactBtn.disabled = compacting || !snap.canCompact;
    compactBtn.title = snap.canCompact
      ? '将当前热窗口已完成轮次折叠为一级摘要，并合并进二级记忆库（保留未完成的当前轮）'
      : '暂无可压缩的已完成轮次或散落摘要';
    compactBtn.addEventListener('click', requestCompact);
    sectionRight.appendChild(compactBtn);
    sectionHead.appendChild(sectionRight);
    frag.appendChild(sectionHead);

    // 1. Top Donut + Headline + Relative Composition Bar
    const top = htmlEl('div', 'ca-idx-top');
    top.appendChild(buildDonut(snap));

    const head = htmlEl('div', 'ca-idx-head');
    const headRow = htmlEl('div', 'ca-idx-head-row');
    const titleGroup = htmlEl('div', 'ca-idx-title-group');
    titleGroup.appendChild(htmlEl('span', 'ca-idx-label', '索引分区占比'));
    headRow.appendChild(titleGroup);

    const usedText = snap.totalUsed > 0
      ? `${snap.isEstimated ? '~' : ''}${fmtTokens(snap.totalUsed)}`
      : '—';
    const limitText = snap.limit > 0 ? ` / ${fmtTokens(snap.limit)}` : '';
    const totalEl = htmlEl('div', 'ca-idx-total', `${usedText}${limitText}`);
    totalEl.title = `${fmtExact(snap.totalUsed)}${snap.limit > 0 ? ` / ${fmtExact(snap.limit)}` : ''} tokens`;
    headRow.appendChild(totalEl);
    head.appendChild(headRow);

    const stack = htmlEl('div', 'ca-idx-stack');
    if (snap.totalUsed > 0) {
      snap.items.forEach((it) => {
        if (it.tokens <= 0) return;
        const pctWidth = Math.max(2, (it.tokens / snap.totalUsed) * 100);
        const seg = htmlEl('div', `ca-idx-stack-seg${hotKey && hotKey !== it.key ? ' is-dim' : ''}`);
        seg.style.width = `${pctWidth.toFixed(2)}%`;
        seg.style.background = it.color;
        seg.addEventListener('mouseenter', () => setHoverKey(it.key));
        seg.addEventListener('mouseleave', () => setHoverKey(''));
        stackMap.set(it.key, seg);
        stack.appendChild(seg);
      });
    }
    head.appendChild(stack);
    top.appendChild(head);
    frag.appendChild(top);

    // 2. Five-segment Legend
    const legend = htmlEl('div', 'ca-idx-legend');
    snap.items.forEach((it) => {
      const row = htmlEl(
        'div',
        `ca-idx-leg-row${it.tokens <= 0 ? ' is-zero' : ''}${hotKey === it.key ? ' is-hot' : ''}`,
      );
      row.title = `${it.label} · ~${fmtExact(it.tokens)} tokens · ${fmtExact(it.chars)} 字`;

      const left = htmlEl('span', 'ca-idx-leg-left');
      const sw = htmlEl('i', 'ca-idx-swatch');
      sw.style.background = it.color;
      left.appendChild(sw);
      left.appendChild(htmlEl('span', 'ca-idx-leg-name', it.label));
      if (it.count > 0 && it.countUnit) {
        left.appendChild(htmlEl('span', 'ca-idx-leg-sub', `${it.count}${it.countUnit}`));
      } else if (it.key === 'tools' && it.count > 0) {
        left.appendChild(htmlEl('span', 'ca-idx-leg-sub', `${it.count}`));
      }

      const right = htmlEl('span', 'ca-idx-leg-right');
      right.appendChild(htmlEl('span', '', it.tokens > 0 ? fmtTokens(it.tokens) : '0'));
      right.appendChild(htmlEl('span', 'ca-idx-leg-pct', it.tokens > 0 ? `${it.pct}%` : '—'));

      row.appendChild(left);
      row.appendChild(right);
      row.addEventListener('mouseenter', () => setHoverKey(it.key));
      row.addEventListener('mouseleave', () => setHoverKey(''));
      legRowMap.set(it.key, row);
      legend.appendChild(row);
    });
    frag.appendChild(legend);

    frag.appendChild(htmlEl('div', 'ca-idx-divider'));

    // 3. Restrained 2x2 Index Config & Progress Grid
    const grid = htmlEl('div', 'ca-idx-metrics');

    const c1 = htmlEl('div', 'ca-idx-cell');
    c1.appendChild(htmlEl('span', 'ca-idx-cell-lbl', '预备压缩'));
    const c1Row = htmlEl('div', 'ca-idx-cell-val-row');
    c1Row.appendChild(htmlEl('span', 'ca-idx-cell-val', `${snap.triggerTurns} 轮`));
    c1Row.appendChild(htmlEl(
      'span',
      'ca-idx-cell-tag',
      snap.mode === 'rolling' ? '滚动' : `留${snap.keepTurns}`,
    ));
    c1.appendChild(c1Row);
    grid.appendChild(c1);

    const c2 = htmlEl('div', 'ca-idx-cell');
    c2.appendChild(htmlEl('span', 'ca-idx-cell-lbl', '索引字数'));
    const c2Row = htmlEl('div', 'ca-idx-cell-val-row');
    c2Row.appendChild(htmlEl('span', 'ca-idx-cell-val', `${snap.summaryChars} 字`));
    c2.appendChild(c2Row);
    grid.appendChild(c2);

    const c3 = htmlEl('div', 'ca-idx-cell');
    c3.appendChild(htmlEl('span', 'ca-idx-cell-lbl', '距下次轮换'));
    const c3Row = htmlEl('div', 'ca-idx-cell-val-row');
    c3Row.appendChild(htmlEl('span', 'ca-idx-cell-val', `${snap.untilRotation} 轮`));
    c3.appendChild(c3Row);
    const denom = Math.max(1, snap.mode === 'rolling' ? (snap.keepTurns + 1) : snap.triggerTurns);
    const fillPct = Math.max(0, Math.min(100, ((denom - snap.untilRotation) / denom) * 100));
    const bar = htmlEl('div', 'ca-idx-cell-bar');
    const barFill = htmlEl('div', 'ca-idx-cell-bar-fill');
    barFill.style.width = `${fillPct.toFixed(1)}%`;
    bar.appendChild(barFill);
    c3.appendChild(bar);
    grid.appendChild(c3);

    const c4 = htmlEl('div', 'ca-idx-cell');
    c4.title = `库 ${snap.libraryTurns} · 摘要 ${snap.turnIndexTurns} · 热窗 ${snap.rawTurns}`;
    c4.appendChild(htmlEl('span', 'ca-idx-cell-lbl', '已压缩轮次'));
    const c4Row = htmlEl('div', 'ca-idx-cell-val-row');
    c4Row.appendChild(htmlEl('span', 'ca-idx-cell-val', `${snap.compressedTurns} 轮`));
    c4.appendChild(c4Row);
    grid.appendChild(c4);

    frag.appendChild(grid);

    // 4. Tier summary strip
    const tierStrip = htmlEl('div', 'ca-idx-tier-strip');
    tierStrip.appendChild(htmlEl('span', '', `库 ${snap.libraryTurns} 轮`));
    tierStrip.appendChild(htmlEl('span', '', `摘要 ${snap.turnIndexTurns} 轮`));
    tierStrip.appendChild(htmlEl('span', '', `热窗 ${snap.rawTurns} 轮`));
    if (compactNotice) {
      tierStrip.appendChild(htmlEl('span', 'ca-idx-compact-note', compactNotice));
    }
    frag.appendChild(tierStrip);

    root.replaceChildren(frag);
    requestAnimationFrame(emitHeight);
  }

  function requestCompact() {
    if (compacting) return;
    compacting = true;
    compactNotice = '';
    reqSeq += 1;
    pendingCompactReqId = `idx_compact_${reqSeq}`;
    render();
    postToHost({
      type: 'craftany:plugin_invoke',
      requestId: pendingCompactReqId,
      action: 'compact_context',
      sessionId,
      payload: { context_id: sessionId },
    });
  }

  function fetchStatus() {
    reqSeq += 1;
    pendingReqId = `idx_card_${reqSeq}`;
    postToHost({
      type: 'craftany:plugin_invoke',
      requestId: pendingReqId,
      action: 'context_card_status',
      sessionId,
      payload: { context_id: sessionId },
    });
  }

  function scheduleFetch() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      fetchStatus();
    }, 60);
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'craftany:theme':
        applyTheme(msg.theme);
        break;
      case 'craftany:plugin_context':
        if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
          const next = msg.sessionId.trim();
          if (next !== sessionId) {
            sessionId = next;
            hostSlotData = { prompt_tokens: 0, cached_tokens: 0, context_limit: 0 };
            scheduleFetch();
          }
        }
        break;
      case 'craftany:plugin_config':
        scheduleFetch();
        break;
      case 'craftany:host_refresh':
        if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
          const next = msg.sessionId.trim();
          if (next !== sessionId) {
            sessionId = next;
            hostSlotData = { prompt_tokens: 0, cached_tokens: 0, context_limit: 0 };
          }
        }
        scheduleFetch();
        break;
      case 'craftany:host_slot_data': {
        if (msg.slotId && msg.slotId !== slotId) break;
        const d = msg.data || {};
        if (typeof d.session_id === 'string' && d.session_id.trim() && d.session_id.trim() !== sessionId) {
          sessionId = d.session_id.trim();
          scheduleFetch();
        }
        hostSlotData = {
          prompt_tokens: Number(d.prompt_tokens || 0),
          cached_tokens: Number(d.cached_tokens || 0),
          context_limit: Number(d.context_limit || 0),
        };
        render();
        break;
      }
      case 'craftany:plugin_result':
        if (pendingCompactReqId && msg.requestId === pendingCompactReqId) {
          pendingCompactReqId = '';
          compacting = false;
          if (msg.ok === false || msg.isError || msg.is_error) {
            compactNotice = '压缩失败';
          } else {
            compactNotice = '已压缩';
          }
          fetchStatus();
          break;
        }
        if (!pendingReqId || msg.requestId !== pendingReqId) break;
        if (msg.ok !== false && !msg.isError && !msg.is_error && typeof msg.output === 'string') {
          try {
            statusData = JSON.parse(msg.output);
            render();
          } catch {
            // Keep prior snapshot on malformed reply
          }
        } else if (msg.ok === false || msg.isError || msg.is_error) {
          statusData = null;
          render();
        }
        break;
      default:
        break;
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => emitHeight());
    ro.observe(root);
  }

  document.addEventListener('wheel', (ev) => {
    if (!ev.deltaX && !ev.deltaY) return;
    postToHost({
      type: 'craftany:slot_wheel',
      slotId,
      deltaX: ev.deltaX,
      deltaY: ev.deltaY,
    });
  }, { passive: true });

  render();
  postToHost({ type: 'craftany:plugin_ready' });
  fetchStatus();
}
