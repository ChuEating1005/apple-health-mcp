# Apple Health MCP server (Cloudflare Workers)

English | [繁體中文](README.zh-TW.md)

Upload your iPhone's health data (sleep, HRV, heart rate, resting heart rate, steps, VO2 max, running form) to your own Cloudflare Worker with a daily Shortcut, then read it from Claude as a custom connector. The data is stored only in your own Cloudflare account (a D1 database).

```
iPhone Shortcut ──POST /ingest (INGEST_TOKEN)──▶ Worker ──▶ D1
Claude ──/mcp (OAuth, sign in with OWNER_PASSWORD)──▶ Worker ──▶ read-only tools
```

Each deployment serves one person. There are no user accounts: whoever has `OWNER_PASSWORD` can read all the data.

## Tools (all read-only)

| Tool | Returns |
| --- | --- |
| `list_metrics` | Which metrics are synced, how many samples each has, and the latest sample time |
| `get_recovery` | **Daily overview in one call:** sleep and its stages, HRV, resting heart rate, steps and latest VO2 max, one row per day, week or month |
| `get_running_form` | **One row per run:** heart rate, cadence, stride length, vertical oscillation and ground contact time, with percentiles and first-third vs last-third averages. `split_min` adds a row for every few minutes |
| `get_sleep` | Bedtime, wake time, and minutes asleep, core, deep, REM and awake for each night |
| `get_hrv` | Daily HRV (SDNN, ms) average, min and max, or individual readings |
| `get_heart_rate` | Daily resting heart rate, plus heart rate average, min and max, or individual readings for a few days |
| `get_steps` | Daily steps (iPhone and Apple Watch are not added together) |
| `get_metric` | Any other metric your Shortcut sends, such as `vo2_max` or `active_energy`. `interval_min` returns avg/min/max per interval instead of raw readings |

Answers are compact tables (`columns` and `rows`), so they take little of Claude's context.

Runs are detected from Apple Watch running-form samples: a pause of more than 10 minutes starts a new run. At most the newest 30 runs are returned. Cadence needs individual step samples during the run, not daily totals. Distance and pace are not available.

Dates use the `TIMEZONE` set in `wrangler.jsonc`. A night's sleep is labelled with the day you woke up; segments ending after 18:00 count towards the next morning.

## Security

- `/ingest` only accepts requests with `Authorization: Bearer <INGEST_TOKEN>`.
- `/mcp` requires an OAuth token. When Claude connects, the Worker shows a sign-in page and issues a token only after you enter `OWNER_PASSWORD`. The page shows which site you will return to (it should be `claude.ai`).
- Ten wrong passwords lock that IP address out for an hour. Access tokens last one hour and are renewed with a refresh token, which expires after 30 days without use.
- No path returns health data without authentication.
- Optional: set `MCP_API_KEY` to also allow a static `Authorization: Bearer` key instead of OAuth.

The sign-in page is in Traditional Chinese; edit `src/auth.ts` to change the text.

---

## 1. Deploy

You need Node.js 22.19 or later and a Cloudflare account (the free plan is enough).

```bash
git clone https://github.com/ChuEating1005/apple-health-mcp.git
cd apple-health-mcp
npm install
cp wrangler.example.jsonc wrangler.jsonc   # your own config, ignored by git
npx wrangler login
```

Set `TIMEZONE` in `wrangler.jsonc` to your IANA time zone, such as `America/New_York`.

Create the database and KV namespace, then paste the two printed ids over the `REPLACE_WITH_...` values in `wrangler.jsonc`. If wrangler offers to add them to your config for you, decline, or you will get duplicate bindings.

```bash
npx wrangler d1 create apple-health
npx wrangler kv namespace create OAUTH_KV
```

Create the tables and deploy:

```bash
npm run db:init:remote
npx wrangler deploy
```

This prints your URL, such as `https://apple-health-mcp.<your-subdomain>.workers.dev`. Now set two secrets, each a different random string of at least 16 characters:

```bash
openssl rand -base64 32                  # copy the output
npx wrangler secret put INGEST_TOKEN     # paste it (used by the Shortcut)
openssl rand -base64 24
npx wrangler secret put OWNER_PASSWORD   # paste it (used to connect Claude; keep it in a password manager)
```

Secrets take effect immediately, with no need to redeploy. Test an upload:

```bash
curl -X POST https://apple-health-mcp.<your-subdomain>.workers.dev/ingest \
  -H "Authorization: Bearer <INGEST_TOKEN>" \
  -d '{"metric":"test","unit":"count","values":"1","starts":"2026-12-14T03:00:00+08:00","ends":"2026-12-14T03:01:00+08:00"}'
```

You should see `"ok": true`. Remove the test row:

```bash
npx wrangler d1 execute apple-health --remote --command "DELETE FROM samples WHERE metric = 'test'"
```

## 2. iPhone Shortcut

In the Shortcuts app, create a shortcut named "Upload health data". Build one group of the actions below for each metric. Once one group works, duplicate its actions and change the type and names.

| Data | Health sample type | metric | unit |
| --- | --- | --- | --- |
| Sleep | Sleep Analysis | `sleep` | (leave empty) |
| HRV | Heart Rate Variability | `hrv` | `ms` |
| Resting heart rate | Resting Heart Rate | `resting_heart_rate` | `count/min` |
| Heart rate | Heart Rate | `heart_rate` | `count/min` |
| Steps | Steps | `steps` | `count` |
| VO2 max (optional) | Cardio Fitness | `vo2_max` | `mL/kg/min` |
| Stride length (optional) | Running Stride Length | `running_stride_length` | `m` |
| Vertical oscillation (optional) | Running Vertical Oscillation | `running_vertical_oscillation` | `cm` |
| Ground contact time (optional) | Running Ground Contact Time | `running_ground_contact_time` | `ms` |

The actions in each group:

1. **Find Health Samples**: choose the type from the table. Add the filter "Start Date is in the last **2 days**", sort by Start Date, and leave the limit off.
2. **Get Details of Health Sample**: get "Value" from the Health Samples of step 1.
3. **Combine Text**: combine step 2 with "New Lines". Then **Set Variable** `values`.
4. Another **Get Details of Health Sample**: get "Start Date", again from the samples of step 1.
5. **Format Date**: choose the "ISO 8601" date format and turn on "Include Time".
6. **Combine Text** (New Lines), then **Set Variable** `starts`.
7. Repeat steps 4–6 with "End Date", then **Set Variable** `ends`.
8. Recommended for sleep and steps: **Get Details of Health Sample** "Source", then **Combine Text** (New Lines), then **Set Variable** `sources`.
9. **Get Contents of URL**:
   - URL: `https://apple-health-mcp.<your-subdomain>.workers.dev/ingest`
   - Method: `POST`
   - Header: `Authorization` = `Bearer <INGEST_TOKEN>` (with a space after Bearer)
   - Request Body: `JSON`, with these fields, all of type Text:
     - `metric` = the metric from the table
     - `unit` = the unit from the table
     - `values` = variable `values`
     - `starts` = variable `starts`
     - `ends` = variable `ends`
     - `sources` = variable `sources` (omit if you skipped step 8)

Run it by hand the first time, with **Show Result** at the end. Each metric should return `"ok": true` and an `inserted` count. To backfill older data, temporarily change step 1 to the last 30 days, run it once, and change it back. Uploading the same samples again does not create duplicates.

If the response says `column lengths differ`, step 5 usually did not convert every date. Check that the input of Format Date is the whole list from step 4.

### Run it every day

Shortcuts app → Automation → + → Time of Day → for example **09:00**, Daily → **Run Immediately** → choose "Upload health data".

**Note:** health data cannot be read while the iPhone is locked, so the automation fails then. Pick a time when you are usually using your phone, or add a second trigger such as opening an app you use daily. Extra runs are harmless.

## 3. Connect Claude

1. On claude.ai, open the connector settings (Customize → Connectors → + Add → Add custom connector).
2. Enter `https://apple-health-mcp.<your-subdomain>.workers.dev/mcp` (**including `/mcp`**).
3. Choose **OAuth** if asked how to sign in. Both dynamic client registration (DCR) and Claude's client metadata document (CIMD) work.
4. Connect. On the Worker's sign-in page, check that the return address is `claude.ai`, enter `OWNER_PASSWORD`, and press 允許 (Allow).
5. Ask Claude "How did I sleep this past week?"

If your client only supports API keys, run `npx wrangler secret put MCP_API_KEY` with a long random string and send it as `Authorization: Bearer`.

## Cost and limits

Cloudflare's free plan includes 100,000 Worker requests a day, 5 GB of D1 storage and 1,000 KV writes a day. One person's uploads and reads stay far below that.

## Local development

```bash
cp .dev.vars.example .dev.vars    # then edit the values
npm run db:init:local
npm run dev                       # http://localhost:8787
npm run typecheck
npm test                          # simulated data, no Cloudflare account needed
```

## Files

- `src/index.ts`: routes and OAuth provider
- `src/auth.ts`: OAuth sign-in page (`OWNER_PASSWORD`)
- `src/ingest.ts`: `POST /ingest`
- `src/mcp.ts`: MCP tools
- `src/queries.ts`: queries, daily statistics, sleep nights
- `src/recovery.ts`: daily overview
- `src/running.ts`: run detection and running form
- `src/compact.ts`: cleanup of old samples
- `schema.sql`: D1 tables
- `wrangler.example.jsonc`: Worker config template; copy it to `wrangler.jsonc`

## Updating

After `git pull`, create any new tables before you deploy. Existing data is not changed:

```bash
npm install
npm run db:init:remote
npx wrangler deploy
```

## Cleanup of old data

Once a day, at 20:17 UTC, heart rate and step samples older than 90 days are compacted into one row per day and source (`daily_stats`) and the individual samples are deleted. Before that, the average and maximum heart rate and the cadence of each run are saved (`run_stats`), so `get_running_form` still shows them for old runs; only heart rate within `split_min` rows is lost. Daily average, min, max and totals stay the same. Sleep, HRV, resting heart rate and other metrics are not affected. Running form keeps every sample, because percentiles and fatigue drift need them; four runs a week add very roughly 300,000 rows a year. Change the retention with `KEEP_DAYS` in `src/compact.ts` and the schedule under `triggers` in `wrangler.jsonc`.

## License

[MIT](LICENSE)
