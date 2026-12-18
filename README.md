# Caller number health

A live dashboard and alerting for the caller numbers the sales team dials from: the **IS team**'s Exotel
numbers (ExoPhones) and the **AI calling** agents' numbers. For every number it answers two questions,
every hour:

- **Is it getting through?** (connectivity: failed calls, numbers rejected by the network)
- **Are customers still picking up?** (spam risk: answer rate falling the way it does once a number is labelled spam)

**Dashboard:** https://pawankumar-bnb.github.io/call-connectivity/ (team passphrase) ·
**Demo with fake data:** https://pawankumar-bnb.github.io/call-connectivity/?demo

It costs nothing to run: Metabase (already in place) is the data source, GitHub Actions does the polling,
GitHub Pages hosts the page, and a Mac kicks off the check every hour.

The top of the dashboard answers **how many numbers each team needs to refresh**: spam-risk numbers
(rest or replace them), plus numbers to raise with the provider (down / connectivity) and a watch list.

## How it works

```
Exotel ──▶ Metabase · exotel_legs_details   (IS team)
AI agents ──▶ Metabase · ai_call_details    (AI calling)
                                   │  every hour: a Mac runs `gh workflow run` (mac/install.sh),
                                   │  plus GitHub's own schedule as a best-effort backup
                                   ▼
                    GitHub Actions: poller/poll.mjs
                     ├─ runs sql/number_health.sql + sql/fleet_timeline.sql through the Metabase API
                     ├─ compares with the last snapshot → status changes
                     ├─ e-mail when numbers newly turn spam risk; Slack / Google Chat alerts (optional)
                     └─ encrypts the snapshot with the team passphrase → GitHub Pages
                                   │
                                   ▼
               Browser: web/ downloads data/snapshot.json, decrypts it locally, refreshes every minute
```

**This repository and its Pages site are public, so nothing readable is ever published.** The snapshot
is gzipped and sealed with AES-256-GCM under a key derived from `DASHBOARD_PASSPHRASE` (PBKDF2-SHA256,
310,000 rounds); without the passphrase the file is noise. Workflow logs print counts only, never numbers.
Use a long random passphrase: it is the whole of the protection. E-mail addresses and mail passwords are
GitHub secrets, never in the code.

All the judgement lives in [`sql/number_health.sql`](sql/number_health.sql), with comments, and with
its thresholds together in its `cfg` block. The same rules are saved in Metabase as
[“Caller-number health, IS + AI teams (live)”](https://metabase.bricknbolt.com/question/12163) for ad-hoc
use (changes to it go through Metabase's approval queue).

## What each status means

**IS team:** only the **customer leg** of each Exotel call counts (`origin = 'outbound-dial'`, where the
customer sees the ExoPhone). **AI calling:** the agents' outbound calls in `ai_call_details`, with the
provider's result mapped to the same outcomes (completed with talk time → answered; SIP 480/408 →
no answer; 486 → busy; other rejections such as 404/403/5xx → failed; pending → left out). Calls cancelled
before the customer answered are left out of every rate.

Two rates, kept apart so a broken line isn't mistaken for a spam label: the **failure rate** (failed ÷ all
calls) drives connectivity checks, and the **answer rate** (answered ÷ calls that actually rang) drives
spam checks. Spam checks use only the **last 3 and 7 days**, compared with the number's **normal** (its own
answer rate 8–28 days ago, or its team's when it had under 50 calls that rang then) and with the **rest of
its team** (the number itself left out). Today's connectivity checks compare with *the same hours of the
day over the previous 7 days*. A rate is only flagged when the gap is too big to be chance (a binomial
z-score), so a quiet number isn't flagged over a handful of calls.

| Status | Rule (any one is enough) | What to do |
|---|---|---|
| 🔴 **Down** | 8+ failed calls in a row to 5+ different customers, the last within 30 min · or 80% of the last hour's calls failed (8+ calls) | Move agents off the number now; test-call it; raise a ticket with the provider |
| 🟠 **Connectivity issue** | Failures today ≥ 2× normal (and +15 pts, z ≥ 3) · many calls rejected by the network within 5 s · or 50%+ of the week's calls failing while the rest of the team is 25+ pts lower | Usually a carrier or operator restriction, or a provisioning error: ask the provider |
| 🟣 **Spam risk** | Any of three checks (each with z ≤ −2): **1.** answer rate over the last 3 days ≤ 75% of normal (30+ calls rang) · **2.** last 7 days ≤ 75% of normal (50+ calls rang) · **3.** 7-day answer rate ≤ 65% of the rest of the team (50+ calls rang) | **Refresh:** check it on a phone with Truecaller; rest it 2–4 weeks or ask the provider to replace it |
| 🟡 **Watch** | The same three checks, milder (z ≤ −1.5): ≤ 85% of normal, or ≤ 80% of the rest of the team | Nothing yet; it turns red if it gets worse |
| 🟢 **Healthy** | 15+ calls today and nothing unusual | – |
| ⚪ **Low volume** | Under 15 calls today: too few to judge today (3- and 7-day checks still apply) | – |
| ⏸ **Idle** | Not dialled today | – |

Fleet-wide banners appear above everything when **all** numbers fail at once (Exotel or carrier
incident), when call volume collapses against last week, or when no new calls have reached Metabase for
20+ minutes in working hours (the data feed may have stopped).

Backtest on the last 14 days of data: 13 numbers had runs of 8+ failed calls in a row (the longest was
60), which is the outage pattern the **Down** rule catches. On 9 Dec 2026 the eased spam rules flagged 11
numbers (10 IS, 1 AI) where the first version flagged 1. On 18 Dec 2026 the rules were cut to the three
3- and 7-day checks above; on that day's data they flagged 4 numbers as spam risk and 31 as watch (the
previous rules: 2 and 33).

### Hidden numbers (`#a1b2c3`)

If Metabase hides `exo_phone` / `caller_no` from the API key's group, it returns a 64-character code
instead of the number, and the dashboard and alerts show its first six characters. To see real numbers,
a Metabase admin unmasks `exotel_legs_details.exo_phone` and `ai_call_details.caller_no` for the group
the API key belongs to (or issues a key in a group that sees them). Nothing in this repository changes;
real numbers appear on the next run, inside the encrypted snapshot only. On that run the monitor clears
the old hashed entries from the change history and alert throttles, so each real number starts fresh
(problem numbers show once as new problems).

### Refresh button

The **Refresh** pill (top right) loads the newest data at once. The monitor itself runs hourly, so when
that is already the newest, Refresh offers a fresh check, and the page then shows the result as soon as it
lands (about 2 minutes):

- **No setup:** *Run a check on GitHub* opens the workflow page; press *Run workflow* there (needs write
  access to the repository).
- **One click from the dashboard:** connect a GitHub
  [fine-grained token](https://github.com/settings/personal-access-tokens/new) once per device, with
  repository access to `call-connectivity` only and *Actions: Read and write*. Refresh then starts the
  check itself. The token stays in that browser (Lock forgets it) and is sent only to `api.github.com`.
  Browser storage is shared by every GitHub Pages site under the same account, so use a token scoped to
  this repository and this permission only.

### Alerts

An **e-mail** goes out when one or more numbers turn **Spam risk**, listing them with their team and the
reason, plus each team's refresh count. Each number is e-mailed once per spell (again only if it relapses
after 2+ days out), and only counts as e-mailed once the mail server accepts it: numbers already on spam
risk when e-mail is first set up all arrive in the first e-mail. A message goes to Slack and/or Google Chat (if set up) when a
number becomes Down, Connectivity issue or Spam risk.
The same number re-alerts at most once an hour (Down), every 3 hours (Connectivity) or once a day
(Spam risk), unless a recovery was announced in between. A recovery is announced once the number has
stayed out of Down / Connectivity for 15 minutes, so a flapping number doesn't flood the channel.

## Setup

Done once by a repository admin. Run the commands on your own machine with the
[GitHub CLI](https://cli.github.com/). `gh secret set` prompts for the value, so it doesn't end up in your
shell history.

1. **Metabase API key.** A Metabase admin creates one under *Admin → Settings → Authentication →
   API keys* and puts it in a group that can run **native SQL on database 4** and sees
   `exotel_legs_details.exo_phone` and `ai_call_details.caller_no` **unmasked** (otherwise the dashboard
   shows short codes instead of numbers; see *Hidden numbers* above).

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

4. **E-mail alerts.** The monitor sends mail through your mailbox's SMTP server. For Gmail / Google
   Workspace: turn on 2-Step Verification, then create an *app password* at
   https://myaccount.google.com/apppasswords (16 characters). Then set:

   ```bash
   gh secret set SMTP_USER -R pawankumar-bnb/call-connectivity
   ```

   (your full e-mail address; mail is sent from it, and to it unless you set `ALERT_EMAIL_TO`)

   ```bash
   gh secret set SMTP_PASS -R pawankumar-bnb/call-connectivity
   ```

   (the app password). Optional: `ALERT_EMAIL_TO` (secret) for other or more recipients, comma-separated;
   repository variables `SMTP_HOST` / `SMTP_PORT` for a non-Gmail provider (default `smtp.gmail.com`, 465);
   `EMAIL_ON` to also e-mail on `DOWN,CONNECTIVITY` (default `SPAM_RISK`).

5. **Hourly trigger on a Mac.** GitHub's own schedule often skips runs, so a Mac that is usually on starts
   the check every hour on the hour (a missed run happens when the Mac wakes). It needs the GitHub CLI
   signed in (`gh auth login`); no keys or data are stored on the Mac.

   ```bash
   bash mac/install.sh
   ```

   Log: `~/Library/Logs/call-connectivity-monitor.log`. Remove it with `bash mac/uninstall.sh`.

6. **Run it now:**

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
- **“Live” means hourly.** The Mac trigger runs every hour while the Mac is awake; GitHub's schedule
  (every 5–30 minutes on paper) fills in only sometimes. The page says how old its data is and warns after
  90 minutes.
- **The fleet charts and fleet-wide banners cover the IS team's Exotel numbers.** AI numbers are judged
  per number only.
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

Node 20+ and no dependencies (the SMTP client is in `poller/mail.mjs`).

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
| `poller/rules.mjs` | Team summary, alert throttling, fleet banners, message and e-mail text (unit-tested in `poller/test/`) |
| `poller/mail.mjs` | Minimal SMTP sender for the alert e-mail |
| `mac/` | Hourly launchd trigger for a Mac (`install.sh`, `uninstall.sh`) |
| `web/` | The dashboard: plain HTML/CSS/JS, no build step |
| `web/lib/crypto.js` | Snapshot encryption, shared by the poller and the browser |
| `.github/workflows/monitor.yml` | Schedule, poll, deploy to Pages |
