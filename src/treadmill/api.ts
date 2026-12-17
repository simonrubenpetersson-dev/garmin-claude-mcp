// Treadmill web app: serves the page and a small read-only API with the athlete's planned runs.
// The page (app.html) talks to the treadmill over Web Bluetooth (FTMS); this worker never touches the treadmill.
import page from "./app.html";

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
  const isWorkouts = path === "/treadmill/api/workouts", isSessions = path === "/treadmill/api/sessions";
  if (!isWorkouts && !isSessions) return path.startsWith("/treadmill/") ? new Response("Not found", { status: 404 }) : null;

  if (request.method !== (isSessions ? "POST" : "GET")) return new Response("Method not allowed", { status: 405 });
  const expected = String(env.TREADMILL_KEY || env.MCP_PASSWORD || "").trim();
  const given = (request.headers.get("x-treadmill-key") || "").trim();
  if (!expected || !timingSafeEqual(given, expected)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: JSON_HDR });
  }

  if (isSessions) return saveSession(request, env);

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

/** Treadmill sessions started within the last `days` days, newest first. */
export async function listTreadmillSessions(env: any, days: number) {
  const since = Date.now() - days * 86400000;
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page: any = await env.OAUTH_KV.list({ prefix: SESSION_PREFIX, cursor });
    for (const k of page.keys) if (Date.parse(k.name.slice(SESSION_PREFIX.length)) >= since) keys.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  keys.sort().reverse();
  const values = await Promise.all(keys.slice(0, 50).map((k) => env.OAUTH_KV.get(k)));
  return values.filter(Boolean).map((v) => JSON.parse(v as string));
}
