import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The running app's newer logic: speed in both units, and how long the belt takes to reach a step.
const html = readFileSync(new URL("../src/treadmill/app.html", import.meta.url), "utf8");
const ctx: any = {};
vm.runInNewContext(/<script id="core">([\s\S]*?)<\/script>/.exec(html)![1], ctx);
const TM = ctx.TM;
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
const st = (label: string, secs: number, speed: number, incline: number, extra = {}) => ({ label, secs, meters: 0, speed, incline, hint: "", src: "", rep: "", group: "", ...extra });

test("a speed is written as km/h and pace, also for walking and in the coach's text", () => {
  assert.equal(TM.both(10.5), "10,5 km/t (5:43/km)");
  assert.equal(TM.both(6), "6 km/t (10:00/km)");
  assert.equal(TM.both(0), "–");
  assert.equal(TM.bothRange(9.5, 10), "9,5–10 km/t (6:19–6:00/km)");
  assert.equal(TM.addPace("Løb 5 min ved 10,5 km/t."), "Løb 5 min ved 10,5 km/t (5:43/km).");
  assert.equal(TM.addPace("Hold 5:00/km til sidst"), "Hold 12 km/t (5:00/km) til sidst");
  assert.equal(TM.addPace("Bliv på farten, eller gå 0,5 km/t ned."), "Bliv på farten, eller gå 0,5 km/t ned.");
  const twice = TM.addPace(TM.addPace("Gå 6 km/t, løb 9,5-10 km/t (6:19–6:00/km)."));
  assert.equal(twice, "Gå 6 km/t (10:00/km), løb 9,5-10 km/t (6:19–6:00/km).");
});

// Drives a simulated belt: speed and incline as functions of the seconds since the command
function drive(to: any, speed: (t: number) => number, incline: ((t: number) => number) | null, silentFrom = Infinity) {
  const r = TM.rampNew({ speed: 6, incline: 1 }, to, true);
  for (let t = 0; t <= 200; t += 0.5) {
    const seen = Math.min(t, silentFrom);
    if (TM.rampTick(r, { speed: speed(seen), incline: incline ? incline(seen) : null }, t - seen, t)) return { ...plain(r), over: t };
  }
  return null;
}

test("the step's clock starts when both speed and incline have been at the target for two seconds", () => {
  const r = drive({ speed: 10, incline: 7 }, (t) => Math.min(10, 6 + t / 4), (t) => Math.min(7, 1 + t / 5))!;
  assert.equal(r.how, "reached");
  assert.equal(r.v, 15); // 9,7 km/h
  assert.equal(r.i, 27.5); // 6,5 %
  assert.equal(r.ready, 27.5);
  assert.equal(r.over, 29.5);
});

test("a speed that only passes the target does not count", () => {
  const r = drive({ speed: 10, incline: 1 }, (t) => (t < 5 ? 6 : t < 6 ? 10 : t < 20 ? 12 : 10), () => 1)!;
  assert.equal(r.v, 20);
});

test("a belt that never gets there, goes silent or sends no incline does not lock the session", () => {
  const slow = drive({ speed: 14, incline: 7 }, () => 9, () => 3)!;
  assert.deepEqual([slow.how, slow.ready], ["timeout", TM.RAMP.giveUp]);
  const silent = drive({ speed: 14, incline: 7 }, () => 9, () => 3, 10)!;
  assert.deepEqual([silent.how, silent.ready], ["nodata", 10]);
  const flat = drive({ speed: 10, incline: 7 }, (t) => (t < 8 ? 6 : 10), null)!;
  assert.deepEqual([flat.how, flat.ready], ["reached", 8]);
});

test("changing the target by hand starts the measurement over and keeps it out of the averages", () => {
  const r = TM.rampNew({ speed: 6, incline: 1 }, { speed: 14, incline: 1 }, true);
  TM.rampTick(r, { speed: 13.8, incline: 1 }, 0, 10);
  TM.rampRetarget(r, { speed: 12, incline: 1 });
  assert.equal(r.vs, null);
  TM.rampTick(r, { speed: 12, incline: 1 }, 0, 15);
  assert.equal(TM.rampTick(r, { speed: 12, incline: 1 }, 0, 17), true);
  assert.equal(r.how, "adjusted");
});

test("the belt's pace is learned from five changes or more, up and down apart", () => {
  const up = { dv: 8, di: 6, speedSecs: 16, inclineSecs: 30 }, down = { dv: -8, di: -6, speedSecs: 24, inclineSecs: 18 };
  assert.equal(TM.rampModel([up, down, up, down]), null);
  const m = TM.rampModel([up, down, up, down, up]);
  assert.deepEqual(plain(m), { n: 5, vUp: 2, vDown: 3, iUp: 5, iDown: 3 });
  assert.equal(TM.rampSecs(m, 4, 6), 30); // the incline is the slow one
  assert.equal(TM.rampSecs(m, -8, 0), 24);
  assert.equal(TM.rampSecs(null, 8, 6), 0);
});

test("only hard steps that are faster or steeper than the step before wait for the belt", () => {
  const steps = [st("Opvarmning", 600, 9.5, 1), st("Bakke hårdt", 120, 11, 7), st("Pause", 120, 6, 1), st("Bakke hårdt", 120, 11, 7), st("Nedjog", 300, 8.5, 1)];
  assert.deepEqual(plain(TM.waits(steps)), [false, true, false, true, false]);
  assert.deepEqual(plain(TM.waits(TM.calibration())), [false, true, true, true, true, true, true]);
  assert.equal(TM.blocks([steps[0], steps[1], steps[2], steps[1], steps[2], steps[4]])[1].n, 2);
});

test("the result splits each interval into time up, time at target and time down", () => {
  const log = [
    { label: "Opvarmning", secs: 600, targetSpeed: 9.5, targetIncline: 1 },
    { label: "Bakke", rep: "1/2", secs: 150, targetSpeed: 11, targetIncline: 7, waited: true, effectiveSecs: 120, ramp: { readySecs: 30, how: "reached" } },
    { label: "Pause", secs: 120, targetSpeed: 6, targetIncline: 1, ramp: { readySecs: 22, how: "reached" } },
    { label: "Bakke", rep: "2/2", secs: 210, targetSpeed: 11, targetIncline: 7, waited: true, effectiveSecs: 120, ramp: { readySecs: 90, how: "timeout" } },
  ];
  assert.deepEqual(plain(TM.rampRows(log)).map((r: any) => [r.up, r.eff, r.down, r.how]), [[30, 120, 22, "reached"], [90, 120, null, "timeout"]]);
});

test("'am I on my way?' says what it is based on, and does not guess early", () => {
  const goal = { name: "Halvmaraton", target: "2:00:00" }, week = (start: string, end: string, doneKm: number) => ({ start, end, km: 20, doneKm });
  assert.equal(TM.onTrack({ goal, tests: [], weeks: [], today: "2030-01-10" }).state, "early");
  const weeks = [week("2030-01-07", "2030-01-13", 19), week("2030-01-14", "2030-01-20", 22)], today = "2030-02-01";
  assert.equal(TM.onTrack({ goal, tests: [], weeks, today }).state, "steady");
  const t = (result: string) => TM.onTrack({ goal, weeks, today, tests: [{ name: "10 km", date: "2030-01-20", target: "54:00", result }] }).state;
  assert.deepEqual([t("50:00"), t("54:00"), t("60:00")], ["yes", "close", "no"]);
  assert.equal(TM.onTrack({ goal, tests: [], weeks: [week("2030-01-07", "2030-01-13", 5), week("2030-01-14", "2030-01-20", 8)], today }).state, "behind");
});

// Every speed typed into the page must carry its pace. A change of speed ("0,5 km/t slower") has none.
test("no fixed text on the page shows a speed without its pace", () => {
  const bad = html.replace(/<script id="core">[\s\S]*?<\/script>/, "").split("\n").filter((l) => /\d(?:[.,]\d)?\s*km\/t(?!\s*\()/.test(l) && !/addPace|placeholder|\/\/|Sænk farten/.test(l));
  assert.deepEqual(bad.map((l) => l.trim().slice(0, 120)), []);
});
