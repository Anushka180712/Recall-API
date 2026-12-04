'use strict';
/*
 * Who is calling.
 *
 * Apps authenticate with a gateway key (rk-...), created in the dashboard or
 * listed in RECALL_GATEWAY_KEYS. The gateway then uses its own provider keys.
 *
 * Apps may instead send their own provider key (sk-ant-... or sk-...): that key
 * is used for that request only and is never stored. Spend is tracked under a
 * short fingerprint of the key.
 *
 * With no gateway keys configured, the gateway accepts unauthenticated calls
 * from this machine only (localhost), which suits a personal setup.
 */
const crypto = require('node:crypto');
const { sha, id } = require('./util/hash');

function bearer(headers) {
  const a = headers.authorization || '';
  if (/^bearer\s+/i.test(a)) return a.replace(/^bearer\s+/i, '').trim();
  return (headers['x-api-key'] || '').trim() || null;
}

function isLoopback(addr) {
  return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class Auth {
  constructor(db, cfg) {
    this.db = db;
    this.cfg = cfg;
  }

  createKey({ name, project = null }) {
    const secret = 'rk-' + crypto.randomBytes(24).toString('base64url');
    const row = { id: id('key'), name: name || 'Untitled key', key_hash: sha(secret), prefix: secret.slice(0, 9), project, created: Date.now() };
    this.db.insert('api_keys', row);
    return { ...row, secret };
  }

  listKeys() {
    return this.db.all('SELECT id, name, prefix, project, created, last_used, revoked FROM api_keys ORDER BY created DESC');
  }

  revokeKey(keyId) { this.db.run('UPDATE api_keys SET revoked = 1 WHERE id = ?', keyId); }

  openMode() {
    return !this.cfg().gatewayKeys.length && !this.db.get('SELECT 1 AS x FROM api_keys WHERE revoked = 0 LIMIT 1');
  }

  /**
   * @returns {{ok: true, keyId: string, project: string|null, providerKey: string|null, providerKeyFor: string|null} | {ok: false, status: number, message: string}}
   */
  identify(headers, remoteAddress) {
    const token = bearer(headers);
    const project = headers['x-recall-project'] ? String(headers['x-recall-project']).slice(0, 64) : null;
    const cfg = this.cfg();
    if (token) {
      if (cfg.gatewayKeys.some((k) => safeEqual(k, token))) return { ok: true, keyId: 'cfg:' + sha(token).slice(0, 8), project, providerKey: null };
      if (this.isAdminToken(token)) return { ok: true, keyId: 'dashboard', project: project || 'playground', providerKey: null };
      const row = this.db.get('SELECT * FROM api_keys WHERE key_hash = ?', sha(token));
      if (row) {
        if (row.revoked) return { ok: false, status: 401, message: 'This gateway key was revoked.' };
        this.db.run('UPDATE api_keys SET last_used = ? WHERE id = ?', Date.now(), row.id);
        return { ok: true, keyId: row.id, project: project || row.project, providerKey: null };
      }
      if (/^sk-ant-/.test(token)) return { ok: true, keyId: 'byok:' + sha(token).slice(0, 8), project, providerKey: token, providerKeyFor: 'anthropic' };
      if (/^sk-/.test(token)) return { ok: true, keyId: 'byok:' + sha(token).slice(0, 8), project, providerKey: token, providerKeyFor: 'openai' };
      if (this.openMode() && isLoopback(remoteAddress)) return { ok: true, keyId: 'local', project, providerKey: null };
      return { ok: false, status: 401, message: 'Unknown API key. Use a gateway key (rk-...) or your own provider key.' };
    }
    if (this.openMode() && isLoopback(remoteAddress)) return { ok: true, keyId: 'local', project, providerKey: null };
    return { ok: false, status: 401, message: 'Missing API key. Send a gateway key as "Authorization: Bearer rk-..." or "x-api-key".' };
  }

  isAdminToken(token) {
    const cfg = this.cfg();
    if (cfg.adminToken) return safeEqual(cfg.adminToken, token);
    return !!(cfg.adminTokenHash && this.setup && this.setup.checkAdmin(token));
  }

  /** Dashboard / admin API access. */
  admin(headers, remoteAddress) {
    const token = bearer(headers) || headers['x-recall-admin'];
    const cfg = this.cfg();
    if (cfg.adminToken || cfg.adminTokenHash) return !!token && this.isAdminToken(token);
    return isLoopback(remoteAddress);
  }
}

module.exports = { Auth, bearer, isLoopback };
