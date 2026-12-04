'use strict';
/*
 * Quality monitoring. Saving money only counts if answers stay as good, so
 * the gateway measures it three ways:
 *
 * 1. Shadow evaluation: a sample (default 5%) of requests that were routed to
 *    a cheaper model or answered from the semantic cache is re-asked to the
 *    model the client requested, in the background. A judge model compares
 *    the two answers and scores the served one 1-10. The dashboard reports
 *    the average and the share rated "equivalent". (This costs money; it is
 *    shown as its own line and can be set to 0.)
 * 2. Automatic flags on every response: empty, refusal, truncated, escalated.
 * 3. Feedback: POST /v1/recall/feedback with a request id and a thumbs up or
 *    down. A thumbs-down on a cached answer retires that cache entry.
 *
 * It also provides the cache verifier: a small-model yes/no check that two
 * prompts ask the same thing, used for borderline semantic matches.
 */
const { id } = require('./util/hash');
const F = require('./formats');
const pricing = require('./pricing');

const JUDGE_SYSTEM = `Recall quality judge. You compare two answers to the same request.
"Reference" came from the model the user asked for. "Candidate" is the answer the user was given.
Score the candidate from 1 to 10 for how well it serves the request compared with the reference:
10 = as good or better, 8-9 = equivalent for practical purposes, 5-7 = noticeably worse, 1-4 = wrong or unhelpful.
Judge substance (correctness, completeness, following instructions), not style or length.
Reply with JSON only: {"score": <1-10>, "verdict": "equivalent" | "slightly-worse" | "worse", "reason": "<one sentence>"}`;

const VERIFY_SYSTEM = `Recall cache verifier. You get two requests separated by a line "---".
Answer YES if one answer would fully and correctly serve both requests (same question, same constraints, same specifics), otherwise NO.
Reply with exactly one word: YES or NO.`;

function smallParams(provider, model) {
  if (provider === 'anthropic') return { model, max_tokens: 400, output_config: { effort: 'low' } };
  return { model, max_completion_tokens: 400, reasoning_effort: model.startsWith('gpt-6') ? 'none' : undefined };
}

class Quality {
  constructor({ db, cfg, providers, log = console, cache, tiers = () => null }) {
    this.tiers = tiers;
    this.db = db;
    this.cfg = cfg; // getter for quality config
    this.providers = providers;
    this.log = log;
    this.cache = cache;
    this.queue = [];
    this.running = false;
  }

  async _ask(provider, model, system, user, apiKey) {
    const base = smallParams(provider, model);
    const body = provider === 'anthropic'
      ? { ...base, system, messages: [{ role: 'user', content: user }] }
      : { ...base, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
    const resp = await this.providers.chat(provider, body, { apiKey });
    const format = provider === 'anthropic' ? 'anthropic' : 'openai';
    return { text: F.responseText(format, resp), cost: pricing.cost(model, F.usageOf(format, resp)) };
  }

  /** Cache verifier: do two prompts ask the same thing? */
  verifier(provider, apiKey) {
    return async (a, b) => {
      const model = this.cfg().verifier[provider];
      const r = await this._ask(provider, model, VERIFY_SYSTEM, `${a}\n---\n${b}`, apiKey);
      return { same: /^\s*yes\b/i.test(r.text), cost: r.cost };
    };
  }

  /** Decide whether to sample a request for shadow evaluation. */
  maybeShadow(rec, { format, body, servedResponse, provider, apiKey }) {
    const rate = this.cfg().shadowRate || 0;
    if (!rate || apiKey) return false; // never spend a client's own key on evaluation
    const ref = pricing.baselineModel(rec.requested_model, rec.model, this.tiers());
    const kind = rec.cache === 'semantic' ? 'semantic-cache' : rec.model !== ref ? 'routing' : null;
    if (!kind || Math.random() >= rate) return false;
    if (this.queue.length > 200) return false;
    this.queue.push({ rec, kind, format, body, servedResponse, provider });
    this._drain();
    return true;
  }

  async _drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        await this.runShadow(job).catch((err) => this.log.warn && this.log.warn('shadow eval failed:', err.message));
      }
    } finally {
      this.running = false;
    }
  }

  async runShadow({ rec, kind, format, body, servedResponse, provider }) {
    const evalId = id('ev');
    const refModel = pricing.baselineModel(rec.requested_model, rec.model, this.tiers());
    const judgeModel = this.cfg().judge[provider];
    this.db.insert('shadow_evals', { id: evalId, request_id: rec.id, ts: Date.now(), kind, candidate_model: rec.model, reference_model: refModel, judge_model: judgeModel, status: 'running' });
    try {
      const refBody = { ...body, model: refModel, stream: undefined };
      const { fix } = require('./compat');
      const ref = await this.providers.chat(provider, fix(provider, refModel, refBody).body, {});
      let cost = pricing.cost(refModel, F.usageOf(format, ref));
      const question = F.lastUserText(format, body).slice(0, 6000);
      const prompt = `Request:\n${question}\n\nReference:\n${F.responseText(format, ref).slice(0, 8000)}\n\nCandidate:\n${F.responseText(format, servedResponse).slice(0, 8000)}`;
      const j = await this._ask(provider, judgeModel, JUDGE_SYSTEM, prompt);
      cost += j.cost;
      const parsed = parseJudge(j.text);
      this.db.update('shadow_evals', evalId, { score: parsed.score, verdict: parsed.verdict, reason: parsed.reason, cost, status: 'done' });
      return parsed;
    } catch (err) {
      this.db.update('shadow_evals', evalId, { status: 'failed', reason: String(err.message || err).slice(0, 300) });
      throw err;
    }
  }

  feedback(requestId, rating, alerts) {
    const row = this.db.get('SELECT id, cache, cache_entry FROM requests WHERE id = ?', requestId);
    if (!row) return null;
    const value = rating > 0 ? 1 : -1;
    this.db.update('requests', requestId, { feedback: value });
    if (value < 0 && row.cache_entry) {
      this.cache.retire(row.cache_entry);
      if (alerts) alerts.raise({ kind: 'cache-entry-retired', level: 'info', message: 'A cached answer got a thumbs-down and will no longer be reused.', data: { request: requestId } });
    }
    return { id: requestId, feedback: value };
  }

  summary(since) {
    const ev = this.db.get(
      `SELECT COUNT(*) AS n, AVG(score) AS avg, SUM(CASE WHEN score >= 8 THEN 1 ELSE 0 END) AS good, COALESCE(SUM(cost),0) AS cost
         FROM shadow_evals WHERE status = 'done' AND ts >= ?`, since);
    const byKind = this.db.all(`SELECT kind, COUNT(*) AS n, AVG(score) AS avg FROM shadow_evals WHERE status = 'done' AND ts >= ? GROUP BY kind`, since);
    const fb = this.db.get(`SELECT SUM(CASE WHEN feedback = 1 THEN 1 ELSE 0 END) AS up, SUM(CASE WHEN feedback = -1 THEN 1 ELSE 0 END) AS down FROM requests WHERE ts >= ?`, since);
    const flags = this.db.all(`SELECT flags FROM requests WHERE ts >= ? AND flags IS NOT NULL AND flags != '[]'`, since);
    const flagCounts = {};
    for (const r of flags) for (const f of JSON.parse(r.flags)) flagCounts[f] = (flagCounts[f] || 0) + 1;
    return {
      shadow: { evaluated: ev.n, avgScore: ev.avg, equivalentRate: ev.n ? ev.good / ev.n : null, cost: ev.cost, byKind },
      feedback: { up: fb.up || 0, down: fb.down || 0 },
      flags: flagCounts,
    };
  }

  list(limit = 50) {
    return this.db.all('SELECT * FROM shadow_evals ORDER BY ts DESC LIMIT ?', limit);
  }
}

function parseJudge(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      const score = Math.max(1, Math.min(10, Number(j.score) || 0));
      return { score, verdict: j.verdict || (score >= 8 ? 'equivalent' : score >= 5 ? 'slightly-worse' : 'worse'), reason: String(j.reason || '').slice(0, 300) };
    } catch { /* fall through */ }
  }
  const n = Number((String(text).match(/\b(10|[1-9])\b/) || [])[1]);
  return { score: n || null, verdict: n >= 8 ? 'equivalent' : n ? 'slightly-worse' : 'unparsed', reason: String(text).slice(0, 200) };
}

/** Flags derived from a response alone. */
function flagsFor(format, resp, { escalated, maxTokens } = {}) {
  const flags = [];
  const stop = F.stopReason(format, resp);
  if (stop === 'refusal' || stop === 'content_filter') flags.push('refusal');
  if (stop === 'max_tokens' || stop === 'length') flags.push('truncated');
  if (!F.responseText(format, resp).trim() && !F.hasToolCalls(format, resp)) flags.push('empty');
  if (escalated) flags.push('escalated');
  void maxTokens;
  return flags;
}

module.exports = { Quality, parseJudge, flagsFor, JUDGE_SYSTEM, VERIFY_SYSTEM };
