// Pure rules for how long a radio stays in a channel's user list. The clock (`now`) and the cutoff
// (`idleMs`) are always passed in, never read from the page or the system clock here, so tests can
// age a radio without waiting twelve hours.

export const IDLE_DEFAULT_MS = 44_100_000;  // 12 h 15 m: a 12 h shift, plus slack for coming back late
export const IDLE_MIN_MS = 300_000;         // 5 min: shorter than the sweep gains nothing
export const IDLE_MAX_MS = 86_400_000;      // 24 h: the recorder serves no radio older than this
export const OFFLINE_MS = 3_600_000;        // 1 h without being heard greys the name
export const SWEEP_MS = 300_000;            // how often the page sweeps every channel
export const BULK_LINE_LIMIT = 5;           // over this many gone from one channel at once, one line says so

/** A cutoff as the Options field writes it: "12h 15m", "12h", "45m". */
export function idleLabel(ms) {
  const mins = Math.round(ms / 60_000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** "12h 15m", "12h", "90m" or a bare number of minutes → ms. Null for anything else, so a caller
 *  can tell junk from a real zero and never stores a cutoff that would empty every list. */
export function parseIdle(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (!s) return null;
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/.exec(s) || /^(\d+)$/.exec(s) && [s, null, s];
  if (!m) return null;
  const hours = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const ms = hours * 3_600_000 + mins * 60_000;
  return ms > 0 ? ms : null;
}

/** The later of two sightings, ignoring whatever is missing or not a number. History can load out
 *  of order and an old call must never drag a radio's clock backwards. */
export function seenAt(existing, seenMs) {
  const a = Number.isFinite(existing) ? existing : 0;
  const b = Number.isFinite(seenMs) ? seenMs : 0;
  return Math.max(a, b);
}

/** After a gap this long the page cannot trust its user lists: every radio in them looks idle
 *  because nothing was heard while it slept, so the affiliations have to be read again. */
export function shouldReseed(gapMs) {
  return Number.isFinite(gapMs) && gapMs >= OFFLINE_MS;
}

/** A cutoff held inside the range the page allows. */
export function clampIdle(ms) {
  return Math.min(IDLE_MAX_MS, Math.max(IDLE_MIN_MS, ms));
}

/** Has this radio been quiet long enough to leave? A radio with no last-seen at all counts as idle:
 *  the recorder never heard it, so there is nothing to keep it in the list. */
export function isIdle(lastSeen, now, idleMs) {
  if (!lastSeen) return true;
  return now - lastSeen >= idleMs;
}

/** Is a radio off? Only when the recorder has neither a registration nor a current affiliation for it.
 *  A missing registration on its own is absence of evidence, not evidence of absence: the recorder
 *  writes `aff` when it hears a radio affiliate, so a radio carrying one is present whatever the
 *  registration says. Reading the two as equivalent once greyed out every active radio on a system
 *  whose registry had been reset, since a reset leaves reg=false everywhere and a registration only
 *  returns when a radio powers on or changes site. */
export function isDeregistered(reg, aff) {
  return reg === false && (aff === null || aff === undefined);
}

/** One channel's user list against the clock: idle radios are deleted, and every radio left has its
 *  `online` flag set from whether it was heard within the hour. Mutates `users`; returns the ones
 *  removed (with their keys, so the caller can forget where they were) and how many flags flipped. */
export function sweepUsers(users, now, idleMs) {
  const removed = [];
  let changed = 0;
  for (const [key, user] of users) {
    if (isIdle(user.lastSeen, now, idleMs)) {
      users.delete(key);
      removed.push([key, user]);
      continue;
    }
    // The recorder saying a radio has deregistered outlives the hour: it is off, not merely quiet.
    const online = !user.deregistered && now - user.lastSeen < OFFLINE_MS;
    if (user.online !== online) { user.online = online; changed++; }
  }
  return { removed, changed };
}
