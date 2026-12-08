# Caller number health

A live dashboard and alerting for the ~200 Exotel caller numbers (ExoPhones) the sales team dials from.
For every number it answers two questions, every 5 minutes:

- **Is it getting through?** (connectivity: failed calls, numbers rejected by the network)
- **Are customers still picking up?** (spam risk: answer rate falling the way it does once a number is labelled spam)

**Dashboard:** https://pawankumar-bnb.github.io/call-connectivity/ (team passphrase) ·
**Demo with fake data:** https://pawankumar-bnb.github.io/call-connectivity/?demo

It costs nothing to run: Metabase (already in place) is the data source, GitHub Actions does the polling,
and GitHub Pages hosts the page.

## How it works

```
Exotel ──(call records)──▶ Metabase · public.exotel_legs_details
                                   │  every 5 min (08:30–22:30 IST; every 30 min overnight)
                                   ▼
                    GitHub Actions: poller/poll.mjs
                     ├─ runs sql/number_health.sql + sql/fleet_timeline.sql through the Metabase API
                     ├─ compares with the last snapshot → status changes
                     ├─ Slack / Google Chat alert when a number breaks or recovers (optional)
                     └─ encrypts the snapshot with the team passphrase → GitHub Pages
                                   │
                                   ▼
               Browser: web/ downloads data/snapshot.json, decrypts it locally, refreshes every minute
```

**This repository and its Pages site are public, so nothing readable is ever published.** The snapshot
is gzipped and sealed with AES-256-GCM under a key derived from `DASHBOARD_PASSPHRASE` (PBKDF2-SHA256,
310,000 rounds); without the passphrase the file is noise. Workflow logs print counts only, never numbers.
Use a long random passphrase: it is the whole of the protection.

All the judgement lives in [`sql/number_health.sql`](sql/number_health.sql), with comments, and with
its thresholds together in its `cfg` block. The same rules are saved in Metabase as
[“Exotel caller-number health (live)”](https://metabase.bricknbolt.com/question/12163) for ad-hoc use.

## What each status means

Only the **customer leg** of each call counts (`origin = 'outbound-dial'`, where the customer sees the
ExoPhone). Calls our agent cancelled before the customer answered are left out of every rate. “Normal”
means *this number, the same hours of the day, over the previous 7 days*; a number with too little
history is compared with the whole fleet instead. A rate is only flagged when the gap is too big to be
chance (a binomial z-score), so a quiet number isn't flagged over a handful of calls.

| Status | Rule (any one is enough) | What to do |
|---|---|---|
| 🔴 **Down** | 8+ failed calls in a row to 5+ different customers, the last within 30 min · or 80% of the last hour's calls failed (8+ calls) | Move agents off the number now; test-call it; raise a ticket with Exotel |
| 🟠 **Connectivity issue** | Failures today ≥ 2× normal (and +15 pts, z ≥ 3) · or many calls rejected by the network within 5 s | Usually a carrier or operator restriction on the number: ask Exotel |
| 🟣 **Spam risk** | Answer rate, last 3 days ≤ 60% of days 4–28 · today ≤ 50% of normal · 7-day rate ≤ 50% of the fleet's · 20 calls in a row rang with no answer · a jump in rejected (busy) calls | Check the number on a phone with Truecaller; rest it 2–4 weeks or ask Exotel to replace it |
| 🟡 **Watch** | A milder version of any of the above | Nothing yet; it turns red if it gets worse |
| 🟢 **Healthy** | 15+ calls today and nothing unusual | – |
| ⚪ **Low volume** | Under 15 calls today: too few to judge today (3- and 7-day checks still apply) | – |
| ⏸ **Idle** | Not dialled today | – |

Fleet-wide banners appear above everything when **all** numbers fail at once (Exotel or carrier
incident), when call volume collapses against last week, or when no new calls have reached Metabase for
20+ minutes in working hours (the data feed may have stopped).

Backtest on the last 14 days of data: 13 numbers had runs of 8+ failed calls in a row (the longest was
60), which is the outage pattern the **Down** rule catches.

### Alerts

A message goes to Slack and/or Google Chat when a number becomes Down, Connectivity issue or Spam risk.
The same number re-alerts at most once an hour (Down), every 3 hours (Connectivity) or once a day
(Spam risk), unless a recovery was announced in between. A recovery is announced once the number has
stayed out of Down / Connectivity for 15 minutes, so a flapping number doesn't flood the channel.

## Setup

Done once by a repository admin. Run the commands on your own machine with the
[GitHub CLI](https://cli.github.com/). `gh secret set` prompts for the value, so it doesn't end up in your
shell history.

1. **Metabase API key.** A Metabase admin creates one under *Admin → Settings → Authentication →
   API keys* and puts it in a group that can run **native SQL on database 4** and sees
   `exotel_legs_details.exo_phone` **unmasked** (otherwise the dashboard shows masked numbers; the
   workflow warns if so).

   ```bash
   gh secret set METABASE_API_KEY -R pawankumar-bnb/call-connectivity
   ```

2. **Team passphrase.** Generate a long random one, save it in your password manager, and share it
   with the people who should see the dashboard.

   ```bash
   openssl rand -base64 18
   ```

   ```bash
   gh secret set DASHBOARD_PASSPHRASE -R pawankumar-bnb/call-connectivity
   ```

   To rotate it, set the secret again: open dashboards ask everyone for the new one at the next refresh.

3. **Alerts (optional).** Create a Slack *Incoming Webhook* or a Google Chat space webhook and add it:

   ```bash
   gh secret set SLACK_WEBHOOK_URL -R pawankumar-bnb/call-connectivity
   ```

   ```bash
   gh secret set GCHAT_WEBHOOK_URL -R pawankumar-bnb/call-connectivity
   ```

4. **Run it** (or wait up to 5 minutes for the schedule):

   ```bash
   gh workflow run monitor -R pawankumar-bnb/call-connectivity
   ```

Optional repository *variables* (not secrets): `METABASE_URL` (default `https://metabase.bricknbolt.com`)
and `METABASE_DB_ID` (default `4`).

### If Metabase is not public

GitHub's runners call Metabase over the internet. Before the secrets are set, every run checks this and
says on the run page whether Metabase was reachable. If it sits behind a VPN or an IP allow-list, either
allow-list GitHub's runner ranges or run the job on a company machine as a
[self-hosted runner](https://docs.github.com/en/actions/hosting-your-own-runners) by changing
`runs-on: ubuntu-latest` to `runs-on: self-hosted` in `.github/workflows/monitor.yml`.

## Limits worth knowing

- **Spam status is inferred, not read.** Truecaller has no official API that tells a business how its
  own numbers are labelled, and Exotel can't see or control Truecaller labels either
  ([Exotel support](https://support.exotel.com/support/solutions/articles/3000112050-my-exophone-s-on-truecaller-is-spammed-or-saved-under-a-different-business-)).
  The dashboard watches the effect a label has (customers stop answering). Confirm by calling a phone
  that has Truecaller.
- **“Live” means every 5–15 minutes.** GitHub runs scheduled jobs every 5 minutes at best and delays them
  when busy; the page says how old its data is and warns after 15 minutes.
- **Scheduled runs stop after 60 days without a commit** in a public repository. The workflow adds an
  empty commit after 50 quiet days to prevent that.

## Tools that help beyond this dashboard

| Tool | Cost | What it adds |
|---|---|---|
| **Truecaller Verified Business Caller ID, through Exotel** | Paid (quote from Exotel) | Your brand name and a verified badge on customers' phones instead of a bare number or a spam label; Exotel quotes 20–35% answer rates without it vs 45–65% with it (vendor figures). Verified numbers can still be flagged if they draw spam reports. [Exotel docs](https://developer.exotel.com/docs/call-support/advanced-features/truecaller-verified-caller-id) · [announcement](https://exotel.com/newsroom/exotel-partners-with-truecaller-offer-verified-business-caller-id-solution/) |
| **Metabase alerts** | Free (already have it) | A copy of the saved question filtered to `status = 'DOWN'` with an alert “when there are results”: an email/Slack backup to this monitor |
| **A phone with Truecaller** kept by sales ops | ~free | The only way to see the label customers see; test-call any number flagged here |
| **140-series / 1600-series numbers** | Through Exotel | TRAI requires promotional calls to come from 140-series numbers and service/transactional calls from 1600-series; calling from ordinary 10-digit numbers risks a 15-day outgoing bar on a first violation and disconnection on repeat. TRAI also bars filtering or tagging of 1600-series calls. Worth checking with Exotel how your sales calls are classified. [TRAI PR 11/2025](https://cms.trai.gov.in/sites/default/files/2025-02/PR_No.11of2025.pdf) · [TRAI PR 91/2026](https://trai.gov.in/sites/default/files/2026-07/PR_No91of2026.pdf) · [TRAI vs Truecaller labels](https://indiantelevision.com/regulators/trai-objects-to-truecaller-label-on-140-and-1600-series-calls/) |

An operator bar on a number shows up here as **Down** or **Connectivity issue** (calls rejected by the
network within seconds).

## Development

Node 20+ and no dependencies.

```bash
npm test
```

```bash
npm run serve
```

Then open http://localhost:8080/?demo. To try a real cycle locally, export the same variables the workflow
uses and run `npm run poll:dry` (no alerts are sent); it writes `_site/data/snapshot.json`.

| Path | What it is |
|---|---|
| `sql/number_health.sql` | Per-number status, reasons and metrics (the rules) |
| `sql/fleet_timeline.sql` | 15-minute fleet totals, today and the same day last week |
| `poller/poll.mjs` | One monitoring cycle (Metabase → alerts → encrypted snapshot) |
| `poller/rules.mjs` | Alert throttling, fleet banners, message text (unit-tested in `poller/test/`) |
| `web/` | The dashboard: plain HTML/CSS/JS, no build step |
| `web/lib/crypto.js` | Snapshot encryption, shared by the poller and the browser |
| `.github/workflows/monitor.yml` | Schedule, poll, deploy to Pages |
