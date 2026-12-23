// Pure logic behind GET /treadmill/api/overview and the notes/board storage formats.
// No fetch and no KV in this file, so it can be tested with plain Node.
import { weekStart } from "../summary";

type Row = Record<string, any>;

export type Light = "green" | "yellow" | "red";
export interface RunNote {
  id: string; date: string; activityId?: string; sessionId?: string; workoutId?: number; name?: string;
  rpe: number | null; legs: number | null; pain: "none" | "mild" | "clear" | null; painWhere: string; text: string; updatedAt: string;
}
export interface PlanSession { day: string; text: string; kind?: string }
export interface PlanWeek { n: number; start: string; km: number; label?: string; sessions: PlanSession[] }
export interface Plan { goal: { name: string; date: string; target?: string }; weeks: PlanWeek[] }

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const r1 = (x: number) => Math.round(x * 10) / 10;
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
  key: string; date: string; start: string | null; name: string; km: number | null; min: number; hr: number | null; indoor: boolean;
  activityId: string | null; sessionIds: string[]; workoutIds: number[]; watchRpe: number | null; note: RunNote | null;
}

const MIN = 60000;

export function buildRuns(activities: Row[], sessions: Row[], notes: RunNote[]): Run[] {
  const free = sessions.filter((s) => (num(s.totalSecs) ?? 0) >= 60); // drops accidental starts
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
      km: m == null ? null : r1(m / 1000), min: Math.round((belt > 0 ? logs.reduce((t, s) => t + s.totalSecs, 0) : num(a.moving_time) ?? 0) / 60), hr: num(a.average_heartrate), indoor,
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
      hr: secs ? Math.round(hrs.reduce((t: number, x: any) => t + x.hr * x.secs, 0) / secs) : null, indoor: true,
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
