import type { Env } from "./env";
import { autoRound } from "./queries";
import { DAY_MS, localDateTime, type DateRange } from "./time";

/** Samples Apple Watch records only while running; runs are detected from them. */
const RUN_METRICS: Record<string, string> = {
  running_stride_length: "stride",
  running_vertical_oscillation: "vertical_osc",
  running_ground_contact_time: "ground_contact",
  running_power: "power",
  running_speed: "speed",
};
const MINUTE = 60_000;
/** A longer pause than this starts a new run. */
const MAX_GAP_MS = 10 * MINUTE;
/** Shorter bursts (running for a bus) are not reported. */
const MIN_RUN_MS = 3 * MINUTE;
/** Newest runs reported per call, to keep the answer small. */
const MAX_RUNS = 30;
/** Apple Watch stores the VO2 max estimate shortly after the workout. */
const VO2_DELAY_MS = 30 * MINUTE;

interface MinuteRow {
  metric: string;
  minute: number;
  n: number;
  total: number;
  high: number;
  first_ms: number;
  last_ms: number;
  unit: string;
}

interface Run {
  start: number;
  end: number;
  rows: MinuteRow[];
  vo2: number | null;
  heart: { n: number; avg: number; max: number } | null;
  cadence: { ms: number; spm: number } | null;
  /** Column name -> [avg, median, p10, p90, first-third avg, last-third avg]. */
  form: Map<string, number[]>;
}

const STATS = ["avg", "median", "p10", "p90", "first_third_avg", "last_third_avg"];

type Cell = string | number | null | number[];

export interface Table<C extends Cell = string | number | null> {
  columns: string[];
  rows: C[][];
}

/** Drops columns that are empty in every row. */
export function dropEmptyColumns<C extends Cell>({ columns, rows }: Table<C>): Table<C> {
  const keep = columns.map((_, i) => rows.length === 0 || rows.some((r) => r[i] !== null));
  return { columns: columns.filter((_, i) => keep[i]), rows: rows.map((r) => r.filter((_, i) => keep[i])) };
}

async function findRuns(env: Env, range: { fromMs: number; toMs: number }): Promise<Run[]> {
  const names = JSON.stringify(Object.keys(RUN_METRICS));
  // Aggregated per minute inside D1: one run is well over 1,000 samples.
  const { results } = await env.DB.prepare(
    `SELECT metric, start_ms / ${MINUTE} AS minute, COUNT(*) AS n, SUM(value) AS total, MAX(value) AS high,
            MIN(start_ms) AS first_ms, MAX(end_ms) AS last_ms, MAX(unit) AS unit
       FROM samples
      WHERE metric IN (SELECT value FROM json_each(?1)) AND start_ms >= ?2 AND start_ms < ?3 AND value IS NOT NULL
      GROUP BY 1, 2 ORDER BY 2`,
  )
    .bind(names, range.fromMs, range.toMs)
    .all<MinuteRow>();

  const runs: Run[] = [];
  for (const row of results) {
    const run = runs.at(-1);
    if (run && row.first_ms - run.end <= MAX_GAP_MS) {
      run.start = Math.min(run.start, row.first_ms);
      run.end = Math.max(run.end, row.last_ms);
      run.rows.push(row);
    } else {
      runs.push({ start: row.first_ms, end: row.last_ms, rows: [row], vo2: null, heart: null, cadence: null, form: new Map() });
    }
  }
  return runs.filter((r) => r.end - r.start >= MIN_RUN_MS);
}

const windowsOf = (runs: Run[]) => JSON.stringify(runs.map((r, i) => ({ i, a: r.start, b: r.end })));

/** Adds form statistics and the VO2 max estimate to each run. */
async function addForm(env: Env, runs: Run[]): Promise<void> {
  if (runs.length === 0) return;
  const windows = windowsOf(runs);
  const [form, vo2] = await Promise.all([
    env.DB.prepare(
      `WITH ranked AS (
         SELECT json_extract(j.value, '$.i') AS run, s.metric AS metric, s.value AS value,
                (s.start_ms - json_extract(j.value, '$.a')) * 3.0 / (json_extract(j.value, '$.b') - json_extract(j.value, '$.a')) AS third,
                ROW_NUMBER() OVER w AS rn,
                COUNT(*) OVER (PARTITION BY json_extract(j.value, '$.i'), s.metric) AS n
           FROM json_each(?1) AS j
          CROSS JOIN samples AS s
          WHERE s.metric IN (SELECT value FROM json_each(?2)) AND s.value IS NOT NULL
            AND s.start_ms >= json_extract(j.value, '$.a') AND s.start_ms <= json_extract(j.value, '$.b')
         WINDOW w AS (PARTITION BY json_extract(j.value, '$.i'), s.metric ORDER BY s.value)
       )
       SELECT run, metric, AVG(value) AS mean,
              MIN(CASE WHEN rn >= n * 0.5 THEN value END) AS median,
              MIN(CASE WHEN rn >= n * 0.1 THEN value END) AS p10,
              MIN(CASE WHEN rn >= n * 0.9 THEN value END) AS p90,
              AVG(CASE WHEN third < 1 THEN value END) AS early,
              AVG(CASE WHEN third >= 2 THEN value END) AS late
         FROM ranked GROUP BY run, metric`,
    )
      .bind(windows, JSON.stringify(Object.keys(RUN_METRICS)))
      .all<{ run: number; metric: string; mean: number; median: number; p10: number; p90: number; early: number; late: number }>(),
    env.DB.prepare("SELECT start_ms, value FROM samples WHERE metric = 'vo2_max' AND start_ms >= ?1 AND start_ms <= ?2 ORDER BY start_ms")
      .bind(runs[0].start, runs[runs.length - 1].end + VO2_DELAY_MS)
      .all<{ start_ms: number; value: number | null }>(),
  ]);
  for (const r of form.results) {
    runs[r.run].form.set(RUN_METRICS[r.metric], [r.mean, r.median, r.p10, r.p90, r.early, r.late].map(autoRound));
  }
  for (const { start_ms, value } of vo2.results) {
    // The latest run that started before the estimate, if it ended recently enough.
    const run = runs.filter((r) => r.start <= start_ms).at(-1);
    if (run && start_ms <= run.end + VO2_DELAY_MS) run.vo2 = value;
  }
}

/** Adds heart rate (also per minute, to rows) and cadence from the individual samples. */
async function addHeartAndCadence(env: Env, runs: Run[]): Promise<void> {
  if (runs.length === 0) return;
  const windows = windowsOf(runs);
  const [steps, hr] = await Promise.all([
    // Only samples inside the run: daily step totals span the whole day and say nothing about cadence.
    env.DB.prepare(
      `SELECT json_extract(j.value, '$.i') AS run, s.source AS source, SUM(s.value) AS total, SUM(s.end_ms - s.start_ms) AS ms
         FROM json_each(?1) AS j
        CROSS JOIN samples AS s
        WHERE s.metric = 'steps' AND s.value IS NOT NULL
          AND s.start_ms >= json_extract(j.value, '$.a') AND s.start_ms <= json_extract(j.value, '$.b')
          AND s.end_ms <= json_extract(j.value, '$.b') + ${MINUTE}
        GROUP BY 1, 2 ORDER BY total`,
    )
      .bind(windows)
      .all<{ run: number; source: string; total: number; ms: number }>(),
    env.DB.prepare(
      `SELECT json_extract(j.value, '$.i') AS run, 'heart_rate' AS metric, s.start_ms / ${MINUTE} AS minute,
              COUNT(*) AS n, SUM(s.value) AS total, MAX(s.value) AS high,
              MIN(s.start_ms) AS first_ms, MAX(s.end_ms) AS last_ms, 'bpm' AS unit
         FROM json_each(?1) AS j
        CROSS JOIN samples AS s
        WHERE s.metric = 'heart_rate' AND s.value IS NOT NULL
          AND s.start_ms >= json_extract(j.value, '$.a') AND s.start_ms <= json_extract(j.value, '$.b')
        GROUP BY 1, 3`,
    )
      .bind(windows)
      .all<MinuteRow & { run: number }>(),
  ]);
  // Ordered by total, so the source with the most steps wins. It must cover most of the run.
  for (const { run, total, ms } of steps.results) {
    if (ms >= (runs[run].end - runs[run].start) * 0.8) runs[run].cadence = { ms, spm: total / (ms / MINUTE) };
  }
  for (const row of hr.results) runs[row.run].rows.push(row);
  for (const run of runs) run.heart = heartRate(run.rows);
}

/**
 * Keeps heart rate and cadence of runs whose samples are about to be compacted. A saved value is
 * only replaced by one based on more samples, so a partly compacted run never overwrites it.
 */
export async function saveRunStats(env: Env, fromMs: number, toMs: number): Promise<void> {
  // A day either side, so runs that cross midnight are complete.
  const runs = (await findRuns(env, { fromMs: fromMs - DAY_MS, toMs: toMs + DAY_MS })).filter((r) => r.start < toMs);
  await addHeartAndCadence(env, runs);
  const rows = runs
    .filter((r) => r.heart || r.cadence)
    .map((r) => ({
      a: r.start,
      b: r.end,
      n: r.heart?.n ?? 0,
      avg: r.heart?.avg ?? null,
      max: r.heart?.max ?? null,
      ms: r.cadence?.ms ?? 0,
      spm: r.cadence?.spm ?? null,
    }));
  if (rows.length === 0) return;
  await env.DB.prepare(
    `INSERT INTO run_stats (start_ms, end_ms, hr_n, avg_hr, max_hr, steps_ms, cadence)
     SELECT json_extract(j.value, '$.a'), json_extract(j.value, '$.b'), json_extract(j.value, '$.n'), json_extract(j.value, '$.avg'),
            json_extract(j.value, '$.max'), json_extract(j.value, '$.ms'), json_extract(j.value, '$.spm')
       FROM json_each(?1) AS j WHERE true
     ON CONFLICT (start_ms) DO UPDATE SET
       end_ms = MAX(end_ms, excluded.end_ms),
       avg_hr = CASE WHEN excluded.hr_n >= hr_n THEN excluded.avg_hr ELSE avg_hr END,
       max_hr = CASE WHEN excluded.hr_n >= hr_n THEN excluded.max_hr ELSE max_hr END,
       hr_n = MAX(hr_n, excluded.hr_n),
       cadence = CASE WHEN excluded.steps_ms >= steps_ms THEN excluded.cadence ELSE cadence END,
       steps_ms = MAX(steps_ms, excluded.steps_ms)`,
  )
    .bind(JSON.stringify(rows))
    .run();
}

/** Fills in heart rate and cadence from run_stats where the individual samples are gone. */
async function addSavedStats(env: Env, runs: Run[]): Promise<void> {
  if (runs.length === 0) return;
  const { results } = await env.DB.prepare("SELECT * FROM run_stats WHERE start_ms <= ?1 AND end_ms >= ?2")
    .bind(runs[runs.length - 1].end, runs[0].start)
    .all<{ start_ms: number; end_ms: number; hr_n: number; avg_hr: number | null; max_hr: number | null; steps_ms: number; cadence: number | null }>();
  for (const saved of results) {
    const run = runs.find((r) => r.start <= saved.end_ms && r.end >= saved.start_ms);
    if (!run) continue;
    if (saved.avg_hr !== null && saved.max_hr !== null && saved.hr_n > (run.heart?.n ?? 0)) {
      run.heart = { n: saved.hr_n, avg: saved.avg_hr, max: saved.max_hr };
    }
    if (saved.cadence !== null && saved.steps_ms > (run.cadence?.ms ?? 0)) run.cadence = { ms: saved.steps_ms, spm: saved.cadence };
  }
}

function average(rows: MinuteRow[], metric: string): number | null {
  let n = 0;
  let total = 0;
  for (const row of rows) {
    if (row.metric !== metric) continue;
    n += row.n;
    total += row.total;
  }
  return n ? total / n : null;
}

function heartRate(rows: MinuteRow[]): Run["heart"] {
  const avg = average(rows, "heart_rate");
  if (avg === null) return null;
  const hr = rows.filter((r) => r.metric === "heart_rate");
  return { n: hr.reduce((n, r) => n + r.n, 0), avg, max: Math.max(...hr.map((r) => r.high)) };
}

const heartCells = (heart: Run["heart"]) => (heart ? [Math.round(heart.avg), Math.round(heart.max)] : [null, null]);

export interface RunsResult {
  units: Record<string, string>;
  /** What the numbers in each form cell of `runs` mean. */
  form_stats: string[];
  truncated: boolean;
  /** Plain average over the listed runs. */
  average_of_runs: Record<string, number>;
  runs: Table<Cell>;
  splits?: Table;
}

/** One row per run; with splitMin, also one row per splitMin minutes of each run. */
export async function runningForm(env: Env, range: DateRange, tz: string, splitMin?: number): Promise<RunsResult> {
  const found = await findRuns(env, range);
  const runs = found.slice(-MAX_RUNS);
  await Promise.all([addForm(env, runs), addHeartAndCadence(env, runs)]);
  await addSavedStats(env, runs);

  const units: Record<string, string> = {};
  for (const run of runs) for (const row of run.rows) if (RUN_METRICS[row.metric]) units[RUN_METRICS[row.metric]] ||= row.unit;
  const formColumns = Object.values(RUN_METRICS).filter((column) => runs.some((r) => r.form.has(column)));

  const averageOfRuns: Record<string, number> = {};
  for (const column of formColumns) {
    const means = runs.flatMap((r) => r.form.get(column)?.[0] ?? []);
    averageOfRuns[column] = autoRound(means.reduce((a, b) => a + b, 0) / means.length);
  }

  const out: RunsResult = {
    units,
    form_stats: STATS,
    truncated: found.length > runs.length,
    average_of_runs: averageOfRuns,
    runs: dropEmptyColumns<Cell>({
      columns: ["run", "start", "end", "duration_min", "samples", "avg_hr", "max_hr", "cadence_spm", "vo2_max", ...formColumns],
      rows: runs.map((r, i) => [
        i + 1,
        localDateTime(r.start, tz),
        localDateTime(r.end, tz).slice(11),
        Math.round((r.end - r.start) / MINUTE),
        r.rows.reduce((n, row) => n + (row.metric === "heart_rate" ? 0 : row.n), 0),
        ...heartCells(r.heart),
        r.cadence && Math.round(r.cadence.spm),
        r.vo2,
        ...formColumns.map((column) => r.form.get(column) ?? null),
      ]),
    }),
  };
  if (splitMin) {
    const rows: Table["rows"] = [];
    runs.forEach((run, i) => {
      const groups = new Map<number, MinuteRow[]>();
      for (const row of run.rows) {
        const index = Math.floor((row.minute - Math.floor(run.start / MINUTE)) / splitMin);
        const group = groups.get(index);
        if (group) group.push(row);
        else groups.set(index, [row]);
      }
      for (const [index, group] of [...groups].sort(([a], [b]) => a - b)) {
        const form = Object.keys(RUN_METRICS).map((metric) => average(group, metric));
        rows.push([i + 1, index * splitMin, ...heartCells(heartRate(group)), ...form.map((n) => (n === null ? null : autoRound(n)))]);
      }
    });
    out.splits = dropEmptyColumns({ columns: ["run", "from_min", "avg_hr", "max_hr", ...Object.values(RUN_METRICS)], rows });
  }
  return out;
}
