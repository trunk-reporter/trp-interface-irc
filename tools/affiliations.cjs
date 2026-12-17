// Affiliation check: the page asks for the `unit` topic; a radio moving between talkgroups parts
// and joins with each line saying where it went or came from; and those lines never mark a channel
// unread. Both the 0.7.0+ shape (unitEvent) and the 0.6 one (monitorEvent) are fed in. Run against
// a live recorder that serves this interface (headless Chrome, throwaway profile).
//
//   docker run --rm --network host -v "$PWD/tools":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer \
//     -c 'cd /usr/src/app && cp /t/affiliations.cjs . && node affiliations.cjs <url> <system> <tg1> "<name1>" <tg2> "<name2>"'
//
// <system> is a system's short name, and the two talkgroups are any two of it the page lists, each
// given with the name the page shows for it. The radios moved between them are invented, so no real
// radio or talkgroup is touched. Exits 1 if any check fails.
const puppeteer = require('puppeteer');
const [url, shortName, tg1, name1, tg2, name2] = process.argv.slice(2);
if (!url || !shortName || !tg1 || !name1 || !tg2 || !name2) {
  console.error('usage: affiliations.cjs <url> <system> <tg1> "<name1>" <tg2> "<name2>"');
  process.exit(2);
}
/** A talkgroup's name as the message pane writes it. The page makes its own channel name from the
 *  talkgroup's ("TAC 1" -> #TAC-1), so match the words with any one separator between them, and
 *  refuse a longer name so #TAC-1 does not match #TAC-10. */
const chanSrc = (name) => '#?' + name.trim().split(/[^A-Za-z0-9]+/).filter(Boolean)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^A-Za-z0-9]?') + '(?![A-Za-z0-9])';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails.push(what); };

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const p = await browser.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e)));

  // Record what the page sends, and keep its socket so an event can be fed in.
  await p.evaluateOnNewDocument(() => {
    window.__sent = [];
    const Real = window.WebSocket;
    window.WebSocket = function (...a) {
      const ws = new Real(...a);
      if (!window.__ws) window.__ws = ws;
      const send = ws.send.bind(ws);
      ws.send = (d) => { try { window.__sent.push(String(d)); } catch {} return send(d); };
      return ws;
    };
    window.WebSocket.prototype = Real.prototype;
    Object.assign(window.WebSocket, Real);
    // Find a channel by its own label, however the page punctuates it: a talkgroup named
    // "TAC 1" becomes the channel #TAC-1, and a loose match would also take #TAC-10.
    window.__norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    window.__item = (name) => [...document.querySelectorAll('.channel-item')]
      .find((e) => {
        const l = e.querySelector('.chan-label');
        return l && window.__norm(l.textContent) === window.__norm(name);
      });
  });

  await p.setViewport({ width: 1280, height: 900 });
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 40000 });

  // 1. The subscribe the recorder needs for a radio's doings.
  const topics = (await p.evaluate(() => window.__sent.filter((s) => /"type":"subscribe"/.test(s))))
    .flatMap((s) => { try { return JSON.parse(s).topics || []; } catch { return []; } });
  check(topics.includes('unit'), `subscribe asks for the 'unit' topic (got ${JSON.stringify(topics)})`);

  // 2. Let the page finish its bootstrap (the tree is built, the radios heard are in).
  await sleep(14000);

  const feed = (obj) => p.evaluate((o) => {
    window.__ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(o) }));
  }, obj);
  const affiliate = (unit, alias, tg, alphaTag) => feed({ type: 'unitEvent', event: {
    system: 0, system_id: 1, short_name: shortName, site: 'test', site_id: 1,
    unit, tag: alias, talkgroup: Number(tg), alpha_tag: alphaTag,
    emergency: false, time: Date.now() / 1000, kind: 'affiliation' } });

  // 3. One radio affiliates, then moves to another talkgroup. Neither channel is open.
  await affiliate(9990001, 'ZZTESTRADIO', tg1, name1);
  await sleep(700);
  await affiliate(9990001, 'ZZTESTRADIO', tg2, name2);
  await sleep(900);

  // 4. Those lines must not mark either channel unread. A channel's group is folded unless it
  //    holds the open channel, so the tree surfaces channels through its Unread section: a
  //    presence line keeping a channel out of there is exactly "no notification". The search box
  //    lists any channel flat, badge and all, so it can be looked at without opening it first.
  const reveal = async (name) => {
    await p.evaluate((n) => {
      const i = document.getElementById('tree-search');
      i.value = n;
      i.dispatchEvent(new Event('input', { bubbles: true }));
    }, name);
    await sleep(600);
  };
  const badgeOf = (name) => p.evaluate((n) => {
    const el = window.__item(n);
    return el ? (el.querySelector('.unread')?.textContent ?? null) : 'no item';
  }, name);

  await reveal(name1);
  check(await badgeOf(name1) === null, `the channel parted shows no unread badge (got ${JSON.stringify(await badgeOf(name1))})`);
  await reveal(name2);
  check(await badgeOf(name2) === null, `the channel joined shows no unread badge (got ${JSON.stringify(await badgeOf(name2))})`);

  // Searching replaces the tree with flat results, so the sections only exist with it cleared.
  await reveal('');
  const inUnreadSection = await p.evaluate((a, b) => {
    const sec = document.querySelector('.unread-section');
    const t = sec ? sec.textContent.replace(/\s+/g, '') : '';
    return { has1: t.includes(a.replace(/\s+/g, '')), has2: t.includes(b.replace(/\s+/g, '')), any: !!sec };
  }, name1, name2);
  check(inUnreadSection.any, 'the Unread section exists (real traffic is marking channels unread)');
  check(!inUnreadSection.has1 && !inUnreadSection.has2, 'neither channel was pulled into the Unread section');

  // 5. Each line says where the radio moved.
  await reveal(name1);
  await p.evaluate((n) => window.__item(n).click(), name1);
  await sleep(700);
  let pane = await p.evaluate(() => document.querySelector('#messages').textContent.replace(/\s+/g, ' '));
  check(new RegExp(`ZZTESTRADIO has left ${chanSrc(name1)} for ${chanSrc(name2)}`).test(pane),
    'the part line says which channel it left for');

  await reveal(name2);
  await p.evaluate((n) => window.__item(n).click(), name2);
  await sleep(700);
  pane = await p.evaluate(() => document.querySelector('#messages').textContent.replace(/\s+/g, ' '));
  check(/ZZTESTRADIO has joined/.test(pane), '0.7.0 unitEvent affiliation joined the channel');
  check(new RegExp(`from ${chanSrc(name1)}`).test(pane), 'the join line says which channel it came from');

  // 6. A non-affiliation unit event must not join anything.
  await feed({ type: 'unitEvent', event: {
    system: 0, system_id: 1, short_name: shortName, site: 'test', site_id: 1,
    unit: 9990003, tag: 'ZZREGISTRATION', talkgroup: Number(tg2), alpha_tag: name2,
    emergency: false, time: Date.now() / 1000, kind: 'registration' } });
  await sleep(600);
  pane = await p.evaluate(() => document.querySelector('#messages').textContent);
  check(!/ZZREGISTRATION/.test(pane), 'a registration event does not join a channel');

  // 7. The 0.6 shape still works, so a rollback of the recorder needs no rollback here.
  await feed({ type: 'monitorEvent', t: Date.now() / 1000, level: 'info', kind: 'unitAffiliated',
    system: shortName, unit: 9990002, talkgroup: Number(tg2), alias: 'ZZMONITOREVENT', alphaTag: name2 });
  await sleep(700);
  pane = await p.evaluate(() => document.querySelector('#messages').textContent);
  check(/ZZMONITOREVENT has joined/.test(pane), '0.6 monitorEvent affiliation still joined (rollback safe)');

  const nicks = await p.evaluate(() => document.querySelector('#nicklist')?.textContent || '');
  check(/ZZTESTRADIO/.test(nicks), 'the radio that moved is in the new channel\'s nicklist');

  check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));

  await browser.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
