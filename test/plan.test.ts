// How a line from the season plan becomes a session card. All examples are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../src/treadmill/app.html", import.meta.url), "utf8");
const ctx: any = {};
vm.runInNewContext(/<script id="core">([\s\S]*?)<\/script>/.exec(html)![1], ctx);
const TM = ctx.TM;
const short = (st: any[]) => Array.from(st, (s) => `${s.label} ${s.meters ? s.meters + " m" : s.secs + " s"} ${s.speed}/${s.incline}`); // a list of this file's own, not of the vm context
const minutes = (st: any[]) => TM.totals(st).secs / 60;

test("the type of a session follows its kind, then its words", () => {
  assert.equal(TM.look("6×3 min bakke", "quality"), "interval");
  assert.equal(TM.look("5×800 m interval", "quality"), "interval");
  assert.equal(TM.look("3x10 min tærskel", "quality"), "tempo");
  assert.equal(TM.look("Tempo 20 min", "quality"), "tempo");
  assert.equal(TM.look("Test: 3 km", "race"), "test");
  assert.equal(TM.look("Maraton", "race"), "race");
  assert.equal(TM.look("Rolig 30 min", "easy"), "easy");
  assert.equal(TM.look("", undefined), "easy");
});

test("titles name the session by what makes it different", () => {
  assert.equal(TM.planTitle("40 min rolig i 9 km/t (6:40/km)", "easy", 6), "6 km rolig tur");
  assert.equal(TM.planTitle("90 min rolig i 9,5 km/t (6:19/km)", "long", 14.25), "14,3 km lang tur");
  assert.equal(TM.planTitle("7×400 m interval i 13 km/t (4:37/km), 90 s pause i 6 km/t (10:00/km)", "interval", 7), "7×400 m interval");
  assert.equal(TM.planTitle("Test: 3 km for fuld kraft", "test", 6), "3 km-test");
  assert.equal(TM.planTitle("Maraton. Start roligt", "race"), "Maraton");
  assert.equal(TM.planTitle("Styrke 1: squat 3×5", "strength"), "Styrke 1");
  assert.equal(TM.planTitle("Noget helt andet", "tempo"), "Tempo");
  assert.equal(TM.workoutTitle("Rolig tur", "easy", 5.2), "5,2 km rolig tur");
  assert.equal(TM.workoutTitle("Bakker 6x2 min", "interval", 8), "Bakker 6×2 min");
});

test("an interval line gets its repeats, its pauses and a warm-up that fills the time", () => {
  const st = TM.fromPlan("4×6 min tærskel i 12 km/t (5:00/km), 2 min pause i 7 km/t (8:34/km)", { min: 55, easy: 9.5 });
  assert.deepEqual(short(st).slice(0, 3), ["Opvarmning 900 s 9.5/1", "Tærskel 360 s 12/1", "Pause 120 s 7/1"]);
  assert.equal(st.length, 10); assert.equal(st[1].rep, "1/4"); assert.equal(st[0].about, true); assert.ok(!st[1].about);
  assert.ok(Math.abs(minutes(st) - 55) <= 1);
  assert.deepEqual(TM.sections(st).map((s: any) => s.type + (s.n > 1 ? s.n : "")).join(), "warm,repeat4,cool");
});

test("hills keep their incline, and only while they last", () => {
  const st = TM.fromPlan("5×2 min bakke i 10 km/t (6:00/km), 6 % hældning, 2 min pause i 6 km/t (10:00/km)", { min: 45 });
  assert.deepEqual(short(st).slice(1, 3), ["Bakke 120 s 10/6", "Pause 120 s 6/1"]);
});

test("easy runs, strides and a faster finish", () => {
  assert.deepEqual(short(TM.fromPlan("40 min rolig i 9 km/t (6:40/km)", { min: 40 })), ["Rolig 2400 s 9/1"]);
  const strides = TM.fromPlan("25 min rolig i 9 km/t (6:40/km) + 5 stigningsløb på 20 s i 14 km/t (4:17/km)", { min: 32 });
  assert.equal(strides.length, 11); assert.deepEqual(short(strides).slice(1, 3), ["Stigningsløb 20 s 14/1", "Rolig jog 60 s 9/1"]);
  assert.deepEqual(short(TM.fromPlan("80 min rolig i 9 km/t (6:40/km), de sidste 20 min i løbsfart 11 km/t (5:27/km)", { min: 80 })), ["Rolig 3600 s 9/1", "Løbsfart 1200 s 11/1"]);
  assert.deepEqual(short(TM.fromPlan("12 km: 8 km rolig i 9 km/t (6:40/km), derefter 4 km i løbsfart 11 km/t (5:27/km)", {})), ["Rolig 8000 m 9/1", "Løbsfart 4000 m 11/1"]);
});

test("a line that is not understood gives no steps, so the belt never runs a guess", () => {
  for (const t of ["", "Test: 3 km for fuld kraft", "Maraton. Løbsfart 11 km/t (5:27/km)", "40 min rolig i 9 km/t (6:40/km), og så lidt af hvert", "99×1 min interval i 13 km/t"]) assert.equal(TM.fromPlan(t, { min: 40 }), null, t);
  assert.equal(TM.fromPlan("4×6 min tærskel i 12 km/t, 2 min pause i 7 km/t", { min: 20 }), null, "longer than its own time");
  assert.equal(TM.fromPlan("40 min rolig i 9 km/t", { min: 70 }), null, "shorter than its own time");
});

test("lengths, days, rests and the goal speed", () => {
  assert.deepEqual([{ secs: 180 }, { secs: 75 }, { secs: 135 }, { meters: 800 }, { meters: 3000 }, { meters: 5500 }].map(TM.lenText), ["3 min", "75 s", "2:15 min", "800 m", "3 km", "5,5 km"]);
  assert.deepEqual(["Man", "tirsdag", "Søn", "Lør/søn", "Dato aftales"].map(TM.dayIndex), [0, 1, 6, 5, -1]);
  assert.ok(TM.isRest({ speed: 6, label: "Pause" })); assert.ok(!TM.isRest({ speed: 7, label: "Bakke" })); assert.ok(!TM.isRest({ speed: 9, label: "Rolig" }));
  assert.equal(TM.goalSpeed({ name: "Maraton", target: "4:00:00" }), 10.5);
  assert.equal(TM.goalSpeed({ name: "10 km", target: "50:00" }), 12);
  assert.equal(TM.goalSpeed({ name: "Hygge", target: "" }), null);
});
