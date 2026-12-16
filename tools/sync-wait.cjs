// Proves the settings-sync wait is paid once, not on every load. A server that ACCEPTS the
// connection and never answers is the bad case (a dropping firewall); a closed port refuses at once
// and costs nothing. The page opens its WebSocket to the recorder only after the sync block, so the
// time to that is the wait itself -- DOMContentLoaded is no use, a top-level await does not delay it.
// It brings its own settings servers up and down on port 8188, so it needs nothing but a recorder
// serving this interface (headless Chrome, throwaway profile):
//
//   docker run --rm --network host -v "$PWD/tools":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer \
//     -c 'cd /usr/src/app && cp /t/sync-wait.cjs . && node sync-wait.cjs <url>'
//
// Exits 1 if any check fails.
const puppeteer = require('puppeteer'); const http = require('http');
const [url] = process.argv.slice(2);
if (!url) { console.error('usage: sync-wait.cjs <url of a recorder serving this interface>'); process.exit(2); }
const fails = []; const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails.push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cors = (s) => { s.setHeader('access-control-allow-origin', '*'); s.setHeader('content-type', 'application/json'); };
let hang = http.createServer(() => {});            // accepts, never responds
(async () => {
  await new Promise((r) => hang.listen(8188, '127.0.0.1', r));
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const p = await browser.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  await p.evaluateOnNewDocument(() => {
    try { localStorage.setItem('irc_sync_url', 'http://127.0.0.1:8188'); } catch {}
    const Real = window.WebSocket;
    window.WebSocket = function (...a) { if (window.__wsAt === undefined) window.__wsAt = Math.round(performance.now()); return new Real(...a); };
    window.WebSocket.prototype = Real.prototype; Object.assign(window.WebSocket, Real);
  });
  const wsAt = async () => p.evaluate(() => window.__wsAt);
  const flag = async () => p.evaluate(() => localStorage.getItem('irc_sync_offline'));
  const visit = async () => { await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForFunction(() => window.__wsAt !== undefined, { timeout: 15000 }); return wsAt(); };

  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => window.__wsAt !== undefined, { timeout: 15000 });
  const first = await wsAt();
  check(first >= 1900, `the first load waits for the server before it reaches the recorder (${first} ms)`);
  await sleep(300);
  check(await flag() === '1', 'the browser noted that nothing answered');

  const second = await visit();
  check(second < 600, `the next load reaches the recorder straight away (${second} ms)`);
  check(first - second > 1300, `the wait is gone, not merely shorter (${first - second} ms saved)`);
  check(await flag() === '1', 'still noted while nothing answers');

  // A server that turns up is noticed in the background, and the load after that takes its settings.
  await new Promise((r) => hang.close(r));
  const real = http.createServer((q, s) => { cors(s); s.end(JSON.stringify({ version: 3, settings: { irc_favs: '["from-the-server"]' } })); });
  await new Promise((r) => real.listen(8188, '127.0.0.1', r));
  const third = await visit();
  check(third < 600, `still no wait on the load that finds it (${third} ms)`);
  await sleep(1500);
  check(await flag() === null, 'the background ask notices the server is back');
  await visit(); await sleep(400);
  check(await p.evaluate(() => localStorage.getItem('irc_favs')) === '["from-the-server"]',
    "and the load after that takes the server's settings");

  check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.slice(0, 2).join(' | ') : ''));
  await browser.close(); real.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
