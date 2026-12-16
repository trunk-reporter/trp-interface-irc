// Reset-all-colors check, run against a live recorder that serves this interface (headless Chrome, throwaway profile).
//
//   docker run --rm --network host -v "$PWD/tools":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer \
//     -c 'cd /usr/src/app && cp /t/reset-colors.cjs . && node reset-colors.cjs http://127.0.0.1:8082/'
//
// Exits 1 if any check fails.
const puppeteer = require('puppeteer');
const url = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = []; const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails.push(what); };
(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const p = await browser.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  let dialogs = [], mode = 'dismiss';
  p.on('dialog', async (d) => { dialogs.push(d.message()); mode === 'accept' ? await d.accept() : await d.dismiss(); });
  await p.setViewport({ width: 1280, height: 900 });
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 30000 });
  // Seed: 2 channel colors, 1 tag color (+ an unrelated key that must survive)
  await p.evaluate(() => {
    localStorage.setItem('irc_chan_colors', JSON.stringify({ '1:100': '#ff0000', '1:101': '#00ff00' }));
    localStorage.setItem('irc_tag_colors', JSON.stringify({ fire: '#123456' }));
    localStorage.setItem('irc_fav_collapsed', '1');
  });
  await p.reload({ waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 30000 });
  await p.click('#opts-btn');
  await p.waitForSelector('#opts-modal.visible .opt-btn');
  const btnInfo = () => p.evaluate(() => { const b = [...document.querySelectorAll('#opts-modal .opt-btn')].find((x) => /Reset all colors/.test(x.textContent)); return b ? { dis: b.disabled, status: b.parentElement.querySelector('.tg-field-status').textContent } : null; });
  let b = await btnInfo();
  check(b && !b.dis, 'Reset button present and enabled when colors exist');
  check(b && b.status === '2 channel, 1 tag', 'status shows counts (got ' + (b && b.status) + ')');
  // Cancel keeps colors
  mode = 'dismiss';
  await p.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-btn')].find((x) => /Reset all colors/.test(x.textContent)).click());
  await sleep(300);
  check(dialogs.length === 1 && /2 channel colors and 1 tag color/.test(dialogs[0]), 'confirm dialog names the counts: ' + JSON.stringify(dialogs[0]));
  let st = await p.evaluate(() => [localStorage.getItem('irc_chan_colors'), localStorage.getItem('irc_tag_colors')]);
  check(st[0] && st[1], 'cancel leaves both color keys in place');
  // Accept clears
  mode = 'accept';
  await p.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-btn')].find((x) => /Reset all colors/.test(x.textContent)).click());
  await sleep(500);
  st = await p.evaluate(() => [localStorage.getItem('irc_chan_colors'), localStorage.getItem('irc_tag_colors'), localStorage.getItem('irc_fav_collapsed')]);
  check(st[0] === null && st[1] === null, 'accept removes irc_chan_colors and irc_tag_colors');
  check(st[2] === '1', 'unrelated setting (irc_fav_collapsed) untouched');
  b = await btnInfo();
  check(b && b.dis && b.status === 'no custom colors set', 'after reset: button disabled, says none set (got ' + JSON.stringify(b) + ')');
  // Survives reload
  await p.reload({ waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 30000 });
  st = await p.evaluate(() => [localStorage.getItem('irc_chan_colors'), localStorage.getItem('irc_tag_colors')]);
  check(st[0] === null && st[1] === null, 'colors stay cleared after reload');
  check(errs.length === 0, 'no page errors ' + JSON.stringify(errs));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(2); });
