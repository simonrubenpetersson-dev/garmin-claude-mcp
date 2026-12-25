import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { summarizeTraining } from "./summary";
import { handleTreadmill, listRunNotes, listTreadmillSessions, readBoard, updateBoard } from "./treadmill/api";
import { handleStrength, listStrengthSessions } from "./strength/api";

const BASE = "https://intervals.icu/api/v1";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async strengthSets(activityId: string) {
    const id = encodeURIComponent(activityId);
    let buf: ArrayBuffer | null = null; const tried: string[] = [];
    for (const path of [`/activity/${id}/file`, `/activity/${id}/fit-file`]) {
      try {
        const r = await fetch(`${BASE}${path}`, { headers: { Authorization: this.authHeader() } });
        tried.push(path + ":" + r.status); if (!r.ok) continue;
        let b = await r.arrayBuffer(); const u = new Uint8Array(b);
        if (u[0] === 0x1f && u[1] === 0x8b) b = await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        const v = new Uint8Array(b); if (String.fromCharCode(v[8], v[9], v[10], v[11]) === ".FIT") { buf = b; break; }
        tried.push(path + ":not-fit");
      } catch (e: any) { tried.push(path + ":" + (e && e.message)); }
    }
    if (!buf) return { content: [{ type: "text", text: JSON.stringify({ activityId, sets: [], note: "Could not get the FIT file (" + tried.join(", ") + ")" }) }] };
    const all = parseFitSets(buf);
    const active = all.filter((x) => x.type === "active");
    const rests = all.filter((x) => x.type === "rest" && x.secs).map((x) => x.secs as number).sort((a, b) => a - b);
    const sets = all.map((x, i) => ({ ...x, secPerRep: x.type === "active" && x.reps && x.secs ? Math.round((x.secs / x.reps) * 10) / 10 : undefined, n: i + 1 }));
    const summary = { activeSets: active.length, totalReps: active.reduce((a, x) => a + (x.reps || 0), 0), medianRestSec: rests.length ? rests[Math.floor(rests.length / 2)] : null, recorded: all.length > 0 };
    return { content: [{ type: "text", text: JSON.stringify({ activityId, summary, sets, note: all.length ? undefined : "No sets recorded in this activity (the watch did not log sets/reps)." }) }] };
  }
  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      {
        days: z.number().optional().describe("Days back, default 14"),
        compact: z.boolean().optional().describe("Return only the core fields per activity (much smaller payload)"),
      },
      async ({ days = 14, compact = false }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        if (!compact || !Array.isArray(data)) return { content: [{ type: "text", text: JSON.stringify(data) }] };
        const keep = ["id", "name", "type", "start_date_local", "moving_time", "elapsed_time", "distance", "total_elevation_gain",
          "average_heartrate", "max_heartrate", "gap", "icu_training_load", "icu_hr_zone_times", "icu_ignore_hr",
          "icu_aerobic_decoupling", "aerobic_decoupling", "icu_decoupling", "decoupling", "lthr", "pa_hr", "average_cadence", "icu_average_watts", "average_speed"];
        const rows = (data as any[]).map((a) => Object.fromEntries(keep.filter((k) => a[k] != null).map((k) => [k, a[k]])));
        return { content: [{ type: "text", text: JSON.stringify(rows) }] };
      },
    );

    this.server.tool(
      "searchActivities",
      {
        oldest: z.string().describe("YYYY-MM-DD, first date to include"),
        newest: z.string().optional().describe("YYYY-MM-DD, last date to include, default today"),
        minKm: z.number().optional().describe("Only activities at least this long, in km"),
        minHours: z.number().optional().describe("Only activities at least this long, in hours"),
        type: z.string().optional().describe("Substring match on type, e.g. Run, Hike, Walk, Ski, Ride"),
      },
      async ({ oldest, newest, minKm, minHours, type }) => {
        const q = `oldest=${encodeURIComponent(oldest)}${newest ? `&newest=${encodeURIComponent(newest)}` : ""}`;
        const data = (await this.icu(`/athlete/${athlete}/activities?${q}`)) as any[];
        const rows = (Array.isArray(data) ? data : [])
          .filter((a) => (!minKm || (a.distance ?? 0) >= minKm * 1000)
            && (!minHours || (a.moving_time ?? 0) >= minHours * 3600)
            && (!type || String(a.type ?? "").toLowerCase().includes(type.toLowerCase())))
          .map((a) => ({
            id: a.id,
            start: a.start_date_local,
            type: a.type,
            name: a.name,
            km: a.distance != null ? Math.round(a.distance / 100) / 10 : null,
            movingH: a.moving_time != null ? Math.round(a.moving_time / 360) / 10 : null,
            elapsedH: a.elapsed_time != null ? Math.round(a.elapsed_time / 360) / 10 : null,
            elevGain: a.total_elevation_gain != null ? Math.round(a.total_elevation_gain) : null,
            maxAlt: a.max_altitude != null ? Math.round(a.max_altitude) : null,
            avgHr: a.average_heartrate ?? null,
            maxHr: a.max_heartrate ?? null,
            load: a.icu_training_load ?? null,
          }));
        return { content: [{ type: "text", text: JSON.stringify({ count: rows.length, activities: rows }) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        // Drop empty fields: most days only carry a handful of values, and the nulls were ~90 % of the payload
        const rows = Array.isArray(data)
          ? data.map((w: any) => Object.fromEntries(Object.entries(w).filter(([k, v]) => v != null && !(k.startsWith("temp") && v === false))))
          : data;
        return { content: [{ type: "text", text: JSON.stringify(rows) }] };
      },
    );

    this.server.tool(
      "getTrainingStatus",
      "Start here for coaching and planning. One compact, pre-computed overview: fitness/fatigue/form (CTL/ATL/TSB) and its weekly trend, weekly volume per sport, " +
        "time in HR zones (easy/moderate/hard split), recent runs with pace and HR, longest run, aerobic efficiency trend on easy outdoor runs, " +
        "sleep/HRV/resting HR averages and short flags. Use getActivityDetail only to drill into single sessions.",
      {
        weeks: z.number().optional().describe("Weeks back, default 12, max 52"),
        maxHr: z.number().optional().describe("Override max heart rate; default is the Run max HR from intervals.icu sport settings"),
        recentWeeks: z.number().optional().describe("Window for the 'recent' section, zone split and flags, default 4"),
      },
      async ({ weeks = 12, maxHr, recentWeeks = 4 }) => {
        const w = Math.min(52, Math.max(1, Math.round(weeks)));
        // athlete-local "today": intervals.icu dates are local, Europe/Copenhagen is the expected default
        const today = new Date().toLocaleDateString("sv-SE", { timeZone: (this.env as any).TIMEZONE || "Europe/Copenhagen" });
        const oldest = new Date(Date.parse(today) - (w * 7 + 1) * 86400000).toISOString().slice(0, 10);
        const [actsR, wellR, sportR] = await Promise.allSettled([
          this.icu(`/athlete/${athlete}/activities?oldest=${oldest}&newest=${today}`),
          this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}&newest=${today}`),
          maxHr ? Promise.resolve(null) : this.icu(`/athlete/${athlete}/sport-settings`),
        ]);
        if (actsR.status === "rejected") throw actsR.reason;
        let settingsMaxHr: number | null = null;
        if (sportR.status === "fulfilled" && Array.isArray(sportR.value)) {
          const run = (sportR.value as any[]).find((s) => Array.isArray(s?.types) && s.types.includes("Run"));
          if (typeof run?.max_hr === "number" && run.max_hr > 0) settingsMaxHr = run.max_hr;
        }
        const out = summarizeTraining(
          Array.isArray(actsR.value) ? actsR.value : [],
          wellR.status === "fulfilled" && Array.isArray(wellR.value) ? wellR.value : [],
          { today, weeks: w, maxHr: maxHr ?? settingsMaxHr, recentWeeks },
        );
        const errors = [wellR, sportR].filter((r) => r.status === "rejected").map((r: any) => String(r.reason).slice(0, 200));
        return { content: [{ type: "text" as const, text: JSON.stringify(errors.length ? { ...out, errors } : out) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getTreadmillSessions",
      "Logs from the treadmill web app (/treadmill/): per workout step the target speed/incline and what the belt actually did " +
        "(average belt speed km/h, incline %, metres, seconds, and whether the step was completed, skipped or stopped). " +
        "step.ramp = seconds from the command until the belt reached speed and incline; effectiveSecs = seconds at the target; kind 'calibration' = measured with nobody on the belt. " +
        "Belt speed is reliable on the treadmill; compare it with the watch activity's HR for the same date.",
      { days: z.number().optional().describe("Days back, default 14, max 400") },
      async ({ days = 14 }) => {
        const rows = await listTreadmillSessions(this.env, Math.min(400, Math.max(1, days)));
        return { content: [{ type: "text", text: JSON.stringify({ count: rows.length, sessions: rows }) }] };
      },
    );

    this.server.tool(
      "getRunNotes",
      "The athlete's own notes per run from the running app (/treadmill/): rpe 1-10, legs 1 (heavy) to 5 (fresh), pain none/mild/clear with location, and free text. " +
        "Each note points to its run via activityId (watch) and/or sessionId (treadmill log). Read this for the weekly review.",
      { days: z.number().optional().describe("Days back, default 14, max 400") },
      async ({ days = 14 }) => {
        const rows = await listRunNotes(this.env, Math.min(400, Math.max(1, days)));
        return { content: [{ type: "text", text: JSON.stringify({ count: rows.length, notes: rows }) }] };
      },
    );

    this.server.tool(
      "getStrengthSessions",
      "What the athlete lifted, from the strength app (/styrke/): per exercise kg, reps and reps in reserve (rir) per set, plus effort (rpe 1-10), legs 1 (heavy) to 5 (fresh), pain and free text. " +
        "Planned strength sessions are calendar events of type WeightTraining, written with createWorkout. Description format, one exercise per line: " +
        "'FORMÅL: ...', 'A. Tungt løft', 'A1 Dødløft: 4×5, 2-3 i reserve, 75-80 %', 'Pause 2:45', 'B. Superset', 'B1 Bulgarsk split squat: 3×6/ben, 2×16 kg', 'B2 Bencurl med glidere: 3×8, kropsvægt', 'Pause 75 s'.",
      { days: z.number().optional().describe("Days back, default 30, max 400") },
      async ({ days = 30 }) => {
        const rows = await listStrengthSessions(this.env, Math.min(400, Math.max(1, days)));
        return { content: [{ type: "text", text: JSON.stringify({ count: rows.length, sessions: rows }) }] };
      },
    );

    this.server.tool(
      "getAppBoard",
      "What the running app (/treadmill/) currently shows from the coach: the season plan, weekly reviews (green/yellow/red), test goals and results, and manual heart rate checks.",
      {},
      async () => ({ content: [{ type: "text", text: JSON.stringify(await readBoard(this.env)) }] }),
    );

    const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    this.server.tool(
      "updateAppBoard",
      "Publish coach content to the running app (/treadmill/). Pass only the parts to change; each part replaces the stored item with the same key. " +
        "Display only: it never changes the intervals.icu calendar. Change the plan only after the athlete's OK.",
      {
        plan: z.object({
          goal: z.object({ name: z.string(), date: isoDate, target: z.string().optional().describe("e.g. 'under 1:45'") }),
          weeks: z.array(z.object({
            n: z.number(), start: isoDate.describe("Monday of the week"), km: z.number(), label: z.string().optional().describe("e.g. 'Let uge'"),
            sessions: z.array(z.object({
              day: z.string().describe("e.g. 'Man'"), text: z.string().describe("Every speed as km/t and pace: '12,6 km/t (4:46/km)'"),
              kind: z.enum(["easy", "quality", "long", "test", "race", "strength"]).optional(),
              km: z.number().optional().describe("Runs only; the week's km must equal their sum"), min: z.number().optional(),
            })),
          })).max(60),
          phases: z.array(z.object({ name: z.string(), from: z.number().describe("First week number"), to: z.number(), purpose: z.string().optional() })).max(12).optional(),
        }).optional().describe("The whole season plan (replaces the previous one)"),
        review: z.object({
          week: isoDate.describe("Monday of the week that was reviewed"),
          light: z.enum(["green", "yellow", "red"]).describe("Advisory light for the coming week"),
          headline: z.string().describe("One short sentence"),
          points: z.array(z.string()).max(6).optional().describe("What the light is based on"),
          recommendation: z.string().optional(),
        }).optional(),
        test: z.object({
          id: z.string().regex(/^[\w-]{1,40}$/).describe("Stable key, e.g. '5km-uge8'"), name: z.string(), date: isoDate,
          target: z.string().describe("e.g. 'under 21:50'"), result: z.string().optional(), passed: z.boolean().optional(),
          ifMet: z.string().optional().describe("What happens to the plan if the target is met"), ifMissed: z.string().optional(),
        }).optional(),
        hrCheck: z.object({ date: isoDate, hr: z.number().min(60).max(220) }).optional()
          .describe("Average HR for minutes 5-10 at 10.0 km/h, 1 %. Only needed when the belt log has no HR; overrides it for that date."),
      },
      async (u) => ({ content: [{ type: "text", text: JSON.stringify({ updated: await updateBoard(this.env, u) }) }] }),
    );

    this.server.tool(
      "getStrengthSets",
      "Sets from a Garmin strength activity: per set reps, weight (kg), duration, exercise category, and rest periods between sets. Also seconds per rep as a rough tempo. Only works if the watch recorded sets (strength activity with rep counting).",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077734"),
      },
      async ({ activityId }) => this.strengthSets(activityId),
    );

    this.server.tool(
      "getActivityDetail",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077681"),
        resolution: z.number().optional().describe("Seconds between stream samples, default 30"),
        hrThreshold: z.number().optional().describe("Heart rate to report time above, e.g. aerobic threshold"),
        strengthSets: z.union([z.boolean(), z.string()]).optional().describe("For strength activities: return sets, reps, weight, rest and seconds per rep from the FIT file instead of streams"),
      },
      async ({ activityId, resolution = 30, hrThreshold, strengthSets }) => {
        if (strengthSets === true || strengthSets === "true") return this.strengthSets(activityId);
        const id = encodeURIComponent(activityId);
        const [ivRes, stRes, rsRes] = await Promise.allSettled([
          this.icu(`/activity/${id}/intervals`),
          this.icu(`/activity/${id}/streams?types=time,heartrate,velocity_smooth,distance,altitude,cadence,watts,stance_time,vertical_oscillation,step_length`)
            .catch(() => this.icu(`/activity/${id}/streams?types=time,heartrate,velocity_smooth,distance,altitude,cadence`)),
          this.icu(`/activity/${id}/streams?types=respiration`),
        ]);

        const laps = ivRes.status === "fulfilled"
          ? ((ivRes.value?.icu_intervals ?? []) as any[]).map((v) => ({
              type: v.type,
              label: v.label ?? null,
              start: v.start_time,
              secs: v.moving_time ?? v.elapsed_time,
              km: v.distance != null ? Math.round(v.distance) / 1000 : null,
              avgHr: v.average_heartrate ?? null,
              maxHr: v.max_heartrate ?? null,
              kmh: v.average_speed != null ? Math.round(v.average_speed * 36) / 10 : null,
              gapKmh: v.gap != null ? Math.round(v.gap * 36) / 10 : null,
              elevGain: v.total_elevation_gain ?? null,
              cadence: v.average_cadence ?? null,
              decoupling: v.decoupling ?? null,
            }))
          : [];

        const s: Record<string, number[]> = {};
        if (stRes.status === "fulfilled" && Array.isArray(stRes.value)) {
          for (const x of stRes.value as any[]) if (x?.type && Array.isArray(x.data)) s[x.type] = x.data;
        }
        if (rsRes.status === "fulfilled" && Array.isArray(rsRes.value)) {
          for (const x of rsRes.value as any[]) if (x?.type === "respiration" && Array.isArray(x.data)) s.respiration = x.data;
        }
        const t = s.time ?? [], hr = s.heartrate ?? [], v = s.velocity_smooth ?? [], d = s.distance ?? [], alt = s.altitude ?? [], cad = s.cadence ?? [];
        const pw = s.watts ?? [], gct = s.stance_time ?? [], vo = s.vertical_oscillation ?? [], stp = s.step_length ?? [], rsp = s.respiration ?? [];
        const n = t.length;
        const mean = (a: number[]) => { const b = a.filter((x) => Number.isFinite(x) && x > 0); return b.length ? b.reduce((p, q) => p + q, 0) / b.length : null; };
        const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);

        // per-km splits
        const splits: any[] = [];
        if (d.length === n && n > 1) {
          let k = 1, i0 = 0;
          for (let i = 1; i < n; i++) {
            if (d[i] >= k * 1000 || i === n - 1) {
              const secs = t[i] - t[i0], dist = d[i] - d[i0];
              if (dist > 200) splits.push({
                km: k, secs, pace: dist > 0 ? Math.round((secs / dist) * 1000) : null,
                avgHr: r1(mean(hr.slice(i0, i + 1))),
                elev: alt.length === n ? Math.round(alt[i] - alt[i0]) : null,
              });
              i0 = i; k++;
            }
          }
        }

        // halves (aerobic drift)
        let halves = null;
        if (n > 20 && hr.length === n) {
          const mid = Math.floor(n / 2);
          const h = (a: number, b: number) => ({ avgHr: r1(mean(hr.slice(a, b))), kmh: v.length === n ? r1((mean(v.slice(a, b)) ?? 0) * 3.6) : null });
          const a = h(0, mid), b = h(mid, n);
          const ef = (x: any) => (x.avgHr && x.kmh ? x.kmh / x.avgHr : null);
          const ea = ef(a), eb = ef(b);
          halves = { first: a, second: b, driftPct: ea && eb ? r1(((ea - eb) / ea) * 100) : null };
        }

        let timeAboveHr = null;
        if (hrThreshold && hr.length === n) {
          let secs = 0;
          for (let i = 1; i < n; i++) if (hr[i] > hrThreshold) secs += t[i] - t[i - 1];
          timeAboveHr = { threshold: hrThreshold, secs };
        }

        // downsampled streams: mean over each window (time, distance and altitude at window start)
        const step = Math.max(1, resolution);
        const samples: any[] = [];
        const avg = (a: number[], i0: number, i1: number) => {
          let sum = 0, k = 0;
          for (let j = i0; j < i1; j++) { const x = a[j]; if (Number.isFinite(x) && x > 0) { sum += x; k++; } }
          return k ? sum / k : null;
        };
        let i0 = 0;
        while (i0 < n) {
          let i1 = i0 + 1;
          while (i1 < n && t[i1] < t[i0] + step) i1++;
          const r0 = (x: number | null) => (x == null ? null : Math.round(x));
          samples.push([
            t[i0], r0(avg(hr, i0, i1)), v.length ? r1((avg(v, i0, i1) ?? 0) * 3.6) : null,
            d[i0] != null ? Math.round(d[i0]) : null, alt[i0] != null ? Math.round(alt[i0]) : null, r0(avg(cad, i0, i1)),
            pw.length ? r0(avg(pw, i0, i1)) : null, gct.length ? r0(avg(gct, i0, i1)) : null,
            vo.length ? r1(avg(vo, i0, i1)) : null, stp.length ? r0(avg(stp, i0, i1)) : null,
            rsp.length === n ? r1(avg(rsp, i0, i1)) : null,
          ]);
          i0 = i1;
        }

        const out = {
          activityId,
          laps,
          splits,
          halves,
          timeAboveHr,
          streams: { columns: ["sec", "hr", "kmh", "m", "alt", "cadence", "watts", "gct_ms", "vo_mm", "step_mm", "resp_brpm"], resolution: step, data: samples },
          errors: [ivRes, stRes].filter((r) => r.status === "rejected").map((r: any) => String(r.reason)),
        };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getActivityTrack",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077681"),
        maxPoints: z.number().optional().describe("Max GPS points to return (evenly thinned by time), default 1500"),
      },
      async ({ activityId, maxPoints = 1500 }) => {
        const id = encodeURIComponent(activityId);
        const raw = await this.icu(`/activity/${id}/streams?types=time,latlng,altitude,heartrate,distance`);
        const s: Record<string, any> = {};
        if (Array.isArray(raw)) for (const x of raw as any[]) if (x?.type) s[x.type] = x;
        const t: number[] = s.time?.data ?? [];
        const ll = s.latlng;
        if (!ll || !Array.isArray(ll.data) || !ll.data.length) {
          return { content: [{ type: "text", text: JSON.stringify({ activityId, points: 0, note: "No GPS track stored for this activity (indoor, treadmill or GPS off)." }) }] };
        }
        // intervals.icu keeps latitudes in data and longitudes in data2; accept [lat,lng] pairs too
        const lat = (i: number) => (Array.isArray(ll.data[i]) ? ll.data[i][0] : ll.data[i]);
        const lng = (i: number) => (Array.isArray(ll.data[i]) ? ll.data[i][1] : ll.data2?.[i]);
        const alt: number[] = s.altitude?.data ?? [], hr: number[] = s.heartrate?.data ?? [], d: number[] = s.distance?.data ?? [];
        const n = ll.data.length;
        const keep: number[] = [];
        for (let i = 0; i < n; i++) if (Number.isFinite(lat(i)) && Number.isFinite(lng(i)) && !(lat(i) === 0 && lng(i) === 0)) keep.push(i);
        const step = Math.max(1, Math.ceil(keep.length / Math.max(10, maxPoints)));
        const pick = keep.filter((_, k) => k % step === 0 || k === keep.length - 1);
        const r = (x: number | undefined, f: number) => (x == null || !Number.isFinite(x) ? null : Math.round(x * f) / f);
        const data = pick.map((i) => [t[i] ?? null, r(lat(i), 1e6), r(lng(i), 1e6), r(alt[i], 10), hr[i] ?? null, r(d[i], 1)]);
        const lats = pick.map(lat), lngs = pick.map(lng);
        const out = {
          activityId,
          points: data.length,
          bounds: { south: Math.min(...lats), west: Math.min(...lngs), north: Math.max(...lats), east: Math.max(...lngs) },
          start: data[0] ? { lat: data[0][1], lon: data[0][2] } : null,
          end: data.length ? { lat: data[data.length - 1][1], lon: data[data.length - 1][2] } : null,
          track: { columns: ["sec", "lat", "lon", "alt", "hr", "m"], data },
        };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    // --- research tools: lets the coach look up sources on its own ---
    const UA = "Mozilla/5.0 (compatible; BasekampCoach/1.0)";
    const clean = (html: string) => html
      .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<(br|p|div|li|h[1-6]|tr|section|article)[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
      .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

    this.server.tool(
      "webSearch",
      {
        query: z.string().describe("Search query, e.g. 'Uphill Athlete heart rate drift test'"),
        max: z.number().optional().describe("Max results, default 8"),
      },
      async ({ query, max = 8 }) => {
        const out: { title: string; url: string; snippet: string }[] = [];
        const tried: string[] = [];
        const add = (title: string, url: string, snippet: string) => {
          if (!url || out.length >= max || out.some((o) => o.url === url)) return;
          if (/duckduckgo\.com\/y\.js|bing\.com\/aclick/.test(url)) return;
          out.push({ title: clean(title), url, snippet: clean(snippet).slice(0, 400) });
        };
        const words = query.toLowerCase().replace(/[^a-z0-9æøåäöü\s.-]/g, " ").split(/\s+/).filter((w) => w.length >= 4);
        const need = Math.max(1, Math.ceil(words.length / 2));
        const relevant = (t: string) => { if (!words.length) return true; const l = t.toLowerCase(); return words.filter((w) => l.includes(w.replace(/^www\./, "").replace(/\.(com|org|no|net)$/, ""))).length >= need; };
        const addR = (title: string, url: string, snippet: string) => { if (relevant(title + " " + url + " " + snippet)) add(title, url, snippet); };
        // 1) Bing RSS (only results that match the query words)
        try {
          const r = await fetch("https://www.bing.com/search?format=rss&setlang=en&cc=us&mkt=en-US&count=" + Math.min(max * 3, 30) + "&q=" + encodeURIComponent(query), { headers: { "User-Agent": UA, "Accept-Language": "en,nb;q=0.8" } });
          const x = await r.text(); tried.push("bing:" + r.status);
          for (const it of x.match(/<item>[\s\S]*?<\/item>/g) || []) {
            const g = (t: string) => ((it.match(new RegExp(`<${t}>([\\s\\S]*?)<\\/${t}>`)) || [])[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "");
            addR(g("title"), g("link").trim(), g("description"));
          }
        } catch (e) { tried.push("bing:err"); }
        // 2) DuckDuckGo lite
        if (out.length < 3) try {
          const r = await fetch("https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(query), { headers: { "User-Agent": UA } });
          const h = await r.text(); tried.push("ddg-lite:" + r.status);
          const re = /<a[^>]+href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>[\s\S]*?class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(h))) { let u = m[1]; const q = u.match(/[?&]uddg=([^&]+)/); if (q) u = decodeURIComponent(q[1]); if (u.startsWith("//")) u = "https:" + u; addR(m[2], u, m[3]); }
        } catch (e) { tried.push("ddg-lite:err"); }
        // 3) DuckDuckGo html
        if (out.length < 3) try {
          const r = await fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), { headers: { "User-Agent": UA } });
          const h = await r.text(); tried.push("ddg-html:" + r.status);
          const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(h))) { let u = m[1]; const q = u.match(/[?&]uddg=([^&]+)/); if (q) u = decodeURIComponent(q[1]); if (u.startsWith("//")) u = "https:" + u; addR(m[2], u, m[3] || ""); }
        } catch (e) { tried.push("ddg-html:err"); }
        // 4) Marginalia (small independent index; often blogs/forums)
        if (out.length < 3) try {
          const r = await fetch("https://api.marginalia.nu/public/search/" + encodeURIComponent(query) + "?count=" + max, { headers: { "User-Agent": UA } });
          const j = await r.json() as any; tried.push("marginalia:" + r.status);
          for (const x of j?.results || []) addR(x.title || "", x.url || "", x.description || "");
        } catch (e) { tried.push("marginalia:err"); }
        return { content: [{ type: "text", text: JSON.stringify({ query, results: out, note: out.length ? undefined : "No results from " + tried.join(", ") + ". Try searchStudies, or fetchPage on a known site (e.g. https://uphillathlete.com/?s=...)." }) }] };
      },
    );

    this.server.tool(
      "fetchPage",
      {
        url: z.string().describe("Full https URL of a public web page"),
        maxChars: z.number().optional().describe("Max characters of text to return, default 15000"),
        raw: z.boolean().optional().describe("Return raw HTML instead of cleaned text"),
      },
      async ({ url, maxChars = 15000, raw: wantRaw = false }) => {
        if (!/^https:\/\//.test(url)) throw new Error("Only https URLs");
        // Scholarly pages often show only a cookie wall to bots: read via the open APIs instead
        const pm = url.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/) || url.match(/ncbi\.nlm\.nih\.gov\/pubmed\/(\d+)/);
        const pmc = url.match(/(PMC\d+)/i);
        const doi = url.match(/doi\.org\/(10\.[^?#\s]+)/i);
        if (pm || pmc || doi) {
          const q = pm ? `EXT_ID:${pm[1]} AND SRC:MED` : pmc ? `PMCID:${pmc[1].toUpperCase()}` : `DOI:"${decodeURIComponent(doi![1])}"`;
          const j = await (await fetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=1&query=${encodeURIComponent(q)}`, { headers: { "User-Agent": UA } })).json().catch(() => null) as any;
          const x = j?.resultList?.result?.[0];
          let body = "", abs = x ? clean(x.abstractText || "") : "";
          const pmcid = x?.pmcid || (pmc && pmc[1].toUpperCase());
          if (pmcid) {
            const xr = await fetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, { headers: { "User-Agent": UA } }).catch(() => null);
            if (xr && xr.ok) { const xml = await xr.text(); const b = xml.match(/<body[\s\S]*<\/body>/); body = clean((b ? b[0] : "").replace(/<title>/g, "\n## ").replace(/<\/title>/g, "\n").replace(/<xref[^>]*>[\s\S]*?<\/xref>/g, "")); }
          }
          if (!abs && pm) {
            const t = await (await fetch(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&rettype=abstract&retmode=text&id=${pm[1]}`, { headers: { "User-Agent": UA } })).text().catch(() => "");
            abs = t;
          }
          if (abs || body) {
            const text = (x ? `${x.title}\n${x.authorString || ""}\n${x.journalInfo?.journal?.title || ""} ${x.pubYear || ""}\n\n` : "") + "ABSTRACT\n" + abs + (body ? "\n\nFULL TEXT (open access)\n" + body : "\n\n(Full text not open access; abstract only.)");
            return { content: [{ type: "text", text: JSON.stringify({ url, status: 200, title: x?.title || "", source: "Europe PMC / PubMed API", text: text.slice(0, maxChars), truncated: text.length > maxChars }) }] };
          }
        }
        const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html,text/plain" }, redirect: "follow" });
        const type = res.headers.get("content-type") || "";
        if (!/text|html|json|xml/.test(type)) throw new Error("Not a text page: " + type);
        const raw = await res.text();
        const title = (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "";
        const text = /html/.test(type) && !wantRaw ? clean(raw) : raw;
        return { content: [{ type: "text", text: JSON.stringify({ url: res.url, status: res.status, title: clean(title), text: text.slice(0, maxChars), truncated: text.length > maxChars }) }] };
      },
    );

    this.server.tool(
      "searchStudies",
      {
        query: z.string().describe("PubMed search, e.g. 'polarized training recreational runners'"),
        max: z.number().optional().describe("Max studies, default 8"),
      },
      async ({ query, max = 8 }) => {
        // Europe PMC: includes PubMed, abstracts in one call, generous rate limits
        try {
          const r = await fetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=${max}&sort=RELEVANCE&query=${encodeURIComponent(query)}`, { headers: { "User-Agent": UA } });
          const j = await r.json() as any;
          const res: any[] = j?.resultList?.result || [];
          if (res.length) {
            const studies = res.map((x) => ({
              pmid: x.pmid, doi: x.doi, title: x.title, journal: x.journalInfo?.journal?.title || x.bookOrReportDetails?.publisher, year: x.pubYear,
              authors: (x.authorString || "").split(", ").slice(0, 3).join(", "), openAccess: x.isOpenAccess === "Y", citedBy: x.citedByCount,
              url: x.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${x.pmid}/` : x.doi ? `https://doi.org/${x.doi}` : `https://europepmc.org/article/${x.source}/${x.id}`,
              abstract: clean(x.abstractText || "").slice(0, 1800),
            }));
            return { content: [{ type: "text", text: JSON.stringify({ query, source: "Europe PMC", studies }) }] };
          }
        } catch (e) { /* fall back to PubMed */ }
        const e = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
        const wait = () => new Promise((r) => setTimeout(r, 400));
        const ids = await (await fetch(`${e}/esearch.fcgi?db=pubmed&retmode=json&sort=relevance&retmax=${max}&term=${encodeURIComponent(query)}`, { headers: { "User-Agent": UA } })).json() as any;
        const list: string[] = ids?.esearchresult?.idlist || [];
        if (!list.length) return { content: [{ type: "text", text: JSON.stringify({ query, studies: [] }) }] };
        await wait();
        const sum = await (await fetch(`${e}/esummary.fcgi?db=pubmed&retmode=json&id=${list.join(",")}`, { headers: { "User-Agent": UA } })).json() as any;
        await wait();
        const abs = await (await fetch(`${e}/efetch.fcgi?db=pubmed&rettype=abstract&retmode=text&id=${list.join(",")}`, { headers: { "User-Agent": UA } })).text();
        const studies = list.map((id) => { const r = sum?.result?.[id] || {}; return { pmid: id, title: r.title, journal: r.fulljournalname, year: (r.pubdate || "").slice(0, 4), authors: (r.authors || []).slice(0, 3).map((a: any) => a.name).join(", "), url: `https://pubmed.ncbi.nlm.nih.gov/${id}/` }; });
        return { content: [{ type: "text", text: JSON.stringify({ query, source: "PubMed", studies, abstracts: abs.slice(0, 12000) }) }] };
      },
    );
  }
}


const EX_CAT = ["bench_press","calf_raise","cardio","carry","chop","core","crunch","curl","deadlift","flye","hip_raise","hip_stability","hip_swing","hyperextension","lateral_raise","leg_curl","leg_raise","lunge","olympic_lift","plank","plyo","pull_up","push_up","row","shoulder_press","shoulder_stability","shrug","sit_up","squat","total_body","triceps_extension","warm_up","run"];
// Minimal FIT parser: returns the "set" messages (global 225) from a strength activity
function parseFitSets(buf: ArrayBuffer) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  const hs = u8[0]; if (String.fromCharCode(u8[8], u8[9], u8[10], u8[11]) !== ".FIT") throw new Error("Not a FIT file");
  const end = hs + dv.getUint32(4, true); let o = hs; const defs: Record<number, any> = {}; const sets: any[] = [];
  const rd = (pos: number, size: number, le: boolean) => size === 1 ? u8[pos] : size === 2 ? dv.getUint16(pos, le) : size === 4 ? dv.getUint32(pos, le) : null;
  while (o < end && o < u8.length) {
    const h = u8[o++];
    if (h & 0x80) { const d = defs[(h >> 5) & 3]; if (!d) break; o = readData(d); continue; }
    const local = h & 0x0f;
    if (h & 0x40) {
      const le = u8[o + 1] === 0, glob = dv.getUint16(o + 2, le), n = u8[o + 4]; o += 5; const f: any[] = [];
      for (let i = 0; i < n; i++) { f.push({num: u8[o], size: u8[o + 1]}); o += 3; }
      let dsz = 0; if (h & 0x20) { const nd = u8[o++]; for (let i = 0; i < nd; i++) { dsz += u8[o + 1]; o += 3; } }
      defs[local] = {le, glob, f, dsz}; continue;
    }
    const d = defs[local]; if (!d) break; o = readData(d);
  }
  function readData(d: any) {
    let p = o; const v: Record<number, any> = {};
    for (const f of d.f) { if (d.glob === 225) { if (f.size <= 4) v[f.num] = rd(p, f.size, d.le); else if (f.num === 7 || f.num === 8) v[f.num] = rd(p, 2, d.le); } p += f.size; }
    p += d.dsz;
    if (d.glob === 225) {
      const bad = (x: any, size: number) => x == null || x === (size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff);
      const sz = (num: number) => (d.f.find((f: any) => f.num === num) || {}).size || 4;
      sets.push({
        type: v[5] === 0 ? "rest" : "active",
        start: bad(v[6], 4) ? null : new Date((v[6] + 631065600) * 1000).toISOString(),
        secs: bad(v[0], 4) ? null : Math.round(v[0] / 100) / 10,
        reps: bad(v[3], sz(3)) ? null : v[3],
        kg: bad(v[4], sz(4)) ? null : Math.round(v[4] / 16 * 10) / 10,
        category: bad(v[7], 2) ? null : (EX_CAT[v[7]] || "cat_" + v[7]),
      });
    }
    return p;
  }
  return sets;
}
function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    const app = (await handleTreadmill(request, env)) ?? (await handleStrength(request, env));
    if (app) return app;
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
