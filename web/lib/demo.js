// Synthetic snapshot for demo mode (?demo). Same shape as the poller's output; every number is fake
// (080 0000 0xxx) and every figure is generated, so the page can be shown before the secrets are set.

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const IST = 330 * 60e3;
const pad = (n) => String(n).padStart(2, '0');
function istString(ms, withSeconds = true) {
  const d = new Date(ms + IST);
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getUTCSeconds())}` : base;
}

const PLAN = [
  ['DOWN', 2], ['CONNECTIVITY', 3], ['SPAM_RISK', 4], ['WATCH', 9], ['HEALTHY', 72], ['LOW_VOLUME', 58], ['IDLE', 30],
];
const RANK = { DOWN: 1, CONNECTIVITY: 2, SPAM_RISK: 3, WATCH: 4, HEALTHY: 5, LOW_VOLUME: 6, IDLE: 7 };

export function demoSnapshot(now = Date.now()) {
  const r = rng(20261208);
  const numbers = [];
  let serial = 101;
  const minuteOfDay = new Date(now + IST).getUTCHours() * 60 + new Date(now + IST).getUTCMinutes();
  const dayShare = Math.max(0.15, Math.min(1, (minuteOfDay - 570) / 600)); // share of the calling day elapsed

  for (const [status, count] of PLAN) {
    for (let i = 0; i < count; i++) {
      const num = `0800000${String(serial++).padStart(4, '0')}`;
      const normalAns = 0.3 + r() * 0.15;
      const normalFail = 0.18 + r() * 0.08;
      let ans = normalAns * (0.9 + r() * 0.2);
      let fail = normalFail * (0.85 + r() * 0.3);
      let d = Math.round((status === 'LOW_VOLUME' ? 4 + r() * 10 : 25 + r() * 45) * dayShare);
      let reasons = '';
      let failStreak = Math.floor(r() * 3), callees = failStreak, rangStreak = Math.floor(r() * 6);
      let ans3 = normalAns * (0.9 + r() * 0.2), ans7 = normalAns * (0.92 + r() * 0.16);
      if (status === 'IDLE') d = 0;
      if (status === 'DOWN') {
        fail = 0.7 + r() * 0.2; ans = 0.08; failStreak = 11 + Math.floor(r() * 20); callees = failStreak - 2;
        reasons = `${failStreak} failed dials in a row (${callees} customers)`;
      } else if (status === 'CONNECTIVITY') {
        fail = normalFail * 2.4; ans = normalAns * 0.7;
        reasons = `Failures ${Math.round(fail * 100)}% today (normal ${Math.round(normalFail * 100)}%)`;
      } else if (status === 'SPAM_RISK') {
        ans = normalAns * 0.45; ans3 = normalAns * 0.5; ans7 = 0.16; rangStreak = 14 + Math.floor(r() * 12);
        reasons = `3-day answer rate ${Math.round(ans3 * 100)}% (was ${Math.round(normalAns * 100)}%) · ${rangStreak} calls rang unanswered in a row`;
      } else if (status === 'WATCH') {
        ans3 = normalAns * 0.74; ans7 = 0.23;
        reasons = i % 2 ? `7-day answer rate ${Math.round(ans7 * 100)}% vs fleet 37%` : `3-day answer rate ${Math.round(ans3 * 100)}% (was ${Math.round(normalAns * 100)}%)`;
      }
      const a = Math.round(d * ans), f = Math.min(d - a, Math.round(d * fail));
      const b = Math.round(d * 0.02);
      const trend = [];
      for (let k = 13; k >= 0; k--) {
        const dd = status === 'IDLE' && k < 3 ? 0 : Math.round(30 + r() * 40);
        const decay = status === 'SPAM_RISK' ? Math.max(0.45, 1 - (13 - k) * 0.05) : 1;
        const day = k === 0 ? d : dd;
        const fr = status === 'DOWN' && k === 0 ? fail : normalFail * (0.85 + r() * 0.3);
        trend.push(k === 0 ? null : [day, Math.round(day * normalAns * decay * (0.85 + r() * 0.3)), Math.round(day * fr)]);
      }
      trend[13] = [d, a, f]; // today's bar matches today's figures
      const lastDial = status === 'IDLE' ? now - (2 + r() * 3) * 864e5 : now - r() * 25 * 60e3;
      numbers.push({
        exo_phone: num, status, status_rank: RANK[status], reasons,
        score: status === 'DOWN' ? 0 : d >= 15 ? Math.round(100 * Math.min(1, ans / normalAns) * Math.min(1, (1 - fail) / (1 - normalFail))) : null,
        dials_today: d, answered_today: a, failed_today: f, fast_failed_today: Math.round(f * 0.3), busy_today: b,
        no_answer_today: Math.max(0, d - a - f - b), canceled_today: Math.round(d * 0.5), short_answered_today: Math.round(a * 0.35),
        talk_seconds_today: a * 70, dials_hour: Math.round(d / 6), answered_hour: Math.round(a / 6), failed_hour: Math.round(f / 6),
        answer_pct_today: d ? (100 * a) / d : null, answer_pct_normal: 100 * normalAns, answer_pct_fleet_today: 37.4,
        fail_pct_today: d ? (100 * f) / d : null, fail_pct_normal: 100 * normalFail, busy_pct_today: d ? (100 * b) / d : null,
        answer_pct_3d: 100 * ans3, answer_pct_days4_28: 100 * normalAns, answer_pct_7d: 100 * ans7, answer_pct_fleet_7d: 37.1,
        dials_3d: 150, dials_days4_28: 900, dials_7d: 320, dials_normal_window: 200, own_normal: true,
        z_today: null, z_fail: null, z_3d: null, z_fleet: null,
        fail_streak: failStreak, streak_callees: callees, rang_streak: rangStreak,
        last_dial: istString(lastDial), last_answer: istString(lastDial - r() * 40 * 60e3), trend,
      });
    }
  }

  const timeline = [];
  const start = now - 24 * 3600e3;
  for (let t = Math.ceil(start / 900e3) * 900e3; t <= now; t += 900e3) {
    const m = new Date(t + IST).getUTCHours() * 60 + new Date(t + IST).getUTCMinutes();
    if (m < 9 * 60 + 30 || m > 20 * 60) continue;
    const shape = Math.sin(Math.PI * (m - 570) / 630);
    const dials = Math.round(40 + 120 * shape * (0.85 + r() * 0.3));
    const dw = Math.round(40 + 120 * shape * (0.85 + r() * 0.3));
    timeline.push({
      bucket: istString(t, false), dials, answered: Math.round(dials * (0.34 + r() * 0.08)), failed: Math.round(dials * (0.19 + r() * 0.07)),
      busy: Math.round(dials * 0.02), active_numbers: Math.round(80 + 50 * shape),
      dials_week_ago: dw, answered_week_ago: Math.round(dw * (0.35 + r() * 0.06)), failed_week_ago: Math.round(dw * (0.2 + r() * 0.05)),
    });
  }

  const counts = Object.fromEntries(PLAN.map(([s, c]) => [s, c]));
  const sum = (k) => numbers.reduce((s, n) => s + (n[k] || 0), 0);
  const events = numbers.filter((n) => n.status_rank <= 3).map((n, i) => ({
    at: new Date(now - (i + 1) * 17 * 60e3).toISOString(), num: n.exo_phone, from: 'HEALTHY', to: n.status, reasons: n.reasons,
  }));
  events.push({ at: new Date(now - 3.2 * 3600e3).toISOString(), num: '08000000150', from: 'DOWN', to: 'HEALTHY', reasons: '' });

  return {
    demo: true,
    generatedAt: new Date(now - 90e3).toISOString(),
    checkedAt: new Date(now - 90e3).toISOString(),
    dataAsOf: new Date(now - 140e3).toISOString(),
    summary: {
      counts, total: numbers.length, active_today: numbers.filter((n) => n.dials_today > 0).length,
      dials_today: sum('dials_today'), answer_pct_today: (100 * sum('answered_today')) / sum('dials_today'),
      fail_pct_today: (100 * sum('failed_today')) / sum('dials_today'), answer_pct_normal: 37.1, fail_pct_normal: 22.8,
    },
    banners: [],
    numbers,
    timeline,
    events,
  };
}
