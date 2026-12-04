'use strict';
/*
 * Batch processing for work that doesn't need an answer right away
 * (evaluations, back-fills, nightly summaries, classification jobs...).
 *
 * Requests are queued, then sent together through the providers' batch APIs
 * (Anthropic Message Batches, OpenAI Batch), which bill 50% of the standard
 * price. Before anything is submitted:
 *   - each request is routed and optimised exactly like a live request;
 *   - requests already answered in the response cache complete immediately;
 *   - identical requests in the queue are sent once and share the answer.
 *
 * Queue a job with POST /v1/recall/batches, or add "x-recall-batch: true" to
 * a normal /v1/chat/completions or /v1/messages call. Poll the job, or pass a
 * webhook URL to be called when it finishes.
 */
const F = require('./formats');
const pricing = require('./pricing');
const router = require('./router');
const compat = require('./compat');
const { optimize } = require('./optimizer');
const { id, sha } = require('./util/hash');

class Batch {
  constructor(gw) {
    this.gw = gw;
    this.timers = [];
    this.busy = false;
  }

  get cfg() { return this.gw.cfg(); }

  start() {
    const b = this.cfg.batch;
    this.timers.push(setInterval(() => this.flush().catch((e) => this.gw.log.warn('batch flush failed:', e.message)), b.flushSeconds * 1000));
    this.timers.push(setInterval(() => this.poll().catch((e) => this.gw.log.warn('batch poll failed:', e.message)), b.pollSeconds * 1000));
    for (const t of this.timers) t.unref && t.unref();
  }

  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  /** Queue one request. Returns the stored item. */
  enqueue({ format, body, auth, jobId = null, webhook = null, metadata = null, customId = null }) {
    if (!body || !Array.isArray(body.messages)) throw Object.assign(new Error('Each request needs a "messages" array.'), { status: 400 });
    if (!body.model) throw Object.assign(new Error('Each request needs a "model" (or "auto").'), { status: 400 });
    const requestedModel = body.model;
    const clean = { ...body };
    delete clean.stream;
    delete clean.stream_options;

    const decision = router.route({ format, body: clean, cfg: this.cfg.routing, headers: {}, available: (p) => this.gw.providers.hasServerKey(p) });
    const provider = decision.provider;
    const opt = optimize(format, clean, this.cfg.optimize);
    const sendBody = compat.fix(provider, decision.model, opt.body).body;
    const itemId = id('bi');
    const item = {
      id: itemId, job_id: jobId, format, provider, requested_model: requestedModel, model: decision.model,
      body: JSON.stringify({ send: sendBody, original: clean, est: [opt.before, opt.after] }),
      status: 'queued', created: Date.now(), key_id: auth.keyId, webhook, metadata: customId ? JSON.stringify({ custom_id: customId, metadata }) : metadata,
    };

    // Already answered? Serve from the response cache right away.
    const scope = this.cfg.cache.scope === 'key' ? 'key:' + auth.keyId : 'shared';
    const { exactKey } = this.gw.cache.keys(format, clean, requestedModel, scope);
    const hit = this.gw.db.get('SELECT * FROM cache_entries WHERE exact_key = ? AND disabled = 0 AND expires > ? LIMIT 1', exactKey, Date.now());
    if (hit) {
      item.status = 'done';
      item.result = hit.response;
      item.completed = Date.now();
      const u = JSON.parse(hit.usage || '{}');
      item.baseline_cost = pricing.cost(pricing.baselineModel(requestedModel, hit.model, this.cfg.routing.tiers), { input: (u.input || 0) + (u.cacheRead || 0), output: u.output || 0 });
      item.cost = 0;
      item.model = hit.model;
      item.dedupe_of = 'cache:' + hit.id;
      this.gw.db.insert('batch_items', item);
      this._recordRequest(item, JSON.parse(hit.response), { cached: true });
      return item;
    }

    // Identical request already waiting? Share its answer.
    const fp = sha({ provider, send: sendBody });
    const twin = this.gw.db.get("SELECT id FROM batch_items WHERE status IN ('queued','submitted') AND dedupe_of = ? LIMIT 1", 'fp:' + fp);
    item.dedupe_of = twin ? 'twin:' + twin.id : 'fp:' + fp;
    if (twin) item.status = 'waiting';
    this.gw.db.insert('batch_items', item);
    return item;
  }

  /** Create a job from many requests. */
  createJob({ requests, format: defaultFormat = 'openai', auth, webhook = null }) {
    if (!Array.isArray(requests) || !requests.length) throw Object.assign(new Error('"requests" must be a non-empty array.'), { status: 400 });
    if (requests.length > 50000) throw Object.assign(new Error('At most 50,000 requests per job.'), { status: 400 });
    const jobId = id('job');
    const items = requests.map((r, i) => {
      const format = r.format || defaultFormat;
      const body = r.body || r.params || r;
      return this.enqueue({ format, body, auth, jobId, webhook, customId: r.custom_id || `req-${i}` });
    });
    if (items.every((i) => i.status === 'done')) this._jobFinished(jobId);
    return this.job(jobId);
  }

  job(jobId) {
    const items = this.gw.db.all('SELECT * FROM batch_items WHERE job_id = ? ORDER BY rowid', jobId);
    if (!items.length) return null;
    const counts = {};
    for (const it of items) counts[it.status] = (counts[it.status] || 0) + 1;
    const done = items.every((i) => i.status === 'done' || i.status === 'failed');
    return {
      id: jobId, object: 'recall.batch_job', status: done ? 'completed' : 'in_progress', counts,
      cost_usd: sum(items, 'cost'), baseline_cost_usd: sum(items, 'baseline_cost'),
      results: items.map((it) => this.item(it.id, it)),
    };
  }

  item(itemId, row) {
    const it = row || this.gw.db.get('SELECT * FROM batch_items WHERE id = ?', itemId);
    if (!it) return null;
    const meta = it.metadata ? safeJson(it.metadata) : null;
    return {
      id: it.id, object: 'recall.batch_item', custom_id: meta && meta.custom_id, status: it.status,
      requested_model: it.requested_model, model: it.model, cost_usd: it.cost, baseline_cost_usd: it.baseline_cost,
      response: it.result ? JSON.parse(it.result) : null, error: it.error || null,
      shared_with: it.dedupe_of && it.dedupe_of.startsWith('twin:') ? it.dedupe_of.slice(5) : undefined,
      from_cache: it.dedupe_of && it.dedupe_of.startsWith('cache:') ? true : undefined,
    };
  }

  /** Submit everything queued, grouped by provider. */
  async flush() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const provider of ['anthropic', 'openai']) {
        if (!this.gw.providers.hasServerKey(provider)) continue;
        const queued = this.gw.db.all("SELECT * FROM batch_items WHERE status = 'queued' AND provider = ? ORDER BY created LIMIT ?", provider, this.cfg.batch.maxPerBatch);
        if (!queued.length) continue;
        const batchId = id('bat');
        const reqs = queued.map((it) => ({ custom_id: it.id, body: JSON.parse(it.body).send }));
        try {
          const sub = await this.gw.providers.submitBatch(provider, reqs);
          this.gw.db.insert('batches', { id: batchId, provider, provider_batch_id: sub.id, input_file_id: sub.inputFileId, status: 'submitted', created: Date.now(), submitted: Date.now(), count: queued.length });
          for (const it of queued) this.gw.db.update('batch_items', it.id, { status: 'submitted', batch_id: batchId });
        } catch (err) {
          this.gw.log.warn(`batch submit to ${provider} failed:`, err.message);
          this.gw.alerts.raise({ kind: 'batch-submit-failed', level: 'warn', message: `Submitting ${queued.length} batched requests to ${provider} failed: ${err.message}`, dedupe: 'batchfail:' + provider + ':' + Math.floor(Date.now() / 3600000) });
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /** Collect results of submitted batches. */
  async poll() {
    const open = this.gw.db.all("SELECT * FROM batches WHERE status = 'submitted'");
    for (const b of open) {
      let r;
      try {
        r = await this.gw.providers.pollBatch(b.provider, b.provider_batch_id);
      } catch (err) {
        this.gw.log.warn('batch poll failed:', err.message);
        continue;
      }
      if (!r.done) continue;
      const byId = new Map(r.results.map((x) => [x.custom_id, x]));
      const items = this.gw.db.all('SELECT * FROM batch_items WHERE batch_id = ?', b.id);
      const jobs = new Set();
      for (const it of items) {
        const res = byId.get(it.id);
        this._complete(it, res);
        if (it.job_id) jobs.add(it.job_id);
        // Twins that waited on this one.
        for (const twin of this.gw.db.all("SELECT * FROM batch_items WHERE dedupe_of = ? AND status = 'waiting'", 'twin:' + it.id)) {
          this._complete(twin, res, { shared: true });
          if (twin.job_id) jobs.add(twin.job_id);
        }
      }
      this.gw.db.update('batches', b.id, { status: r.status === 'ended' || r.status === 'completed' ? 'completed' : r.status, completed: Date.now() });
      for (const j of jobs) if (this.job(j).status === 'completed') this._jobFinished(j);
    }
  }

  _complete(it, res, { shared = false } = {}) {
    if (!res || !res.ok) {
      this.gw.db.update('batch_items', it.id, { status: 'failed', error: (res && res.error) || 'missing from batch results', completed: Date.now() });
      this._notifyItem(it.id);
      return;
    }
    const usage = F.usageOf(it.format, res.response);
    const totalIn = usage.input + usage.cacheRead + usage.cacheWrite;
    const baseModel = pricing.baselineModel(it.requested_model, it.model, this.cfg.routing.tiers);
    const cost = shared ? 0 : pricing.cost(it.model, usage, { batch: true });
    const baseline = pricing.cost(baseModel, { input: totalIn, output: usage.output });
    this.gw.db.update('batch_items', it.id, { status: 'done', result: JSON.stringify(res.response), cost, baseline_cost: baseline, completed: Date.now() });
    if (!shared) {
      const parsed = JSON.parse(it.body);
      const look = this.gw.cache.eligibility(it.format, parsed.original, {}).mode !== 'off'
        ? { mode: 'exact', ...this.gw.cache.keys(it.format, parsed.original, it.requested_model, this.cfg.cache.scope === 'key' ? 'key:' + it.key_id : 'shared') }
        : null;
      if (look) this.gw.cache.store({ format: it.format, body: parsed.original, requestedModel: it.requested_model, model: it.model, response: res.response, usage, cost, look });
    }
    this._recordRequest({ ...it, cost, baseline_cost: baseline }, res.response, { shared });
    this._notifyItem(it.id);
  }

  _recordRequest(it, response, { cached = false, shared = false } = {}) {
    const usage = F.usageOf(it.format, response);
    const parsed = safeJson(it.body) || {};
    const [before, after] = parsed.est || [0, 0];
    const totalIn = usage.input + usage.cacheRead + usage.cacheWrite;
    const baseModel = pricing.baselineModel(it.requested_model, it.model, this.cfg.routing.tiers);
    const fullPrice = pricing.cost(it.model, { input: totalIn, output: usage.output });
    const rec = {
      id: id('req'), ts: Date.now(), key_id: it.key_id, format: it.format, provider: it.provider || pricing.providerOf(it.model),
      requested_model: it.requested_model, model: it.model, batch: 1, status: 200, latency_ms: Date.now() - it.created,
      cache: cached ? 'exact' : shared ? 'batch-dedupe' : 'miss', route_reason: cached ? 'served-from-cache' : 'batch',
      input_tokens: cached || shared ? 0 : usage.input, output_tokens: cached || shared ? 0 : usage.output,
      cache_read_tokens: cached || shared ? 0 : usage.cacheRead,
      est_original_tokens: before, est_sent_tokens: after,
      cost: it.cost || 0, baseline_cost: it.baseline_cost || 0, flags: '[]',
      prompt_preview: F.lastUserText(it.format, parsed.original || { messages: [] }).slice(0, 600),
      response_preview: F.responseText(it.format, response).slice(0, 1200),
    };
    if (cached || shared) rec.save_cache = rec.baseline_cost - rec.cost;
    else {
      rec.save_routing = pricing.cost(baseModel, { input: totalIn, output: usage.output }) - fullPrice;
      rec.save_provider_cache = fullPrice - pricing.cost(it.model, usage);
      rec.save_batch = pricing.cost(it.model, usage) - rec.cost;
      rec.save_compress = pricing.cost(baseModel, { input: Math.max(0, before - after) });
      rec.baseline_cost += rec.save_compress;
    }
    this.gw.db.insert('requests', rec);
    this.gw.events && this.gw.events.emit('request', rec);
  }

  _notifyItem(itemId) {
    const it = this.gw.db.get('SELECT * FROM batch_items WHERE id = ?', itemId);
    if (it && it.webhook && !it.job_id) post(it.webhook, this.item(itemId), this.gw.log);
  }

  _jobFinished(jobId) {
    const job = this.job(jobId);
    const first = this.gw.db.get('SELECT webhook FROM batch_items WHERE job_id = ? AND webhook IS NOT NULL LIMIT 1', jobId);
    if (first && first.webhook) post(first.webhook, job, this.gw.log);
  }

  overview() {
    return {
      queued: this.gw.db.get("SELECT COUNT(*) AS n FROM batch_items WHERE status IN ('queued','waiting')").n,
      submitted: this.gw.db.get("SELECT COUNT(*) AS n FROM batch_items WHERE status = 'submitted'").n,
      batches: this.gw.db.all('SELECT * FROM batches ORDER BY created DESC LIMIT 50'),
      jobs: this.gw.db.all(`SELECT job_id, MIN(created) AS created, COUNT(*) AS n,
          SUM(CASE WHEN status IN ('done','failed') THEN 1 ELSE 0 END) AS finished,
          COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(baseline_cost),0) AS baseline
        FROM batch_items WHERE job_id IS NOT NULL GROUP BY job_id ORDER BY created DESC LIMIT 50`),
    };
  }
}

function post(url, payload, log) {
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    .catch((err) => log.warn && log.warn('batch webhook failed:', err.message));
}
function sum(rows, k) { return rows.reduce((a, r) => a + (r[k] || 0), 0); }
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

module.exports = { Batch };
