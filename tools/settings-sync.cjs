// Settings-sync check (two browsers, one settings server). Needs a THROWAWAY settings server, never the real one:
//   docker run -d --rm --name irc-settings-test --network host -u 1000:1000 -e PORT=8187 -e DATA_DIR=/data -v /tmp/s:/data \
//     -v ~/stacks/irc-settings/server.py:/app/server.py:ro python:3.12-alpine python -u /app/server.py
//   docker run --rm --network host -v "$PWD":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer -c \
//     'cd /usr/src/app && cp /t/tools/settings-sync.cjs . && node settings-sync.cjs http://127.0.0.1:8082/ /t/index.html http://127.0.0.1:8187'
// It serves the local index.html in place of the recorder's page, so it can be run before deploying.
// Settings-sync check. Serves the LOCAL index.html in place of the recorder's, against a throwaway settings server.
//   node sync-test.cjs <recorder page url> <local index.html> <settings server base>
const puppeteer = require('puppeteer'); const fs = require('fs'); const http = require('http');
const [url, htmlPath, SRV] = process.argv.slice(2);
const html = fs.readFileSync(htmlPath, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = []; const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails.push(what); };
const getJson = (u) => new Promise((res, rej) => http.get(u, (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej));
const server = () => getJson(SRV + '/settings');
async function open(browser, seed, syncUrl) {
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  p.dialogs = []; p.on('dialog', async (d) => { p.dialogs.push(d.message()); await d.accept(); });
  await p.setRequestInterception(true);
  p.on('request', (rq) => { const u = new URL(rq.url()); (u.origin + u.pathname === new URL(url).origin + '/' || u.pathname === '/index.html') && rq.resourceType() === 'document' ? rq.respond({ status: 200, contentType: 'text/html', body: html }) : rq.continue(); });
  await p.evaluateOnNewDocument((seed, syncUrl) => {
    if (sessionStorage.getItem('__seeded')) return; sessionStorage.setItem('__seeded', '1');
    localStorage.setItem('irc_sync_url', syncUrl);
    for (const [k, v] of Object.entries(seed || {})) localStorage.setItem(k, v);
  }, seed, syncUrl);
  p.errs = errs; p.ctx = ctx;
  return p;
}
const load = async (p) => { const t = Date.now(); await p.goto(url, { waitUntil: 'domcontentloaded' }); await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 30000 }); return Date.now() - t; };
const ls = (p, k) => p.evaluate((k) => localStorage.getItem(k), k);
const lsSet = (p, k, v) => p.evaluate((k, v) => localStorage.setItem(k, v), k, v);
const status = async (p) => { await p.click('#opts-btn'); await p.waitForSelector('#opts-modal.visible'); await p.evaluate(() => { const l = [...document.querySelectorAll('#opts-modal .opt-fold')].find((x) => /Back up/.test(x.textContent)); if (/▸/.test(l.textContent)) l.click(); }); await sleep(300); return p.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-hint')].map((x) => x.textContent).find((t) => /Settings sync/.test(t))); };
(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const colors = JSON.stringify({ '1:100': '#ff0000' }), tags = JSON.stringify({ fire: '#123456' });
  // 1. First browser has colors and the server is empty: they become the shared copy (seeding).
  const A = await open(browser, { irc_chan_colors: colors, irc_tag_colors: tags, irc_fav_collapsed: '1', 'trp-theme': 'dark', irc_transcribe: 'http://elsewhere:1' }, SRV);
  await load(A); await sleep(1800);
  let s = await server();
  check(s.version > 0 && s.settings.irc_chan_colors === colors && s.settings.irc_tag_colors === tags, 'seed: server got the first browser\'s colors');
  check(!('trp-theme' in s.settings) && !('irc_transcribe' in s.settings) && !('irc_sync_dirty' in s.settings) && !('irc_sync_url' in s.settings), 'per-machine keys (theme, transcript address, sync bookkeeping) stay local');
  check((await ls(A, 'irc_sync_dirty')) === '{}', 'dirty list empty after a successful send');
  // 2. A brand-new browser gets them before the page reads storage.
  const B = await open(browser, {}, SRV);
  const ms = await load(B);
  check((await ls(B, 'irc_chan_colors')) === colors && (await ls(B, 'irc_tag_colors')) === tags, 'new browser sees the shared colors');
  const note = await status(B);
  check(/Settings sync: on/.test(note), 'Options says sync is on: ' + note.slice(0, 60));
  // 3. Per-key merge: A and B each change a different key; neither overwrites the other.
  await lsSet(A, 'irc_ignored', '["a"]'); await lsSet(B, 'irc_favs', '["b"]'); await sleep(2000);
  s = await server();
  check(s.settings.irc_ignored === '["a"]' && s.settings.irc_favs === '["b"]', 'two browsers changing different keys: both kept');
  // 4. Reset all colors from B clears them for everyone.
  await B.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-btn')].find((x) => /Reset all colors/.test(x.textContent)).click());
  await sleep(2000);
  s = await server();
  check(!('irc_chan_colors' in s.settings) && !('irc_tag_colors' in s.settings) && s.settings.irc_ignored === '["a"]', 'reset in one browser removes the colors from the server, keeps the rest');
  check(B.dialogs.some((d) => /settings server keeps a daily backup/.test(d)), 'confirm text mentions every browser when sync is on');
  await A.reload({ waitUntil: 'domcontentloaded' }); await A.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5);
  check((await ls(A, 'irc_chan_colors')) === null && (await ls(A, 'irc_tag_colors')) === null, 'the other browser loses them on its next load');
  // 5. Server down: page still loads quickly, change is kept and sent when the server is back.
  const C = await open(browser, {}, 'http://127.0.0.1:8999');
  const msDown = await load(C);
  check(msDown < 9000, 'page loads with the server down (' + msDown + ' ms)');
  check(/can't be reached/.test(await status(C)), 'Options says the server is unreachable');
  await lsSet(C, 'irc_offline_key', 'x'); await sleep(1200);
  check(/irc_offline_key/.test(await ls(C, 'irc_sync_dirty')), 'offline change is remembered as unsent');
  await C.evaluate((u) => localStorage.setItem('irc_sync_url', u), SRV);   // server "comes back"
  await C.reload({ waitUntil: 'domcontentloaded' }); await C.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5); await sleep(2000);
  s = await server();
  check(s.settings.irc_offline_key === 'x', 'unsent change reaches the server on the next load');
  check(s.settings.irc_ignored === '["a"]', 'and that browser did not wipe the others\' settings');
  // 6. Import goes up to the server before the page reloads.
  const D = await open(browser, {}, SRV); await load(D);
  fs.writeFileSync('/tmp/import.json', JSON.stringify({ app: 'trp-interface-irc', version: 1, settings: { irc_imported: '1', irc_chan_colors: colors } }));
  await status(D);
  const [chooser] = await Promise.all([D.waitForFileChooser(), D.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-btn')].find((x) => /Import/.test(x.textContent)).click())]);
  await chooser.accept(['/tmp/import.json']);
  await sleep(3500);
  s = await server();
  check(s.settings.irc_imported === '1' && s.settings.irc_chan_colors === colors, 'imported settings reached the server before the reload');
  check(D.dialogs.some((d) => /Load 2 settings/.test(d)), 'import still asks first');
  for (const p of [A, B, C, D]) check(p.errs.length === 0, 'no page errors ' + JSON.stringify(p.errs));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(2); });
