'use strict';
const crypto = require('node:crypto');

/** Stable JSON: object keys sorted, so equal requests hash equally. */
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  }
  return JSON.stringify(v ?? null);
}

function sha(v) {
  return crypto.createHash('sha256').update(typeof v === 'string' ? v : stable(v)).digest('hex');
}

function id(prefix) {
  return prefix + '_' + crypto.randomBytes(12).toString('base64url');
}

module.exports = { stable, sha, id };
