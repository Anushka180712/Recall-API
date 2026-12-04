/*
 * Optional link to a Recall gateway (the API cost-saving proxy in /gateway).
 * The popup shows the gateway's savings for your key. Nothing is sent
 * anywhere unless you enter a gateway address yourself.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RecallDefine('gateway', [], factory);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** Accepts "localhost:8787", "http://host:8787/", "https://x.example/v1"; returns an origin-ish base URL or null. */
  function normalizeUrl(input) {
    let s = String(input || '').trim();
    if (!s) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) return null;
    if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(s) ? 'http://' : 'https://') + s;
    let u;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    const path = u.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
    return u.origin + path;
  }

  function money(v) {
    if (!Number.isFinite(v)) return '$0';
    if (v === 0) return '$0';
    if (Math.abs(v) < 0.01) return '$' + v.toFixed(4);
    return '$' + v.toFixed(2);
  }

  /** Values for the popup line, from GET /v1/recall/usage. */
  function summarize(u) {
    if (!u || typeof u !== 'object') return null;
    return {
      saved: money(u.saved || 0),
      pct: Math.round((u.savedPct || 0) * 100) + '%',
      requests: Number(u.requests || 0).toLocaleString(),
      spent: money(u.cost || 0),
      hitRate: Math.round((u.cacheHitRate || 0) * 100) + '%',
    };
  }

  async function fetchUsage(base, key, fetchImpl = globalThis.fetch) {
    const headers = key ? { authorization: 'Bearer ' + key } : {};
    const r = await fetchImpl(base + '/v1/recall/usage?range=24h', { headers });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  return { normalizeUrl, summarize, fetchUsage, money };
});
