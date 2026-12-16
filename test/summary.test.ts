// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeTraining, weekStart, paceStr } from "../src/summary.ts";

const run = (date: string, km: number, min: number, hr: number, extra: Record<string, any> = {}) => ({
  id: "i" + date, type: "Run", name: "Run", start_date_local: date + "T17:00:00",
  distance: km * 1000, moving_time: min * 60, average_speed: (km * 1000) / (min * 60),
  average_heartrate: hr, max_heartrate: hr + 15, icu_training_load: Math.round(min * 1.2),
  icu_hr_zone_times: [min * 30, min * 30, 0, 0, 0, 0, 0], lthr: 175, ...extra,
});

test("helpers", () => {
  assert.equal(weekStart("2026-12-16"), "2026-12-14"); // Wednesday -> Monday
  assert.equal(weekStart("2026-12-14"), "2026-12-14");
  assert.equal(weekStart("2026-12-20"), "2026-12-14"); // Sunday
  assert.equal(paceStr(1000 / 300), "5:00");
  assert.equal(paceStr(0), null);
});

test("weekly volume, longest run, zones and fitness", () => {
  const acts = [
    run("2026-11-20", 8, 48, 140),
    run("2026-12-01", 6, 33, 172, { icu_hr_zone_times: [0, 0, 600, 1380, 0, 0, 0] }),
    run("2026-12-10", 12, 70, 141),
    { id: "x", type: "WeightTraining", name: "Styrke", start_date_local: "2026-12-11T10:00:00", moving_time: 3600, icu_training_load: 20 },
    run("2025-01-01", 30, 200, 150), // outside window, must be ignored
  ];
  const wellness = [
    { id: "2026-12-15", ctl: 10, atl: 14, rampRate: 1.2, restingHR: 50, sleepSecs: 7.5 * 3600 },
    { id: "2026-12-16", ctl: 10.4, atl: 12, rampRate: 1.3, restingHR: 48, sleepSecs: 6.5 * 3600, hrv: 60 },
  ];
  const s = summarizeTraining(acts, wellness, { today: "2026-12-16", weeks: 6, maxHr: 197 });
  assert.equal(s.period.activities, 4);
  assert.equal(s.longestRun?.km, 12);
  const wk = s.weekly.find((w) => w.week === "2026-12-07")!;
  assert.equal(wk.sessions, 2);
  assert.equal(wk.runKm, 12);
  assert.deepEqual(wk.types, { Run: 1, WeightTraining: 1 });
  assert.equal(s.weekly[s.weekly.length - 1].week, "2026-12-14"); // empty current week is still listed
  assert.equal(s.fitness?.tsb, -1.6);
  assert.equal(s.wellness.last7d.sleepH, 7);
  assert.equal(s.wellness.last7d.restingHR, 49);
  assert.equal(s.athlete.maxHr, 197);
  assert.ok(s.zones.recent);
  assert.equal(s.zones.recent!.easyPct + s.zones.recent!.moderatePct + s.zones.recent!.hardPct, 100);
  assert.equal(s.recent.other[0].type, "WeightTraining");
});

test("aerobic efficiency only uses easy outdoor runs and shows improvement", () => {
  const acts = [
    run("2026-10-01", 8, 52, 140),
    run("2026-10-08", 8, 51, 140),
    run("2026-10-15", 8, 30, 185), // hard -> excluded
    run("2026-10-22", 8, 46, 140, { type: "VirtualRun" }), // treadmill -> excluded
    run("2026-11-01", 8, 46, 140),
    run("2026-11-08", 8, 45, 140),
  ];
  const s = summarizeTraining(acts, [], { today: "2026-12-16", weeks: 12, maxHr: 197 });
  assert.equal(s.aerobicEfficiency.runs.length, 4);
  assert.ok((s.aerobicEfficiency.changePct ?? 0) > 10);
  assert.equal(s.fitness, null);
  assert.ok(s.flags.some((f) => f.includes("No sleep")));
});

test("falls back to observed max HR and flags low easy share", () => {
  const acts = [1, 3, 5, 8, 10, 12].map((d) =>
    run(`2026-12-${String(d).padStart(2, "0")}`, 6, 30, 170, { max_heartrate: 193, icu_hr_zone_times: [100, 100, 600, 900, 100, 0, 0] }));
  const s = summarizeTraining(acts, [], { today: "2026-12-16", weeks: 4 });
  assert.equal(s.athlete.maxHr, 193);
  assert.equal(s.athlete.maxHrSource, "observed");
  assert.ok(s.flags.some((f) => f.includes("Z1-Z2")));
  assert.ok(s.flags.some((f) => f.includes("No run >= 10 km")));
});
