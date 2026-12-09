// Caller Number Health — dashboard. Plain ES modules, no build step, no dependencies.
// Data: data/snapshot.json, written about hourly by poller/poll.mjs and sealed with the team
// passphrase (lib/crypto.js). Nothing readable is ever published; the browser decrypts locally.

import { deriveKey, exportKey, importKey, open } from './lib/crypto.js';

const SNAPSHOT_URL = 'data/snapshot.json';
const KEY_STORE = 'cc.key.v1';
const REFRESH_MS = 60_000;
const STALE_MIN = 90; // the monitor runs hourly
const PAGE = 60;
const REPO = 'https://github.com/pawankumar-bnb/call-connectivity';

const STATUS = {
  DOWN:         { label: 'Down',               icon: 'down' },
  CONNECTIVITY: { label: 'Connectivity issue', icon: 'conn' },
  SPAM_RISK:    { label: 'Spam risk',          icon: 'spam' },
  WATCH:        { label: 'Watch',              icon: 'watch' },
  HEALTHY:      { label: 'Healthy',            icon: 'ok' },
  LOW_VOLUME:   { label: 'Low volume',         icon: 'low' },
  IDLE:         { label: 'Idle today',         icon: 'idle' },
};
const ORDER = Object.keys(STATUS);
const PROBLEMS = new Set(['DOWN', 'CONNECTIVITY', 'SPAM_RISK']);
const TEAMS = { IS: { label: 'IS team', long: 'Inside-sales agents dialling through Exotel' }, AI: { label: 'AI calling', long: 'AI calling agents' } };
const teamOf = (n) => n.team || 'IS';
const teamLabel = (t) => TEAMS[t]?.label || t;

const ICONS = {
  down: '<circle cx="8" cy="8" r="6.2"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/>',
  conn: '<path d="M3 13v-1.5M6.3 13V9.5M9.6 13V7M12.9 13V4.5"/><path d="M2 2.5l12 11"/>',
  spam: '<path d="M8 1.6l5.4 2v4.1c0 3.3-2.3 5.7-5.4 6.7-3.1-1-5.4-3.4-5.4-6.7V3.6z"/><path d="M8 5v3.4M8 10.8v.1"/>',
  watch: '<path d="M8 2.2l6.2 11H1.8z"/><path d="M8 6.6v2.8M8 11.3v.1"/>',
  ok: '<circle cx="8" cy="8" r="6.2"/><path d="M5.3 8.2l1.9 1.9 3.6-4"/>',
  low: '<circle cx="8" cy="8" r="6.2"/><path d="M5.2 8h5.6"/>',
  idle: '<circle cx="8" cy="8" r="6.2"/><path d="M6.6 5.7v4.6M9.4 5.7v4.6"/>',
  alert: '<circle cx="8" cy="8" r="6.2"/><path d="M8 4.8v3.6M8 10.9v.1"/>',
  info: '<circle cx="8" cy="8" r="6.2"/><path d="M8 7.4v3.8M8 5v.1"/>',
  search: '<circle cx="7" cy="7" r="4.6"/><path d="M10.4 10.4l3.3 3.3"/>',
  refresh: '<path d="M13.3 8.6A5.4 5.4 0 1 1 11.6 4"/><path d="M12.2 1.8v2.9H9.3"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.4c0 .7.6 1.3 1.3 1.3h1.7"/>',
  lock: '<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/>',
};
const icon = (name, size = 14) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const LOGO = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#1757ac"/><path d="M11.2 7.5c.6 0 1.1.4 1.3 1l1.1 3.4c.2.5 0 1.1-.4 1.4l-1.6 1.2a12 12 0 0 0 5 5l1.2-1.6c.3-.4.9-.6 1.4-.4l3.4 1.1c.6.2 1 .7 1 1.3v2.6c0 .8-.6 1.4-1.4 1.4A15.6 15.6 0 0 1 8.4 8.9c0-.8.6-1.4 1.4-1.4z" fill="#fff"/><circle cx="23" cy="9" r="3.2" fill="#0aac23" stroke="#1757ac" stroke-width="1.4"/></svg>`;

const S = { snap: null, key: null, demo: false, lastAt: null, fetchError: null, team: 'ALL', filter: 'ALL', q: '', sort: null, limit: PAGE, open: null, timers: [], rf: { mode: 'idle' }, pop: null };

const app = document.getElementById('app');
const tip = document.getElementById('tip');
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

/* ---------- formatting ---------- */
const IST = 330 * 60e3;
const pad = (n) => String(n).padStart(2, '0');
const istParts = (ms) => { const d = new Date(ms + IST); return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() }; };
const istStrToMs = (s) => { if (!s) return NaN; const [d, t = '00:00:00'] = String(s).split(' '); return Date.parse(`${d}T${t.length === 5 ? `${t}:00` : t}+05:30`); };
const toMs = (v) => (typeof v === 'number' ? v : /T/.test(String(v)) ? Date.parse(v) : istStrToMs(v));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function istTime(v) { const ms = toMs(v); if (!Number.isFinite(ms)) return '–'; const p = istParts(ms); return `${pad(p.h)}:${pad(p.mi)}`; }
function istDay(v) { const ms = toMs(v); const p = istParts(ms); return `${p.d} ${MONTHS[p.mo]}`; }
function isToday(v) { const a = istParts(toMs(v)), b = istParts(Date.now()); return a.y === b.y && a.mo === b.mo && a.d === b.d; }
function istWhen(v) { const ms = toMs(v); if (!Number.isFinite(ms)) return '–'; return isToday(ms) ? istTime(ms) : `${istDay(ms)}, ${istTime(ms)}`; }
function ago(v) {
  const ms = toMs(v); if (!Number.isFinite(ms)) return '–';
  const m = Math.round((Date.now() - ms) / 60e3);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
const isMasked = (raw) => /^[0-9a-f]{32,}$/i.test(String(raw || ''));
const MASKED_HINT = 'Metabase hides the real number from this monitor. A Metabase admin can unmask it (see How it works).';
function fmtPhone(raw) {
  if (isMasked(raw)) return `#${String(raw).slice(0, 6).toLowerCase()}`;
  const s = String(raw || '').replace(/\D/g, '');
  if (s.length === 11 && s.startsWith('0')) return `${s.slice(0, 3)} ${s.slice(3, 7)} ${s.slice(7)}`;
  if (s.length === 12 && s.startsWith('91')) return `+91 ${s.slice(2, 7)} ${s.slice(7)}`;
  if (s.length === 10) return `${s.slice(0, 5)} ${s.slice(5)}`;
  return String(raw || '–');
}
const pct = (x) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? '–' : `${Math.round(Number(x))}%`);
const int = (x) => (x === null || x === undefined ? '–' : Number(x).toLocaleString('en-IN'));
function duration(sec) { if (!sec) return '0m'; const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; }

/* ---------- data loading ---------- */
async function fetchEnvelope() {
  const res = await fetch(`${SNAPSHOT_URL}?t=${Date.now()}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function boot() {
  if (new URLSearchParams(location.search).has('demo')) {
    const { demoSnapshot } = await import('./lib/demo.js');
    S.demo = true;
    S.snap = demoSnapshot();
    renderApp();
    S.timers.push(setInterval(updateFreshness, 15_000));
    return;
  }
  let env;
  try { env = await fetchEnvelope(); } catch { return renderGate({ error: 'Could not load the data file. Check your connection and reload.' }); }
  if (!env) return renderNotConnected();
  const saved = store.get(KEY_STORE);
  if (saved) {
    try {
      S.key = await importKey(saved);
      S.snap = await open(S.key, env);
      S.lastAt = env.at;
      renderApp();
      startRefresh();
      return;
    } catch {
      store.del(KEY_STORE);
      S.key = null;
    }
  }
  renderGate({ env });
}

function startRefresh() {
  S.timers.push(setInterval(tick, REFRESH_MS), setInterval(updateFreshness, 15_000));
  if (!S.visBound) {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
    S.visBound = true;
  }
}

/** Fetch the newest published snapshot: 'new' (shown), 'same', or 'locked' (passphrase rotated). Throws if offline. */
async function pullLatest() {
  const env = await fetchEnvelope();
  S.fetchError = null;
  if (!env || env.at === S.lastAt) { updateFreshness(); return 'same'; }
  try {
    S.snap = await open(S.key, env);
  } catch {
    // The passphrase was rotated: ask for the new one.
    store.del(KEY_STORE);
    S.key = null;
    stopWatch();
    S.timers.forEach(clearInterval);
    S.timers = [];
    renderGate({ env, error: 'The team passphrase has changed. Enter the new one.' });
    return 'locked';
  }
  S.lastAt = env.at;
  renderApp(true);
  return 'new';
}

async function tick() {
  if (document.hidden || S.demo || !S.key) return;
  try { await pullLatest(); } catch (e) { S.fetchError = e.message; updateFreshness(); }
}

/* ---------- Refresh pill ----------
   Click: fetch the newest published snapshot. The monitor itself runs hourly, so for truly fresh data the
   pill can also start a check: with a GitHub token connected on this device it dispatches the workflow
   straight away; without one it opens GitHub's "Run workflow" page. Either way the page then watches for
   the new snapshot (a run takes about 2 minutes) and shows it as soon as it lands. */
const GH_STORE = 'cc.gh.v1';
const REPO_SLUG = 'pawankumar-bnb/call-connectivity';
const ACTIONS_URL = `${REPO}/actions/workflows/monitor.yml`;
const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
const WATCH_MS = 6 * 60e3;
const WATCH_EVERY = 10e3;
const FRESH_MIN = 3; // a snapshot younger than this is fresh enough: no new check
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };

function pillHtml() {
  const { mode, since } = S.rf;
  const busy = mode === 'loading' || mode === 'watching';
  const label = { idle: 'Refresh', loading: 'Refreshing…', watching: `Checking… ${clock(Date.now() - since)}`, done: 'Updated' }[mode] || 'Refresh';
  const title = mode === 'watching' ? 'A fresh check is running (usually about 2 minutes). New data appears here by itself.' : 'Get the latest data';
  return `<button class="pill ${busy ? 'busy' : ''} ${mode === 'done' ? 'ok' : ''}" id="rf" type="button" aria-haspopup="dialog" aria-expanded="${S.pop ? 'true' : 'false'}" title="${esc(title)}">${icon(mode === 'done' ? 'ok' : 'refresh')}<span>${esc(label)}</span></button>${S.pop ? popHtml() : ''}`;
}

function popHtml() {
  const token = store.get(GH_STORE);
  const at = S.snap?.generatedAt;
  const next = `${pad((istParts(Date.now()).h + 1) % 24)}:00`;
  const head = (t) => `<div class="pop-head"><strong>${t}</strong><button class="pop-x" type="button" data-pop-close aria-label="Close">${icon('close', 14)}</button></div>`;
  let body = '';
  if (S.pop === 'latest') {
    body = head('You\'re seeing the latest data') +
      `<p>Last check at <b>${esc(istTime(at))} IST</b> (${esc(ago(at))}). The monitor runs every hour; the next one is around ${next} IST.</p>` +
      (token
        ? `<p>That check is only minutes old, so there is nothing newer yet.</p>
           <div class="pop-actions"><button class="btn btn-sm" type="button" data-rf="force">Run another check</button><button class="linkish" type="button" data-rf="disconnect">Disconnect GitHub</button></div>`
        : `<p>Need it fresher? Start a check now; this page picks up the result in about 2 minutes.</p>
           <div class="pop-actions"><button class="btn btn-sm btn-primary" type="button" data-rf="github">Run a check on GitHub ↗</button><button class="btn btn-sm" type="button" data-rf="connect">Run checks from here</button></div>
           <p class="small faint">On GitHub, press <b>Run workflow</b>, then the green <b>Run workflow</b> button. Needs write access to the repository.</p>`);
  } else if (S.pop === 'connect') {
    body = head('Run checks from this page') +
      `<p>Connect a GitHub token once on this device. After that, Refresh starts a fresh check by itself.</p>
       <ol class="small"><li><a href="${TOKEN_URL}" target="_blank" rel="noopener">Create a fine-grained token ↗</a>. Repository access: <i>Only select repositories</i> → <b>call-connectivity</b>. Permissions: <b>Actions → Read and write</b>.</li><li>Paste it here.</li></ol>
       <form id="gh-form" class="pop-form" autocomplete="off"><label class="sr-only" for="gh-token">GitHub token</label>
         <input class="input" id="gh-token" type="password" spellcheck="false" placeholder="github_pat_…" required>
         <div class="error" role="alert">${esc(S.rf.msg || '')}</div>
         <div class="pop-actions"><button class="btn btn-sm btn-primary" type="submit">Connect and refresh</button><button class="btn btn-sm btn-ghost" type="button" data-pop-close>Cancel</button></div></form>
       <p class="small faint">Kept in this browser only and sent only to GitHub. Lock forgets it.</p>`;
  } else if (S.pop === 'watching') {
    body = head('Fresh check running') +
      `<p>Started ${clock(Date.now() - S.rf.since)} ago. It usually takes about 2 minutes, and the dashboard updates by itself when it lands.</p>
       <div class="pop-actions"><a class="btn btn-sm" href="${REPO}/actions" target="_blank" rel="noopener">Watch it on GitHub ↗</a></div>`;
  } else if (S.pop === 'slow') {
    body = head('No new data yet') +
      `<p>Nothing new arrived within ${WATCH_MS / 60e3} minutes. GitHub may still have the run queued, or it was not started.</p>
       <div class="pop-actions"><a class="btn btn-sm" href="${REPO}/actions" target="_blank" rel="noopener">Check GitHub Actions ↗</a><button class="btn btn-sm" type="button" data-rf="retry">Try again</button></div>`;
  } else if (S.pop === 'error') {
    body = head('Couldn\'t refresh') +
      `<p>${esc(S.rf.msg)}</p><div class="pop-actions"><button class="btn btn-sm" type="button" data-rf="retry">Try again</button>${token ? '<button class="linkish" type="button" data-rf="disconnect">Disconnect GitHub</button>' : ''}</div>`;
  }
  return `<div class="pop" role="dialog" aria-label="Refresh">${body}</div>`;
}

function renderPill() {
  const slot = $('#rf-slot');
  if (!slot) return;
  slot.innerHTML = pillHtml();
  $('#rf', slot).addEventListener('click', () => onRefresh());
  slot.querySelectorAll('[data-pop-close]').forEach((el) => el.addEventListener('click', () => { S.pop = null; S.rf.msg = ''; renderPill(); $('#rf')?.focus(); }));
  slot.querySelectorAll('[data-rf]').forEach((el) => el.addEventListener('click', () => {
    const a = el.dataset.rf;
    if (a === 'github') { window.open(ACTIONS_URL, '_blank', 'noopener'); startWatch(); }
    else if (a === 'connect') { S.pop = 'connect'; renderPill(); $('#gh-token')?.focus(); }
    else if (a === 'disconnect') { store.del(GH_STORE); S.pop = 'latest'; renderPill(); }
    else if (a === 'force') { S.pop = null; startCheck(store.get(GH_STORE)); }
    else if (a === 'retry') { S.pop = null; S.rf = { mode: 'idle' }; onRefresh(); }
  }));
  $('#gh-form', slot)?.addEventListener('submit', (e) => {
    e.preventDefault();
    const token = $('#gh-token').value.trim();
    if (!token) return;
    store.set(GH_STORE, token);
    S.pop = null;
    S.rf.msg = '';
    startCheck(token);
  });
  if (!S.popBound) { // close the popover on an outside click or Escape
    // composedPath() is fixed when the click starts, so it still counts clicks on buttons the popover replaced
    document.addEventListener('click', (e) => { if (S.pop && !e.composedPath().some((el) => el.id === 'rf-slot')) { S.pop = null; renderPill(); } });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.pop) { S.pop = null; renderPill(); $('#rf')?.focus(); } });
    S.popBound = true;
  }
}

const setRf = (mode, extra = {}) => { S.rf = { mode, ...extra }; renderPill(); };
function flashDone() {
  setRf('done');
  setTimeout(() => { if (S.rf.mode === 'done') setRf('idle'); }, 2500);
}
function fail(msg, badToken = false) {
  if (badToken) { store.del(GH_STORE); S.pop = 'connect'; } else S.pop = 'error';
  setRf('idle', { msg });
}

async function onRefresh({ force = false } = {}) {
  if (S.rf.mode === 'loading') return;
  if (S.rf.mode === 'watching') { S.pop = S.pop === 'watching' ? null : 'watching'; renderPill(); return; }
  S.pop = null;
  setRf('loading');
  if (S.demo) {
    await sleep(700);
    const { demoSnapshot } = await import('./lib/demo.js');
    S.snap = demoSnapshot();
    renderApp(true);
    return flashDone();
  }
  let got;
  try { got = await pullLatest(); } catch (e) {
    S.fetchError = e.message;
    updateFreshness();
    return fail(`Couldn't load the latest data (${e.message}). Check your connection and try again.`);
  }
  if (got === 'locked') return;
  const token = store.get(GH_STORE);
  const ageMin = (Date.now() - Date.parse(S.snap.generatedAt)) / 60e3;
  if (token && (force || ageMin >= FRESH_MIN)) return startCheck(token);
  if (got === 'new') return flashDone();
  S.pop = 'latest';
  setRf('idle');
}

async function startCheck(token) {
  setRf('loading');
  try { await dispatch(token); } catch (e) { return fail(e.message, e.badToken); }
  startWatch();
}

/** Start the monitor workflow through GitHub's API with the token connected on this device. */
async function dispatch(token) {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${REPO_SLUG}/actions/workflows/monitor.yml/dispatches`, {
      method: 'POST',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    });
  } catch {
    throw new Error('Couldn\'t reach GitHub. Check your connection and try again.');
  }
  if (res.ok) return;
  const err = new Error(
    res.status === 401 ? 'GitHub rejected the token: it is wrong or has expired. Connect a new one.'
      : res.status === 403 || res.status === 404 ? 'That token can\'t run workflows in call-connectivity. It needs access to that repository with Actions: Read and write.'
        : `GitHub answered ${res.status}. Try again in a minute.`,
  );
  err.badToken = [401, 403, 404].includes(res.status);
  throw err;
}

function startWatch() {
  stopWatch();
  S.pop = null;
  setRf('watching', { since: Date.now(), baseAt: S.lastAt });
  S.watch = setInterval(async () => {
    if (Date.now() - S.rf.since > WATCH_MS) { stopWatch(); S.pop = 'slow'; setRf('idle'); return; }
    try { await pullLatest(); } catch { /* offline for a moment: keep waiting */ }
    // done once any newer snapshot is showing (this loop or the regular minute check may have fetched it)
    if (S.watch && S.lastAt !== S.rf.baseAt) { stopWatch(); flashDone(); }
  }, WATCH_EVERY);
  S.watchTick = setInterval(() => {
    if (S.rf.mode !== 'watching') return;
    const label = $('#rf span');
    if (label) label.textContent = `Checking… ${clock(Date.now() - S.rf.since)}`;
  }, 1000);
}
function stopWatch() { clearInterval(S.watch); clearInterval(S.watchTick); S.watch = S.watchTick = null; }

/* ---------- gate screens ---------- */
function renderGate({ env, error = '' }) {
  app.innerHTML = `
  <div class="gate">
    <form class="gate-card" id="unlock" autocomplete="on">
      ${LOGO}
      <h1>Caller number health</h1>
      <p>Live connectivity and spam-risk status for every Exotel caller number. Enter the team passphrase to open it.</p>
      <div class="field">
        <label for="pp">Team passphrase</label>
        <input class="input" id="pp" name="password" type="password" autocomplete="current-password" required autofocus>
      </div>
      <div class="error" id="err" role="alert">${esc(error)}</div>
      <label class="check"><input type="checkbox" id="remember" checked> Remember on this device</label>
      <button class="btn btn-primary btn-block" id="go" type="submit">Open dashboard</button>
      <div class="gate-links"><a href="?demo">See it with demo data</a><span class="faint">Passphrase: ask the sales-ops admin</span></div>
    </form>
  </div>`;
  $('#unlock').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#go'), err = $('#err');
    const remember = $('#remember').checked;
    btn.disabled = true;
    btn.textContent = 'Unlocking…';
    err.textContent = '';
    try {
      const key = await deriveKey($('#pp').value, { extractable: remember });
      const envelope = env || (await fetchEnvelope());
      const snap = await open(key, envelope);
      if (remember) store.set(KEY_STORE, await exportKey(key));
      S.key = key;
      S.snap = snap;
      S.lastAt = envelope.at;
      renderApp();
      startRefresh();
    } catch {
      err.textContent = "That passphrase didn't open the data. Check it and try again.";
      btn.disabled = false;
      btn.textContent = 'Open dashboard';
    }
  });
}

function renderNotConnected() {
  app.innerHTML = `
  <div class="gate">
    <div class="gate-card">
      ${LOGO}
      <h1>Waiting for the first data</h1>
      <p>The dashboard is live, but the monitor hasn't published a snapshot yet. A repository admin adds two secrets and data appears after the next run:</p>
      <ol>
        <li><code>METABASE_API_KEY</code> — a Metabase API key that can run SQL on the calls database</li>
        <li><code>DASHBOARD_PASSPHRASE</code> — the team passphrase people will type here</li>
      </ol>
      <a class="btn btn-primary btn-block" href="?demo">See it with demo data</a>
      <div class="gate-links"><a href="${REPO}#setup" target="_blank" rel="noopener">Setup guide</a><a href="" onclick="location.reload();return false;">Check again</a></div>
    </div>
  </div>`;
}

/* ---------- main render ---------- */
/* Numbers of the selected team, and the same status figures the poller computes, for that set. */
const teamNums = () => (S.team === 'ALL' ? S.snap.numbers : S.snap.numbers.filter((n) => teamOf(n) === S.team));
function tally(list) {
  const counts = Object.fromEntries(ORDER.map((s) => [s, 0]));
  let d = 0, rg = 0, a = 0, f = 0, nb = 0, anb = 0, fnb = 0;
  for (const n of list) {
    counts[n.status] = (counts[n.status] || 0) + 1;
    d += n.dials_today || 0; rg += n.rang_today ?? n.dials_today ?? 0; a += n.answered_today || 0; f += n.failed_today || 0;
    const w = n.dials_normal_window || 0;
    if (w && n.answer_pct_normal !== null && n.answer_pct_normal !== undefined) { nb += w; anb += w * n.answer_pct_normal; fnb += w * (n.fail_pct_normal || 0); }
  }
  return {
    counts, total: list.length, active_today: list.filter((n) => (n.dials_today || 0) > 0).length,
    answer_pct_today: rg ? (100 * a) / rg : null, fail_pct_today: d ? (100 * f) / d : null,
    answer_pct_normal: nb ? anb / nb : null, fail_pct_normal: nb ? fnb / nb : null,
  };
}
const teamsPresent = () => [...new Set(S.snap.numbers.map(teamOf))].sort((a, b) => (a === 'IS' ? -1 : b === 'IS' ? 1 : a.localeCompare(b)));

function filtered() {
  const q = S.q.trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const qHash = q.replace(/^#/, '');
  let rows = teamNums().filter((n) => {
    if (S.filter === 'PROBLEMS' && !PROBLEMS.has(n.status)) return false;
    if (S.filter === 'OUTAGE' && n.status !== 'DOWN' && n.status !== 'CONNECTIVITY') return false;
    if (!['ALL', 'PROBLEMS', 'OUTAGE'].includes(S.filter) && n.status !== S.filter) return false;
    if (!q) return true;
    if (qDigits && n.exo_phone.includes(qDigits)) return true;
    if (isMasked(n.exo_phone) && qHash.length >= 3 && n.exo_phone.toLowerCase().startsWith(qHash)) return true;
    return (n.reasons || '').toLowerCase().includes(q) || STATUS[n.status]?.label.toLowerCase().includes(q) || teamOf(n).toLowerCase() === q;
  });
  const s = S.sort;
  if (s) {
    const val = (n) => (s.key === 'number' ? n.exo_phone : s.key === 'status' ? n.status_rank : n[s.key]);
    rows = rows.slice().sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      return (va < vb ? -1 : va > vb ? 1 : 0) * s.dir;
    });
  }
  return rows;
}

function renderApp(isRefresh = false) {
  const snap = S.snap;
  const y = window.scrollY;
  const focusedSearch = document.activeElement?.id === 'q';
  const teams = teamsPresent();
  if (S.team !== 'ALL' && !teams.includes(S.team)) S.team = 'ALL';
  const all = tally(snap.numbers);
  app.innerHTML = `
  <header class="topbar"><div class="topbar-in">
    <div class="brand">${LOGO}<div><h1>Caller number health</h1>
      <div class="sub">${teams.map(teamLabel).join(' + ')} · ${int(all.total)} numbers · ${int(all.active_today)} dialled today</div></div></div>
    <div class="top-actions">
      ${S.demo ? '<span class="demo-flag">Demo data</span>' : ''}
      <span class="fresh" id="fresh"></span>
      ${S.demo ? `<a class="btn btn-sm" href="./">Exit demo</a>` : `<button class="btn btn-ghost btn-sm" id="lock" title="Forget the passphrase (and any GitHub token) on this device">${icon('lock')} Lock</button>`}
      <span class="rf-slot" id="rf-slot"></span>
    </div>
  </div></header>
  <main class="wrap">
    <div class="banners" id="banners">${bannersHtml()}</div>
    <section>
      <div class="section-head"><h2>Numbers to refresh, by team</h2><span class="note">Spam-risk numbers should be rested or replaced. Down and connectivity problems go to the provider.</span></div>
      <div class="teams">${teams.map(teamCardHtml).join('')}</div>
    </section>
    <section aria-label="Summary">
      <div class="section-head"><h2>Status</h2>${teams.length > 1 ? teamSwitchHtml(teams) : ''}</div>
      <div class="kpis">${kpisHtml()}</div>
    </section>
    <section>
      <div class="section-head"><h2>IS team calls together, today</h2><span class="note">Exotel numbers · 15-minute buckets, IST</span>
        <div class="legend" style="margin-left:auto"><span><i class="sw" style="border-color:var(--series-today)"></i>Today</span><span><i class="sw dash" style="border-color:var(--series-week)"></i>Same day last week</span></div>
      </div>
      <div class="charts" id="charts"></div>
    </section>
    <section>
      <div class="section-head" id="numbers"><h2>Numbers${S.team === 'ALL' ? '' : ` · ${esc(teamLabel(S.team))}`}</h2><span class="note">Worst first. Click a number for details and what to do.</span></div>
      <div class="card">
        <div class="toolbar">
          <div class="chips" role="group" aria-label="Filter by status">${chipsHtml()}</div>
          <label class="search">${icon('search')}<span class="sr-only">Search</span><input id="q" type="search" placeholder="Search number or reason" value="${esc(S.q)}" autocomplete="off"></label>
        </div>
        <div class="tbl-wrap" id="table">${tableHtml()}</div>
      </div>
    </section>
    <section>
      <div class="section-head"><h2>Recent changes${S.team === 'ALL' ? '' : ` · ${esc(teamLabel(S.team))}`}</h2><span class="note">Status changes over the last 7 days, newest first</span></div>
      <div class="card">${eventsHtml()}</div>
    </section>
    <section>${howHtml()}</section>
    <footer>
      <span>Source: Metabase · IS: exotel_legs_details (customer leg) · AI: ai_call_details</span>
      <span>Snapshot ${esc(istWhen(snap.generatedAt))} IST · refreshed hourly by GitHub Actions</span>
      <a href="${REPO}" target="_blank" rel="noopener">How it works &amp; code</a>
    </footer>
  </main>
  <div id="drawer-root"></div>`;

  renderCharts();
  updateFreshness();
  renderPill();
  bind();
  if (S.open) openDrawer(S.open, { restoreFocus: false });
  if (isRefresh) window.scrollTo(0, y);
  if (focusedSearch) { const q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}

function bannersHtml() {
  const out = [];
  const snap = S.snap;
  if (snap.error) {
    out.push(banner('serious', 'alert', `The monitor can't reach Metabase (since ${istWhen(snap.error.since)} IST)`, `What you see is from ${istWhen(snap.generatedAt)} IST. Usually an expired API key or Metabase being down; see the latest run in the repository's Actions tab.`));
  }
  const mins = (Date.now() - Date.parse(snap.checkedAt || snap.generatedAt)) / 60e3;
  if (!S.demo && mins > STALE_MIN) {
    out.push(banner('warning', 'alert', `This data is ${Math.round(mins)} minutes old`, 'The monitor runs every hour, started from a Mac (when it is awake) and by GitHub\'s own schedule. If this lasts, check that the Mac is on and the repository\'s Actions tab.'));
  }
  for (const b of snap.banners || []) out.push(banner(b.level, b.level === 'critical' ? 'down' : 'alert', b.title, b.detail));
  return out.join('');
}
const banner = (level, ic, title, detail) => `<div class="banner ${level}" role="status">${icon(ic, 18)}<div><strong>${esc(title)}</strong><p>${esc(detail)}</p></div></div>`;

function teamSwitchHtml(teams) {
  const btn = (t, label, n) => `<button class="seg-btn" data-team="${t}" aria-pressed="${S.team === t}">${esc(label)} <b>${n}</b></button>`;
  return `<div class="seg" role="group" aria-label="Team">${btn('ALL', 'All teams', S.snap.numbers.length)}${teams.map((t) => btn(t, teamLabel(t), S.snap.numbers.filter((n) => teamOf(n) === t).length)).join('')}</div>`;
}

function teamCardHtml(t) {
  const list = S.snap.numbers.filter((n) => teamOf(n) === t);
  const s = tally(list);
  const c = s.counts;
  const sources = [...new Set(list.map((n) => n.source).filter(Boolean))].join(' + ');
  const refresh = c.SPAM_RISK, provider = c.DOWN + c.CONNECTIVITY;
  const line = (st, n, label, sub) => {
    const tone = st === 'OUTAGE' ? (c.DOWN ? 'DOWN' : 'CONNECTIVITY') : st;
    return `<button class="team-line" data-team="${t}" data-filter="${st}" data-go="numbers" ${n ? '' : 'disabled'}>
      <span class="badge" data-s="${tone}">${icon(STATUS[tone].icon, 13)}${n}</span><span>${label}</span><span class="faint">${sub}</span></button>`;
  };
  return `<div class="card team-card">
    <div class="team-head"><h3>${esc(teamLabel(t))}</h3><span class="faint">${esc(sources || TEAMS[t]?.long || '')} · ${int(s.total)} numbers · ${int(s.active_today)} dialled today</span></div>
    <button class="team-big ${refresh ? 'hot' : 'zero'}" data-s="SPAM_RISK" data-team="${t}" data-filter="SPAM_RISK" data-go="numbers" ${refresh ? '' : 'disabled'}>
      <span class="kpi-value">${refresh}</span><span><b>${refresh === 1 ? 'number' : 'numbers'} to refresh now</b><br><span class="faint">spam risk: customers stopped answering</span></span></button>
    <div class="team-lines">
      ${line('OUTAGE', provider, 'Raise with the provider', 'down or connectivity')}
      ${line('WATCH', c.WATCH, 'Watch', 'may need a refresh soon')}
      ${line('HEALTHY', c.HEALTHY, 'Healthy', `+ ${c.LOW_VOLUME + c.IDLE} with too few calls today to judge`)}
    </div>
    <div class="team-foot">Answer rate today <b>${pct(s.answer_pct_today)}</b> <span class="faint">normal ${pct(s.answer_pct_normal)}</span> · failing <b>${pct(s.fail_pct_today)}</b> <span class="faint">normal ${pct(s.fail_pct_normal)}</span></div>
  </div>`;
}

function kpisHtml() {
  const s = tally(teamNums());
  const c = s.counts || {};
  const tile = (st, foot) => {
    const n = c[st] || 0;
    const hot = n > 0 && (PROBLEMS.has(st) || st === 'WATCH');
    return `<button class="kpi ${hot ? 'hot' : ''} ${n === 0 ? 'zero' : ''}" data-s="${st}" data-filter="${st}" aria-pressed="${S.filter === st}">
      <span class="kpi-label"><span class="ic">${icon(STATUS[st].icon)}</span>${STATUS[st].label}</span>
      <span class="kpi-value">${n}</span><span class="kpi-foot">${foot}</span></button>`;
  };
  const ansDelta = s.answer_pct_today !== null && s.answer_pct_normal !== null ? s.answer_pct_today - s.answer_pct_normal : null;
  const failDelta = s.fail_pct_today !== null && s.fail_pct_normal !== null ? s.fail_pct_today - s.fail_pct_normal : null;
  const delta = (d, goodUp) => {
    if (d === null || Math.abs(d) < 1) return 'in line with normal';
    const good = goodUp ? d > 0 : d < 0;
    return `<span class="${good ? 'delta-up' : 'delta-down'}">${d > 0 ? '▲' : '▼'} ${Math.abs(Math.round(d))} pts</span> vs normal`;
  };
  return [
    tile('DOWN', 'calls not getting through'),
    tile('CONNECTIVITY', 'failing far above normal'),
    tile('SPAM_RISK', 'customers stopped answering'),
    tile('WATCH', 'early warning'),
    tile('HEALTHY', `+ ${c.LOW_VOLUME || 0} low volume`),
    tile('IDLE', 'not dialled today'),
    `<div class="kpi"><span class="kpi-label">Answer rate today</span><span class="kpi-value">${pct(s.answer_pct_today)}</span><span class="kpi-foot">${delta(ansDelta, true)} (${pct(s.answer_pct_normal)})</span></div>`,
    `<div class="kpi"><span class="kpi-label">Calls failing today</span><span class="kpi-value">${pct(s.fail_pct_today)}</span><span class="kpi-foot">${delta(failDelta, false)} (${pct(s.fail_pct_normal)})</span></div>`,
  ].join('');
}

function chipsHtml() {
  const list = teamNums();
  const c = tally(list).counts;
  const problems = [...PROBLEMS].reduce((a, s) => a + (c[s] || 0), 0);
  const chip = (key, label, n) => `<button class="chip" data-filter="${key}" aria-pressed="${S.filter === key}">${label} <b>${n}</b></button>`;
  return [
    chip('ALL', 'All', list.length),
    chip('PROBLEMS', 'Needs action', problems),
    ...ORDER.map((st) => chip(st, STATUS[st].label, c[st] || 0)),
  ].join('');
}

const badge = (st) => `<span class="badge" data-s="${st}">${icon(STATUS[st]?.icon || 'info', 13)}${esc(STATUS[st]?.label || st)}</span>`;

function vsCell(cur, ref, refLabel, worse) {
  if (cur === null || cur === undefined) return `<span class="faint">–</span>`;
  return `<span class="vs"><span class="n ${worse ? 'bad' : ''}">${pct(cur)}</span> <span class="of">${refLabel} ${pct(ref)}</span></span>`;
}

function tableHtml() {
  const rows = filtered();
  if (!rows.length) return `<div class="empty">No numbers match this filter.</div>`;
  const cols = [
    ['number', 'Number'], ['status', 'Status'], [null, 'Why'], ['dials_today', 'Calls today', 'num'],
    ['answer_pct_today', 'Answered today'], ['fail_pct_today', 'Failed today'], ['answer_pct_3d', 'Answered, 3 days'],
    ['answer_pct_7d', 'Answered, 7 days'], [null, '14 days'],
  ];
  const head = cols.map(([k, label, cls]) => {
    if (!k) return `<th scope="col">${label}</th>`;
    const on = S.sort?.key === k;
    const ariaSort = on ? (S.sort.dir > 0 ? 'ascending' : 'descending') : 'none';
    return `<th scope="col" class="${cls || ''}" aria-sort="${ariaSort}"><button data-sort="${k}">${label}<span class="arrow">${on ? (S.sort.dir > 0 ? '▲' : '▼') : '↕'}</span></button></th>`;
  }).join('');
  const body = rows.slice(0, S.limit).map((n) => {
    const enough = (n.rang_today ?? n.dials_today ?? 0) >= 12;
    const ansBad = enough && n.answer_pct_today !== null && n.answer_pct_normal && n.answer_pct_today <= 0.7 * n.answer_pct_normal;
    const failBad = (n.dials_today || 0) >= 15 && n.fail_pct_today !== null && n.fail_pct_today >= (n.fail_pct_normal || 0) + 10;
    const d3Bad = n.answer_pct_3d !== null && n.answer_pct_days4_28 && n.answer_pct_3d <= 0.75 * n.answer_pct_days4_28 && (n.rang_3d ?? n.dials_3d ?? 0) >= 30;
    const d7Bad = n.answer_pct_7d !== null && n.answer_pct_fleet_7d && n.answer_pct_7d <= 0.65 * n.answer_pct_fleet_7d && (n.rang_7d ?? n.dials_7d ?? 0) >= 50;
    const last = n.last_dial ? `last call ${isToday(n.last_dial) ? istTime(n.last_dial) : ago(n.last_dial)}` : '';
    const why = n.reasons ? esc(n.reasons) : `<span class="faint">${n.status === 'IDLE' ? 'No calls today' : n.status === 'LOW_VOLUME' ? 'Too few calls today to judge' : 'Nothing unusual'}</span>`;
    return `<tr data-num="${esc(n.exo_phone)}" tabindex="0" aria-label="${esc(fmtPhone(n.exo_phone))}, ${esc(STATUS[n.status]?.label)}">
      <td class="c-number"><div class="cell-number"${isMasked(n.exo_phone) ? ` title="${esc(MASKED_HINT)}"` : ''}>${esc(fmtPhone(n.exo_phone))}${S.team === 'ALL' ? ` <span class="team-tag">${esc(teamOf(n))}</span>` : ''}</div><div class="cell-sub">${esc(last)}</div></td>
      <td class="c-status">${badge(n.status)}</td>
      <td class="c-why"><div class="why">${why}</div></td>
      <td class="num c-metric" data-label="Calls today">${int(n.dials_today)}</td>
      <td class="c-metric" data-label="Answered today">${vsCell(n.answer_pct_today, n.answer_pct_normal, 'normal', ansBad)}</td>
      <td class="c-metric" data-label="Failed today">${vsCell(n.fail_pct_today, n.fail_pct_normal, 'normal', failBad)}</td>
      <td class="c-metric" data-label="3 days">${vsCell(n.answer_pct_3d, n.answer_pct_days4_28, 'was', d3Bad)}</td>
      <td class="c-metric" data-label="7 days">${vsCell(n.answer_pct_7d, n.answer_pct_fleet_7d, 'team', d7Bad)}</td>
      <td class="c-trend">${spark(n)}</td>
    </tr>`;
  }).join('');
  const more = rows.length > S.limit
    ? `<div class="more"><button class="btn btn-sm" id="show-more">Show all ${rows.length}</button></div>` : '';
  return `<table><caption class="sr-only">Caller numbers with status and answer / failure rates</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

/* 14 thin bars of daily answer rate; today's bar is darker. Hover shows the day. */
function spark(n) {
  const t = n.trend || [];
  if (!t.length) return '';
  const W = 5, G = 3, H = 26;
  const rates = t.map(([d, a, , rg = d]) => (rg >= 5 ? a / rg : null));
  const max = Math.max(0.5, ...rates.filter((r) => r !== null));
  const bars = t.map(([d, a, f], i) => {
    const r = rates[i];
    const h = r === null ? 2 : Math.max(2, (r / max) * (H - 2));
    const fill = r === null ? 'var(--border-strong)' : i === t.length - 1 ? 'var(--spark-now)' : 'var(--spark)';
    return `<rect x="${i * (W + G)}" y="${H - h}" width="${W}" height="${h}" rx="1.5" fill="${fill}" data-i="${i}" data-d="${d}" data-a="${a}" data-f="${f}" data-r="${t[i][3] ?? d}"/>`;
  }).join('');
  return `<svg class="spark" width="${t.length * (W + G) - G}" height="${H}" viewBox="0 0 ${t.length * (W + G) - G} ${H}" role="img" aria-label="Daily answer rate, last 14 days">${bars}</svg>`;
}
function dayLabel(i, len) {
  const ms = Date.now() - (len - 1 - i) * 864e5;
  return i === len - 1 ? 'Today' : istDay(ms);
}

function eventsHtml() {
  const teamBy = new Map(S.snap.numbers.map((n) => [n.exo_phone, teamOf(n)]));
  const ev = (S.snap.events || []).filter((e) => S.team === 'ALL' || (e.team || teamBy.get(e.num) || 'IS') === S.team).slice(0, 120);
  if (!ev.length) return `<div class="empty">No status changes yet. Changes appear here as the monitor sees them.</div>`;
  return `<ul class="events">${ev.map((e) => `
    <li><span class="t">${esc(istWhen(e.at))}</span>
      <button class="btn-ghost cell-number" data-open="${esc(e.num)}" style="border:0;background:none;padding:0;text-align:left">${esc(fmtPhone(e.num))}${S.team === 'ALL' ? ` <span class="team-tag">${esc(e.team || teamBy.get(e.num) || 'IS')}</span>` : ''}</button>
      <span>${e.from ? badge(e.from) : '<span class="faint">new</span>'}<span class="arrow">→</span>${badge(e.to)}</span>
      <span class="r" title="${esc(e.reasons)}">${esc(e.reasons)}</span></li>`).join('')}</ul>`;
}

function howHtml() {
  const def = (st, text) => `<div>${badge(st)}</div><div>${text}</div>`;
  return `<details class="card how"><summary>How each status is decided</summary><div class="how-body">
    <p><b>IS team</b> numbers are judged on the <b>customer leg</b> of their Exotel calls (the leg where the customer sees our ExoPhone). <b>AI calling</b> numbers are judged on the AI agents' outbound calls (ai_call_details), with the provider's result codes mapped to the same outcomes. Calls cancelled before the customer answered are left out.</p>
    <p>Two rates, kept apart: the <b>failure rate</b> (calls the network could not deliver, out of all calls) for connectivity, and the <b>answer rate</b> (answered, out of calls that actually rang) for spam. Each is compared with <b>that number's own normal</b> and with <b>the rest of its team</b>, and only flagged when the gap is too big to be chance.</p>
    <div class="status-defs">
      ${def('DOWN', '8 or more failed calls in a row to at least 5 different customers in the last 30 minutes, or 80% of the last hour\'s calls failed. The number is not getting through. Move agents off it now.')}
      ${def('CONNECTIVITY', 'Failures today at least double the number\'s normal, many calls rejected by the network instantly (under 5 seconds), or half its calls failing all week while the rest of the team is fine. Typical of a carrier routing problem, a provisioning error, or an operator restricting the number.')}
      ${def('SPAM_RISK', 'Customers answer this number clearly less than before: last 3 days or last 7 days at 75% or less of its earlier rate, today at 60% or less of its normal, a 7-day rate at 65% or less of the rest of its team, 15 calls in a row that rang with no answer, or a jump in rejected (busy) calls. This is the pattern a spam label on Truecaller or the phone\'s own spam filter produces. These numbers are the ones to refresh.')}
      ${def('WATCH', 'A milder version of any of the above. Nothing to do yet; it turns red if it gets worse.')}
      ${def('HEALTHY', 'Enough calls today and nothing unusual.')}
      ${def('LOW_VOLUME', 'Fewer than 15 calls today: too few to judge today\'s rates (3- and 7-day checks still apply).')}
      ${def('IDLE', 'Not dialled today. Spam checks from the last few days still apply.')}
    </div>
    <h4>What this cannot see</h4>
    <p>No public service tells a business whether its own numbers are labelled spam. This dashboard infers it from customer behaviour, which is what a label changes. To confirm, call a phone that has Truecaller from the number and look at the caller-ID screen.</p>
    <h4>All numbers failing at once?</h4>
    <p>That shows as a red banner at the top (IS team numbers). It points to Exotel or a carrier rather than individual numbers, so raise it with Exotel straight away.</p>
    <h4>Numbers shown as #a1b2c3</h4>
    <p>Metabase hides the real caller number from the monitor's API key and returns a code instead; the dashboard shows its first six characters. A Metabase admin can unmask <code>exotel_legs_details.exo_phone</code> and <code>ai_call_details.caller_no</code> for the key's group, and real numbers appear on the next run. They stay inside the encrypted snapshot.</p>
  </div></details>`;
}

/* ---------- freshness ---------- */
function updateFreshness() {
  const el = $('#fresh');
  if (!el || !S.snap) return;
  const at = S.snap.checkedAt || S.snap.generatedAt;
  const mins = (Date.now() - Date.parse(at)) / 60e3;
  const cls = S.snap.error || S.fetchError ? 'err' : mins > STALE_MIN && !S.demo ? 'stale' : '';
  el.innerHTML = `<span class="pulse ${cls}" aria-hidden="true"></span><span>Updated ${esc(ago(S.snap.generatedAt))}</span><span class="txt-long faint">· calls up to ${esc(istTime(S.snap.dataAsOf))} IST</span>`;
  el.title = `Snapshot made ${istWhen(S.snap.generatedAt)} IST. This page checks for a newer one every minute.${S.fetchError ? ` Last check failed: ${S.fetchError}` : ''}`;
}

/* ---------- fleet charts ---------- */
function renderCharts() {
  const host = $('#charts');
  if (!host) return;
  const all = S.snap.timeline || [];
  const today = all.filter((r) => isToday(istStrToMs(r.bucket)));
  if (!today.length) {
    host.innerHTML = `<div class="card chart" style="grid-column:1/-1"><div class="empty">No calls yet today.</div></div>`;
    return;
  }
  const specs = [
    { id: 'c-dials', title: 'Calls placed', unit: 'calls', cur: (r) => r.dials, week: (r) => r.dials_week_ago, fmt: (v) => int(Math.round(v)), rate: false },
    { id: 'c-ans', title: 'Answer rate', cur: (r) => ratio(r.answered, r.dials), week: (r) => ratio(r.answered_week_ago, r.dials_week_ago), fmt: (v) => `${Math.round(v * 100)}%`, rate: true },
    { id: 'c-fail', title: 'Failure rate', cur: (r) => ratio(r.failed, r.dials), week: (r) => ratio(r.failed_week_ago, r.dials_week_ago), fmt: (v) => `${Math.round(v * 100)}%`, rate: true },
  ];
  host.innerHTML = specs.map((s) => `<div class="card chart" id="${s.id}"><h3>${s.title}</h3><div class="now"></div><div class="plot"></div></div>`).join('');
  for (const s of specs) lineChart($(`#${s.id}`), today, s);
}
const ratio = (a, d) => (d >= 8 ? a / d : null);

function lineChart(card, rows, spec) {
  const plot = $('.plot', card);
  const W = Math.max(240, plot.clientWidth || card.clientWidth - 28);
  const H = 150, m = { l: 36, r: 10, t: 10, b: 22 };
  const pts = rows.map((r) => ({ t: istStrToMs(r.bucket), cur: spec.cur(r), week: spec.week(r), r }));
  const p0 = istParts(pts[0].t);
  const dayStart = Date.UTC(p0.y, p0.mo, p0.d) - IST;
  const x0 = Math.min(dayStart + 9 * 3600e3, pts[0].t);
  const x1 = Math.max(dayStart + 21 * 3600e3, pts[pts.length - 1].t + 900e3);
  const vals = pts.flatMap((p) => [p.cur, p.week]).filter((v) => v !== null && Number.isFinite(v));
  const rawMax = Math.max(...vals, spec.rate ? 0.2 : 10);
  const yMax = spec.rate ? Math.min(1, Math.ceil(rawMax * 10) / 10) : niceCeil(rawMax);
  const X = (t) => m.l + ((t + 450e3 - x0) / (x1 - x0)) * (W - m.l - m.r); // plot at bucket centre
  const Y = (v) => m.t + (1 - v / yMax) * (H - m.t - m.b);

  const path = (key) => {
    let d = '', prevT = null;
    for (const p of pts) {
      const v = p[key];
      if (v === null || !Number.isFinite(v)) { prevT = null; continue; }
      d += `${prevT === null || p.t - prevT > 1800e3 ? 'M' : 'L'}${X(p.t).toFixed(1)},${Y(v).toFixed(1)}`;
      prevT = p.t;
    }
    return d;
  };
  const ticksY = [0, yMax / 2, yMax];
  const grid = ticksY.map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 6}" y="${Y(v) + 3.5}" text-anchor="end">${spec.fmt(v)}</text>`).join('');
  const ticksX = [];
  for (let h = 10; h <= 20; h += 2) {
    const t = dayStart + h * 3600e3;
    if (t >= x0 && t <= x1) ticksX.push(`<text x="${X(t - 450e3)}" y="${H - 6}" text-anchor="middle">${pad(h)}:00</text>`);
  }
  plot.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(spec.title)} today versus the same day last week">
    <g class="axis">${grid}${ticksX.join('')}</g>
    <path d="${path('week')}" fill="none" stroke="var(--series-week)" stroke-width="2" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${path('cur')}" fill="none" stroke="var(--series-today)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <g class="hover" visibility="hidden"><line class="cross" y1="${m.t}" y2="${H - m.b}"/>
      <circle class="d-week" r="4" fill="var(--series-week)" stroke="var(--surface)" stroke-width="2"/>
      <circle class="d-cur" r="4" fill="var(--series-today)" stroke="var(--surface)" stroke-width="2"/></g>
    <rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>
  </svg>`;

  // Direct label: the latest half hour against last week.
  const recent = pts.slice(-2);
  const sumOf = (f) => recent.reduce((s, p) => s + (f(p.r) || 0), 0);
  let nowTxt;
  if (spec.rate) {
    const num = spec.id === 'c-ans' ? 'answered' : 'failed';
    const c = ratio(sumOf((r) => r[num]), sumOf((r) => r.dials));
    const w = ratio(sumOf((r) => r[`${num}_week_ago`]), sumOf((r) => r.dials_week_ago));
    nowTxt = `Last 30 min: <b>${c === null ? '–' : spec.fmt(c)}</b> · last week ${w === null ? '–' : spec.fmt(w)}`;
  } else {
    nowTxt = `Today so far: <b>${int(rows.reduce((s, r) => s + r.dials, 0))}</b> · last week by now ${int(rows.reduce((s, r) => s + r.dials_week_ago, 0))}`;
  }
  $('.now', card).innerHTML = nowTxt;

  const svg = $('svg', plot), hover = $('.hover', svg), hit = $('.hit', svg);
  const move = (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let best = null, bd = Infinity;
    for (const p of pts) { const d = Math.abs(X(p.t) - px); if (d < bd) { bd = d; best = p; } }
    if (!best) return;
    hover.setAttribute('visibility', 'visible');
    const cx = X(best.t);
    $('.cross', hover).setAttribute('x1', cx);
    $('.cross', hover).setAttribute('x2', cx);
    for (const [cls, key] of [['.d-cur', 'cur'], ['.d-week', 'week']]) {
      const c = $(cls, hover), v = best[key];
      if (v === null || !Number.isFinite(v)) c.setAttribute('visibility', 'hidden');
      else { c.setAttribute('visibility', 'visible'); c.setAttribute('cx', cx); c.setAttribute('cy', Y(v)); }
    }
    const sub = spec.rate ? (k) => ` <span style="opacity:.7">of ${int(k === 'cur' ? best.r.dials : best.r.dials_week_ago)}</span>` : () => '';
    showTip(`<b>${istTime(best.t)}–${istTime(best.t + 900e3)}</b>
      <div class="row"><i class="dot" style="background:var(--series-today)"></i>Today ${best.cur === null ? '–' : spec.fmt(best.cur)}${sub('cur')}</div>
      <div class="row"><i class="dot" style="background:var(--series-week)"></i>Last week ${best.week === null ? '–' : spec.fmt(best.week)}${sub('week')}</div>`, ev.clientX, ev.clientY);
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { hover.setAttribute('visibility', 'hidden'); hideTip(); });
}
function niceCeil(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= v) return k * p;
  return 10 * p;
}

/* ---------- drawer ---------- */
const TODO = {
  DOWN: [
    'Move agents off this number now: switch the caller ID / ExoPhone for their campaigns.',
    'Place a test call from it to a team phone to confirm.',
    'Raise a ticket with Exotel support with the number and when failures started (use "Copy summary").',
    'If several numbers are down together, treat it as an Exotel or carrier incident.',
  ],
  CONNECTIVITY: [
    'Place a test call. Instant rejection usually means the carrier or an operator is blocking the number.',
    'Operators can bar outgoing calls from numbers that draw spam complaints; ask Exotel whether this number is restricted.',
    'Rest the number until failures are back to normal.',
  ],
  SPAM_RISK: [
    'Confirm: call a phone that has Truecaller from this number and look at the caller-ID screen.',
    'If it shows spam or a bad label: stop using the number for 2–4 weeks, or ask Exotel to replace it.',
    'Ask Exotel about Truecaller Verified Business Caller ID, which shows your brand name and gives a route to dispute spam reports.',
    'Check how often the same leads are being called and at what hours; repeated calls drive spam reports.',
  ],
  WATCH: ['Nothing to do yet. Look again later today; it turns red if it gets worse.'],
  HEALTHY: ['Nothing to do.'],
  LOW_VOLUME: ['Too few calls today to judge. The 3- and 7-day checks still apply.'],
  IDLE: ['Not dialled today. If it was taken out of rotation on purpose, nothing to do.'],
};

function openDrawer(num, { restoreFocus = true } = {}) {
  const n = S.snap.numbers.find((x) => x.exo_phone === num);
  if (!n) { S.open = null; return; }
  const opener = restoreFocus ? document.activeElement : null;
  S.open = num;
  const reasons = n.reasons ? n.reasons.split(' · ') : [];
  const stat = (k, v, small = '') => `<div class="stat"><div class="k">${k}</div><div class="v">${v}${small ? `<small>${small}</small>` : ''}</div></div>`;
  const root = $('#drawer-root');
  root.innerHTML = `
    <div class="scrim" data-close></div>
    <aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="dr-title">
      <div class="drawer-head">
        <div style="flex:1;min-width:0">
          <h2 id="dr-title"${isMasked(n.exo_phone) ? ` title="${esc(MASKED_HINT)}"` : ''}>${esc(fmtPhone(n.exo_phone))}</h2>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${badge(n.status)}<span class="team-tag">${esc(teamLabel(teamOf(n)))}${n.source ? ` · ${esc(n.source)}` : ''}</span>
            <span class="muted" style="font-size:12.5px">Last call ${esc(istWhen(n.last_dial))} · last answered ${esc(istWhen(n.last_answer))}</span></div>
        </div>
        <button class="btn btn-sm" id="copy">${icon('copy')} Copy summary</button>
        <button class="btn btn-ghost btn-sm" data-close aria-label="Close">${icon('close', 16)}</button>
      </div>
      <div class="drawer-body">
        <div><h3>Why</h3>${reasons.length ? `<ul class="reason-list">${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : `<p class="muted" style="margin:0">Nothing unusual.</p>`}</div>
        <div><h3>What to do</h3><ol class="todo">${(TODO[n.status] || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ol></div>
        <div><h3>Today</h3><div class="stat-grid">
          ${stat('Calls (not cancelled)', int(n.dials_today), `${int(n.canceled_today)} cancelled`)}
          ${stat('Answered', pct(n.answer_pct_today), `normal ${pct(n.answer_pct_normal)}`)}
          ${stat('Failed', pct(n.fail_pct_today), `normal ${pct(n.fail_pct_normal)}`)}
          ${stat('Rejected instantly', int(n.fast_failed_today), 'failed in < 5 s')}
          ${stat('Busy / declined', pct(n.busy_pct_today), `${int(n.busy_today)} ${n.busy_today === 1 ? 'call' : 'calls'}`)}
          ${stat('Hung up within 10 s', int(n.short_answered_today), `of ${int(n.answered_today)} answered`)}
          ${stat('Last hour', `${int(n.failed_hour)} failed`, `of ${int(n.dials_hour)} calls`)}
          ${stat('Talk time', duration(n.talk_seconds_today))}
        </div></div>
        <div><h3>Longer view</h3><div class="stat-grid">
          ${stat('Answered, last 3 days', pct(n.answer_pct_3d), `days 4–28: ${pct(n.answer_pct_days4_28)}`)}
          ${stat('Answered, last 7 days', pct(n.answer_pct_7d), n.answer_pct_days8_28 !== null && n.answer_pct_days8_28 !== undefined ? `days 8–28: ${pct(n.answer_pct_days8_28)} · team ${pct(n.answer_pct_fleet_7d)}` : `rest of team ${pct(n.answer_pct_fleet_7d)}`)}
          ${n.fail_pct_7d !== null && n.fail_pct_7d !== undefined ? stat('Failed, last 7 days', pct(n.fail_pct_7d), `rest of team ${pct(n.fail_pct_fleet_7d)}`) : ''}
          ${stat('Failed in a row', int(n.fail_streak), `${int(n.streak_callees)} customers`)}
          ${stat('Rang unanswered in a row', int(n.rang_streak))}
        </div></div>
        <div><h3>Answer rate by day</h3><div id="dr-ans"></div></div>
        <div><h3>Failure rate by day</h3><div id="dr-fail"></div></div>
        <dl class="kv">
          <dt>"Normal" means</dt><dd>${n.own_normal ? 'this number, same hours, previous 7 days' : `the ${esc(teamLabel(teamOf(n)))} as a whole (this number has too little history)`}</dd>
          <dt>Calls in windows</dt><dd>${int(n.dials_3d)} last 3 days · ${int(n.dials_7d)} last 7 days${n.rang_7d !== undefined ? ` (${int(n.rang_7d)} rang)` : ''}</dd>
          ${n.z_today !== null || n.z_3d !== null ? `<dt>Significance (z)</dt><dd>today ${n.z_today ?? '–'} · failures ${n.z_fail ?? '–'} · 3-day ${n.z_3d ?? '–'}${n.z_7d !== undefined ? ` · 7-day ${n.z_7d ?? '–'}` : ''} · vs team ${n.z_fleet ?? '–'}</dd>` : ''}
        </dl>
      </div>
    </aside>`;
  dayBars($('#dr-ans'), n.trend || [], (d, a, f, rg = d) => (rg >= 5 ? a / rg : null), 'var(--series-today)', 'answered');
  dayBars($('#dr-fail'), n.trend || [], (d, a, f) => (d >= 5 ? f / d : null), 'var(--series-fail)', 'failed');

  const close = () => { S.open = null; root.innerHTML = ''; hideTip(); document.removeEventListener('keydown', onKey); opener?.focus?.(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  root.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', close));
  $('#copy', root).addEventListener('click', async (e) => {
    const text = [
      `Caller number ${fmtPhone(n.exo_phone)} (${teamLabel(teamOf(n))}): ${STATUS[n.status].label}`,
      reasons.length ? `Why: ${reasons.join('; ')}` : null,
      `Today: ${n.dials_today} calls, ${pct(n.answer_pct_today)} answered (normal ${pct(n.answer_pct_normal)}), ${pct(n.fail_pct_today)} failed (normal ${pct(n.fail_pct_normal)}), ${n.fast_failed_today} rejected within 5 s`,
      `Last call ${istWhen(n.last_dial)} IST, last answered ${istWhen(n.last_answer)} IST`,
      `Snapshot ${istWhen(S.snap.generatedAt)} IST`,
    ].filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(text); e.currentTarget.innerHTML = `${icon('ok')} Copied`; } catch { e.currentTarget.textContent = 'Copy failed'; }
  });
  if (restoreFocus) $('[data-close][aria-label]', root).focus();
}

function dayBars(host, trend, rateOf, color, word) {
  if (!trend.length) { host.innerHTML = '<p class="muted">No history.</p>'; return; }
  const W = Math.max(280, host.clientWidth || 480), H = 112, m = { l: 34, r: 4, t: 8, b: 22 };
  const rates = trend.map(([d, a, f, rg]) => rateOf(d, a, f, rg ?? d));
  const max = Math.min(1, Math.max(0.2, Math.ceil(Math.max(0, ...rates.filter((r) => r !== null)) * 10) / 10));
  const bw = (W - m.l - m.r) / trend.length;
  const Y = (v) => m.t + (1 - v / max) * (H - m.t - m.b);
  const grid = [0, max / 2, max].map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 6}" y="${Y(v) + 3.5}" text-anchor="end">${Math.round(v * 100)}%</text>`).join('');
  const bars = trend.map(([d, a, f], i) => {
    const r = rates[i];
    const x = m.l + i * bw + 2, w = Math.max(3, bw - 4);
    const label = i % 2 === (trend.length - 1) % 2 ? `<text class="xl" x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${i === trend.length - 1 ? 'Today' : istDay(Date.now() - (trend.length - 1 - i) * 864e5).split(' ')[0]}</text>` : '';
    if (r === null) return `<rect x="${x}" y="${Y(0) - 2}" width="${w}" height="2" fill="var(--border-strong)"/>${label}<rect x="${m.l + i * bw}" y="0" width="${bw}" height="${H}" fill="transparent" data-i="${i}"/>`;
    const h = Math.max(2, Y(0) - Y(r)), rr = Math.min(4, w / 2, h);
    // rounded top, square at the baseline
    const dPath = `M${x},${Y(0)}V${Y(0) - h + rr}Q${x},${Y(0) - h} ${x + rr},${Y(0) - h}H${x + w - rr}Q${x + w},${Y(0) - h} ${x + w},${Y(0) - h + rr}V${Y(0)}Z`;
    return `<path d="${dPath}" fill="${color}" opacity="${i === trend.length - 1 ? 1 : 0.8}"/>${label}<rect x="${m.l + i * bw}" y="0" width="${bw}" height="${H}" fill="transparent" data-i="${i}"/>`;
  }).join('');
  host.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily ${word} rate, last 14 days"><g class="axis">${grid}</g>${bars}</svg>`;
  host.querySelectorAll('rect[data-i]').forEach((el) => {
    const i = Number(el.dataset.i);
    const [d, a, f, rg = d] = trend[i];
    const show = (ev) => showTip(`<b>${dayLabel(i, trend.length)}</b><div>${int(d)} calls · ${rg ? Math.round((100 * a) / rg) : 0}% of rang answered · ${d ? Math.round((100 * f) / d) : 0}% failed</div>`, ev.clientX, ev.clientY);
    el.addEventListener('pointermove', show);
    el.addEventListener('pointerdown', show);
    el.addEventListener('pointerleave', hideTip);
  });
}

/* ---------- tooltip ---------- */
function showTip(html, x, y) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
  if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}
function hideTip() { tip.hidden = true; }

/* ---------- events ---------- */
function bind() {
  app.querySelectorAll('[data-filter], [data-team]').forEach((el) => el.addEventListener('click', () => {
    const f = el.dataset.filter;
    if (el.dataset.team) S.team = el.dataset.team;
    if (f) S.filter = S.filter === f && el.classList.contains('kpi') ? 'ALL' : f;
    S.limit = PAGE;
    renderApp(true);
    if (el.dataset.go) document.getElementById(el.dataset.go)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  const q = $('#q');
  let qt;
  q?.addEventListener('input', () => {
    clearTimeout(qt);
    qt = setTimeout(() => { S.q = q.value; S.limit = PAGE; $('#table').innerHTML = tableHtml(); bindTable(); }, 120);
  });
  $('#lock')?.addEventListener('click', () => { store.del(KEY_STORE); store.del(GH_STORE); location.reload(); });
  app.querySelectorAll('[data-open]').forEach((el) => el.addEventListener('click', () => openDrawer(el.dataset.open)));
  bindTable();
}

function bindTable() {
  const table = $('#table');
  if (!table) return;
  table.querySelectorAll('[data-sort]').forEach((el) => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const k = el.dataset.sort;
    const firstDir = ['dials_today', 'fail_pct_today'].includes(k) ? -1 : 1;
    S.sort = S.sort?.key === k ? (S.sort.dir === firstDir ? { key: k, dir: -firstDir } : null) : { key: k, dir: firstDir };
    table.innerHTML = tableHtml();
    bindTable();
  }));
  table.querySelectorAll('tbody tr').forEach((tr) => {
    tr.addEventListener('click', () => openDrawer(tr.dataset.num));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDrawer(tr.dataset.num); } });
  });
  $('#show-more', table)?.addEventListener('click', (e) => { e.stopPropagation(); S.limit = Infinity; table.innerHTML = tableHtml(); bindTable(); });
  table.querySelectorAll('svg.spark rect').forEach((el) => {
    const len = el.parentNode.childElementCount;
    const show = (ev) => {
      const d = Number(el.dataset.d), a = Number(el.dataset.a), f = Number(el.dataset.f), rg = Number(el.dataset.r);
      showTip(`<b>${dayLabel(Number(el.dataset.i), len)}</b><div>${int(d)} calls · ${rg ? Math.round((100 * a) / rg) : 0}% of rang answered · ${d ? Math.round((100 * f) / d) : 0}% failed</div>`, ev.clientX, ev.clientY);
    };
    el.addEventListener('pointermove', show);
    el.addEventListener('pointerleave', hideTip);
  });
}

let rt;
window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (S.snap) { renderCharts(); if (S.open) openDrawer(S.open, { restoreFocus: false }); } }, 150); });

boot();
