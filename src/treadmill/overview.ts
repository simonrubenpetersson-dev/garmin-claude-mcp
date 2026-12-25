// Pure logic behind GET /treadmill/api/overview and the notes/board storage formats.
// No fetch and no KV in this file, so it can be tested with plain Node.
import { weekStart } from "../summary";

type Row = Record<string, any>;

export type Light = "green" | "yellow" | "red";
export interface RunNote {
  id: string; date: string; activityId?: string; sessionId?: string; workoutId?: number; name?: string;
  rpe: number | null; legs: number | null; pain: "none" | "mild" | "clear" | null; painWhere: string; text: string; updatedAt: string;
}
export interface PlanSession { day: string; text: string; kind?: string; km?: number; min?: number }
export interface PlanWeek { n: number; start: string; km: number; label?: string; sessions: PlanSession[] }
export interface PlanPhase { name: string; from: number; to: number; purpose?: string }
export interface Plan { goal: { name: string; date: string; target?: string }; phases?: PlanPhase[]; weeks: PlanWeek[] }

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const r1 = (x: number) => Math.round(x * 10) / 10;
/** A belt measurement (nobody on the belt) is stored like a session but is not a run. */
const isRun = (s: Row) => s?.kind !== "calibration";
const RUN_TYPES = new Set(["Run", "VirtualRun", "TrailRun"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(iso: string, n: number) {
  return new Date(Date.parse(iso + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
}

// ---------- notes ----------

const intIn = (x: unknown, lo: number, hi: number) => (Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi ? (x as number) : null);
const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");

/** Validates a note from the app. Returns null when it is malformed; `empty` when there is nothing left to keep. */
export function cleanNote(b: any, now: string): { note: RunNote; empty: boolean } | null {
  if (!b || typeof b !== "object" || typeof b.id !== "string" || !/^[\w:.-]{1,60}$/.test(b.id)) return null;
  if (typeof b.date !== "string" || !DATE.test(b.date) || isNaN(Date.parse(b.date))) return null;
  const pain = ["none", "mild", "clear"].includes(b.pain) ? b.pain : null;
  const note: RunNote = {
    id: b.id, date: b.date,
    activityId: str(b.activityId, 60) || undefined, sessionId: str(b.sessionId, 60) || undefined,
    workoutId: num(b.workoutId) ?? undefined, name: str(b.name, 120) || undefined,
    rpe: intIn(b.rpe, 1, 10), legs: intIn(b.legs, 1, 5), pain,
    painWhere: pain && pain !== "none" ? str(b.painWhere, 200) : "", text: str(b.text, 2000), updatedAt: now,
  };
  return { note, empty: note.rpe == null && note.legs == null && note.pain == null && !note.text };
}

// ---------- workout description ----------

/** Splits the coach's description into the purpose ("FORMÅL"), the numbered how-to steps and a closing remark. */
export function splitDescription(desc: unknown): { why: string; how: string[]; tip: string } {
  const lines = String(desc ?? "").split(/\r?\n/).map((l) => l.trim());
  const why: string[] = [], how: string[] = [], tip: string[] = [];
  let part: "why" | "how" = "why";
  for (const l of lines) {
    if (!l) continue;
    if (/^[-*]\s/.test(l)) break; // structured steps start here
    if (/^SÅDAN GØR DU/i.test(l)) { part = "how"; continue; }
    const n = /^\d+[).]\s*(.+)$/.exec(l);
    if (n) { part = "how"; how.push(n[1]); continue; }
    if (/^Samlet:/i.test(l) || /\b\d+\s*x$/i.test(l)) continue; // total time and repeat headers
    if (part === "why") why.push(l.replace(/^FORMÅL:\s*/i, ""));
    else tip.push(l);
  }
  return { why: why.join(" "), how, tip: tip.join(" ") };
}

// ---------- runs: watch activity + treadmill log + note = one run ----------

export interface Run {
  key: string; date: string; start: string | null; name: string; km: number | null; min: number; hr: number | null; maxHr: number | null; elev: number | null;
  /** seconds in easy (Z1-Z2), moderate (Z3) and hard (Z4+) */
  zones: [number, number, number] | null; indoor: boolean;
  activityId: string | null; sessionIds: string[]; workoutIds: number[]; watchRpe: number | null; note: RunNote | null;
}

const MIN = 60000;

function zoneSecs(z: unknown): [number, number, number] | null {
  if (!Array.isArray(z) || z.length < 4) return null;
  const sum = (a: number, b?: number) => z.slice(a, b).reduce((t: number, x) => t + (num(x) ?? 0), 0);
  const out: [number, number, number] = [sum(0, 2), sum(2, 3), sum(3)];
  return out[0] + out[1] + out[2] > 0 ? out : null;
}

export function buildRuns(activities: Row[], sessions: Row[], notes: RunNote[]): Run[] {
  const free = sessions.filter((s) => isRun(s) && (num(s.totalSecs) ?? 0) >= 60); // drops accidental starts
  const runs: Run[] = [];
  const day = (a: Row) => String(a.start_date_local ?? "").slice(0, 10);

  for (const a of activities) {
    if (!RUN_TYPES.has(a.type)) continue;
    const indoor = a.type === "VirtualRun" || a.trainer === true;
    const t0 = Date.parse(a.start_date ?? ""), t1 = t0 + (num(a.elapsed_time) ?? num(a.moving_time) ?? 0) * 1000;
    // Every belt log that overlaps the watch recording belongs to it (a stopped and restarted workout gives two).
    const logs: Row[] = [];
    if (indoor && !isNaN(t0)) {
      for (let i = free.length - 1; i >= 0; i--) {
        const s0 = Date.parse(free[i].startedAt), s1 = s0 + free[i].totalSecs * 1000;
        if (s0 < t1 + 5 * MIN && s1 > t0 - 5 * MIN) logs.push(...free.splice(i, 1));
      }
      logs.sort((x, y) => (x.startedAt < y.startedAt ? -1 : 1));
    }
    // The belt's own distance (and its time, so the pace fits) beats the watch indoors, but only if the belt was connected all the way
    const belt = logs.length && logs.every((s) => s.beltConnected) ? logs.reduce((m, s) => m + (num(s.meters) ?? 0), 0) : 0;
    const m = belt > 0 ? belt : num(a.distance);
    runs.push({
      key: String(a.id), date: day(a), start: a.start_date ?? null,
      name: logs[0]?.name && logs[0].name !== "Eget pas" ? logs[0].name : a.name || "Løb",
      km: m == null ? null : r1(m / 1000), min: Math.round((belt > 0 ? logs.reduce((t, s) => t + s.totalSecs, 0) : num(a.moving_time) ?? 0) / 60), hr: num(a.average_heartrate),
      maxHr: num(a.max_heartrate), elev: indoor || num(a.total_elevation_gain) == null ? null : Math.round(a.total_elevation_gain), zones: zoneSecs(a.icu_hr_zone_times), indoor,
      activityId: String(a.id), sessionIds: logs.map((s) => String(s.id)), workoutIds: logs.map((s) => num(s.workoutId)).filter((x): x is number => x != null),
      watchRpe: num(a.icu_rpe), note: null,
    });
  }
  // Belt logs the watch has not delivered (yet)
  for (const s of free) {
    const hrs = (Array.isArray(s.steps) ? s.steps : []).filter((x: any) => num(x?.hr) && num(x?.secs));
    const secs = hrs.reduce((t: number, x: any) => t + x.secs, 0);
    runs.push({
      key: String(s.id), date: String(s.date ?? s.startedAt).slice(0, 10), start: s.startedAt, name: s.name || "Løbebånd",
      km: num(s.meters) == null ? null : r1(s.meters / 1000), min: Math.round(s.totalSecs / 60),
      hr: secs ? Math.round(hrs.reduce((t: number, x: any) => t + x.hr * x.secs, 0) / secs) : null,
      maxHr: null, elev: null, zones: null, indoor: true,
      activityId: null, sessionIds: [String(s.id)], workoutIds: num(s.workoutId) != null ? [s.workoutId] : [], watchRpe: null, note: null,
    });
  }
  // Oldest first so the newest edit wins if a run was noted both before and after the watch synced
  for (const n of [...notes].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))) {
    const refs = [n.id, n.activityId, n.sessionId].filter(Boolean) as string[];
    const hit = runs.find((r) => [r.key, ...r.sessionIds].some((id) => refs.includes(id)));
    if (hit) hit.note = n;
  }
  return runs.sort((a, b) => ((a.start ?? a.date) < (b.start ?? b.date) ? 1 : -1));
}

// ---------- calendar workouts ----------

export function buildWorkouts(events: Row[], runs: Run[]) {
  const taken = new Set<string>();
  return events
    .filter((e) => e?.category === "WORKOUT" && /run/i.test(String(e.type ?? "")))
    .map((e) => {
      const date = String(e.start_date_local ?? "").slice(0, 10);
      const planned = (num(e.moving_time) ?? num(e.workout_doc?.duration) ?? 0) / 60;
      const enough = (r: Run) => !taken.has(r.key) && r.min >= planned * 0.5;
      const by = runs.find((r) => e.paired_activity_id != null && r.activityId === String(e.paired_activity_id))
        ?? runs.find((r) => enough(r) && r.workoutIds.includes(e.id))
        ?? runs.find((r) => enough(r) && r.date === date && !r.workoutIds.length);
      if (by) taken.add(by.key);
      return {
        id: e.id, date, name: e.name ?? "Pas", moving_time: e.moving_time ?? null, ...splitDescription(e.description),
        // "75 sek. inkl. båndets omstilling": the coach already allowed for the belt, so the clock must not wait for it
        beltIncluded: /inkl(\.|usiv)?\s+båndets/i.test(String(e.description ?? "")),
        doneBy: by?.key ?? null,
        workout_doc: e.workout_doc ? { steps: e.workout_doc.steps ?? [], duration: e.workout_doc.duration ?? null } : null,
      };
    })
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

// ---------- weeks ----------

export function buildWeeks(plan: Plan | null, runs: Run[], today: string) {
  const rows: (PlanWeek & { doneKm: number; doneRuns: number })[] = [];
  const done = (start: string) => {
    const rs = runs.filter((r) => r.date >= start && r.date < addDays(start, 7));
    return { doneKm: r1(rs.reduce((m, r) => m + (r.km ?? 0), 0)), doneRuns: rs.length };
  };
  if (plan?.weeks?.length) for (const w of plan.weeks) rows.push({ ...w, ...done(w.start) });
  else for (let i = -3; i <= 0; i++) { const s = addDays(weekStart(today), i * 7); rows.push({ n: 0, start: s, km: 0, sessions: [], ...done(s) }); }
  return rows;
}

// ---------- heart rate at 10 km/h, 1 % ----------

/**
 * One point per date. Best source first: a value set by the coach, the app's own minute 5-10 check,
 * and last the average of a whole step of at least 5 min at 10 km/h (method "step": not directly comparable).
 */
export function buildHrChecks(sessions: Row[], coach: Row[]) {
  const by: Record<string, { date: string; hr: number; method: "coach" | "check" | "step" }> = {};
  const rank = { step: 0, check: 1, coach: 2 };
  const put = (date: string, hr: number | null, method: "coach" | "check" | "step") => {
    if (!hr || !DATE.test(date)) return;
    if (!by[date] || rank[method] > rank[by[date].method]) by[date] = { date, hr: Math.round(hr), method };
  };
  for (const s of sessions) {
    const date = String(s.date ?? "").slice(0, 10);
    put(date, num(s.hrCheck?.hr), "check");
    for (const st of Array.isArray(s.steps) ? s.steps : [])
      if (Math.abs((num(st?.beltSpeed) ?? 0) - 10) <= 0.1 && Math.abs((num(st?.beltIncline) ?? 0) - 1) <= 0.2 && st.secs >= 300) put(date, num(st.hr), "step");
  }
  for (const c of coach) put(String(c?.date ?? ""), num(c?.hr), "coach");
  return Object.values(by).sort((a, b) => (a.date < b.date ? -1 : 1));
}

// ---------- one run in detail: route, km splits and a heart rate curve from the watch streams ----------

export interface RunDetail {
  route: [number, number][]; // lat, lng
  splits: { km: number; secs: number; m: number; hr: number | null; elev: number | null }[];
  curve: [number, number | null, number | null][]; // metres, bpm, altitude
}

export function buildDetail(raw: unknown): RunDetail {
  const s: Record<string, any> = {};
  if (Array.isArray(raw)) for (const x of raw) if (x?.type) s[x.type] = x;
  const t: number[] = s.time?.data ?? [], d: number[] = s.distance?.data ?? [], hr: number[] = s.heartrate?.data ?? [], alt: number[] = s.altitude?.data ?? [];
  const n = Math.min(t.length, d.length);
  const out: RunDetail = { route: [], splits: [], curve: [] };

  // intervals.icu keeps latitudes in data and longitudes in data2; accept [lat, lng] pairs too
  const ll = s.latlng, pts: [number, number][] = [];
  for (let i = 0; i < (ll?.data?.length ?? 0); i++) {
    const p = Array.isArray(ll.data[i]) ? ll.data[i] : [ll.data[i], ll.data2?.[i]];
    if (Number.isFinite(p[0]) && Number.isFinite(p[1]) && (p[0] !== 0 || p[1] !== 0)) pts.push([Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]);
  }
  const every = Math.max(1, Math.ceil(pts.length / 240));
  out.route = pts.filter((_, i) => i % every === 0 || i === pts.length - 1);

  const mean = (a: number[], i: number, j: number) => {
    let sum = 0, k = 0;
    for (let x = i; x < j; x++) if (Number.isFinite(a[x]) && a[x] > 0) { sum += a[x]; k++; }
    return k ? Math.round(sum / k) : null;
  };
  let from = 0;
  for (let i = 1; i < n; i++) {
    const m = d[i] - d[from], last = i === n - 1;
    if (d[i] < (out.splits.length + 1) * 1000 && !last) continue;
    if (m >= 100) out.splits.push({ km: out.splits.length + 1, secs: t[i] - t[from], m: Math.round(m), hr: mean(hr, from, i + 1), elev: Number.isFinite(alt[i]) && Number.isFinite(alt[from]) ? Math.round(alt[i] - alt[from]) : null });
    from = i;
  }
  const win = Math.max(1, Math.ceil(n / 120));
  for (let i = 0; i < n; i += win) out.curve.push([Math.round(d[i]), mean(hr, i, Math.min(n, i + win)), Number.isFinite(alt[i]) ? Math.round(alt[i]) : null]);
  return out;
}

// ---------- how fast the belt changes ----------

/** Every measured belt change, newest first: size of the change and seconds until the belt was there. */
export function rampLog(sessions: Row[], max = 80) {
  const out: { date: string; dv: number; di: number; speedSecs: number | null; inclineSecs: number | null }[] = [];
  for (const s of sessions) for (const st of Array.isArray(s.steps) ? s.steps : []) {
    const r = st?.ramp;
    if (!r || r.how !== "reached" || !r.from) continue;
    const dv = r1((num(st.targetSpeed) ?? 0) - (num(r.from.speed) ?? 0)), di = r1((num(st.targetIncline) ?? 0) - (num(r.from.incline) ?? 0));
    out.push({ date: String(s.date ?? s.startedAt).slice(0, 10), dv, di, speedSecs: num(r.speedSecs), inclineSecs: num(r.inclineSecs) });
    if (out.length >= max) return out;
  }
  return out;
}
