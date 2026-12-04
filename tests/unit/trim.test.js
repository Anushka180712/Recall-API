const test = require('node:test');
const assert = require('node:assert/strict');
const { trim, tokens } = require('../../src/lib/trim.js');

test('removes greetings, polite openers and sign-offs, and turns the question into an instruction', () => {
  const r = trim('Hi ChatGPT! I hope you are doing well. Could you please explain how closures work in JavaScript? Thanks so much in advance!');
  assert.equal(r.text, 'Explain how closures work in JavaScript.');
  assert.equal(r.savedWords, 16);
  assert.ok(r.savedTokens > 0);
  assert.deepEqual(r.edits, ['greeting', 'small talk', 'polite opener', 'sign-off']);
});

test('keeps the question mark when the prompt has several questions', () => {
  assert.equal(trim('Can you compare Postgres and MySQL? Which one is faster for writes?').text, 'Compare Postgres and MySQL? Which one is faster for writes?');
});

test('removes filler words, repeated sentences and extra blank lines', () => {
  const r = trim('Hello Claude, I was wondering if you could basically summarize this:\n\n\n\nThe build fails on CI.   The build fails on CI.\nThanks!');
  assert.equal(r.text, 'Summarize this:\n\nThe build fails on CI.');
});

test('never touches code, inline code or quoted text', () => {
  const code = 'Please fix this failing test:\n```js\nconst  x = 1; // thanks!\n\n\n\nreturn  x;\n```\nthanks';
  const r = trim(code);
  assert.ok(r.text.includes('const  x = 1; // thanks!\n\n\n\nreturn  x;'));
  assert.ok(r.text.startsWith('Fix this failing test:'));
  assert.equal(trim('Translate "hey there, thanks so much" to French').text, 'Translate "hey there, thanks so much" to French');
  assert.ok(trim('Why does `basically()` return null?').text.includes('`basically()`'));
});

test('leaves short, already-tight, thank-you-only and non-English prompts alone', () => {
  for (const s of ['thanks!', 'Explain closures in JS', 'Explique comment fonctionne la photosynthèse s il vous plaît', 'クロージャとは何ですか', '']) {
    const r = trim(s);
    assert.equal(r.changed, false, s);
    assert.equal(r.savedWords, 0);
  }
});

test('an opener with nothing after it is kept', () => {
  assert.equal(trim('Can you help me?').text, 'Can you help me?');
});

test('token estimate is about four characters per token', () => {
  assert.equal(tokens('abcdefgh'), 2);
  assert.equal(tokens(''), 0);
});
