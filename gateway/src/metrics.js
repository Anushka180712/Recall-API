'use strict';
/*
 * Aggregates for the dashboard. All numbers come from the request log, so
 * what the dashboard shows is exactly what was recorded per request.
 */
const { percentile } = require('./util/stats');

const RANGES = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3, '90d': 90 * 86400e3 };

function rangeMs(r) { return RANGES[r] || RANGES['24h']; }

function bucketSize(range) {
  const ms = rangeMs(range);
  if (ms <= RANGES['1h']) return 60e3 * 2;
  if (ms <= RANGES['24h']) return 3600e3;
  if (ms <= RANGES['7d']) return 6 * 3600e3;
  return 86400e3;
}

class Metrics {
  constructor(db) { this.db = db; }

  overview(range = '24h', filter = {}) {
    const now = Date.now();
    const since = now - rangeMs(range);
    const prevSince = since - rangeMs(range);
    const where = ['ts >= ?'];
    const args = [since];
    if (filter.key) { where.push('key_id = ?'); args.push(filter.key); }
    if (filter.project) { where.push('project = ?'); args.push(filter.project); }
    const W = where.join(' AND ');

    const t = this.db.get(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline,
              COALESCE(SUM(save_cache),0) AS save_cache, COALESCE(SUM(save_routing),0) AS save_routing,
              COALESCE(SUM(save_compress),0) AS save_compress, COALESCE(SUM(save_provider_cache),0) AS save_provider_cache,
              COALESCE(SUM(save_batch),0) AS save_batch,
              SUM(CASE WHEN cache IN ('exact','semantic','batch-dedupe') THEN 1 ELSE 0 END) AS cache_hits,
              SUM(CASE WHEN cache = 'semantic' THEN 1 ELSE 0 END) AS semantic_hits,
              SUM(CASE WHEN model != requested_model AND cache = 'miss' THEN 1 ELSE 0 END) AS routed,
              SUM(CASE WHEN escalated = 1 THEN 1 ELSE 0 END) AS escalated,
              SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN batch = 1 THEN 1 ELSE 0 END) AS batched,
              COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens),0) AS input_tokens,
              COALESCE(SUM(output_tokens),0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens,
              COALESCE(SUM(est_original_tokens - est_sent_tokens),0) AS tokens_trimmed
         FROM requests WHERE ${W}`, ...args);
    const prev = this.db.get(`SELECT COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline, COUNT(*) AS requests FROM requests WHERE ts >= ? AND ts < ?`, prevSince, since);

    // Latency: live requests only (batch latency is hours by design).
    const lat = this.db.all(`SELECT latency_ms, ttft_ms, cache FROM requests WHERE ${W} AND batch = 0 AND status = 200 ORDER BY ts DESC LIMIT 20000`, ...args);
    const live = lat.filter((r) => r.cache === 'miss').map((r) => r.latency_ms);
    const cached = lat.filter((r) => r.cache !== 'miss').map((r) => r.latency_ms);
    const ttft = lat.map((r) => r.ttft_ms).filter((x) => x != null);

    const size = bucketSize(range);
    const start = Math.floor(since / size) * size;
    const series = this.db.all(
      `SELECT CAST((ts - ?) / ? AS INTEGER) AS b, COUNT(*) AS requests, COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline,
              SUM(CASE WHEN cache IN ('exact','semantic','batch-dedupe') THEN 1 ELSE 0 END) AS hits,
              SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
         FROM requests WHERE ${W} GROUP BY b ORDER BY b`, start, size, ...args);
    const n = Math.ceil((now - start) / size);
    const buckets = Array.from({ length: n }, (_, i) => ({ t: start + i * size, requests: 0, cost: 0, baseline: 0, hits: 0, errors: 0 }));
    for (const s of series) if (buckets[s.b]) Object.assign(buckets[s.b], { requests: s.requests, cost: s.cost, baseline: s.baseline, hits: s.hits, errors: s.errors });

    const byModel = this.db.all(
      `SELECT model, provider, COUNT(*) AS requests, COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline,
              COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens,
              AVG(CASE WHEN cache = 'miss' AND batch = 0 THEN latency_ms END) AS avg_latency
         FROM requests WHERE ${W} AND model IS NOT NULL GROUP BY model ORDER BY requests DESC`, ...args);
    const routes = this.db.all(
      `SELECT requested_model AS from_model, model AS to_model, COUNT(*) AS n
         FROM requests WHERE ${W} AND cache = 'miss' AND model IS NOT NULL GROUP BY requested_model, model ORDER BY n DESC LIMIT 20`, ...args);
    const reasons = this.db.all(`SELECT route_reason AS reason, COUNT(*) AS n FROM requests WHERE ${W} GROUP BY route_reason ORDER BY n DESC LIMIT 20`, ...args);
    const byKey = this.db.all(
      `SELECT key_id, project, COUNT(*) AS requests, COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline
         FROM requests WHERE ${W} GROUP BY key_id, project ORDER BY cost DESC LIMIT 20`, ...args);

    const saved = t.baseline - t.cost;
    return {
      range, since, now, bucket: size,
      totals: {
        ...t,
        saved,
        savedPct: t.baseline > 0 ? saved / t.baseline : 0,
        cacheHitRate: t.requests ? t.cache_hits / t.requests : 0,
        errorRate: t.requests ? t.errors / t.requests : 0,
      },
      previous: prev,
      latency: {
        p50: percentile(live, 50), p95: percentile(live, 95), p99: percentile(live, 99),
        cachedP50: percentile(cached, 50), ttftP50: percentile(ttft, 50), ttftP95: percentile(ttft, 95),
        histogram: histogram(live),
      },
      series: buckets,
      byModel, routes, reasons, byKey,
    };
  }

  requests({ limit = 50, offset = 0, cache, model, q, status, key } = {}) {
    const where = ['1 = 1'];
    const args = [];
    if (cache === 'hit') where.push("cache IN ('exact','semantic','batch-dedupe')");
    else if (cache) { where.push('cache = ?'); args.push(cache); }
    if (model) { where.push('(model = ? OR requested_model = ?)'); args.push(model, model); }
    if (status === 'error') where.push('status >= 400');
    if (key) { where.push('key_id = ?'); args.push(key); }
    if (q) { where.push('(prompt_preview LIKE ? OR response_preview LIKE ? OR id = ?)'); args.push(`%${q}%`, `%${q}%`, q); }
    const W = where.join(' AND ');
    const rows = this.db.all(`SELECT * FROM requests WHERE ${W} ORDER BY ts DESC LIMIT ? OFFSET ?`, ...args, Math.min(500, Number(limit) || 50), Number(offset) || 0);
    const total = this.db.get(`SELECT COUNT(*) AS n FROM requests WHERE ${W}`, ...args).n;
    return { total, rows: rows.map(parseFlags) };
  }

  request(reqId) {
    const r = this.db.get('SELECT * FROM requests WHERE id = ?', reqId);
    if (!r) return null;
    const evals = this.db.all('SELECT * FROM shadow_evals WHERE request_id = ?', reqId);
    return { ...parseFlags(r), evals };
  }

  topCached(limit = 20) {
    return this.db.all(
      `SELECT id, prompt, model, hits, cost, created, last_hit, semantic_ok, embedder, (hits * cost) AS saved
         FROM cache_entries WHERE disabled = 0 AND hits > 0 ORDER BY hits DESC LIMIT ?`, limit);
  }
}

function parseFlags(r) {
  return { ...r, flags: r.flags ? JSON.parse(r.flags) : [] };
}

function histogram(values) {
  const edges = [100, 250, 500, 1000, 2000, 4000, 8000, 16000, Infinity];
  const counts = edges.map(() => 0);
  for (const v of values) counts[edges.findIndex((e) => v <= e)]++;
  return edges.map((e, i) => ({ le: e === Infinity ? null : e, n: counts[i] }));
}

module.exports = { Metrics, RANGES, rangeMs };
