'use strict';
/*
 * HTTP server: the provider-compatible API (/v1/...), the dashboard's admin
 * API (/api/...) and the dashboard itself (/).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const configMod = require('./config');
const pricing = require('./pricing');
const { open } = require('./db');
const { Providers } = require('./providers');
const { Setup } = require('./setup');
const { ResponseCache } = require('./cache');
const { LocalEmbedder, OpenAIEmbedder } = require('./embed');
const { ProviderCache } = require('./providerCache');
const { Budgets } = require('./budgets');
const { Alerts } = require('./alerts');
const { Auth, isLoopback } = require('./auth');
const { Quality } = require('./quality');
const { Batch } = require('./batch');
const { Metrics } = require('./metrics');
const { Pipeline, errorBody } = require('./pipeline');
const router = require('./router');
const { optimize } = require('./optimizer');
const F = require('./formats');
const { adminRoutes } = require('./api');

const PUBLIC = path.join(__dirname, '..', 'public');
const MAX_BODY = 32 * 1024 * 1024;
const VERSION = require('../package.json').version;

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

/**
 * Build a gateway. Nothing listens until you call `listen()`.
 * @param {object} [opts] overrides merged over the loaded config
 */
function createGateway(opts = {}) {
  const base = configMod.load({ overrides: opts.config || {}, env: opts.env || process.env, file: opts.configFile });
  const db = open(base.dataDir);
  const log = opts.log || { info: console.log, warn: console.warn, error: console.error };
  const setup = new Setup(db, () => base, () => {
    current = setup.apply(configMod.applyOverrides(base, db.getSetting('overrides', {})));
  });
  let current = setup.apply(configMod.applyOverrides(base, db.getSetting('overrides', {})));
  pricing.setOverrides(current.pricing);

  const gw = {
    db, log, version: VERSION,
    events: new EventEmitter(),
    cfg: () => current,
    baseConfig: base,
    saveSettings(patch) {
      const saved = configMod.merge(db.getSetting('overrides', {}), patch);
      db.setSetting('overrides', saved);
      current = setup.apply(configMod.applyOverrides(base, saved));
      return current;
    },
    resetSettings() {
      db.setSetting('overrides', {});
      current = setup.apply(configMod.applyOverrides(base, {}));
      return current;
    },
    setup,
  };
  gw.events.setMaxListeners(100);
  gw.providers = new Providers(gw.cfg);
  const local = new LocalEmbedder();
  let openaiEmb = null;
  gw.embedder = () => {
    const choice = current.cache.embedder;
    const client = gw.providers.embeddingClient();
    if (choice === 'local' || !client) return local;
    if (!openaiEmb || openaiEmb.client !== client) openaiEmb = new OpenAIEmbedder(client);
    return openaiEmb;
  };
  gw.cache = new ResponseCache(db, () => current.cache, gw.embedder);
  gw.providerCache = new ProviderCache(() => current.providerCache);
  gw.alerts = new Alerts(db, gw.cfg, log);
  gw.budgets = new Budgets(db, gw.alerts);
  gw.auth = new Auth(db, gw.cfg);
  gw.auth.setup = setup;
  gw.quality = new Quality({ db, cfg: () => current.quality, providers: gw.providers, log, cache: gw.cache, tiers: () => current.routing.tiers });
  gw.metrics = new Metrics(db);
  gw.sticky = {
    get: (k) => { const r = db.get('SELECT model FROM sticky_routes WHERE conv = ?', k); return r && r.model; },
    set: (k, m) => db.run('INSERT INTO sticky_routes (conv, model, ts) VALUES (?, ?, ?) ON CONFLICT(conv) DO UPDATE SET model = excluded.model, ts = excluded.ts', k, m, Date.now()),
  };
  gw.batch = new Batch(gw);
  gw.pipeline = new Pipeline(gw);

  const admin = adminRoutes(gw);

  const server = http.createServer((req, res) => {
    handle(gw, admin, req, res).catch((err) => {
      log.error('unhandled error:', err);
      if (!res.headersSent) {
        res.writeHead(err.status || 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.status ? err.message : 'Internal error', type: 'api_error' } }));
      } else res.end();
    });
  });
  server.keepAliveTimeout = 65000;
  server.requestTimeout = 0; // long generations and streams

  gw.server = server;
  gw.listen = (port = current.port, host = current.host) =>
    new Promise((resolve) => {
      server.listen(port, host, () => {
        gw.batch.start();
        resolve(server.address());
      });
    });
  gw.close = () =>
    new Promise((resolve) => {
      gw.batch.stop();
      server.close(() => { db.close(); resolve(); });
      server.closeAllConnections && server.closeAllConnections();
    });
  return gw;
}

function cors(req, res) {
  res.setHeader('access-control-allow-origin', req.headers.origin || '*');
  res.setHeader('vary', 'origin');
  res.setHeader('access-control-allow-headers', 'authorization, x-api-key, content-type, anthropic-version, anthropic-beta, anthropic-dangerous-direct-browser-access, openai-organization, openai-project, x-stainless-arch, x-stainless-lang, x-stainless-os, x-stainless-package-version, x-stainless-retry-count, x-stainless-runtime, x-stainless-runtime-version, x-stainless-timeout, x-recall-batch, x-recall-cache, x-recall-route, x-recall-min-tier, x-recall-optimize, x-recall-project, x-recall-webhook, x-recall-cache-ttl-hours, cache-control');
  res.setHeader('access-control-expose-headers', 'x-recall-request-id, x-recall-model, x-recall-cache, x-recall-route, x-recall-cost-usd, x-recall-saved-usd');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Body is not valid JSON'), { status: 400 });
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handle(gw, admin, req, res) {
  const url = new URL(req.url, 'http://local');
  let p = url.pathname.replace(/\/+$/, '') || '/';
  // Accept both /v1/... and SDK base URLs that already include /v1.
  p = p.replace(/^\/v1\/v1\//, '/v1/');
  // Behind a reverse proxy every request comes from 127.0.0.1, so a forwarded
  // request never counts as "this machine".
  const remote = req.headers['x-forwarded-for'] || req.headers.forwarded ? 'forwarded' : req.socket.remoteAddress;
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (p === '/healthz' || p === '/health') {
    return json(res, 200, { ok: true, version: gw.version, mock: !!gw.cfg().mock, providers: { anthropic: gw.providers.hasServerKey('anthropic'), openai: gw.providers.hasServerKey('openai') } });
  }

  // ---- provider-compatible API ----------------------------------------------
  if (p.startsWith('/v1/')) {
    const format = p === '/v1/messages' || p.startsWith('/v1/messages/') ? 'anthropic' : 'openai';
    const auth = gw.auth.identify(req.headers, remote);
    if (!auth.ok) return json(res, auth.status, errorBody(format, auth.status, auth.message));

    if (req.method === 'POST' && p === '/v1/chat/completions') return gw.pipeline.handle('openai', await readJson(req), { headers: req.headers, auth, res });
    if (req.method === 'POST' && p === '/v1/messages') return gw.pipeline.handle('anthropic', await readJson(req), { headers: req.headers, auth, res });

    if (req.method === 'POST' && p === '/v1/messages/count_tokens') {
      const body = await readJson(req);
      if (gw.providers.isMock()) return json(res, 200, { input_tokens: F.estimateInput('anthropic', body) });
      try {
        const c = gw.providers.client('anthropic', auth.providerKey);
        return json(res, 200, await c.messages.countTokens(body));
      } catch (err) {
        return json(res, err.status || 502, errorBody('anthropic', err.status || 502, err.message));
      }
    }

    if (req.method === 'GET' && p === '/v1/models') {
      const data = [{ id: 'auto', object: 'model', owned_by: 'recall', created: 0 }]
        .concat(pricing.list().filter((m) => m.tier !== 'embedding').map((m) => ({ id: m.id, object: 'model', owned_by: m.provider, created: 0, type: 'model', display_name: m.id })));
      return json(res, 200, format === 'anthropic' ? { data, has_more: false } : { object: 'list', data });
    }

    if (p === '/v1/recall/batches' && req.method === 'POST') {
      const body = await readJson(req);
      try {
        const job = gw.batch.createJob({ requests: body.requests, format: body.format, auth, webhook: body.webhook || null });
        return json(res, 202, job);
      } catch (err) {
        return json(res, err.status || 500, { error: { message: err.message } });
      }
    }
    let m;
    if ((m = p.match(/^\/v1\/recall\/batches\/items\/([\w-]+)$/)) && req.method === 'GET') {
      const it = gw.batch.item(m[1]);
      return it ? json(res, 200, it) : json(res, 404, { error: { message: 'No such batch item' } });
    }
    if ((m = p.match(/^\/v1\/recall\/batches\/([\w-]+)$/)) && req.method === 'GET') {
      const job = gw.batch.job(m[1]);
      return job ? json(res, 200, job) : json(res, 404, { error: { message: 'No such batch job' } });
    }
    if (p === '/v1/recall/feedback' && req.method === 'POST') {
      const body = await readJson(req);
      const out = gw.quality.feedback(body.request_id, Number(body.rating), gw.alerts);
      return out ? json(res, 200, out) : json(res, 404, { error: { message: 'Unknown request_id' } });
    }
    if (p === '/v1/recall/route' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, explain(gw, body.format || 'openai', body.body || body));
    }
    if (p === '/v1/recall/usage' && req.method === 'GET') {
      // A small, key-scoped summary (used by the browser extension).
      const o = gw.metrics.overview(url.searchParams.get('range') || '24h', auth.keyId === 'local' || auth.keyId === 'dashboard' ? {} : { key: auth.keyId });
      return json(res, 200, { range: o.range, requests: o.totals.requests, cost: o.totals.cost, baseline: o.totals.baseline, saved: o.totals.saved, savedPct: o.totals.savedPct, cacheHitRate: o.totals.cacheHitRate, p50: o.latency.p50 });
    }
    return json(res, 404, errorBody(format, 404, `Recall does not handle ${req.method} ${p}. Supported: POST /v1/chat/completions, POST /v1/messages, GET /v1/models.`));
  }

  // ---- admin API --------------------------------------------------------------
  if (p.startsWith('/api/')) {
    if (p === '/api/session' && req.method === 'GET') {
      // Hosted and not set up yet: the dashboard shows the setup screen.
      // (On this machine the dashboard simply opens; keys can be added in Settings.)
      const needsSetup = gw.setup.needed() && !gw.cfg().mock && !isLoopback(remote);
      return json(res, 200, {
        authorized: gw.auth.admin(req.headers, remote),
        needsToken: !!gw.cfg().adminToken || !!gw.cfg().adminTokenHash || !isLoopback(remote),
        setup: needsSetup ? { codeRequired: true, providers: gw.setup.status() } : null,
        version: gw.version,
        mock: !!gw.cfg().mock,
      });
    }
    if (p === '/api/setup' && req.method === 'POST') {
      try {
        const out = gw.setup.complete(await readJson(req), isLoopback(remote));
        gw.log.info('  First-run setup finished from the dashboard.');
        return json(res, 200, out);
      } catch (err) {
        return json(res, err.status || 400, { error: { message: err.message } });
      }
    }
    if (!gw.auth.admin(req.headers, remote)) return json(res, 401, { error: { message: 'Admin token required' } });
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : null;
    return admin(req.method, p, url.searchParams, body, res, { req, explain: (f, b) => explain(gw, f, b) });
  }

  // ---- dashboard --------------------------------------------------------------
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: { message: 'Method not allowed' } });
  let file = p === '/' ? '/index.html' : p;
  if (!path.extname(file)) file = '/index.html'; // client-side routes
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) return json(res, 404, { error: { message: 'Not found' } });
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'" });
  fs.createReadStream(full).pipe(res);
}

/** "What would Recall do with this request?" without calling a provider. */
function explain(gw, format, body) {
  const cfg = gw.cfg();
  if (!body || !Array.isArray(body.messages)) return { error: 'body.messages must be an array' };
  body = { model: 'auto', ...body };
  const decision = router.route({ format, body, cfg: cfg.routing, headers: {}, available: (p) => gw.providers.hasServerKey(p) });
  const opt = optimize(format, body, cfg.optimize);
  const elig = gw.cache.eligibility(format, body, {});
  const tiers = cfg.routing.tiers[decision.provider] || {};
  const outEst = Math.max(150, Math.min(2000, Math.round(opt.after * 0.6)));
  const estimates = Object.entries(tiers).map(([tier, model]) => ({ tier, model, usd: pricing.cost(model, { input: opt.after, output: outEst }) }));
  return {
    route: decision,
    cache: { mode: elig.mode, reason: elig.reason },
    optimize: { before: opt.before, after: opt.after, actions: opt.actions },
    estimates, outputTokensAssumed: outEst,
  };
}

module.exports = { createGateway, explain };
