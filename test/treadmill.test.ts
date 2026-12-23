// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The page's pure logic lives in <script id="core"> so it can be tested without a browser.
const html = readFileSync(new URL("../src/treadmill/app.html", import.meta.url), "utf8");
const core = /<script id="core">([\s\S]*?)<\/script>/.exec(html)![1];
const ctx: any = {};
vm.runInNewContext(core, ctx);
const TM = ctx.TM;

const profile = {
  maxHr: 197, lthr: 180, incline: 1,
  zones: [
    { name: "Gang/jog", upTo: 66, speed: 6 },
    { name: "Rolig", upTo: 78, speed: 10 },
    { name: "Moderat", upTo: 84, speed: 11.5 },
    { name: "Tærskel", upTo: 90, speed: 12.5 },
    { name: "Hurtig", upTo: 100, speed: 14.5 },
  ],
};
const plain = (x: any) => JSON.parse(JSON.stringify(x));

test("speed, pace and incline tokens", () => {
  assert.equal(TM.parseSpeed("Pulstjek baand 10 kmt"), 10);
  assert.equal(TM.parseSpeed("12,5 km/t"), 12.5);
  assert.equal(TM.parseSpeed("5:00/km"), 12);
  assert.equal(TM.parseSpeed("Stigningsløb 4x"), null);
  assert.equal(TM.parseIncline("Bakke hældning 7"), 7);
  assert.equal(TM.parseIncline("2,5%"), 2.5);
  assert.equal(TM.parseIncline("Rolig"), null);
});

test("intervals.icu workout_doc: repeats, HR -> speed, text overrides", () => {
  const doc = {
    steps: [
      { hr: { start: 68, end: 76, units: "%hr" }, text: "Pulstjek baand 10 kmt", duration: 600 },
      { reps: 2, text: "Bakker 2x", steps: [
        { hr: { start: 85, end: 95, units: "%hr" }, text: "Bakke hårdt 13 kmt hæld 7", duration: 45 },
        { hr: { start: 55, end: 70, units: "%hr" }, text: "Gå eller jog", duration: 120 },
      ] },
      { hr: { start: 68, end: 76, units: "%hr" }, text: "Nedløb", duration: 300 },
      { text: "Distance", distance: 1000, duration: 0, hr: { start: 85, end: 90, units: "%lthr" } },
    ],
  };
  const s = plain(TM.fromIcu(doc, profile, {}));
  assert.equal(s.length, 7);
  assert.deepEqual([s[0].speed, s[0].incline, s[0].src, s[0].secs], [10, 1, "tekst", 600]);
  assert.deepEqual([s[1].speed, s[1].incline, s[1].rep, s[1].group, s[1].label], [13, 7, "1/2", "Bakker 2x", "Bakke hårdt"]);
  assert.deepEqual([s[2].speed, s[2].src, s[2].hint], [6, "puls", "puls 108–138"]);
  assert.equal(s[3].rep, "2/2");
  assert.equal(s[5].speed, 10); // 72 %HRmax -> Rolig
  // 87.5 %LTHR = 80 %HRmax -> Moderat; distance step
  assert.deepEqual([s[6].speed, s[6].meters, s[6].secs], [11.5, 1000, 0]);
});

test("free-text workout", () => {
  const s = plain(TM.parseText("Opvarmning 10m 9,5kmt 1%\n5x Intervaller\n- Hurtigt 3m 5:00/km 2%\n- Pause 90s 7kmt\nNedløb 1,5km 9kmt\n\nnoter uden tid", profile));
  assert.equal(s.length, 12);
  assert.deepEqual([s[0].label, s[0].secs, s[0].speed, s[0].incline], ["Opvarmning", 600, 9.5, 1]);
  assert.deepEqual([s[1].label, s[1].secs, s[1].speed, s[1].incline, s[1].rep], ["Hurtigt", 180, 12, 2, "1/5"]);
  assert.deepEqual([s[2].secs, s[2].speed, s[2].incline], [90, 7, 1]);
  assert.deepEqual([s[11].label, s[11].meters, s[11].secs, s[11].speed], ["Nedløb", 1500, 0, 9]);
  const d = plain(TM.parseText("Rolig 1h 10 min", profile));
  assert.deepEqual([d[0].secs, d[0].speed, d[0].src], [4200, 10, "standard"]);
});

test("FTMS treadmill data", () => {
  // flags: speed present (bit0=0), distance (bit2), inclination (bit3), heart rate (bit8)
  const b = new DataView(new ArrayBuffer(2 + 2 + 3 + 4 + 1));
  b.setUint16(0, 0b1_0000_1100, true);
  b.setUint16(2, 1250, true); // 12.50 km/h
  b.setUint16(4, 3456 & 0xffff, true); b.setUint8(6, 0); // 3456 m
  b.setInt16(7, 70, true); // 7.0 %
  b.setInt16(9, 0, true);
  b.setUint8(11, 152);
  assert.deepEqual(plain(TM.parseTreadmillData(b)), { speed: 12.5, distance: 3456, incline: 7, hr: 152 });
  // truncated packet keeps the fields read so far
  const short = new DataView(new ArrayBuffer(4)); short.setUint16(0, 0b100, true); short.setUint16(2, 800, true);
  assert.deepEqual(plain(TM.parseTreadmillData(short)), { speed: 8 });
});

test("formatting", () => {
  assert.equal(TM.fmtTime(3725), "1:02:05");
  assert.equal(TM.fmtTime(65), "1:05");
  assert.equal(TM.fmtPace(12), "5:00 /km");
  assert.equal(TM.fmtKmh(9.5), "9,5");
});

test("intervals.icu max HR wins over the profile's", () => {
  const doc = { steps: [{ hr: { start: 68, end: 76, units: "%hr" }, text: "Rolig", duration: 60 }] };
  const s = plain(TM.fromIcu(doc, { ...profile, maxHr: 190 }, { maxHr: 198 }));
  assert.equal(s[0].hint, "puls 135–150");
});

test("HR check: minutes 5-10 at a steady 10 km/h, restarted by any change", () => {
  const run = (hr: (t: number) => number, speed = (_t: number) => 10) => {
    const st = { t: 0, sum: 0, n: 0 }; const out: number[] = [];
    for (let t = 1; t <= 1300; t++) { const r = TM.hrCheckTick(st, { speed: speed(t), incline: 1, hr: hr(t) }, 1); if (r) out.push(r); }
    return out;
  };
  assert.deepEqual(run((t) => (t <= 300 ? 120 : t <= 600 ? 145 : 170)), [145]);
  assert.deepEqual(run(() => 145, (t) => (t % 500 === 0 ? 10.5 : 10)), []);
  assert.deepEqual(run(() => 0), []);
  assert.equal(TM.hrCheckTick({ t: 0, sum: 0, n: 0 }, null, 1), null);
});

test("workout picture: only the hard steps are marked", () => {
  const st = (speed: number, incline: number, secs: number) => ({ speed, incline, secs, meters: 0 });
  const hard = (xs: any[]) => plain(TM.shape(xs)).map((b: any) => b.hard);
  assert.deepEqual(hard([st(10, 1, 900), st(13.5, 7, 45), st(6, 1, 120), st(9.5, 1, 600)]), [false, true, false, false]);
  assert.deepEqual(hard([st(10, 1, 2400)]), [false]);
  assert.deepEqual(hard([st(10, 1, 600), st(12.8, 1, 2400), st(9.5, 1, 300)]), [false, true, false]);
  assert.equal(TM.shortName("Uge 1: Bakker 6x45s"), "Bakker 6x45s");
});

test("run kind comes from the name, else from heart rate and length", () => {
  const k = (n: string, o?: any) => TM.kind(n, o);
  assert.deepEqual([k("Bakkeintervaller 6x45s"), k("Lang rolig tur"), k("5 km-test"), k("Rolig tur", { min: 40, hr: 175, maxHr: 190 })], ["quality", "long", "race", "easy"]);
  assert.deepEqual([k("Løb", { min: 30, hr: 170, maxHr: 190 }), k("Løb", { min: 70, hr: 140, maxHr: 190 }), k("", { min: 30 })], ["quality", "long", "easy"]);
});

test("planned sessions are ticked off by runs of the same kind, once each", () => {
  const m = plain(TM.matchWeek([{ kind: "easy" }, { kind: "quality" }, { kind: "easy" }], [{ id: 1, kind: "quality" }, { id: 2, kind: "easy" }, { id: 3, kind: "long" }]));
  assert.deepEqual([m.match.map((r: any) => r && r.id), m.extra.map((r: any) => r.id)], [[2, 1, null], [3]]);
});

test("route drawing stays inside its box with north up", () => {
  const r = plain(TM.routePath([[10, 20], [10.01, 20], [10.01, 20.01]], 300, 150, 10));
  assert.ok(r.start[1] > r.end[1] && r.end[0] > r.start[0]);
  for (const n of [r.start, r.end]) assert.ok(n[0] >= 10 && n[0] <= 290 && n[1] >= 10 && n[1] <= 140);
  assert.equal(TM.routePath([[10, 20]], 300, 150, 10), null);
});
