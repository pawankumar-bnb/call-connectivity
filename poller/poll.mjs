#!/usr/bin/env node
// One monitoring cycle, run by .github/workflows/monitor.yml (hourly from a Mac, plus GitHub's schedule):
//   1. run sql/number_health.sql and sql/fleet_timeline.sql on Metabase (API key auth)
//   2. read the snapshot currently live on the site, to see what changed since the last cycle
//   3. send Slack / Google Chat alerts for numbers that went bad (or recovered) and fleet-wide problems,
//      and an e-mail when numbers newly turn spam risk
//   4. write the new snapshot, encrypted, to <OUT_DIR>/data/snapshot.json for the Pages deploy
//
// The repository and the site are public, so this script never prints numbers, call data or e-mail
// addresses: logs carry counts only, and the snapshot is sealed with the team passphrase (web/lib/crypto.js).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKey, seal, open } from '../web/lib/crypto.js';
import {
  rowsToObjects, shapeNumber, shapeTimeline, summarize, diffStatuses, fleetBanners, bannerAlerts,
  formatMessage, formatEmail, mailDue, dropVanishedHashes, istToMs, isMasked, STATUS_ORDER, TEAMS,
} from './rules.mjs';
import { sendMail } from './mail.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = (k, fallback) => (process.env[k] && process.env[k].trim()) || fallback;

const cfg = {
  metabaseUrl: env('METABASE_URL', 'https://metabase.bricknbolt.com').replace(/\/+$/, ''),
  apiKey: env('METABASE_API_KEY'),
  dbId: Number(env('METABASE_DB_ID', '4')),
  passphrase: env('DASHBOARD_PASSPHRASE'),
  siteUrl: env('SITE_URL', 'https://pawankumar-bnb.github.io/call-connectivity').replace(/\/+$/, ''),
  outDir: env('OUT_DIR', join(ROOT, '_site')),
  slack: env('SLACK_WEBHOOK_URL'),
  gchat: env('GCHAT_WEBHOOK_URL'),
  smtp: {
    host: env('SMTP_HOST', 'smtp.gmail.com'),
    port: Number(env('SMTP_PORT', '465')),
    user: env('SMTP_USER'),
    pass: env('SMTP_PASS'),
    to: env('ALERT_EMAIL_TO') || env('SMTP_USER'), // comma-separated; defaults to the sending account
  },
  emailOn: env('EMAIL_ON', 'SPAM_RISK').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  dryRun: process.argv.includes('--dry-run'), // no alerts sent
};

const MAX_EVENTS = 300;
const EVENT_DAYS = 7;

const log = (...a) => console.log('[monitor]', ...a);
const annotate = (level, msg) => console.log(`::${level}::${msg}`); // shows on the Actions run page

async function runSql(file) {
  const sql = await readFile(join(ROOT, 'sql', file), 'utf8');
  const res = await fetch(`${cfg.metabaseUrl}/api/dataset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey },
    body: JSON.stringify({ database: cfg.dbId, type: 'native', native: { query: sql } }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status === 'failed' || body.error || !body.data) {
    const why = String(body.error || body.message || res.statusText || 'unknown error').slice(0, 300);
    throw new Error(`Metabase ${res.status} on ${file}: ${why}`);
  }
  return rowsToObjects(body.data.cols, body.data.rows);
}

async function readPrevious(key) {
  try {
    const res = await fetch(`${cfg.siteUrl}/data/snapshot.json?t=${Date.now()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await open(key, await res.json());
  } catch (e) {
    log(`previous snapshot not readable (${e.message}); treating this as the first run`);
    return null;
  }
}

async function post(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function notify(text) {
  if (!text) return;
  if (cfg.dryRun) { log('dry run: alert not sent'); return; }
  const jobs = [];
  if (cfg.slack) jobs.push(post(cfg.slack, { text }).then(() => 'slack'));
  if (cfg.gchat) jobs.push(post(cfg.gchat, { text }).then(() => 'google chat'));
  if (!jobs.length) { log('alert ready but no SLACK_WEBHOOK_URL / GCHAT_WEBHOOK_URL is set'); return; }
  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === 'fulfilled') log(`alert sent to ${r.value}`);
    else annotate('warning', `alert delivery failed: ${r.reason.message}`);
  }
}

/** Returns true only when the e-mail was handed to the mail server. */
async function email(message) {
  if (!message) return false;
  if (!cfg.smtp.user || !cfg.smtp.pass) { log('e-mail ready but SMTP_USER / SMTP_PASS are not set (it will go out once they are)'); return false; }
  if (cfg.dryRun) { log('dry run: e-mail not sent'); return false; }
  try {
    const r = await sendMail({ ...cfg.smtp, ...message });
    log(`e-mail sent to ${r.recipients} recipient${r.recipients === 1 ? '' : 's'}`);
    return true;
  } catch (e) {
    annotate('warning', `e-mail not sent (will retry next run): ${e.message}`);
    return false;
  }
}

async function write(key, snapshot) {
  const envelope = await seal(key, snapshot, snapshot.checkedAt);
  await mkdir(join(cfg.outDir, 'data'), { recursive: true });
  await writeFile(join(cfg.outDir, 'data', 'snapshot.json'), JSON.stringify(envelope));
}

/** Before secrets exist: confirm this runner can reach Metabase at all (no key needed for /api/health). */
async function probeMetabase() {
  try {
    const res = await fetch(`${cfg.metabaseUrl}/api/health`, { signal: AbortSignal.timeout(15_000) });
    const body = await res.text();
    if (res.ok && /ok/i.test(body)) log(`Metabase is reachable from this runner (${cfg.metabaseUrl})`);
    else annotate('warning', `Metabase answered HTTP ${res.status} on /api/health; check METABASE_URL.`);
  } catch (e) {
    annotate('warning', `Metabase at ${cfg.metabaseUrl} is not reachable from GitHub's runners (${e.cause?.code || e.message}). If it is behind a VPN or IP allow-list, see README → "If Metabase is not public".`);
  }
}

async function main() {
  if (!cfg.apiKey || !cfg.passphrase) {
    annotate('warning', 'METABASE_API_KEY or DASHBOARD_PASSPHRASE secret is not set: the site deploys without live data (demo only). See README → Setup.');
    await probeMetabase();
    return;
  }
  const key = await deriveKey(cfg.passphrase);
  const nowIso = new Date().toISOString();
  let prev = await readPrevious(key);

  let healthRows, timelineRows;
  try {
    [healthRows, timelineRows] = await Promise.all([runSql('number_health.sql'), runSql('fleet_timeline.sql')]);
  } catch (e) {
    annotate('error', e.message);
    if (!prev) return; // nothing to keep serving
    // Keep serving the last good data, flagged, and say so once the outage of the monitor itself lasts.
    const errorSince = prev.error?.since || nowIso;
    const snapshot = { ...prev, checkedAt: nowIso, error: { since: errorSince, message: e.message.slice(0, 200) } };
    const state = { ...(prev.alertState || {}) };
    if (Date.parse(nowIso) - Date.parse(errorSince) >= 20 * 60e3 && !state['monitor|error']) {
      state['monitor|error'] = nowIso;
      await notify(`⚠️ *Caller-number monitor can't reach Metabase* since ${new Date(errorSince).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST — the dashboard is showing older data.\n${cfg.siteUrl}`);
    }
    snapshot.alertState = state;
    await write(key, snapshot);
    return;
  }

  const numbers = healthRows.map(shapeNumber);
  const timeline = shapeTimeline(timelineRows);

  const masked = numbers.filter((n) => isMasked(n.exo_phone)).length;
  if (masked) {
    annotate('notice', `${masked} of ${numbers.length} caller numbers came back hashed from Metabase, so the dashboard shows short IDs. For real numbers, a Metabase admin must unmask exotel_legs_details.exo_phone and ai_call_details.caller_no for the API key's group.`);
  }

  prev = dropVanishedHashes(prev, numbers);
  if (prev?.forgotten) log(`${prev.forgotten} hashed numbers are now reported as real numbers: their old history was cleared`);

  const lastDialMs = Math.max(...numbers.map((n) => istToMs(n.last_dial)).filter(Number.isFinite));
  const alertState = { ...(prev?.alertState || {}) };
  delete alertState['monitor|error'];

  const diff = diffStatuses(prev?.numbers, numbers, alertState, nowIso);
  const banners = fleetBanners(timeline, lastDialMs, nowIso);
  const newBanners = bannerAlerts(prev?.banners, banners, diff.alertState, nowIso);

  const cutoff = Date.parse(nowIso) - EVENT_DAYS * 24 * 60 * 60e3;
  const events = [...diff.events, ...(prev?.events || [])]
    .filter((e) => Date.parse(e.at) >= cutoff)
    .slice(0, MAX_EVENTS);

  const snapshot = {
    generatedAt: nowIso,
    checkedAt: nowIso,
    dataAsOf: Number.isFinite(lastDialMs) ? new Date(lastDialMs).toISOString() : null,
    source: { metabase: cfg.metabaseUrl, database: cfg.dbId, tables: { IS: 'public.exotel_legs_details', AI: 'public.ai_call_details' } },
    summary: summarize(numbers),
    banners,
    numbers,
    timeline,
    events,
    alertState: diff.alertState,
  };

  await notify(formatMessage(diff.alerts, newBanners, cfg.siteUrl));

  const mail = mailDue(numbers, diff.alertState, cfg.emailOn);
  for (const k of mail.touch) diff.alertState[k] = nowIso;
  if (await email(formatEmail(mail.due, snapshot.summary, cfg.siteUrl, cfg.emailOn))) {
    for (const a of mail.due) diff.alertState[`mail|${a.num}|${a.to}`] = nowIso;
  }
  await write(key, snapshot);

  const c = snapshot.summary.counts;
  log(`${numbers.length} numbers: ${STATUS_ORDER.map((s) => `${s}=${c[s] || 0}`).join(' ')}; ` +
      `${diff.events.length} changes, ${diff.alerts.length} alerts, ${banners.length} fleet banners`);
  for (const t of TEAMS) {
    const s = snapshot.summary.teams[t];
    if (s) log(`${t}: ${s.total} numbers, ${s.refresh_now} to refresh (spam risk), ${s.fix_with_provider} for the provider, ${s.watch} on watch`);
  }
}

main().catch((e) => {
  annotate('error', `monitor failed: ${e.message}`);
  process.exitCode = 1;
});
