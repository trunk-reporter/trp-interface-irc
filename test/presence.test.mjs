import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IDLE_DEFAULT_MS, IDLE_MIN_MS, IDLE_MAX_MS, OFFLINE_MS, SWEEP_MS,
  idleLabel, parseIdle, clampIdle, isIdle, sweepUsers, seenAt, shouldReseed, isDeregistered,
} from '../presence.js';

const T0 = 1_700_000_000_000;
const user = (lastSeen, online = true) => ({ nick: 'N', online, lastSeen });

test('the cutoffs are 12 h 15 m by default, 5 min to 24 h, 1 h offline, 5 min sweep', () => {
  assert.equal(IDLE_DEFAULT_MS, 44_100_000);
  assert.equal(IDLE_MIN_MS, 300_000);
  assert.equal(IDLE_MAX_MS, 86_400_000);
  assert.equal(OFFLINE_MS, 3_600_000);
  assert.equal(SWEEP_MS, 300_000);
});
test('idleLabel: the default reads as 12h 15m', () => {
  assert.equal(idleLabel(IDLE_DEFAULT_MS), '12h 15m');
  assert.equal(idleLabel(12 * 3600_000), '12h');
  assert.equal(idleLabel(45 * 60_000), '45m');
});
test('parseIdle: hours and minutes, either alone, or a bare number of minutes', () => {
  assert.equal(parseIdle('12h 15m'), IDLE_DEFAULT_MS);
  assert.equal(parseIdle('12H15M'), IDLE_DEFAULT_MS);
  assert.equal(parseIdle('12h'), 12 * 3600_000);
  assert.equal(parseIdle('90m'), 90 * 60_000);
  assert.equal(parseIdle('735'), IDLE_DEFAULT_MS);
});
test('parseIdle: junk and nothing are null, never NaN or 0', () => {
  for (const bad of ['', '   ', 'abc', '12x', '-5', 'h', '0', '0m']) {
    assert.equal(parseIdle(bad), null, bad);
  }
});
test('parseIdle and idleLabel are inverses over the whole range', () => {
  for (const ms of [IDLE_MIN_MS, IDLE_DEFAULT_MS, 6 * 3600_000, IDLE_MAX_MS]) {
    assert.equal(parseIdle(idleLabel(ms)), ms, String(ms));
  }
});
test('clampIdle: outside the range comes back inside it', () => {
  assert.equal(clampIdle(1000), IDLE_MIN_MS);
  assert.equal(clampIdle(99 * 3600_000), IDLE_MAX_MS);
  assert.equal(clampIdle(IDLE_DEFAULT_MS), IDLE_DEFAULT_MS);
});
test('isIdle: at the cutoff yes, a minute under no', () => {
  assert.equal(isIdle(T0 - IDLE_DEFAULT_MS, T0, IDLE_DEFAULT_MS), true);
  assert.equal(isIdle(T0 - IDLE_DEFAULT_MS + 60_000, T0, IDLE_DEFAULT_MS), false);
});
test('isIdle: no last-seen at all counts as idle', () => {
  assert.equal(isIdle(undefined, T0, IDLE_DEFAULT_MS), true);
  assert.equal(isIdle(0, T0, IDLE_DEFAULT_MS), true);
});
test('isIdle: the cutoff is the one passed in, not the default', () => {
  assert.equal(isIdle(T0 - 2 * 3600_000, T0, 3600_000), true);
  assert.equal(isIdle(T0 - 2 * 3600_000, T0, IDLE_DEFAULT_MS), false);
});
test('sweepUsers: an idle radio is deleted and handed back with its key', () => {
  const users = new Map([['S:1', user(T0 - IDLE_DEFAULT_MS - 1)], ['S:2', user(T0 - 60_000)]]);
  const { removed } = sweepUsers(users, T0, IDLE_DEFAULT_MS);
  assert.deepEqual(removed.map(([k]) => k), ['S:1']);
  assert.deepEqual([...users.keys()], ['S:2']);
});
test('sweepUsers: quiet over an hour is greyed, not removed', () => {
  const users = new Map([['S:1', user(T0 - 2 * OFFLINE_MS)]]);
  const { removed, changed } = sweepUsers(users, T0, IDLE_DEFAULT_MS);
  assert.equal(removed.length, 0);
  assert.equal(changed, 1);
  assert.equal(users.get('S:1').online, false);
});
test('sweepUsers: a radio heard again goes back online', () => {
  const users = new Map([['S:1', user(T0 - 60_000, false)]]);
  const { changed } = sweepUsers(users, T0, IDLE_DEFAULT_MS);
  assert.equal(changed, 1);
  assert.equal(users.get('S:1').online, true);
});
test('sweepUsers: nothing to do reports no change', () => {
  const users = new Map([['S:1', user(T0 - 60_000, true)]]);
  assert.deepEqual(sweepUsers(users, T0, IDLE_DEFAULT_MS), { removed: [], changed: 0 });
});

// ── Review fixes ──

test('seenAt: the later of the two wins, whichever way round', () => {
  assert.equal(seenAt(T0, T0 - 60_000), T0);
  assert.equal(seenAt(T0 - 60_000, T0), T0);
  assert.equal(seenAt(T0, T0), T0);
});
test('seenAt: a missing or junk value never moves it backwards', () => {
  assert.equal(seenAt(undefined, T0), T0);
  assert.equal(seenAt(0, T0), T0);
  assert.equal(seenAt(T0, undefined), T0);
  assert.equal(seenAt(T0, NaN), T0);
  assert.equal(seenAt(NaN, T0), T0);
  assert.equal(seenAt(undefined, undefined), 0);
});
test('sweepUsers: a deregistered radio stays greyed even though it was heard this minute', () => {
  const users = new Map([['S:1', { nick: 'N', online: false, lastSeen: T0 - 60_000, deregistered: true }]]);
  const { removed, changed } = sweepUsers(users, T0, IDLE_DEFAULT_MS);
  assert.equal(removed.length, 0);
  assert.equal(changed, 0);
  assert.equal(users.get('S:1').online, false);
});
test('sweepUsers: a deregistered radio still leaves once it is past the cutoff', () => {
  const users = new Map([['S:1', { nick: 'N', online: false, lastSeen: T0 - IDLE_DEFAULT_MS - 1, deregistered: true }]]);
  assert.equal(sweepUsers(users, T0, IDLE_DEFAULT_MS).removed.length, 1);
});
test('shouldReseed: a gap longer than the offline cutoff means the lists must be read again', () => {
  assert.equal(shouldReseed(OFFLINE_MS), true);
  assert.equal(shouldReseed(OFFLINE_MS + 1), true);
  assert.equal(shouldReseed(OFFLINE_MS - 1), false);
  assert.equal(shouldReseed(0), false);
  assert.equal(shouldReseed(-5), false);
  assert.equal(shouldReseed(NaN), false);
});

// A radio is off only when the recorder has neither a registration nor a current affiliation for it.
// A missing registration on its own is absence of evidence: after the affiliation registry was reset on
// 2026-12-16 every radio read reg=false, while aff said the recorder had just heard it affiliate.
test('isDeregistered: no registration and no affiliation means the radio is off', () => {
  assert.equal(isDeregistered(false, null), true);
  assert.equal(isDeregistered(false, undefined), true);
});
test('isDeregistered: a current affiliation outranks a missing registration', () => {
  assert.equal(isDeregistered(false, 1234), false);
  assert.equal(isDeregistered(false, 0), false);
});
test('isDeregistered: a registration on file means the radio is not off', () => {
  assert.equal(isDeregistered(true, null), false);
  assert.equal(isDeregistered(true, 1234), false);
});
test('isDeregistered: only an explicit false counts as no registration', () => {
  assert.equal(isDeregistered(undefined, null), false);
  assert.equal(isDeregistered(null, null), false);
});
