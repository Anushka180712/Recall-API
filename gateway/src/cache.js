'use strict';
/*
 * Response cache with two layers.
 *
 * 1. Exact: the same request (same model, system prompt, tools, history and
 *    final message) is answered from the cache instantly at zero cost.
 * 2. Semantic: the same context with a *re-worded* final question. Matching is
 *    scoped to a namespace that includes everything except the final user
 *    message, so an answer is only reused inside an identical setup.
 *
 * Quality guards (each one is a reason in the dashboard when it applies):
 *   - asks for something new ("another one", "regenerate"), or needs current
 *     information ("latest", "today", prices, news): never cached;
 *   - small talk, follow-ups, pasted code/documents, images and tool results:
 *     exact matches only;
 *   - numbers, quoted strings, negations or names that differ between the
 *     two prompts block a semantic match ("sort 5 items" != "sort 6 items",
 *     "into French" != "into German"), and so does a reversed comparison;
 *   - matches below `verifyBelow` are double-checked by a small model;
 *   - a thumbs-down on a cached answer retires that entry.
 */
const policy = require('../../src/lib/policy.js');
const { namesConflict } = require('../../src/lib/answers.js');
const { sha, id } = require('./util/hash');
const { toBlob, fromBlob } = require('./embed');
const F = require('./formats');

const EXACT_ONLY = new Set(['generic', 'too-short', 'contextual-followup', 'pasted-content', 'empty']);
const NEVER = new Set(['wants-new-answer', 'needs-fresh-info']);

function numbers(s) { return (String(s).match(/\d+(?:[.,]\d+)?/g) || []).sort().join('|'); }
function quoted(s) { return (String(s).match(/"[^"]{1,80}"|'[^']{1,80}'|`[^`]{1,80}`/g) || []).map((q) => q.toLowerCase()).sort().join('|'); }
function negated(s) { return /\b(not|no|never|without|don'?t|doesn'?t|isn'?t|aren'?t|won'?t|can'?t|cannot|except|exclude)\b/i.test(s); }

/** Reasons a semantic match between two prompts is unsafe, or null. */
function semanticConflict(a, b) {
  if (numbers(a) !== numbers(b)) return 'different-numbers';
  if (quoted(a) !== quoted(b)) return 'different-quoted-text';
  if (negated(a) !== negated(b)) return 'negation-mismatch';
  return namesConflict(a, b); // "into French" vs "into German", "A faster than B" vs "B faster than A"
}

function namespace(format, body, requestedModel, scope = 'shared') {
  const turns = F.turns(format, body);
  const prior = turns.slice(0, -1);
  return sha({
    v: 1,
    scope,
    format,
    model: requestedModel,
    system: format === 'anthropic' ? body.system : (body.messages || []).filter((m) => m.role === 'system' || m.role === 'developer'),
    prior,
    tools: body.tools,
    tool_choice: body.tool_choice,
    response_format: body.response_format || (body.output_config && body.output_config.format),
    max_tokens: body.max_tokens || body.max_completion_tokens,
    stop: body.stop || body.stop_sequences,
    effort: (body.output_config && body.output_config.effort) || body.reasoning_effort,
    thinking: body.thinking,
  });
}

class ResponseCache {
  /**
   * @param {object} db
   * @param {() => object} cfg cache config getter
   * @param {() => object} embedder current embedder
   */
  constructor(db, cfg, embedder) {
    this.db = db;
    this.cfg = cfg;
    this.embedder = embedder;
  }

  /** Decide what kind of lookup a request allows. */
  eligibility(format, body, headers = {}) {
    const cfg = this.cfg();
    if (!cfg.enabled) return { mode: 'off', reason: 'cache-disabled' };
    const cc = String(headers['cache-control'] || '') + ' ' + String(headers['x-recall-cache'] || '');
    if (/no-cache|no-store|\boff\b|bypass/i.test(cc)) return { mode: 'off', reason: 'bypassed-by-header' };
    if (body.n && body.n > 1) return { mode: 'off', reason: 'multiple-choices' };
    if (typeof body.temperature === 'number' && body.temperature > cfg.maxTemperature) return { mode: 'off', reason: 'high-temperature' };
    if (!F.lastUser(format, body) && !F.isToolTurn(format, body)) return { mode: 'off', reason: 'no-user-turn' };
    if (F.isToolTurn(format, body)) return { mode: 'exact', reason: 'tool-result-turn' };
    const last = F.lastUser(format, body);
    const text = F.partsText(last.content);
    const pre = policy.precheck(text, {}, { maxChars: 4000 });
    if (pre && NEVER.has(pre)) return { mode: 'off', reason: pre };
    if (F.hasMedia(last.content)) return { mode: 'exact', reason: 'has-attachments' };
    if (!cfg.semantic) return { mode: 'exact', reason: 'semantic-disabled' };
    if (pre && EXACT_ONLY.has(pre)) return { mode: 'exact', reason: pre };
    return { mode: 'semantic', reason: null, text };
  }

  keys(format, body, requestedModel, scope = 'shared') {
    const ns = namespace(format, body, requestedModel, scope);
    const last = F.turns(format, body).slice(-1)[0];
    return { ns, exactKey: sha({ ns, last: last && last.content }) };
  }

  /**
   * @returns {Promise<{hit: boolean, kind?: string, entry?: object, score?: number, reason?: string, embedding?: object, cost: number}>}
   */
  async lookup(format, body, requestedModel, headers, { verify, scope = 'shared' } = {}) {
    const elig = this.eligibility(format, body, headers);
    const res = { hit: false, cost: 0, reason: elig.reason, mode: elig.mode };
    if (elig.mode === 'off') return res;
    const now = Date.now();
    const { ns, exactKey } = this.keys(format, body, requestedModel, scope);
    res.ns = ns;
    res.exactKey = exactKey;

    const exact = this.db.get('SELECT * FROM cache_entries WHERE exact_key = ? AND disabled = 0 AND expires > ? ORDER BY created DESC LIMIT 1', exactKey, now);
    if (exact) return { ...res, hit: true, kind: 'exact', entry: exact, score: 1, reason: 'exact-match' };
    if (elig.mode !== 'semantic') return res;

    const cfg = this.cfg();
    const emb = this.embedder();
    let probe;
    try {
      probe = await emb.embed(elig.text);
    } catch (err) {
      return { ...res, reason: 'embedding-failed', error: String(err.message || err) };
    }
    res.cost += probe.cost || 0;
    res.embedding = probe;
    res.embedder = emb.name;

    const rows = this.db.all(
      'SELECT id, prompt, features, embedding FROM cache_entries WHERE ns = ? AND embedder = ? AND disabled = 0 AND expires > ? AND semantic_ok = 1 ORDER BY created DESC LIMIT ?',
      ns, emb.name, now, cfg.scanLimit || 5000,
    );
    let best = null;
    for (const r of rows) {
      const s = emb.name === 'local' ? emb.score(probe.features, JSON.parse(r.features)) : emb.score(probe.vector, fromBlob(r.embedding));
      if (!best || s > best.score) best = { row: r, score: s };
    }
    const threshold = (cfg.threshold && cfg.threshold[emb.name]) || 0.9;
    if (!best || best.score < threshold) return { ...res, reason: 'no-similar-entry', score: best ? best.score : 0 };

    const conflict = semanticConflict(elig.text, best.row.prompt);
    if (conflict) return { ...res, reason: conflict, score: best.score };

    if (best.score < (cfg.verifyBelow ?? 0.97) && verify) {
      const v = await verify(elig.text, best.row.prompt).catch(() => ({ same: false, cost: 0 }));
      res.cost += v.cost || 0;
      if (!v.same) return { ...res, reason: 'verifier-said-different', score: best.score };
    }
    const entry = this.db.get('SELECT * FROM cache_entries WHERE id = ?', best.row.id);
    return { ...res, hit: true, kind: 'semantic', entry, score: best.score, reason: 'semantic-match' };
  }

  markHit(entry) {
    this.db.run('UPDATE cache_entries SET hits = hits + 1, last_hit = ? WHERE id = ?', Date.now(), entry.id);
  }

  /** Store a fresh response. `look` is the result of lookup() for the same request. */
  store({ format, body, requestedModel, model, response, usage, cost, look, ttlHours }) {
    if (!look || look.mode === 'off' || !look.exactKey) return null;
    const stop = F.stopReason(format, response);
    if (stop === 'refusal' || stop === 'content_filter') return null;
    if (!F.responseText(format, response) && !F.hasToolCalls(format, response)) return null;
    const cfg = this.cfg();
    const now = Date.now();
    const entryId = id('c');
    const semanticOk = look.mode === 'semantic' && look.embedding && !F.hasToolCalls(format, response);
    this.db.insert('cache_entries', {
      id: entryId,
      ns: look.ns,
      exact_key: look.exactKey,
      prompt: F.lastUserText(format, body).slice(0, 8000),
      features: semanticOk && look.embedding.features ? JSON.stringify(look.embedding.features) : null,
      embedding: semanticOk && look.embedding.vector ? toBlob(look.embedding.vector) : null,
      embedder: semanticOk ? look.embedder : null,
      semantic_ok: semanticOk ? 1 : 0,
      format,
      model,
      response: JSON.stringify(F.sanitizeForCache(format, response)),
      usage: JSON.stringify({ ...usage, requestedModel }),
      cost,
      created: now,
      expires: now + (ttlHours || cfg.ttlHours || 168) * 3600 * 1000,
    });
    return entryId;
  }

  /** A user said a cached answer was bad: stop serving it. */
  retire(entryId) {
    this.db.run('UPDATE cache_entries SET bad_votes = bad_votes + 1, disabled = 1 WHERE id = ?', entryId);
  }

  stats() {
    const now = Date.now();
    return this.db.get(
      `SELECT COUNT(*) AS entries, COALESCE(SUM(hits),0) AS hits, COALESCE(SUM(LENGTH(response)),0) AS bytes,
              SUM(CASE WHEN semantic_ok = 1 THEN 1 ELSE 0 END) AS semantic_entries
         FROM cache_entries WHERE disabled = 0 AND expires > ?`, now);
  }

  purge({ all = false } = {}) {
    if (all) return this.db.run('DELETE FROM cache_entries');
    return this.db.run('DELETE FROM cache_entries WHERE expires <= ? OR disabled = 1', Date.now());
  }
}

module.exports = { ResponseCache, namespace, semanticConflict };
