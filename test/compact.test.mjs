import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startWorker } from "./helper.mjs";

let worker;
before(async () => (worker = await startWorker()));
after(() => worker.stop());

const at = (time, seconds = 0) => new Date(Date.parse(`${time}+08:00`) + seconds * 1000).toISOString();
const form = async () => {
  const { runs } = JSON.parse(await worker.callText("get_running_form", { start_date: "2025-03-01", end_date: "2025-04-30" }));
  return runs;
};
const rawLeft = () => worker.db.prepare("SELECT COUNT(*) AS n FROM samples WHERE metric IN ('heart_rate', 'steps')").first("n");
/** A 30-minute run with a rising heart rate and 165 steps per minute. */
function run(start, hr) {
  const samples = [];
  for (let s = 0; s <= 1800; s += 10) {
    samples.push({ metric: "running_stride_length", value: 1, unit: "m", start: at(start, s), end: at(start, s), source: "Watch" });
    samples.push({ metric: "heart_rate", value: hr + Math.floor(s / 100), start: at(start, s), end: at(start, s), source: "Watch" });
  }
  for (let m = 0; m < 30; m++) samples.push({ metric: "steps", value: 165, start: at(start, m * 60), end: at(start, m * 60 + 60), source: "Watch" });
  return samples;
}

test("old runs keep heart rate and cadence after compaction", async () => {
  // Ten run days, more than one night can compact; one run crosses midnight.
  for (let d = 10; d < 20; d++) await worker.ingest(run(`2025-03-${d}T${d === 13 ? "23:45" : "19:00"}:00`, 130 + d));
  const original = await form();
  assert.equal(original.rows.length, 10);
  const [first] = original.rows;
  assert.equal(first[original.columns.indexOf("cadence_spm")], 165);
  assert.equal(first[original.columns.indexOf("max_hr")], 158);

  for (let night = 1; night <= 4; night++) {
    await worker.nightly();
    assert.deepEqual(await form(), original, `after night ${night}`);
  }
  assert.equal(await rawLeft(), 0);
});

test("uploading part of a compacted run again does not replace the saved values", async () => {
  const original = await form();
  await worker.ingest(run("2025-03-10T19:00:00", 60).filter((s) => s.metric !== "running_stride_length").slice(0, 20));
  await worker.nightly();
  assert.deepEqual(await form(), original);
});

test("samples are kept when run statistics cannot be saved", async () => {
  await worker.ingest(run("2025-04-10T19:00:00", 140));
  const before = await rawLeft();
  await worker.db.prepare("ALTER TABLE run_stats RENAME TO run_stats_away").run();
  await worker.nightly().catch(() => {});
  assert.equal(await rawLeft(), before);
  await worker.db.prepare("ALTER TABLE run_stats_away RENAME TO run_stats").run();
});
