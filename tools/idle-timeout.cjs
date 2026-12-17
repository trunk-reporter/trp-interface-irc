// Idle timeout check: a radio the recorder has not heard for the cutoff (12 h 15 m by default) is
// never seeded into a user list, leaves it on the next sweep with one quiet `quit` line, and the
// cutoff itself is a field in Options. Run against a live recorder that serves this interface
// (headless Chrome, throwaway profile).
//
//   docker run --rm --network host -v "$PWD/tools":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer \
//     -c 'cd /usr/src/app && cp /t/idle-timeout.cjs . && node idle-timeout.cjs <url> <system> <tg1> "<name1>" <tg2> "<name2>"'
//
// <system> is a system's short name and the two talkgroups are any two of it the page lists, each
// given with the name the page shows (its alpha tag). NEITHER may be ignored on the recorder: an
// ignored talkgroup writes no lines at all by design, so the line checks would fail for the wrong
// reason and its channel is not even in the tree. The radios are invented, so no real radio or
// talkgroup is touched; the first talkgroup is starred and then ignored in the throwaway browser
// only (check 8 is what ignoring is supposed to do). The page's
// settings sync is turned OFF in this browser before it loads: the cutoff is an `irc_*` key, so a
// test that saved one would otherwise push it to the settings service and to every real browser.
// Exits 1 if any check fails.
const puppeteer = require('puppeteer');
const [url, shortName, tg, tgName, tg2, tgName2] = process.argv.slice(2);
if (!url || !shortName || !tg || !tgName || !tg2 || !tgName2) {
  console.error('usage: idle-timeout.cjs <url> <system> <tg1> "<name1>" <tg2> "<name2>"');
  process.exit(2);
}
/** A talkgroup's name as the page writes it: "TAC 1" -> #TAC-1, without also matching #TAC-10. */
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

  // Starred, so a removal must move the ★ Starred header count (check 10). Seeded in the same
  // script that runs before the page, not a second one: registration order decides which runs first.
  await p.evaluateOnNewDocument((seed) => {
    // Never let a throwaway browser's settings reach the settings service.
    try {
      localStorage.setItem('irc_sync_url', 'off');
      for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v);
    } catch {}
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
    window.__norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    window.__item = (name) => [...document.querySelectorAll('.channel-item')]
      .find((e) => {
        const l = e.querySelector('.chan-label');
        return l && window.__norm(l.textContent) === window.__norm(name);
      });
  }, { irc_favorites: JSON.stringify([`${shortName}:${tg}`]) });

  await p.setViewport({ width: 1280, height: 900 });
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 40000 });
  await p.waitForFunction(() => !!window._ircPresence, { timeout: 20000 })
    .catch(() => {});

  // 1. The cutoffs the page is running with, on a browser that has never set one.
  const consts = await p.evaluate(() => window._ircPresence && window._ircPresence.consts());
  check(!!consts, 'the page exposes _ircPresence' + (consts ? '' : ' (undefined)'));
  check(consts && consts.idleMs === 44100000, `the idle cutoff is 12 h 15 m (got ${consts && consts.idleMs})`);
  check(consts && consts.offlineMs === 3600000, `the offline cutoff is 1 h (got ${consts && consts.offlineMs})`);
  check(consts && consts.label === '12h 15m', `the cutoff reads as "12h 15m" (got ${consts && JSON.stringify(consts.label)})`);

  // Let the page finish bootstrapping: the tree is built and the radios heard are seeded.
  await sleep(14000);

  // 2 and 3. Every radio seeded from the recorder carries a usable last-seen, and none of them is
  //    already past the cutoff — the load-time cull's whole job.
  if (!consts) {
    check(false, 'skipping the rest: the page has no _ircPresence handle');
    await browser.close();
    console.log(`\n${fails.length} FAILED`);
    process.exit(1);
  }

  const seeded = await p.evaluate(() => {
    const out = { total: 0, bad: 0, stale: 0, borderline: 0, worstAgeMs: 0, sample: null };
    const now = Date.now();
    const idleMs = window._ircPresence.consts().idleMs;
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) {
        out.total++;
        if (typeof u.lastSeen !== 'number' || !Number.isFinite(u.lastSeen)) {
          out.bad++;
          if (!out.sample) out.sample = { name, nick: u.nick, lastSeen: u.lastSeen };
          continue;
        }
        const age = now - u.lastSeen;
        if (age > out.worstAgeMs) out.worstAgeMs = age;
        // Radios age while the page bootstraps: one seeded a few seconds under the cutoff is over it
        // by the time this runs, and the next sweep takes it. Past the cutoff by more than one sweep
        // interval is the cull actually having failed.
        if (age >= idleMs + window._ircPresence.consts().sweepMs) {
          out.stale++;
          if (!out.sample) out.sample = { name, nick: u.nick, ageH: +(age / 3600000).toFixed(2) };
        } else if (age >= idleMs) {
          out.borderline++;
        }
      }
    }
    return out;
  });
  check(seeded.total > 0, `radios were seeded into the user lists (got ${seeded.total})`);
  check(seeded.bad === 0, `every seeded radio has a numeric lastSeen (${seeded.bad} bad, sample ${JSON.stringify(seeded.sample)})`);
  check(seeded.stale === 0, `no seeded radio is past the cutoff by more than a sweep (${seeded.stale} stale,`
    + ` ${seeded.borderline} aged over it since bootstrap, oldest ${(seeded.worstAgeMs / 3600000).toFixed(2)} h,`
    + ` sample ${JSON.stringify(seeded.sample)})`);

  // Tree helpers: a channel is only in the DOM once the search box has revealed it.
  const badgeOf = (name) => p.evaluate((n) => {
    const el = window.__item(n);
    return el ? (el.querySelector('.unread')?.textContent ?? null) : 'no item';
  }, name);
  const reveal = async (name) => {
    await p.evaluate((n) => {
      const i = document.getElementById('tree-search');
      i.value = n;
      i.dispatchEvent(new Event('input', { bubbles: true }));
    }, name);
    await sleep(600);
  };
  const openChannel = async (name) => {
    await reveal(name);
    const ok = await p.evaluate((n) => {
      const el = window.__item(n);
      if (!el) return false;
      el.click();
      return true;
    }, name);
    await sleep(3000);
    await reveal('');
    return ok;
  };

  // 3b. Opening a channel loads its recorded calls, and every radio in them is put in the user list.
  //     Those are old sightings: stamping them "now" would refill a quiet channel with yesterday's
  //     radios and keep them for the whole cutoff. Nobody added from history may be newer than the
  //     newest message in the channel. Radios put there by an affiliation are exempt: they carry
  //     `affiliated` and are genuinely from now.
  const opened = await openChannel(tgName2);
  check(opened, `the second talkgroup's channel could be opened (${tgName2})`);
  const histChan = await p.evaluate((n) => {
    const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
    return window._ircPresence.channels().find((c) => norm(c) === norm(n)) || null;
  }, tgName2);
  const hist = histChan && await p.evaluate((c) => {
    const ls = window._ircPresence.lines(c) || [];
    const times = ls.map((l) => l.tsMs).filter((t) => typeof t === 'number');
    const newest = times.length ? Math.max(...times) : null;
    // A radio on the air right now is genuinely heard now: its call shows only a typing indicator
    // until it concludes, so it has no dated message yet. Everything else stamped later than the
    // newest message came from history and should not be in the list at all.
    const onAir = new Set(window._ircPresence.onAir()
      .filter((a) => a.chan === c).flatMap((a) => a.units.map(Number)));
    const late = window._ircPresence.users(c)
      .filter(([, u]) => u.affiliated !== true && !onAir.has(Number(u.unitId)))
      .map(([, u]) => ({ nick: u.nick, unitId: u.unitId, lastSeen: u.lastSeen }))
      .map((u) => Object.assign(u, { lateBySec: newest == null ? null : Math.round((u.lastSeen - newest) / 1000) }))
      // 60 s of slack: a radio heard on the air moments ago is stamped before its call concludes and
      // writes its (earlier-dated) message. The case this check is for is a QUIET channel, whose
      // newest message is hours old, so a stamp taken at open time stands out by hours.
      .filter((u) => newest != null && u.lastSeen > newest + 60000);
    return { msgs: ls.length, timed: times.length, newestAgoSec: newest == null ? null : Math.round((Date.now() - newest) / 1000),
      onAir: [...onAir], late: late.slice(0, 3), lateCount: late.length };
  }, histChan);
  if (!hist || !hist.timed) {
    check(false, `the page reports message times, so history stamping can be checked (got ${JSON.stringify(hist)})`);
  } else {
    check(hist.lateCount === 0,
      `nobody loaded from history is stamped later than the channel's newest message`
      + ` (${hist.lateCount} too new of ${hist.msgs} messages, newest ${hist.newestAgoSec}s ago,`
      + ` on air ${JSON.stringify(hist.onAir)}, e.g. ${JSON.stringify(hist.late)})`);
  }

  // 4. A radio affiliating now is stamped with now.
  const feed = (obj) => p.evaluate((o) => {
    window.__ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(o) }));
  }, obj);
  const affiliate = (unit, alias, talkgroup, alphaTag) => feed({ type: 'unitEvent', event: {
    system: 0, system_id: 1, short_name: shortName, site: 'test', site_id: 1,
    unit, tag: alias, talkgroup: Number(talkgroup), alpha_tag: alphaTag,
    emergency: false, time: Date.now() / 1000, kind: 'affiliation' } });

  await affiliate(9990101, 'ZZIDLERADIO', tg, tgName);
  await sleep(800);
  const stamped = await p.evaluate((n) => {
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) {
        if (u.nick === n) return { chan: name, lastSeen: u.lastSeen, now: Date.now() };
      }
    }
    return null;
  }, 'ZZIDLERADIO');
  check(!!stamped, 'the radio that affiliated is in a user list');
  check(stamped && new RegExp(chanSrc(tgName)).test(stamped.chan), `it joined ${tgName} (got ${stamped && stamped.chan})`);
  const visible = await p.evaluate((n) => { window.__norm(n); return true; }, tgName);
  check(visible, 'the page is reachable for the tree checks');
  check(stamped && Math.abs(stamped.now - stamped.lastSeen) < 5000,
    `its lastSeen is now (off by ${stamped ? stamped.now - stamped.lastSeen : '?'} ms)`);

  // ── The sweep ──
  const age = (nick, byMs) => p.evaluate((n, by) => {
    let hit = 0;
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) {
        if (String(u.nick).startsWith(n)) { u.lastSeen = Date.now() - by; hit++; }
      }
    }
    return hit;
  }, nick, byMs);
  const sweep = () => p.evaluate(() => window._ircPresence.sweep(Date.now()));
  const findUser = (nick) => p.evaluate((n) => {
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) if (u.nick === n) return name;
    }
    return null;
  }, nick);
  const lines = (chan) => p.evaluate((c) => (window._ircPresence.lines(c) || []).slice(-30), chan);
  const hasSweep = await p.evaluate(() => typeof (window._ircPresence || {}).sweep === 'function'
    && typeof (window._ircPresence || {}).lines === 'function');
  check(hasSweep, 'the handle offers sweep() and lines()');
  if (!hasSweep) {
    await browser.close();
    console.log(`\n${fails.length} FAILED`);
    process.exit(1);
  }

  // 6. A radio leaving a channel nobody is looking at must not mark it unread.
  await reveal(tgName);
  const badgeBefore = await badgeOf(tgName);
  await reveal('');
  await age('ZZIDLERADIO', 44100000 + 60000);
  await sweep();
  await sleep(400);
  check(await findUser('ZZIDLERADIO') === null, 'the radio past the cutoff left the user list');
  await reveal(tgName);
  const badgeAfter = await badgeOf(tgName);
  await reveal('');
  check(badgeBefore === badgeAfter,
    `the quit line left the unread badge alone (${JSON.stringify(badgeBefore)} -> ${JSON.stringify(badgeAfter)})`);

  // 5. The line itself, as the channel records it and as the pane draws it.
  const chanLines = await lines(stamped.chan);
  const quit = chanLines.filter((l) => l.kind === 'quit');
  check(quit.length > 0 && /ZZIDLERADIO has quit \(idle 12h 15m\)/.test(quit.map((l) => l.text).join(' | ')),
    `the quit line names the radio and the cutoff (got ${JSON.stringify(quit.slice(-2))})`);

  await reveal(tgName);
  await p.evaluate((n) => window.__item(n).click(), tgName);
  await sleep(700);
  const pane = await p.evaluate(() => document.querySelector('#messages').textContent.replace(/\s+/g, ' '));
  check(/ZZIDLERADIO has quit \(idle 12h 15m\)/.test(pane), 'the pane shows the quit line');

  // 7. A sweep that empties a channel says so once, instead of flooding the scrollback.
  for (let i = 1; i <= 20; i++) await affiliate(9990200 + i, `ZZBULK${String(i).padStart(2, '0')}`, tg, tgName);
  await sleep(1200);
  const bulkBefore = (await lines(stamped.chan)).length;
  await age('ZZBULK', 44100000 + 60000);
  await sweep();
  await sleep(500);
  const afterBulk = await lines(stamped.chan);
  const added = afterBulk.slice(bulkBefore);
  const bulkText = added.map((l) => l.text).join(' | ');
  check(await findUser('ZZBULK01') === null, 'the twenty aged radios all left the user list');
  check(added.filter((l) => l.kind === 'quit').length === 1,
    `one line covers the whole sweep, not twenty (got ${added.filter((l) => l.kind === 'quit').length}: ${bulkText})`);
  check(/20 radios have quit \(idle 12h 15m\)/.test(bulkText), `it counts them (got ${JSON.stringify(bulkText)})`);

  // 9. A radio that aged out and comes back has no stale "from".
  await affiliate(9990301, 'ZZRETURN', tg, tgName);
  await sleep(700);
  await age('ZZRETURN', 44100000 + 60000);
  await sweep();
  await sleep(400);
  check(await findUser('ZZRETURN') === null, 'the returning radio left first');
  await affiliate(9990301, 'ZZRETURN', tg2, tgName2);
  await sleep(800);
  const joinLine = (await lines(tgName2.startsWith('#') ? tgName2 : (await findUser('ZZRETURN')) || ''))
    .filter((l) => l.kind === 'join' && /ZZRETURN/.test(l.text));
  check(joinLine.length > 0, `the radio joined the second talkgroup (got ${JSON.stringify(joinLine)})`);
  check(joinLine.length > 0 && !/ from /.test(joinLine[joinLine.length - 1].text),
    `its join names no channel it came from (got ${JSON.stringify(joinLine.map((l) => l.text))})`);

  // 10. The ★ Starred header counts the favorited channels' radios, so a removal must move it.
  await p.evaluate(() => {
    const el = [...document.querySelectorAll('.channel-item')]
      .find((e) => /Starred/.test(e.querySelector('.chan-label')?.textContent || ''));
    if (el) el.click();
  });
  await sleep(700);
  const headerText = () => p.evaluate(() => document.getElementById('nicklist-header').textContent);
  await affiliate(9990401, 'ZZSTARRED', tg, tgName);
  await sleep(800);
  const starBefore = await headerText();
  await age('ZZSTARRED', 44100000 + 60000);
  await sweep();
  await sleep(500);
  const starAfter = await headerText();
  check(/Users \(\d+\/\d+\)/.test(starBefore) && starBefore !== starAfter,
    `the Starred header followed the removal (${starBefore} -> ${starAfter})`);

  check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));

  // 8. An ignored talkgroup swallows the line, but the radio must still go. Fresh page, first
  //    talkgroup ignored here only.
  const p2 = await browser.newPage();
  const errs2 = [];
  p2.on('pageerror', (e) => errs2.push(String(e)));
  await p2.evaluateOnNewDocument((o) => {
    try {
      localStorage.setItem('irc_sync_url', 'off');
      for (const [k, v] of Object.entries(o)) localStorage.setItem(k, v);
    } catch {}
    const Real = window.WebSocket;
    window.WebSocket = function (...a) {
      const ws = new Real(...a);
      if (!window.__ws) window.__ws = ws;
      return ws;
    };
    window.WebSocket.prototype = Real.prototype;
    Object.assign(window.WebSocket, Real);
  }, { irc_ignored: JSON.stringify([`${shortName}:${tg}`]) });
  await p2.goto(url, { waitUntil: 'domcontentloaded' });
  await p2.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 40000 });
  await sleep(14000);
  const ignoredChan = await p2.evaluate((c) => (window._ircPresence.channels().includes(c) ? c : null), stamped.chan);
  await p2.evaluate((o) => {
    window.__ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(o) }));
  }, { type: 'unitEvent', event: {
    system: 0, system_id: 1, short_name: shortName, site: 'test', site_id: 1,
    unit: 9990501, tag: 'ZZIGNORED', talkgroup: Number(tg), alpha_tag: tgName,
    emergency: false, time: Date.now() / 1000, kind: 'affiliation' } });
  await sleep(900);
  const beforeIgnored = await p2.evaluate((c) => (window._ircPresence.lines(c) || []).length, ignoredChan);
  const inList = await p2.evaluate((c) => window._ircPresence.users(c).some(([, u]) => u.nick === 'ZZIGNORED'), ignoredChan);
  check(inList, 'an ignored talkgroup still gets its affiliations (the radio is in its list)');
  await p2.evaluate((c) => {
    for (const [, u] of window._ircPresence.users(c)) if (u.nick === 'ZZIGNORED') u.lastSeen = Date.now() - 44100000 - 60000;
  }, ignoredChan);
  await p2.evaluate(() => window._ircPresence.sweep(Date.now()));
  await sleep(400);
  const stillThere = await p2.evaluate((c) => window._ircPresence.users(c).some(([, u]) => u.nick === 'ZZIGNORED'), ignoredChan);
  const afterIgnored = await p2.evaluate((c) => (window._ircPresence.lines(c) || []).length, ignoredChan);
  check(!stillThere, 'the radio left the ignored channel\'s list all the same');
  check(beforeIgnored === afterIgnored, `no line was written to the ignored channel (${beforeIgnored} -> ${afterIgnored})`);
  check(errs2.length === 0, 'no page errors on the ignored-channel page' + (errs2.length ? ': ' + errs2.slice(0, 2).join(' | ') : ''));

  // ── The cutoff as a setting ──
  // Back on the first page, which has no cutoff saved.
  const openOpts = async () => {
    await p.evaluate(() => document.getElementById('opts-btn').click());
    await sleep(400);
  };
  const idleSection = () => p.evaluate(() => {
    const labels = [...document.querySelectorAll('#opts-modal .opt-fold')];
    const lab = labels.find((e) => /Radios in the user list/i.test(e.textContent));
    return lab ? { found: true, open: /^\u25be/.test(lab.textContent.trim()) } : { found: false, labels: labels.map((e) => e.textContent.trim()) };
  });
  const idleField = () => p.evaluate(() => {
    const secs = [...document.querySelectorAll('#opts-modal .opt-section')];
    const sec = secs.find((e) => /Radios in the user list/i.test(e.querySelector('.opt-fold')?.textContent || ''));
    const input = sec && sec.querySelector('.tg-field-input');
    return input ? { value: input.value, status: sec.querySelector('.tg-field-status')?.textContent || '' } : null;
  });
  const typeAndSave = async (text) => {
    await p.evaluate((t) => {
      const secs = [...document.querySelectorAll('#opts-modal .opt-section')];
      const sec = secs.find((e) => /Radios in the user list/i.test(e.querySelector('.opt-fold')?.textContent || ''));
      const input = sec.querySelector('.tg-field-input');
      input.value = t;
      [...sec.querySelectorAll('.opt-btn')].find((b) => b.textContent === 'Save').click();
    }, text);
    await sleep(500);
  };
  const stored = () => p.evaluate(() => localStorage.getItem('irc_idle_minutes'));

  await openOpts();
  let sec = await idleSection();
  check(sec.found, `Options has a "Radios in the user list" section (got ${JSON.stringify(sec.labels || '')})`);
  if (sec.found && !sec.open) {
    await p.evaluate(() => [...document.querySelectorAll('#opts-modal .opt-fold')]
      .find((e) => /Radios in the user list/i.test(e.textContent)).click());
    await sleep(500);
  }
  let field = await idleField();
  check(field && field.value === '12h 15m', `the field shows the cutoff in use (got ${JSON.stringify(field && field.value)})`);
  if (!field) {
    await browser.close();
    console.log(`\n${fails.length} FAILED`);
    process.exit(1);
  }

  // 12. A real value is saved, in minutes, and the page uses it at once.
  await typeAndSave('6h');
  check(await stored() === '360', `6h stored as 360 minutes (got ${JSON.stringify(await stored())})`);
  let c = await p.evaluate(() => window._ircPresence.consts());
  check(c.idleMs === 21600000 && c.label === '6h', `the page is now on 6h (got ${c.idleMs}, ${JSON.stringify(c.label)})`);

  // 13. Junk changes nothing and says so.
  await typeAndSave('abc');
  check(await stored() === '360', `junk left the stored cutoff alone (got ${JSON.stringify(await stored())})`);
  field = await idleField();
  check(field && /\S/.test(field.status), `junk is refused with a word about it (got ${JSON.stringify(field && field.status)})`);
  c = await p.evaluate(() => window._ircPresence.consts());
  check(c.idleMs === 21600000, `junk left the cutoff in use alone (got ${c.idleMs})`);

  // 14. Out of range is pulled back in, and the field says what it really is.
  await typeAndSave('1m');
  check(await stored() === '5', `1m clamped up to 5 minutes (got ${JSON.stringify(await stored())})`);
  field = await idleField();
  check(field && field.value === '5m', `the field reads back the clamped value (got ${JSON.stringify(field && field.value)})`);
  await typeAndSave('99h');
  check(await stored() === '1440', `99h clamped down to 24 h (got ${JSON.stringify(await stored())})`);
  field = await idleField();
  check(field && field.value === '24h', `the field reads back 24h (got ${JSON.stringify(field && field.value)})`);

  // Back to the default, so nothing is left behind in this browser.
  await p.evaluate(() => {
    const secs = [...document.querySelectorAll('#opts-modal .opt-section')];
    const sec = secs.find((e) => /Radios in the user list/i.test(e.querySelector('.opt-fold')?.textContent || ''));
    [...sec.querySelectorAll('.opt-btn')].find((b) => /default/i.test(b.textContent)).click();
  });
  await sleep(500);
  check(await stored() === null, `"Use default" clears the key (got ${JSON.stringify(await stored())})`);
  c = await p.evaluate(() => window._ircPresence.consts());
  check(c.idleMs === 44100000, `and puts the page back on 12 h 15 m (got ${c.idleMs})`);

  // 16. A talkgroup renamed while a radio is affiliated to it: the page must still know where that
  //     radio is, or it never parts the channel and the list keeps a ghost for the whole cutoff.
  //     Fed as the recorder's own `talkgroupEdited`, which is inbound only and writes nothing back.
  const RENAMED = 'ZZ RENAMED TG';
  await affiliate(9990601, 'ZZRENAME', tg, tgName);
  await sleep(800);
  const beforeRename = await findUser('ZZRENAME');
  check(beforeRename != null, `the radio is affiliated before the rename (got ${beforeRename})`);
  await feed({ type: 'talkgroupEdited', system: shortName, talkgroup: Number(tg), edit: { alphaTag: RENAMED } });
  await sleep(1200);
  const renamedChan = await findUser('ZZRENAME');
  check(renamedChan != null && /ZZ-?RENAMED/i.test(renamedChan),
    `the channel took the new name and kept the radio (got ${renamedChan})`);
  await affiliate(9990601, 'ZZRENAME', tg2, tgName2);
  await sleep(900);
  const partLines = renamedChan ? (await lines(renamedChan)).filter((l) => l.kind === 'part' && /ZZRENAME/.test(l.text)) : [];
  check(partLines.length > 0,
    `the radio parted the renamed channel instead of leaving a ghost (got ${JSON.stringify(partLines)})`);
  const ghost = renamedChan
    ? await p.evaluate((c) => window._ircPresence.users(c).some(([, u]) => u.nick === 'ZZRENAME'), renamedChan)
    : true;
  check(!ghost, 'and is gone from the renamed channel\'s user list');

  // 17. /radios clears every user list and reads the affiliations again from the recorder.
  const runCommand = async (cmd) => {
    await p.evaluate((c) => {
      const i = document.getElementById('input-field');
      i.focus();
      i.value = c;
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }, cmd);
    await sleep(500);
  };
  await affiliate(9990701, 'ZZWIPED', tg2, tgName2);
  await sleep(700);
  check(await findUser('ZZWIPED') != null, 'an invented radio is in a list before the rebuild');
  await runCommand('/radios');
  await sleep(9000);
  const afterReseed = await p.evaluate(() => {
    let total = 0;
    for (const name of window._ircPresence.channels()) total += window._ircPresence.users(name).length;
    return total;
  });
  check(await findUser('ZZWIPED') === null, 'the rebuild dropped the invented radio (it is not the recorder\'s)');
  check(afterReseed > 100, `and read the real affiliations again (${afterReseed} radios listed)`);

  // 15. The key must travel to the settings service like every other global setting.
  const syncable = await p.evaluate(async () => {
    const src = await (await fetch('index.html')).text();
    const m = /const SYNC_KEY = (\/[^\n]*?\/);/.exec(src);
    const skip = /const SYNC_SKIP = new Set\((\[[^\]]*\])\)/.exec(src);
    const skip2 = /const SETTINGS_SKIP = new Set\((\[[^\]]*\])\)/.exec(src);
    if (!m || !skip || !skip2) return { parsed: false };
    // eslint-disable-next-line no-eval
    const re = eval(m[1]);
    return {
      parsed: true,
      matches: re.test('irc_idle_minutes'),
      skipped: JSON.parse(skip[1].replace(/'/g, '"')).includes('irc_idle_minutes')
        || JSON.parse(skip2[1].replace(/'/g, '"')).includes('irc_idle_minutes'),
    };
  });
  check(syncable.parsed && syncable.matches && !syncable.skipped,
    `irc_idle_minutes is carried by the settings sync (${JSON.stringify(syncable)})`);

  await browser.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
