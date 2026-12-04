'use strict';
/*
 * Model catalogue: list prices in USD per 1M tokens, the routing tier of each
 * model, and the quirks the gateway has to respect when it switches models.
 *
 * Prices checked on 2026-12-04 against:
 *   - Anthropic: platform.claude.com pricing / model overview
 *   - OpenAI:    developers.openai.com model pages (gpt-6.2-sol, gpt-6-luna, ...)
 * Override or extend any entry with `pricing` in recall.config.json; providers
 * change prices more often than this file changes.
 */

const PRICES_AS_OF = '2026-12-04';

// cacheRead / cacheWrite are per 1M tokens. For OpenAI cacheWrite is the
// documented "cache writes" rate where one exists; otherwise input price.
const MODELS = {
  // Anthropic, current generation
  'claude-fable-5-2': { provider: 'anthropic', tier: 'frontier', input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-opus-5-5': { provider: 'anthropic', tier: 'large', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { provider: 'anthropic', tier: 'medium', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': {
    provider: 'anthropic', tier: 'small', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
    // Haiku 5.5 prices are for prompts up to 100K tokens.
    longContext: { above: 100_000, input: 0.5, output: 2.5 },
  },
  // Anthropic, still served
  'claude-fable-5-1': { provider: 'anthropic', tier: 'frontier', input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'claude-fable-5': { provider: 'anthropic', tier: 'frontier', input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'claude-opus-5': { provider: 'anthropic', tier: 'large', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { provider: 'anthropic', tier: 'large', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { provider: 'anthropic', tier: 'large', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { provider: 'anthropic', tier: 'large', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5': { provider: 'anthropic', tier: 'medium', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { provider: 'anthropic', tier: 'medium', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { provider: 'anthropic', tier: 'small', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },

  // OpenAI, current generation
  'gpt-6.2-astra': { provider: 'openai', tier: 'large', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 8 },
  'gpt-6-astra': { provider: 'openai', tier: 'large', input: 10, output: 50, cacheRead: 1, cacheWrite: 10 },
  'gpt-6.2-sol': { provider: 'openai', tier: 'medium', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.1-sol': { provider: 'openai', tier: 'medium', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  'gpt-6-sol': { provider: 'openai', tier: 'medium', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
  'gpt-6.1-terra': { provider: 'openai', tier: 'medium', input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1 },
  'gpt-6-luna': { provider: 'openai', tier: 'small', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  // OpenAI, older but common
  'gpt-5.6-sol': { provider: 'openai', tier: 'large', input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
  'gpt-5.6-terra': { provider: 'openai', tier: 'medium', input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  'gpt-5.6-luna': { provider: 'openai', tier: 'small', input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.2 },
  'gpt-5.5': { provider: 'openai', tier: 'large', input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5 },
  'gpt-5.4': { provider: 'openai', tier: 'large', input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-5.4-mini': { provider: 'openai', tier: 'small', input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.75 },
  'gpt-5-mini': { provider: 'openai', tier: 'small', input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  'gpt-4o': { provider: 'openai', tier: 'medium', input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  'gpt-4o-mini': { provider: 'openai', tier: 'small', input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },

  // Embeddings (semantic cache)
  'text-embedding-3-small': { provider: 'openai', tier: 'embedding', input: 0.02, output: 0 },
  'text-embedding-3-large': { provider: 'openai', tier: 'embedding', input: 0.13, output: 0 },
};

/** Default model for each routing tier. `frontier` is never routed *to*. */
const DEFAULT_TIERS = {
  anthropic: { small: 'claude-haiku-5-5', medium: 'claude-sonnet-5-5', large: 'claude-opus-5-5' },
  openai: { small: 'gpt-6-luna', medium: 'gpt-6.2-sol', large: 'gpt-6.2-astra' },
};

const TIER_RANK = { small: 0, medium: 1, large: 2, frontier: 3 };

/** Batch APIs (Anthropic Message Batches, OpenAI Batch) bill 50% of standard. */
const BATCH_DISCOUNT = 0.5;

let overrides = {};
function setOverrides(o) { overrides = o || {}; }

function lookup(model) {
  if (!model) return null;
  if (overrides[model]) return { ...(MODELS[model] || {}), ...overrides[model], id: model };
  if (MODELS[model]) return { ...MODELS[model], id: model };
  // Dated snapshots and aliases: "gpt-6.2-sol-2026-10-01" -> "gpt-6.2-sol".
  const base = Object.keys(MODELS).filter((k) => model.startsWith(k + '-')).sort((a, b) => b.length - a.length)[0];
  return base ? { ...MODELS[base], id: model } : null;
}

function providerOf(model) {
  const m = lookup(model);
  if (m) return m.provider;
  if (/^claude/i.test(model || '')) return 'anthropic';
  if (/^(gpt|o\d|chatgpt|text-embedding)/i.test(model || '')) return 'openai';
  return null;
}

/**
 * Cost in USD of one call.
 * @param {string} model
 * @param {{input?: number, output?: number, cacheRead?: number, cacheWrite?: number}} usage
 *   `input` = uncached input tokens only.
 * @param {{batch?: boolean}} [opts]
 */
function cost(model, usage, opts = {}) {
  const m = lookup(model);
  if (!m) return 0;
  const totalIn = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
  let inP = m.input;
  let outP = m.output;
  if (m.longContext && totalIn > m.longContext.above) {
    inP = m.longContext.input;
    outP = m.longContext.output;
  }
  const scale = inP / m.input; // long-context premium also scales cache rates
  const usd =
    ((usage.input || 0) * inP +
      (usage.output || 0) * outP +
      (usage.cacheRead || 0) * (m.cacheRead ?? m.input) * scale +
      (usage.cacheWrite || 0) * (m.cacheWrite ?? m.input) * scale) /
    1e6;
  return opts.batch ? usd * BATCH_DISCOUNT : usd;
}

function list() {
  return Object.keys({ ...MODELS, ...overrides }).map((id) => lookup(id));
}

/**
 * The model a request would have used without Recall: the requested model,
 * or for "auto" the provider's large tier (what you would otherwise pick).
 */
function baselineModel(requested, served, tiers) {
  if (lookup(requested)) return requested;
  const provider = providerOf(served) || 'openai';
  const t = (tiers && tiers[provider]) || DEFAULT_TIERS[provider];
  return t.large;
}

module.exports = { baselineModel, PRICES_AS_OF, MODELS, DEFAULT_TIERS, TIER_RANK, BATCH_DISCOUNT, lookup, providerOf, cost, list, setOverrides };
