const test = require('node:test');
const assert = require('node:assert/strict');
const { AnswerStore, conflict, LIMITS } = require('../../src/lib/answers.js');

const ANSWER = 'A closure is a function bundled with references to its surrounding state, so it can use variables from the scope where it was created.';

function store() {
  const s = new AnswerStore();
  s.add({ site: 'chatgpt', conversationId: 'c1', url: 'https://chatgpt.com/c/c1', prompt: 'How do closures work in JavaScript?', answer: ANSWER, at: 1000 });
  s.add({ site: 'claude', conversationId: 'k1', prompt: 'Convert 5 km to miles', answer: '5 km is about 3.11 miles, since one kilometre is 0.621 miles.', at: 2000 });
  return s;
}

test('finds a saved answer for a reworded question', () => {
  const r = store().find('how do javascript closures work', { threshold: 0.7 });
  assert.equal(r.reason, 'match');
  assert.equal(r.entry.conversationId, 'c1');
  assert.ok(r.score >= 0.7);
});

test('never reuses an answer when numbers, quotes or negation differ', () => {
  const s = store();
  assert.equal(s.find('Convert 50 km to miles', { threshold: 0.5 }).reason, 'different-numbers');
  assert.equal(conflict('Why is "foo" slow?', 'Why is "bar" slow?'), 'different-quoted-text');
  assert.equal(conflict('Should I use React?', 'Should I not use React?'), 'negation-mismatch');
  assert.equal(conflict('Convert 5 km to miles', 'convert 5 km into miles'), null);
});

test('skips follow-ups, time-sensitive and "give me a new one" prompts via the policy precheck', () => {
  const s = store();
  assert.notEqual(s.find('make it shorter').reason, 'match');
  assert.equal(s.find('What is the latest news about JavaScript closures today?').entry, null);
  assert.equal(s.find('Give me a different answer: how do closures work in JavaScript?').entry, null);
});

test('crossSite=false keeps each site to its own answers', () => {
  const s = store();
  assert.equal(s.find('How do closures work in JavaScript?', { site: 'claude', settings: { crossSite: false } }).entry, null);
  assert.ok(s.find('How do closures work in JavaScript?', { site: 'claude' }).entry);
});

test('refreshes instead of duplicating, ignores tiny answers and pasted documents', () => {
  const s = store();
  assert.equal(s.add({ site: 'chatgpt', prompt: 'How do closures work in JavaScript?', answer: ANSWER + ' More.', at: 5000 }), true);
  assert.equal(s.entries.length, 2);
  assert.equal(s.add({ site: 'chatgpt', prompt: 'hi', answer: 'Hello!' }), false);
  assert.equal(s.add({ site: 'chatgpt', prompt: 'x'.repeat(LIMITS.promptChars + 1), answer: ANSWER }), false);
});

test('stays within its size limits, keeping recently used answers', () => {
  const s = new AnswerStore();
  for (let i = 0; i < LIMITS.entries + 20; i++) s.add({ site: 'chatgpt', prompt: `Question number ${i} about topic ${i}`, answer: ANSWER, at: 1000 + i });
  assert.equal(s.entries.length, LIMITS.entries);
  assert.ok(!s.entries.some((e) => e.prompt === 'Question number 0 about topic 0'));
  const long = new AnswerStore();
  long.add({ site: 'chatgpt', prompt: 'Write a very long essay about rivers', answer: 'x'.repeat(LIMITS.answerChars + 50) });
  assert.equal(long.entries[0].answer.length, LIMITS.answerChars + 1);
});

test('round-trips through JSON, and forgets deleted chats', () => {
  const s = store();
  s.markUsed(s.entries[0].id, 9000);
  const back = AnswerStore.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(back.entries.length, 2);
  assert.equal(back.entries[0].uses, 1);
  assert.equal(back.forgetConversations(['c1']), 1);
  assert.deepEqual(back.stats(), { answers: 1, bySite: { claude: 1 } });
  assert.equal(AnswerStore.fromJSON({ v: 99 }).entries.length, 0);
});

test('names and reversed comparisons block reuse; paraphrases with the same names do not', () => {
  assert.equal(conflict("Translate 'good morning' into French", "Translate 'good morning' into German"), 'different-names');
  assert.equal(conflict('What is the capital of Australia?', 'What is the capital of Austria?'), 'different-names');
  assert.equal(conflict('Is Python faster than JavaScript?', 'Is JavaScript faster than Python?'), 'reversed-comparison');
  assert.equal(conflict('TCP vs UDP, what is the difference?', 'What is the difference between TCP and UDP?'), null);
  assert.equal(conflict('How do I reverse a list in Python?', 'python: how to reverse a list'), null);
});
