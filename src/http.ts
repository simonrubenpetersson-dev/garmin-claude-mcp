// Small helpers shared by the two web apps: /treadmill/ (running) and /styrke/ (strength).
const BASE = "https://intervals.icu/api/v1";
export const JSON_HDR = { "content-type": "application/json;charset=utf-8", "cache-control": "no-store" };
export const LOG_TTL = 60 * 60 * 24 * 400; // logs and notes are kept ~13 months

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HDR });

export const servePage = (html: string) =>
  new Response(html, {
    headers: {
      "content-type": "text/html;charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Both apps use the same key, sent as x-treadmill-key. */
export function authorized(request: Request, env: any): boolean {
  const expected = String(env.TREADMILL_KEY || env.MCP_PASSWORD || "").trim();
  const given = (request.headers.get("x-treadmill-key") || "").trim();
  return !!expected && timingSafeEqual(given, expected);
}

export async function icu(env: any, path: string) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}` },
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
  return res.json() as Promise<any>;
}

/** intervals.icu dates are local to the athlete, so "today" must be too. */
export const localToday = (env: any) => new Date().toLocaleDateString("sv-SE", { timeZone: env.TIMEZONE || "Europe/Copenhagen" });

/** Reads a JSON body of at most `max` characters; null when it is too large or malformed. */
export async function readJson(request: Request, max: number): Promise<any> {
  const raw = await request.text();
  if (raw.length > max) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** All KV values under a prefix whose key passes `keep`, newest key first. Bulk reads: 100 keys per call. */
export async function readAll(env: any, prefix: string, keep: (rest: string) => boolean, limit = 400): Promise<any[]> {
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
