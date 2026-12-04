'use strict';
/*
 * A stand-in for both providers, used with RECALL_MOCK=1 and in the tests.
 * Answers are deterministic, usage numbers are realistic estimates, and
 * latency grows with model size, so the dashboard shows believable data
 * without an API key or any spend.
 */
const crypto = require('node:crypto');
const pricing = require('../pricing');
const F = require('../formats');
const { estimate } = require('../util/tokens');
const { LocalEmbedder } = require('../embed');

const LATENCY = { small: 180, medium: 520, large: 1100, frontier: 1600 };
const local = new LocalEmbedder();

function scale() {
  const v = process.env.RECALL_MOCK_LATENCY;
  return v === undefined ? 0.5 : Number(v);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class MockProvider {
  constructor() {
    this.batches = new Map();
    this.prefixes = new Set();
  }

  respond(provider, body) {
    const format = provider === 'anthropic' ? 'anthropic' : 'openai';
    const ask = F.lastUserText(format, body);
    const sys = F.systemText(format, body);
    const model = body.model;
    const tier = (pricing.lookup(model) || {}).tier || 'medium';
    const inTok = F.estimateInput(format, body);

    let text;
    const judge = /^Recall quality judge/.test(sys);
    const verify = /^Recall cache verifier/.test(sys);
    if (judge) {
      const score = 7 + (parseInt(crypto.createHash('md5').update(ask).digest('hex').slice(0, 2), 16) % 4);
      text = JSON.stringify({ score, verdict: score >= 8 ? 'equivalent' : 'slightly-worse', reason: 'Mock judge: both answers address the question.' });
    } else if (verify) {
      const [a, b] = ask.split('\n---\n');
      text = local.score(local_f(a), local_f(b)) >= 0.6 ? 'YES' : 'NO';
    } else if (/MOCK_FAIL_SMALL/.test(ask) && tier === 'small') {
      text = '';
    } else {
      const sentences = Math.min(14, 2 + Math.round(inTok / 120) + (tier === 'large' ? 4 : tier === 'medium' ? 2 : 0));
      text = `Mock reply from ${model}. With a real API key this would be the model's answer to: "${ask.slice(0, 160).replace(/\s+/g, ' ')}". ` + lorem(ask, sentences);
    }
    const outTok = estimate(text) + (tier === 'large' ? 40 : 0);

    // Simulated provider prompt cache: a repeated cached prefix is read at the cache rate.
    let cacheRead = 0;
    let cacheWrite = 0;
    const prefixKey = model + '|' + sys + '|' + JSON.stringify(body.tools || '');
    const cachingOn = provider === 'openai' ? inTok >= 1024 : !!body.cache_control;
    if (cachingOn) {
      const prefixTok = Math.floor(inTok * 0.8);
      if (this.prefixes.has(prefixKey)) cacheRead = prefixTok;
      else if (provider === 'anthropic') cacheWrite = prefixTok;
      this.prefixes.add(prefixKey);
    }
    const uncached = Math.max(0, inTok - cacheRead - cacheWrite);
    const msgId = crypto.randomBytes(8).toString('hex');

    if (format === 'anthropic') {
      return {
        id: 'msg_mock_' + msgId, type: 'message', role: 'assistant', model,
        content: text ? [{ type: 'text', text }] : [],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: uncached, output_tokens: outTok, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite },
      };
    }
    return {
      id: 'chatcmpl-mock' + msgId, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: uncached + cacheRead, completion_tokens: outTok, total_tokens: inTok + outTok, prompt_tokens_details: { cached_tokens: cacheRead } },
    };
  }

  async chat(provider, body, { stream }) {
    if (/MOCK_ERROR/.test(F.lastUserText(provider === 'anthropic' ? 'anthropic' : 'openai', body))) {
      const err = new Error('Mock provider error'); err.status = 500; throw err;
    }
    const tier = (pricing.lookup(body.model) || {}).tier || 'medium';
    const resp = this.respond(provider, body);
    const total = LATENCY[tier] * scale() * (0.8 + Math.random() * 0.4);
    if (!stream) { await sleep(total); return resp; }
    const frames = F.toStreamEvents(provider === 'anthropic' ? 'anthropic' : 'openai', resp, { includeUsage: true });
    const per = frames.length ? total / frames.length : 0;
    return (async function* () {
      await sleep(per * 3);
      for (const f of frames) {
        if (f.data === '[DONE]') continue;
        await sleep(per);
        yield f.data;
      }
    })();
  }

  submitBatch(provider, items) {
    const id = (provider === 'anthropic' ? 'msgbatch_mock_' : 'batch_mock_') + crypto.randomBytes(6).toString('hex');
    this.batches.set(id, { provider, items, polls: 0 });
    return { id };
  }

  pollBatch(provider, id) {
    const b = this.batches.get(id);
    if (!b) return { done: true, status: 'expired', results: [] };
    b.polls++;
    if (b.polls < 2) return { done: false, status: 'in_progress' };
    return {
      done: true,
      status: 'ended',
      results: b.items.map((it) => ({ custom_id: it.custom_id, ok: true, response: this.respond(provider, it.body) })),
    };
  }
}

function local_f(s) { return { ...require('../../../src/lib/similarity.js').features(s || '') }; }

const SENTENCES = [
  'Mock answers are deterministic, so asking the same thing twice gives the same text.',
  'Token counts and latency are estimated to look like real traffic.',
  'Larger models write longer mock answers and take longer to reply.',
  'Nothing is sent to Anthropic or OpenAI while mock mode is on.',
  'Costs in the dashboard are what these calls would cost at list price.',
  'Re-word a question to see the similar-question cache in action.',
  'Start the gateway without --mock and with an API key for real answers.',
];
function lorem(seed, n) {
  const h = crypto.createHash('sha256').update(seed).digest();
  const out = [];
  for (let i = 0; i < n; i++) out.push(SENTENCES[(h[i % h.length] + i) % SENTENCES.length]);
  return out.join(' ');
}

module.exports = { MockProvider };
