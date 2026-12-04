const test = require('node:test');
const assert = require('node:assert/strict');
const gw = require('../../src/lib/gateway.js');

test('gateway addresses are normalised to a base URL', () => {
  assert.equal(gw.normalizeUrl('localhost:8787'), 'http://localhost:8787');
  assert.equal(gw.normalizeUrl('http://127.0.0.1:8787/v1/'), 'http://127.0.0.1:8787');
  assert.equal(gw.normalizeUrl('llm.example.com'), 'https://llm.example.com');
  assert.equal(gw.normalizeUrl('https://example.com/recall/v1'), 'https://example.com/recall');
  assert.equal(gw.normalizeUrl(''), null);
  assert.equal(gw.normalizeUrl('ftp://x'), null);
});

test('usage is summarised for the popup', () => {
  const s = gw.summarize({ requests: 1234, cost: 0.5, saved: 1.25, savedPct: 0.714, cacheHitRate: 0.31 });
  assert.equal(s.saved, '$1.25');
  assert.equal(s.pct, '71%');
  assert.equal(s.hitRate, '31%');
  assert.equal(gw.money(0.0012), '$0.0012');
  assert.equal(gw.summarize(null), null);
});

test('usage is fetched with the gateway key', async () => {
  let seen;
  const fake = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ saved: 1 }) }; };
  const out = await gw.fetchUsage('http://localhost:8787', 'rk-abc', fake);
  assert.equal(out.saved, 1);
  assert.equal(seen.url, 'http://localhost:8787/v1/recall/usage?range=24h');
  assert.equal(seen.opts.headers.authorization, 'Bearer rk-abc');
});
