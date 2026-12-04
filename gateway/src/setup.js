'use strict';
/*
 * First-run setup, for hosted installs (Render, Railway, Fly, a VPS...).
 *
 * If the gateway starts without RECALL_ADMIN_TOKEN, the dashboard opens a
 * setup screen where you pick an admin token and paste your Anthropic and/or
 * OpenAI keys. On a hosted install, setup also asks for a one-time code that
 * the gateway prints in its logs at startup, so nobody else who finds the URL
 * first can claim it. From this machine (localhost) no code is needed.
 *
 * Keys saved here live in the gateway's SQLite file (in RECALL_DATA_DIR), so
 * keep that volume private. Environment variables always win over them.
 */
const crypto = require('node:crypto');

const SECRETS = 'secrets';
const PROVIDERS = ['anthropic', 'openai'];
const KEY_SHAPE = { anthropic: /^sk-ant-[\w-]{10,}$/, openai: /^sk-[\w-]{10,}$/ };

function hashToken(token, salt) {
  return crypto.createHash('sha256').update(salt + '\u0000' + token).digest('hex');
}

function hint(key) {
  return key ? `${key.slice(0, 7)}…${key.slice(-4)}` : null;
}

class Setup {
  /**
   * @param {object} db
   * @param {() => object} base config before secrets (env and file values)
   * @param {() => void} onChange called after secrets change, to rebuild config
   */
  constructor(db, base, onChange) {
    this.db = db;
    this.base = base;
    this.onChange = onChange;
    this.code = null;
  }

  secrets() {
    return this.db.getSetting(SECRETS, {});
  }

  /** Fill in what the environment and config file didn't set. */
  apply(cfg) {
    const s = this.secrets();
    let out = cfg;
    if (!cfg.adminToken && s.admin) out = { ...out, adminTokenHash: s.admin };
    const providers = { ...out.providers };
    for (const p of PROVIDERS) {
      const key = s.providers && s.providers[p];
      if (key && !(providers[p] && providers[p].apiKey)) providers[p] = { ...(providers[p] || {}), apiKey: key };
    }
    return { ...out, providers };
  }

  needed() {
    const b = this.base();
    return !b.adminToken && !this.secrets().admin;
  }

  /** One-time code printed in the logs; created when setup is still needed. */
  setupCode() {
    if (!this.needed()) return null;
    if (!this.code) this.code = crypto.randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})/, '$1-');
    return this.code;
  }

  checkAdmin(token) {
    const s = this.secrets();
    if (!s.admin || !token) return false;
    const expected = Buffer.from(s.admin.hash);
    const got = Buffer.from(hashToken(token, s.admin.salt));
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
  }

  /**
   * Finish setup.
   * @param {{code?: string, adminToken: string, anthropicKey?: string, openaiKey?: string}} body
   * @param {boolean} local request from this machine
   */
  complete(body, local) {
    if (!this.needed()) throw Object.assign(new Error('Setup is already done. Sign in with the admin token.'), { status: 409 });
    const code = String((body && body.code) || '').trim().toUpperCase();
    if (!local && (!this.code || code !== this.code)) throw Object.assign(new Error('That setup code is not right. It is printed in the gateway logs at startup.'), { status: 403 });
    const token = String((body && body.adminToken) || '');
    if (token.length < 12) throw Object.assign(new Error('Pick an admin token of at least 12 characters.'), { status: 400 });
    for (const p of PROVIDERS) {
      const key = String(body[p === 'anthropic' ? 'anthropicKey' : 'openaiKey'] || '').trim();
      if (key && !KEY_SHAPE[p].test(key)) throw Object.assign(new Error(`That doesn't look like ${p === 'anthropic' ? 'an Anthropic key (sk-ant-…)' : 'an OpenAI key (sk-…)'}.`), { status: 400 });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const s = this.secrets();
    s.admin = { salt, hash: hashToken(token, salt), at: Date.now() };
    this.db.setSetting(SECRETS, s);
    this.setProviderKeys({ anthropic: body.anthropicKey, openai: body.openaiKey }, { skipEmpty: true });
    this.code = null;
    this.onChange();
    return { ok: true };
  }

  /** Save or clear provider keys from the dashboard ('' clears, undefined leaves alone). */
  setProviderKeys(keys, { skipEmpty = false } = {}) {
    const s = this.secrets();
    s.providers = { ...(s.providers || {}) };
    for (const p of PROVIDERS) {
      const v = keys[p];
      if (v === undefined || v === null || (skipEmpty && v === '')) continue;
      const key = String(v).trim();
      if (key && !KEY_SHAPE[p].test(key)) {
        throw Object.assign(new Error(`That doesn't look like ${p === 'anthropic' ? 'an Anthropic key (sk-ant-…)' : 'an OpenAI key (sk-…)'}.`), { status: 400 });
      }
      if (key) s.providers[p] = key;
      else delete s.providers[p];
    }
    this.db.setSetting(SECRETS, s);
    this.onChange();
  }

  /** What the dashboard may show: where each key comes from, never the key itself. */
  status() {
    const base = this.base();
    const s = this.secrets();
    const out = {};
    for (const p of PROVIDERS) {
      const env = base.providers[p] && base.providers[p].apiKey;
      const saved = s.providers && s.providers[p];
      out[p] = { configured: !!(env || saved), source: env ? 'environment' : saved ? 'dashboard' : null, hint: hint(env || saved) };
    }
    return out;
  }
}

module.exports = { Setup, hashToken, KEY_SHAPE };
