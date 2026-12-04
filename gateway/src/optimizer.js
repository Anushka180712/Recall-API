'use strict';
/*
 * Prompt optimisation: send fewer input tokens without changing what is asked.
 *
 * Only lossless or near-lossless edits are made:
 *   - whitespace: trailing spaces, runs of blank lines and runs of spaces are
 *     collapsed outside code blocks (code is never touched);
 *   - dedupe: a user message sent twice in a row, or a system prompt repeated
 *     inside the conversation, is kept once;
 *   - history trimming: only when a conversation outgrows `maxHistoryTokens`.
 *     The first user turn (usually the task) and the last turns are kept,
 *     tool calls are never split from their results, and the cut moves in
 *     large steps so the provider's prompt cache keeps working between turns.
 *
 * Every edit is deterministic, so the same conversation always produces the
 * same optimised prefix (important for provider prompt caching).
 */
const F = require('./formats');
const { estimate } = require('./util/tokens');

function squeeze(text) {
  if (typeof text !== 'string' || text.length < 2) return text;
  // Split on fenced code blocks; odd indexes are code and are kept verbatim.
  const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/);
  return parts
    .map((p, i) => {
      if (i % 2 === 1) return p;
      return p
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/(\S)[ \t]{2,}(?=\S)/g, '$1 ');
    })
    .join('')
    .replace(/^\s+|\s+$/g, (m, off) => (off === 0 ? '' : m.includes('\n') ? '' : m));
}

function mapText(content, fn) {
  if (typeof content === 'string') return fn(content);
  if (!Array.isArray(content)) return content;
  return content.map((p) => (p && (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string' ? { ...p, text: fn(p.text) } : p));
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function hasToolResult(format, m) {
  if (format === 'openai') return m.role === 'tool';
  return Array.isArray(m.content) && m.content.some((p) => p && p.type === 'tool_result');
}

/**
 * @param {'openai'|'anthropic'} format
 * @param {object} body request body (not modified)
 * @param {object} cfg optimize config
 * @returns {{body: object, before: number, after: number, actions: string[]}}
 */
function optimize(format, body, cfg) {
  const before = F.estimateInput(format, body);
  const actions = [];
  if (!cfg || !cfg.enabled) return { body, before, after: before, actions };
  // Anthropic thinking blocks are tied to the exact history; never edit it.
  if (format === 'anthropic' && F.hasThinkingHistory(body)) return { body, before, after: before, actions: ['skipped-thinking-history'] };

  let out = { ...body, messages: [...(body.messages || [])] };

  if (cfg.whitespace) {
    let changed = false;
    const fix = (c) => {
      const n = mapText(c, squeeze);
      if (!same(n, c)) changed = true;
      return n;
    };
    if (format === 'anthropic' && out.system) out.system = fix(out.system);
    // Assistant turns are left as the model wrote them.
    out.messages = out.messages.map((m) => (m.role === 'assistant' ? m : { ...m, content: fix(m.content) }));
    if (changed) actions.push('whitespace');
  }

  if (cfg.dedupe) {
    const n = out.messages.length;
    const sys = F.systemText(format, out).trim();
    out.messages = out.messages.filter((m, i, arr) => {
      const prev = arr[i - 1];
      if (prev && m.role === 'user' && prev.role === 'user' && same(m.content, prev.content)) return false;
      if (format === 'openai' && (m.role === 'system' || m.role === 'developer')) {
        const firstSys = arr.findIndex((x) => (x.role === 'system' || x.role === 'developer') && same(x.content, m.content));
        if (firstSys !== i) return false;
      }
      if (sys.length > 200 && m.role === 'user' && F.partsText(m.content).trim() === sys) return false;
      return true;
    });
    if (out.messages.length !== n) actions.push('dedupe');
  }

  if (cfg.trimHistory && cfg.maxHistoryTokens) {
    const trimmed = trimHistory(format, out, cfg);
    if (trimmed) { out = trimmed.body; actions.push(`trimmed-${trimmed.dropped}-messages`); }
  }

  if (!actions.length) return { body, before, after: before, actions };
  return { body: out, before, after: F.estimateInput(format, out), actions };
}

function trimHistory(format, body, cfg) {
  const total = F.estimateInput(format, body);
  if (total <= cfg.maxHistoryTokens) return null;
  const msgs = body.messages;
  const sysIdx = format === 'openai' ? msgs.map((m, i) => (m.role === 'system' || m.role === 'developer' ? i : -1)).filter((i) => i >= 0) : [];
  const convIdx = msgs.map((_, i) => i).filter((i) => !sysIdx.includes(i));
  const firstUser = convIdx.find((i) => msgs[i].role === 'user');
  const keep = Math.max(2, cfg.keepLastTurns || 6);
  if (convIdx.length <= keep + 2) return null;

  // Candidate cut points: user turns that don't carry tool results, so a tool
  // call is never separated from its result. Step back in blocks of `keep`
  // turns so the cut point stays put for several turns.
  const block = keep;
  const lastAllowed = convIdx.length - keep;
  let cutPos = Math.floor(lastAllowed / block) * block;
  let cut = null;
  for (let p = Math.min(cutPos, lastAllowed); p > 1; p--) {
    const i = convIdx[p];
    if (msgs[i].role === 'user' && !hasToolResult(format, msgs[i])) { cut = p; break; }
  }
  if (cut == null) return null;
  const keptIdx = new Set([...sysIdx, firstUser, ...convIdx.slice(cut)]);
  const dropped = msgs.length - keptIdx.size;
  if (dropped <= 0) return null;
  const note = `[${dropped} earlier messages of this conversation were left out to save tokens.]`;
  const next = msgs
    .map((m, i) => ({ m, i }))
    .filter(({ i }) => keptIdx.has(i))
    .map(({ m, i }) => {
      if (i !== convIdx[cut]) return m;
      const c = typeof m.content === 'string' ? note + '\n\n' + m.content : [{ type: 'text', text: note }, ...m.content];
      return { ...m, content: c };
    });
  return { body: { ...body, messages: next }, dropped };
}

module.exports = { optimize, squeeze, trimHistory, estimate };
