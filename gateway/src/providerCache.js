'use strict';
/*
 * Provider-side prompt caching. Both providers bill repeated prompt prefixes
 * at a fraction of the input price, if the request is shaped for it.
 *
 * Anthropic: caching is opt-in per request (cache_control) and the first write
 * costs 1.25x. So the gateway only opts in when the prefix is likely to be
 * read again: a conversation that is continuing, or a system prompt + tools
 * prefix seen in the last few minutes.
 *
 * OpenAI: prompts over 1024 tokens are cached automatically. Setting a stable
 * prompt_cache_key (derived from the system prompt and tools) routes requests
 * that share a prefix to the same cache, which raises the hit rate.
 */
const { sha } = require('./util/hash');
const F = require('./formats');

const WINDOW_MS = 5 * 60 * 1000;

function hasCacheControl(body) {
  if (body.cache_control) return true;
  const scan = (c) => Array.isArray(c) && c.some((p) => p && p.cache_control);
  if (scan(body.system) || scan(body.tools)) return true;
  return (body.messages || []).some((m) => scan(m.content));
}

class ProviderCache {
  constructor(cfg) {
    this.cfg = cfg;
    this.seen = new Map();
  }

  _prefixSeen(key) {
    const now = Date.now();
    const at = this.seen.get(key);
    this.seen.set(key, now);
    if (this.seen.size > 5000) {
      for (const [k, t] of this.seen) if (now - t > WINDOW_MS) this.seen.delete(k);
    }
    return at && now - at < WINDOW_MS;
  }

  apply(provider, format, body) {
    const cfg = this.cfg();
    if (!cfg.enabled) return { body, action: null };
    const prefix = F.systemText(format, body) + (body.tools ? JSON.stringify(body.tools) : '');
    const prefixKey = sha(provider + '\u0000' + body.model + '\u0000' + prefix);

    if (provider === 'openai') {
      if (body.prompt_cache_key || !prefix) return { body, action: null };
      return { body: { ...body, prompt_cache_key: 'recall-' + prefixKey.slice(0, 24) }, action: 'openai-prompt-cache-key' };
    }

    if (provider === 'anthropic') {
      if (hasCacheControl(body)) return { body, action: 'client-cache-control' };
      const total = F.estimateInput(format, body);
      if (total < (cfg.minTokens || 1024)) { this._prefixSeen(prefixKey); return { body, action: null }; }
      const userTurns = F.turns(format, body).filter((m) => m.role === 'user').length;
      const repeat = this._prefixSeen(prefixKey);
      if (userTurns >= 2 || repeat) {
        return { body: { ...body, cache_control: { type: 'ephemeral' } }, action: 'anthropic-auto-cache' };
      }
    }
    return { body, action: null };
  }
}

module.exports = { ProviderCache, hasCacheControl };
