'use strict';
/*
 * Storage on Node's built-in SQLite (node:sqlite): one file, no native build
 * step, nothing to install. Everything the gateway learns lives here: the
 * request log behind the dashboard, the response cache, batch jobs, budgets,
 * alerts, API keys and settings.
 */
const fs = require('node:fs');
const path = require('node:path');

// node:sqlite prints an ExperimentalWarning on Node 22. It is stable enough
// for this use; keep the console clean.
const emit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  const msg = typeof w === 'string' ? w : w && w.message;
  if (msg && /SQLite is an experimental feature/.test(msg)) return;
  return emit.call(process, w, ...rest);
};
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, key_id TEXT, project TEXT,
  format TEXT, provider TEXT, requested_model TEXT, model TEXT,
  route_reason TEXT, complexity REAL, cache TEXT, cache_score REAL,
  stream INTEGER DEFAULT 0, batch INTEGER DEFAULT 0, status INTEGER, error TEXT,
  latency_ms INTEGER, ttft_ms INTEGER,
  input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
  est_original_tokens INTEGER DEFAULT 0, est_sent_tokens INTEGER DEFAULT 0,
  cost REAL DEFAULT 0, baseline_cost REAL DEFAULT 0,
  save_cache REAL DEFAULT 0, save_routing REAL DEFAULT 0, save_compress REAL DEFAULT 0,
  save_provider_cache REAL DEFAULT 0, save_batch REAL DEFAULT 0,
  escalated INTEGER DEFAULT 0, flags TEXT, feedback INTEGER,
  prompt_preview TEXT, response_preview TEXT, cache_entry TEXT
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS requests_key ON requests(key_id, ts);

CREATE TABLE IF NOT EXISTS cache_entries (
  id TEXT PRIMARY KEY, ns TEXT NOT NULL, exact_key TEXT NOT NULL,
  prompt TEXT, features TEXT, embedding BLOB, embedder TEXT,
  format TEXT, model TEXT, response TEXT NOT NULL, usage TEXT, cost REAL DEFAULT 0,
  created INTEGER, expires INTEGER, hits INTEGER DEFAULT 0, last_hit INTEGER,
  disabled INTEGER DEFAULT 0, bad_votes INTEGER DEFAULT 0, semantic_ok INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cache_exact ON cache_entries(exact_key);
CREATE INDEX IF NOT EXISTS cache_ns ON cache_entries(ns, created);

CREATE TABLE IF NOT EXISTS sticky_routes (conv TEXT PRIMARY KEY, model TEXT, ts INTEGER);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY, provider TEXT, provider_batch_id TEXT, status TEXT,
  created INTEGER, submitted INTEGER, completed INTEGER, count INTEGER DEFAULT 0,
  input_file_id TEXT, output_file_id TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS batch_items (
  id TEXT PRIMARY KEY, job_id TEXT, batch_id TEXT, format TEXT, provider TEXT,
  requested_model TEXT, model TEXT, body TEXT, status TEXT, result TEXT, error TEXT,
  cost REAL DEFAULT 0, baseline_cost REAL DEFAULT 0, created INTEGER, completed INTEGER,
  key_id TEXT, webhook TEXT, dedupe_of TEXT, metadata TEXT
);
CREATE INDEX IF NOT EXISTS batch_items_job ON batch_items(job_id);
CREATE INDEX IF NOT EXISTS batch_items_status ON batch_items(status);

CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY, name TEXT, scope TEXT, scope_id TEXT, period TEXT,
  limit_usd REAL, action TEXT, alert_pct REAL DEFAULT 0.8, created INTEGER
);
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, ts INTEGER, kind TEXT, level TEXT, message TEXT, data TEXT,
  dedupe TEXT UNIQUE, acknowledged INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, name TEXT, key_hash TEXT UNIQUE, prefix TEXT,
  project TEXT, created INTEGER, last_used INTEGER, revoked INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS shadow_evals (
  id TEXT PRIMARY KEY, request_id TEXT, ts INTEGER, kind TEXT,
  candidate_model TEXT, reference_model TEXT, judge_model TEXT,
  score REAL, verdict TEXT, reason TEXT, cost REAL DEFAULT 0, status TEXT
);
`;

function open(dataDir) {
  let file = ':memory:';
  if (dataDir && dataDir !== ':memory:') {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, 'recall.db');
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);

  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  // Small helpers so callers don't juggle prepared statements.
  const api = {
    raw: db,
    run: (sql, ...p) => stmt(sql).run(...p),
    get: (sql, ...p) => stmt(sql).get(...p),
    all: (sql, ...p) => stmt(sql).all(...p),
    insert(table, row) {
      const keys = Object.keys(row).filter((k) => row[k] !== undefined);
      const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
      return stmt(sql).run(...keys.map((k) => norm(row[k])));
    },
    update(table, id, patch) {
      const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
      if (!keys.length) return;
      const sql = `UPDATE ${table} SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE id = ?`;
      return stmt(sql).run(...keys.map((k) => norm(patch[k])), id);
    },
    getSetting(k, fallback = null) {
      const r = stmt('SELECT v FROM settings WHERE k = ?').get(k);
      return r ? JSON.parse(r.v) : fallback;
    },
    setSetting(k, v) {
      stmt('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
    },
    close: () => db.close(),
  };
  return api;
}

function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

module.exports = { open };
