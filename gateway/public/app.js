/* Recall gateway dashboard. Plain JS, no build step, no dependencies. */
(function () {
  'use strict';

  // ---- small helpers ----------------------------------------------------------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') el.style.cssText = v; // CSSOM, allowed by the page's CSP
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const svgNS = 'http://www.w3.org/2000/svg';
  function s(tag, attrs) {
    const el = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    return el;
  }
  const $ = (sel, root = document) => root.querySelector(sel);

  function usd(v, { sign = false } = {}) {
    if (v == null || isNaN(v)) return '–';
    const a = Math.abs(v);
    let out;
    if (a === 0) out = '$0';
    else if (a < 0.01) out = '$' + a.toFixed(4);
    else if (a < 100) out = '$' + a.toFixed(2);
    else if (a < 100000) out = '$' + Math.round(a).toLocaleString();
    else out = '$' + (a / 1000).toFixed(1) + 'K';
    return (v < 0 ? '−' : sign && v > 0 ? '+' : '') + out;
  }
  function num(v) {
    if (v == null) return '–';
    if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e4) return (v / 1e3).toFixed(1) + 'K';
    return Math.round(v).toLocaleString();
  }
  function pct(v, d = 0) { return v == null || isNaN(v) ? '–' : (v * 100).toFixed(d) + '%'; }
  function ms(v) { return v == null ? '–' : v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(v < 10000 ? 2 : 1) + ' s'; }
  function ago(t) {
    const d = (Date.now() - t) / 1000;
    if (d < 45) return 'just now';
    if (d < 3600) return Math.round(d / 60) + 'm ago';
    if (d < 86400) return Math.round(d / 3600) + 'h ago';
    return Math.round(d / 86400) + 'd ago';
  }
  function when(t) { return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  function toast(msg) {
    const t = h('div', { class: 'toast', role: 'status' }, msg);
    document.body.append(t);
    setTimeout(() => t.remove(), 2600);
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Copy failed: select and copy by hand'); }
  }

  // ---- API -----------------------------------------------------------------------
  const TOKEN_KEY = 'recall.adminToken';
  function token() { return localStorage.getItem(TOKEN_KEY) || ''; }
  async function api(path, opts = {}) {
    const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
    if (token()) headers.authorization = 'Bearer ' + token();
    const r = await fetch(path, { ...opts, headers, body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
    if (r.status === 401 && path.startsWith('/api/')) { renderLogin(); throw new Error('unauthorized'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((data.error && data.error.message) || r.statusText);
    return data;
  }

  // ---- state ------------------------------------------------------------------------
  const state = {
    range: localStorage.getItem('recall.range') || '24h',
    live: true,
    timer: null,
    session: null,
    alertCount: 0,
  };

  const PAGES = [
    { id: 'overview', title: 'Overview', key: 'o', group: 'Monitor' },
    { id: 'requests', title: 'Requests', key: 'r', group: 'Monitor' },
    { id: 'quality', title: 'Quality', key: 'q', group: 'Monitor' },
    { id: 'cache', title: 'Cache', key: 'c', group: 'Levers' },
    { id: 'routing', title: 'Routing', key: 'm', group: 'Levers' },
    { id: 'batches', title: 'Batches', key: 'b', group: 'Levers' },
    { id: 'budgets', title: 'Budgets & alerts', key: 'a', group: 'Control' },
    { id: 'keys', title: 'API keys', key: 'k', group: 'Control' },
    { id: 'settings', title: 'Settings', key: 's', group: 'Control' },
    { id: 'playground', title: 'Playground', key: 'p', group: 'Use' },
    { id: 'connect', title: 'Connect an app', key: 'n', group: 'Use' },
  ];

  const LEVERS = [
    { key: 'save_routing', name: 'Model routing', color: 'var(--s1)' },
    { key: 'save_cache', name: 'Response cache', color: 'var(--s2)' },
    { key: 'save_provider_cache', name: 'Provider prompt cache', color: 'var(--s3)' },
    { key: 'save_batch', name: 'Batch discount', color: 'var(--s4)' },
    { key: 'save_compress', name: 'Prompt optimisation', color: 'var(--s5)' },
  ];

  function logo() {
    const svg = s('svg', { width: 22, height: 22, viewBox: '0 0 32 32', 'aria-hidden': 'true' });
    svg.append(s('rect', { width: 32, height: 32, rx: 7, fill: 'currentColor' }));
    svg.append(s('path', { d: 'M10 22V10h6.5a4 4 0 0 1 0 8H10m6.5 0 5 4', fill: 'none', stroke: 'var(--plane)', 'stroke-width': 2.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    return svg;
  }

  // ---- shell ------------------------------------------------------------------------
  function renderShell() {
    const app = $('#app');
    app.replaceChildren();
    const nav = h('nav', { class: 'nav', 'aria-label': 'Sections' });
    let group = null;
    for (const p of PAGES) {
      if (p.group !== group) { group = p.group; nav.append(h('div', { class: 'nav-label' }, group)); }
      nav.append(h('a', { href: '#/' + p.id, 'data-page': p.id }, h('span', {}, p.title), p.id === 'budgets' ? h('span', { class: 'pill', id: 'alert-pill', hidden: true }) : h('span', { class: 'k' }, 'g ' + p.key)));
    }
    const side = h('aside', { class: 'side' },
      h('div', { class: 'mark' }, logo(), h('span', {}, 'recall'), h('small', {}, 'v' + (state.session.version || ''))),
      nav,
      h('div', { class: 'side-foot' },
        state.session.mock ? h('span', { class: 'badge warn', title: 'Answers come from a local fake model. No API calls, no spend.' }, 'mock models') : null,
        h('button', { class: 'ghost small', onclick: toggleTheme }, 'Theme'),
        token() ? h('button', { class: 'ghost small', onclick: () => { localStorage.removeItem(TOKEN_KEY); location.reload(); } }, 'Sign out') : null,
      ),
    );
    const top = h('div', { class: 'topbar' },
      h('h1', { id: 'page-title' }),
      h('span', { class: 'spacer' }),
      h('span', { id: 'top-extra', class: 'row' }),
      rangePicker(),
      h('button', { class: 'ghost small live', id: 'live', title: 'Refresh every 5 seconds', onclick: () => { state.live = !state.live; $('#live').classList.toggle('paused', !state.live); $('#live').lastChild.textContent = state.live ? 'Live' : 'Paused'; } }, 'Live'),
    );
    app.append(h('div', { class: 'shell' }, side, h('main', {}, top, h('div', { class: 'page', id: 'page' }))));
  }

  function rangePicker() {
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Time range', id: 'range' });
    for (const r of ['1h', '24h', '7d', '30d']) {
      seg.append(h('button', { 'aria-pressed': String(state.range === r), onclick: () => { state.range = r; localStorage.setItem('recall.range', r); for (const b of seg.children) b.setAttribute('aria-pressed', String(b.textContent === r)); route(true); } }, r));
    }
    return seg;
  }

  function toggleTheme() {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('recall.theme', next);
    route(true);
  }

  // ---- router ----------------------------------------------------------------------------
  let current = null;
  async function route(soft) {
    const id = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview');
    const page = PAGES.find((p) => p.id === id) || PAGES[0];
    for (const a of document.querySelectorAll('.nav a')) {
      if (a.dataset.page === page.id) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    $('#page-title').textContent = page.title;
    $('#range').hidden = !['overview', 'requests', 'routing', 'quality'].includes(page.id);
    $('#top-extra').replaceChildren();
    const el = $('#page');
    const same = current === page.id;
    current = page.id;
    if (!soft || !same) el.replaceChildren();
    clearInterval(state.timer);
    try {
      await VIEWS[page.id](el, { soft: soft && same });
    } catch (err) {
      if (err.message !== 'unauthorized') el.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'empty' }, h('b', {}, 'Could not load this page'), err.message)));
    }
    if (VIEWS[page.id].live) state.timer = setInterval(() => { if (state.live && !document.hidden && !$('.drawer')) VIEWS[page.id](el, { soft: true }).catch(() => {}); }, 5000);
    refreshAlertPill();
  }

  async function refreshAlertPill() {
    try {
      const alerts = await api('/api/alerts');
      const n = alerts.filter((a) => !a.acknowledged).length;
      const pill = $('#alert-pill');
      if (pill) { pill.hidden = !n; pill.textContent = n; }
    } catch { /* ignore */ }
  }

  let gPressed = 0;
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') { closeDrawer(); return; }
    if (e.key === 'g') { gPressed = Date.now(); return; }
    if (Date.now() - gPressed < 1200) {
      const p = PAGES.find((x) => x.key === e.key);
      if (p) { location.hash = '#/' + p.id; gPressed = 0; }
    }
  });

  // ---- charts ----------------------------------------------------------------------------
  /**
   * Line chart with a crosshair tooltip.
   * series: [{name, color, values: number[], area?: boolean}], xs: timestamps
   */
  function lineChart(series, xs, { height = 220, fmt = usd, xfmt, integer = false } = {}) {
    const wrap = h('div', { class: 'chart' });
    const legend = h('div', { class: 'legend' }, series.length > 1 ? series.map((sr) => h('span', {}, h('i', { style: `background:${sr.color}` }), sr.name)) : null);
    wrap.append(legend);
    const W = 760, H = height, L = 52, R = 12, T = 8, B = 24;
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map((x) => x.name).join(' and ') + ' over time' });
    const max = niceMax(Math.max(integer ? 4 : 0, ...series.flatMap((sr) => sr.values)));
    const x = (i) => L + (xs.length <= 1 ? 0 : (i / (xs.length - 1)) * (W - L - R));
    const y = (v) => T + (1 - v / (max || 1)) * (H - T - B);
    for (let i = 0; i <= 4; i++) {
      const v = (max / 4) * i;
      svg.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: i === 0 ? 'axis-line' : 'grid-line' }));
      const t = s('text', { x: L - 8, y: y(v) + 3.5, 'text-anchor': 'end' });
      t.textContent = fmt(v);
      svg.append(t);
    }
    const ticks = Math.min(6, xs.length);
    for (let k = 0; k < ticks; k++) {
      const i = Math.round((k / Math.max(1, ticks - 1)) * (xs.length - 1));
      const t = s('text', { x: x(i), y: H - 6, 'text-anchor': k === 0 ? 'start' : k === ticks - 1 ? 'end' : 'middle' });
      t.textContent = (xfmt || defaultXfmt(xs))(xs[i]);
      svg.append(t);
    }
    for (const sr of series) {
      const pts = sr.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      if (sr.area) svg.append(s('path', { d: `M${x(0)},${y(0)} L${pts.join(' L')} L${x(xs.length - 1)},${y(0)} Z`, fill: sr.color, 'fill-opacity': 0.1, stroke: 'none' }));
      svg.append(s('polyline', { points: pts.join(' '), fill: 'none', stroke: sr.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      const last = sr.values.length - 1;
      if (last >= 0) svg.append(s('circle', { cx: x(last), cy: y(sr.values[last]), r: 4, fill: sr.color, stroke: 'var(--surface)', 'stroke-width': 2 }));
    }
    const cross = s('line', { y1: T, y2: H - B, class: 'crosshair', visibility: 'hidden' });
    svg.append(cross);
    const tip = h('div', { class: 'tooltip', hidden: true });
    const hit = s('rect', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent', tabindex: 0 });
    const show = (i) => {
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      tip.replaceChildren(h('div', { class: 't' }, new Date(xs[i]).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
        ...series.map((sr) => h('div', { class: 'line' }, h('i', { style: `background:${sr.color}` }), h('span', {}, sr.name), h('b', {}, fmt(sr.values[i])))));
      tip.hidden = false;
      const rect = svg.getBoundingClientRect();
      const px = (x(i) / W) * rect.width;
      tip.style.left = Math.min(rect.width - 170, Math.max(0, px + 12)) + 'px';
      tip.style.top = '28px';
    };
    hit.addEventListener('pointermove', (e) => {
      const rect = svg.getBoundingClientRect();
      const vx = ((e.clientX - rect.left) / rect.width) * W;
      const i = Math.max(0, Math.min(xs.length - 1, Math.round(((vx - L) / (W - L - R)) * (xs.length - 1))));
      show(i);
    });
    hit.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
    hit.addEventListener('focus', () => show(xs.length - 1));
    hit.addEventListener('blur', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
    svg.append(hit);
    wrap.append(svg, tip);
    return wrap;
  }
  // Four gridline steps of a round size.
  function niceMax(v) {
    if (v <= 0) return 1;
    const step = v / 4;
    const p = Math.pow(10, Math.floor(Math.log10(step)));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= step) return m * p * 4;
    return 40 * p;
  }
  function defaultXfmt(xs) {
    const span = xs[xs.length - 1] - xs[0];
    return span > 2 * 86400e3
      ? (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  function hbars(rows, { value, label, fmt = num, color = 'var(--s1)' }) {
    const max = Math.max(1, ...rows.map(value));
    return h('div', { class: 'bars' }, rows.map((r) => h('div', { class: 'bar-row', title: `${label(r)}: ${fmt(value(r))}` },
      h('span', { class: 'model trunc' }, label(r)),
      h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${(value(r) / max) * 100}%;background:${color}` })),
      h('span', { class: 'r num' }, fmt(value(r))))));
  }

  function card(title, sub, body, extra) {
    return h('section', { class: 'card' }, h('header', {}, h('div', {}, h('h2', {}, title), sub ? h('p', {}, sub) : null), extra || null), h('div', { class: 'body' }, body));
  }
  function empty(title, text, action) {
    return h('div', { class: 'empty' }, h('b', {}, title), h('div', {}, text), action ? h('div', { style: 'margin-top:10px' }, action) : null);
  }

  // ---- request tags + drawer ----------------------------------------------------------------
  function requestTags(r) {
    const tags = [];
    if (r.cache === 'exact') tags.push(h('span', { class: 'tag hit' }, 'cache: exact'));
    if (r.cache === 'semantic') tags.push(h('span', { class: 'tag hit' }, `cache: similar ${r.cache_score != null ? Math.round(r.cache_score * 100) + '%' : ''}`));
    if (r.cache === 'batch-dedupe') tags.push(h('span', { class: 'tag hit' }, 'batch: shared'));
    if (r.model && r.requested_model && r.model !== r.requested_model && r.cache === 'miss') tags.push(h('span', { class: 'tag route' }, 'routed'));
    if (r.batch) tags.push(h('span', { class: 'tag' }, 'batch'));
    if (r.stream) tags.push(h('span', { class: 'tag' }, 'stream'));
    if (r.escalated) tags.push(h('span', { class: 'tag' }, 'escalated'));
    if (r.status >= 400) tags.push(h('span', { class: 'tag err' }, String(r.status)));
    for (const f of r.flags || []) if (!f.startsWith('opt:') && f !== 'escalated') tags.push(h('span', { class: 'tag err' }, f));
    if (r.feedback === 1) tags.push(h('span', { class: 'tag' }, 'rated up'));
    if (r.feedback === -1) tags.push(h('span', { class: 'tag err' }, 'rated down'));
    return tags;
  }

  function closeDrawer() { for (const el of document.querySelectorAll('.drawer, .scrim')) el.remove(); }
  async function openRequest(reqId) {
    closeDrawer();
    const r = await api('/api/requests/' + reqId);
    const saved = (r.baseline_cost || 0) - (r.cost || 0);
    const close = () => closeDrawer();
    const fb = async (rating) => { await api(`/api/requests/${r.id}/feedback`, { method: 'POST', body: { rating } }); toast(rating > 0 ? 'Marked as good' : r.cache_entry ? 'Marked as bad. This answer will not be reused.' : 'Marked as bad'); openRequest(r.id); };
    const drawer = h('div', { class: 'drawer', role: 'dialog', 'aria-label': 'Request detail' },
      h('header', {}, h('div', {}, h('div', { class: 'mono faint' }, r.id), h('div', {}, when(r.ts), ' · ', r.format === 'anthropic' ? 'Anthropic Messages' : 'OpenAI Chat Completions')), h('button', { class: 'ghost', onclick: close }, 'Close')),
      h('div', { class: 'content' },
        h('div', { class: 'row', style: 'margin-bottom:12px' }, requestTags(r)),
        h('dl', { class: 'kv' },
          h('dt', {}, 'Asked for'), h('dd', { class: 'model' }, r.requested_model || '–'),
          h('dt', {}, 'Served by'), h('dd', { class: 'model' }, r.model || '–'),
          h('dt', {}, 'Why'), h('dd', {}, explainReason(r.route_reason), r.complexity != null ? h('span', { class: 'faint' }, ` · complexity ${r.complexity.toFixed(2)}`) : null),
          h('dt', {}, 'Cost'), h('dd', {}, usd(r.cost), h('span', { class: 'faint' }, ` (without Recall ${usd(r.baseline_cost)})`)),
          h('dt', {}, 'Saved'), h('dd', { class: saved > 0 ? 'good' : '' }, usd(saved)),
          h('dt', {}, 'Where the saving came from'), h('dd', {}, LEVERS.filter((l) => Math.abs(r[l.key] || 0) > 1e-9).map((l) => h('div', {}, `${l.name}: ${usd(r[l.key], { sign: true })}`)), LEVERS.every((l) => !r[l.key]) ? '–' : null),
          h('dt', {}, 'Tokens in / out'), h('dd', {}, `${num(r.input_tokens + r.cache_read_tokens + r.cache_write_tokens)} / ${num(r.output_tokens)}`, r.cache_read_tokens ? h('span', { class: 'faint' }, ` · ${num(r.cache_read_tokens)} read from provider cache`) : null),
          h('dt', {}, 'Prompt optimisation'), h('dd', {}, r.est_original_tokens ? `${num(r.est_original_tokens)} → ${num(r.est_sent_tokens)} est. tokens` : '–', ' ', (r.flags || []).filter((f) => f.startsWith('opt:')).map((f) => h('span', { class: 'tag' }, f.slice(4)))),
          h('dt', {}, 'Latency'), h('dd', {}, ms(r.latency_ms), r.ttft_ms != null && r.stream ? h('span', { class: 'faint' }, ` · first token ${ms(r.ttft_ms)}`) : null),
          h('dt', {}, 'Key'), h('dd', { class: 'mono' }, r.key_id || '–', r.project ? ` · ${r.project}` : ''),
          r.error ? [h('dt', {}, 'Error'), h('dd', { class: 'bad' }, r.error)] : null,
        ),
        h('h3', {}, 'Last user message'),
        h('pre', { class: 'block' }, r.prompt_preview || '(not logged)'),
        h('h3', {}, 'Response'),
        h('pre', { class: 'block' }, r.response_preview || '(not logged)'),
        r.evals && r.evals.length ? [h('h3', {}, 'Shadow evaluation'), ...r.evals.map((e) => h('p', {}, `${e.status === 'done' ? `Scored ${e.score}/10 (${e.verdict})` : e.status} against ${e.reference_model}. `, h('span', { class: 'muted' }, e.reason || '')))] : null,
        h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'muted' }, 'Was this answer good?'), h('button', { class: 'small', onclick: () => fb(1) }, 'Good'), h('button', { class: 'small danger', onclick: () => fb(-1) }, 'Bad')),
      ),
    );
    document.body.append(h('div', { class: 'scrim', onclick: close }), drawer);
  }

  const REASONS = {
    'complexity': 'Routed by prompt complexity',
    'already-cheapest-fit': 'Requested model was already the right fit',
    'served-from-cache': 'Answered from the response cache',
    'sticky-conversation': 'Kept on the model this conversation already used',
    'budget-downgrade': 'Budget used up: moved to the smallest model',
    'forced-tool-choice': 'Forced tool use: model kept as requested',
    'thinking-in-history': 'Conversation carries thinking blocks: model kept',
    'frontier-requested': 'Frontier model requested: never downgraded',
    'routing-disabled': 'Routing is off',
    'disabled-by-header': 'Routing turned off by the request',
    'auto-only-mode': 'Routing only applies to model "auto"',
    'unknown-model': 'Unknown model: passed through as is',
    'batch': 'Sent through the batch API',
    'tools-need-medium': 'Tools need at least the medium model',
    'min-tier-header': 'Minimum tier set by the request',
  };
  function explainReason(r) {
    if (!r) return '–';
    if (r.startsWith('escalated:')) return `Small model's answer looked weak (${r.slice(10)}), so the requested model answered`;
    return REASONS[r] || r;
  }

  // ---- views -------------------------------------------------------------------------------
  const VIEWS = {};

  VIEWS.overview = async function (el, { soft }) {
    const d = await api('/api/overview?range=' + state.range);
    const t = d.totals;
    const frag = [];

    if (!t.requests) {
      frag.push(card('No traffic yet', null, h('div', {},
        h('p', {}, 'Point an app at this gateway and every request will show up here with its cost, what was saved and how.'),
        h('p', {}, h('a', { href: '#/connect' }, 'Connect an app'), ' · ', h('a', { href: '#/playground' }, 'Try the playground'), d.setup.mock ? [' · or run ', h('code', {}, 'npm run demo'), ' for sample data'] : null))));
    }

    const qScore = d.quality.shadow.avgScore;
    frag.push(h('div', { class: 'headline' },
      h('div', { class: 'saved' },
        h('div', { class: 'muted', style: 'font-size:12px' }, `Saved in the last ${labelRange(state.range)}`),
        h('div', { class: 'big num' }, usd(t.saved), h('span', { class: 'pct' }, t.baseline ? pct(t.savedPct) + ' less' : '')),
        h('p', {}, `You spent ${usd(t.cost)}. The same ${num(t.requests)} requests sent straight to the models you asked for would have cost ${usd(t.baseline)}.`)),
      h('div', { class: 'tiles' },
        tile('Requests', num(t.requests), deltaText(t.requests, d.previous.requests, 'vs previous')),
        tile('Cache hit rate', pct(t.cacheHitRate), `${num(t.cache_hits)} answered instantly`),
        tile('Latency p50 / p95', `${ms(d.latency.p50)}`, `p95 ${ms(d.latency.p95)} · cached ${ms(d.latency.cachedP50)}`),
        tile('Quality', qScore != null ? qScore.toFixed(1) + ' / 10' : '–', d.quality.shadow.evaluated ? `${pct(d.quality.shadow.equivalentRate)} rated equivalent (${d.quality.shadow.evaluated} checked)` : 'No shadow evaluations yet'),
      )));

    const xs = d.series.map((b) => b.t);
    let cum = 0, cumB = 0;
    const spent = d.series.map((b) => (cum += b.cost));
    const base = d.series.map((b) => (cumB += b.baseline));
    const costChart = card('Spend', 'Cumulative, with Recall and without it', lineChart([
      { name: 'Without Recall', color: 'var(--baseline-line)', values: base },
      { name: 'With Recall', color: 'var(--s1)', values: spent, area: true },
    ], xs));

    const totalSave = LEVERS.reduce((a, l) => a + Math.max(0, t[l.key] || 0), 0);
    const leverBar = h('div', { class: 'levers', role: 'img', 'aria-label': 'Savings by lever' },
      LEVERS.filter((l) => (t[l.key] || 0) > 0).map((l) => h('div', { style: `flex:${t[l.key]};background:${l.color}`, title: `${l.name}: ${usd(t[l.key])}` })));
    const leverTable = h('table', { class: 'lever-table' }, h('tbody', {}, LEVERS.map((l) => h('tr', {},
      h('td', {}, h('i', { style: `background:${l.color}` })), h('td', {}, l.name),
      h('td', { class: 'r' }, usd(t[l.key])), h('td', { class: 'r faint' }, totalSave > 0 && t[l.key] > 0 ? (t[l.key] / totalSave < 0.01 ? '<1%' : pct(t[l.key] / totalSave)) : '')))));
    const leverCard = card('Where the savings came from', null, h('div', {}, totalSave > 0 ? leverBar : null, leverTable,
      h('p', { class: 'faint', style: 'margin:10px 0 0;font-size:12px' }, `${num(t.tokens_trimmed)} input tokens trimmed · ${num(t.cache_read_tokens)} read from provider caches · ${num(t.batched)} batched`)));

    frag.push(h('div', { class: 'grid g-main' }, costChart, leverCard));

    const reqs = d.series.map((b) => b.requests);
    const hits = d.series.map((b) => b.hits);
    const trafficChart = card('Traffic', 'Requests per interval', lineChart([
      { name: 'All requests', color: 'var(--s1)', values: reqs },
      { name: 'Cache hits', color: 'var(--s2)', values: hits },
    ], xs, { height: 180, fmt: (v) => num(v), integer: true }));
    const latencyCard = card('Latency', 'Live requests that reached a model', h('div', {},
      h('dl', { class: 'kv', style: 'grid-template-columns: 120px 1fr' },
        h('dt', {}, 'p50'), h('dd', {}, ms(d.latency.p50)),
        h('dt', {}, 'p95'), h('dd', {}, ms(d.latency.p95)),
        h('dt', {}, 'p99'), h('dd', {}, ms(d.latency.p99)),
        h('dt', {}, 'First token p50'), h('dd', {}, ms(d.latency.ttftP50)),
        h('dt', {}, 'Cache hits p50'), h('dd', {}, ms(d.latency.cachedP50))),
      hbars(d.latency.histogram.filter((b) => b.n), { value: (b) => b.n, label: (b) => (b.le ? '≤ ' + ms(b.le) : '> 16 s'), fmt: num })));
    frag.push(h('div', { class: 'grid g-main', style: 'margin-top:14px' }, trafficChart, latencyCard));

    const modelTable = d.byModel.length ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Model'), h('th', { class: 'r' }, 'Requests'), h('th', { class: 'r' }, 'Tokens in'), h('th', { class: 'r' }, 'Tokens out'), h('th', { class: 'r' }, 'Avg latency'), h('th', { class: 'r' }, 'Cost'))),
      h('tbody', {}, d.byModel.map((m) => h('tr', {}, h('td', { class: 'model' }, m.model), h('td', { class: 'r' }, num(m.requests)), h('td', { class: 'r' }, num(m.input_tokens)), h('td', { class: 'r' }, num(m.output_tokens)), h('td', { class: 'r' }, ms(m.avg_latency)), h('td', { class: 'r' }, usd(m.cost)))))) : empty('Nothing yet', 'Models appear here once requests arrive.');
    const recent = await api('/api/requests?limit=12');
    const feed = recent.rows.length ? h('table', {}, h('tbody', {}, recent.rows.map((r) => h('tr', { class: 'click', onclick: () => openRequest(r.id) },
      h('td', { class: 'faint', style: 'white-space:nowrap' }, ago(r.ts)),
      h('td', {}, h('div', { class: 'trunc', style: 'max-width:260px' }, r.prompt_preview || r.id), h('div', {}, requestTags(r))),
      h('td', { class: 'r' }, usd(r.cost)))))) : empty('Nothing yet', 'Recent requests stream in here.');
    frag.push(h('div', { class: 'grid g2', style: 'margin-top:14px' }, card('Models', 'What actually served your traffic', modelTable), card('Recent', null, feed, h('a', { href: '#/requests' }, 'All requests'))));

    if (d.alerts.length) {
      frag.unshift(h('div', { class: 'card', style: 'margin-bottom:14px;padding:10px 16px;border-color:var(--warn-mark)' },
        d.alerts.map((a) => h('div', { class: 'row' }, h('span', { class: 'badge ' + (a.level === 'critical' ? 'bad' : 'warn') }, a.level), a.message, h('span', { class: 'faint' }, ago(a.ts)))),
        h('a', { href: '#/budgets' }, 'Review alerts')));
    }
    el.replaceChildren(...frag);
    void soft;
  };
  VIEWS.overview.live = true;

  function tile(label, value, sub) {
    return h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value num' }, value), h('div', { class: 'sub' }, sub || ''));
  }
  function deltaText(now, before, suffix) {
    if (!before || before < 10) return 'not enough earlier data';
    const d = (now - before) / before;
    return `${d >= 0 ? '+' : '−'}${Math.abs(Math.round(d * 100))}% ${suffix}`;
  }
  function labelRange(r) { return { '1h': 'hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days' }[r] || r; }

  // Requests ---------------------------------------------------------------------------------
  const reqFilter = { cache: '', q: '', status: '', offset: 0 };
  VIEWS.requests = async function (el, { soft }) {
    if (!soft || !$('#req-table', el)) {
      const search = h('input', { type: 'search', placeholder: 'Search prompts and answers', value: reqFilter.q, style: 'min-width:280px', oninput: debounce((e) => { reqFilter.q = e.target.value; reqFilter.offset = 0; load(); }, 250) });
      const cacheSel = h('select', { onchange: (e) => { reqFilter.cache = e.target.value; reqFilter.offset = 0; load(); } },
        [['', 'All requests'], ['hit', 'Cache hits'], ['semantic', 'Similar-question hits'], ['miss', 'Sent to a model']].map(([v, t]) => h('option', { value: v, selected: reqFilter.cache === v }, t)));
      const statusSel = h('select', { onchange: (e) => { reqFilter.status = e.target.value; reqFilter.offset = 0; load(); } },
        [['', 'Any status'], ['error', 'Errors only']].map(([v, t]) => h('option', { value: v, selected: reqFilter.status === v }, t)));
      el.replaceChildren(h('div', { class: 'filters' }, search, cacheSel, statusSel, h('span', { class: 'faint', id: 'req-count' })), h('div', { class: 'card', id: 'req-table' }), h('div', { class: 'row', style: 'margin-top:10px', id: 'req-pager' }));
    }
    async function load() {
      const qs = new URLSearchParams({ limit: 50, offset: reqFilter.offset, ...Object.fromEntries(Object.entries(reqFilter).filter(([k, v]) => v && k !== 'offset')) });
      const d = await api('/api/requests?' + qs);
      $('#req-count').textContent = `${num(d.total)} requests`;
      const table = d.rows.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Prompt'), h('th', {}, 'Model'), h('th', { class: 'r' }, 'Latency'), h('th', { class: 'r' }, 'Cost'), h('th', { class: 'r' }, 'Saved'))),
        h('tbody', {}, d.rows.map((r) => h('tr', { class: 'click', onclick: () => openRequest(r.id) },
          h('td', { class: 'faint', style: 'white-space:nowrap' }, ago(r.ts)),
          h('td', {}, h('div', { class: 'trunc' }, r.prompt_preview || '(not logged)'), h('div', {}, requestTags(r))),
          h('td', { class: 'model', style: 'white-space:nowrap' }, r.model && r.model !== r.requested_model ? [h('span', { class: 'faint' }, r.requested_model), h('span', { class: 'arrow' }, '→'), r.model] : r.model || r.requested_model),
          h('td', { class: 'r' }, ms(r.latency_ms)),
          h('td', { class: 'r' }, usd(r.cost)),
          h('td', { class: 'r good' }, r.baseline_cost - r.cost > 0 ? usd(r.baseline_cost - r.cost) : ''))))) : empty('No requests match', 'Try a different filter or time.');
      $('#req-table').replaceChildren(table);
      $('#req-pager').replaceChildren(
        h('button', { class: 'small', disabled: reqFilter.offset === 0, onclick: () => { reqFilter.offset = Math.max(0, reqFilter.offset - 50); load(); } }, 'Newer'),
        h('button', { class: 'small', disabled: reqFilter.offset + 50 >= d.total, onclick: () => { reqFilter.offset += 50; load(); } }, 'Older'),
        h('span', { class: 'faint' }, d.total ? `${reqFilter.offset + 1}–${Math.min(d.total, reqFilter.offset + 50)} of ${num(d.total)}` : ''));
    }
    await load();
  };
  VIEWS.requests.live = true;

  // Quality ------------------------------------------------------------------------------------
  VIEWS.quality = async function (el) {
    const d = await api('/api/quality');
    const o = await api('/api/overview?range=' + state.range);
    const sum = d.summary;
    const flags = Object.entries(sum.flags).filter(([k]) => !k.startsWith('opt:'));
    el.replaceChildren(
      h('p', { class: 'muted', style: 'max-width:80ch' }, 'Savings only count if answers stay as good. A sample of routed and cache-served requests is re-asked to the model you requested, and a judge model compares the two answers. Feedback from your app and automatic flags fill in the rest.'),
      h('div', { class: 'headline', style: 'grid-template-columns:1fr' }, h('div', { class: 'tiles' },
        tile('Average score', sum.shadow.avgScore != null ? sum.shadow.avgScore.toFixed(1) + ' / 10' : '–', `${sum.shadow.evaluated} shadow evaluations (30 days)`),
        tile('Rated equivalent', pct(sum.shadow.equivalentRate), 'score 8 or higher'),
        tile('User feedback', `${sum.feedback.up} good · ${sum.feedback.down} bad`, 'POST /v1/recall/feedback'),
        tile('Escalations', num(o.totals.escalated), 'weak small-model answers redone'))),
      h('div', { class: 'grid g2' },
        card('By lever', null, sum.shadow.byKind.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Checked'), h('th', { class: 'r' }, 'Evaluations'), h('th', { class: 'r' }, 'Avg score'))),
          h('tbody', {}, sum.shadow.byKind.map((k) => h('tr', {}, h('td', {}, k.kind === 'routing' ? 'Routed to a cheaper model' : 'Served a similar question from cache'), h('td', { class: 'r' }, k.n), h('td', { class: 'r' }, k.avg.toFixed(1)))))) : empty('No evaluations yet', 'They run on a sample of routed and cache-served requests.'),
        ),
        card('Automatic flags', 'Responses that came back empty, refused or truncated', flags.length ? h('table', {}, h('tbody', {}, flags.map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', { class: 'r' }, v))))) : empty('No flags', 'Nothing came back empty, refused or cut off.'))),
      h('div', { style: 'margin-top:14px' }, card('Latest evaluations', `Evaluation spend so far: ${usd(sum.shadow.cost)}. Change the sample rate in Settings.`, d.evals.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Served'), h('th', {}, 'Reference'), h('th', { class: 'r' }, 'Score'), h('th', {}, 'Judge says'))),
        h('tbody', {}, d.evals.map((e) => h('tr', { class: 'click', onclick: () => openRequest(e.request_id) },
          h('td', { class: 'faint' }, ago(e.ts)), h('td', { class: 'model' }, e.candidate_model), h('td', { class: 'model' }, e.reference_model),
          h('td', { class: 'r ' + (e.score == null ? 'faint' : e.score >= 8 ? 'good' : e.score >= 5 ? 'warn' : 'bad') }, e.score != null ? e.score : e.status),
          h('td', { class: 'muted' }, h('div', { class: 'trunc' }, e.reason || '')))))) : empty('No evaluations yet', 'Set a shadow sample rate above 0 in Settings to start measuring.'))),
    );
  };

  // Cache ----------------------------------------------------------------------------------------
  VIEWS.cache = async function (el) {
    const d = await api('/api/cache');
    const st = d.stats;
    el.replaceChildren(
      h('div', { class: 'headline', style: 'grid-template-columns:1fr' }, h('div', { class: 'tiles' },
        tile('Stored answers', num(st.entries), `${num(st.semantic_entries)} reusable for similar questions`),
        tile('Times reused', num(st.hits), 'since the entries were stored'),
        tile('Size', (st.bytes / 1024 / 1024).toFixed(1) + ' MB', 'response bodies'),
        tile('Similarity engine', d.embedder === 'openai' ? 'OpenAI embeddings' : 'Local matcher', d.embedder === 'openai' ? 'text-embedding-3-small' : 'free, offline'))),
      card('Most reused answers', 'Thumbs-down on any answer retires it', d.top.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Prompt'), h('th', {}, 'Model'), h('th', { class: 'r' }, 'Reused'), h('th', { class: 'r' }, 'Saved'), h('th', {}, ''))),
        h('tbody', {}, d.top.map((c) => h('tr', {},
          h('td', {}, h('div', { class: 'trunc' }, c.prompt || '–'), h('div', { class: 'faint', style: 'font-size:12px' }, `stored ${ago(c.created)}${c.semantic_ok ? ' · matches similar questions' : ' · exact matches only'}`)),
          h('td', { class: 'model' }, c.model), h('td', { class: 'r' }, num(c.hits)), h('td', { class: 'r good' }, usd(c.saved)),
          h('td', { class: 'r' }, h('button', { class: 'small ghost danger', onclick: async () => { await api(`/api/cache/${c.id}/retire`, { method: 'POST' }); toast('Entry retired'); VIEWS.cache(el); } }, 'Retire')))))) : empty('Nothing reused yet', 'Repeated and re-worded questions will show up here.'),
      ),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { onclick: async () => { await api('/api/cache', { method: 'DELETE' }); toast('Expired entries removed'); VIEWS.cache(el); } }, 'Remove expired'),
        h('button', { class: 'danger', onclick: async () => { if (!confirm('Empty the whole response cache?')) return; await api('/api/cache?all=1', { method: 'DELETE' }); toast('Cache emptied'); VIEWS.cache(el); } }, 'Empty cache'),
        h('a', { href: '#/settings' }, 'Cache settings')),
    );
  };

  // Routing ------------------------------------------------------------------------------------------
  VIEWS.routing = async function (el) {
    const d = await api('/api/overview?range=' + state.range);
    const models = await api('/api/models');
    const tiers = models.tiers;
    const byId = Object.fromEntries(models.models.map((m) => [m.id, m]));
    const tierTable = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Tier'), h('th', {}, 'Claude'), h('th', {}, 'OpenAI'))),
      h('tbody', {}, ['small', 'medium', 'large'].map((t) => h('tr', {}, h('td', {}, t),
        ['anthropic', 'openai'].map((p) => { const m = byId[tiers[p][t]] || {}; return h('td', {}, h('div', { class: 'model' }, tiers[p][t]), h('div', { class: 'faint', style: 'font-size:12px' }, m.input != null ? `$${m.input} in · $${m.output} out per 1M` : '')); })))));
    el.replaceChildren(
      h('div', { class: 'grid g2' },
        card('Where requests went', 'Asked-for model → model that answered', d.routes.length ? h('table', {}, h('tbody', {}, d.routes.map((r) => h('tr', {},
          h('td', { class: 'model' }, r.from_model, h('span', { class: 'arrow' }, '→'), r.to_model), h('td', { class: 'r' }, num(r.n)))))) : empty('No routed traffic yet', 'Send requests to see the flow.')),
        card('Why', 'Routing decisions in this period', d.reasons.length ? hbars(d.reasons, { value: (r) => r.n, label: (r) => explainReason(r.reason) }) : empty('Nothing yet', ''))),
      h('div', { class: 'grid g2', style: 'margin-top:14px' },
        card('Model tiers', `List prices as of ${models.asOf}. Change tiers and thresholds in Settings.`, tierTable),
        card('Try a prompt', 'See how Recall would handle it, without sending anything', tester())),
    );
  };
  VIEWS.routing.live = false;

  function tester() {
    const out = h('div', { class: 'explain', style: 'margin-top:10px' });
    const provider = h('select', {}, h('option', { value: 'openai' }, 'OpenAI format'), h('option', { value: 'anthropic' }, 'Anthropic format'));
    const ta = h('textarea', { rows: 4, style: 'width:100%', placeholder: 'e.g. Design a rate limiter for a multi-region API and explain the trade-offs' });
    const run = debounce(async () => {
      if (!ta.value.trim()) return out.replaceChildren();
      const format = provider.value;
      const d = await api('/api/explain', { method: 'POST', body: { format, body: { model: format === 'anthropic' ? 'auto-claude' : 'auto', messages: [{ role: 'user', content: ta.value }] } } });
      out.replaceChildren(h('dl', {},
        h('dt', {}, 'Model'), h('dd', { class: 'model' }, d.route.model),
        h('dt', {}, 'Complexity'), h('dd', {}, d.route.score.toFixed(2), ' ', d.route.signals.map((x) => h('span', { class: 'tag' }, x))),
        h('dt', {}, 'Cache'), h('dd', {}, d.cache.mode === 'semantic' ? 'Can reuse answers to similar questions' : d.cache.mode === 'exact' ? `Exact repeats only (${d.cache.reason})` : `Not cached (${d.cache.reason})`),
        h('dt', {}, 'Estimated cost per tier'), h('dd', {}, d.estimates.map((e) => h('div', { class: 'row', style: 'justify-content:space-between' }, h('span', { class: 'model' }, e.model), h('span', { class: 'num' }, usd(e.usd))))),
      ));
    }, 300);
    ta.addEventListener('input', run);
    provider.addEventListener('change', run);
    return h('div', {}, h('div', { class: 'row', style: 'margin-bottom:8px' }, provider), ta, out);
  }

  // Batches ---------------------------------------------------------------------------------------------
  VIEWS.batches = async function (el) {
    const d = await api('/api/batches');
    el.replaceChildren(
      h('p', { class: 'muted', style: 'max-width:80ch' }, 'Work that can wait (evaluations, back-fills, nightly jobs) goes through the providers\' batch APIs at half price. Queued requests are routed, optimised, de-duplicated and checked against the cache before anything is sent.'),
      h('div', { class: 'row', style: 'margin-bottom:14px' }, h('span', { class: 'badge' }, `${d.queued} queued`), h('span', { class: 'badge' }, `${d.submitted} at providers`),
        h('button', { class: 'small', onclick: async () => { await api('/api/batches/flush', { method: 'POST' }); toast('Queue sent and results checked'); VIEWS.batches(el); } }, 'Send queue now')),
      h('div', { class: 'grid g2' },
        card('Jobs', null, d.jobs.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Job'), h('th', {}, 'Created'), h('th', { class: 'r' }, 'Done'), h('th', { class: 'r' }, 'Cost'), h('th', { class: 'r' }, 'Saved'))),
          h('tbody', {}, d.jobs.map((j) => h('tr', {}, h('td', { class: 'mono' }, j.job_id), h('td', { class: 'faint' }, ago(j.created)), h('td', { class: 'r' }, `${j.finished} / ${j.n}`), h('td', { class: 'r' }, usd(j.cost)), h('td', { class: 'r good' }, usd(j.baseline - j.cost)))))) : empty('No batch jobs yet', h('span', {}, 'POST a list of requests to ', h('code', {}, '/v1/recall/batches'), '.'))),
        card('Provider batches', null, d.batches.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Provider'), h('th', {}, 'Batch id'), h('th', { class: 'r' }, 'Requests'), h('th', {}, 'Status'))),
          h('tbody', {}, d.batches.map((b) => h('tr', {}, h('td', {}, b.provider), h('td', { class: 'mono trunc' }, b.provider_batch_id), h('td', { class: 'r' }, b.count), h('td', {}, h('span', { class: 'badge ' + (b.status === 'completed' ? 'good' : '') }, b.status)))))) : empty('Nothing submitted', 'Batches are sent every 30 seconds by default.'))),
      h('div', { style: 'margin-top:14px' }, card('Queue a job', null, h('div', {}, h('div', { class: 'code-wrap' }, codeBlock(batchExample())))))
    );
  };
  VIEWS.batches.live = true;

  // Budgets & alerts ------------------------------------------------------------------------------------
  VIEWS.budgets = async function (el) {
    const [budgets, alerts] = await Promise.all([api('/api/budgets'), api('/api/alerts')]);
    const f = {
      name: h('input', { placeholder: 'e.g. Production monthly' }),
      scope: h('select', {}, [['global', 'All traffic'], ['key', 'One API key'], ['project', 'One project']].map(([v, t]) => h('option', { value: v }, t))),
      scope_id: h('input', { placeholder: 'key id or project name' }),
      period: h('select', {}, h('option', { value: 'month' }, 'Per month'), h('option', { value: 'day' }, 'Per day')),
      limit_usd: h('input', { type: 'number', min: '0.01', step: '0.01', placeholder: '100' }),
      action: h('select', {}, [['alert', 'Alert only'], ['downgrade', 'Switch to the smallest models'], ['block', 'Block requests']].map(([v, t]) => h('option', { value: v }, t))),
    };
    const form = h('form', { class: 'grid g3', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('/api/budgets', { method: 'POST', body: { name: f.name.value || undefined, scope: f.scope.value, scope_id: f.scope.value === 'global' ? null : f.scope_id.value, period: f.period.value, limit_usd: Number(f.limit_usd.value), action: f.action.value } });
        toast('Budget added'); VIEWS.budgets(el);
      } catch (err) { toast(err.message); }
    } },
      h('label', { class: 'field' }, h('span', {}, 'Name'), f.name),
      h('label', { class: 'field' }, h('span', {}, 'Applies to'), f.scope),
      h('label', { class: 'field' }, h('span', {}, 'Key or project'), f.scope_id),
      h('label', { class: 'field' }, h('span', {}, 'Period'), f.period),
      h('label', { class: 'field' }, h('span', {}, 'Limit (USD)'), f.limit_usd),
      h('label', { class: 'field' }, h('span', {}, 'When it runs out'), f.action),
      h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Add budget')));
    el.replaceChildren(
      card('Budgets', 'You get a warning at 80% of each budget and another when it runs out', h('div', {},
        budgets.length ? h('table', { style: 'margin-bottom:16px' }, h('thead', {}, h('tr', {}, h('th', {}, 'Budget'), h('th', {}, 'Applies to'), h('th', {}, 'Used'), h('th', { class: 'r' }, 'Spent'), h('th', { class: 'r' }, 'Limit'), h('th', {}, 'Then'), h('th', {}, ''))),
          h('tbody', {}, budgets.map((b) => {
            const p = b.spent / b.limit_usd;
            return h('tr', {}, h('td', {}, b.name), h('td', { class: 'mono' }, b.scope === 'global' ? 'all traffic' : `${b.scope}: ${b.scope_id}`),
              h('td', { style: 'width:180px' }, h('div', { class: 'bars' }, h('div', { class: 'track', title: pct(p) }, h('div', { class: 'fill', style: `width:${Math.min(100, p * 100)}%;background:${p >= 1 ? 'var(--bad-mark)' : p >= b.alert_pct ? 'var(--warn-mark)' : 'var(--good-mark)'}` }))), h('div', { class: 'faint', style: 'font-size:12px' }, `${pct(p)} this ${b.period}`)),
              h('td', { class: 'r' }, usd(b.spent)), h('td', { class: 'r' }, usd(b.limit_usd)), h('td', {}, { alert: 'alert', downgrade: 'smallest models', block: 'block' }[b.action]),
              h('td', { class: 'r' }, h('button', { class: 'small ghost danger', onclick: async () => { await api('/api/budgets/' + b.id, { method: 'DELETE' }); VIEWS.budgets(el); } }, 'Remove')));
          }))) : h('p', { class: 'muted' }, 'No budgets yet.'),
        form)),
      h('div', { style: 'margin-top:14px' }, card('Alerts', 'Also posted to your webhook (Slack, Discord or any URL) when one is set in Settings', alerts.length ? h('div', {},
        h('table', {}, h('tbody', {}, alerts.map((a) => h('tr', { style: a.acknowledged ? 'opacity:.55' : '' },
          h('td', { style: 'width:90px' }, h('span', { class: 'badge ' + (a.level === 'critical' ? 'bad' : a.level === 'warn' ? 'warn' : '') }, a.level)),
          h('td', {}, a.message), h('td', { class: 'faint', style: 'white-space:nowrap' }, when(a.ts)),
          h('td', { class: 'r' }, a.acknowledged ? '' : h('button', { class: 'small ghost', onclick: async () => { await api(`/api/alerts/${a.id}/ack`, { method: 'POST' }); VIEWS.budgets(el); refreshAlertPill(); } }, 'Dismiss')))))),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'small', onclick: async () => { await api('/api/alerts/ack', { method: 'POST' }); VIEWS.budgets(el); refreshAlertPill(); } }, 'Dismiss all'))) : empty('No alerts', 'Budget warnings and quality problems appear here.'))),
    );
  };

  // API keys --------------------------------------------------------------------------------------------------
  VIEWS.keys = async function (el) {
    const keys = await api('/api/keys');
    const name = h('input', { placeholder: 'e.g. support-bot production' });
    const project = h('input', { placeholder: 'optional project' });
    const reveal = h('div');
    el.replaceChildren(
      h('p', { class: 'muted', style: 'max-width:80ch' }, 'Give each app its own key so spend, budgets and the dashboard can tell them apart. Apps use the gateway\'s provider keys. An app may also send its own Anthropic or OpenAI key instead; it is used for that request only and never stored.'),
      card('Create a key', null, h('div', {}, h('form', { class: 'row', onsubmit: async (e) => {
        e.preventDefault();
        const k = await api('/api/keys', { method: 'POST', body: { name: name.value, project: project.value || null } });
        reveal.replaceChildren(h('div', { class: 'note' }, h('b', {}, `Key "${k.name}" created. Copy it now; it is not shown again.`), h('div', { class: 'secret' }, k.secret), h('button', { class: 'small', type: 'button', onclick: () => copy(k.secret) }, 'Copy')));
        name.value = ''; project.value = '';
        const list = await api('/api/keys'); $('#keys-table').replaceChildren(keyTable(list, el));
      } }, name, project, h('button', { class: 'primary', type: 'submit' }, 'Create key')), reveal)),
      h('div', { style: 'margin-top:14px' }, card('Keys', keys.length ? null : 'No keys yet: requests from this machine are accepted without one', h('div', { id: 'keys-table' }, keyTable(keys, el)))),
    );
  };
  function keyTable(keys, el) {
    if (!keys.length) return empty('No keys', 'Create one above. Once a key exists, every request needs a key.');
    return h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Key'), h('th', {}, 'Project'), h('th', {}, 'Created'), h('th', {}, 'Last used'), h('th', {}, ''))),
      h('tbody', {}, keys.map((k) => h('tr', { style: k.revoked ? 'opacity:.5' : '' }, h('td', {}, k.name), h('td', { class: 'mono' }, k.prefix + '…'), h('td', {}, k.project || ''), h('td', { class: 'faint' }, when(k.created)), h('td', { class: 'faint' }, k.last_used ? ago(k.last_used) : 'never'),
        h('td', { class: 'r' }, k.revoked ? 'revoked' : h('button', { class: 'small ghost danger', onclick: async () => { if (!confirm(`Revoke "${k.name}"? Apps using it will stop working.`)) return; await api('/api/keys/' + k.id, { method: 'DELETE' }); VIEWS.keys(el); } }, 'Revoke'))))));
  }

  // Settings -------------------------------------------------------------------------------------------------------
  VIEWS.settings = async function (el) {
    const d = await api('/api/settings');
    const S = JSON.parse(JSON.stringify(d.settings));
    const bind = (path, type = 'text', attrs = {}) => {
      const keys = path.split('.');
      const get = () => keys.reduce((o, k) => (o == null ? o : o[k]), S);
      const set = (v) => { let o = S; for (const k of keys.slice(0, -1)) o = o[k] = o[k] || {}; o[keys[keys.length - 1]] = v; };
      if (type === 'checkbox') return h('input', { type: 'checkbox', checked: !!get(), onchange: (e) => set(e.target.checked), ...attrs });
      if (type === 'select') return h('select', { onchange: (e) => set(e.target.value) }, attrs.options.map(([v, t]) => h('option', { value: v, selected: get() === v }, t)));
      return h('input', { type, value: get() ?? '', oninput: (e) => set(type === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value || null), ...attrs });
    };
    const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('span', { class: 'faint', style: 'font-size:12px' }, hint) : null);
    const check = (label, input, hint) => h('label', { class: 'check' }, input, h('span', {}, label, hint ? h('small', {}, hint) : null));
    const section = (title, text, ...fields) => h('section', {}, h('div', {}, h('h2', {}, title), h('p', {}, text)), h('div', { class: 'fields' }, fields));
    const tierOpts = (p) => (modelIds[p] || []).map((m) => [m, m]);
    const models = await api('/api/models');
    const modelIds = { anthropic: models.models.filter((m) => m.provider === 'anthropic' && m.tier !== 'embedding').map((m) => m.id), openai: models.models.filter((m) => m.provider === 'openai' && m.tier !== 'embedding').map((m) => m.id) };

    const prov = await api('/api/providers');
    const keyRow = (id, label, placeholder) => {
      const st = prov[id];
      const input = h('input', { type: 'password', placeholder: st.configured ? `Saved: ${st.hint}` : placeholder, autocomplete: 'off', disabled: st.source === 'environment' });
      const status = h('span', { class: 'faint', style: 'font-size:12px' },
        st.source === 'environment' ? `Set by the environment (${st.hint}). Change it there.` : st.source === 'dashboard' ? `Saved here (${st.hint}).` : 'Not set. Apps can still send their own key.');
      const test = h('button', { class: 'ghost small', disabled: !st.configured, onclick: async () => {
        test.disabled = true;
        const r = await api('/api/providers/test', { method: 'POST', body: { provider: id } }).catch((e) => ({ ok: false, message: e.message }));
        status.textContent = r.ok ? `Works: ${r.models} models listed in ${r.ms} ms.` : `Didn't work: ${r.message}`;
        test.disabled = false;
      } }, 'Test');
      const save = h('button', { class: 'small', disabled: st.source === 'environment', onclick: async () => {
        try {
          await api('/api/providers', { method: 'PUT', body: { [id]: input.value.trim() } });
          toast(input.value.trim() ? `${label} key saved` : `${label} key removed`);
          VIEWS.settings(el);
        } catch (e) { toast(e.message); }
      } }, 'Save');
      return h('div', { class: 'field', style: 'grid-column:1/-1' }, h('span', {}, label + ' API key'), h('div', { class: 'row' }, input, save, test), status);
    };

    el.replaceChildren(h('div', { class: 'settings' },
      section('Provider keys', 'The keys the gateway uses for apps that send a gateway key (rk-…). They are stored in the gateway\'s data file; environment variables always take priority. Leave a box empty and save to remove a key.',
        keyRow('anthropic', 'Anthropic', 'sk-ant-…'),
        keyRow('openai', 'OpenAI', 'sk-…')),
      section('Response cache', 'Answer repeated and re-worded questions from stored answers. Questions that need fresh information or ask for a new answer are never cached.',
        check('Cache responses', bind('cache.enabled', 'checkbox')),
        check('Reuse answers for similar questions', bind('cache.semantic', 'checkbox'), 'Off = exact repeats only.'),
        field('Similarity engine', bind('cache.embedder', 'select', { options: [['auto', 'Automatic'], ['openai', 'OpenAI embeddings'], ['local', 'Local matcher (free, offline)']] }), 'Automatic uses OpenAI embeddings when an OpenAI key is set.'),
        field('Keep answers for (hours)', bind('cache.ttlHours', 'number', { min: 1 })),
        field('Match threshold, embeddings', bind('cache.threshold.openai', 'number', { step: 0.01, min: 0.5, max: 1 })),
        field('Match threshold, local matcher', bind('cache.threshold.local', 'number', { step: 0.01, min: 0.5, max: 1 })),
        field('Double-check matches below', bind('cache.verifyBelow', 'number', { step: 0.01, min: 0, max: 1 }), 'A small model confirms the two questions are the same. 1 = always.'),
        field('Skip caching above temperature', bind('cache.maxTemperature', 'number', { step: 0.1, min: 0, max: 2 })),
        field('Who shares answers', bind('cache.scope', 'select', { options: [['shared', 'All apps behind this gateway'], ['key', 'Each API key separately']] }), 'Requests that bring their own provider key always get their own cache.')),
      section('Model routing', 'Send easy prompts to a smaller model. Recall never routes above the model you asked for, never mid-conversation to a cheaper one, and redoes clearly weak answers on the requested model.',
        check('Route requests', bind('routing.enabled', 'checkbox')),
        field('Mode', bind('routing.mode', 'select', { options: [['downgrade', 'Downgrade easy prompts'], ['auto-only', 'Only when model is "auto"']] })),
        field('Medium tier from complexity', bind('routing.thresholds.medium', 'number', { step: 0.01, min: 0, max: 1 })),
        field('Large tier from complexity', bind('routing.thresholds.large', 'number', { step: 0.01, min: 0, max: 1 })),
        check('Escalate weak answers', bind('routing.escalate', 'checkbox'), 'Empty, refused or "I\'m not sure" answers from a small model are redone on the requested model.'),
        check('Keep conversations on one model', bind('routing.sticky', 'checkbox')),
        field('Claude small', bind('routing.tiers.anthropic.small', 'select', { options: tierOpts('anthropic') })),
        field('OpenAI small', bind('routing.tiers.openai.small', 'select', { options: tierOpts('openai') })),
        field('Claude medium', bind('routing.tiers.anthropic.medium', 'select', { options: tierOpts('anthropic') })),
        field('OpenAI medium', bind('routing.tiers.openai.medium', 'select', { options: tierOpts('openai') })),
        field('Claude large', bind('routing.tiers.anthropic.large', 'select', { options: tierOpts('anthropic') })),
        field('OpenAI large', bind('routing.tiers.openai.large', 'select', { options: tierOpts('openai') }))),
      section('Prompt optimisation', 'Send fewer tokens without changing what is asked. Code blocks and assistant messages are never edited.',
        check('Optimise prompts', bind('optimize.enabled', 'checkbox')),
        check('Tidy whitespace', bind('optimize.whitespace', 'checkbox')),
        check('Remove duplicated messages', bind('optimize.dedupe', 'checkbox')),
        check('Trim very long conversations', bind('optimize.trimHistory', 'checkbox'), 'Keeps the first request and the latest turns.'),
        field('Trim above (tokens)', bind('optimize.maxHistoryTokens', 'number', { min: 1000, step: 1000 })),
        field('Always keep the last N turns', bind('optimize.keepLastTurns', 'number', { min: 2 }))),
      section('Provider prompt caching', 'Shape requests so Anthropic and OpenAI bill repeated prompt prefixes at their cache rate.',
        check('Use provider prompt caching', bind('providerCache.enabled', 'checkbox')),
        field('Minimum prompt size (tokens)', bind('providerCache.minTokens', 'number', { min: 256 }))),
      section('Batching', 'How often queued requests are sent to the batch APIs, and how often results are collected.',
        check('Accept batch requests', bind('batch.enabled', 'checkbox')),
        field('Send queue every (seconds)', bind('batch.flushSeconds', 'number', { min: 5 }), 'Applies after a restart.'),
        field('Check results every (seconds)', bind('batch.pollSeconds', 'number', { min: 5 }), 'Applies after a restart.'),
        field('Max requests per batch', bind('batch.maxPerBatch', 'number', { min: 1 }))),
      section('Quality monitoring', 'Re-ask a sample of routed and cache-served requests to the requested model, and have a judge compare the answers. This costs a little; set 0 to turn it off.',
        field('Sample rate', bind('quality.shadowRate', 'number', { step: 0.01, min: 0, max: 1 }), '0.05 = 5% of eligible requests.'),
        field('Claude judge', bind('quality.judge.anthropic', 'select', { options: tierOpts('anthropic') })),
        field('OpenAI judge', bind('quality.judge.openai', 'select', { options: tierOpts('openai') }))),
      section('Alerts', 'Budget warnings and quality alerts are posted here as well as shown in the dashboard.',
        field('Webhook URL', bind('alerts.webhookUrl', 'url', { placeholder: 'https://hooks.slack.com/services/…', style: 'grid-column:1/-1' }))),
      h('div', { class: 'savebar' },
        h('button', { class: 'primary', onclick: async () => { await api('/api/settings', { method: 'PUT', body: S }); toast('Settings saved'); } }, 'Save settings'),
        h('button', { class: 'ghost', onclick: async () => { if (!confirm('Reset every setting to its default?')) return; await api('/api/settings/reset', { method: 'POST' }); toast('Settings reset'); VIEWS.settings(el); } }, 'Reset to defaults'),
        h('span', { class: 'faint' }, d.setup.mock ? 'Running with mock models.' : `Providers: ${[d.setup.anthropic && 'Anthropic', d.setup.openai && 'OpenAI'].filter(Boolean).join(', ') || 'none (clients bring their own key)'}`)),
    ));
  };

  // Playground --------------------------------------------------------------------------------------------------------
  const chat = { format: 'anthropic', model: 'auto-claude', messages: [], stream: true };
  VIEWS.playground = async function (el) {
    const msgs = h('div', { class: 'msgs', 'aria-live': 'polite' });
    const ta = h('textarea', { placeholder: 'Ask anything. Enter to send, Shift+Enter for a new line.' });
    const modelSel = h('select', { onchange: () => { const [f, m] = modelSel.value.split('|'); chat.format = f; chat.model = m; } },
      [['anthropic|auto-claude', 'Claude: Recall picks the model'], ['anthropic|claude-opus-5-5', 'Claude Opus 5.5'], ['anthropic|claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['anthropic|claude-haiku-5-5', 'Claude Haiku 5.5'],
        ['openai|auto', 'ChatGPT: Recall picks the model'], ['openai|gpt-6.2-astra', 'GPT-6.2 Astra'], ['openai|gpt-6.2-sol', 'GPT-6.2 Sol'], ['openai|gpt-6-luna', 'GPT-6 Luna']]
        .map(([v, t]) => h('option', { value: v, selected: v === chat.format + '|' + chat.model }, t)));
    const streamBox = h('input', { type: 'checkbox', checked: chat.stream, onchange: (e) => { chat.stream = e.target.checked; } });
    const totals = h('div', { class: 'muted' });
    const explain = h('div', { class: 'explain' });
    const render = () => {
      msgs.replaceChildren(...(chat.messages.length ? chat.messages.map(msgView) : [empty('Start a conversation', 'Each answer shows which model replied, whether it came from the cache, and what it cost.')]));
      msgs.scrollTop = msgs.scrollHeight;
      const c = chat.messages.reduce((a, m) => a + (m.cost || 0), 0);
      const b = chat.messages.reduce((a, m) => a + (m.baseline || 0), 0);
      totals.replaceChildren(h('div', {}, `This conversation: ${usd(c)}`), h('div', { class: 'good' }, b > c ? `Saved ${usd(b - c)} (${pct((b - c) / b)})` : ''));
    };
    const preview = debounce(async () => {
      if (!ta.value.trim()) return explain.replaceChildren(h('span', { class: 'faint' }, 'Type to see how Recall would route this.'));
      const body = { model: chat.model, messages: [...history(), { role: 'user', content: ta.value }] };
      const d = await api('/api/explain', { method: 'POST', body: { format: chat.format, body } });
      explain.replaceChildren(h('dl', {}, h('dt', {}, 'Would go to'), h('dd', { class: 'model' }, d.route.model), h('dt', {}, 'Complexity'), h('dd', {}, d.route.score.toFixed(2), ' ', d.route.signals.map((x) => h('span', { class: 'tag' }, x))), h('dt', {}, 'Cache'), h('dd', {}, d.cache.mode === 'off' ? `never (${d.cache.reason})` : d.cache.mode === 'semantic' ? 'similar questions' : `exact repeats (${d.cache.reason})`)));
    }, 250);
    const history = () => chat.messages.filter((m) => !m.error).map((m) => ({ role: m.role, content: m.text }));
    const send = async () => {
      const text = ta.value.trim();
      if (!text) return;
      ta.value = '';
      preview();
      const body = { model: chat.model, max_tokens: 2048, stream: chat.stream, messages: [...history(), { role: 'user', content: text }] };
      chat.messages.push({ role: 'user', text });
      const reply = { role: 'assistant', text: '', pending: true };
      chat.messages.push(reply);
      render();
      const t0 = performance.now();
      try {
        const r = await fetch(chat.format === 'anthropic' ? '/v1/messages' : '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...(token() ? { authorization: 'Bearer ' + token() } : {}), 'x-recall-project': 'playground' }, body: JSON.stringify(body) });
        reply.id = r.headers.get('x-recall-request-id');
        reply.model = r.headers.get('x-recall-model');
        reply.cache = r.headers.get('x-recall-cache');
        if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error((e.error && e.error.message) || r.statusText); }
        if (chat.stream) {
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, i); buf = buf.slice(i + 2);
              const line = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!line || line === 'data: [DONE]') continue;
              const ev = JSON.parse(line.slice(6));
              if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') reply.text += ev.delta.text;
              else if (ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content) reply.text += ev.choices[0].delta.content;
              if (!reply.ttft) reply.ttft = performance.now() - t0;
              const node = msgs.lastChild && msgs.lastChild.querySelector('.text');
              if (node) node.textContent = reply.text;
            }
          }
        } else {
          const d = await r.json();
          reply.text = chat.format === 'anthropic' ? (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('') : d.choices[0].message.content;
        }
        reply.latency = performance.now() - t0;
        reply.pending = false;
        // Cost is final once the request is recorded.
        if (reply.id) {
          await new Promise((res) => setTimeout(res, 150));
          const rec = await api('/api/requests/' + reply.id).catch(() => null);
          if (rec) { reply.cost = rec.cost; reply.baseline = rec.baseline_cost; reply.model = rec.model; reply.requested = rec.requested_model; reply.reason = rec.route_reason; }
        }
      } catch (err) {
        reply.pending = false; reply.error = true; reply.text = err.message;
      }
      render();
    };
    function msgView(m) {
      if (m.role === 'user') return h('div', { class: 'msg user' }, h('div', { class: 'who' }, 'you'), h('div', { class: 'text' }, m.text));
      return h('div', { class: 'msg' }, h('div', { class: 'who' }, m.model || chat.model),
        h('div', { class: 'text' + (m.error ? ' bad' : '') }, m.pending && !m.text ? '…' : m.text),
        m.pending || m.error ? null : h('div', { class: 'meta' },
          m.cache && m.cache !== 'miss' ? h('span', { class: 'tag hit' }, m.cache === 'semantic' ? 'from cache: similar question' : 'from cache') : null,
          m.requested && m.model !== m.requested && m.cache === 'miss' ? h('span', { class: 'tag route' }, 'routed') : null,
          h('span', { class: 'tag' }, usd(m.cost)),
          m.baseline > m.cost ? h('span', { class: 'tag good' }, 'saved ' + usd(m.baseline - m.cost)) : null,
          h('span', { class: 'tag' }, ms(m.latency)),
          m.id ? h('button', { class: 'ghost small', onclick: () => openRequest(m.id) }, 'Details') : null));
    }
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    ta.addEventListener('input', preview);
    el.replaceChildren(h('div', { class: 'play' },
      h('div', { class: 'card thread' }, msgs, h('div', { class: 'composer' }, ta, h('div', { class: 'row' }, modelSel, h('label', { class: 'row muted' }, streamBox, 'Stream'), h('span', { class: 'spacer', style: 'flex:1' }), h('button', { class: 'ghost', onclick: () => { chat.messages = []; render(); } }, 'New chat'), h('button', { class: 'primary', onclick: send }, 'Send')))),
      h('div', { class: 'card side-panel' }, h('header', {}, h('h2', {}, 'How Recall handles it')), h('div', { class: 'body' }, explain, h('hr', { style: 'border:0;border-top:1px solid var(--line)' }), totals,
        h('p', { class: 'faint', style: 'font-size:12px' }, 'Uses the gateway\'s own provider keys. Ask the same thing twice, or re-word it, to see the cache answer instantly.')))));
    render();
    preview();
    setTimeout(() => ta.focus(), 50);
  };

  // Connect -------------------------------------------------------------------------------------------------------------
  function codeBlock(text) {
    return h('div', { class: 'code-wrap' }, h('pre', { class: 'block' }, text), h('button', { class: 'small', onclick: () => copy(text) }, 'Copy'));
  }
  function batchExample() {
    return `curl ${location.origin}/v1/recall/batches \\
  -H "Authorization: Bearer $RECALL_KEY" -H "content-type: application/json" \\
  -d '{"webhook": "https://example.com/done", "requests": [
    {"custom_id": "t1", "body": {"model": "gpt-6.2-sol",
      "messages": [{"role": "user", "content": "Tag this ticket: refund not received"}]}},
    {"custom_id": "t2", "format": "anthropic", "body": {"model": "claude-sonnet-5-5", "max_tokens": 200,
      "messages": [{"role": "user", "content": "Tag this ticket: app crashes on login"}]}}
  ]}'

# or add one header to any normal request:
#   x-recall-batch: true   ->  202 Accepted, poll /v1/recall/batches/items/<id>`;
  }
  VIEWS.connect = async function (el) {
    const o = location.origin;
    const snippets = [
      ['OpenAI SDK (Python)', `from openai import OpenAI

client = OpenAI(base_url="${o}/v1", api_key="rk-...")   # gateway key, or your own sk-... key

r = client.chat.completions.create(
    model="gpt-6.2-sol",          # or "auto" to let Recall choose
    messages=[{"role": "user", "content": "Explain idempotency in one paragraph"}],
)
print(r.choices[0].message.content)`],
      ['OpenAI SDK (Node)', `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${o}/v1", apiKey: process.env.RECALL_KEY });
const r = await client.chat.completions.create({
  model: "auto",
  messages: [{ role: "user", content: "Explain idempotency in one paragraph" }],
});`],
      ['Anthropic SDK (Python)', `import anthropic

client = anthropic.Anthropic(base_url="${o}", api_key="rk-...")

msg = client.messages.create(
    model="claude-opus-5-5",      # easy prompts may be served by a smaller Claude
    max_tokens=1024,
    messages=[{"role": "user", "content": "Explain idempotency in one paragraph"}],
)
print(msg.content[0].text)`],
      ['Anthropic SDK (Node)', `import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ baseURL: "${o}", apiKey: process.env.RECALL_KEY });
const msg = await client.messages.create({
  model: "claude-opus-5-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Explain idempotency in one paragraph" }],
});`],
      ['Claude Code', `# Route Claude Code through Recall
export ANTHROPIC_BASE_URL=${o}
export ANTHROPIC_AUTH_TOKEN=rk-...     # a gateway key
claude`],
      ['curl', `curl ${o}/v1/chat/completions \\
  -H "Authorization: Bearer rk-..." -H "content-type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello"}]}' -i
# Response headers show what happened:
#   x-recall-model, x-recall-cache, x-recall-cost-usd, x-recall-saved-usd`],
      ['Chat apps', `Most chat front-ends that accept a custom OpenAI endpoint work as-is:

  Open WebUI, LibreChat, LobeChat, Chatbox, TypingMind, Continue, Cursor ...

  API base URL:  ${o}/v1
  API key:       rk-...   (create one under API keys)
  Model:         auto     (or any model id listed at ${o}/v1/models)`],
      ['Batch', batchExample()],
    ];
    let active = 0;
    const tabs = h('div', { class: 'tabs', role: 'tablist' });
    const panel = h('div');
    const draw = () => {
      tabs.replaceChildren(...snippets.map(([t], i) => h('button', { role: 'tab', 'aria-selected': String(i === active), onclick: () => { active = i; draw(); } }, t)));
      panel.replaceChildren(codeBlock(snippets[active][1]));
    };
    draw();
    el.replaceChildren(h('div', { class: 'grid g-main' },
      card('Point your app at Recall', 'Change the base URL. Nothing else in your code changes.', h('div', {}, tabs, panel)),
      h('div', { class: 'stack' },
        card('Steps', null, h('ol', { class: 'steps' },
          h('li', {}, 'Set ', h('code', {}, 'ANTHROPIC_API_KEY'), ' and/or ', h('code', {}, 'OPENAI_API_KEY'), ' where the gateway runs, or let each app send its own key.'),
          h('li', {}, h('a', { href: '#/keys' }, 'Create a gateway key'), ' for each app.'),
          h('li', {}, 'Swap the base URL in your SDK or tool, as shown here.'),
          h('li', {}, 'Watch the ', h('a', { href: '#/overview' }, 'Overview'), ' for spend, savings and quality.'))),
        card('Using ChatGPT or Claude in the browser?', null, h('div', {},
          h('p', {}, 'Install the Recall browser extension from this repository. On chatgpt.com it catches questions you already asked and takes you to the earlier answer instead of spending a new message on it.'),
          h('p', { class: 'muted' }, 'Its popup can also show this gateway\'s savings: open the extension\'s settings and enter this address.'),
          h('div', { class: 'secret' }, o))),
        card('Per-request controls', null, h('table', {}, h('tbody', {},
          [['x-recall-cache: off', 'skip the response cache'], ['x-recall-route: off', 'use exactly the requested model'], ['x-recall-min-tier: medium', 'never go below this tier'], ['x-recall-optimize: off', 'send the prompt untouched'], ['x-recall-batch: true', 'queue for the batch API (50% off)'], ['x-recall-project: name', 'group spend by project']]
            .map(([k, v]) => h('tr', {}, h('td', { class: 'mono', style: 'white-space:nowrap' }, k), h('td', { class: 'muted' }, v)))))),
      )));
  };

  // ---- login / boot ------------------------------------------------------------------------------------------------------------------
  function renderLogin() {
    const input = h('input', { type: 'password', placeholder: 'RECALL_ADMIN_TOKEN', autocomplete: 'current-password' });
    $('#app').replaceChildren(h('div', { class: 'card login' },
      h('div', { class: 'mark', style: 'padding:0' }, logo(), h('span', {}, 'recall')),
      h('p', { class: 'muted', style: 'margin-top:12px' }, 'This dashboard is protected. Enter the admin token the gateway was started with.'),
      h('form', { onsubmit: (e) => { e.preventDefault(); localStorage.setItem(TOKEN_KEY, input.value.trim()); boot(); } }, input, h('button', { class: 'primary', type: 'submit' }, 'Open dashboard'))));
    setTimeout(() => input.focus(), 30);
  }

  /** First run on a hosted install: pick an admin token and add provider keys. */
  function renderSetup(setup) {
    const suggestion = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('').replace(/(.{6})(?=.)/g, '$1-');
    const code = h('input', { placeholder: 'ABCDE-FGHIJ', autocomplete: 'off', spellcheck: 'false', required: true });
    const tokenIn = h('input', { value: suggestion, autocomplete: 'new-password', spellcheck: 'false', minlength: 12, required: true, class: 'mono' });
    const ant = h('input', { type: 'password', placeholder: setup.providers.anthropic.configured ? 'Set by the environment' : 'sk-ant-… (optional)', disabled: setup.providers.anthropic.source === 'environment', autocomplete: 'off' });
    const oai = h('input', { type: 'password', placeholder: setup.providers.openai.configured ? 'Set by the environment' : 'sk-… (optional)', disabled: setup.providers.openai.source === 'environment', autocomplete: 'off' });
    const err = h('p', { class: 'bad', role: 'alert', style: 'min-height:1.2em;margin:0' });
    const lbl = (text, input, hint) => h('label', { class: 'field' }, h('span', {}, text), input, hint ? h('span', { class: 'faint', style: 'font-size:12px' }, hint) : null);
    $('#app').replaceChildren(h('div', { class: 'card login setup' },
      h('div', { class: 'mark', style: 'padding:0' }, logo(), h('span', {}, 'recall')),
      h('h2', { style: 'margin:14px 0 4px' }, 'Finish setting up'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Two minutes, once. Nothing is sent anywhere except to the providers you add.'),
      h('form', { onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        const r = await fetch('/api/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.value, adminToken: tokenIn.value, anthropicKey: ant.value.trim(), openaiKey: oai.value.trim() }) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { err.textContent = (data.error && data.error.message) || 'Setup failed'; return; }
        localStorage.setItem(TOKEN_KEY, tokenIn.value);
        boot();
      } },
        lbl('Setup code', code, 'Printed in the gateway\'s logs when it started (on Render or Railway: the Logs tab).'),
        lbl('Admin token', tokenIn, 'Your password for this dashboard. Save it somewhere safe; it is also accepted as an API key.'),
        lbl('Anthropic API key', ant),
        lbl('OpenAI API key', oai, 'Add at least one, or let apps send their own provider key with each request.'),
        err,
        h('button', { class: 'primary', type: 'submit' }, 'Save and open the dashboard'))));
    setTimeout(() => code.focus(), 30);
  }

  function debounce(fn, wait) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), wait); };
  }

  async function boot() {
    const theme = localStorage.getItem('recall.theme');
    if (theme) document.documentElement.dataset.theme = theme;
    const r = await fetch('/api/session', { headers: token() ? { authorization: 'Bearer ' + token() } : {} });
    state.session = await r.json();
    if (state.session.setup) return renderSetup(state.session.setup);
    if (!state.session.authorized) return renderLogin();
    renderShell();
    window.addEventListener('hashchange', () => { closeDrawer(); route(); });
    route();
  }

  boot();
})();
