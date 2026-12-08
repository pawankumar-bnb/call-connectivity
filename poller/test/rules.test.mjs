import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rowsToObjects, shapeNumber, summarize, diffStatuses, fleetBanners, bannerAlerts, formatMessage, formatPhone, istToMs,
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
    assert.match(x.exo_phone, /^0800000\d{4}$/);
    assert.equal(x.trend.length, 14);
  }
  assert.ok(s.timeline.length > 10);
});
