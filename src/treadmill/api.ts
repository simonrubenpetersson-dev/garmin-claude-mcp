// Running app: serves the page and its small API (planned runs, belt logs, run notes, overview, one run).
// The page (app.html) talks to the treadmill over Web Bluetooth (FTMS); this worker never touches the treadmill.
import page from "./app.html";
import { weekStart } from "../summary";
import { addDays, buildDetail, buildHrChecks, buildRuns, buildWeeks, buildWorkouts, cleanNote, type Plan, type RunNote } from "./overview";

const BASE = "https://intervals.icu/api/v1";
const JSON_HDR = { "content-type": "application/json;charset=utf-8", "cache-control": "no-store" };

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function icu(env: any, path: string) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}` },
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
  return res.json() as Promise<any>;
}

/** Returns a Response for /treadmill routes, or null when the path is not ours. */
export async function handleTreadmill(request: Request, env: any): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/treadmill") return Response.redirect(`${url.origin}/treadmill/`, 301);
  if (path === "/treadmill/") {
    return new Response(page, {
      headers: {
        "content-type": "text/html;charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const METHODS: Record<string, string> = { workouts: "GET", overview: "GET", run: "GET", sessions: "POST", notes: "POST" };
  const route = path.startsWith("/treadmill/api/") ? path.slice("/treadmill/api/".length) : "";
  if (!Object.keys(METHODS).includes(route)) return path.startsWith("/treadmill/") ? new Response("Not found", { status: 404 }) : null;

  if (request.method !== METHODS[route]) return new Response("Method not allowed", { status: 405 });
  const expected = String(env.TREADMILL_KEY || env.MCP_PASSWORD || "").trim();
  const given = (request.headers.get("x-treadmill-key") || "").trim();
  if (!expected || !timingSafeEqual(given, expected)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: JSON_HDR });
  }

  if (route === "sessions") return saveSession(request, env);
  if (route === "notes") return saveNote(request, env);
  if (route === "overview") return overview(env);
  if (route === "run") return runDetail(url, env);

  const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days")) || 7));
  const tz = env.TIMEZONE || "Europe/Copenhagen";
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: tz });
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
    return new Response(
      JSON.stringify({
        maxHr: run?.max_hr ?? null,
        lthr: run?.lthr ?? null,
        thresholdPace: run?.threshold_pace ?? null, // m/s
        workouts,
      }),
      { headers: JSON_HDR },
    );
  } catch (e: any) {
    return new Response(JSON.stringify({ error: String(e?.message ?? e) }), { status: 502, headers: JSON_HDR });
  }
}

const SESSION_PREFIX = "treadmill:session:";
const SESSION_TTL = 60 * 60 * 24 * 400; // keep logs ~13 months

/** Stores one finished treadmill session (per-step target vs. belt values) in KV. */
async function saveSession(request: Request, env: any): Promise<Response> {
  const raw = await request.text();
  if (raw.length > 200_000) return new Response(JSON.stringify({ error: "too large" }), { status: 413, headers: JSON_HDR });
  let s: any;
  try { s = JSON.parse(raw); } catch { return new Response(JSON.stringify({ error: "bad json" }), { status: 400, headers: JSON_HDR }); }
  const started = typeof s?.startedAt === "string" ? Date.parse(s.startedAt) : NaN;
  if (!s || typeof s !== "object" || !Array.isArray(s.steps) || isNaN(started)) {
    return new Response(JSON.stringify({ error: "invalid session" }), { status: 400, headers: JSON_HDR });
  }
  const key = SESSION_PREFIX + new Date(started).toISOString();
  await env.OAUTH_KV.put(key, JSON.stringify(s), { expirationTtl: SESSION_TTL });
  return new Response(JSON.stringify({ ok: true, key }), { headers: JSON_HDR });
}

/** All KV values under a prefix whose key passes `keep`, newest key first. Bulk reads: 100 keys per call. */
async function readAll(env: any, prefix: string, keep: (rest: string) => boolean, limit = 400): Promise<any[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page: any = await env.OAUTH_KV.list({ prefix, cursor });
    for (const k of page.keys) if (keep(k.name.slice(prefix.length))) keys.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  keys.sort().reverse();
  const out: any[] = [];
  for (let i = 0; i < Math.min(keys.length, limit); i += 100) {
    const part = keys.slice(i, Math.min(i + 100, limit));
    const got: Map<string, any> = await env.OAUTH_KV.get(part, "json");
    for (const k of part) { const v = got.get(k); if (v) out.push(v); }
  }
  return out;
}

/** Treadmill sessions started within the last `days` days, newest first. */
export function listTreadmillSessions(env: any, days: number, limit = 50) {
  const since = Date.now() - days * 86400000;
  return readAll(env, SESSION_PREFIX, (iso) => Date.parse(iso) >= since, limit);
}

// ---------- notes: how a run felt, written in the app, read by the coach ----------

const NOTE_PREFIX = "treadmill:note:"; // + YYYY-MM-DD:<id>

async function saveNote(request: Request, env: any): Promise<Response> {
  const raw = await request.text();
  let body: any = null;
  if (raw.length <= 20_000) try { body = JSON.parse(raw); } catch { /* handled below */ }
  const ok = cleanNote(body, new Date().toISOString());
  if (!ok) return new Response(JSON.stringify({ error: "invalid note" }), { status: 400, headers: JSON_HDR });
  const key = `${NOTE_PREFIX}${ok.note.date}:${ok.note.id}`;
  if (ok.empty) await env.OAUTH_KV.delete(key);
  else await env.OAUTH_KV.put(key, JSON.stringify(ok.note), { expirationTtl: SESSION_TTL });
  return new Response(JSON.stringify({ ok: true, note: ok.empty ? null : ok.note }), { headers: JSON_HDR });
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
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: env.TIMEZONE || "Europe/Copenhagen" });
  const monday = weekStart(today);
  const errors: string[] = [];
  const safe = <T,>(what: string, p: Promise<T>, fallback: T) => p.catch((e: any) => { errors.push(`${what}: ${String(e?.message ?? e).slice(0, 120)}`); return fallback; });

  const board = await safe("board", readBoard(env), { plan: null, reviews: [], tests: [], hrChecks: [] });
  // Twelve calendar months including this one, for the week and month totals
  const first = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 12, 1)).toISOString().slice(0, 10);
  const from = weekStart(first);
  const days = Math.round((Date.parse(today) - Date.parse(from)) / 86400000) + 1;

  const [events, activities, sports, sessions, notes] = await Promise.all([
    safe<any>("events", icu(env, `/athlete/${athlete}/events?oldest=${monday}&newest=${addDays(monday, 13)}`), []),
    safe<any>("activities", icu(env, `/athlete/${athlete}/activities?oldest=${from}&newest=${today}&fields=${ACTIVITY_FIELDS}`), []),
    safe<any>("sport-settings", icu(env, `/athlete/${athlete}/sport-settings`), []),
    safe<any[]>("sessions", listTreadmillSessions(env, days, 200), []),
    safe<RunNote[]>("notes", listRunNotes(env, days), []),
  ]);
  const arr = (x: any): any[] => (Array.isArray(x) ? x : []);
  const run = arr(sports).find((s: any) => Array.isArray(s?.types) && s.types.includes("Run"));
  const runs = buildRuns(arr(activities), sessions, notes);
  return new Response(JSON.stringify({
    today, maxHr: run?.max_hr ?? null, lthr: run?.lthr ?? null, thresholdPace: run?.threshold_pace ?? null,
    goal: board.plan?.goal ?? null,
    workouts: buildWorkouts(arr(events), runs),
    runs, weeks: buildWeeks(board.plan, runs, today),
    review: board.reviews[0] ?? null, tests: board.tests, hrChecks: buildHrChecks(sessions, board.hrChecks),
    errors,
  }), { headers: JSON_HDR });
}

// ---------- one run: route, splits and curve from the watch, steps from the belt ----------

async function runDetail(url: URL, env: any): Promise<Response> {
  const activity = url.searchParams.get("activity") ?? "", sessions = url.searchParams.getAll("session").slice(0, 5);
  if ((activity && !/^i?\d{1,20}$/.test(activity)) || sessions.some((s) => isNaN(Date.parse(s))) || (!activity && !sessions.length)) {
    return new Response(JSON.stringify({ error: "invalid id" }), { status: 400, headers: JSON_HDR });
  }
  try {
    const [streams, ...logs] = await Promise.all([
      activity ? icu(env, `/activity/${activity}/streams?types=time,latlng,altitude,heartrate,distance`) : null,
      ...sessions.map((s) => env.OAUTH_KV.get(SESSION_PREFIX + new Date(s).toISOString(), "json")),
    ]);
    const steps = logs.flatMap((l: any) => (Array.isArray(l?.steps) ? l.steps : []));
    return new Response(JSON.stringify({ ...buildDetail(streams), steps }), { headers: JSON_HDR });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: String(e?.message ?? e).slice(0, 200) }), { status: 502, headers: JSON_HDR });
  }
}
