/*
 * Persistence on top of chrome.storage.
 *
 *   chrome.storage.sync  -> settings only (small, follows your Chrome profile)
 *   chrome.storage.local -> the prompt index, snoozes, stats (never leaves the device)
 *
 * The storage areas are injectable so the module is unit-testable in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./settings.js'), require('./historyIndex.js'), require('./text.js'));
  } else {
    root.RecallDefine('store', ['settings', 'historyIndex', 'text'], factory);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (settingsMod, indexMod, text) {
  'use strict';

  const KEYS = Object.freeze({
    settings: 'recall.settings',
    index: 'recall.index',
    snoozes: 'recall.snoozes',
    stats: 'recall.stats',
    meta: 'recall.meta',
    protected: 'recall.protected',
    last: 'recall.lastDecision',
    answers: 'recall.answers',
    savings: 'recall.savings',
  });

  const EMPTY_STATS = Object.freeze({ checks: 0, suggestions: 0, redirects: 0, overrides: 0, deleted: 0 });
  const DAY = 24 * 60 * 60 * 1000;

  // What the free-plan helpers saved, per site and in total. Days are kept for
  // the popup's "this week" figure (the last 35 days only).
  const EMPTY_SAVINGS = Object.freeze({ messages: 0, tokens: 0, words: 0, trims: 0, reused: 0, redirects: 0, since: 0, days: {}, sites: {} });

  function createStore({ sync, local } = {}) {
    const chromeStorage = globalThis.chrome && globalThis.chrome.storage;
    sync = sync || (chromeStorage && (chromeStorage.sync || chromeStorage.local));
    local = local || (chromeStorage && chromeStorage.local);
    if (!sync || !local) throw new Error('chrome.storage is not available');

    async function getOne(area, key, fallback) {
      const res = await area.get(key);
      return res && res[key] !== undefined ? res[key] : fallback;
    }

    return {
      KEYS,

      async getSettings() {
        return settingsMod.sanitize(await getOne(sync, KEYS.settings, {}));
      },
      async saveSettings(patch) {
        const next = settingsMod.sanitize({ ...(await this.getSettings()), ...patch });
        await sync.set({ [KEYS.settings]: next });
        return next;
      },

      async loadIndex() {
        return indexMod.HistoryIndex.fromJSON(await getOne(local, KEYS.index, null));
      },
      /**
       * Merge-then-write so two open ChatGPT tabs never clobber each other's
       * newly learned prompts. Deletions are applied after the merge.
       */
      async saveIndex(index, { removedConversations = [], restoredConversations = [] } = {}) {
        const stored = await getOne(local, KEYS.index, null);
        // A restored chat must not be re-deleted by the stored "deleted" list.
        if (stored && restoredConversations.length) stored.x = (stored.x || []).filter((id) => !restoredConversations.includes(id));
        if (stored) index.merge(stored);
        for (const id of removedConversations) index.removeConversation(id);
        for (const id of restoredConversations) index.restoreConversation(id);
        await local.set({ [KEYS.index]: index.toJSON() });
        return index;
      },
      async clearIndex(now = Date.now()) {
        const empty = new indexMod.HistoryIndex();
        empty.clear(now);
        await local.set({ [KEYS.index]: empty.toJSON() });
        await local.remove(KEYS.answers); // "Forget everything" also forgets saved answers
        return empty;
      },

      snoozeKey(prompt, conversationId) {
        return `${text.hash(text.normalize(prompt))}:${conversationId}`;
      },
      async getSnoozes(now = Date.now()) {
        const all = await getOne(local, KEYS.snoozes, {});
        const live = {};
        for (const [k, exp] of Object.entries(all)) if (exp > now) live[k] = exp;
        return live;
      },
      async snooze(prompt, conversationId, days, now = Date.now()) {
        const all = await this.getSnoozes(now);
        all[this.snoozeKey(prompt, conversationId)] = now + days * DAY;
        await local.set({ [KEYS.snoozes]: all });
        return all;
      },

      async getStats() {
        return { ...EMPTY_STATS, ...(await getOne(local, KEYS.stats, {})) };
      },
      async bumpStat(name, by = 1) {
        const stats = await this.getStats();
        stats[name] = (stats[name] || 0) + by;
        await local.set({ [KEYS.stats]: stats });
        return stats;
      },

      async getMeta() {
        return { lastNudgeAt: 0, nudgeNever: false, lastImportAt: 0, ...(await getOne(local, KEYS.meta, {})) };
      },
      async setMeta(patch) {
        const next = { ...(await this.getMeta()), ...patch };
        await local.set({ [KEYS.meta]: next });
        return next;
      },

      /** Pause Recall for a while (e.g. 1 hour) without switching it off. */
      async pause(ms, now = Date.now()) {
        return (await this.setMeta({ pausedUntil: now + ms })).pausedUntil;
      },
      async resume() {
        await this.setMeta({ pausedUntil: 0 });
      },
      /** Timestamp the pause ends, or 0 when Recall is not paused. */
      async getPausedUntil(now = Date.now()) {
        const { pausedUntil = 0 } = await this.getMeta();
        return pausedUntil > now ? pausedUntil : 0;
      },

      /** Whether the content script could find ChatGPT's message box (see the popup's warning). */
      async setHealth(h) {
        await this.setMeta({ health: { ...h, at: Date.now() } });
      },

      async getProtected() {
        return new Set(await getOne(local, KEYS.protected, []));
      },
      async protect(ids) {
        const set = await this.getProtected();
        for (const id of ids) set.add(id);
        await local.set({ [KEYS.protected]: [...set] });
        return set;
      },

      /** Saved answers (src/lib/answers.js), as stored JSON. */
      async getAnswersJSON() {
        return getOne(local, KEYS.answers, null);
      },
      async saveAnswersJSON(json) {
        await local.set({ [KEYS.answers]: json });
      },

      async getSavings() {
        return { ...EMPTY_SAVINGS, ...(await getOne(local, KEYS.savings, {})) };
      },
      /**
       * Add to the savings counters.
       * @param {{messages?: number, tokens?: number, words?: number, trims?: number, reused?: number, redirects?: number}} delta
       * @param {string} site 'chatgpt' | 'claude'
       */
      async addSavings(delta, site = 'chatgpt', now = Date.now()) {
        const s = await this.getSavings();
        const day = new Date(now).toISOString().slice(0, 10);
        const d = { ...(s.days[day] || {}) };
        const st = { ...(s.sites[site] || {}) };
        for (const [k, v] of Object.entries(delta)) {
          const n = Number(v) || 0;
          if (!(k in EMPTY_SAVINGS) || k === 'since' || k === 'days' || k === 'sites' || !n) continue;
          s[k] = (s[k] || 0) + n;
          d[k] = (d[k] || 0) + n;
          st[k] = (st[k] || 0) + n;
        }
        const days = { ...s.days, [day]: d };
        const cutoff = new Date(now - 35 * DAY).toISOString().slice(0, 10);
        for (const k of Object.keys(days)) if (k < cutoff) delete days[k];
        const next = { ...s, since: s.since || now, days, sites: { ...s.sites, [site]: st } };
        await local.set({ [KEYS.savings]: next });
        return next;
      },

      async setLastDecision(d) {
        await local.set({ [KEYS.last]: d });
      },
      async getLastDecision() {
        return getOne(local, KEYS.last, null);
      },

      /** Everything Recall stores, for the "Export my data" button. */
      async exportAll() {
        const [l, s] = await Promise.all([local.get(null), sync.get(KEYS.settings)]);
        const out = { exportedAt: new Date().toISOString(), ...s };
        for (const k of Object.values(KEYS)) if (l[k] !== undefined) out[k] = l[k];
        return out;
      },
    };
  }

  /** Totals for the last `days` days (default 7) from the per-day counters. */
  function summarizeSavings(savings, { days = 7, now = Date.now() } = {}) {
    const out = { messages: 0, tokens: 0, words: 0, trims: 0, reused: 0, redirects: 0 };
    const cutoff = new Date(now - (days - 1) * DAY).toISOString().slice(0, 10);
    for (const [day, d] of Object.entries((savings && savings.days) || {})) {
      if (day < cutoff) continue;
      for (const k of Object.keys(out)) out[k] += d[k] || 0;
    }
    return out;
  }

  /** In-memory chrome.storage area, used by tests and as a safe fallback. */
  function memoryArea(initial = {}) {
    let data = JSON.parse(JSON.stringify(initial));
    return {
      async get(keys) {
        if (keys == null) return JSON.parse(JSON.stringify(data));
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in data) out[k] = JSON.parse(JSON.stringify(data[k]));
        return out;
      },
      async set(obj) {
        data = { ...data, ...JSON.parse(JSON.stringify(obj)) };
      },
      async remove(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
      },
      dump: () => data,
    };
  }

  return { createStore, memoryArea, KEYS, EMPTY_STATS, EMPTY_SAVINGS, summarizeSavings };
});
