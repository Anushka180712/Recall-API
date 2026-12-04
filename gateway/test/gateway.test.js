'use strict';
/*
 * End-to-end: a real gateway on a random port with mock models, called over
 * HTTP and through the official OpenAI and Anthropic SDKs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const OpenAIMod = require('openai');
const AnthropicMod = require('@anthropic-ai/sdk');
const { createGateway } = require('../src/server');

const OpenAI = OpenAIMod.OpenAI || OpenAIMod.default;
const Anthropic = AnthropicMod.Anthropic || AnthropicMod.default;
const quiet = { info() {}, warn() {}, error() {} };

async function start(config = {}) {
  const gw = createGateway({ config: { mock: true, dataDir: ':memory:', quality: { shadowRate: 0 }, ...config }, env: {}, log: quiet, configFile: '/nonexistent.json' });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const post = async (path, body, headers = {}) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: r.status, headers: r.headers, json, text };
  };
  const get = async (path, headers = {}) => (await fetch(base + path, { headers })).json();
  return { gw, base, post, get };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('OpenAI format: answer, then exact and similar-question cache hits at zero cost', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const ask = (q) => post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: q }] });

  const a = await ask('How do I reverse a linked list in Python?');
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('x-recall-cache'), 'miss');
  assert.ok(a.json.choices[0].message.content.length > 0);

  const b = await ask('How do I reverse a linked list in Python?');
  assert.equal(b.headers.get('x-recall-cache'), 'exact');
  assert.equal(Number(b.headers.get('x-recall-cost-usd')), 0);
  assert.equal(b.json.choices[0].message.content, a.json.choices[0].message.content);
  assert.equal(b.json.usage.prompt_tokens, 0);

  const c = await ask('how do i reverse a linked list in python');
  assert.equal(c.headers.get('x-recall-cache'), 'semantic');

  const d = await ask('What is the latest news about Python today?');
  const e = await ask('What is the latest news about Python today?');
  assert.equal(d.headers.get('x-recall-cache'), 'miss');
  assert.equal(e.headers.get('x-recall-cache'), 'miss', 'time-sensitive questions are never cached');

  const f = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'How do I reverse a linked list in Python?' }] }, { 'x-recall-cache': 'off' });
  assert.equal(f.headers.get('x-recall-cache'), 'miss');

  await settle();
  const o = gw.metrics.overview('24h');
  assert.equal(o.totals.requests, 6);
  assert.equal(o.totals.cache_hits, 2);
  assert.ok(o.totals.saved > 0);
});

test('Anthropic format: routing, streaming and a streamed cache hit', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const body = { model: 'claude-opus-5-5', max_tokens: 500, messages: [{ role: 'user', content: 'What is the capital of Australia?' }] };
  const a = await post('/v1/messages', body);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('x-recall-model'), 'claude-haiku-5-5');
  assert.equal(a.json.type, 'message');

  const s = await post('/v1/messages', { ...body, stream: true });
  assert.equal(s.headers.get('content-type'), 'text/event-stream');
  assert.equal(s.headers.get('x-recall-cache'), 'exact');
  assert.match(s.text, /event: message_start/);
  assert.match(s.text, /event: message_stop/);

  const fresh = await post('/v1/messages', { ...body, stream: true, messages: [{ role: 'user', content: 'Explain how DNS resolution works.' }] });
  assert.match(fresh.text, /content_block_delta/);
  await settle();
  const rec = gw.metrics.requests({ limit: 1 }).rows[0];
  assert.equal(rec.stream, 1);
  assert.ok(rec.output_tokens > 0, 'usage is captured from the stream');
});

test('the official OpenAI and Anthropic SDKs work against the gateway', async (t) => {
  const { gw, base } = await start();
  t.after(() => gw.close());
  const openai = new OpenAI({ baseURL: base + '/v1', apiKey: 'unused-in-open-mode', maxRetries: 0 });
  const r = await openai.chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: 'Say hello' }] });
  assert.ok(r.choices[0].message.content);
  const stream = await openai.chat.completions.create({ model: 'gpt-6.2-sol', stream: true, messages: [{ role: 'user', content: 'Count to three slowly please' }] });
  let text = '';
  for await (const chunk of stream) text += chunk.choices[0]?.delta?.content || '';
  assert.ok(text.length > 10);

  const anthropic = new Anthropic({ baseURL: base, apiKey: 'unused-in-open-mode', maxRetries: 0 });
  const m = await anthropic.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 300, messages: [{ role: 'user', content: 'Say hello' }] });
  assert.equal(m.content[0].type, 'text');
  const ms = anthropic.messages.stream({ model: 'claude-sonnet-5-5', max_tokens: 300, messages: [{ role: 'user', content: 'Name three rivers in Europe' }] });
  const final = await ms.finalMessage();
  assert.ok(final.content[0].text.length > 10);
});

test('weak small-model answers are redone on the requested model', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const r = await post('/v1/chat/completions', { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'MOCK_FAIL_SMALL what is 2+2' }] });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-recall-model'), 'gpt-6.2-astra');
  assert.match(r.headers.get('x-recall-route'), /^escalated:empty/);
  assert.ok(r.json.choices[0].message.content.length > 0);
});

test('provider errors come back in the client format', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const a = await post('/v1/messages', { model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'MOCK_ERROR' }] });
  assert.equal(a.status, 500);
  assert.equal(a.json.type, 'error');
  const o = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [] });
  assert.equal(o.status, 400);
  assert.ok(o.json.error.message);
});

test('budgets: block refuses requests once the limit is used', async (t) => {
  const { gw, post } = await start({ cache: { enabled: false } });
  t.after(() => gw.close());
  gw.budgets.create({ name: 'tiny', period: 'day', limit_usd: 0.0000001, action: 'block' });
  const first = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Explain recursion to a child' }] });
  assert.equal(first.status, 200);
  await settle();
  const second = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Explain recursion to a child' }] });
  assert.equal(second.status, 429);
  const alerts = gw.alerts.list();
  assert.ok(alerts.some((a) => a.kind === 'budget-exceeded'));
});

test('budgets: downgrade moves traffic to the smallest model', async (t) => {
  const { gw, post } = await start({ cache: { enabled: false } });
  t.after(() => gw.close());
  gw.budgets.create({ name: 'tiny', period: 'month', limit_usd: 0.0000001, action: 'downgrade' });
  const hard = 'Design a distributed system architecture and analyze trade-offs step by step in depth.';
  await post('/v1/chat/completions', { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: hard }] });
  await settle();
  const r = await post('/v1/chat/completions', { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: hard }] });
  assert.equal(r.headers.get('x-recall-model'), 'gpt-6-luna');
  assert.equal(r.headers.get('x-recall-route'), 'budget-downgrade');
});

test('keys: once a key exists every request needs one; provider keys are passed through', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const k = gw.auth.createKey({ name: 'test', project: 'alpha' });
  const body = { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'hello there, how are you' }] };
  assert.equal((await post('/v1/chat/completions', body)).status, 401);
  assert.equal((await post('/v1/chat/completions', body, { authorization: 'Bearer rk-wrong' })).status, 401);
  const ok = await post('/v1/chat/completions', body, { authorization: 'Bearer ' + k.secret });
  assert.equal(ok.status, 200);
  await settle();
  assert.equal(gw.metrics.requests({ limit: 1 }).rows[0].project, 'alpha');
  const byok = await post('/v1/messages', { model: 'claude-sonnet-5-5', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] }, { 'x-api-key': 'sk-ant-test-123' });
  assert.equal(byok.status, 200);
  const mismatch = await post('/v1/messages', { model: 'claude-sonnet-5-5', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] }, { authorization: 'Bearer sk-openai-test' });
  assert.equal(mismatch.status, 400);
  gw.auth.revokeKey(k.id);
  assert.equal((await post('/v1/chat/completions', body, { authorization: 'Bearer ' + k.secret })).status, 401);
});

test('batch: jobs are routed, de-duplicated, sent at half price and cached', async (t) => {
  const { gw, post, get } = await start();
  t.after(() => gw.close());
  const q = (s) => ({ body: { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: s }] } });
  const job = await post('/v1/recall/batches', { requests: [q('Tag: refund not received'), q('Tag: app crashes on login'), q('Tag: refund not received')] });
  assert.equal(job.status, 202);
  assert.equal(job.json.status, 'in_progress');
  await gw.batch.flush();
  await gw.batch.poll();
  await gw.batch.poll();
  const done = await get('/v1/recall/batches/' + job.json.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.results.length, 3);
  assert.ok(done.results.every((r) => r.response));
  assert.ok(done.results[2].shared_with, 'duplicate shares the first answer');
  assert.ok(done.cost_usd < done.baseline_cost_usd);
  const batches = gw.batch.overview().batches;
  assert.equal(batches[0].count, 2, 'only unique requests are submitted');

  // Batch answers fill the cache for live traffic.
  const live = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Tag: refund not received' }] });
  assert.equal(live.headers.get('x-recall-cache'), 'exact');

  // Header form.
  const one = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Tag: password reset email missing' }] }, { 'x-recall-batch': 'true' });
  assert.equal(one.status, 202);
  assert.equal(one.json.status, 'queued');
});

test('feedback: a thumbs-down retires the cached answer', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const body = { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Give me a fun fact about octopuses' }] };
  const a = await post('/v1/chat/completions', body);
  await settle();
  const fb = await post('/v1/recall/feedback', { request_id: a.headers.get('x-recall-request-id'), rating: -1 });
  assert.equal(fb.status, 200);
  const b = await post('/v1/chat/completions', body);
  assert.equal(b.headers.get('x-recall-cache'), 'miss');
});

test('prompt optimisation and provider caching are recorded', async (t) => {
  const { gw, post } = await start();
  t.after(() => gw.close());
  const system = 'You are a helpful assistant.     Answer carefully.\n\n\n\n'.repeat(120);
  const msgs = (q) => [{ role: 'user', content: 'first question about databases' }, { role: 'assistant', content: 'answer' }, { role: 'user', content: q }];
  await post('/v1/messages', { model: 'claude-sonnet-5-5', max_tokens: 100, system, messages: msgs('and how do indexes work in postgres?') });
  await post('/v1/messages', { model: 'claude-sonnet-5-5', max_tokens: 100, system, messages: msgs('and what about vacuum in postgres?') });
  await settle();
  const rows = gw.metrics.requests({ limit: 2 }).rows;
  assert.ok(rows.every((r) => r.flags.includes('opt:whitespace')));
  assert.ok(rows.some((r) => r.flags.includes('opt:anthropic-auto-cache')));
  assert.ok(rows.some((r) => r.cache_read_tokens > 0), 'second call reads the provider cache');
  assert.ok(rows.every((r) => r.est_sent_tokens < r.est_original_tokens));
});

test('admin API needs the admin token when one is set; dashboard is served', async (t) => {
  const { gw, base, post } = await start({ adminToken: 'secret-admin' });
  t.after(() => gw.close());
  assert.equal((await fetch(base + '/api/overview')).status, 401);
  const ok = await fetch(base + '/api/overview', { headers: { authorization: 'Bearer secret-admin' } });
  assert.equal(ok.status, 200);
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /<div id="app">/);
  const ex = await post('/api/explain', { format: 'openai', body: { messages: [{ role: 'user', content: 'translate hi to Spanish' }] } }, { authorization: 'Bearer secret-admin' });
  assert.equal(ex.json.route.model, 'gpt-6-luna');
  const models = await (await fetch(base + '/v1/models')).json();
  assert.ok(models.data.some((m) => m.id === 'claude-opus-5-5'));
  const set = await fetch(base + '/api/settings', { method: 'PUT', headers: { authorization: 'Bearer secret-admin', 'content-type': 'application/json' }, body: JSON.stringify({ routing: { enabled: false } }) });
  assert.equal((await set.json()).settings.routing.enabled, false);
  const r = await post('/v1/chat/completions', { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi what is 1+1' }] });
  assert.equal(r.headers.get('x-recall-model'), 'gpt-6.2-astra');
});

test('quality: shadow evaluation scores routed answers', async (t) => {
  const { gw, post } = await start({ quality: { shadowRate: 1 }, cache: { enabled: false } });
  t.after(() => gw.close());
  await post('/v1/chat/completions', { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'What is the boiling point of water at sea level?' }] });
  for (let i = 0; i < 50 && !gw.quality.list().some((e) => e.status === 'done'); i++) await settle();
  const ev = gw.quality.list()[0];
  assert.equal(ev.status, 'done');
  assert.equal(ev.reference_model, 'gpt-6.2-astra');
  assert.ok(ev.score >= 1 && ev.score <= 10);
});

test('first-run setup on a hosted install: setup code, admin token, provider keys', async (t) => {
  const { gw, base, post, get } = await start({ mock: false });
  t.after(() => gw.close());
  const remote = { 'x-forwarded-for': '203.0.113.9' }; // as seen behind a host's proxy

  // From this machine the dashboard simply opens.
  const local = await get('/api/session');
  assert.equal(local.authorized, true);
  assert.equal(local.setup, null);

  // From elsewhere: setup screen, nothing else.
  const s = await get('/api/session', remote);
  assert.equal(s.authorized, false);
  assert.equal(s.setup.codeRequired, true);
  assert.equal((await fetch(base + '/api/overview', { headers: remote })).status, 401);

  const code = gw.setup.setupCode();
  assert.match(code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
  assert.equal((await post('/api/setup', { code: 'WRONG-CODE0', adminToken: 'a-long-admin-token' }, remote)).status, 403);
  assert.equal((await post('/api/setup', { code, adminToken: 'short' }, remote)).status, 400);
  assert.equal((await post('/api/setup', { code, adminToken: 'a-long-admin-token', anthropicKey: 'not-a-key' }, remote)).status, 400);
  const ok = await post('/api/setup', { code, adminToken: 'a-long-admin-token', anthropicKey: 'sk-ant-test-0123456789abcdef' }, remote);
  assert.equal(ok.status, 200);
  assert.equal((await post('/api/setup', { code, adminToken: 'another-long-token' }, remote)).status, 409, 'only once');

  // Now the token is required everywhere, the key is in use, and it's never shown.
  assert.equal((await get('/api/session', remote)).setup, null);
  assert.equal((await fetch(base + '/api/overview')).status, 401, 'localhost needs the token too once one is set');
  const auth = { authorization: 'Bearer a-long-admin-token' };
  assert.equal((await get('/api/session', { ...remote, ...auth })).authorized, true);
  assert.equal(gw.providers.hasServerKey('anthropic'), true);
  const prov = await get('/api/providers', auth);
  assert.deepEqual(prov.anthropic, { configured: true, source: 'dashboard', hint: 'sk-ant-…cdef' });
  assert.equal(JSON.stringify(prov).includes('0123456789'), false);

  // Keys can be removed again.
  const r = await fetch(base + '/api/providers', { method: 'PUT', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ anthropic: '' }) });
  assert.equal((await r.json()).anthropic.configured, false);
  assert.equal(gw.providers.hasServerKey('anthropic'), false);
});
