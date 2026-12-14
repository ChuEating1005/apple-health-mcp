import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startWorker } from "./helper.mjs";

let worker;
const call = async (name, args) => JSON.parse(await worker.callText(name, args));
/** Table rows as objects. */
const objects = ({ columns, rows }) => rows.map((r) => Object.fromEntries(r.map((v, i) => [columns[i], v])));
const at = (time, seconds = 0) => new Date(Date.parse(`${time}+08:00`) + seconds * 1000).toISOString();

before(async () => {
  worker = await startWorker();
  const samples = [];
  const add = (metric, value, start, end = start, source = "Watch", unit = "") => samples.push({ metric, value, start, end, source, unit });
  // Two 30-minute runs on one day, 30 minutes apart; the first has a 5-minute pause in the middle.
  for (const [start, stride] of [["2026-03-02T07:00:00", 1], ["2026-03-02T08:05:00", 1.2]]) {
    for (let s = 0; s <= 1800; s += 5) {
      const t = start.includes("T07") && s > 900 ? s + 300 : s;
      add("running_stride_length", s < 600 ? stride + 0.03 : stride - 0.03, at(start, t), undefined, "Watch", "m");
      add("running_vertical_oscillation", 10, at(start, t), undefined, "Watch", "cm");
      add("running_ground_contact_time", 200 + (s / 5) % 100, at(start, t), undefined, "Watch", "ms");
      add("heart_rate", s === 900 ? 180 : 150, at(start, t));
    }
  }
  // Steps at 170 per minute in the second run only, plus a daily total that must not affect cadence.
  for (let m = 0; m < 30; m++) add("steps", 170, at("2026-03-02T08:05:00", m * 60), at("2026-03-02T08:05:00", m * 60 + 60));
  add("steps", 9000, at("2026-03-02T00:00:00"), at("2026-03-02T23:59:00"), "Daily");
  add("vo2_max", 44.87, at("2026-03-02T08:36:00"));
  add("vo2_max", 43, at("2026-02-20T08:00:00"));
  // A burst that is too short to be a run.
  for (let s = 0; s < 60; s += 5) add("running_stride_length", 1, at("2026-03-03T09:00:00", s), undefined, "Watch", "m");
  for (const [day, hrv, rest] of [["2026-03-01", 50, 60], ["2026-03-02", 60, 58], ["2026-03-03", 40.5, 62]]) {
    add("hrv", hrv, at(`${day}T05:00:00`));
    add("resting_heart_rate", rest, at(`${day}T06:00:00`));
    add("sleep", "Core", at(`${day}T00:00:00`), at(`${day}T04:00:00`));
    add("sleep", "Deep", at(`${day}T04:00:00`), at(`${day}T05:00:00`));
    add("sleep", "Asleep", at(`${day}T00:00:00`), at(`${day}T06:00:00`), "App");
  }
  const stored = await worker.ingest(samples);
  assert.equal(stored.ok, true);
});
after(() => worker.stop());

test("get_running_form splits samples into runs", async () => {
  const out = await call("get_running_form", { start_date: "2026-03-01", end_date: "2026-03-04" });
  const [a, b, ...rest] = objects(out.runs);
  assert.equal(rest.length, 0);
  assert.equal(out.truncated, false);
  assert.deepEqual([a.start, a.end, a.duration_min], ["2026-03-02 07:00", "07:35", 35]);
  assert.deepEqual([b.start, b.duration_min, b.samples], ["2026-03-02 08:05", 30, 361 * 3]);
  assert.deepEqual([b.avg_hr, b.max_hr], [150, 180]);
  assert.deepEqual(out.units, { stride: "m", vertical_osc: "cm", ground_contact: "ms" });
});

test("get_running_form reports percentiles, drift, cadence and VO2 max", async () => {
  const out = await call("get_running_form", { start_date: "2026-03-01", end_date: "2026-03-04" });
  const [a, b] = objects(out.runs);
  assert.deepEqual(out.form_stats, ["avg", "median", "p10", "p90", "first_third_avg", "last_third_avg"]);
  assert.deepEqual(b.stride.slice(1), [1.17, 1.17, 1.23, 1.23, 1.17]);
  const [, median, p10, p90] = b.ground_contact;
  assert.ok(Math.abs(median - 245) <= 5 && Math.abs(p10 - 209) <= 3 && Math.abs(p90 - 288) <= 3);
  assert.deepEqual([a.cadence_spm, b.cadence_spm], [null, 170]);
  assert.deepEqual([a.vo2_max, b.vo2_max], [null, 44.87]);
  assert.equal(out.average_of_runs.vertical_osc, 10);
});

test("get_running_form split_min adds rows within each run", async () => {
  const out = await call("get_running_form", { start_date: "2026-03-02", end_date: "2026-03-02", split_min: 10 });
  const second = objects(out.splits).filter((r) => r.run === 2);
  assert.deepEqual(second.slice(0, 3).map((r) => [r.from_min, r.stride]), [[0, 1.23], [10, 1.17], [20, 1.17]]);
});

test("get_running_form without runs returns an empty table", async () => {
  const out = await call("get_running_form", { start_date: "2026-01-01", end_date: "2026-01-05" });
  assert.deepEqual(out.runs.rows, []);
});

test("get_recovery has one row per day with VO2 max carried forward", async () => {
  const out = objects(await call("get_recovery", { start_date: "2026-03-01", end_date: "2026-03-03" }));
  assert.deepEqual(out.map((d) => [d.day, d.asleep_min, d.deep_min, d.hrv_ms, d.resting_hr, d.vo2_max]), [
    ["2026-03-01", 300, 60, 50, 60, 43],
    ["2026-03-02", 300, 60, 60, 58, 44.87],
    ["2026-03-03", 300, 60, 40.5, 62, 44.87],
  ]);
  assert.equal(out[1].steps, 9000);
});

test("get_recovery groups by week and month", async () => {
  const args = { start_date: "2026-03-01", end_date: "2026-03-03" };
  const weeks = objects(await call("get_recovery", { ...args, group_by: "week" }));
  assert.deepEqual(weeks.map((w) => [w.week, w.resting_hr]), [["2026-02-23", 60], ["2026-03-02", 60]]);
  const [month] = objects(await call("get_recovery", { ...args, group_by: "month" }));
  assert.deepEqual([month.month, month.resting_hr, month.vo2_max], ["2026-03", 60, 44.87]);
});

test("get_metric keeps decimals of small values and supports intervals", async () => {
  const args = { metric: "running_stride_length", start_date: "2026-03-02", end_date: "2026-03-02" };
  const daily = await call("get_metric", args);
  assert.deepEqual([daily.days[0].min, daily.days[0].max], [0.97, 1.23]);
  const slots = await call("get_metric", { ...args, interval_min: 30 });
  assert.equal(slots.rows[0][0], "2026-03-02 07:00");
  assert.equal(slots.rows.reduce((n, r) => n + r[4], 0), 722);
  const raw = await call("get_metric", { ...args, aggregate: "samples" });
  assert.deepEqual([raw.unit, raw.rows.length, raw.rows[0]], ["m", 722, ["2026-03-02 07:00", 1.03]]);
});
