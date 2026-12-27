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
| `getStrengthSessions` | What was lifted, from the strength app: kg, reps and reps in reserve per set, effort, legs, pain, notes |
| `getRunNotes` | How each run felt, written in the running app: effort, legs, pain, free text |
| `getAppBoard` / `updateAppBoard` | Read and publish what the app shows from the coach: season plan with phases, weekly light, tests, HR checks |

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

`npm test` runs the unit tests for the training summary, the treadmill and strength logic and both apps' APIs (with an in-memory KV and a fake intervals.icu). Node 22.18+ needed (runs TypeScript directly).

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

One small web app for the training itself, black only, with four tabs and a treadmill button that is always in the top bar. Colour means one thing: the type of session (easy, tempo, intervals, long, test, race, strength).

- **I dag:** the week as a strip of days (pull it down for five weeks), today's session, the next ones and the latest run.
- **Plan:** days to the race, the season as a chart and one card per week with every session ticked off, plus the phases, the tests with what each result changes, and the race. A week and the whole season have their own page.
- **Løb:** total km per week and per month (12 of each), a month calendar, this year's totals, and every run.
- **Udvikling:** "am I on my way?" with what the answer is based on, the coach's weekly light, the share of easy running and heart rate at 10 km/h.
- **Per session:** type, distance, time and purpose, then the steps as cards with speed, pace and incline, for the belt or outdoors, the coach's own steps, and a note to yourself before the run. Speeds can be changed for this one time before the start.
- **Per run:** effort 1-10, legs 1-5, pain and a free note. Shown right after a belt workout, and from any run in the lists, next to the route, km splits, heart rate curve and belt steps.

Sessions in the season plan are one line of text each. These forms are read into steps, everything else is shown as the text it is and cannot be started:

```
40 min rolig i 9 km/t (6:40/km)
25 min rolig i 9 km/t (6:40/km) + 5 stigningsløb på 20 s i 14 km/t (4:17/km)
80 min rolig i 9 km/t (6:40/km), de sidste 20 min i løbsfart 11 km/t (5:27/km)
12 km: 8 km rolig i 9 km/t (6:40/km), derefter 4 km i løbsfart 11 km/t (5:27/km)
4×6 min tærskel i 12 km/t (5:00/km), 2 min pause i 7 km/t (8:34/km)
5×2 min bakke i 10 km/t (6:00/km), 6 % hældning, 2 min pause i 6 km/t (10:00/km)
```

An interval line gets a warm-up and a cool-down that fill the rest of the session's time. A workout in the calendar always wins over the line in the plan.

The page loads everything from `GET /treadmill/api/overview` and saves notes with `POST /treadmill/api/notes` (same `x-treadmill-key` header as below). `GET /treadmill/api/run?activity=<id>&session=<start>` adds the details of one run. Routes are drawn from the watch's GPS points without a map service, so no location leaves the worker and the phone.

Every speed is shown as km/h with the pace next to it (`10,5 km/t (5:43/km)`). A speed the coach wrote in only one of them gets the other half added.

Workouts and runs get their type from their name, or by heart rate and length when the name says nothing.

Logs and notes made offline wait on the phone and are sent later. A watch recording and an overlapping belt log are shown as one run, with the belt's distance.

The plan, reviews and notes live in the worker's KV, never in this repository. The coach publishes them with `updateAppBoard`; the app itself cannot change the plan or the calendar.

The heart rate check is the average for minutes 5-10 of an unbroken stretch at 10.0 km/h and 1 %, and needs a treadmill that reports heart rate. Otherwise the coach can enter it.

## Treadmill control

The worker also serves a small web app at `https://<your-worker>/treadmill/` that drives a Bluetooth treadmill through the standard **FTMS** profile, the same way Runna or Zwift do: each workout step sets the belt speed and incline, with a countdown, beeps at step changes, live ±0.5 km/h and ±1 % buttons, pause and stop.

- **Workouts:** planned runs for the next 7 days come from intervals.icu (`GET /treadmill/api/workouts`, protected by the header `x-treadmill-key`, which must equal `TREADMILL_KEY` if set, else `MCP_PASSWORD`). Each profile can instead use its own free-text workouts and saved templates, e.g. `Opvarmning 10m 9,5kmt 1%`, a `5x` line followed by `- 3m 5:00/km` lines, `Nedløb 1,5km 9kmt`.
- **Speed per step:** a speed in the step text wins (`12 kmt`, `5:00/km`, `hæld 7` or `7%` for incline). Otherwise an HR target is turned into a speed with the profile's zone table (editable under ⚙︎), and `%pace` targets use the threshold pace from intervals.icu.
- **Time at full speed:** a belt may need half a minute to reach a hill. On hard steps that are faster or steeper than the step before, the step's clock starts when both the measured speed (±0.3 km/h) and incline (±0.5) have been at the target for 2 s, so a 2 minute hill is 2 minutes of hill. It starts anyway after 90 s, or at once when the belt sends no data. The result page splits every interval into time up, time at full speed and time down. From five changes on, the total time of a workout includes the belt's own pace. "Måling af båndet" measures it with nobody on the belt. A workout whose description says `inkl. båndets omstilling` counts from the start of the step, because its repeats already allow for the belt; the same can be chosen per workout.
- **Only ever faster on purpose:** the belt speeds up in a planned step or after a tap. If it was stopped by hand, the app pauses. After a lost connection, a higher speed needs a tap. Stop stops the belt first and asks afterwards.
- **Browser:** needs Web Bluetooth. Chrome on Android, Mac, Windows or Linux works. On iPhone, Safari has no Web Bluetooth: open the page in the free **Bluefy** browser, and set Auto-Lock to Never while running, since iOS pauses the page when the screen locks (the belt then keeps its last speed until the page is back).
- **Safety:** the treadmill's own stop button and safety key always work. If the treadmill refuses a command, the app shows the target so you can set it by hand.
- Settings, profiles and templates are stored only in the browser (`localStorage`), together with a copy of the last overview.
- **Session logs:** when a workout ends, the page saves a log per step (target vs. measured belt speed, incline, metres, seconds, completed/skipped/stopped) on the phone and, for profiles with a key, via `POST /treadmill/api/sessions` in the worker's KV (kept ~13 months). The MCP tool `getTreadmillSessions` returns them, so Claude can compare the belt with the watch.

## Strength app (`/styrke/`)

A second small page for strength sessions, with the same key and the same black look as the running app. It reads planned sessions from the intervals.icu calendar (events of type `WeightTraining`) and turns the description into a workout. One exercise per line; exercises with the same letter form a superset or giant set:

```
FORMÅL: Why this session.
A. Tungt løft
A1 Dødløft: 3×5-6, 2-3 i reserve, 70-75 %, start 60 kg
Pause 2:45
B. Superset
B1 Bulgarsk split squat: 2×6-8/ben, 2-3 i reserve, start 2×10 kg
B2 Bencurl med glidere: 2×8, kropsvægt
Pause 75 s
C1 Sideplanke: 2×30 s/side, kropsvægt
```

- **During the workout:** one series on the screen, round by round, last time's weights filled in, warm-up sets before the heavy lift, a rest timer that starts after the last exercise of the round, and "how many more could you have done?" (reps in reserve) while you rest. An exercise can be swapped or skipped. A closed page loses nothing.
- **Next weight:** a percentage is taken of the estimated max (Brzycki with the reps in reserve added, sets of 2-6 reps only, best of the last three sessions) and never jumps more than four steps. Without a percentage: one step up when every set reached the top of the range with reps in reserve, one step down when it was too heavy, else the same.
- **Afterwards:** effort, legs, pain and a note. Sets can be corrected later. `getStrengthSessions` lets Claude read it all.
- API: `GET /styrke/api/overview` and `POST /styrke/api/sessions`. Sessions live in the worker's KV (kept ~13 months), never in this repository.
