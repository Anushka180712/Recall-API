'use strict';
/*
 * The two wire formats the gateway speaks:
 *   - "openai":    POST /v1/chat/completions (OpenAI Chat Completions)
 *   - "anthropic": POST /v1/messages        (Anthropic Messages)
 * Helpers here read a request or response of either shape without the rest
 * of the gateway caring which one it is.
 */
const { estimate } = require('./util/tokens');

function partsText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (!p) return '';
      if (typeof p === 'string') return p;
      if (p.type === 'text' || p.type === 'input_text') return p.text || '';
      if (p.type === 'tool_result') return partsText(p.content);
      if (p.type === 'tool_use') return JSON.stringify(p.input || {});
      return '';
    })
    .join('\n');
}

function hasMedia(content) {
  return Array.isArray(content) && content.some((p) => p && /image|document|file|audio|input_audio/.test(p.type || ''));
}

function systemText(format, body) {
  if (format === 'anthropic') return typeof body.system === 'string' ? body.system : partsText(body.system);
  return (body.messages || []).filter((m) => m.role === 'system' || m.role === 'developer').map((m) => partsText(m.content)).join('\n');
}

/** Conversation turns, excluding OpenAI system/developer messages. */
function turns(format, body) {
  const msgs = body.messages || [];
  return format === 'anthropic' ? msgs : msgs.filter((m) => m.role !== 'system' && m.role !== 'developer');
}

function lastUser(format, body) {
  const t = turns(format, body);
  const last = t[t.length - 1];
  return last && last.role === 'user' ? last : null;
}

function lastUserText(format, body) {
  const m = lastUser(format, body);
  return m ? partsText(m.content) : '';
}

/** Does the final user turn carry tool results (i.e. it is mid tool loop)? */
function isToolTurn(format, body) {
  const t = turns(format, body);
  const last = t[t.length - 1];
  if (!last) return false;
  if (format === 'openai') return last.role === 'tool';
  return Array.isArray(last.content) && last.content.some((p) => p && p.type === 'tool_result');
}

function allText(format, body) {
  const sys = systemText(format, body);
  const msgs = turns(format, body).map((m) => partsText(m.content)).join('\n');
  const tools = body.tools ? JSON.stringify(body.tools) : '';
  return [sys, msgs, tools].filter(Boolean).join('\n');
}

function estimateInput(format, body) {
  let n = estimate(allText(format, body));
  // Images and documents: a conservative flat estimate each.
  for (const m of turns(format, body)) if (hasMedia(m.content)) n += 1200;
  return n;
}

function hasThinkingHistory(body) {
  return (body.messages || []).some((m) => Array.isArray(m.content) && m.content.some((p) => p && (p.type === 'thinking' || p.type === 'redacted_thinking')));
}

// ---- responses -------------------------------------------------------------

function responseText(format, resp) {
  if (!resp) return '';
  if (format === 'anthropic') return partsText((resp.content || []).filter((b) => b.type === 'text'));
  const msg = resp.choices && resp.choices[0] && resp.choices[0].message;
  return msg ? partsText(msg.content) : '';
}

function stopReason(format, resp) {
  if (!resp) return null;
  if (format === 'anthropic') return resp.stop_reason || null;
  return (resp.choices && resp.choices[0] && resp.choices[0].finish_reason) || null;
}

function hasToolCalls(format, resp) {
  if (format === 'anthropic') return (resp.content || []).some((b) => b.type === 'tool_use');
  const msg = resp.choices && resp.choices[0] && resp.choices[0].message;
  return !!(msg && msg.tool_calls && msg.tool_calls.length);
}

/** Normalised usage: input = uncached input tokens only. */
function usageOf(format, resp) {
  const u = (resp && resp.usage) || {};
  if (format === 'anthropic') {
    return {
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
    };
  }
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return { input: Math.max(0, (u.prompt_tokens || 0) - cached), output: u.completion_tokens || 0, cacheRead: cached, cacheWrite: 0 };
}

/** Strip parts that must not be replayed into another conversation. */
function sanitizeForCache(format, resp) {
  if (format !== 'anthropic') return resp;
  return { ...resp, content: (resp.content || []).filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking') };
}

/** Zero usage, as billed for a cache hit. */
function zeroUsage(format, resp) {
  if (format === 'anthropic') {
    return { ...resp, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  }
  return { ...resp, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
}

// ---- streaming ---------------------------------------------------------------

/** Turn a complete response into the SSE frames its format streams. */
function toStreamEvents(format, resp, { includeUsage = false } = {}) {
  const frames = [];
  if (format === 'anthropic') {
    const ev = (type, data) => frames.push({ event: type, data: { type, ...data } });
    const { content = [], usage = {}, stop_reason, stop_sequence, ...meta } = resp;
    ev('message_start', { message: { ...meta, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } });
    content.forEach((block, index) => {
      if (block.type === 'text') {
        ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
        for (const piece of chunkText(block.text || '')) ev('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
      } else if (block.type === 'tool_use') {
        ev('content_block_start', { index, content_block: { ...block, input: {} } });
        ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) } });
      } else {
        ev('content_block_start', { index, content_block: block });
      }
      ev('content_block_stop', { index });
    });
    ev('message_delta', { delta: { stop_reason, stop_sequence: stop_sequence ?? null }, usage: { output_tokens: usage.output_tokens || 0 } });
    ev('message_stop', {});
    return frames;
  }
  const choice = (resp.choices && resp.choices[0]) || { message: { role: 'assistant', content: '' } };
  const base = { id: resp.id, object: 'chat.completion.chunk', created: resp.created, model: resp.model, system_fingerprint: resp.system_fingerprint };
  const chunk = (delta, finish = null) => frames.push({ data: { ...base, choices: [{ index: 0, delta, finish_reason: finish }] } });
  chunk({ role: 'assistant', content: '' });
  for (const piece of chunkText(choice.message.content || '')) chunk({ content: piece });
  if (choice.message.tool_calls) {
    chunk({ tool_calls: choice.message.tool_calls.map((tc, i) => ({ index: i, ...tc })) });
  }
  chunk({}, choice.finish_reason || 'stop');
  if (includeUsage) frames.push({ data: { ...base, choices: [], usage: resp.usage } });
  frames.push({ data: '[DONE]' });
  return frames;
}

function chunkText(text, size = 48) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length ? out : [];
}

/** Accumulates streamed chunks back into a complete response. */
class StreamAccumulator {
  constructor(format) {
    this.format = format;
    this.resp = null;
    this.firstTokenAt = null;
  }
  push(evt) {
    if (this.format === 'anthropic') return this._anthropic(evt);
    return this._openai(evt);
  }
  _mark() { if (!this.firstTokenAt) this.firstTokenAt = Date.now(); }
  _anthropic(e) {
    switch (e.type) {
      case 'message_start':
        this.resp = { ...e.message, content: [] };
        break;
      case 'content_block_start':
        this.resp.content[e.index] = { ...e.content_block };
        if (e.content_block.type === 'tool_use') this.resp.content[e.index]._json = '';
        break;
      case 'content_block_delta': {
        const b = this.resp.content[e.index];
        const d = e.delta;
        if (d.type === 'text_delta') { this._mark(); b.text = (b.text || '') + d.text; }
        else if (d.type === 'input_json_delta') { this._mark(); b._json += d.partial_json; }
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        break;
      }
      case 'content_block_stop': {
        const b = this.resp.content[e.index];
        if (b && b._json !== undefined) {
          try { b.input = b._json ? JSON.parse(b._json) : {}; } catch { b.input = {}; }
          delete b._json;
        }
        break;
      }
      case 'message_delta':
        Object.assign(this.resp, e.delta);
        this.resp.usage = { ...this.resp.usage, ...e.usage };
        break;
    }
  }
  _openai(c) {
    if (!this.resp) {
      this.resp = { id: c.id, object: 'chat.completion', created: c.created, model: c.model, system_fingerprint: c.system_fingerprint,
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: null }] };
    }
    if (c.usage) this.resp.usage = c.usage;
    for (const ch of c.choices || []) {
      if (ch.index !== 0) continue;
      const msg = this.resp.choices[0].message;
      const d = ch.delta || {};
      if (d.content) { this._mark(); msg.content += d.content; }
      if (d.refusal) msg.refusal = (msg.refusal || '') + d.refusal;
      if (d.tool_calls) {
        this._mark();
        msg.tool_calls = msg.tool_calls || [];
        for (const tc of d.tool_calls) {
          const cur = msg.tool_calls[tc.index] || (msg.tool_calls[tc.index] = { id: tc.id, type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) cur.id = tc.id;
          if (tc.function && tc.function.name) cur.function.name += tc.function.name;
          if (tc.function && tc.function.arguments) cur.function.arguments += tc.function.arguments;
        }
      }
      if (ch.finish_reason) this.resp.choices[0].finish_reason = ch.finish_reason;
    }
  }
  result() { return this.resp; }
}

module.exports = {
  partsText, hasMedia, systemText, turns, lastUser, lastUserText, isToolTurn, allText, estimateInput, hasThinkingHistory,
  responseText, stopReason, hasToolCalls, usageOf, sanitizeForCache, zeroUsage, toStreamEvents, StreamAccumulator,
};
