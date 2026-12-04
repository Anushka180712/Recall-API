'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('../src/router');
const { optimize, squeeze } = require('../src/optimizer');
const { semanticConflict, namespace } = require('../src/cache');
const pricing = require('../src/pricing');
const compat = require('../src/compat');
const F = require('../src/formats');
const { DEFAULTS } = require('../src/config');
const { parseJudge } = require('../src/quality');
const { periodStart } = require('../src/budgets');

const R = DEFAULTS.routing;
const user = (content) => ({ role: 'user', content });
const route = (format, body, headers) => router.route({ format, body, cfg: R, headers });

test('easy prompts go to the small model, hard ones stay large', () => {
  assert.equal(route('anthropic', { model: 'claude-opus-5-5', messages: [user('What is the capital of Australia?')] }).model, 'claude-haiku-5-5');
  const hard = 'Design a multi-region, active-active architecture for a payments ledger. Discuss consistency trade-offs and failure modes step by step.';
  assert.equal(route('anthropic', { model: 'claude-opus-5-5', messages: [user(hard)] }).model, 'claude-opus-5-5');
  assert.equal(route('openai', { model: 'auto', messages: [user(hard)] }).model, 'gpt-6.2-astra');
  assert.equal(route('openai', { model: 'auto', messages: [user('translate hello to French')] }).model, 'gpt-6-luna');
});

test('code generation is never sent to the small tier', () => {
  const d = route('openai', { model: 'gpt-6.2-astra', messages: [user('Write a Python function to merge two sorted lists')] });
  assert.notEqual(d.tier, 'small');
});

test('routing never goes above the requested model', () => {
  const hard = 'Prove the theorem formally and analyze the trade-offs in depth, step by step, with a detailed architecture.';
  const d = route('anthropic', { model: 'claude-haiku-5-5', messages: [user(hard)] });
  assert.equal(d.model, 'claude-haiku-5-5');
  assert.equal(d.routed, false);
});

test('requests a different model could break are left alone', () => {
  const forced = route('anthropic', { model: 'claude-opus-5-5', tool_choice: { type: 'tool', name: 'x' }, messages: [user('hi there friend')] });
  assert.equal(forced.reason, 'forced-tool-choice');
  const thinking = route('anthropic', { model: 'claude-opus-5-5', messages: [user('a'), { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: 'b' }] }, user('ok what is 2+2')] });
  assert.equal(thinking.reason, 'thinking-in-history');
  assert.equal(route('anthropic', { model: 'claude-fable-5-2', messages: [user('hi, what is the capital of France')] }).reason, 'frontier-requested');
  assert.equal(route('openai', { model: 'gpt-6.2-sol', messages: [user('what is 2+2?')] }, { 'x-recall-route': 'off' }).reason, 'disabled-by-header');
});

test('OpenAI requests with tools never go to Luna', () => {
  const d = route('openai', { model: 'gpt-6.2-astra', tools: [{ type: 'function', function: { name: 'f', parameters: {} } }], messages: [user('hi, what time is it in Paris?')] });
  assert.notEqual(d.model, 'gpt-6-luna');
});

test('sticky routing never moves a conversation to a cheaper model', () => {
  const store = new Map();
  const sticky = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
  const first = [user('Design a distributed architecture and analyze trade-offs step by step in depth for a payments system')];
  const a = router.route({ format: 'openai', body: { model: 'gpt-6.2-astra', messages: first }, cfg: R, sticky });
  assert.equal(a.model, 'gpt-6.2-astra');
  const b = router.route({ format: 'openai', body: { model: 'gpt-6.2-astra', messages: [...first, { role: 'assistant', content: 'x' }, user('thanks!')] }, cfg: R, sticky });
  assert.equal(b.model, 'gpt-6.2-astra');
  assert.equal(b.reason, 'sticky-conversation');
});

test('escalation triggers only on clear failures', () => {
  assert.equal(router.needsEscalation('openai', { choices: [{ message: { content: '' }, finish_reason: 'stop' }] }), 'empty');
  assert.equal(router.needsEscalation('anthropic', { content: [], stop_reason: 'refusal' }), 'refusal');
  assert.equal(router.needsEscalation('openai', { choices: [{ message: { content: "I'm not sure about that." }, finish_reason: 'stop' }] }), 'low-confidence');
  assert.equal(router.needsEscalation('openai', { choices: [{ message: { content: 'Paris.' }, finish_reason: 'stop' }] }), null);
});

test('whitespace squeeze leaves code blocks untouched', () => {
  const s = 'Hello   world  \n\n\n\nnext\n```\nconst  x   =  1;\n\n\n\n```\n';
  const out = squeeze(s);
  assert.match(out, /Hello world\n\nnext/);
  assert.match(out, /```\nconst {2}x {3}= {2}1;\n\n\n\n```/);
});

test('optimiser dedupes double-sent messages and never edits assistant turns', () => {
  const body = { messages: [user('hello   there friend'), { role: 'assistant', content: 'a  b' }, user('same'), user('same')] };
  const r = optimize('openai', body, DEFAULTS.optimize);
  assert.deepEqual(r.actions, ['whitespace', 'dedupe']);
  assert.equal(r.body.messages.length, 3);
  assert.equal(r.body.messages[1].content, 'a  b');
  assert.equal(body.messages[0].content, 'hello   there friend', 'input is not mutated');
});

test('history trimming keeps the first ask, the latest turns and tool pairs', () => {
  const big = 'word '.repeat(3000);
  const msgs = [user('TASK: build the thing')];
  for (let i = 0; i < 20; i++) msgs.push({ role: 'assistant', content: big }, user('turn ' + i + ' ' + big));
  msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] });
  const r = optimize('anthropic', { messages: msgs }, { ...DEFAULTS.optimize, maxHistoryTokens: 20000, keepLastTurns: 6 });
  const out = r.body.messages;
  assert.ok(out.length < msgs.length);
  assert.equal(out[0].content, 'TASK: build the thing');
  assert.equal(out[out.length - 1].content[0].type, 'tool_result');
  assert.equal(out[out.length - 2].content[0].type, 'tool_use');
  assert.ok(r.after < r.before);
  assert.match(JSON.stringify(out[1]), /earlier messages/);
});

test('semantic matches are blocked when specifics differ', () => {
  assert.equal(semanticConflict('sort 5 items in python', 'sort 6 items in python'), 'different-numbers');
  assert.equal(semanticConflict('list files with "foo"', 'list files with "bar"'), 'different-quoted-text');
  assert.equal(semanticConflict('why is my code not working', 'why is my code working'), 'negation-mismatch');
  assert.equal(semanticConflict('how to reverse a list', 'reverse a list how'), null);
});

test('cache namespace depends on context but not on the final question', () => {
  const a = namespace('openai', { messages: [{ role: 'system', content: 'S' }, user('q1')] }, 'gpt-6.2-sol');
  const b = namespace('openai', { messages: [{ role: 'system', content: 'S' }, user('different q')] }, 'gpt-6.2-sol');
  const c = namespace('openai', { messages: [{ role: 'system', content: 'T' }, user('q1')] }, 'gpt-6.2-sol');
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('cost uses cache rates and Haiku 5.5 long-context pricing', () => {
  assert.equal(pricing.cost('claude-opus-5-5', { input: 1e6, output: 1e6 }), 24);
  assert.equal(pricing.cost('claude-opus-5-5', { cacheRead: 1e6 }), 0.2);
  assert.equal(pricing.cost('gpt-6.2-sol', { input: 1e6, output: 1e6 }, { batch: true }), 6);
  assert.equal(pricing.cost('claude-haiku-5-5', { input: 200000, output: 1e6 }), 0.1 + 2.5);
  assert.equal(pricing.lookup('gpt-6.2-sol-2026-10-01').tier, 'medium');
  assert.equal(pricing.baselineModel('auto', 'gpt-6-luna'), 'gpt-6.2-astra');
  assert.equal(pricing.baselineModel('claude-sonnet-5-5', 'claude-haiku-5-5'), 'claude-sonnet-5-5');
});

test('compat fixes parameters the new model would reject', () => {
  const a = compat.fix('anthropic', 'claude-haiku-5-5', { temperature: 0.2, thinking: { type: 'enabled', budget_tokens: 2000 }, messages: [] });
  assert.equal(a.body.temperature, undefined);
  assert.deepEqual(a.body.thinking, { type: 'adaptive' });
  assert.equal(a.body.max_tokens, 16000);
  const s = compat.fix('anthropic', 'claude-sonnet-5-5', { thinking: { type: 'disabled' }, max_tokens: 10, messages: [] });
  assert.deepEqual(s.body.thinking, { type: 'between_tools' });
  const o = compat.fix('openai', 'gpt-6-luna', { max_tokens: 50, messages: [] });
  assert.equal(o.body.max_completion_tokens, 50);
  assert.equal(o.body.max_tokens, undefined);
  assert.equal(compat.droppableFromError({ message: "Unsupported parameter: 'temperature' is not supported with this model." }, { temperature: 1 }), 'temperature');
});

test('stream frames rebuild into the same response', () => {
  for (const [format, resp] of [
    ['anthropic', { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'hello world '.repeat(10) }, { type: 'tool_use', id: 't', name: 'f', input: { a: 1 } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 9 } }],
    ['openai', { id: 'c', object: 'chat.completion', created: 1, model: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'hello world '.repeat(10) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 9 } }],
  ]) {
    const acc = new F.StreamAccumulator(format);
    for (const f of F.toStreamEvents(format, resp, { includeUsage: true })) if (f.data !== '[DONE]') acc.push(f.data);
    const out = acc.result();
    assert.equal(F.responseText(format, out), F.responseText(format, resp));
    if (format === 'anthropic') assert.deepEqual(out.content[1].input, { a: 1 });
  }
});

test('judge output is parsed leniently', () => {
  assert.equal(parseJudge('```json\n{"score": 9, "verdict": "equivalent", "reason": "same"}\n```').score, 9);
  assert.equal(parseJudge('Score: 6').score, 6);
});

test('budget periods start at UTC midnight / first of month', () => {
  const d = new Date(Date.UTC(2026, 11, 4, 15, 30));
  assert.equal(periodStart('day', d), Date.UTC(2026, 11, 4));
  assert.equal(periodStart('month', d), Date.UTC(2026, 11, 1));
});

test('router: hard design, systems and proof tasks are never scored as easy', () => {
  const { complexity } = require('../src/router');
  const score = (p) => complexity('anthropic', { messages: [{ role: 'user', content: p }] }).score;
  assert.ok(score('Design a URL shortener that handles 100 million redirects per day. Cover the data model, ID generation, caching, and how you would scale it.') >= 0.5);
  assert.ok(score('We do SELECT then UPDATE to increment a counter in Postgres (READ COMMITTED, 50 concurrent workers). Find the race conditions and propose a fix with minimal locking.') >= 0.3);
  assert.ok(score('Prove that the square root of 2 is irrational') >= 0.3);
  assert.ok(score('What is the capital of France?') < 0.3);
});
