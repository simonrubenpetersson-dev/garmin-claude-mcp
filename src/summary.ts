// Turns raw intervals.icu activities + wellness into a compact training status.
// Pure functions only (no fetch), so the logic can be tested with plain Node.

export type Activity = Record<string, any>;
export type Wellness = Record<string, any>;

export interface SummaryOptions {
  today: string; // YYYY-MM-DD (athlete local date)
  weeks: number;
  maxHr?: number | null; // from sport settings or the caller; falls back to observed max
  recentWeeks?: number; // window for "recent" zone split and flags, default 4
}

const RUN_TYPES = new Set(["Run", "VirtualRun", "TrailRun"]);
const isRun = (a: Activity) => RUN_TYPES.has(a.type);
const isIndoor = (a: Activity) => a.type === "VirtualRun" || a.trainer === true;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const day = (a: Activity) => String(a.start_date_local ?? "").slice(0, 10);

export function paceStr(metersPerSec: number | null): string | null {
  if (!metersPerSec || metersPerSec <= 0) return null;
  const s = Math.round(1000 / metersPerSec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function addDays(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the ISO week containing iso (YYYY-MM-DD). */
export function weekStart(iso: string) {
  const d = new Date(iso + "T00:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0
  return addDays(iso, -dow);
}

function mean(xs: (number | null)[]) {
  const v = xs.filter((x): x is number => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function zoneSplit(acts: Activity[]) {
  let n = 0;
  for (const a of acts) if (Array.isArray(a.icu_hr_zone_times)) n = Math.max(n, a.icu_hr_zone_times.length);
  if (!n) return null;
  const secs = new Array(n).fill(0);
  for (const a of acts) {
    if (a.icu_ignore_hr || !Array.isArray(a.icu_hr_zone_times)) continue;
    a.icu_hr_zone_times.forEach((s: number, i: number) => { if (num(s)) secs[i] += s; });
  }
  const total = secs.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const pct = secs.map((s) => Math.round((s / total) * 100));
  const sum = (from: number, to: number) => Math.round((secs.slice(from, to).reduce((a, b) => a + b, 0) / total) * 100);
  return {
    totalMin: Math.round(total / 60),
    pctByZone: Object.fromEntries(pct.map((p, i) => [`Z${i + 1}`, p])),
    // intervals.icu default run HR zones are LTHR based: Z1-Z2 easy, Z3 moderate ("grey zone"), Z4+ threshold and above
    easyPct: sum(0, 2),
    moderatePct: sum(2, 3),
    hardPct: sum(3, n),
  };
}

export function summarizeTraining(activitiesIn: Activity[], wellnessIn: Wellness[], opts: SummaryOptions) {
  const recentWeeks = opts.recentWeeks ?? 4;
  const from = addDays(opts.today, -opts.weeks * 7 + 1);
  const recentFrom = addDays(opts.today, -recentWeeks * 7 + 1);
  const acts = (activitiesIn ?? [])
    .filter((a) => a && day(a) >= from && day(a) <= opts.today)
    .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
  const wellness = (wellnessIn ?? []).filter((w) => w?.id >= from && w?.id <= opts.today).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const recent = acts.filter((a) => day(a) >= recentFrom);

  const observedMaxHr = acts.reduce((m, a) => Math.max(m, num(a.max_heartrate) ?? 0), 0) || null;
  const maxHr = opts.maxHr ?? observedMaxHr;
  const lthr = acts.map((a) => num(a.lthr)).filter((x) => x != null).pop() ?? null;

  // --- weekly volume (every week in range, also empty ones) ---
  const weeks: Record<string, any> = {};
  for (let w = weekStart(from); w <= opts.today; w = addDays(w, 7)) {
    weeks[w] = { week: w, sessions: 0, runs: 0, runKm: 0, runMin: 0, totalMin: 0, load: 0, longestRunKm: 0, types: {} as Record<string, number> };
  }
  for (const a of acts) {
    const w = weeks[weekStart(day(a))];
    if (!w) continue;
    const min = (num(a.moving_time) ?? 0) / 60;
    w.sessions++;
    w.totalMin += min;
    w.load += num(a.icu_training_load) ?? 0;
    w.types[a.type] = (w.types[a.type] ?? 0) + 1;
    if (isRun(a)) {
      const km = (num(a.distance) ?? 0) / 1000;
      w.runs++;
      w.runKm += km;
      w.runMin += min;
      w.longestRunKm = Math.max(w.longestRunKm, km);
    }
  }
  const weekly = Object.values(weeks).map((w: any) => ({
    ...w, runKm: r1(w.runKm), runMin: Math.round(w.runMin), totalMin: Math.round(w.totalMin), load: Math.round(w.load), longestRunKm: r1(w.longestRunKm),
  }));

  // --- fitness (CTL / ATL / TSB) ---
  const withCtl = wellness.filter((w) => num(w.ctl) != null);
  const last = withCtl[withCtl.length - 1];
  const ctlAt = (iso: string) => { const w = [...withCtl].reverse().find((x) => x.id <= iso); return w ? r1(w.ctl) : null; };
  const fitness = last ? {
    date: last.id,
    ctl: r1(last.ctl),
    atl: r1(last.atl),
    tsb: r1(last.ctl - last.atl),
    rampRate: num(last.rampRate) != null ? r1(last.rampRate) : null,
    ctlTrend: weekly.map((w) => ({ week: w.week, ctl: ctlAt(addDays(w.week, 6) > opts.today ? opts.today : addDays(w.week, 6)) })),
    peakCtl: withCtl.reduce((m, w) => (w.ctl > m.ctl ? { date: w.id, ctl: r1(w.ctl) } : m), { date: null as string | null, ctl: -1 }),
  } : null;

  // --- runs ---
  const runs = acts.filter(isRun);
  const runRow = (a: Activity) => ({
    id: a.id, date: day(a), name: a.name, indoor: isIndoor(a),
    km: r2((num(a.distance) ?? 0) / 1000), min: Math.round((num(a.moving_time) ?? 0) / 60),
    pace: paceStr(num(a.average_speed)), gap: paceStr(num(a.gap)),
    avgHr: num(a.average_heartrate), maxHr: num(a.max_heartrate), load: num(a.icu_training_load),
  });
  const longest = runs.reduce<Activity | null>((m, a) => (!m || (a.distance ?? 0) > (m.distance ?? 0) ? a : m), null);

  // Aerobic efficiency: outdoor, steady runs >= 20 min with avg HR <= 82 % of max.
  // EF = metres per minute (grade adjusted when available) per heartbeat. Higher is fitter.
  const efRuns = runs
    .filter((a) => !isIndoor(a) && (num(a.moving_time) ?? 0) >= 1200 && num(a.average_heartrate) && (!maxHr || a.average_heartrate <= 0.82 * maxHr))
    .map((a) => {
      const v = num(a.gap) ?? num(a.average_speed) ?? 0;
      return { date: day(a), id: a.id, pace: paceStr(v), avgHr: a.average_heartrate, ef: v > 0 ? r2((v * 60) / a.average_heartrate) : null };
    })
    .filter((x) => x.ef != null);
  const half = Math.floor(efRuns.length / 2);
  const efFirst = mean(efRuns.slice(0, half).map((x) => x.ef));
  const efLast = mean(efRuns.slice(half).map((x) => x.ef));
  const aerobicEfficiency = {
    rule: `outdoor runs >= 20 min with avg HR <= ${maxHr ? Math.round(0.82 * maxHr) : "?"} bpm; EF = (m/min) / bpm, grade adjusted`,
    runs: efRuns.slice(-8),
    changePct: efRuns.length >= 4 && efFirst && efLast ? r1(((efLast - efFirst) / efFirst) * 100) : null,
  };

  // --- wellness ---
  const wAvg = (rows: Wellness[]) => {
    const pick = (k: string) => mean(rows.map((w) => num(w[k])));
    const sleep = pick("sleepSecs");
    const r = (x: number | null) => (x == null ? null : r1(x));
    return {
      daysWithData: rows.filter((w) => num(w.restingHR) != null || num(w.hrv) != null || num(w.sleepSecs) != null).length,
      restingHR: r(pick("restingHR")), hrv: r(pick("hrv")), sleepH: sleep == null ? null : r1(sleep / 3600),
      sleepScore: r(pick("sleepScore")), readiness: r(pick("readiness")),
    };
  };
  const wellnessOut = {
    last7d: wAvg(wellness.filter((w) => w.id > addDays(opts.today, -7))),
    last28d: wAvg(wellness.filter((w) => w.id > addDays(opts.today, -28))),
  };

  // --- zones ---
  const zones = { recent: zoneSplit(recent), period: zoneSplit(acts), runsRecent: zoneSplit(recent.filter(isRun)) };

  // --- flags: short, factual observations a coach should look at ---
  const flags: string[] = [];
  if (fitness && fitness.tsb < -25) flags.push(`High fatigue: TSB ${fitness.tsb}`);
  if (fitness?.rampRate != null && fitness.rampRate > 8) flags.push(`Fast CTL ramp: ${fitness.rampRate}/week`);
  const zr = zones.runsRecent;
  if (zr && zr.totalMin >= 60 && zr.easyPct < 60) flags.push(`Only ${zr.easyPct}% of recent run time in Z1-Z2 (polarized target ~75-80%)`);
  const recentLong = recent.filter(isRun).reduce((m, a) => Math.max(m, (a.distance ?? 0) / 1000), 0);
  if (runs.length && recentLong < 10) flags.push(`No run >= 10 km in the last ${recentWeeks} weeks (longest ${r1(recentLong)} km)`);
  const recentWeekly = weekly.filter((w) => w.week >= weekStart(recentFrom));
  const sessPerWeek = recentWeekly.length ? r1(recentWeekly.reduce((a, w) => a + w.sessions, 0) / recentWeekly.length) : 0;
  if (observedMaxHr && opts.maxHr && observedMaxHr > opts.maxHr) flags.push(`Observed max HR ${observedMaxHr} exceeds configured ${opts.maxHr}`);
  if (wellnessOut.last7d.daysWithData === 0) flags.push("No sleep/HRV/resting HR in the last 7 days");

  return {
    period: { from, to: opts.today, weeks: opts.weeks, activities: acts.length },
    athlete: { maxHr, maxHrSource: opts.maxHr ? "settings" : "observed", observedMaxHr, lthr },
    fitness,
    recent: { weeks: recentWeeks, sessionsPerWeek: sessPerWeek, runs: recent.filter(isRun).map(runRow), other: recent.filter((a) => !isRun(a)).map((a) => ({ id: a.id, date: day(a), type: a.type, name: a.name, min: Math.round((num(a.moving_time) ?? 0) / 60), avgHr: num(a.average_heartrate), load: num(a.icu_training_load) })) },
    weekly,
    zones,
    longestRun: longest ? runRow(longest) : null,
    aerobicEfficiency,
    wellness: wellnessOut,
    flags,
  };
}
