import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { cleanSession, isStrength, plannedSessions } from "../src/strength/log.ts";

const html = readFileSync(new URL("../src/strength/app.html", import.meta.url), "utf8");
const ctx: any = {};
vm.runInNewContext(/<script id="core">([\s\S]*?)<\/script>/.exec(html)![1], ctx);
const ST = ctx.ST;
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

const TEXT = `FORMÅL: Eksempel på et pas.

A. Tungt løft
A1 Dødløft: 3×5-6, 2-3 i reserve, 70-75 %, start 60 kg
Pause 2:45

B. Superset
B1 Bulgarsk split squat: 2×6-8/ben, 2-3 i reserve, start 2×10 kg
B2 Bencurl med glidere: 3x8, kropsvægt
Pause 75 s

C1 Sideplanke: 2×30 s/side, kropsvægt
C2 Tåhævninger: 2×8-10, 2 i reserve, start 12,5 kg
C3 Min egen øvelse: 2×10
Pause 1,5 min
Samlet: ca. 40 min.
Stop, hvis det gør ondt.`;

test("the coach's text becomes series, exercises, targets and rests", () => {
  const p = ST.parse(TEXT);
  assert.equal(p.why, "Eksempel på et pas.");
  assert.equal(p.tip, "Stop, hvis det gør ondt.");
  assert.equal(p.min, 40);
  assert.deepEqual(plain(p.series.map((s: any) => [s.key, s.title, s.rest, s.ex.length])), [["A", "Tungt løft", 165, 1], ["B", "Superset", 75, 2], ["C", "Giant set", 90, 3]]);
  const [a, b] = p.series;
  assert.deepEqual(plain(a.ex[0]), { slot: "A1", name: "Dødløft", sets: 3, lo: 5, hi: 6, timed: false, side: "", rir: [2, 3], pct: [70, 75], kg: 60, pair: false, body: false });
  assert.deepEqual([b.ex[0].side, b.ex[0].kg, b.ex[0].pair, b.ex[1].body], ["ben", 10, true, true]);
  const c = p.series[2].ex;
  assert.deepEqual([c[0].timed, c[0].hi, c[0].side, c[1].kg, c[2].name], [true, 30, "side", 12.5, "Min egen øvelse"]);
  assert.equal(ST.parse("Bare en note uden øvelser").series.length, 0);
  assert.ok(ST.parse("A1 Goblet squat: 3×8, 20 kg").min > 8);
});

test("a series runs round by round, and the rest comes after the last exercise of the round", () => {
  const f = ST.flow(ST.parse(TEXT)).filter((x: any) => x.s === 1);
  assert.deepEqual(plain(f.map((x: any) => [x.e, x.r, x.rest])), [[0, 1, 0], [1, 1, 75], [0, 2, 0], [1, 2, 75], [1, 3, 75]]);
  const all = ST.flow(ST.parse(TEXT));
  assert.equal(all[all.length - 1].rest, 0);
  assert.equal(all.length, 14);
});

test("the estimated max only uses heavy sets and counts the repetitions in reserve", () => {
  assert.equal(Math.round(ST.e1rm({ kg: 100, reps: 5, rir: 0 })), 113);
  assert.equal(Math.round(ST.e1rm({ kg: 100, reps: 5, rir: 2 })), 120);
  assert.equal(ST.e1rm({ kg: 100, reps: 10, rir: 1 }), null);
  assert.equal(ST.e1rm({ kg: 100, reps: 5, rir: 4 }), null);
  assert.equal(ST.e1rm({ kg: 0, reps: 5, rir: 1 }), null);
});

const past = (id: string, name: string, sets: any[]) => ({ id, date: id.slice(0, 10), exercises: [{ slot: "A1", name, sets }] });
const ex = (o = {}) => ({ name: "Dødløft", lo: 5, hi: 6, rir: [2, 3], pct: null, kg: 60, ...o });

test("next weight: coach's start, then a step up, the same, or a step down", () => {
  const s = (sets: any[], e = {}, light = false) => { const r = ST.suggest(ex(e), ST.history([past("2030-01-07", "Dødløft", sets)], "Dødløft"), light); return [r.kg, r.reps]; };
  assert.equal(ST.suggest(ex(), [], false).kg, 60);
  assert.deepEqual(s([{ kg: 60, reps: 6, rir: 2 }, { kg: 60, reps: 6, rir: 3 }]), [62.5, 5]);
  assert.deepEqual(s([{ kg: 60, reps: 6, rir: 2 }, { kg: 60, reps: 5, rir: 2 }]), [60, 6]);
  assert.deepEqual(s([{ kg: 60, reps: 6, rir: null }]), [60, 6]); // no reserve noted: never up on a guess
  assert.deepEqual(s([{ kg: 60, reps: 4, rir: 0 }]), [57.5, 6]);
  assert.deepEqual(s([{ kg: 60, reps: 6, rir: 3 }], {}, true), [60, 6]); // light week
  const body = ST.suggest(ex({ name: "Bencurl med glidere", kg: null }), ST.history([past("2030-01-07", "Bencurl med glidere", [{ kg: 0, reps: 6, rir: 3 }])], "Bencurl med glidere"), false);
  assert.equal(body.kg, 0);
});

test("a percentage is taken of the best recent estimate and never jumps more than four steps", () => {
  const h = ST.history([past("2030-01-07", "Dødløft", [{ kg: 100, reps: 5, rir: 2 }]), past("2030-01-14", "Dødløft", [{ kg: 80, reps: 5, rir: 3 }])], "dødløft");
  assert.equal(h[0].date, "2030-01-14");
  assert.equal(Math.round(ST.maxNow(h)), 120);
  assert.equal(ST.suggest(ex({ pct: [70, 75] }), h, false).kg, 87.5);
  assert.equal(ST.suggest(ex({ pct: [82, 85] }), h, false).kg, 90); // 100 kg by the numbers, capped at 80 + 10
});

test("warm-up sets climb towards the working weight and are only made for the heavy lift", () => {
  assert.deepEqual(plain(ST.warmup(100, "Dødløft")), [{ kg: 45, reps: 5 }, { kg: 65, reps: 4 }, { kg: 80, reps: 2 }]);
  assert.deepEqual(plain(ST.warmup(100, "Enarmet roning")), []);
  assert.deepEqual(plain(ST.warmup(20, "Dødløft")), []);
});

test("records ignore changes inside the error of the estimate; muscles count helping sets as halves", () => {
  const before = [past("2030-01-07", "Dødløft", [{ kg: 100, reps: 5, rir: 2 }])];
  assert.equal(ST.records(past("2030-01-14", "Dødløft", [{ kg: 102.5, reps: 5, rir: 2 }]), before).length, 0);
  assert.equal(ST.records(past("2030-01-14", "Dødløft", [{ kg: 105, reps: 5, rir: 2 }]), before).length, 1);
  assert.equal(ST.records(past("2030-01-14", "Dødløft", [{ kg: 105, reps: 5, rir: 2 }]), []).length, 0);
  assert.deepEqual(plain(Object.fromEntries(ST.muscles([past("2030-01-07", "Pull-ups", [{ reps: 5 }, { reps: 5 }])]))), { ryg: 2, biceps: 1 });
});

test("every alternative in the exercise list exists in the list", () => {
  for (const n of ST.names) for (const a of ST.info(n).alt) assert.equal(ST.names.includes(a), true, `${n}: ${a}`);
});

test("a finished session is cleaned before it is stored", () => {
  const s = cleanSession({ startedAt: "2030-01-07T16:00:00Z", date: "2030-01-07", name: " Styrke ", totalSecs: 2000, rpe: 11, legs: 3, pain: "none", painWhere: "Knæ", eventId: 7,
    exercises: [{ slot: "A1", name: "Dødløft", sets: [{ kg: 100, reps: 5, rir: 2 }, { kg: 100, reps: null, rir: 1 }, { kg: -5, reps: 3, rir: 99 }] }, { slot: "B1", name: "Tom", sets: [] }] }, "nu")!;
  assert.deepEqual([s.id, s.name, s.rpe, s.legs, s.painWhere, s.eventId], ["2030-01-07T16:00:00.000Z", "Styrke", null, 3, "", 7]);
  assert.deepEqual(plain(s.exercises), [{ slot: "A1", name: "Dødløft", sets: [{ kg: 100, reps: 5, rir: 2 }, { kg: null, reps: 3, rir: null }] }]);
  for (const bad of [null, {}, { startedAt: "x", date: "2030-01-07", exercises: [] }, { startedAt: "2030-01-07T16:00:00Z", date: "7/1", exercises: [] }]) assert.equal(cleanSession(bad, "nu"), null);
});

test("planned sessions come from the calendar and know which log finished them", () => {
  const e = (id: number, type: string, date: string) => ({ id, category: "WORKOUT", type, start_date_local: date + "T00:00:00", name: "Styrke " + id, description: "A1 Goblet squat: 3×8" });
  const log = (id: string, eventId?: number) => ({ id, date: id.slice(0, 10), eventId }) as any;
  assert.equal(isStrength(e(1, "Run", "2030-01-07")), false);
  const p = plannedSessions([e(3, "WeightTraining", "2030-01-14"), e(2, "WeightTraining", "2030-01-07"), e(1, "Run", "2030-01-07")], [log("2030-01-08T10:00:00.000Z", 2), log("2030-01-14T10:00:00.000Z")]);
  assert.deepEqual(p.map((x) => [x.id, x.doneBy]), [[2, "2030-01-08T10:00:00.000Z"], [3, "2030-01-14T10:00:00.000Z"]]);
});
