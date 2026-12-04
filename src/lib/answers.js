/*
 * Saved answers: a small local cache of the answers you already got on
 * ChatGPT and Claude, so a repeat question can be answered from it without
 * sending a new message (and without spending your plan's message limit).
 *
 * Only stored in chrome.storage.local, never sent anywhere. Bounded in size:
 * the oldest, least-used answers go first.
 *
 * Matching uses the same similarity as the redirect check, plus guards that
 * the redirect check doesn't need, because here we *show the old answer*
 * instead of just pointing at it:
 *   - the prompt must pass the policy precheck (no follow-ups, no "latest",
 *     no pasted documents, no "give me another one"),
 *   - numbers, quoted text and negation must agree ("convert 5 km" never
 *     reuses the answer to "convert 50 km"),
 *   - the bar is higher than for redirects (0.8 by default).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./text.js'), require('./similarity.js'), require('./policy.js'));
  else root.RecallDefine('answers', ['text', 'similarity', 'policy'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (text, similarity, policy) {
  'use strict';

  const VERSION = 1;
  const LIMITS = Object.freeze({ entries: 400, answerChars: 16000, promptChars: 2000 });
  const DEFAULT_THRESHOLD = 0.8;

  const NUM_RE = /\d+(?:[.,]\d+)*/g;
  const NEG_RE = /\b(?:not|no|never|without|isn't|aren't|don't|doesn't|can't|cannot|won't|shouldn't|wouldn't|except|avoid)\b/gi;
  const QUOTE_RE = /"([^"]+)"|“([^”]+)”|`([^`]+)`/g;

  function numbers(s) {
    return (String(s).match(NUM_RE) || []).sort().join(',');
  }
  function quoted(s) {
    return [...String(s).matchAll(QUOTE_RE)].map((m) => (m[1] || m[2] || m[3]).toLowerCase().trim()).sort().join('|');
  }
  function negated(s) {
    return (String(s).toLowerCase().match(NEG_RE) || []).sort().join(',');
  }

  // Capitalised words that are just sentence starters or common verbs, not names.
  const NOT_NAMES = new Set(('i what how why when where which who whom can could should would will is are was were do does did ' +
    'explain write give make tell translate summarize summarise recommend create draft help show list find compare describe ' +
    'the a an in on for my please hi hello hey thanks ok okay yes no if and or but so also then use using').split(' '));

  /** Names, products, places, languages... (capitalised words that aren't sentence starters). */
  function names(s) {
    const out = new Set();
    for (const m of String(s).matchAll(/(^|[.!?:]\s+|\s)([A-Z][\w+#.-]*[\w+#])/g)) {
      const word = m[2].toLowerCase().replace(/\.$/, '');
      if (NOT_NAMES.has(word)) continue;
      out.add(word.replace(/s$/, ''));
    }
    return out;
  }

  /**
   * A name in one prompt that the other doesn't mention at all ("into French"
   * vs "into German", "Australia" vs "Austria"), or a comparison turned
   * around ("Is Python faster than JavaScript?" vs the reverse).
   */
  function namesConflict(a, b) {
    const la = String(a).toLowerCase();
    const lb = String(b).toLowerCase();
    for (const n of names(a)) if (!lb.includes(n)) return 'different-names';
    for (const n of names(b)) if (!la.includes(n)) return 'different-names';
    const than = (s) => (s.match(/\bthan\s+([\w+#.-]+)/) || [])[1];
    if (than(la) && than(lb) && than(la) !== than(lb)) return 'reversed-comparison';
    return null;
  }

  /** Why two prompts that look alike must not share an answer, or null. */
  function conflict(a, b) {
    if (numbers(a) !== numbers(b)) return 'different-numbers';
    if (quoted(a) !== quoted(b)) return 'different-quoted-text';
    if (negated(a) !== negated(b)) return 'negation-mismatch';
    return namesConflict(a, b);
  }

  class AnswerStore {
    constructor(entries = []) {
      this.entries = entries;
      this._features = new Map();
    }

    static fromJSON(json) {
      if (!json || json.v !== VERSION || !Array.isArray(json.entries)) return new AnswerStore();
      return new AnswerStore(json.entries.filter((e) => e && e.prompt && e.answer));
    }

    toJSON() {
      return { v: VERSION, entries: this.entries };
    }

    features(e) {
      let f = this._features.get(e.id);
      if (!f) {
        f = similarity.features(e.prompt);
        this._features.set(e.id, f);
      }
      return f;
    }

    /**
     * Save (or refresh) the answer to a prompt.
     * @param {{site: string, conversationId?: string, url?: string, title?: string, prompt: string, answer: string, at?: number}} e
     * @returns {boolean} whether something was stored
     */
    add(e) {
      const prompt = String(e.prompt || '').trim();
      const answer = String(e.answer || '').trim();
      if (!prompt || !answer || answer.length < 20) return false;
      if (prompt.length > LIMITS.promptChars) return false; // pasted documents: unique input
      const norm = text.normalize(prompt);
      const at = e.at || Date.now();
      const existing = this.entries.find((x) => x.norm === norm && x.site === e.site);
      const clipped = answer.length > LIMITS.answerChars ? answer.slice(0, LIMITS.answerChars) + '…' : answer;
      if (existing) {
        Object.assign(existing, { answer: clipped, at, url: e.url || existing.url, conversationId: e.conversationId || existing.conversationId, title: e.title || existing.title });
        return true;
      }
      this.entries.push({
        id: text.hash(`${e.site}:${norm}:${at}`),
        site: e.site || 'chatgpt',
        conversationId: e.conversationId || '',
        url: e.url || '',
        title: e.title || '',
        prompt,
        norm,
        answer: clipped,
        at,
        uses: 0,
      });
      this.prune();
      return true;
    }

    prune() {
      if (this.entries.length <= LIMITS.entries) return;
      // Keep the most useful: recently saved or recently reused.
      this.entries.sort((a, b) => (b.lastUsed || b.at) - (a.lastUsed || a.at));
      for (const gone of this.entries.splice(LIMITS.entries)) this._features.delete(gone.id);
    }

    /**
     * Best saved answer for a prompt, or a reason why there is none.
     * @returns {{entry: object|null, score: number, reason: string}}
     */
    find(prompt, { threshold = DEFAULT_THRESHOLD, site, excludeConversation, settings = {} } = {}) {
      const why = policy.precheck(prompt, {}, { ...settings, enabled: true });
      if (why) return { entry: null, score: 0, reason: why };
      const q = similarity.features(prompt);
      let best = null;
      let bestScore = 0;
      for (const e of this.entries) {
        if (site && settings.crossSite === false && e.site !== site) continue;
        if (excludeConversation && e.conversationId === excludeConversation) continue;
        const s = similarity.scoreFeatures(q, this.features(e));
        if (s > bestScore) {
          best = e;
          bestScore = s;
        }
      }
      if (!best || bestScore < threshold) return { entry: null, score: bestScore, reason: 'no-match' };
      const c = conflict(prompt, best.prompt);
      if (c) return { entry: null, score: bestScore, reason: c };
      return { entry: best, score: bestScore, reason: 'match' };
    }

    markUsed(id, now = Date.now()) {
      const e = this.entries.find((x) => x.id === id);
      if (!e) return;
      e.uses = (e.uses || 0) + 1;
      e.lastUsed = now;
    }

    remove(id) {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.id !== id);
      this._features.delete(id);
      return this.entries.length !== before;
    }

    forgetConversations(ids) {
      const set = new Set(ids);
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => !set.has(e.conversationId));
      return before - this.entries.length;
    }

    stats() {
      const bySite = {};
      for (const e of this.entries) bySite[e.site] = (bySite[e.site] || 0) + 1;
      return { answers: this.entries.length, bySite };
    }
  }

  return { AnswerStore, conflict, namesConflict, LIMITS, DEFAULT_THRESHOLD, VERSION };
});
