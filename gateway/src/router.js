'use strict';
/*
 * Model routing: send easy prompts to a small model and hard ones to a strong
 * model, within the provider the client asked for.
 *
 * The score is a transparent, rule-based estimate in [0, 1] built from
 * signals anyone can read in the dashboard ("code", "multi-step", "long
 * context"...). No extra model call is made, so routing adds no latency and
 * no cost. Quality is protected by:
 *   - never routing *up* past what the client asked for (mode "downgrade"),
 *   - never routing down mid-conversation (sticky routes),
 *   - escalation: a weak answer from a small model is retried on the
 *     requested model before the client sees it (non-streaming requests),
 *   - shadow evaluation, which measures quality on a sample of routed traffic.
 */
const { sha } = require('./util/hash');
const { estimate } = require('./util/tokens');
const pricing = require('./pricing');
const F = require('./formats');

const AUTO_MODELS = new Set(['auto', 'recall-auto', 'recall/auto', 'auto-claude', 'auto-openai', 'auto-gpt']);

const HARD = [
  [/\b(prove|proof|derive|derivation|theorem|lemma|formal(ly)?)\b/i, 0.25, 'math-proof'],
  [/\b(architect(ure)?|system design|design (a|an|the) (system|service|api|schema)|scalab(le|ility)|distributed)\b/i, 0.2, 'design'],
  [/\b(debug|race condition|deadlock|memory leak|stack ?trace|segfault|traceback|exception)\b/i, 0.18, 'debugging'],
  [/\b(refactor|optimi[sz]e|performance|complexity|big[- ]o|algorithm)\b/i, 0.14, 'engineering'],
  [/\b(trade-?offs?|pros and cons|compare|comparison|evaluate|critique|analy[sz]e|assess)\b/i, 0.12, 'analysis'],
  [/\b(step[- ]by[- ]step|reason(ing)? through|think (carefully|hard)|in depth|detailed|thorough(ly)?|comprehensive)\b/i, 0.14, 'depth-requested'],
  [/\b(legal|contract|liabilit|diagnos|medical|clinical|dosage|tax|regulat|compliance)\w*/i, 0.16, 'high-stakes'],
  [/\b(strategy|plan for|roadmap|business plan|research (plan|proposal)|literature review)\b/i, 0.1, 'planning'],
  [/\b(write|implement|build|create) (a|an|the)? ?(full|complete|production|working)\b/i, 0.14, 'build-request'],
  [/\b(write|implement|create|build|generate|code)\b.{0,40}\b(function|class|script|program|query|regex|component|endpoint|unit tests?|api|module|code)\b/i, 0.18, 'code-generation'],
  [/\b(how would you (design|architect|build|scale)|design (a|an)\b.{0,60}\b(that|which|handles?|serving|for)|zero[- ]downtime|cut-?over|rollback plan)\b/i, 0.22, 'design-task'],
  [/\b\d+(\.\d+)? ?(million|billion|[mbk]\b|tb|gb|rps|qps)\b.{0,30}\b(per|a|\/) ?(day|second|sec|s|month|minute)?\b|\b\d+ ?(tb|gb)\b/i, 0.12, 'scale-numbers'],
  [/\b(race conditions?|concurren\w*|transaction isolation|read committed|serializable|locking|distributed locks?|clock (drift|skew)|gc pauses?|consensus|raft|paxos|event sourcing|cqrs|idempoten\w*)\b/i, 0.2, 'hard-systems'],
  [/\b(review|audit) (this|my|our|the)\b/i, 0.1, 'review'],
  [/\b(irrational|induction|contradiction|rigorous(ly)?)\b/i, 0.12, 'math-reasoning'],
];

// Requests that list several things to cover ("including X, Y and Z") need more care.
const MULTI_CONSTRAINT = /\b(including|cover(ing)?|discuss(ing)?|weigh(ing)?|address(ing)?|include)\b[^.?!]{0,120},[^.?!]{0,120}\b(and|or)\b/i;

const EASY = [
  [/^(what|who|when|where) (is|are|was|were) [^?]{0,60}\??$/i, 0.18, 'simple-fact'],
  [/\b(translate|translation)\b/i, 0.12, 'translate'],
  [/\b(fix (the )?(grammar|spelling|typos?)|proofread|rephrase|paraphrase)\b/i, 0.14, 'rewrite'],
  [/\b(summari[sz]e|tl;?dr)\b/i, 0.06, 'summarize'],
  [/\b(classify|categori[sz]e|extract|label|tag|sentiment)\b/i, 0.12, 'extraction'],
  [/\b(define|definition of|meaning of|synonym|antonym|spell)\b/i, 0.12, 'definition'],
  [/\b(convert|format (this|as)|to json|to csv|uppercase|lowercase)\b/i, 0.1, 'formatting'],
  [/^(hi|hello|hey|thanks|thank you|ok|okay|yes|no)\b/i, 0.2, 'small-talk'],
];

function clamp(x) { return Math.max(0, Math.min(1, x)); }

/**
 * Estimate how demanding a request is.
 * @returns {{score: number, signals: string[]}}
 */
function complexity(format, body) {
  const signals = [];
  const last = F.lastUserText(format, body);
  const lastTok = estimate(last);
  const ctxTok = F.estimateInput(format, body);
  let s = 0.22;

  // Length of the actual ask, and of the whole context.
  if (lastTok > 1500) { s += 0.18; signals.push('long-prompt'); }
  else if (lastTok > 400) { s += 0.1; signals.push('medium-prompt'); }
  else if (lastTok < 25) { s -= 0.08; signals.push('short-prompt'); }
  if (ctxTok > 30000) { s += 0.12; signals.push('long-context'); }

  // Code.
  const fences = (last.match(/```/g) || []).length / 2;
  const codey = /[{};]\s*$|^\s*(def|class|function|import|const|let|var|public|#include)\b/m.test(last);
  if (fences >= 1 || codey) { s += 0.14; signals.push('code'); }

  // Several questions or a numbered list of asks.
  const questions = (last.match(/\?/g) || []).length;
  const listItems = (last.match(/^\s*(\d+[.)]|[-*•])\s+/gm) || []).length;
  if (questions >= 3 || listItems >= 4) { s += 0.12; signals.push('multi-part'); }

  // Maths.
  if (/[∑∫√≤≥≠∀∃]|\\(frac|sum|int)|\b\d+\s*[\^*/]\s*\d+/.test(last)) { s += 0.08; signals.push('math'); }

  for (const [re, w, name] of HARD) if (re.test(last)) { s += w; signals.push(name); }
  if (MULTI_CONSTRAINT.test(last)) { s += 0.12; signals.push('multi-constraint'); }
  for (const [re, w, name] of EASY) if (re.test(last.trim())) { s -= w; signals.push(name); }

  // What the client itself asked for.
  if (body.tools && body.tools.length) { s += 0.08; signals.push('tools'); }
  const effort = (body.output_config && body.output_config.effort) || body.reasoning_effort;
  if (['high', 'xhigh', 'max'].includes(effort)) { s += 0.25; signals.push('high-effort'); }
  if (effort === 'low' || effort === 'none' || effort === 'minimal') { s -= 0.08; signals.push('low-effort'); }
  if (body.thinking && body.thinking.type && body.thinking.type !== 'disabled') { s += 0.08; signals.push('thinking'); }
  const maxOut = body.max_tokens || body.max_completion_tokens || 0;
  if (maxOut >= 16000) { s += 0.06; signals.push('long-output'); }
  const turns = F.turns(format, body).length;
  if (turns >= 9) { s += 0.06; signals.push('deep-conversation'); }

  return { score: Math.round(clamp(s) * 1000) / 1000, signals };
}

function tierFor(score, thresholds) {
  if (score >= thresholds.large) return 'large';
  if (score >= thresholds.medium) return 'medium';
  return 'small';
}

function conversationKey(format, body, provider) {
  const first = F.turns(format, body).find((m) => m.role === 'user');
  return sha([provider, F.systemText(format, body).slice(0, 4000), first ? F.partsText(first.content).slice(0, 4000) : ''].join('\u0000'));
}

/**
 * Decide which model serves a request.
 * @param {object} p
 * @param {'openai'|'anthropic'} p.format
 * @param {object} p.body
 * @param {object} p.cfg routing config
 * @param {object} [p.headers]
 * @param {(provider: string) => boolean} [p.available] provider has credentials
 * @param {{get: Function, set: Function}} [p.sticky]
 */
function route({ format, body, cfg, headers = {}, available = () => true, sticky }) {
  const requested = body.model;
  const isAuto = AUTO_MODELS.has(String(requested || '').toLowerCase());
  let provider = isAuto ? autoProvider(requested, format, available) : pricing.providerOf(requested) || (format === 'anthropic' ? 'anthropic' : 'openai');
  const tiers = (cfg.tiers && cfg.tiers[provider]) || pricing.DEFAULT_TIERS[provider];
  const { score, signals } = complexity(format, body);
  const keep = (reason) => ({ model: isAuto ? tiers.large : requested, provider, requested, score, signals, reason, tier: pricing.lookup(requested)?.tier || null, routed: false });

  const off = String(headers['x-recall-route'] || '').toLowerCase() === 'off';
  if (!cfg.enabled || off) return keep(off ? 'disabled-by-header' : 'routing-disabled');
  if (!isAuto && cfg.mode === 'auto-only') return keep('auto-only-mode');
  if (!isAuto && cfg.mode === 'off') return keep('routing-disabled');
  // Cross-format switching (e.g. a Claude model behind /v1/chat/completions) is not done.
  if ((format === 'anthropic') !== (provider === 'anthropic')) return keep('format-mismatch');

  const reqInfo = pricing.lookup(requested);
  if (!isAuto && !reqInfo) return keep('unknown-model');
  if (!isAuto && reqInfo.tier === 'frontier' && !cfg.downgradeFrontier) return keep('frontier-requested');
  if (!isAuto && reqInfo.tier === 'embedding') return keep('not-a-chat-model');

  // Requests whose shape a different model could reject or answer differently.
  const tc = body.tool_choice;
  if (format === 'anthropic' && tc && (tc.type === 'any' || tc.type === 'tool')) return keep('forced-tool-choice');
  if (format === 'anthropic' && F.hasThinkingHistory(body)) return keep('thinking-in-history');
  if (body.n && body.n > 1) return keep('multiple-choices');

  let tier = tierFor(score, cfg.thresholds || { medium: 0.3, large: 0.5 });
  let reason = 'complexity';
  const minTier = String(headers['x-recall-min-tier'] || '').toLowerCase();
  if (pricing.TIER_RANK[minTier] !== undefined && pricing.TIER_RANK[tier] < pricing.TIER_RANK[minTier]) { tier = minTier; reason = 'min-tier-header'; }
  // gpt-6-luna on Chat Completions only does function calling with reasoning off.
  if (provider === 'openai' && body.tools && body.tools.length && tier === 'small') { tier = 'medium'; reason = 'tools-need-medium'; }

  // Never route above what the client asked for.
  let model = tiers[tier];
  if (!isAuto) {
    const cap = reqInfo.tier === 'frontier' ? 'large' : reqInfo.tier;
    if (pricing.TIER_RANK[tier] >= pricing.TIER_RANK[cap]) { model = requested; reason = 'already-cheapest-fit'; }
  }

  // Sticky: once a conversation has used a model, later turns never go to a
  // cheaper one (consistency, and provider prompt caches are per model).
  if (cfg.sticky && sticky) {
    const key = conversationKey(format, body, provider);
    const rank = (m) => pricing.TIER_RANK[(pricing.lookup(m) || {}).tier] ?? -1;
    if (F.turns(format, body).length > 1) {
      const prev = sticky.get(key);
      if (prev && rank(prev) > rank(model)) { model = prev; reason = 'sticky-conversation'; }
    }
    sticky.set(key, model);
  }

  const info = pricing.lookup(model) || {};
  return { model, provider, requested, score, signals, reason, tier: info.tier || tier, routed: model !== requested };
}

function autoProvider(requested, format, available) {
  const r = String(requested).toLowerCase();
  if (r.includes('claude')) return 'anthropic';
  if (r.includes('openai') || r.includes('gpt')) return 'openai';
  if (format === 'anthropic') return 'anthropic';
  if (available('openai')) return 'openai';
  return available('anthropic') ? 'anthropic' : 'openai';
}

/**
 * Does a small model's answer look like it needs a stronger model?
 * Deliberately conservative: only clear failure shapes.
 */
function needsEscalation(format, resp) {
  if (!resp) return 'no-response';
  const stop = F.stopReason(format, resp);
  if (stop === 'refusal' || stop === 'content_filter') return 'refusal';
  if (F.hasToolCalls(format, resp)) return null;
  const text = F.responseText(format, resp).trim();
  if (!text) return 'empty';
  if (/^(i('| a)m (not sure|unsure|unable)|i (can(no|')t|cannot) (help|answer|determine)|i don'?t (know|have enough))/i.test(text) && text.length < 400) return 'low-confidence';
  return null;
}

module.exports = { AUTO_MODELS, complexity, route, tierFor, conversationKey, needsEscalation };
