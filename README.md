# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your recent activities and wellness data, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AudiFykse/garmin-claude-mcp)

## Why it works this way

Garmin's developer API is closed to individuals. Applications are approved for companies, and the program is currently suspended to new applicants. Unofficial libraries that log in with your Garmin password exist, but Garmin has broken them before by changing its auth flow.

Intervals.icu has an official Garmin partnership that predates the program closing. It already syncs both directions, including pushing planned workouts to your watch. It also has a documented API with a personal key. So Claude talks to intervals.icu, and intervals.icu talks to Garmin. Your Garmin password never leaves Garmin.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/AudiFykse/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector. Name it **GarminMCP** (exactly, so the Basekamp training app finds it) and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tool | What it does |
| --- | --- |
| `getTrainingStatus` | **Start here.** One compact overview (~4 KB): CTL/ATL/TSB and weekly trend, weekly volume per sport, HR zone split (easy/moderate/hard), recent runs, longest run, aerobic efficiency on easy outdoor runs, sleep/HRV averages and flags |
| `getRecentActivities` | Recent training history |
| `getWellness` | Sleep, HRV, resting HR, recovery signals (empty fields are left out) |
| `searchActivities` | Compact list of activities in a date range, filtered by distance, duration or type |
| `getActivityDetail` | Laps, per-km splits, aerobic drift, time above a heart rate and downsampled streams for one activity |
| `getActivityTrack` | GPS track (lat, lon, altitude, heart rate, distance) for one activity, thinned to maxPoints — for maps and 3D flyovers |
| `listUpcomingEvents` | What is already on the calendar |
| `createWorkout` | Writes a structured workout, which syncs to Garmin |
| `updateWorkout` | Edits an existing planned workout |
| `deleteEvent` | Removes a planned workout |
| `getTreadmillSessions` | Belt logs from the running app: target vs. actual speed and incline per step |
| `getRunNotes` | How each run felt, written in the running app: effort, legs, pain, free text |
| `getAppBoard` / `updateAppBoard` | Read and publish what the app shows from the coach: season plan, weekly light, tests, HR checks |

## First prompt to try

```
Pull my wellness data for the last 7 days and my recent activities for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Tests

`npm test` runs the unit tests for the training summary, the treadmill logic and the running app's API (with an in-memory KV and a fake intervals.icu). Node 22.18+ needed (runs TypeScript directly).

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT

## Running app (`/treadmill/`)

One small web app for the training itself, with four tabs and a treadmill button that is always in the top bar:

- **I dag:** the next workout with its purpose and a start button for the belt, this week's km and days, and the latest runs with their route.
- **Plan:** every week up to the race, planned vs. done km, with finished sessions ticked off.
- **Løb:** total km per week and per month (12 of each), a month calendar, this year's totals, and every run.
- **Udvikling:** the coach's weekly light, the share of easy running, heart rate at 10 km/h, and test results.
- **Per run:** effort 1-10, legs 1-5, pain and a free note. Shown right after a belt workout, and from any run in the lists, next to the route, km splits, heart rate curve and belt steps.

The page loads everything from `GET /treadmill/api/overview` and saves notes with `POST /treadmill/api/notes` (same `x-treadmill-key` header as below). `GET /treadmill/api/run?activity=<id>&session=<start>` adds the details of one run. Routes are drawn from the watch's GPS points without a map service, so no location leaves the worker and the phone.

Workouts and runs are sorted into easy, long, hard and race by their name, or by heart rate and length when the name says nothing.

Logs and notes made offline wait on the phone and are sent later. A watch recording and an overlapping belt log are shown as one run, with the belt's distance.

The plan, reviews and notes live in the worker's KV, never in this repository. The coach publishes them with `updateAppBoard`; the app itself cannot change the plan or the calendar.

The heart rate check is the average for minutes 5-10 of an unbroken stretch at 10.0 km/h and 1 %, and needs a treadmill that reports heart rate. Otherwise the coach can enter it.

## Treadmill control

The worker also serves a small web app at `https://<your-worker>/treadmill/` that drives a Bluetooth treadmill through the standard **FTMS** profile, the same way Runna or Zwift do: each workout step sets the belt speed and incline, with a countdown, beeps at step changes, live ±0.5 km/h and ±1 % buttons, pause and stop.

- **Workouts:** planned runs for the next 7 days come from intervals.icu (`GET /treadmill/api/workouts`, protected by the header `x-treadmill-key`, which must equal `TREADMILL_KEY` if set, else `MCP_PASSWORD`). Each profile can instead use its own free-text workouts and saved templates, e.g. `Opvarmning 10m 9,5kmt 1%`, a `5x` line followed by `- 3m 5:00/km` lines, `Nedløb 1,5km 9kmt`.
- **Speed per step:** a speed in the step text wins (`12 kmt`, `5:00/km`, `hæld 7` or `7%` for incline). Otherwise an HR target is turned into a speed with the profile's zone table (editable under ⚙︎), and `%pace` targets use the threshold pace from intervals.icu.
- **Browser:** needs Web Bluetooth. Chrome on Android, Mac, Windows or Linux works. On iPhone, Safari has no Web Bluetooth: open the page in the free **Bluefy** browser, and set Auto-Lock to Never while running, since iOS pauses the page when the screen locks (the belt then keeps its last speed until the page is back).
- **Safety:** the treadmill's own stop button and safety key always work. If the treadmill refuses a command, the app shows the target so you can set it by hand.
- Settings, profiles and templates are stored only in the browser (`localStorage`), together with a copy of the last overview.
- **Session logs:** when a workout ends, the page saves a log per step (target vs. measured belt speed, incline, metres, seconds, completed/skipped/stopped) on the phone and, for profiles with a key, via `POST /treadmill/api/sessions` in the worker's KV (kept ~13 months). The MCP tool `getTreadmillSessions` returns them, so Claude can compare the belt with the watch.
