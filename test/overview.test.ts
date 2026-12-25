// Run: node --test test/   (all data here is made up)
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeIcu, fakeKv } from "./worker-env.ts";

const { buildDetail, buildHrChecks, buildRuns, buildWeeks, buildWorkouts, cleanNote, rampLog, splitDescription } = await import("../src/treadmill/overview.ts");
const { handleTreadmill, listRunNotes, listTreadmillSessions, readBoard, updateBoard } = await import("../src/treadmill/api.ts");
const { handleStrength, listStrengthSessions } = await import("../src/strength/api.ts");

const watch = (id: string, start: string, x: any = {}) => ({
  id, type: "VirtualRun", start_date: start, start_date_local: start.slice(0, 19), name: "Løbebånd", moving_time: 1800, elapsed_time: 1800, distance: 4000, average_heartrate: 140, ...x,
});
const belt = (startedAt: string, x: any = {}) => ({
  id: startedAt, startedAt, date: startedAt.slice(0, 10), name: "Rolig tur", workoutId: 7, totalSecs: 1800, meters: 5000, beltConnected: true, steps: [], ...x,
});
const note = (x: any) => ({ id: "x", date: "2030-01-07", rpe: 3, legs: 4, pain: "none", painWhere: "", text: "", updatedAt: "2030-01-07T12:00:00.000Z", ...x });

test("watch and belt recordings of the same run become one, with the belt's distance", () => {
  const runs = buildRuns(
    [watch("i1", "2030-01-07T10:00:00Z"), watch("i2", "2030-01-07T17:00:00Z", { type: "Run", distance: 8000 }), { ...watch("i3", "2030-01-07T18:00:00Z"), type: "Ride" }],
    [belt("2030-01-07T10:01:00.000Z", { totalSecs: 900, meters: 2500 }), belt("2030-01-07T10:17:00.000Z", { totalSecs: 700, meters: 2100 }), belt("2030-01-07T10:00:10.000Z", { totalSecs: 4 }), belt("2030-01-08T10:00:00.000Z")],
    [note({ id: "2030-01-07T10:01:00.000Z" })],
  );
  assert.deepEqual(runs.map((r) => [r.key, r.km, r.sessionIds.length]), [["2030-01-08T10:00:00.000Z", 5, 1], ["i2", 8, 0], ["i1", 4.6, 2]]);
  assert.equal(runs[2].note?.rpe, 3, "a note written before the watch synced follows the run");
  assert.equal(runs[2].name, "Rolig tur");
});

test("without belt data the watch distance is kept", () => {
  assert.equal(buildRuns([watch("i1", "2030-01-07T10:00:00Z")], [belt("2030-01-07T10:01:00.000Z", { beltConnected: false })], [])[0].km, 4);
});

test("the newest of two notes for one run wins", () => {
  const r = buildRuns([watch("i1", "2030-01-07T10:00:00Z")], [belt("2030-01-07T10:01:00.000Z")],
    [note({ id: "i1", rpe: 8, updatedAt: "2030-01-08T00:00:00Z" }), note({ id: "2030-01-07T10:01:00.000Z", rpe: 2 })]);
  assert.equal(r[0].note?.rpe, 8);
});

test("workouts: done by pairing, belt log or same day, but not by a short attempt", () => {
  const ev = (id: number, date: string, x: any = {}) => ({ id, category: "WORKOUT", type: "Run", start_date_local: date + "T00:00:00", moving_time: 2400, name: "Pas", ...x });
  const runs = buildRuns([watch("i1", "2030-01-07T10:00:00Z"), watch("i2", "2030-01-09T10:00:00Z", { moving_time: 600 }), watch("i4", "2030-01-12T10:00:00Z")], [belt("2030-01-10T10:00:00.000Z", { workoutId: 3 })], []);
  const ws = buildWorkouts([ev(1, "2030-01-07"), ev(2, "2030-01-09"), ev(3, "2030-01-08"), ev(4, "2030-01-11", { paired_activity_id: "i4" }), { ...ev(5, "2030-01-07"), type: "WeightTraining" }], runs);
  assert.deepEqual(ws.map((w) => [w.id, w.doneBy]), [[1, "i1"], [3, "2030-01-10T10:00:00.000Z"], [2, null], [4, "i4"]]);
});

test("description is split into why, how and tip", () => {
  const d = splitDescription("FORMÅL: Bygger kraft.\n\nSÅDAN GØR DU (løbebånd):\n1) Varm op.\n2) Løb 45 sek.\nEr du træt, så byt.\n\nSamlet: ca. 42 min.\n\n- Opvarmning 10 kmt 15m\n\nBakker 2x\n- Bakke 45s");
  assert.deepEqual(d, { why: "Bygger kraft.", how: ["Varm op.", "Løb 45 sek."], tip: "Er du træt, så byt." });
  assert.deepEqual(splitDescription("- Rolig 30m"), { why: "", how: [], tip: "" });
  assert.deepEqual(splitDescription(null), { why: "", how: [], tip: "" });
});

test("weeks add up the runs inside them, also without a plan", () => {
  const runs = buildRuns([watch("i1", "2030-01-07T10:00:00Z"), watch("i2", "2030-01-13T10:00:00Z"), watch("i3", "2030-01-14T10:00:00Z")], [], []);
  const plan = { goal: { name: "Løb", date: "2030-05-01" }, weeks: [{ n: 1, start: "2030-01-07", km: 10, sessions: [] }] };
  assert.deepEqual(buildWeeks(plan, runs, "2030-01-14").map((w) => [w.n, w.doneKm, w.doneRuns]), [[1, 8, 2]]);
  assert.deepEqual(buildWeeks(null, runs, "2030-01-14").map((w) => [w.start, w.doneKm]), [["2029-12-24", 0], ["2029-12-31", 0], ["2030-01-07", 8], ["2030-01-14", 4]]);
});

test("HR checks: coach beats the app's check, which beats a step average", () => {
  const step = { beltSpeed: 10, beltIncline: 1, secs: 600, hr: 150 };
  const s = [belt("2030-01-07T10:00:00.000Z", { steps: [step] }), belt("2030-01-14T10:00:00.000Z", { steps: [step], hrCheck: { hr: 146 } }), belt("2030-01-21T10:00:00.000Z", { hrCheck: { hr: 145 } }), belt("2030-01-22T10:00:00.000Z", { steps: [{ ...step, beltSpeed: 12 }, { ...step, secs: 200 }] })];
  assert.deepEqual(buildHrChecks(s, [{ date: "2030-01-21", hr: 143 }]).map((p) => [p.date, p.hr, p.method]), [["2030-01-07", 150, "step"], ["2030-01-14", 146, "check"], ["2030-01-21", 143, "coach"]]);
});

test("notes are validated", () => {
  const c = (x: any) => cleanNote({ id: "i1", date: "2030-01-07", ...x }, "now");
  assert.equal(cleanNote(null, "now"), null);
  assert.equal(cleanNote({ id: "a/b c", date: "2030-01-07" }, "now"), null);
  assert.equal(c({ date: "2030-1-7" }), null);
  assert.equal(c({ rpe: 11, legs: 2.5, pain: "x" })!.empty, true);
  assert.deepEqual([c({ pain: "none", painWhere: "Knæ" })!.note.painWhere, c({ pain: "mild", painWhere: "Knæ" })!.note.painWhere], ["", "Knæ"]);
  assert.equal(c({ text: "a".repeat(5000) })!.note.text.length, 2000);
});

test("API: key required, note round trip, board and overview, degraded upstream", async () => {
  const env: any = { TREADMILL_KEY: "k", INTERVALS_ATHLETE_ID: "i0", INTERVALS_API_KEY: "x", OAUTH_KV: fakeKv() };
  const call = async (path: string, body?: any, key = "k") => {
    const r = await handleTreadmill(new Request("https://x/treadmill/" + path, { method: body ? "POST" : "GET", headers: { "x-treadmill-key": key }, body: body && JSON.stringify(body) }), env);
    return { status: r!.status, json: await r!.clone().json().catch(() => null) as any };
  };
  assert.equal((await call("api/overview", undefined, "wrong")).status, 401);
  assert.equal((await call("api/notes")).status, 405);
  assert.equal((await call("api/constructor")).status, 404);
  assert.equal((await call("api/notes", { id: "x" })).status, 400);

  const now = new Date(), today = now.toLocaleDateString("sv-SE", { timeZone: "Europe/Copenhagen" });
  const start = new Date(now.getTime() - 3600000).toISOString();
  assert.equal((await call("api/sessions", belt(start, { date: today }))).status, 200);
  assert.equal((await call("api/notes", { id: "i1", date: today, rpe: 6 })).status, 200);
  assert.equal((await call("api/notes", { id: "i1", date: today, rpe: 7, legs: 2, pain: "mild", painWhere: "Læg", text: "ok" })).status, 200);
  assert.deepEqual((await listRunNotes(env, 7)).map((n) => [n.id, n.rpe, n.painWhere]), [["i1", 7, "Læg"]]);

  await updateBoard(env, { plan: { goal: { name: "Løb", date: "2030-05-01" }, weeks: [{ n: 1, start: "2030-01-07", km: 10, sessions: [] }] }, test: { id: "t1", name: "5 km", date: "2030-02-01" } as any });
  for (const [week, light] of [["2030-01-07", "red"], ["2030-01-14", "green"]]) await updateBoard(env, { review: { week, light, headline: "h" } as any });
  assert.deepEqual((await readBoard(env)).reviews.map((r: any) => r.light), ["green", "red"]);

  fakeIcu({ activities: [watch("i1", start)], events: [], "sport-settings": [{ types: ["Run"], max_hr: 190 }] });
  let o = (await call("api/overview")).json;
  assert.deepEqual([o.maxHr, o.goal.name, o.review.light, o.tests.length, o.runs.length, o.runs[0].km, o.runs[0].note.rpe, o.errors], [190, "Løb", "green", 1, 1, 5, 7, []]);

  fakeIcu({ events: [] });
  o = (await call("api/overview")).json;
  assert.equal(o.errors.length, 2);
  assert.equal(o.runs.length, 1, "belt log is still shown when intervals.icu fails");

  await call("api/notes", { id: "i1", date: today });
  assert.equal((await listRunNotes(env, 7)).length, 0, "an emptied note is removed");
  assert.equal((await listTreadmillSessions(env, 1)).length, 1);
});

test("runs carry climb outdoors and time in easy, moderate and hard zones", () => {
  const x = { total_elevation_gain: 41.6, max_heartrate: 170, icu_hr_zone_times: [600, 300, 120, 60, 30, 0, 0] };
  const [out, inside, none] = buildRuns([watch("i3", "2030-01-09T10:00:00Z", { type: "Run", ...x }), watch("i2", "2030-01-08T10:00:00Z", x), watch("i1", "2030-01-07T10:00:00Z")], [], []);
  assert.deepEqual([out.elev, out.maxHr, out.zones], [42, 170, [900, 120, 90]]);
  assert.equal(inside.elev, null, "no climb on a treadmill");
  assert.deepEqual([none.zones, none.maxHr], [null, null]);
});

test("run detail: km splits, thinned route and curve; missing streams give empty parts", () => {
  const n = 751, i = Array.from({ length: n }, (_, k) => k); // 2.5 km at 3.33 m/s, one sample every second
  const d = buildDetail([
    { type: "time", data: i }, { type: "distance", data: i.map((k) => (k * 10) / 3) }, { type: "heartrate", data: i.map(() => 150) }, { type: "altitude", data: i.map((k) => k / 30) },
    { type: "latlng", data: i.map((k) => (k ? 10 + k / 1e4 : 0)), data2: i.map((k) => (k ? 20 : 0)) },
  ]);
  assert.deepEqual(d.splits.map((s) => [s.km, s.m, s.secs, s.hr]), [[1, 1000, 300, 150], [2, 1000, 300, 150], [3, 500, 150, 150]]);
  assert.ok(d.route.length > 100 && d.route.length <= 241);
  assert.deepEqual([d.route[0], d.route.at(-1)], [[10.0001, 20], [10.075, 20]], "0,0 is no position; the last point is kept");
  assert.ok(d.curve.length <= 120 && d.curve[0][1] === 150);
  assert.deepEqual(buildDetail(null), { route: [], splits: [], curve: [] });
});

test("API: one run", async () => {
  const start = "2030-01-07T10:00:00.000Z", env: any = { TREADMILL_KEY: "k", INTERVALS_ATHLETE_ID: "i0", INTERVALS_API_KEY: "x", OAUTH_KV: fakeKv() };
  const get = async (q: string, key = "k") => { const r = await handleTreadmill(new Request("https://x/treadmill/api/run?" + q, { headers: { "x-treadmill-key": key } }), env); return { status: r!.status, json: await r!.json().catch(() => null) as any }; };
  await env.OAUTH_KV.put("treadmill:session:" + start, JSON.stringify(belt(start, { steps: [{ label: "Rolig" }] })));
  assert.equal((await get("activity=i1", "no")).status, 401);
  for (const q of ["", "activity=../x", "session=nope"]) assert.equal((await get(q)).status, 400, q);
  const r = await get("session=" + start);
  assert.deepEqual([r.status, r.json.steps.length, r.json.route], [200, 1, []]);
});

test("a belt measurement is no run, but its changes of speed are used", () => {
  const ramp = (how: string) => ({ from: { speed: 6, incline: 1 }, speedSecs: 12, inclineSecs: 30, readySecs: 30, how });
  const cal = belt("2030-01-07T10:00:00.000Z", { kind: "calibration", steps: [{ targetSpeed: 6, targetIncline: 1 }, { targetSpeed: 10.5, targetIncline: 7, ramp: ramp("reached") }, { targetSpeed: 10.5, targetIncline: 7, ramp: ramp("timeout") }] });
  assert.equal(buildRuns([], [cal], []).length, 0);
  assert.deepEqual(rampLog([cal, belt("2030-01-06T10:00:00.000Z")]), [{ date: "2030-01-07", dv: 4.5, di: 6, speedSecs: 12, inclineSecs: 30 }]);
});

test("a workout whose repeats already allow for the belt says so", () => {
  const e = (id: number, description: string) => ({ id, category: "WORKOUT", type: "Run", name: "Bakker", start_date_local: "2030-01-07T00:00:00", description });
  assert.deepEqual(buildWorkouts([e(1, "6 gange 75 s inkl. båndets omstilling"), e(2, "6 gange 75 s")], []).map((w) => w.beltIncluded), [true, false]);
});

test("strength API: key required, save, correct, delete, planned sessions and a calendar that fails", async () => {
  const env: any = { TREADMILL_KEY: "k", INTERVALS_ATHLETE_ID: "i0", INTERVALS_API_KEY: "x", OAUTH_KV: fakeKv() };
  const call = async (path: string, body?: any, key = "k") => {
    const r = await handleStrength(new Request("https://x/styrke/" + path, { method: body ? "POST" : "GET", headers: { "x-treadmill-key": key }, body: body && JSON.stringify(body) }), env);
    return { status: r!.status, json: await r!.clone().json().catch(() => null) as any };
  };
  assert.equal(await handleStrength(new Request("https://x/mcp"), env), null);
  assert.equal((await call("")).status, 200);
  assert.deepEqual([(await call("api/overview", undefined, "wrong")).status, (await call("api/sessions")).status, (await call("api/nope")).status, (await call("api/sessions", { id: "x" })).status], [401, 405, 404, 400]);

  const now = new Date(), today = now.toLocaleDateString("sv-SE", { timeZone: "Europe/Copenhagen" }), startedAt = now.toISOString();
  const s = (kg: number) => ({ startedAt, date: today, name: "Styrke 1", eventId: 5, totalSecs: 1800, exercises: [{ slot: "A1", name: "Goblet squat", sets: [{ kg, reps: 6, rir: 2 }] }] });
  assert.equal((await call("api/sessions", s(20))).status, 200);
  assert.equal((await call("api/sessions", s(22))).status, 200);
  const event = (id: number, type: string) => ({ id, category: "WORKOUT", type, name: "Styrke 1", start_date_local: today + "T00:00:00", description: "A1 Goblet squat: 3×6" });
  fakeIcu({ events: [event(5, "WeightTraining"), event(6, "Run")] });
  let o = (await call("api/overview")).json;
  assert.deepEqual([o.sessions.length, o.sessions[0].exercises[0].sets[0].kg, o.planned.length, o.planned[0].doneBy, o.runs.length, o.errors], [1, 22, 1, startedAt, 1, []]);

  fakeIcu({});
  o = (await call("api/overview")).json;
  assert.deepEqual([o.sessions.length, o.planned.length, o.errors.length], [1, 0, 1]);

  assert.equal((await call("api/sessions", { id: startedAt, deleted: true })).status, 200);
  assert.equal((await listStrengthSessions(env, 7)).length, 0);
});
