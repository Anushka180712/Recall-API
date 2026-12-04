'use strict';
/*
 * Spend budgets per day or month, for everything, one API key or one project.
 * Each budget has an action for when it runs out:
 *   alert     - notify only
 *   downgrade - keep serving, but on the smallest model of each provider
 *   block     - refuse new requests with HTTP 429 until the period resets
 * Every budget also warns once when spend crosses `alert_pct` of the limit.
 */
const { id } = require('./util/hash');

const STRENGTH = { ok: 0, alert: 1, downgrade: 2, block: 3 };

function periodStart(period, now = new Date()) {
  const d = new Date(now);
  if (period === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

class Budgets {
  constructor(db, alerts) {
    this.db = db;
    this.alerts = alerts;
  }

  list() {
    return this.db.all('SELECT * FROM budgets ORDER BY created').map((b) => ({ ...b, spent: this.spent(b), period_start: periodStart(b.period) }));
  }

  create({ name, scope = 'global', scope_id = null, period = 'month', limit_usd, action = 'alert', alert_pct = 0.8 }) {
    if (!(limit_usd > 0)) throw Object.assign(new Error('limit_usd must be a positive number'), { status: 400 });
    if (!['global', 'key', 'project'].includes(scope)) throw Object.assign(new Error('scope must be global, key or project'), { status: 400 });
    if (!['day', 'month'].includes(period)) throw Object.assign(new Error('period must be day or month'), { status: 400 });
    if (!['alert', 'downgrade', 'block'].includes(action)) throw Object.assign(new Error('action must be alert, downgrade or block'), { status: 400 });
    const row = { id: id('bud'), name: name || `${period === 'day' ? 'Daily' : 'Monthly'} ${scope} budget`, scope, scope_id, period, limit_usd: Number(limit_usd), action, alert_pct: Number(alert_pct), created: Date.now() };
    this.db.insert('budgets', row);
    return row;
  }

  remove(budgetId) { this.db.run('DELETE FROM budgets WHERE id = ?', budgetId); }

  spent(b) {
    const since = periodStart(b.period);
    const sql = 'SELECT COALESCE(SUM(cost), 0) AS s FROM requests WHERE ts >= ?';
    if (b.scope === 'key') return this.db.get(sql + ' AND key_id = ?', since, b.scope_id).s;
    if (b.scope === 'project') return this.db.get(sql + ' AND project = ?', since, b.scope_id).s;
    return this.db.get(sql, since).s;
  }

  applicable(ctx) {
    return this.db.all('SELECT * FROM budgets').filter((b) => b.scope === 'global' || (b.scope === 'key' && b.scope_id === ctx.keyId) || (b.scope === 'project' && b.scope_id === ctx.project));
  }

  /** Before a request: what does the strictest exhausted budget say? */
  check(ctx) {
    let worst = { action: 'ok', budget: null };
    for (const b of this.applicable(ctx)) {
      const spent = this.spent(b);
      if (spent >= b.limit_usd && STRENGTH[b.action] > STRENGTH[worst.action]) worst = { action: b.action, budget: { ...b, spent } };
    }
    return worst;
  }

  /** After a request: raise warnings when a budget crosses its thresholds. */
  afterRequest(ctx) {
    for (const b of this.applicable(ctx)) {
      const spent = this.spent(b);
      const start = periodStart(b.period);
      const pct = spent / b.limit_usd;
      if (pct >= 1) {
        this.alerts.raise({
          kind: 'budget-exceeded', level: 'critical', dedupe: `${b.id}:${start}:100`,
          message: `${b.name} reached $${spent.toFixed(2)} of $${b.limit_usd.toFixed(2)}. Action: ${b.action}.`,
          data: { budget: b.id, spent, limit: b.limit_usd },
        });
      } else if (pct >= b.alert_pct) {
        this.alerts.raise({
          kind: 'budget-warning', level: 'warn', dedupe: `${b.id}:${start}:warn`,
          message: `${b.name} is at ${Math.round(pct * 100)}% ($${spent.toFixed(2)} of $${b.limit_usd.toFixed(2)}).`,
          data: { budget: b.id, spent, limit: b.limit_usd },
        });
      }
    }
  }
}

module.exports = { Budgets, periodStart };
