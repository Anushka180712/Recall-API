/*
 * Free-plan helpers (src/content/saver.js) on ChatGPT and Claude: saved
 * answers, the Trim button, the long-chat hint and the savings counter.
 * Run with `npm run test:e2e`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { launch, typePrompt, recall, waitForRecall, ORIGIN, CLAUDE } = require('./harness.js');

const saver = (page, testid) => page.locator(`recall-saver [data-testid="${testid}"]`);
const settle = (page, ms = 2000) => page.waitForTimeout(ms);

async function claudeType(page, text) {
  const box = page.locator('[data-testid="chat-input"]');
  await box.click();
  await box.evaluate((el) => (el.textContent = ''));
  await page.keyboard.type(text);
}

async function claudeAsk(env, text) {
  const { page } = env;
  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached', timeout: 10000 });
  await claudeType(page, text);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/chat\//);
  await page.locator('.font-claude-response[data-is-streaming="false"]').last().waitFor();
  await settle(page, 4000); // saved once the answer stops changing (two 1.5 s ticks)
}

async function savings(env) {
  const popup = await env.context.newPage();
  await popup.goto(`chrome-extension://${env.extensionId}/src/popup/popup.html`);
  await popup.locator('#sv-total').waitFor();
  await popup.waitForTimeout(300);
  const out = {
    week: await popup.locator('#sv-week').innerText(),
    total: await popup.locator('#sv-total').innerText(),
    answers: await popup.locator('#sv-answers').innerText(),
    words: await popup.locator('#sv-words').innerText(),
  };
  await popup.close();
  return out;
}

test('Claude: a repeat question is answered from the saved answer, without sending a message', async (t) => {
  const env = await launch();
  t.after(env.close);
  const { page, claude } = env;

  await claudeAsk(env, 'What is the difference between TCP and UDP?');
  assert.equal(claude.sends.length, 1);

  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });
  await claudeType(page, 'difference between UDP and TCP');
  await page.keyboard.press('Enter');

  await saver(page, 'recall-saved-dialog').waitFor();
  assert.equal(claude.sends.length, 1, 'the repeat was NOT sent');
  assert.match(await saver(page, 'recall-answer-text').innerText(), /Claude's answer to: What is the difference between TCP and UDP/);

  await saver(page, 'recall-saved-use').click();
  await saver(page, 'recall-saved-one').waitFor();
  assert.equal(claude.sends.length, 1);
  assert.equal((await page.locator('[data-testid="chat-input"]').innerText()).trim(), '');

  const s = await savings(env);
  assert.equal(s.week, '1');
  assert.match(s.total, /All time: 1 saved \(Claude 1\)/);
  assert.equal(s.answers, '1');
});

test('Claude: "Ask anyway" sends; numbers that differ never reuse an answer', async (t) => {
  const env = await launch();
  t.after(env.close);
  const { page, claude } = env;

  await claudeAsk(env, 'How many minutes are in 3 hours and why?');
  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });

  await claudeType(page, 'How many minutes are in 5 hours and why?');
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/chat\//);
  assert.equal(claude.sends.length, 2, 'different numbers: sent normally');

  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });
  await claudeType(page, 'how many minutes are in 3 hours, and why');
  await page.keyboard.press('Enter');
  await saver(page, 'recall-saved-dialog').waitFor();
  await saver(page, 'recall-saved-ask').click();
  await page.waitForURL(/\/chat\//);
  assert.equal(claude.sends.length, 3);
});

test('an answer saved on ChatGPT is offered on Claude, and ChatGPT’s redirect dialog shows it too', async (t) => {
  const env = await launch();
  t.after(env.close);
  const { page, server, claude } = env;

  await page.goto(`${ORIGIN}/`);
  await waitForRecall(page);
  await typePrompt(page, 'How do I center a div with flexbox?');
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/c\//);
  await settle(page, 4000);

  // ChatGPT: the redirect dialog now includes the saved answer.
  await page.goto(`${ORIGIN}/`);
  await waitForRecall(page);
  await typePrompt(page, 'center a div with flexbox');
  await page.keyboard.press('Enter');
  await recall(page, 'recall-dialog').waitFor();
  assert.match(await recall(page, 'recall-answer').innerText(), /Answer to: How do I center a div with flexbox\?/);
  await recall(page, 'recall-open-top').click();
  await page.waitForURL(/\/c\//);
  assert.equal(server.sends.length, 1);

  // Claude: the same question is answered from what ChatGPT said.
  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });
  await claudeType(page, 'How do I center a div with flexbox?');
  await page.keyboard.press('Enter');
  await saver(page, 'recall-saved-dialog').waitFor();
  assert.match(await saver(page, 'recall-answer').innerText(), /ChatGPT/);
  await saver(page, 'recall-saved-use').click();
  assert.equal(claude.sends.length, 0);

  const s = await savings(env);
  assert.equal(s.week, '2');
});

test('Trim: removes greetings and sign-offs on request, and can be undone', async (t) => {
  const env = await launch();
  t.after(env.close);
  const { page } = env;
  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });

  await claudeType(page, 'Hi Claude! I hope you are doing well. Could you please explain how vaccines train the immune system? Thanks so much in advance!');
  const chip = saver(page, 'recall-trim-chip');
  await chip.waitFor();
  assert.match(await chip.innerText(), /Trim\s*−16 words/);
  await chip.click();
  assert.equal((await page.locator('[data-testid="chat-input"]').innerText()).trim(), 'Explain how vaccines train the immune system.');
  await saver(page, 'recall-trimmed').waitFor();
  assert.equal((await savings(env)).words, '16');

  await saver(page, 'recall-trimmed').getByRole('button', { name: 'Undo' }).click();
  assert.match(await page.locator('[data-testid="chat-input"]').innerText(), /^Hi Claude!/);

  // Already tight: no button.
  await claudeType(page, 'Explain how vaccines train the immune system');
  await page.waitForTimeout(500);
  assert.equal(await chip.count(), 0);
});

test('long chats get a one-time hint to continue in a fresh chat', async (t) => {
  const env = await launch();
  t.after(env.close);
  const { page, claude } = env;
  const big = 'Here is a long part of the discussion about the architecture. '.repeat(400); // ~25k chars
  claude.addChat({ id: '00000099-long-chat', title: 'Architecture', messages: [{ role: 'user', text: 'Start' }, { role: 'assistant', text: big }] });
  await page.goto(`${CLAUDE}/new`);
  await page.locator('recall-saver').waitFor({ state: 'attached' });
  // Lower the threshold from an extension page (the page itself can't reach extension storage).
  const popup = await env.context.newPage();
  await popup.goto(`chrome-extension://${env.extensionId}/src/popup/popup.html`);
  await popup.evaluate(() => new Promise((r) => globalThis.chrome.storage.sync.get('recall.settings', (o) => globalThis.chrome.storage.sync.set({ 'recall.settings': { ...(o['recall.settings'] || {}), longChatTokens: 5000 } }, r))));
  await popup.close();

  await page.goto(`${CLAUDE}/chat/00000099-long-chat`);
  const hint = saver(page, 'recall-long-chat');
  await hint.waitFor({ timeout: 8000 });
  assert.match(await hint.innerText(), /about 6k tokens long\. Claude re-reads all of it/);
  await hint.getByRole('button', { name: 'Write a summary request' }).click();
  assert.match(await page.locator('[data-testid="chat-input"]').innerText(), /^Summarize our conversation/);
});
