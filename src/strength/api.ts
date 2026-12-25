// Strength app: serves /styrke/ and its API. Sessions come from the intervals.icu calendar (type WeightTraining); what was lifted is kept in KV.
import page from "./app.html";
import { weekStart } from "../summary";
import { addDays } from "../treadmill/overview";
import { authorized, icu, json, localToday, LOG_TTL, readAll, readJson, servePage } from "../http";
import { cleanSession, plannedSessions, type StrengthSession } from "./log";

const PREFIX = "strength:session:"; // + ISO start time

/** Returns a Response for /styrke routes, or null when the path is not ours. */
export async function handleStrength(request: Request, env: any): Promise<Response | null> {
  const url = new URL(request.url), path = url.pathname;
  if (path === "/styrke") return Response.redirect(`${url.origin}/styrke/`, 301);
  if (path === "/styrke/") return servePage(page);
  if (!path.startsWith("/styrke/")) return null;

  const route = `${request.method} ${path.slice("/styrke/api/".length)}`;
  if (path !== "/styrke/api/overview" && path !== "/styrke/api/sessions") return new Response("Not found", { status: 404 });
  if (route !== "GET overview" && route !== "POST sessions") return new Response("Method not allowed", { status: 405 });
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  return route === "POST sessions" ? saveSession(request, env) : overview(env);
}

export function listStrengthSessions(env: any, days: number, limit = 200): Promise<StrengthSession[]> {
  const since = Date.now() - days * 86400000;
  return readAll(env, PREFIX, (iso) => Date.parse(iso) >= since, limit);
}

/** Saving again with the same start time replaces the session, so finished sessions can be corrected. `deleted: true` removes it. */
async function saveSession(request: Request, env: any): Promise<Response> {
  const body = await readJson(request, 200_000);
  if (body?.deleted === true && !isNaN(Date.parse(body.id ?? ""))) {
    await env.OAUTH_KV.delete(PREFIX + new Date(body.id).toISOString());
    return json({ ok: true });
  }
  const s = cleanSession(body, new Date().toISOString());
  if (!s) return json({ error: "invalid session" }, 400);
  await env.OAUTH_KV.put(PREFIX + s.id, JSON.stringify(s), { expirationTtl: LOG_TTL });
  return json({ ok: true, session: s });
}

async function overview(env: any): Promise<Response> {
  const today = localToday(env), monday = weekStart(today), errors: string[] = [];
  const safe = <T,>(what: string, p: Promise<T>, fallback: T) => p.catch((e: any) => { errors.push(`${what}: ${String(e?.message ?? e).slice(0, 120)}`); return fallback; });
  const [events, sessions] = await Promise.all([
    safe<any>("events", icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/events?oldest=${monday}&newest=${addDays(monday, 20)}`), []),
    safe<StrengthSession[]>("sessions", listStrengthSessions(env, 400), []),
  ]);
  const list: any[] = Array.isArray(events) ? events : [];
  return json({
    today, planned: plannedSessions(list, sessions), sessions,
    // the coming runs, so the app can say how close the next hard one is
    runs: list.filter((e) => e?.category === "WORKOUT" && /run/i.test(String(e.type ?? "")) && String(e.start_date_local) >= today)
      .map((e) => ({ date: String(e.start_date_local).slice(0, 10), name: String(e.name ?? "Løb") })),
    errors,
  });
}
