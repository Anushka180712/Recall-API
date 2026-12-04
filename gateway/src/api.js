'use strict';
/*
 * Admin API behind the dashboard. Every route here needs the admin token
 * (or a request from localhost when no token is set).
 */
const pricing = require('./pricing');
const configMod = require('./config');

function adminRoutes(gw) {
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fail = (res, err) => send(res, err.status || 500, { error: { message: err.message } });

  return async function route(method, p, q, body, res, extra) {
    let m;
    try {
      if (method === 'GET' && p === '/api/overview') {
        const o = gw.metrics.overview(q.get('range') || '24h', { key: q.get('key') || undefined, project: q.get('project') || undefined });
        const since = o.since;
        return send(res, 200, {
          ...o,
          quality: gw.quality.summary(since),
          cache: gw.cache.stats(),
          batch: { queued: gw.batch.overview().queued, submitted: gw.batch.overview().submitted },
          alerts: gw.alerts.list({ limit: 5, unacknowledged: true }),
          budgets: gw.budgets.list(),
          setup: setup(gw),
        });
      }
      if (method === 'GET' && p === '/api/requests') {
        return send(res, 200, gw.metrics.requests(Object.fromEntries(q)));
      }
      if (method === 'GET' && (m = p.match(/^\/api\/requests\/([\w-]+)$/))) {
        const r = gw.metrics.request(m[1]);
        return r ? send(res, 200, r) : send(res, 404, { error: { message: 'Not found' } });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/requests\/([\w-]+)\/feedback$/))) {
        const out = gw.quality.feedback(m[1], Number(body.rating), gw.alerts);
        return out ? send(res, 200, out) : send(res, 404, { error: { message: 'Not found' } });
      }

      if (method === 'GET' && p === '/api/cache') return send(res, 200, { stats: gw.cache.stats(), top: gw.metrics.topCached(30), embedder: gw.embedder().name });
      if (method === 'DELETE' && p === '/api/cache') { gw.cache.purge({ all: q.get('all') === '1' }); return send(res, 200, { ok: true, stats: gw.cache.stats() }); }
      if (method === 'POST' && (m = p.match(/^\/api\/cache\/([\w-]+)\/retire$/))) { gw.cache.retire(m[1]); return send(res, 200, { ok: true }); }

      if (method === 'GET' && p === '/api/budgets') return send(res, 200, gw.budgets.list());
      if (method === 'POST' && p === '/api/budgets') return send(res, 201, gw.budgets.create(body || {}));
      if (method === 'DELETE' && (m = p.match(/^\/api\/budgets\/([\w-]+)$/))) { gw.budgets.remove(m[1]); return send(res, 200, { ok: true }); }

      if (method === 'GET' && p === '/api/alerts') return send(res, 200, gw.alerts.list({ limit: 200 }));
      if (method === 'POST' && p === '/api/alerts/ack') { gw.alerts.ackAll(); return send(res, 200, { ok: true }); }
      if (method === 'POST' && (m = p.match(/^\/api\/alerts\/([\w-]+)\/ack$/))) { gw.alerts.ack(m[1]); return send(res, 200, { ok: true }); }

      if (method === 'GET' && p === '/api/keys') return send(res, 200, gw.auth.listKeys());
      if (method === 'POST' && p === '/api/keys') return send(res, 201, gw.auth.createKey(body || {}));
      if (method === 'DELETE' && (m = p.match(/^\/api\/keys\/([\w-]+)$/))) { gw.auth.revokeKey(m[1]); return send(res, 200, { ok: true }); }

      if (method === 'GET' && p === '/api/providers') return send(res, 200, gw.setup.status());
      if (method === 'PUT' && p === '/api/providers') {
        const st = gw.setup.status();
        for (const prov of ['anthropic', 'openai']) {
          if (body[prov] !== undefined && st[prov].source === 'environment') {
            return send(res, 409, { error: { message: `The ${prov} key comes from the environment. Change it there.` } });
          }
        }
        gw.setup.setProviderKeys({ anthropic: body.anthropic, openai: body.openai });
        return send(res, 200, gw.setup.status());
      }
      if (method === 'POST' && p === '/api/providers/test') {
        const prov = body.provider === 'openai' ? 'openai' : 'anthropic';
        const started = Date.now();
        try {
          const models = await gw.providers.listModels(prov);
          return send(res, 200, { ok: true, models: models.length, ms: Date.now() - started });
        } catch (err) {
          return send(res, 200, { ok: false, message: err.message });
        }
      }
      if (method === 'GET' && p === '/api/settings') return send(res, 200, publicSettings(gw));
      if (method === 'PUT' && p === '/api/settings') {
        const patch = {};
        for (const k of configMod.EDITABLE) if (body && body[k] !== undefined) patch[k] = body[k];
        gw.saveSettings(patch);
        return send(res, 200, publicSettings(gw));
      }
      if (method === 'POST' && p === '/api/settings/reset') { gw.resetSettings(); return send(res, 200, publicSettings(gw)); }

      if (method === 'GET' && p === '/api/batches') return send(res, 200, gw.batch.overview());
      if (method === 'GET' && (m = p.match(/^\/api\/batches\/([\w-]+)$/))) {
        const j = gw.batch.job(m[1]);
        return j ? send(res, 200, j) : send(res, 404, { error: { message: 'Not found' } });
      }
      if (method === 'POST' && p === '/api/batches/flush') { await gw.batch.flush(); await gw.batch.poll(); return send(res, 200, gw.batch.overview()); }

      if (method === 'GET' && p === '/api/quality') {
        const since = Date.now() - 30 * 86400e3;
        return send(res, 200, { summary: gw.quality.summary(since), evals: gw.quality.list(100) });
      }
      if (method === 'GET' && p === '/api/models') return send(res, 200, { asOf: pricing.PRICES_AS_OF, models: pricing.list(), tiers: gw.cfg().routing.tiers });
      if (method === 'POST' && p === '/api/explain') return send(res, 200, extra.explain(body.format || 'openai', body.body || body));

      return send(res, 404, { error: { message: `No admin route ${method} ${p}` } });
    } catch (err) {
      return fail(res, err);
    }
  };
}

function setup(gw) {
  const cfg = gw.cfg();
  return {
    mock: !!cfg.mock,
    anthropic: gw.providers.hasServerKey('anthropic'),
    openai: gw.providers.hasServerKey('openai'),
    openMode: gw.auth.openMode(),
    adminToken: !!cfg.adminToken,
    embedder: gw.embedder().name,
    port: cfg.port,
  };
}

function publicSettings(gw) {
  const cfg = gw.cfg();
  const out = {};
  for (const k of configMod.EDITABLE) out[k] = cfg[k];
  return { settings: out, defaults: Object.fromEntries(configMod.EDITABLE.map((k) => [k, gw.baseConfig[k]])), setup: setup(gw) };
}

module.exports = { adminRoutes };
