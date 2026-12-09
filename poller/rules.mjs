// Pure logic for the monitor: shaping Metabase rows, spotting status changes worth an alert,
// fleet-wide banners and the summary. No I/O here, so it is unit-tested (poller/test).

export const STATUS_ORDER = ['DOWN', 'CONNECTIVITY', 'SPAM_RISK', 'WATCH', 'HEALTHY', 'LOW_VOLUME', 'IDLE'];
export const PROBLEM = new Set(['DOWN', 'CONNECTIVITY', 'SPAM_RISK']);
const OUTAGE = new Set(['DOWN', 'CONNECTIVITY']);

/** How long before the same number may alert again for the same status. */
export const REALERT_MS = {
  DOWN: 60 * 60e3,
  CONNECTIVITY: 3 * 60 * 60e3,
  SPAM_RISK: 24 * 60 * 60e3,
};

const MIN = 60e3;

/** Metabase `data.cols` + `data.rows` -> array of plain objects. */
export function rowsToObjects(cols, rows) {
  const names = cols.map((c) => (typeof c === 'string' ? c : c.name));
  return rows.map((r) => Object.fromEntries(names.map((n, i) => [n, r[i]])));
}

const NUMERIC = /^(dials|rang|answered|failed|fast_failed|busy|no_answer|canceled|short_answered|talk_seconds|answer_pct|fail_pct|busy_pct|z_|score|fail_streak|streak_callees|status_rank)/;

/** One number_health.sql row -> the shape the dashboard reads. Unknown columns are dropped. */
export function shapeNumber(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith('_encrypted')) continue;
    if (k === 'trend_14d') {
      out.trend = String(v || '')
        .split(',')
        .filter(Boolean)
        .map((t) => t.split(':').map(Number));
    } else if (NUMERIC.test(k)) {
      out[k] = v === null || v === undefined || v === '' ? null : Number(v);
    } else {
      out[k] = v;
    }
  }
  out.exo_phone = String(out.exo_phone ?? '');
  out.team = out.team || 'IS';
  return out;
}

/**
 * When Metabase starts returning real numbers instead of hashes, each number changes identity. Drop the
 * previous snapshot's history (status, change log, alert throttles) for hashed IDs that are no longer
 * reported, so the switch doesn't look like numbers vanishing and leave dead entries behind. The real
 * numbers then start fresh: problem numbers show as new problems, healthy ones quietly appear.
 * Applies only when fewer numbers are hashed than last time. Returns the (possibly) trimmed snapshot.
 */
export function dropVanishedHashes(prev, numbers) {
  if (!prev?.numbers?.length) return prev;
  const maskedPrev = prev.numbers.filter((n) => isMasked(n.exo_phone)).length;
  const maskedNow = numbers.filter((n) => isMasked(n.exo_phone)).length;
  if (maskedNow >= maskedPrev) return prev;
  const here = new Set(numbers.map((n) => n.exo_phone));
  const gone = new Set(prev.numbers.map((n) => n.exo_phone).filter((id) => isMasked(id) && !here.has(id)));
  if (!gone.size) return prev;
  return {
    ...prev,
    numbers: prev.numbers.filter((n) => !gone.has(n.exo_phone)),
    events: (prev.events || []).filter((e) => !gone.has(e.num)),
    alertState: Object.fromEntries(Object.entries(prev.alertState || {}).filter(([k]) => !k.split('|').some((part) => gone.has(part)))),
    forgotten: gone.size,
  };
}

/** Teams in display order. IS = inside-sales agents dialling through Exotel; AI = the AI calling agents. */
export const TEAMS = ['IS', 'AI'];
export const TEAM_LABEL = { IS: 'IS team', AI: 'AI calling' };

/** Metabase can hide a column's real value behind a 64-character hash for some API keys. */
export const isMasked = (raw) => /^[0-9a-f]{32,}$/i.test(String(raw || ''));

export function shapeTimeline(rows) {
  return rows.map((r) => {
    const o = { bucket: r.bucket };
    for (const k of ['dials', 'answered', 'failed', 'busy', 'active_numbers', 'dials_week_ago', 'answered_week_ago', 'failed_week_ago']) {
      o[k] = Number(r[k] || 0);
    }
    return o;
  });
}

/** 'YYYY-MM-DD HH:MM[:SS]' in IST -> epoch ms. */
export function istToMs(s) {
  if (!s) return NaN;
  const [d, t = '00:00'] = String(s).split(' ');
  const hms = t.length === 5 ? `${t}:00` : t;
  return Date.parse(`${d}T${hms}+05:30`);
}

function istMinuteOfDay(ms) {
  const d = new Date(ms + 330 * MIN);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export const pct = (x) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${Math.round(x * 100)}%`);

function tally(numbers) {
  const counts = Object.fromEntries(STATUS_ORDER.map((s) => [s, 0]));
  let d = 0, rg = 0, a = 0, f = 0, nb = 0, anb = 0, fnb = 0;
  for (const n of numbers) {
    counts[n.status] = (counts[n.status] || 0) + 1;
    d += n.dials_today || 0;
    rg += n.rang_today ?? n.dials_today ?? 0; // answer rate = answered / calls that rang
    a += n.answered_today || 0;
    f += n.failed_today || 0;
    const w = n.dials_normal_window || 0;
    if (w && n.answer_pct_normal !== null && n.answer_pct_normal !== undefined) { nb += w; anb += w * n.answer_pct_normal; fnb += w * (n.fail_pct_normal || 0); }
  }
  return {
    counts,
    total: numbers.length,
    active_today: numbers.filter((n) => (n.dials_today || 0) > 0).length,
    dials_today: d,
    answer_pct_today: rg ? (100 * a) / rg : null,
    fail_pct_today: d ? (100 * f) / d : null,
    answer_pct_normal: nb ? anb / nb : null,
    fail_pct_normal: nb ? fnb / nb : null,
    // What each team has to act on: spam-risk numbers need resting or replacing; outages go to the provider.
    refresh_now: counts.SPAM_RISK,
    fix_with_provider: counts.DOWN + counts.CONNECTIVITY,
    watch: counts.WATCH,
  };
}

/** Fleet totals plus the same figures per team. */
export function summarize(numbers) {
  const teams = {};
  for (const t of [...new Set([...TEAMS, ...numbers.map((n) => n.team || 'IS')])]) {
    const list = numbers.filter((n) => (n.team || 'IS') === t);
    if (list.length) teams[t] = tally(list);
  }
  return { ...tally(numbers), teams };
}

/**
 * Compare this cycle's numbers with the previous snapshot's.
 * Returns the status changes (for the dashboard's history), the subset worth a message, and the
 * updated throttle state.
 * - A number alerts when it enters DOWN / CONNECTIVITY / SPAM_RISK, at most once per REALERT_MS for
 *   that status, unless a recovery was announced since (then the team must hear it broke again).
 * - After an outage alert (DOWN / CONNECTIVITY), recovery is announced once the number has stayed out
 *   of both for RECOVERY_CONFIRM_MS, so a number flapping between states doesn't flood the channel.
 */
export const RECOVERY_CONFIRM_MS = 15 * MIN;

export function diffStatuses(prevNumbers, numbers, alertState = {}, nowIso = new Date().toISOString()) {
  const now = Date.parse(nowIso);
  const prevBy = new Map((prevNumbers || []).map((n) => [n.exo_phone, n]));
  const state = { ...alertState };
  const events = [];
  const alerts = [];
  const time = (k) => (state[k] ? Date.parse(state[k]) : 0);

  for (const n of numbers) {
    const num = n.exo_phone;
    const p = prevBy.get(num);
    const from = p ? p.status : null;

    if (from !== n.status && (p || PROBLEM.has(n.status))) { // a fine number seen for the first time: nothing to say
      const ev = { at: nowIso, num, team: n.team, from, to: n.status, reasons: n.reasons || '' };
      events.push(ev);
      if (PROBLEM.has(n.status)) {
        const key = `${num}|${n.status}`;
        const last = time(key);
        if (now - last >= REALERT_MS[n.status] || time(`recovered|${key}`) > last) {
          alerts.push({ kind: 'problem', ...ev });
          state[key] = nowIso;
        }
      }
    }

    // Recovery: only for outages we alerted on and haven't announced as recovered yet.
    const pendingKey = `pending|${num}`;
    if (OUTAGE.has(n.status)) { delete state[pendingKey]; continue; }
    const open = [...OUTAGE].filter((s) => time(`${num}|${s}`) > time(`recovered|${num}|${s}`));
    if (!open.length) { delete state[pendingKey]; continue; }
    if (!state[pendingKey]) state[pendingKey] = nowIso;
    if (now - time(pendingKey) >= RECOVERY_CONFIRM_MS) {
      const was = open.sort((a, b) => time(`${num}|${b}`) - time(`${num}|${a}`))[0];
      alerts.push({ kind: 'recovered', at: nowIso, num, team: n.team, from: was, to: n.status, reasons: n.reasons || '' });
      for (const s of open) state[`recovered|${num}|${s}`] = nowIso;
      delete state[pendingKey];
    }
  }

  // Forget throttle entries older than two days.
  for (const [k, v] of Object.entries(state)) if (now - Date.parse(v) > 2 * 24 * 60 * MIN) delete state[k];
  return { events, alerts, alertState: state };
}

/**
 * Fleet-wide conditions, from the 15-minute timeline and the newest call in the data.
 * Each banner: { code, level: 'critical' | 'serious' | 'warning', title, detail }.
 */
export function fleetBanners(timeline, dataAsOfMs, nowIso = new Date().toISOString()) {
  const now = Date.parse(nowIso);
  const mod = istMinuteOfDay(now);
  const working = mod >= 10 * 60 && mod <= 19 * 60 + 30; // 10:00-19:30 IST
  const banners = [];

  if (working && Number.isFinite(dataAsOfMs) && now - dataAsOfMs > 20 * MIN) {
    const mins = Math.round((now - dataAsOfMs) / MIN);
    banners.push({
      code: 'STALE_SOURCE',
      level: 'serious',
      title: `No new calls recorded for ${mins} minutes`,
      detail: 'Either nobody is dialling, or call data has stopped reaching Metabase (Exotel callbacks or the sync). Check with the dialer / tech team.',
    });
  }

  const rows = timeline || [];
  const recent = rows.filter((r) => istToMs(r.bucket) > now - 45 * MIN); // ~ the last 30-45 minutes
  const sum = (list, k) => list.reduce((s, r) => s + (r[k] || 0), 0);
  const d = sum(recent, 'dials');
  const f = sum(recent, 'failed');
  const dw = sum(recent, 'dials_week_ago');
  const fw = sum(recent, 'failed_week_ago');
  const earlier = rows.filter((r) => !recent.includes(r));
  const de = sum(earlier, 'dials');
  const base = dw >= 60 ? fw / dw : de >= 200 ? sum(earlier, 'failed') / de : null;

  if (d >= 60 && base !== null) {
    const rate = f / d;
    if (rate >= Math.max(2 * base, base + 0.15)) {
      banners.push({
        code: 'FLEET_FAILURES',
        level: 'critical',
        title: `${pct(rate)} of calls are failing across all numbers (last 30–45 min)`,
        detail: `Normal for this time is about ${pct(base)}. When every number fails at once the cause is usually Exotel or a carrier rather than individual numbers: raise it with Exotel support straight away.`,
      });
    }
  }

  if (working && dw >= 100 && d < 0.25 * dw) {
    banners.push({
      code: 'VOLUME_DROP',
      level: 'warning',
      title: `Calling volume is ${pct(d / dw)} of last week's at this hour`,
      detail: 'Could be a holiday or a team meeting, or the dialer / Exotel integration has stopped placing calls.',
    });
  }
  return banners;
}

/** New fleet banners that should be announced (throttled to once an hour per code). */
export function bannerAlerts(prevBanners, banners, alertState, nowIso) {
  const now = Date.parse(nowIso);
  const had = new Set((prevBanners || []).map((b) => b.code));
  const out = [];
  for (const b of banners) {
    const key = `fleet|${b.code}`;
    const last = alertState[key] ? Date.parse(alertState[key]) : 0;
    if (!had.has(b.code) && now - last >= 60 * MIN) {
      out.push(b);
      alertState[key] = nowIso;
    }
  }
  return out;
}

export function formatPhone(raw) {
  const s = String(raw || '').replace(/\D/g, '');
  if (s.length === 11 && s.startsWith('0')) return `${s.slice(0, 3)} ${s.slice(3, 7)} ${s.slice(7)}`;
  if (s.length === 12 && s.startsWith('91')) return `+91 ${s.slice(2, 7)} ${s.slice(7)}`;
  if (s.length === 10) return `${s.slice(0, 5)} ${s.slice(5)}`;
  return String(raw || '');
}

/** The number as people should read it: formatted digits, or a short ID when Metabase hides it. */
export const displayNumber = (raw) => (isMasked(raw) ? `#${String(raw).slice(0, 6).toLowerCase()}` : formatPhone(raw));

const LABEL = { DOWN: 'DOWN', CONNECTIVITY: 'Connectivity issue', SPAM_RISK: 'Spam risk', WATCH: 'Watch', HEALTHY: 'Healthy', LOW_VOLUME: 'Low volume', IDLE: 'Idle' };
const ICON = { DOWN: '🔴', CONNECTIVITY: '🟠', SPAM_RISK: '🟣' };

/** One plain-text message (Slack / Google Chat both render *bold*) for a cycle's alerts. */
export function formatMessage(alerts, banners, siteUrl) {
  if (!alerts.length && !banners.length) return null;
  const lines = [];
  for (const b of banners) lines.push(`${b.level === 'critical' ? '🚨' : '⚠️'} *${b.title}*\n${b.detail}`);
  const problems = alerts.filter((a) => a.kind === 'problem');
  const recovered = alerts.filter((a) => a.kind === 'recovered');
  const tag = (a) => (a.team ? `[${a.team}] ` : '');
  for (const a of problems.slice(0, 15)) {
    lines.push(`${ICON[a.to] || '•'} ${tag(a)}*${displayNumber(a.num)}* → ${LABEL[a.to]}${a.reasons ? ` — ${a.reasons}` : ''}`);
  }
  if (problems.length > 15) lines.push(`…and ${problems.length - 15} more`);
  if (recovered.length) lines.push(`✅ Recovered: ${recovered.map((a) => `${tag(a)}${displayNumber(a.num)} (was ${LABEL[a.from]})`).join(', ')}`);
  if (siteUrl) lines.push(`Dashboard: ${siteUrl}`);
  return lines.join('\n');
}

/**
 * Which numbers the alert e-mail still owes: each number is e-mailed once per spell in an e-mail status.
 * A `mail|<num>|<status>` mark is set only after a send succeeds (so nothing is lost while e-mail isn't
 * set up or the server refuses), and refreshed every cycle while the status lasts. Once the number leaves
 * the status the mark ages out with the other throttle entries (2 days), so a quick flap back is not
 * e-mailed again but a relapse days later is.
 * Returns { due: alert-like entries to e-mail, touch: marks to refresh now }.
 */
export function mailDue(numbers, alertState, statuses = ['SPAM_RISK']) {
  const due = [], touch = [];
  for (const n of numbers) {
    if (!statuses.includes(n.status)) continue;
    const key = `mail|${n.exo_phone}|${n.status}`;
    if (alertState[key]) touch.push(key);
    else due.push({ kind: 'problem', num: n.exo_phone, team: n.team, to: n.status, reasons: n.reasons || '' });
  }
  return { due, touch };
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * The alert e-mail for the numbers mailDue() says are owed. Lists them, then what each team has to
 * refresh. Returns { subject, text, html } or null.
 */
export function formatEmail(alerts, summary, siteUrl, statuses = ['SPAM_RISK']) {
  const fresh = alerts.filter((a) => a.kind === 'problem' && statuses.includes(a.to));
  if (!fresh.length) return null;
  const byTeam = (t) => fresh.filter((a) => (a.team || 'IS') === t).length;
  const teamsHit = TEAMS.filter(byTeam).map((t) => `${byTeam(t)} ${t}`).join(', ');
  const word = fresh.length === 1 ? 'number' : 'numbers';
  const what = statuses.length === 1 ? LABEL[statuses[0]].toLowerCase() : 'a problem status';
  const subject = `${fresh.length} caller ${word} moved to ${what} (${teamsHit})`;

  const teams = summary?.teams || {};
  const teamRows = Object.entries(teams).map(([t, s]) => ({
    team: TEAM_LABEL[t] || t, total: s.total, refresh: s.refresh_now, provider: s.fix_with_provider, watch: s.watch,
  }));

  const text = [
    `${fresh.length} caller ${word} moved to ${what}:`,
    ...fresh.map((a) => `  • [${a.team || 'IS'}] ${displayNumber(a.num)} — ${LABEL[a.to]}${a.reasons ? `: ${a.reasons}` : ''}`),
    '',
    'Numbers to act on now, by team:',
    ...teamRows.map((r) => `  • ${r.team}: ${r.refresh} to refresh (spam risk), ${r.provider} to raise with the provider, ${r.watch} on watch — of ${r.total} numbers`),
    '',
    siteUrl ? `Dashboard: ${siteUrl}` : '',
  ].join('\n').trim();

  const td = 'padding:6px 10px;border-bottom:1px solid #e3e6eb;text-align:left;vertical-align:top';
  const th = `${td};color:#5b616b;font-weight:600;font-size:12px`;
  const html = `<!doctype html><html><body style="font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#191b1f;font-size:14px;line-height:1.45">
<p style="margin:0 0 12px"><b>${fresh.length} caller ${word} moved to ${escHtml(what)}.</b>${statuses.every((st) => st === 'SPAM_RISK') ? ` Customers are answering ${fresh.length === 1 ? 'it' : 'them'} far less than before, the pattern a spam label produces.` : ''}</p>
<table style="border-collapse:collapse;margin:0 0 18px"><tr><th style="${th}">Team</th><th style="${th}">Number</th><th style="${th}">Why</th></tr>
${fresh.map((a) => `<tr><td style="${td}">${escHtml(a.team || 'IS')}</td><td style="${td};font-family:Menlo,monospace;white-space:nowrap">${escHtml(displayNumber(a.num))}</td><td style="${td}">${escHtml(a.reasons || LABEL[a.to])}</td></tr>`).join('\n')}
</table>
${teamRows.length ? `<p style="margin:0 0 6px"><b>Numbers to act on now, by team</b></p>
<table style="border-collapse:collapse;margin:0 0 18px"><tr><th style="${th}">Team</th><th style="${th}">Refresh now<br>(spam risk)</th><th style="${th}">Raise with provider<br>(down / connectivity)</th><th style="${th}">Watch</th><th style="${th}">Numbers</th></tr>
${teamRows.map((r) => `<tr><td style="${td}">${escHtml(r.team)}</td><td style="${td};font-weight:600;color:#6a4ce2">${r.refresh}</td><td style="${td}">${r.provider}</td><td style="${td}">${r.watch}</td><td style="${td}">${r.total}</td></tr>`).join('\n')}
</table>` : ''}
<p style="margin:0 0 6px">To confirm a label: call a phone that has Truecaller from the number and look at the caller-ID screen. If it shows spam, rest the number for 2–4 weeks or ask the provider to replace it.</p>
${siteUrl ? `<p style="margin:12px 0 0"><a href="${escHtml(siteUrl)}" style="color:#1757ac">Open the dashboard</a></p>` : ''}
<p style="margin:16px 0 0;color:#868c96;font-size:12px">Sent by the caller-number monitor. Each number is e-mailed once when it turns ${escHtml(what)}; you hear about it again only if it relapses after 2+ days out.</p>
</body></html>`;
  return { subject, text, html };
}
