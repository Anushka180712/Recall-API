#!/usr/bin/env node
'use strict';
/*
 * recall-gateway [start|demo|keys] [--mock] [--port 8787]
 *
 *   start   run the gateway (default)
 *   demo    run with a fake model and fill the dashboard with sample traffic
 *   key     create a gateway key and print it once
 */
const { createGateway } = require('../src/server');

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'start';
const flag = (name) => args.includes('--' + name);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };

async function main() {
  const config = {};
  if (flag('mock') || cmd === 'demo') config.mock = true;
  if (opt('port')) config.port = Number(opt('port'));
  if (opt('host')) config.host = opt('host');
  if (cmd === 'demo' && !process.env.RECALL_DATA_DIR) config.dataDir = '.recall-demo';

  const gw = createGateway({ config });
  if (cmd === 'key') {
    const k = gw.auth.createKey({ name: opt('name') || 'CLI key', project: opt('project') || null });
    console.log(`Created gateway key "${k.name}". It is shown only once:\n\n  ${k.secret}\n`);
    gw.db.close();
    return;
  }

  const addr = await gw.listen();
  const cfg = gw.cfg();
  const url = `http://${addr.address === '::' || addr.address === '0.0.0.0' ? 'localhost' : addr.address}:${addr.port}`;
  const providers = [gw.providers.hasServerKey('anthropic') && 'Anthropic', gw.providers.hasServerKey('openai') && 'OpenAI'].filter(Boolean);
  console.log(`
  Recall gateway ${gw.version}${cfg.mock ? '  (mock models: no API calls, no spend)' : ''}

  Dashboard     ${url}
  OpenAI API    ${url}/v1        (base_url for the OpenAI SDK)
  Anthropic API ${url}           (base_url for the Anthropic SDK)
  Providers     ${providers.length ? providers.join(', ') : 'none configured; clients must send their own key'}
  Auth          ${gw.auth.openMode() ? 'open on localhost (create a key in the dashboard to require one)' : 'gateway keys required'}
`);
  const code = !cfg.mock && gw.setup.setupCode();
  if (code) {
    console.log(`  First run: open the dashboard to finish setup (admin token and provider keys).
  From another computer it asks for this one-time setup code:  ${code}
`);
  }

  if (cmd === 'demo') {
    const { seed } = require('../scripts/demo-traffic');
    await seed(url, { count: Number(opt('count')) || 160 });
    require('../scripts/demo-traffic').spreadDemoTimes(gw.db, 24);
    console.log('  Sample traffic sent. Open the dashboard.\n');
  }

  const shutdown = async () => { await gw.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => { console.error(err); process.exit(1); });
