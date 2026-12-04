'use strict';
/*
 * The request pipeline. Every chat request, in either format, goes through
 * the same steps:
 *
 *   budget check -> response cache -> route -> optimise prompt
 *     -> model compatibility fixes -> provider prompt caching -> provider call
 *     -> escalate if a small model's answer is clearly weak -> record cost and
 *        savings -> store in cache -> sample for quality evaluation
 *
 * Savings are measured against a baseline: the same request sent as-is to
 * the model the client asked for, at list price. Each lever's share is
 * recorded separately so the dashboard can show where the money was saved.
 */
const F = require('./formats');
const pricing = require('./pricing');
const router = require('./router');
const { optimize } = require('./optimizer');
const compat = require('./compat');
const { id } = require('./util/hash');
const { flagsFor } = require('./quality');

class GatewayError extends Error {
  constructor(status, message, type = 'invalid_request_error') {
    super(message);
    this.status = status;
    this.type = type;
  }
}

function errorBody(format, status, message, type) {
  const t = type || (status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error');
  if (format === 'anthropic') return { type: 'error', error: { type: t, message } };
  return { error: { message, type: t, code: null } };
}

/** Error from a provider SDK -> {status, body} in the client's format. */
function providerError(format, err) {
  const status = err.status || 502;
  const inner = err.error && (err.error.error || err.error);
  const message = (inner && inner.message) || err.message || 'Provider error';
  return { status, body: errorBody(format, status, message, inner && inner.type) };
}

function sse(res, frame) {
  if (frame.event) res.write(`event: ${frame.event}\n`);
  res.write(`data: ${typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data)}\n\n`);
}

class Pipeline {
  constructor(gw) {
    this.gw = gw; // { db, cfg(), providers, cache, providerCache, budgets, quality, batch, alerts, sticky, log }
  }

  get cfg() { return this.gw.cfg(); }

  /**
   * Handle one chat request.
   * @param {'openai'|'anthropic'} format
   * @param {object} body parsed JSON body
   * @param {{headers: object, auth: object, res: import('http').ServerResponse}} ctx
   */
  async handle(format, body, ctx) {
    const started = Date.now();
    const { headers, auth, res } = ctx;
    if (!body || !Array.isArray(body.messages) || !body.messages.length) {
      return this._json(res, format, 400, errorBody(format, 400, '"messages" must be a non-empty array.'));
    }
    if (!body.model) return this._json(res, format, 400, errorBody(format, 400, '"model" is required. Use a model id, or "auto" to let Recall choose.'));

    const requestedModel = body.model;
    const stream = !!body.stream;
    const rec = {
      id: id('req'), ts: started, key_id: auth.keyId, project: auth.project, format,
      requested_model: requestedModel, stream: stream ? 1 : 0, cache: 'miss', flags: [],
    };
    const logBodies = this.cfg.logBodies !== false;
    if (logBodies) rec.prompt_preview = F.lastUserText(format, body).slice(0, 600);

    // 1. Budget.
    const budget = this.gw.budgets.check(auth);
    if (budget.action === 'block') {
      return this._finish(res, format, 429, errorBody(format, 429, `Budget "${budget.budget.name}" is used up ($${budget.budget.spent.toFixed(2)} of $${budget.budget.limit_usd.toFixed(2)}). Requests are blocked until it resets.`, 'rate_limit_error'), rec, started);
    }

    // 2. Deferred (batch) requests.
    const wantsBatch = /^(1|true|yes)$/i.test(String(headers['x-recall-batch'] || ''));
    if (wantsBatch) {
      if (stream) return this._json(res, format, 400, errorBody(format, 400, 'Batched requests cannot stream.'));
      if (auth.providerKey) return this._json(res, format, 400, errorBody(format, 400, 'Batching needs a gateway key: the gateway submits batches with its own provider keys.'));
      const item = this.gw.batch.enqueue({ format, body, auth, webhook: headers['x-recall-webhook'] || null, metadata: headers['x-recall-metadata'] || null });
      res.writeHead(202, { 'content-type': 'application/json', 'x-recall-batch-item': item.id });
      return res.end(JSON.stringify({ id: item.id, object: 'recall.batch_item', status: item.status, poll: `/v1/recall/batches/items/${item.id}`, estimated_saving: '50% of standard price' }));
    }

    // 3. Response cache.
    const providerGuess = pricing.providerOf(requestedModel) || (format === 'anthropic' ? 'anthropic' : 'openai');
    if (auth.providerKey && pricing.providerOf(requestedModel) && auth.providerKeyFor !== providerGuess) {
      return this._finish(res, format, 400, errorBody(format, 400, `This request is for a ${providerGuess} model but the key you sent is for ${auth.providerKeyFor}.`), rec, started);
    }
    const scope = auth.providerKey || this.cfg.cache.scope === 'key' ? 'key:' + auth.keyId : 'shared';
    const look = await this.gw.cache.lookup(format, body, requestedModel, headers, {
      scope,
      verify: this.gw.providers.hasServerKey(providerGuess) || auth.providerKey ? this.gw.quality.verifier(providerGuess, auth.providerKey) : null,
    });
    rec.cache_score = look.score ?? null;
    if (look.hit) return this._serveCached({ format, body, look, rec, res, started, stream });
    rec.cost_overhead = look.cost || 0;

    // 4. Route.
    const sticky = this.gw.sticky;
    const decision = router.route({
      format, body, cfg: this.cfg.routing, headers,
      available: (p) => this.gw.providers.hasServerKey(p) || auth.providerKeyFor === p,
      sticky,
    });
    if (budget.action === 'downgrade') {
      const tiers = this.cfg.routing.tiers[decision.provider];
      decision.model = tiers.small;
      decision.reason = 'budget-downgrade';
      decision.routed = decision.model !== requestedModel;
    }
    const provider = decision.provider;
    if (auth.providerKey && auth.providerKeyFor !== provider) {
      return this._finish(res, format, 400, errorBody(format, 400, `This request needs a ${provider} model but the key you sent is for ${auth.providerKeyFor}.`), rec, started);
    }
    Object.assign(rec, { provider, model: decision.model, route_reason: decision.reason, complexity: decision.score });

    // 5. Optimise and fix up the request for the chosen model.
    const opt = optimize(format, body, headers['x-recall-optimize'] === 'off' ? { enabled: false } : this.cfg.optimize);
    rec.est_original_tokens = opt.before;
    rec.est_sent_tokens = opt.after;
    let sendBody = compat.fix(provider, decision.model, opt.body).body;
    const pc = this.gw.providerCache.apply(provider, format, sendBody);
    sendBody = pc.body;
    rec.actions = [...opt.actions, pc.action].filter(Boolean);

    const callOpts = { apiKey: auth.providerKey, headers: passHeaders(headers, provider) };

    if (stream) return this._stream({ format, provider, sendBody, callOpts, rec, res, started, look, body, decision, opt });

    // 6. Call, with one retry without a parameter the model rejects.
    let resp;
    try {
      resp = await this._call(provider, sendBody, callOpts);
    } catch (err) {
      const pe = providerError(format, err);
      rec.error = pe.body.error ? pe.body.error.message : String(err.message);
      return this._finish(res, format, pe.status, pe.body, rec, started);
    }

    // 7. Escalate clearly weak answers from a downgraded model.
    let wasted = 0;
    if (decision.routed && this.cfg.routing.escalate) {
      const why = router.needsEscalation(format, resp);
      if (why) {
        wasted = pricing.cost(decision.model, F.usageOf(format, resp));
        const target = pricing.lookup(requestedModel) ? requestedModel : this.cfg.routing.tiers[provider].large;
        const escBody = compat.fix(provider, target, opt.body).body;
        try {
          resp = await this._call(provider, this.gw.providerCache.apply(provider, format, escBody).body, callOpts);
          rec.escalated = 1;
          rec.model = target;
          rec.route_reason = `escalated:${why}`;
        } catch (err) {
          const pe = providerError(format, err);
          rec.error = pe.body.error ? pe.body.error.message : String(err.message);
          return this._finish(res, format, pe.status, pe.body, rec, started);
        }
      }
    }

    this._account(rec, format, resp, { requestedModel, opt, wasted, overhead: look.cost || 0 });
    rec.flags = flagsFor(format, resp, { escalated: rec.escalated });
    if (logBodies) rec.response_preview = F.responseText(format, resp).slice(0, 1200);
    rec.cache_entry = this.gw.cache.store({ format, body, requestedModel, model: rec.model, response: resp, usage: F.usageOf(format, resp), cost: rec.cost, look, ttlHours: Number(headers['x-recall-cache-ttl-hours']) || undefined });
    this._headers(res, rec);
    this._finish(res, format, 200, resp, rec, started);
    this.gw.quality.maybeShadow(rec, { format, body, servedResponse: resp, provider, apiKey: auth.providerKey });
  }

  async _call(provider, body, opts) {
    try {
      return await this.gw.providers.chat(provider, body, opts);
    } catch (err) {
      const param = compat.droppableFromError(err, body);
      if (!param) throw err;
      const next = { ...body };
      delete next[param];
      return this.gw.providers.chat(provider, next, opts);
    }
  }

  /** Fill in usage, cost, baseline and the per-lever savings. */
  _account(rec, format, resp, { requestedModel, opt, wasted = 0, overhead = 0, batch = false }) {
    const u = F.usageOf(format, resp);
    const totalIn = u.input + u.cacheRead + u.cacheWrite;
    const baseModel = pricing.baselineModel(requestedModel, rec.model, this.cfg.routing.tiers);
    const callCost = pricing.cost(rec.model, u, { batch });
    const fullPriceCall = pricing.cost(rec.model, { input: totalIn, output: u.output });
    const savedTokens = Math.max(0, (opt ? opt.before - opt.after : 0));
    const baseline = pricing.cost(baseModel, { input: totalIn + savedTokens, output: u.output });

    rec.input_tokens = u.input;
    rec.output_tokens = u.output;
    rec.cache_read_tokens = u.cacheRead;
    rec.cache_write_tokens = u.cacheWrite;
    rec.cost = callCost + wasted + overhead;
    rec.baseline_cost = baseline;
    rec.save_compress = pricing.cost(baseModel, { input: savedTokens });
    rec.save_routing = pricing.cost(baseModel, { input: totalIn, output: u.output }) - fullPriceCall - wasted;
    rec.save_provider_cache = fullPriceCall - pricing.cost(rec.model, u);
    rec.save_batch = batch ? pricing.cost(rec.model, u) - callCost : 0;
    // A cache miss still paid for the lookup (embedding / verifier).
    rec.save_cache = -overhead;
  }

  _serveCached({ format, body, look, rec, res, started, stream }) {
    const entry = look.entry;
    this.gw.cache.markHit(entry);
    const original = JSON.parse(entry.response);
    const usage = JSON.parse(entry.usage || '{}');
    const resp = F.zeroUsage(format, {
      ...original,
      id: format === 'anthropic' ? 'msg_recall_' + rec.id.slice(4) : 'chatcmpl-recall-' + rec.id.slice(4),
      ...(format === 'openai' ? { created: Math.floor(Date.now() / 1000) } : {}),
    });
    const baseModel = pricing.baselineModel(rec.requested_model, entry.model, this.cfg.routing.tiers);
    const totalIn = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
    Object.assign(rec, {
      provider: pricing.providerOf(entry.model), model: entry.model, cache: look.kind, cache_score: look.score,
      route_reason: 'served-from-cache', cache_entry: entry.id,
      cost: look.cost || 0,
      baseline_cost: pricing.cost(baseModel, { input: totalIn, output: usage.output || 0 }),
      est_original_tokens: F.estimateInput(format, body), est_sent_tokens: 0,
    });
    rec.save_cache = rec.baseline_cost - rec.cost;
    if (this.cfg.logBodies !== false) rec.response_preview = F.responseText(format, resp).slice(0, 1200);
    this._headers(res, rec);
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      rec.ttft_ms = Date.now() - started;
      const includeUsage = !!(body.stream_options && body.stream_options.include_usage);
      for (const frame of F.toStreamEvents(format, resp, { includeUsage })) sse(res, frame);
      res.end();
      rec.status = 200;
      rec.latency_ms = Date.now() - started;
      this._record(rec);
      return;
    }
    rec.ttft_ms = Date.now() - started;
    this._finish(res, format, 200, resp, rec, started);
    this.gw.quality.maybeShadow(rec, { format, body, servedResponse: resp, provider: rec.provider, apiKey: null });
  }

  async _stream({ format, provider, sendBody, callOpts, rec, res, started, look, body, opt }) {
    let iter;
    try {
      iter = await this._call(provider, sendBody, { ...callOpts, stream: true });
    } catch (err) {
      const pe = providerError(format, err);
      rec.error = pe.body.error ? pe.body.error.message : String(err.message);
      return this._finish(res, format, pe.status, pe.body, rec, started);
    }
    this._headers(res, rec);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const acc = new F.StreamAccumulator(format);
    const clientWantsUsage = !!(body.stream_options && body.stream_options.include_usage);
    let aborted = false;
    res.on('close', () => { if (!res.writableFinished) aborted = true; });
    try {
      for await (const evt of iter) {
        acc.push(evt);
        if (aborted) { if (iter.controller) iter.controller.abort(); break; }
        if (format === 'anthropic') sse(res, { event: evt.type, data: evt });
        else {
          if (!clientWantsUsage && (!evt.choices || !evt.choices.length) && evt.usage) continue;
          sse(res, { data: clientWantsUsage ? evt : { ...evt, usage: undefined } });
        }
      }
      if (format === 'openai' && !aborted) sse(res, { data: '[DONE]' });
    } catch (err) {
      rec.error = String(err.message || err);
      const pe = providerError(format, err);
      if (format === 'anthropic') sse(res, { event: 'error', data: pe.body });
      else sse(res, { data: pe.body });
    }
    res.end();
    const resp = acc.result();
    rec.status = rec.error ? 502 : aborted ? 499 : 200;
    rec.latency_ms = Date.now() - started;
    rec.ttft_ms = acc.firstTokenAt ? acc.firstTokenAt - started : null;
    if (resp) {
      this._account(rec, format, resp, { requestedModel: rec.requested_model, opt, overhead: look.cost || 0 });
      rec.flags = flagsFor(format, resp, {});
      if (this.cfg.logBodies !== false) rec.response_preview = F.responseText(format, resp).slice(0, 1200);
      if (!rec.error && !aborted) {
        rec.cache_entry = this.gw.cache.store({ format, body, requestedModel: rec.requested_model, model: rec.model, response: resp, usage: F.usageOf(format, resp), cost: rec.cost, look });
      }
    }
    this._record(rec);
    if (resp && !rec.error) this.gw.quality.maybeShadow(rec, { format, body, servedResponse: resp, provider, apiKey: callOpts.apiKey });
  }

  _headers(res, rec) {
    if (res.headersSent) return;
    res.setHeader('x-recall-request-id', rec.id);
    if (rec.model) res.setHeader('x-recall-model', rec.model);
    res.setHeader('x-recall-cache', rec.cache);
    if (rec.route_reason) res.setHeader('x-recall-route', rec.route_reason);
    if (rec.cost !== undefined) res.setHeader('x-recall-cost-usd', rec.cost.toFixed(6));
    if (rec.baseline_cost !== undefined && rec.cost !== undefined) res.setHeader('x-recall-saved-usd', Math.max(0, rec.baseline_cost - rec.cost).toFixed(6));
  }

  _json(res, format, status, body) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  _finish(res, format, status, body, rec, started) {
    rec.status = status;
    rec.latency_ms = Date.now() - started;
    if (rec.ttft_ms == null && status === 200) rec.ttft_ms = rec.latency_ms;
    this._json(res, format, status, body);
    this._record(rec);
  }

  _record(rec) {
    const row = { ...rec };
    delete row.actions;
    delete row.cost_overhead;
    row.flags = JSON.stringify(rec.flags || []);
    if (rec.actions && rec.actions.length) row.flags = JSON.stringify([...(rec.flags || []), ...rec.actions.map((a) => 'opt:' + a)]);
    try {
      this.gw.db.insert('requests', row);
    } catch (err) {
      this.gw.log.error && this.gw.log.error('failed to record request:', err.message);
    }
    this.gw.budgets.afterRequest({ keyId: rec.key_id, project: rec.project });
    this.gw.events && this.gw.events.emit('request', row);
  }
}

/** Headers a client may set that should reach the provider. */
function passHeaders(headers, provider) {
  const out = {};
  if (provider === 'anthropic' && headers['anthropic-beta']) out['anthropic-beta'] = headers['anthropic-beta'];
  if (provider === 'openai' && headers['openai-organization']) out['OpenAI-Organization'] = headers['openai-organization'];
  if (provider === 'openai' && headers['openai-project']) out['OpenAI-Project'] = headers['openai-project'];
  return out;
}

module.exports = { Pipeline, GatewayError, errorBody, providerError };
