// Pure logic for the strength app's log and calendar sessions. No fetch and no KV, so plain Node can test it.
type Row = Record<string, any>;

export interface StrengthSet { kg: number | null; reps: number | null; secs?: number; rir: number | null; at?: string }
export interface StrengthExercise { slot: string; name: string; perSide?: boolean; sets: StrengthSet[] }
export interface StrengthSession {
  id: string; date: string; startedAt: string; name: string; eventId?: number; totalSecs: number;
  exercises: StrengthExercise[];
  rpe: number | null; legs: number | null; pain: "none" | "mild" | "clear" | null; painWhere: string; text: string; updatedAt: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
const numIn = (x: unknown, lo: number, hi: number) => (typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi ? x : null);
const intIn = (x: unknown, lo: number, hi: number) => { const n = numIn(x, lo, hi); return n != null && Number.isInteger(n) ? n : null; };

/** Is this calendar event a strength session? */
export const isStrength = (e: Row) => e?.category === "WORKOUT" && /weight|strength/i.test(String(e.type ?? ""));

/** Validates a finished session from the app. Null when malformed. Sets without reps and time are dropped. */
export function cleanSession(b: any, now: string): StrengthSession | null {
  if (!b || typeof b !== "object" || !Array.isArray(b.exercises) || b.exercises.length > 40) return null;
  const started = Date.parse(b.startedAt ?? "");
  if (isNaN(started) || typeof b.date !== "string" || !DATE.test(b.date) || isNaN(Date.parse(b.date))) return null;
  const exercises: StrengthExercise[] = [];
  for (const x of b.exercises) {
    const name = str(x?.name, 80);
    if (!name || !Array.isArray(x.sets)) return null;
    const sets = x.sets.slice(0, 30).map((s: any): StrengthSet => ({
      kg: numIn(s?.kg, 0, 1000), reps: intIn(s?.reps, 0, 200), secs: intIn(s?.secs, 1, 3600) ?? undefined, rir: intIn(s?.rir, 0, 10), at: str(s?.at, 30) || undefined,
    })).filter((s: StrengthSet) => s.reps != null || s.secs != null);
    if (sets.length) exercises.push({ slot: str(x.slot, 4), name, perSide: x.perSide === true || undefined, sets });
  }
  if (!exercises.length) return null;
  const pain = ["none", "mild", "clear"].includes(b.pain) ? b.pain : null;
  const iso = new Date(started).toISOString();
  return {
    id: iso, date: b.date, startedAt: iso, name: str(b.name, 120) || "Styrke", eventId: intIn(b.eventId, 1, 1e12) ?? undefined,
    totalSecs: intIn(b.totalSecs, 0, 6 * 3600) ?? 0, exercises,
    rpe: intIn(b.rpe, 1, 10), legs: intIn(b.legs, 1, 5), pain, painWhere: pain && pain !== "none" ? str(b.painWhere, 200) : "", text: str(b.text, 2000), updatedAt: now,
  };
}

/** Planned strength sessions from the calendar, each with the log that completed it. */
export function plannedSessions(events: Row[], logs: StrengthSession[]) {
  const taken = new Set<string>();
  return events.filter(isStrength).map((e) => {
    const date = String(e.start_date_local ?? "").slice(0, 10);
    const by = logs.find((l) => l.eventId === e.id) ?? logs.find((l) => l.eventId == null && l.date === date && !taken.has(l.id));
    if (by) taken.add(by.id);
    return { id: e.id as number, date, name: String(e.name ?? "Styrke"), text: String(e.description ?? ""), doneBy: by?.id ?? null };
  }).sort((a, b) => (a.date < b.date ? -1 : 1));
}
