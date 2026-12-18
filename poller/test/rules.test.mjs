import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rowsToObjects, shapeNumber, summarize, diffStatuses, fleetBanners, bannerAlerts, formatMessage, formatPhone, istToMs,
  formatEmail, displayNumber, isMasked, mailDue, dropVanishedHashes,
} from '../rules.mjs';
import { demoSnapshot } from '../../web/lib/demo.js';

const n = (num, status, extra = {}) => ({ exo_phone: num, status, reasons: `${status} reason`, ...extra });
const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 8, h, m) - 330 * 60e3).toISOString(); // IST wall clock -> ISO

test('rowsToObjects + shapeNumber coerce numbers and parse the trend', () => {
  const [row] = rowsToObjects(
    [{ name: 'exo_phone' }, { name: 'status' }, { name: 'dials_today' }, { name: 'answer_pct_today' }, { name: 'z_3d' }, { name: 'trend_14d' }, { name: 'last_dial' }, { name: 'x_encrypted' }],
    [[8041234567, 'WATCH', '31', '35.5', null, '30:10:5,0:0:0,12:4:2', '2026-12-08 11:02:03', 'zzz']],
  );
  const s = shapeNumber(row);
  assert.equal(s.exo_phone, '8041234567');
  assert.equal(s.dials_today, 31);
  assert.equal(s.answer_pct_today, 35.5);
  assert.equal(s.z_3d, null);
  assert.deepEqual(s.trend, [[30, 10, 5], [0, 0, 0], [12, 4, 2]]);
  assert.equal(s.last_dial, '2026-12-08 11:02:03');
  assert.ok(!('x_encrypted' in s));
});

test('istToMs reads IST wall-clock strings', () => {
  assert.equal(new Date(istToMs('2026-12-08 10:00')).toISOString(), '2026-12-08T04:30:00.000Z');
  assert.equal(new Date(istToMs('2026-12-08 10:00:30')).toISOString(), '2026-12-08T04:30:30.000Z');
});

test('summarize counts statuses and weights the normal by history', () => {
  const s = summarize([
    n('1', 'HEALTHY', { dials_today: 10, answered_today: 4, failed_today: 2, answer_pct_normal: 40, fail_pct_normal: 20, dials_normal_window: 100 }),
    n('2', 'DOWN', { dials_today: 10, answered_today: 0, failed_today: 10, answer_pct_normal: 20, fail_pct_normal: 40, dials_normal_window: 300 }),
    n('3', 'IDLE', { dials_today: 0 }),
  ]);
  assert.equal(s.counts.HEALTHY, 1);
  assert.equal(s.counts.DOWN, 1);
  assert.equal(s.active_today, 2);
  assert.equal(s.answer_pct_today, 20);
  assert.equal(s.fail_pct_today, 60);
  assert.equal(s.answer_pct_normal, 25);
});

test('a fine number seen for the first time makes no event', () => {
  const r = diffStatuses([], [n('1', 'HEALTHY')], {}, at(11));
  assert.equal(r.events.length, 0);
  assert.equal(r.alerts.length, 0);
});

test('going DOWN alerts once per hour; flapping is throttled', () => {
  let r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'DOWN')], {}, at(11));
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'problem');

  // back to WATCH for 10 minutes, then DOWN again: history records both, no message
  r = diffStatuses([n('1', 'DOWN')], [n('1', 'WATCH')], r.alertState, at(11, 5));
  assert.equal(r.events.length, 1);
  assert.equal(r.alerts.length, 0, 'recovery waits to be confirmed');
  r = diffStatuses([n('1', 'WATCH')], [n('1', 'WATCH')], r.alertState, at(11, 10));
  assert.equal(r.alerts.length, 0);
  r = diffStatuses([n('1', 'WATCH')], [n('1', 'DOWN')], r.alertState, at(11, 15));
  assert.equal(r.events.length, 1);
  assert.equal(r.alerts.length, 0, 'throttled: alerted for DOWN 15 minutes ago and never said it recovered');

  // more than an hour after the first alert it can alert again
  r = diffStatuses([n('1', 'DOWN')], [n('1', 'HEALTHY')], r.alertState, at(11, 20));
  r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'DOWN')], r.alertState, at(12, 5));
  assert.equal(r.alerts.length, 1);
});

test('recovery is announced once after 15 stable minutes, and a relapse alerts at once', () => {
  let r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'CONNECTIVITY')], {}, at(11));
  r = diffStatuses([n('1', 'CONNECTIVITY')], [n('1', 'HEALTHY')], r.alertState, at(11, 5));
  assert.equal(r.alerts.length, 0);
  r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'HEALTHY')], r.alertState, at(11, 20));
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'recovered');
  assert.equal(r.alerts[0].from, 'CONNECTIVITY');
  r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'HEALTHY')], r.alertState, at(11, 40));
  assert.equal(r.alerts.length, 0, 'announced only once');

  // breaks again 25 minutes later: within the 3 h throttle, but the team was told it recovered
  r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'CONNECTIVITY')], r.alertState, at(11, 45));
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'problem');
});

test('no recovery message for numbers that never alerted', () => {
  let r = diffStatuses([n('1', 'WATCH')], [n('1', 'HEALTHY')], {}, at(11));
  r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'HEALTHY')], r.alertState, at(11, 30));
  assert.equal(r.alerts.length, 0);
  assert.deepEqual(r.alertState, {});
});

test('spam risk alerts at most once a day and never sends a recovery', () => {
  let r = diffStatuses([n('1', 'WATCH')], [n('1', 'SPAM_RISK')], {}, at(11));
  assert.equal(r.alerts.length, 1);
  r = diffStatuses([n('1', 'SPAM_RISK')], [n('1', 'WATCH')], r.alertState, at(12));
  assert.equal(r.alerts.length, 0);
  r = diffStatuses([n('1', 'WATCH')], [n('1', 'SPAM_RISK')], r.alertState, at(15));
  assert.equal(r.alerts.length, 0);
});

test('a new number that is already a problem alerts', () => {
  const r = diffStatuses([n('1', 'HEALTHY')], [n('1', 'HEALTHY'), n('2', 'CONNECTIVITY')], {}, at(11));
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].from, null);
});

test('old throttle entries are pruned', () => {
  const r = diffStatuses([], [], { '9|DOWN': '2026-12-01T00:00:00.000Z' }, at(11));
  assert.deepEqual(r.alertState, {});
});

const bucket = (h, m, o) => ({
  bucket: `2026-12-08 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  dials: 0, answered: 0, failed: 0, busy: 0, active_numbers: 0, dials_week_ago: 0, answered_week_ago: 0, failed_week_ago: 0, ...o,
});

test('fleet-wide failure spike raises a critical banner', () => {
  const tl = [bucket(11, 15, { dials: 40, failed: 25, dials_week_ago: 40, failed_week_ago: 8 }), bucket(11, 30, { dials: 40, failed: 26, dials_week_ago: 40, failed_week_ago: 9 })];
  const b = fleetBanners(tl, istToMs('2026-12-08 11:44'), at(11, 45));
  assert.deepEqual(b.map((x) => x.code), ['FLEET_FAILURES']);
  assert.equal(b[0].level, 'critical');
});

test('normal failure levels raise nothing', () => {
  const tl = [bucket(11, 15, { dials: 40, failed: 9, dials_week_ago: 40, failed_week_ago: 8 }), bucket(11, 30, { dials: 40, failed: 10, dials_week_ago: 40, failed_week_ago: 9 })];
  assert.deepEqual(fleetBanners(tl, istToMs('2026-12-08 11:44'), at(11, 45)), []);
});

test('no new calls for 20+ minutes is flagged only during working hours', () => {
  assert.deepEqual(fleetBanners([], istToMs('2026-12-08 11:00'), at(11, 30)).map((x) => x.code), ['STALE_SOURCE']);
  assert.deepEqual(fleetBanners([], istToMs('2026-12-08 20:00'), at(21, 30)), []);
});

test('volume collapse against last week is flagged', () => {
  const tl = [bucket(11, 15, { dials: 10, dials_week_ago: 70 }), bucket(11, 30, { dials: 8, dials_week_ago: 75 })];
  assert.ok(fleetBanners(tl, istToMs('2026-12-08 11:44'), at(11, 45)).some((x) => x.code === 'VOLUME_DROP'));
});

test('banner alerts fire when a banner first appears, at most hourly', () => {
  const state = {};
  const b = [{ code: 'FLEET_FAILURES', level: 'critical', title: 't', detail: 'd' }];
  assert.equal(bannerAlerts([], b, state, at(11)).length, 1);
  assert.equal(bannerAlerts(b, b, state, at(11, 5)).length, 0, 'still showing: no repeat');
  assert.equal(bannerAlerts([], b, state, at(11, 30)).length, 0, 'reappeared within the hour');
  assert.equal(bannerAlerts([], b, state, at(12, 5)).length, 1);
});

test('formatMessage lists problems, recoveries and the link', () => {
  const msg = formatMessage(
    [{ kind: 'problem', num: '08041234567', to: 'DOWN', reasons: '9 failed in a row' }, { kind: 'recovered', num: '08041234568', from: 'CONNECTIVITY', to: 'HEALTHY' }],
    [], 'https://example.test/dash',
  );
  assert.match(msg, /080 4123 4567\* → DOWN — 9 failed in a row/);
  assert.match(msg, /Recovered: 080 4123 4568 \(was Connectivity issue\)/);
  assert.match(msg, /https:\/\/example\.test\/dash$/);
  assert.equal(formatMessage([], [], 'x'), null);
  assert.equal(formatPhone('918041234567'), '+91 80412 34567');
});

test('demo snapshot has the shape the dashboard expects', () => {
  const s = demoSnapshot(Date.parse(at(14)));
  assert.equal(s.numbers.length, 178);
  assert.equal(s.summary.counts.DOWN, 2);
  for (const x of s.numbers) {
    assert.match(x.exo_phone, /^080000[09]\d{4}$/);
    assert.ok(['IS', 'AI'].includes(x.team));
    assert.equal(x.trend.length, 14);
    assert.equal(x.trend[13].length, 4);
  }
  assert.ok(s.numbers.some((x) => x.team === 'AI' && x.status === 'SPAM_RISK'));
  assert.ok(s.timeline.length > 10);
});

const HASH = 'a1b2c30000000000000000000000000000000000000000000000000000000000';

test('hashed numbers from Metabase show as short IDs', () => {
  assert.ok(isMasked(HASH));
  assert.ok(!isMasked('08041234567'));
  assert.equal(displayNumber(HASH), '#a1b2c3');
  assert.equal(displayNumber('08041234567'), '080 4123 4567');
  const msg = formatMessage([{ kind: 'problem', num: HASH, team: 'AI', to: 'SPAM_RISK', reasons: 'x' }], [], '');
  assert.match(msg, /\[AI\] \*#a1b2c3\* → Spam risk/);
});

test('shapeNumber keeps the team (IS when missing) and the 4-part trend', () => {
  const s = shapeNumber({ exo_phone: 'a', team: 'AI', source: 'Elevenlabs', rang_today: '12', rang_7d: '80', trend_14d: '10:3:2:8' });
  assert.equal(s.team, 'AI');
  assert.equal(s.source, 'Elevenlabs');
  assert.equal(s.rang_today, 12);
  assert.equal(s.rang_7d, 80);
  assert.deepEqual(s.trend, [[10, 3, 2, 8]]);
  assert.equal(shapeNumber({ exo_phone: 'b' }).team, 'IS');
});

test('summarize splits what each team has to refresh', () => {
  const s = summarize([
    n('1', 'SPAM_RISK', { team: 'IS' }), n('2', 'SPAM_RISK', { team: 'IS' }), n('3', 'DOWN', { team: 'IS' }),
    n('4', 'WATCH', { team: 'IS' }), n('5', 'SPAM_RISK', { team: 'AI' }), n('6', 'CONNECTIVITY', { team: 'AI' }),
    n('7', 'HEALTHY', { team: 'AI', dials_today: 20, rang_today: 10, answered_today: 4, failed_today: 6 }),
  ]);
  assert.equal(s.refresh_now, 3);
  assert.equal(s.teams.IS.refresh_now, 2);
  assert.equal(s.teams.IS.fix_with_provider, 1);
  assert.equal(s.teams.IS.watch, 1);
  assert.equal(s.teams.AI.refresh_now, 1);
  assert.equal(s.teams.AI.fix_with_provider, 1);
  assert.equal(s.teams.AI.total, 3);
  assert.equal(s.teams.AI.answer_pct_today, 40, 'answered / calls that rang');
  assert.equal(s.teams.AI.fail_pct_today, 30, 'failed / all calls');
});

test('formatEmail fires only for new spam-risk numbers and lists team totals', () => {
  const summary = summarize([n('1', 'SPAM_RISK', { team: 'IS' }), n(HASH, 'SPAM_RISK', { team: 'AI' }), n('3', 'HEALTHY', { team: 'IS' })]);
  assert.equal(formatEmail([], summary, 'https://x.test'), null);
  assert.equal(formatEmail([{ kind: 'problem', num: '1', team: 'IS', to: 'DOWN', reasons: '' }], summary, 'https://x.test'), null);
  assert.equal(formatEmail([{ kind: 'recovered', num: '1', team: 'IS', from: 'DOWN', to: 'SPAM_RISK' }], summary, ''), null);

  const m = formatEmail([
    { kind: 'problem', num: '08041234567', team: 'IS', to: 'SPAM_RISK', reasons: '3-day answer rate 12% (normal 30%) <b>' },
    { kind: 'problem', num: HASH, team: 'AI', to: 'SPAM_RISK', reasons: '7-day answer rate 9% vs rest of AI 20%' },
  ], summary, 'https://x.test/dash');
  assert.equal(m.subject, '2 caller numbers moved to spam risk (1 IS, 1 AI)');
  assert.match(m.text, /\[IS\] 080 4123 4567 — Spam risk: 3-day answer rate 12%/);
  assert.match(m.text, /\[AI\] #a1b2c3/);
  assert.match(m.text, /IS team: 1 to refresh \(spam risk\), 0 to raise with the provider, 0 on watch — of 2 numbers/);
  assert.match(m.text, /AI calling: 1 to refresh/);
  assert.match(m.html, /&lt;b&gt;/, 'reasons are escaped');
  assert.ok(!m.html.includes('<b>\''), 'no raw markup from data');
  assert.match(m.html, /href="https:\/\/x\.test\/dash"/);

  const down = formatEmail([{ kind: 'problem', num: '1', team: 'IS', to: 'DOWN', reasons: '' }], summary, '', ['SPAM_RISK', 'DOWN']);
  assert.match(down.subject, /1 caller number moved to a problem status \(1 IS\)/);
});


test('mailDue owes each spam-risk number one e-mail per spell, and only marks it after a send', () => {
  const nums = [n('1', 'SPAM_RISK', { team: 'IS' }), n('2', 'WATCH'), n('3', 'SPAM_RISK', { team: 'AI' })];
  let state = {};
  let m = mailDue(nums, state);
  assert.deepEqual(m.due.map((a) => [a.num, a.team, a.to]), [['1', 'IS', 'SPAM_RISK'], ['3', 'AI', 'SPAM_RISK']]);
  assert.deepEqual(m.touch, []);

  // e-mail not configured / failed: nothing is marked, so the next run owes the same e-mail
  assert.equal(mailDue(nums, state).due.length, 2);

  // sent: marks set, next run owes nothing and just refreshes the marks
  for (const a of m.due) state[`mail|${a.num}|${a.to}`] = at(11);
  m = mailDue(nums, state);
  assert.equal(m.due.length, 0);
  assert.deepEqual(m.touch.sort(), ['mail|1|SPAM_RISK', 'mail|3|SPAM_RISK']);

  // a new number turning spam risk is owed on its own
  m = mailDue([...nums, n('4', 'SPAM_RISK')], state);
  assert.deepEqual(m.due.map((a) => a.num), ['4']);

  // after it has been out of spam risk for 2+ days the mark is pruned, so a relapse is e-mailed again
  const later = new Date(Date.parse(at(11)) + 3 * 864e5).toISOString();
  state = diffStatuses(nums, nums, state, later).alertState;
  assert.equal(mailDue(nums, state).due.length, 2);

  assert.equal(mailDue(nums, {}, ['SPAM_RISK', 'WATCH']).due.length, 3, 'EMAIL_ON can widen it');
});

test('switching from hashed to real numbers clears the hashed history instead of keeping dead entries', () => {
  const h = (c) => c.repeat(64);
  const prev = {
    numbers: [n(h('a'), 'SPAM_RISK'), n(h('b'), 'HEALTHY'), n(h('c'), 'DOWN', { team: 'AI' })],
    events: [{ at: at(10), num: h('a'), from: 'WATCH', to: 'SPAM_RISK' }, { at: at(10), num: h('c'), from: null, to: 'DOWN' }],
    alertState: { [`${h('a')}|SPAM_RISK`]: at(10), [`mail|${h('a')}|SPAM_RISK`]: at(10), [`recovered|${h('c')}|DOWN`]: at(10), 'fleet|VOLUME_DROP': at(10) },
    banners: [],
  };
  // same hashes again: untouched
  assert.equal(dropVanishedHashes(prev, prev.numbers), prev);

  // IS numbers unmasked, the AI one still hashed
  const now = [n('08041230001', 'SPAM_RISK'), n('08041230002', 'HEALTHY'), n(h('c'), 'DOWN', { team: 'AI' })];
  const p = dropVanishedHashes(prev, now);
  assert.equal(p.forgotten, 2);
  assert.deepEqual(p.numbers.map((x) => x.exo_phone), [h('c')]);
  assert.deepEqual(p.events.map((e) => e.num), [h('c')]);
  assert.deepEqual(Object.keys(p.alertState).sort(), ['fleet|VOLUME_DROP', `recovered|${h('c')}|DOWN`]);

  // the real numbers start fresh: the spam-risk one is a new problem, the healthy one says nothing
  const d = diffStatuses(p.numbers, now, p.alertState, at(19));
  assert.deepEqual(d.events.map((e) => [e.num, e.from, e.to]), [['08041230001', null, 'SPAM_RISK']]);
  assert.equal(mailDue(now, d.alertState).due.length, 1);

  assert.equal(dropVanishedHashes(null, now), null);
});
