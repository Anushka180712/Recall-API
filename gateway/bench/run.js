#!/usr/bin/env node
'use strict';
/*
 * Recall gateway benchmark.
 *
 *   node bench/run.js            offline: mock models, no API keys, no spend
 *   node bench/run.js --live     real models (needs ANTHROPIC_API_KEY and/or OPENAI_API_KEY);
 *                                also measures answer quality with an LLM judge
 *
 * What it does: replays a realistic mix of chat-app traffic through a real
 * gateway (the same code as production) and compares it with sending every
 * request straight to the model the app asked for.
 *
 * The traffic (bench/prompts.json, hand-written):
 *   - Q&A requests drawn from 45 intents with a long-tail popularity
 *     (a few questions are asked often, most rarely), each time worded one
 *     of 2-4 different ways;
 *   - 20 "near-miss" pairs that look alike but need different answers
 *     ("5 km" vs "50 km"), to count wrong answers served from the cache;
 *   - multi-turn chats where the whole history is re-sent each turn.
 *
 * Offline mode is honest about what it can and cannot measure:
 *   MEASURED   cache hits and wrong cache hits (ground truth from the labels),
 *              which model each request was routed to vs the tier we labelled
 *              it as needing, input tokens actually sent, gateway overhead.
 *   MODELLED   output length (the labelled length for each intent, the same
 *              for baseline and Recall) and the provider prompt-cache
 *              behaviour (simulated by the mock as documented by providers).
 *   NOT MEASURED  answer quality. Only --live can measure it.
 */
process.env.RECALL_MOCK_LATENCY = process.env.RECALL_MOCK_LATENCY || '0';
process.removeAllListeners('warning');
const fs = require('node:fs');
const path = require('node:path');
const { createGateway } = require('../src/server');
const pricing = require('../src/pricing');
const F = require('../src/formats');
const { percentile } = require('../src/util/stats');
const { AnswerStore } = require('../../src/lib/answers.js');

const args = process.argv.slice(2);
const LIVE = args.includes('--live');
// Test hook: run the --live code path against the mock models (scores are fake).
const LIVE_MOCK = LIVE && process.env.BENCH_LIVE_MOCK === '1';
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : def;
};
const SEED = Number(opt('seed', 7));
const QA = Number(opt('requests', LIVE ? 120 : 600));
const OUT_DIR = path.join(__dirname, 'results');
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'prompts.json'), 'utf8'));
const SYSTEM = 'You are a helpful assistant. Answer clearly and concisely.';
const RANK = { small: 0, medium: 1, large: 2, frontier: 3 };

// ---- deterministic randomness --------------------------------------------------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- the workload ----------------------------------------------------------------
function oneOff(rand, used) {
  const T = data.oneOffTemplates;
  for (let tries = 0; tries < 1000; tries++) {
    const tpl = T.templates[Math.floor(rand() * T.templates.length)];
    const prompt = tpl.t.replace(/\{(\w+)\}/g, (_, k) => T.slots[k][Math.floor(rand() * T.slots[k].length)]);
    if (used.has(prompt)) continue;
    used.add(prompt);
    return { kind: 'oneoff', label: 'oneoff:' + prompt, tier: tpl.tier, out: tpl.out, prompt };
  }
  throw new Error('ran out of one-off prompts');
}

/**
 * @param {number} seed
 * @param {number} oneOffShare share of Q&A requests that are one-off questions
 */
function workload(seed, oneOffShare = 0) {
  const rand = rng(seed);
  const used = new Set();
  const pick = (list) => list[Math.floor(rand() * list.length)];
  // Long-tail popularity (Zipf, s = 1.1) over the intents, in a shuffled order.
  const order = [...data.clusters].sort(() => rand() - 0.5);
  const weights = order.map((_, i) => 1 / Math.pow(i + 1, 1.1));
  const total = weights.reduce((a, b) => a + b, 0);
  const zipf = () => {
    let r = rand() * total;
    for (let i = 0; i < order.length; i++) if ((r -= weights[i]) <= 0) return order[i];
    return order[order.length - 1];
  };

  const items = [];
  for (let i = 0; i < QA; i++) {
    if (rand() < oneOffShare) {
      items.push(oneOff(rand, used));
      continue;
    }
    const c = zipf();
    items.push({ kind: 'qa', label: c.id, tier: c.tier, out: c.out, prompt: pick(c.prompts) });
  }
  // Near-miss pairs, scattered through the stream (first one, later the other).
  data.nearMisses.forEach(([a, b], i) => {
    const at = Math.floor(rand() * items.length);
    items.splice(at, 0, { kind: 'near', label: `near${i}a`, tier: 'small', out: 120, prompt: a });
    const later = at + 1 + Math.floor(rand() * (items.length - at));
    items.splice(later, 0, { kind: 'near', label: `near${i}b`, tier: 'small', out: 120, prompt: b });
  });
  return items;
}

/** Multi-turn chats: each turn re-sends the whole history, like a chat app. */
function conversations(seed, count = 4, turns = LIVE ? 6 : 18) {
  const rand = rng(seed + 1);
  const words = 'the a model request answer cache system data value user service result step process example code table query index token context memory latency budget'.split(' ');
  const filler = (tokens) => Array.from({ length: Math.round(tokens * 0.75) }, () => words[Math.floor(rand() * words.length)]).join(' ');
  const chats = [];
  for (let c = 0; c < count; c++) {
    const pool = [...data.clusters].sort(() => rand() - 0.5).slice(0, turns);
    chats.push(pool.map((cl, t) => ({ kind: 'chat', label: `chat${c}-turn${t}`, intent: cl.id, tier: cl.tier, out: cl.out, prompt: cl.prompts[0], reply: filler(cl.out) })));
  }
  return chats;
}

function body(format, model, messages) {
  if (format === 'anthropic') return { model, max_tokens: 2048, system: SYSTEM, messages: [...messages] };
  return { model, messages: [{ role: 'system', content: SYSTEM }, ...messages] };
}

// ---- one scenario ------------------------------------------------------------------
async function scenario(sc, items, chats, wl) {
  const gw = createGateway({
    config: { mock: !LIVE || LIVE_MOCK, dataDir: ':memory:', quality: { shadowRate: LIVE ? 1 : 0 }, ...(sc.routing === false ? { routing: { enabled: false } } : {}) },
    log: { info() {}, warn() {}, error() {} },
    configFile: '/nonexistent.json',
    env: LIVE && !LIVE_MOCK ? process.env : {},
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${addr.port}${sc.format === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'}`;
  const sent = [];
  const send = async (item, messages) => {
    const b = body(sc.format, sc.model, messages);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const json = await r.json();
    if (!r.ok) throw new Error(`${r.status}: ${JSON.stringify(json).slice(0, 200)}`);
    const text = F.responseText(sc.format, json);
    sent.push({ item, body: b, id: r.headers.get('x-recall-request-id') });
    return text;
  };

  for (const item of items) await send(item, [{ role: 'user', content: item.prompt }]);
  for (const chat of chats) {
    const history = [];
    for (const turn of chat) {
      history.push({ role: 'user', content: turn.prompt });
      const answer = await send(turn, history);
      history.push({ role: 'assistant', content: LIVE ? answer : turn.reply });
    }
  }
  if (LIVE) await waitForShadow(gw);

  // Which intent each cached answer belongs to.
  const labelOf = new Map();
  // (Chats ask the same intents, so correctness is judged by intent, not by request.)
  const intent = (item) => item.intent || item.label;
  for (const s of sent) if (!labelOf.has(F.lastUserText(sc.format, s.body))) labelOf.set(F.lastUserText(sc.format, s.body), intent(s.item));
  const seen = new Set();
  const rows = [];
  for (const s of sent) {
    const row = gw.db.get('SELECT * FROM requests WHERE id = ?', s.id);
    const hit = row.cache === 'exact' || row.cache === 'semantic';
    let servedFrom = null;
    if (hit && row.cache_entry) {
      const e = gw.db.get('SELECT prompt FROM cache_entries WHERE id = ?', row.cache_entry);
      servedFrom = e ? labelOf.get(e.prompt) || '?' : '?';
    }
    const repeat = s.item.kind !== 'chat' && seen.has(s.item.label);
    seen.add(s.item.label);
    const out = s.item.out;
    const baselineInput = F.estimateInput(sc.format, s.body);
    const baseline = LIVE ? row.baseline_cost : pricing.cost(sc.model, { input: baselineInput, output: out });
    let cost = row.cost;
    if (!LIVE && !hit) cost = row.cost - pricing.cost(row.model, { output: row.output_tokens }) + pricing.cost(row.model, { output: out });
    rows.push({
      kind: s.item.kind, label: s.item.label, tier: s.item.tier, repeat, hit, cacheKind: row.cache,
      wrongHit: hit && servedFrom !== intent(s.item), model: row.model, escalated: !!row.escalated,
      baseline, cost, latency: row.latency_ms, inOrig: baselineInput,
      inSent: hit ? 0 : Math.max(0, baselineInput - Math.max(0, (row.est_original_tokens || 0) - (row.est_sent_tokens || 0))),
      servedFrom,
      cacheRead: row.cache_read_tokens,
    });
  }
  if (process.env.BENCH_DEBUG) for (const r of rows.filter((x) => x.wrongHit)) console.error('WRONG', sc.model, r.label, '<-', r.servedFrom, r.cacheKind);
  const evals = LIVE ? gw.db.all("SELECT * FROM shadow_evals WHERE status = 'done'") : [];
  await gw.close();
  return { workload: wl.name, ...summarize(sc, rows, evals) };
}

async function waitForShadow(gw) {
  for (let i = 0; i < 600; i++) {
    const r = gw.db.get("SELECT COUNT(*) AS n FROM shadow_evals WHERE status = 'running'");
    if (!r.n && !gw.quality.queue.length && !gw.quality.running) return;
    await new Promise((r2) => setTimeout(r2, 1000));
  }
}

function summarize(sc, rows, evals) {
  const sum = (list, f) => list.reduce((a, r) => a + f(r), 0);
  const qa = rows.filter((r) => r.kind !== 'chat');
  const chat = rows.filter((r) => r.kind === 'chat');
  const reqRank = RANK[(pricing.lookup(sc.model) || {}).tier];
  const misses = rows.filter((r) => !r.hit);
  const routed = misses.map((r) => ({ ...r, servedRank: RANK[(pricing.lookup(r.model) || {}).tier], need: Math.min(RANK[r.tier], reqRank) }));
  const hits = rows.filter((r) => r.hit);
  const repeats = qa.filter((r) => r.repeat);
  const near = rows.filter((r) => r.kind === 'near');
  return {
    scenario: sc.name,
    model: sc.model,
    requests: rows.length,
    cost: {
      baseline: sum(rows, (r) => r.baseline),
      recall: sum(rows, (r) => r.cost),
      qaBaseline: sum(qa, (r) => r.baseline),
      qaRecall: sum(qa, (r) => r.cost),
      chatBaseline: sum(chat, (r) => r.baseline),
      chatRecall: sum(chat, (r) => r.cost),
    },
    cache: {
      repeatShare: repeats.length / qa.length,
      hits: hits.length,
      hitRate: hits.length / qa.length,
      repeatsCaught: repeats.filter((r) => r.hit && !r.wrongHit).length / (repeats.length || 1),
      wrongHits: hits.filter((r) => r.wrongHit).length,
      nearMissWrongHits: near.filter((r) => r.wrongHit).length,
      nearMissPairs: near.length / 2,
    },
    routing: {
      misses: routed.length,
      downgraded: routed.filter((r) => r.servedRank < reqRank).length,
      underRouted: routed.filter((r) => r.servedRank < r.need).length,
      hardToSmall: routed.filter((r) => r.tier === 'large' && r.servedRank === 0).length,
      hard: routed.filter((r) => r.tier === 'large').length,
      escalated: routed.filter((r) => r.escalated).length,
      byModel: Object.entries(routed.reduce((m, r) => ({ ...m, [r.model]: (m[r.model] || 0) + 1 }), {})),
    },
    tokens: {
      chatOriginal: sum(chat, (r) => r.inOrig),
      chatSent: sum(chat, (r) => r.inSent),
      chatCacheRead: sum(chat, (r) => r.cacheRead),
    },
    latency: {
      hitP50: percentile(hits.map((r) => r.latency), 50),
      hitP95: percentile(hits.map((r) => r.latency), 95),
      missOverheadP50: LIVE ? null : percentile(misses.map((r) => r.latency), 50),
      missOverheadP95: LIVE ? null : percentile(misses.map((r) => r.latency), 95),
    },
    quality: LIVE
      ? { evaluated: evals.length, avgScore: evals.length ? sum(evals, (e) => e.score || 0) / evals.length : null, equivalent: evals.filter((e) => e.score >= 8).length, worse: evals.filter((e) => e.score < 5).length }
      : null,
  };
}

/** The browser extension's saved-answer matcher, on the same prompts. */
function extensionReuse(items) {
  const store = new AnswerStore();
  let offered = 0;
  let wrong = 0;
  let repeats = 0;
  const seen = new Set();
  const byPrompt = new Map();
  for (const it of items) {
    const repeat = seen.has(it.label);
    if (repeat) repeats++;
    const r = store.find(it.prompt);
    if (r.entry) {
      offered++;
      if (byPrompt.get(r.entry.prompt) !== it.label) wrong++;
    } else {
      store.add({ site: 'chatgpt', prompt: it.prompt, answer: `Answer for ${it.label}: ` + 'x'.repeat(40) });
      byPrompt.set(it.prompt, it.label);
    }
    seen.add(it.label);
  }
  return { requests: items.length, repeats, offered, correct: offered - wrong, wrong };
}

// ---- report ---------------------------------------------------------------------------
const usd = (n) => (n < 1 ? '$' + n.toFixed(4) : '$' + n.toFixed(2));
const pct = (n) => (n == null ? 'n/a' : (n * 100).toFixed(1) + '%');
const saved = (b, r) => (b ? 1 - r / b : 0);

function markdown(results, ext, meta) {
  const L = [];
  L.push(`# Recall benchmark results`, '');
  L.push(`Mode: **${meta.live ? 'live (real models)' : 'offline (mock models, no API calls)'}** · seed ${meta.seed} · ${meta.date} · prices as of ${pricing.PRICES_AS_OF}`, '');
  L.push('Each workload: ' + `${meta.qa} Q&A requests, ${data.nearMisses.length} near-miss pairs, and ${meta.chats} multi-turn chats of ${meta.turns} turns. ` +
    `Repeat-heavy draws every question from ${data.clusters.length} intents (long-tail popularity, 2-4 wordings each). Mixed makes 40% of questions one-offs that never repeat, many of them deliberately look-alike.`, '');
  L.push('| Workload | Scenario | Baseline cost | With Recall | Saved | Q&A saved | Chats saved |', '|---|---|---:|---:|---:|---:|---:|');
  for (const r of results) {
    L.push(`| ${r.workload} | ${r.scenario} | ${usd(r.cost.baseline)} | ${usd(r.cost.recall)} | **${pct(saved(r.cost.baseline, r.cost.recall))}** | ${pct(saved(r.cost.qaBaseline, r.cost.qaRecall))} | ${pct(saved(r.cost.chatBaseline, r.cost.chatRecall))} |`);
  }
  L.push('', '### Cache', '', '| Workload | Scenario | Repeats in traffic | Served from cache | Repeats caught | Wrong answers served | Near-miss pairs confused |', '|---|---|---:|---:|---:|---:|---:|');
  for (const r of results) L.push(`| ${r.workload} | ${r.scenario} | ${pct(r.cache.repeatShare)} | ${pct(r.cache.hitRate)} | ${pct(r.cache.repeatsCaught)} | ${r.cache.wrongHits} | ${r.cache.nearMissWrongHits} of ${r.cache.nearMissPairs} |`);
  L.push('', '### Routing (requests not served from cache)', '', '| Workload | Scenario | Sent to a cheaper model | Below the tier we labelled as needed | Hard tasks sent to the small model | Escalated | Models used |', '|---|---|---:|---:|---:|---:|---|');
  for (const r of results) L.push(`| ${r.workload} | ${r.scenario} | ${r.routing.downgraded} of ${r.routing.misses} | ${r.routing.underRouted} | ${r.routing.hardToSmall} of ${r.routing.hard} | ${r.routing.escalated} | ${r.routing.byModel.map(([m, n]) => `${m} ${n}`).join(', ')} |`);
  L.push('', '### Long chats', '', '| Scenario | Input tokens as sent by the app | Sent after optimisation | Read from provider cache |', '|---|---:|---:|---:|');
  for (const r of results.filter((x, i) => i < results.length / 2)) L.push(`| ${r.scenario} | ${r.tokens.chatOriginal.toLocaleString('en-US')} | ${r.tokens.chatSent.toLocaleString('en-US')} | ${r.tokens.chatCacheRead.toLocaleString('en-US')} |`);
  L.push('', '### Latency', '', '| Scenario | Cache hit p50 / p95 | Gateway overhead on a miss p50 / p95 |', '|---|---:|---:|');
  for (const r of results.filter((x, i) => i < results.length / 2)) L.push(`| ${r.scenario} | ${r.latency.hitP50} / ${r.latency.hitP95} ms | ${r.latency.missOverheadP50 == null ? 'n/a' : `${r.latency.missOverheadP50} / ${r.latency.missOverheadP95} ms`} |`);
  L.push('', '### Answer quality', '');
  if (meta.live) {
    L.push('| Workload | Scenario | Answers judged | Equivalent or better (8+/10) | Worse (<5/10) | Average score |', '|---|---|---:|---:|---:|---:|');
    for (const r of results) L.push(`| ${r.workload} | ${r.scenario} | ${r.quality.evaluated} | ${r.quality.equivalent} | ${r.quality.worse} | ${r.quality.avgScore == null ? 'n/a' : r.quality.avgScore.toFixed(2)} |`);
  } else {
    L.push('Not measured in offline mode: mock models do not write real answers. Run `npm run bench -- --live` with API keys to have a judge model compare every routed or cached answer with the requested model\'s answer.');
  }
  L.push('', '### Browser extension: saved-answer reuse (same prompts, no model involved)', '');
  L.push(`${ext.requests} questions, ${ext.repeats} of them repeats of an earlier intent. Saved answers offered: ${ext.offered} (${ext.correct} correct, ${ext.wrong} wrong).`);
  return L.join('\n') + '\n';
}

async function main() {
  if (LIVE && !LIVE_MOCK && !process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    console.error('--live needs ANTHROPIC_API_KEY and/or OPENAI_API_KEY.');
    process.exit(1);
  }
  const workloads = [
    { name: 'Repeat-heavy (support bot, FAQ)', oneOff: 0 },
    { name: 'Mixed (general assistant)', oneOff: 0.4 },
  ];
  const chats = conversations(SEED);
  let scenarios = [
    { name: 'Claude app on Sonnet 5.5', format: 'anthropic', model: 'claude-sonnet-5-5' },
    { name: 'Same, routing off (cache and prompt levers only)', format: 'anthropic', model: 'claude-sonnet-5-5', routing: false },
    { name: 'Claude app on Opus 5.5', format: 'anthropic', model: 'claude-opus-5-5' },
    { name: 'OpenAI app on GPT-6.2 Sol', format: 'openai', model: 'gpt-6.2-sol' },
  ];
  if (LIVE && !LIVE_MOCK) scenarios = scenarios.filter((s) => (s.format === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY) && s.model !== 'claude-opus-5-5');
  const results = [];
  let ext = null;
  for (const wl of workloads) {
    const items = workload(SEED, wl.oneOff);
    for (const sc of scenarios) {
      process.stderr.write(`running: ${wl.name} / ${sc.name}…\n`);
      results.push(await scenario(sc, items, chats, wl));
    }
    if (!ext) ext = extensionReuse(items);
  }
  const meta = { live: LIVE, seed: SEED, date: new Date().toISOString().slice(0, 10), qa: QA, chats: chats.length, turns: chats[0].length };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const name = LIVE_MOCK ? 'live-mock-test' : LIVE ? 'live' : 'offline';
  fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify({ meta, results, extension: ext }, null, 2) + '\n');
  const md = markdown(results, ext, meta);
  fs.writeFileSync(path.join(OUT_DIR, `${name}.md`), md);
  console.log(md);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
