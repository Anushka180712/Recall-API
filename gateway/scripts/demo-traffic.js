'use strict';
/*
 * Sends a realistic mix of requests through a running gateway so the
 * dashboard has something to show: repeated and re-worded questions (cache),
 * easy and hard prompts (routing), long conversations (optimisation), a
 * batch job, streaming calls and a few failures.
 */
const QUESTIONS = [
  'How do I reverse a linked list in Python?',
  'What is the capital of Australia?',
  'Translate "good morning, see you at the station" into French.',
  'Summarize the main causes of the French Revolution in three bullet points.',
  'Explain the difference between TCP and UDP.',
  'Fix the grammar: "me and him goes to the store yesterday"',
  'Classify the sentiment of this review: "The battery died after two days, very disappointed."',
  'What does HTTP status 429 mean?',
  'Write a haiku about autumn rain.',
  'Define idempotency in REST APIs.',
];
const REWORDED = [
  'how do i reverse a linked list in python',
  'Python: how to reverse a linked list?',
  'What is the difference between TCP and UDP?',
  'Explain the difference between UDP and TCP',
  'what does http status code 429 mean',
  'What is the capital city of Australia?',
];
const HARD = [
  'Design a multi-region, active-active architecture for a payments ledger. Discuss consistency trade-offs, failure modes and how you would test it step by step.',
  'Prove that the square root of 2 is irrational, then generalise the proof to any non-square integer.',
  'Debug this: my Node.js service has a memory leak under load; heap snapshots show retained closures in an EventEmitter. Walk through a thorough diagnosis.',
  'Analyze the trade-offs between event sourcing and CRUD for an inventory system with 50k writes per second, and recommend a strategy.',
  'Refactor a 2,000 line legacy billing module into testable services. Give a detailed, step-by-step plan with risks.',
];
const SYSTEM = 'You are a concise, accurate assistant for a software company. Answer clearly. '.repeat(60);

function pick(a) { return a[Math.floor(Math.random() * a.length)]; }

async function call(base, path, body, headers = {}) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (body.stream) { await r.text(); return r; }
  return r.json().catch(() => null);
}

async function seed(base, { count = 160 } = {}) {
  const jobs = [];
  for (let i = 0; i < count; i++) {
    const r = Math.random();
    const anthropic = Math.random() < 0.5;
    let q;
    if (r < 0.35) q = pick(QUESTIONS);
    else if (r < 0.55) q = pick(REWORDED);
    else if (r < 0.75) q = pick(HARD);
    else q = pick(QUESTIONS) + ' Please keep it short.';
    const stream = Math.random() < 0.2;
    const long = Math.random() < 0.25;
    const history = long
      ? Array.from({ length: 6 }, (_, k) => [{ role: 'user', content: `Earlier question ${k}:   ${pick(QUESTIONS)}\n\n\n\n` }, { role: 'assistant', content: 'Earlier answer. '.repeat(40) }]).flat()
      : [];
    if (anthropic) {
      jobs.push(() => call(base, '/v1/messages', { model: pick(['claude-opus-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'auto']), max_tokens: 1024, system: long ? SYSTEM : undefined, stream, messages: [...history, { role: 'user', content: q }] }));
    } else {
      const msgs = [...(long ? [{ role: 'system', content: SYSTEM }] : []), ...history, { role: 'user', content: q }];
      jobs.push(() => call(base, '/v1/chat/completions', { model: pick(['gpt-6.2-astra', 'gpt-6.2-sol', 'auto']), stream, messages: msgs }));
    }
  }
  // Run a few at a time.
  const queue = jobs.slice();
  await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await queue.shift()().catch(() => {}); }));

  // A batch job (non-urgent work), half of it duplicated.
  const reqs = QUESTIONS.concat(QUESTIONS.slice(0, 5)).map((q, i) => ({ custom_id: 'doc-' + i, body: { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Tag this support ticket topic in one word: ' + q }] } }));
  await call(base, '/v1/recall/batches', { requests: reqs });
  await fetch(base + '/api/batches/flush', { method: 'POST' }).catch(() => {});
  await fetch(base + '/api/batches/flush', { method: 'POST' }).catch(() => {});
  // A couple of failures so error tracking has data.
  await call(base, '/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'MOCK_ERROR please' }] });
}

/**
 * Sample data only: spread the seeded requests over the last `hours` so the
 * dashboard's charts have a shape. Never used on real traffic.
 */
function spreadDemoTimes(db, hours = 24) {
  const rows = db.all('SELECT id FROM requests ORDER BY ts');
  const now = Date.now();
  const span = hours * 3600e3;
  rows.forEach((r, i) => {
    // Busier during the day, quieter at night.
    const f = i / Math.max(1, rows.length - 1);
    const t = now - span + f * span - Math.random() * (span / rows.length);
    db.run('UPDATE requests SET ts = ? WHERE id = ?', Math.round(Math.min(now, t)), r.id);
  });
  db.run('UPDATE shadow_evals SET ts = ts - CAST(abs(random() % ?) AS INTEGER)', span);
}

module.exports = { seed, spreadDemoTimes };
if (require.main === module) seed(process.argv[2] || 'http://127.0.0.1:8787').then(() => console.log('done'));
