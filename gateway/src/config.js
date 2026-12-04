'use strict';
/*
 * Configuration: built-in defaults, then recall.config.json, then environment
 * variables, then settings saved from the dashboard (stored in the database,
 * applied at runtime by `applyOverrides`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_TIERS } = require('./pricing');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  dataDir: '.recall',
  adminToken: null,
  // When true, provider calls are answered by a local fake model. Lets you try
  // the dashboard, run the demo and the tests without API keys or spend.
  mock: false,
  providers: {
    anthropic: { apiKey: null, baseURL: null },
    openai: { apiKey: null, baseURL: null },
  },
  // Gateway keys your apps use instead of provider keys. Clients may also send
  // their own provider key, which is then used for that request only.
  gatewayKeys: [],
  cache: {
    enabled: true,
    semantic: true,
    embedder: 'auto', // auto | openai | local
    threshold: { openai: 0.93, local: 0.86 },
    // Semantic hits below this score are double-checked by a small model
    // before reuse ("are these the same question?"). 1 = always verify.
    verifyBelow: 0.97,
    ttlHours: 168,
    maxTemperature: 1,
    scanLimit: 5000,
    // shared: apps behind this gateway share answers. key: each key has its own
    // cache. Requests that bring their own provider key always get their own.
    scope: 'shared',
  },
  routing: {
    enabled: true,
    // downgrade: may send an easy prompt to a cheaper model than requested, never a
    //            more expensive one. Model "auto" picks freely.
    // auto-only: only route requests that ask for model "auto".
    mode: 'downgrade',
    tiers: DEFAULT_TIERS,
    thresholds: { medium: 0.3, large: 0.62 },
    escalate: true,
    sticky: true,
  },
  optimize: {
    enabled: true,
    whitespace: true,
    dedupe: true,
    trimHistory: true,
    maxHistoryTokens: 48000,
    keepLastTurns: 6,
  },
  providerCache: { enabled: true, minTokens: 1024 },
  batch: { enabled: true, flushSeconds: 30, maxPerBatch: 1000, pollSeconds: 30 },
  quality: {
    shadowRate: 0.05,
    judge: { anthropic: 'claude-sonnet-5-5', openai: 'gpt-6.2-sol' },
    verifier: { anthropic: 'claude-haiku-5-5', openai: 'gpt-6-luna' },
  },
  alerts: { webhookUrl: null },
  pricing: {},
  logBodies: true,
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function merge(a, b) {
  if (!isObj(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(a?.[k]) ? merge(a[k], v) : v;
  return out;
}

function fromEnv(env) {
  const c = {};
  if (env.RECALL_HOST) c.host = env.RECALL_HOST;
  if (env.PORT || env.RECALL_PORT) c.port = Number(env.RECALL_PORT || env.PORT);
  if (env.RECALL_DATA_DIR) c.dataDir = env.RECALL_DATA_DIR;
  if (env.RECALL_ADMIN_TOKEN) c.adminToken = env.RECALL_ADMIN_TOKEN;
  if (env.RECALL_MOCK) c.mock = env.RECALL_MOCK === '1' || env.RECALL_MOCK === 'true';
  if (env.RECALL_GATEWAY_KEYS) c.gatewayKeys = env.RECALL_GATEWAY_KEYS.split(',').map((s) => s.trim()).filter(Boolean);
  if (env.RECALL_ALERT_WEBHOOK) c.alerts = { webhookUrl: env.RECALL_ALERT_WEBHOOK };
  const p = {};
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_BASE_URL) p.anthropic = { apiKey: env.ANTHROPIC_API_KEY || null, baseURL: env.ANTHROPIC_BASE_URL || null };
  if (env.OPENAI_API_KEY || env.OPENAI_BASE_URL) p.openai = { apiKey: env.OPENAI_API_KEY || null, baseURL: env.OPENAI_BASE_URL || null };
  if (Object.keys(p).length) c.providers = p;
  return c;
}

function load({ file, env = process.env, overrides = {} } = {}) {
  let cfg = DEFAULTS;
  const f = file || env.RECALL_CONFIG || path.resolve('recall.config.json');
  if (fs.existsSync(f)) cfg = merge(cfg, JSON.parse(fs.readFileSync(f, 'utf8')));
  cfg = merge(cfg, fromEnv(env));
  cfg = merge(cfg, overrides);
  return cfg;
}

// Settings the dashboard is allowed to change at runtime.
const EDITABLE = ['cache', 'routing', 'optimize', 'providerCache', 'batch', 'quality', 'alerts'];

function applyOverrides(cfg, saved) {
  let out = cfg;
  for (const k of EDITABLE) if (saved && saved[k] !== undefined) out = { ...out, [k]: merge(out[k], saved[k]) };
  return out;
}

module.exports = { DEFAULTS, load, merge, applyOverrides, EDITABLE };
