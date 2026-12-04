/*
 * Free-plan helpers for chatgpt.com and claude.ai. No API key needed: this is
 * for people using the normal chat apps, free or paid, where the limit is
 * how many messages (or how much text) you can send in a few hours.
 *
 *   1. Saved answers. Answers you get are kept on this device. When you are
 *      about to ask something you already got an answer to (on either site),
 *      Recall shows that answer first, so you don't spend a message on it.
 *   2. Trim. A small "Trim N words" button above the message box removes
 *      greetings, polite openers, sign-offs and filler (src/lib/trim.js).
 *      You see it happen and can undo it.
 *   3. Long chats. Every new message makes the model re-read the whole chat,
 *      so long chats use up limits much faster. Past a size, Recall suggests
 *      continuing in a fresh chat with a short summary.
 *   4. Savings. Messages not sent, words trimmed and tokens not processed are
 *      counted (locally) and shown in the popup.
 *
 * On ChatGPT the redirect check in content.js runs first; this script only
 * steps in when that check let the message through.
 * Everything fails open: if a site changes its page, it simply works as usual.
 */
(function () {
  'use strict';

  const R = globalThis.Recall;
  const Sites = globalThis.RecallSites;
  const site = Sites && Sites.detect();
  if (!R || !site) return;

  // Same hand-over rule as content.js: the newest copy wins after an update.
  const INSTANCE = Math.random().toString(36).slice(2);
  globalThis.__recallSaverInstance = INSTANCE;
  const superseded = () => globalThis.__recallSaverInstance !== INSTANCE;
  const previousStop = globalThis.__recallSaverStop;

  const page = Sites.create(site);
  const log = R.log.create('saver');
  const t = (key, fallback, subs) => R.i18n.t(key, fallback, subs);
  const tok = R.trim.tokens;
  const store = R.store.createStore();
  const overlay = new globalThis.RecallOverlay({ tag: 'recall-saver' });

  const state = {
    settings: R.settings.sanitize({}),
    answers: new R.answers.AnswerStore(),
    pausedUntil: 0,
    seen: new Set(), // answers already saved during this page's life
    candidate: null, // {key, len}: last answer seen, saved once it stops changing
    saveTimer: 0,
    bypassUntil: 0,
    lastTrimUndo: null,
    nudged: new Set(),
    dirty: false,
  };

  function alive() {
    try {
      return !superseded() && !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  const cleanups = [];
  function on(target, type, fn, capture) {
    const wrapped = (e) => {
      if (!alive()) return stop();
      try {
        fn(e);
      } catch (err) {
        log.error(`${type} handler failed`, { error: err && err.message }); // never block sending
      }
    };
    target.addEventListener(type, wrapped, capture);
    cleanups.push(() => target.removeEventListener(type, wrapped, capture));
  }
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const fn of cleanups.splice(0)) fn();
    overlay.setChip(null);
    overlay.closeModal();
    overlay.host.remove();
  }

  const active = () => state.settings.enabled && state.pausedUntil <= Date.now();

  // ------------------------------------------------------------------ boot
  async function init() {
    try {
      const [settings, json, pausedUntil] = await Promise.all([store.getSettings(), store.getAnswersJSON(), store.getPausedUntil()]);
      state.settings = settings;
      state.answers = R.answers.AnswerStore.fromJSON(json);
      state.pausedUntil = pausedUntil;
    } catch (err) {
      log.warn('could not load saved answers', { error: err && err.message });
    }
    try {
      state.nudged = new Set(JSON.parse(sessionStorage.getItem('recall.nudged') || '[]'));
    } catch {
      /* private mode */
    }
    overlay.mount();
    const timer = setInterval(() => (alive() ? tick() : stop()), 1500);
    cleanups.push(() => clearInterval(timer));
    chrome.storage.onChanged.addListener(onStorage);
    cleanups.push(() => chrome.storage.onChanged.removeListener(onStorage));
    log.info('saver ready', { site: site.id, answers: state.answers.entries.length });
  }

  function onStorage(changes) {
    const K = store.KEYS;
    if (changes[K.settings]) state.settings = R.settings.sanitize(changes[K.settings].newValue);
    if (changes[K.answers] && !state.dirty) state.answers = R.answers.AnswerStore.fromJSON(changes[K.answers].newValue);
    if (changes[K.meta]) state.pausedUntil = (changes[K.meta].newValue || {}).pausedUntil || 0;
  }

  function scheduleSave() {
    state.dirty = true;
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(async () => {
      try {
        await store.saveAnswersJSON(state.answers.toJSON());
      } catch (err) {
        log.warn('could not save answers', { error: err && err.message });
      }
      state.dirty = false;
    }, 800);
  }

  function addSavings(delta) {
    store.addSavings(delta, site.id).catch(() => {});
  }

  // ---------------------------------------------------- 1. learn answers
  function tick() {
    if (!active()) return;
    if (state.settings.saveAnswers && !page.isPrivate() && !page.isStreaming()) learnAnswers();
    if (state.settings.longChatNudge) checkLongChat();
  }

  function learnAnswers() {
    const pairs = page.pairs();
    if (!pairs.length) return;
    const conversationId = page.conversationId();
    const last = pairs[pairs.length - 1];
    let added = 0;
    for (const p of pairs) {
      if (!p.prompt || !p.answer) continue;
      const key = R.text.hash(`${p.prompt}\u0000${p.answer.length}`);
      if (state.seen.has(key)) continue;
      // The newest answer may still be rendering: wait until it stops changing.
      if (p === last) {
        const c = state.candidate;
        if (!c || c.key !== key) {
          state.candidate = { key };
          continue;
        }
      }
      state.seen.add(key);
      if (state.answers.add({ site: site.id, conversationId, url: conversationId ? location.href.split('#')[0] : '', title: page.title(), prompt: p.prompt, answer: p.answer })) added++;
    }
    if (added) {
      log.debug('saved answers', { added, total: state.answers.entries.length });
      scheduleSave();
    }
  }

  // ------------------------------------------------- 3. long-chat nudge
  function checkLongChat() {
    const id = page.conversationId();
    if (!id || state.nudged.has(id) || overlay.isOpen) return;
    const size = page.conversationTokens();
    if (size < state.settings.longChatTokens) return;
    state.nudged.add(id);
    try {
      sessionStorage.setItem('recall.nudged', JSON.stringify([...state.nudged].slice(-50)));
    } catch {
      /* ignore */
    }
    const k = Math.round(size / 1000);
    overlay.toast(
      t('longChat', 'This chat is about {0}k tokens long. {1} re-reads all of it for every new message, so it uses your limit faster. Continuing in a fresh chat with a short summary is cheaper.', [k, site.name]),
      [
        { label: t('notNow', 'Not now') },
        {
          label: t('writeHandoff', 'Write a summary request'),
          primary: true,
          onClick: () => {
            page.setComposerText(t('handoffPrompt', 'Summarize our conversation so far in under 200 words so I can continue it in a new chat: the goal, the key facts and decisions, and what is still open.'));
          },
        },
      ],
      { testid: 'recall-long-chat' }
    );
  }

  // ------------------------------------------------------ 2. trim helper
  let trimTimer = 0;
  function onInput(e) {
    if (!state.settings.trimHelper || !active() || !page.isInComposer(e.target)) return;
    clearTimeout(trimTimer);
    trimTimer = setTimeout(updateChip, 250);
  }

  function updateChip() {
    const box = page.composer();
    const text = page.composerText();
    const r = R.trim.trim(text);
    if (!box || !r.changed || r.savedWords < 3) return overlay.setChip(null);
    overlay.setChip({
      anchor: box,
      label: t('trimLabel', 'Trim'),
      count: t('trimCount', '−{0} words', r.savedWords),
      title: t('trimTip', 'Remove greetings, polite openers, sign-offs and filler words ({0}). Shorter prompts use less of your limit.', [r.edits.join(', ')]),
      onClick: () => applyTrim(text, r),
    });
  }

  function applyTrim(before, r) {
    overlay.setChip(null);
    if (page.composerText() !== before) return updateChip();
    page.setComposerText(r.text);
    addSavings({ words: r.savedWords, tokens: r.savedTokens, trims: 1 });
    overlay.toast(t('trimmed', 'Trimmed {0} words (about {1} tokens).', [r.savedWords, r.savedTokens]), [
      { label: t('undo', 'Undo'), onClick: () => {
        page.setComposerText(before);
        addSavings({ words: -r.savedWords, tokens: -r.savedTokens, trims: -1 });
      } },
    ], { timeout: 6000, testid: 'recall-trimmed' });
  }

  // ------------------------------------------- 1b. offer a saved answer
  function onSendAttempt(e) {
    if (overlay.isOpen || e.defaultPrevented) return;
    overlay.setChip(null);
    if (!active() || !state.settings.reuseAnswers) return;
    if (state.bypassUntil > Date.now()) {
      state.bypassUntil = 0;
      return;
    }
    if (page.isPrivate()) return;
    const prompt = page.composerText().trim();
    if (!prompt) return;
    const found = state.answers.find(prompt, {
      threshold: state.settings.answerThreshold,
      site: site.id,
      settings: state.settings,
    });
    log.debug('saved-answer check', { reason: found.reason, score: found.score });
    if (!found.entry) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    const entry = found.entry;
    overlay.showSavedAnswer({
      prompt,
      entry,
      score: found.score,
      onUse: () => {
        state.answers.markUsed(entry.id);
        scheduleSave();
        page.setComposerText('');
        const saved = tok(prompt) + tok(entry.answer) + (page.conversationId() ? page.conversationTokens() : 0);
        addSavings({ messages: 1, reused: 1, tokens: saved });
        overlay.toast(t('savedOne', 'One message saved. Your limit is untouched.'), [], { timeout: 3500, testid: 'recall-saved-one' });
      },
      onOpen: () => {
        state.answers.markUsed(entry.id);
        scheduleSave();
        addSavings({ messages: 1, reused: 1, tokens: tok(prompt) + tok(entry.answer) });
        if (entry.url) location.assign(entry.url);
      },
      onAskAnyway: () => resend(),
      onWrong: () => {
        state.answers.remove(entry.id);
        scheduleSave();
        resend();
      },
      onCancel: () => {
        const c = page.composer();
        if (c) c.focus();
      },
    });
  }

  function resend() {
    state.bypassUntil = Date.now() + 3000;
    setTimeout(() => {
      const btn = page.sendButton();
      if (btn && !btn.disabled) return btn.click();
      const c = page.composer();
      if (!c) return;
      c.focus();
      c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }, 30);
  }

  on(window, 'keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (!page.isInComposer(e.target)) return;
    onSendAttempt(e);
  }, true);
  on(window, 'click', (e) => {
    if (page.isSendButton(e.target)) onSendAttempt(e);
  }, true);
  on(document, 'input', onInput, true);
  on(window, 'resize', () => overlay.setChip(null));

  // For content.js on ChatGPT: the redirect dialog shows the saved answer too,
  // and "Take me there" counts as a message saved.
  globalThis.RecallSaver = {
    answerFor(prompt, conversationId) {
      const e = state.answers.entries.find((x) => x.conversationId === conversationId && R.similarity.score(prompt, x.prompt) >= 0.7);
      return e && !R.answers.conflict(prompt, e.prompt) ? e : null;
    },
    forget(ids) {
      if (state.answers.forgetConversations(ids)) {
        state.dirty = true;
        store.saveAnswersJSON(state.answers.toJSON()).catch(() => {}).finally(() => (state.dirty = false));
      }
    },
    countRedirect(prompt, entry) {
      addSavings({ messages: 1, redirects: 1, tokens: tok(prompt) + (entry ? tok(entry.answer) : 0) });
    },
  };

  // An older copy in this tab (before an update or re-injection) steps aside now.
  if (typeof previousStop === 'function') {
    try {
      previousStop();
    } catch {
      /* already gone */
    }
  }
  globalThis.__recallSaverStop = stop;

  init();
})();
