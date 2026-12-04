'use strict';
/*
 * Alerts: stored for the dashboard, and posted to a webhook when one is set.
 * The webhook body works with Slack and Discord incoming webhooks ("text" /
 * "content") and carries the structured alert for anything else.
 */
const { id } = require('./util/hash');

class Alerts {
  constructor(db, cfg, log = console) {
    this.db = db;
    this.cfg = cfg;
    this.log = log;
  }

  /** Raise an alert once per `dedupe` key. Returns true when it is new. */
  raise({ kind, level = 'warn', message, data = {}, dedupe }) {
    try {
      this.db.insert('alerts', { id: id('al'), ts: Date.now(), kind, level, message, data, dedupe: dedupe || id('d') });
    } catch (err) {
      if (/UNIQUE/.test(String(err.message))) return false;
      throw err;
    }
    const url = this.cfg().alerts && this.cfg().alerts.webhookUrl;
    if (url) {
      const text = `[Recall ${level}] ${message}`;
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text, alert: { kind, level, message, data } }) })
        .catch((err) => this.log.warn && this.log.warn('alert webhook failed:', err.message));
    }
    return true;
  }

  list({ limit = 100, unacknowledged = false } = {}) {
    const rows = unacknowledged
      ? this.db.all('SELECT * FROM alerts WHERE acknowledged = 0 ORDER BY ts DESC LIMIT ?', limit)
      : this.db.all('SELECT * FROM alerts ORDER BY ts DESC LIMIT ?', limit);
    return rows.map((r) => ({ ...r, data: r.data ? JSON.parse(r.data) : {} }));
  }

  ack(alertId) { this.db.run('UPDATE alerts SET acknowledged = 1 WHERE id = ?', alertId); }
  ackAll() { this.db.run('UPDATE alerts SET acknowledged = 1'); }
}

module.exports = { Alerts };
