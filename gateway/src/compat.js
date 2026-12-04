'use strict';
/*
 * Per-model request fixes. When the router swaps a model, parameters that
 * were valid for the requested model may be rejected by the new one. These
 * rules keep the request valid without changing what is asked.
 */

// Anthropic models that reject sampling parameters and fixed thinking budgets.
const ANTHROPIC_NO_SAMPLING = /^claude-(fable|mythos|opus|sonnet|haiku)-5|^claude-opus-4-[78]/;
const ANTHROPIC_NO_DISABLED_THINKING = /^claude-(opus-5-5|fable|mythos)/;
// OpenAI reasoning-era models take max_completion_tokens instead of max_tokens.
const OPENAI_COMPLETION_TOKENS = /^(gpt-[5-9]|o\d)/;

function fix(provider, model, body) {
  const out = { ...body, model };
  const actions = [];
  if (provider === 'anthropic') {
    if (ANTHROPIC_NO_SAMPLING.test(model)) {
      for (const k of ['temperature', 'top_p', 'top_k']) {
        if (out[k] !== undefined) { delete out[k]; actions.push(`dropped-${k}`); }
      }
      if (out.thinking && out.thinking.type === 'enabled') { out.thinking = { type: 'adaptive' }; actions.push('thinking-budget-to-adaptive'); }
    }
    if (out.thinking && out.thinking.type === 'disabled') {
      if (/^claude-sonnet-5-5/.test(model)) { out.thinking = { type: 'between_tools' }; actions.push('thinking-disabled-to-between-tools'); }
      else if (ANTHROPIC_NO_DISABLED_THINKING.test(model)) { delete out.thinking; actions.push('thinking-disabled-removed'); }
    }
    if (!out.max_tokens) { out.max_tokens = 16000; actions.push('default-max-tokens'); }
  } else if (provider === 'openai') {
    if (OPENAI_COMPLETION_TOKENS.test(model) && out.max_tokens !== undefined && out.max_completion_tokens === undefined) {
      out.max_completion_tokens = out.max_tokens;
      delete out.max_tokens;
      actions.push('max-tokens-renamed');
    }
  }
  return { body: out, actions };
}

/** Parameters we may drop and retry once if a provider rejects them. */
const DROPPABLE = ['temperature', 'top_p', 'top_k', 'presence_penalty', 'frequency_penalty', 'logprobs', 'top_logprobs', 'logit_bias', 'seed', 'reasoning_effort'];

function droppableFromError(err, body) {
  const msg = String((err && (err.message || (err.error && err.error.message))) || '');
  if (!/unsupported|not supported|does not support|unrecognized|unknown parameter|not allowed/i.test(msg)) return null;
  return DROPPABLE.find((p) => body[p] !== undefined && msg.includes(p)) || null;
}

module.exports = { fix, droppableFromError };
