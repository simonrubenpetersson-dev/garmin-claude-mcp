// Running app: serves the page and its small API (planned runs, belt logs, run notes, overview, one run).
// The page (app.html) talks to the treadmill over Web Bluetooth (FTMS); this worker never touches the treadmill.
import page from "./app.html";
import { weekStart } from "../summary";
import { authorized, icu, json, localToday, LOG_TTL, readAll, readJson, servePage } from "../http";
import { isStrength, plannedSessions } from "../strength/log";
import { listStrengthSessions } from "../strength/api";
import { addDays, buildDetail, buildHrChecks, buildRuns, buildWeeks, buildWorkouts, cleanNote, rampLog, type Plan, type RunNote } from "./overview";

/** Returns a Response for /treadmill routes, or null when the path is not ours. */
export async function handleTreadmill(request: Request, env: any): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/treadmill") return Response.redirect(`${url.origin}/treadmill/`, 301);
  if (path === "/treadmill/") return servePage(page);
  const METHODS: Record<string, string> = { workouts: "GET", overview: "GET", run: "GET", sessions: "POST", notes: "POST" };
  const route = path.startsWith("/treadmill/api/") ? path.slice("/treadmill/api/".length) : "";
  if (!Object.keys(METHODS).includes(route)) return path.startsWith("/treadmill/") ? new Response("Not found", { status: 404 }) : null;

  if (request.method !== METHODS[route]) return new Response("Method not allowed", { status: 405 });
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

  if (route === "sessions") return saveSession(request, env);
  if (route === "notes") return saveNote(request, env);
  if (route === "overview") return overview(env);
  if (route === "run") return runDetail(url, env);

  const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days")) || 7));
  const today = localToday(env);
  const newest = new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const athlete = env.INTERVALS_ATHLETE_ID;

  try {
    const [events, sports] = await Promise.all([
      icu(env, `/athlete/${athlete}/events?oldest=${today}&newest=${newest}`),
      icu(env, `/athlete/${athlete}/sport-settings`).catch(() => null),
    ]);
    const run = Array.isArray(sports) ? sports.find((s: any) => Array.isArray(s?.types) && s.types.includes("Run")) : null;
    const workouts = (Array.isArray(events) ? events : [])
      .filter((e: any) => e?.category === "WORKOUT" && /run/i.test(String(e.type ?? "")))
      .map((e: any) => ({
        id: e.id,
        date: String(e.start_date_local ?? "").slice(0, 10),
        name: e.name ?? "Pas",
        moving_time: e.moving_time ?? null,
        workout_doc: e.workout_doc ? { steps: e.workout_doc.steps ?? [], duration: e.workout_doc.duration ?? null } : null,
      }));
    return json({ maxHr: run?.max_hr ?? null, lthr: run?.lthr ?? null, thresholdPace: run?.threshold_pace ?? null /* m/s */, workouts });
  } catch (e: any) {
    return json({ error: String(e?.message ?? e) }, 502);
  }
}

const SESSION_PREFIX = "treadmill:session:";

/** Stores one finished treadmill session (per-step target vs. belt values) in KV. */
async function saveSession(request: Request, env: any): Promise<Response> {
  const s = await readJson(request, 200_000);
  const started = typeof s?.startedAt === "string" ? Date.parse(s.startedAt) : NaN;
  if (!s || typeof s !== "object" || !Array.isArray(s.steps) || isNaN(started)) return json({ error: "invalid session" }, 400);
  const key = SESSION_PREFIX + new Date(started).toISOString();
  await env.OAUTH_KV.put(key, JSON.stringify(s), { expirationTtl: LOG_TTL });
  return json({ ok: true, key });
}

/** Treadmill sessions started within the last `days` days, newest first. */
export function listTreadmillSessions(env: any, days: number, limit = 50) {
  const since = Date.now() - days * 86400000;
  return readAll(env, SESSION_PREFIX, (iso) => Date.parse(iso) >= since, limit);
}

// ---------- notes: how a run felt, written in the app, read by the coach ----------

const NOTE_PREFIX = "treadmill:note:"; // + YYYY-MM-DD:<id>

async function saveNote(request: Request, env: any): Promise<Response> {
  const ok = cleanNote(await readJson(request, 20_000), new Date().toISOString());
  if (!ok) return json({ error: "invalid note" }, 400);
  const key = `${NOTE_PREFIX}${ok.note.date}:${ok.note.id}`;
  if (ok.empty) await env.OAUTH_KV.delete(key);
  else await env.OAUTH_KV.put(key, JSON.stringify(ok.note), { expirationTtl: LOG_TTL });
  return json({ ok: true, note: ok.empty ? null : ok.note });
}

export function listRunNotes(env: any, days: number): Promise<RunNote[]> {
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  return readAll(env, NOTE_PREFIX, (rest) => rest.slice(0, 10) >= since);
}

// ---------- board: what the coach publishes to the app. One key per item, so writes never overwrite each other. ----------

const BOARD_PREFIX = "treadmill:board:";

export interface BoardUpdate { plan?: Plan; review?: { week: string }; test?: { id: string }; hrCheck?: { date: string } }

export async function updateBoard(env: any, u: BoardUpdate): Promise<string[]> {
  const items: [string, unknown][] = [];
  const now = new Date().toISOString();
  if (u.plan) items.push(["plan", { type: "plan", ...u.plan }]);
  if (u.review) items.push([`review:${u.review.week}`, { type: "review", ...u.review }]);
  if (u.test) items.push([`test:${u.test.id}`, { type: "test", ...u.test }]);
  if (u.hrCheck) items.push([`hr:${u.hrCheck.date}`, { type: "hr", ...u.hrCheck }]);
  for (const [k, v] of items) await env.OAUTH_KV.put(BOARD_PREFIX + k, JSON.stringify({ ...(v as object), updatedAt: now }));
  return items.map(([k]) => k);
}

export async function readBoard(env: any) {
  const all = await readAll(env, BOARD_PREFIX, () => true);
  const of = (t: string) => all.filter((x) => x.type === t);
  return {
    plan: (of("plan")[0] ?? null) as (Plan & { updatedAt: string }) | null,
    reviews: of("review").sort((a, b) => (a.week < b.week ? 1 : -1)),
    tests: of("test").sort((a, b) => (a.date < b.date ? -1 : 1)),
    hrChecks: of("hr"),
  };
}

// ---------- overview: everything the app shows, in one call ----------

// Keeps a year of activities small; intervals.icu ignores unknown names
const ACTIVITY_FIELDS = ["id", "type", "name", "trainer", "start_date", "start_date_local", "moving_time", "elapsed_time", "distance", "total_elevation_gain",
  "average_heartrate", "max_heartrate", "icu_rpe", "icu_hr_zone_times"].join(",");

async function overview(env: any): Promise<Response> {
  const athlete = env.INTERVALS_ATHLETE_ID;
  const today = localToday(env);
  const monday = weekStart(today);
  const errors: string[] = [];
  const safe = <T,>(what: string, p: Promise<T>, fallback: T) => p.catch((e: any) => { errors.push(`${what}: ${String(e?.message ?? e).slice(0, 120)}`); return fallback; });

  const board = await safe("board", readBoard(env), { plan: null, reviews: [], tests: [], hrChecks: [] });
  // Twelve calendar months including this one, for the week and month totals
  const first = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 12, 1)).toISOString().slice(0, 10);
  const from = weekStart(first);
  const days = Math.round((Date.parse(today) - Date.parse(from)) / 86400000) + 1;

  const [events, activities, sports, sessions, notes, strength] = await Promise.all([
    safe<any>("events", icu(env, `/athlete/${athlete}/events?oldest=${monday}&newest=${addDays(monday, 13)}`), []),
    safe<any>("activities", icu(env, `/athlete/${athlete}/activities?oldest=${from}&newest=${today}&fields=${ACTIVITY_FIELDS}`), []),
    safe<any>("sport-settings", icu(env, `/athlete/${athlete}/sport-settings`), []),
    safe<any[]>("sessions", listTreadmillSessions(env, days, 200), []),
    safe<RunNote[]>("notes", listRunNotes(env, days), []),
    safe("strength", listStrengthSessions(env, days), []),
  ]);
  const arr = (x: any): any[] => (Array.isArray(x) ? x : []);
  const run = arr(sports).find((s: any) => Array.isArray(s?.types) && s.types.includes("Run"));
  const runs = buildRuns(arr(activities), sessions, notes);
  return json({
    today, maxHr: run?.max_hr ?? null, lthr: run?.lthr ?? null, thresholdPace: run?.threshold_pace ?? null,
    goal: board.plan?.goal ?? null, phases: board.plan?.phases ?? [],
    workouts: buildWorkouts(arr(events), runs),
    runs, weeks: buildWeeks(board.plan, runs, today),
    review: board.reviews[0] ?? null, tests: board.tests, hrChecks: buildHrChecks(sessions, board.hrChecks),
    ramps: rampLog(sessions),
    strength: {
      planned: plannedSessions(arr(events).filter(isStrength), strength),
      done: strength.map((s) => ({ id: s.id, date: s.date, name: s.name, min: Math.round(s.totalSecs / 60), rpe: s.rpe })),
    },
    errors,
  });
}

// ---------- one run: route, splits and curve from the watch, steps from the belt ----------

async function runDetail(url: URL, env: any): Promise<Response> {
  const activity = url.searchParams.get("activity") ?? "", sessions = url.searchParams.getAll("session").slice(0, 5);
  if ((activity && !/^i?\d{1,20}$/.test(activity)) || sessions.some((s) => isNaN(Date.parse(s))) || (!activity && !sessions.length)) {
    return json({ error: "invalid id" }, 400);
  }
  try {
    const [streams, ...logs] = await Promise.all([
      activity ? icu(env, `/activity/${activity}/streams?types=time,latlng,altitude,heartrate,distance`) : null,
      ...sessions.map((s) => env.OAUTH_KV.get(SESSION_PREFIX + new Date(s).toISOString(), "json")),
    ]);
    const steps = logs.flatMap((l: any) => (Array.isArray(l?.steps) ? l.steps : []));
    return json({ ...buildDetail(streams), steps });
  } catch (e: any) {
    return json({ error: String(e?.message ?? e).slice(0, 200) }, 502);
  }
}
