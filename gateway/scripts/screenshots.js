'use strict';
/*
 * Starts the gateway with mock models, sends sample traffic and saves
 * dashboard screenshots to docs/images/gateway-*.png.
 *   node scripts/screenshots.js [outDir]
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');
const { createGateway } = require('../src/server');
const { seed, spreadDemoTimes } = require('./demo-traffic');

async function main() {
  const out = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'images');
  fs.mkdirSync(out, { recursive: true });
  process.env.RECALL_MOCK_LATENCY = process.env.RECALL_MOCK_LATENCY || '0.15';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-shots-'));
  const gw = createGateway({ config: { mock: true, dataDir: dir, port: 0, quality: { shadowRate: 0.25 } }, log: { info() {}, warn() {}, error: console.error } });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  await seed(base, { count: 220 });
  await new Promise((r) => setTimeout(r, 1500));
  spreadDemoTimes(gw.db, 24);
  gw.budgets.create({ name: 'Monthly, all traffic', period: 'month', limit_usd: 0.6, action: 'downgrade' });
  await new Promise((r) => setTimeout(r, 1500));

  const exe = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const scale = Number(process.env.SHOT_SCALE || 2);
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: scale, colorScheme: theme });
    for (const p of theme === 'light' ? ['overview', 'requests', 'routing', 'quality', 'playground', 'connect', 'settings', 'budgets'] : ['overview']) {
      await page.goto(`${base}/#/${p}`);
      await page.waitForTimeout(900);
      if (p === 'playground') {
        await page.fill('textarea', 'How do I reverse a linked list in Python?');
        await page.keyboard.press('Enter');
        await page.waitForTimeout(1500);
        await page.click('text=New chat');
        await page.fill('textarea', 'python: how to reverse a linked list');
        await page.keyboard.press('Enter');
        await page.waitForTimeout(1500);
      }
      await page.screenshot({ path: path.join(out, `gateway-${p}${theme === 'dark' ? '-dark' : ''}.png`) });
    }
    if (theme === 'light') {
      await page.goto(`${base}/#/requests`);
      await page.waitForTimeout(800);
      await page.click('tbody tr.click');
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(out, 'gateway-request-detail.png') });
    }
    await page.close();
  }
  await browser.close();
  await gw.close();
  console.log('screenshots written to', out);
}

main().catch((e) => { console.error(e); process.exit(1); });
