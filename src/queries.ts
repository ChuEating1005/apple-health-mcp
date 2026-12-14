import type { Env } from "./env";
import { addDays, localDate, localDateTime, startOfLocalDay, type DateRange } from "./time";

export interface Sample {
  metric: string;
  start_ms: number;
  end_ms: number;
  value: number | null;
  value_text: string;
  unit: string;
  source: string;
}

const MAX_ROWS = 200_000;

export async function fetchSamples(env: Env, metric: string, fromMs: number, toMs: number, by: "start" | "end" = "start", limit = MAX_ROWS): Promise<Sample[]> {
  const column = by === "start" ? "start_ms" : "end_ms";
  const { results } = await env.DB.prepare(
    `SELECT metric, start_ms, end_ms, value, value_text, unit, source
       FROM samples
      WHERE metric = ?1 AND ${column} >= ?2 AND ${column} < ?3
      ORDER BY start_ms
      LIMIT ?4`,
  )
    .bind(metric, fromMs, toMs, limit)
    .all<Sample>();
  return results;
}

export async function metricUnit(env: Env, metric: string): Promise<string> {
  const row = await env.DB.prepare("SELECT unit FROM samples WHERE metric = ?1 UNION ALL SELECT unit FROM daily_stats WHERE metric = ?1 LIMIT 1").bind(metric).first<{ unit: string }>();
  return row?.unit ?? "";
}

export interface MetricInfo {
  metric: string;
  samples: number;
  first: string;
  last: string;
  last_received: string;
  unit: string;
}

export async function listMetrics(env: Env): Promise<MetricInfo[]> {
  const { results } = await env.DB.prepare(
    // NOT INDEXED: one table scan; going through the index would read every row twice.
    `SELECT metric, SUM(samples) AS samples, MIN(first_ms) AS first_ms, MAX(last_ms) AS last_ms,
            MAX(received_ms) AS received_ms, MAX(unit) AS unit
       FROM (SELECT metric, COUNT(*) AS samples, MIN(start_ms) AS first_ms, MAX(end_ms) AS last_ms,
                    MAX(received_at) AS received_ms, MAX(unit) AS unit
               FROM samples NOT INDEXED GROUP BY metric
             UNION ALL
             SELECT metric, SUM(n), MIN(first_ms), MAX(last_ms), MAX(received_at), MAX(unit)
               FROM daily_stats GROUP BY metric)
      GROUP BY metric ORDER BY metric`,
  ).all<{ metric: string; samples: number; first_ms: number; last_ms: number; received_ms: number; unit: string }>();
  const tz = env.TIMEZONE || "UTC";
  return results.map((r) => ({
    metric: r.metric,
    samples: r.samples,
    first: localDateTime(r.first_ms, tz),
    last: localDateTime(r.last_ms, tz),
    last_received: localDateTime(r.received_ms, tz),
    unit: r.unit ?? "",
  }));
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Keeps about four significant digits, so a 0.943 m stride does not become 0.9. */
export function autoRound(n: number): number {
  const size = Math.abs(n);
  return round(n, size >= 100 ? 1 : size >= 10 ? 2 : 3);
}

/** Average, min and max per fixed interval, aggregated inside D1. */
export async function intervalStats(
  env: Env,
  metric: string,
  range: DateRange,
  tz: string,
  minutes: number,
  limit: number,
): Promise<(string | number)[][]> {
  const { results } = await env.DB.prepare(
    `SELECT CAST((start_ms - ?2) / ?4 AS INTEGER) AS slot, COUNT(*) AS n, SUM(value) AS total, MIN(value) AS low, MAX(value) AS high
       FROM samples
      WHERE metric = ?1 AND start_ms >= ?2 AND start_ms < ?3 AND value IS NOT NULL
      GROUP BY 1 ORDER BY 1 LIMIT ?5`,
  )
    .bind(metric, range.fromMs, range.toMs, minutes * 60_000, limit)
    .all<{ slot: number; n: number; total: number; low: number; high: number }>();
  return results.map((r) => [
    localDateTime(range.fromMs + r.slot * minutes * 60_000, tz),
    autoRound(r.total / r.n),
    autoRound(r.low),
    autoRound(r.high),
    r.n,
  ]);
}

interface DailyRow {
  date: string;
  source: string;
  n: number;
  total: number;
  low: number;
  high: number;
}

/**
 * Aggregates numeric samples per local day (of the sample start) and source inside D1, so the
 * Worker never loads the raw rows: a month of heart rate is well over 10,000 samples.
 */
async function dailyRows(env: Env, metric: string, range: DateRange, tz: string): Promise<DailyRow[]> {
  const days: { d: string; a: number; b: number }[] = [];
  let start = range.fromMs;
  for (let d = range.startDate; d <= range.endDate; d = addDays(d, 1)) {
    const end = startOfLocalDay(addDays(d, 1), tz);
    days.push({ d, a: start, b: end });
    start = end;
  }
  // CROSS JOIN keeps the days outermost, so each day is one range scan on samples_metric_time.
  const { results } = await env.DB.prepare(
    `SELECT json_extract(j.value, '$.d') AS date, s.source AS source, COUNT(*) AS n,
            SUM(s.value) AS total, MIN(s.value) AS low, MAX(s.value) AS high
       FROM json_each(?1) AS j
      CROSS JOIN samples AS s
      WHERE s.metric = ?2 AND s.value IS NOT NULL
        AND s.start_ms >= json_extract(j.value, '$.a') AND s.start_ms < json_extract(j.value, '$.b')
      GROUP BY 1, 2
      ORDER BY 1, 2`,
  )
    .bind(JSON.stringify(days), metric)
    .all<DailyRow>();
  const compacted = await env.DB.prepare(
    "SELECT date, source, n, total, low, high FROM daily_stats WHERE metric = ?1 AND date >= ?2 AND date <= ?3",
  )
    .bind(metric, range.startDate, range.endDate)
    .all<DailyRow>();

  // A compacted day that was uploaded again exists twice until the next nightly run: use the fuller one.
  const rows = new Map<string, DailyRow>();
  for (const row of [...results, ...compacted.results]) {
    const key = `${row.date}|${row.source}`;
    const other = rows.get(key);
    if (!other || row.n > other.n) rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
}

export interface DailyStat {
  date: string;
  count: number;
  avg?: number;
  min?: number;
  max?: number;
  sum?: number;
}

/** Daily average/min/max, or daily sum, over all sources. */
export async function dailyStats(env: Env, metric: string, range: DateRange, tz: string, mode: "avg" | "sum"): Promise<DailyStat[]> {
  const days = new Map<string, DailyRow>();
  for (const row of await dailyRows(env, metric, range, tz)) {
    const day = days.get(row.date);
    if (!day) {
      days.set(row.date, { ...row });
      continue;
    }
    day.n += row.n;
    day.total += row.total;
    day.low = Math.min(day.low, row.low);
    day.high = Math.max(day.high, row.high);
  }
  return [...days.values()].map((d) =>
    mode === "sum"
      ? { date: d.date, count: d.n, sum: autoRound(d.total) }
      : { date: d.date, count: d.n, avg: autoRound(d.total / d.n), min: autoRound(d.low), max: autoRound(d.high) },
  );
}

/** Steps etc. may arrive from both iPhone and Apple Watch; sum per source, keep the larger. */
export async function dailySumsDedupedBySource(
  env: Env,
  metric: string,
  range: DateRange,
  tz: string,
): Promise<{ date: string; total: number; by_source: Record<string, number> }[]> {
  const days = new Map<string, Record<string, number>>();
  for (const row of await dailyRows(env, metric, range, tz)) {
    const bySource = days.get(row.date) ?? {};
    bySource[row.source || "unknown"] = round(row.total, 0);
    days.set(row.date, bySource);
  }
  return [...days].map(([date, by_source]) => ({ date, total: Math.max(...Object.values(by_source)), by_source }));
}

// ---------- Sleep ----------

export type SleepStage = "in_bed" | "asleep" | "core" | "deep" | "rem" | "awake" | "unknown";

/** Maps the stage label Shortcuts sends (English or Chinese, or HealthKit's numeric code). */
export function sleepStage(text: string): SleepStage {
  const t = text.trim().toLowerCase();
  const numeric: Record<string, SleepStage> = { "0": "in_bed", "1": "asleep", "2": "awake", "3": "core", "4": "deep", "5": "rem" };
  if (t in numeric) return numeric[t];
  if (t.includes("deep") || t.includes("深")) return "deep";
  if (t.includes("rem") || t.includes("快速動眼") || t.includes("快速眼动")) return "rem";
  if (t.includes("core") || t.includes("核心") || t.includes("淺") || t.includes("浅")) return "core";
  if (t.includes("awake") || t.includes("清醒") || t.includes("醒")) return "awake";
  if (t.includes("in bed") || t.includes("inbed") || t.includes("在床") || t.includes("臥床") || t.includes("卧床")) return "in_bed";
  if (t.includes("asleep") || t.includes("sleep") || t.includes("睡")) return "asleep";
  return "unknown";
}

interface Segment {
  stage: SleepStage;
  start: number;
  end: number;
}

/**
 * Removes "asleep" time already described by staged (core/deep/REM/awake) segments. An "asleep"
 * segment that is mostly covered is the same sleep recorded twice, so it goes entirely; otherwise
 * only the covered part goes. Expects segments sorted by start.
 */
function withoutCoveredAsleep(segments: Segment[]): Segment[] {
  const covered: { start: number; end: number }[] = [];
  for (const { stage, start, end } of segments) {
    if (stage !== "core" && stage !== "deep" && stage !== "rem" && stage !== "awake") continue;
    const last = covered.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else covered.push({ start, end });
  }
  return segments.flatMap((segment) => {
    if (segment.stage !== "asleep") return [segment];
    const rest: Segment[] = [];
    let cursor = segment.start;
    for (const c of covered) {
      if (c.end <= cursor || c.start >= segment.end) continue;
      if (c.start > cursor) rest.push({ stage: "asleep", start: cursor, end: c.start });
      cursor = Math.min(segment.end, c.end);
    }
    if (cursor < segment.end) rest.push({ stage: "asleep", start: cursor, end: segment.end });
    const restMs = rest.reduce((sum, x) => sum + x.end - x.start, 0);
    return restMs < (segment.end - segment.start) / 2 ? [] : rest;
  });
}

const UNNAMED = "unknown";
const SIX_HOURS = 6 * 60 * 60 * 1000;

export interface SleepNight {
  date: string; // the day you woke up
  source: string;
  bedtime: string;
  wake_time: string;
  asleep_min: number;
  in_bed_min: number;
  core_min: number;
  deep_min: number;
  rem_min: number;
  awake_min: number;
  asleep_unspecified_min: number;
  other_sources?: Record<string, number>; // asleep minutes reported by other devices
}

/**
 * A segment belongs to the night that ends on the local date of (end + 6 h):
 * anything ending after 18:00 counts toward the next morning.
 * When several sources recorded the same night only one is used, so nothing is double counted.
 * A source with sleep stages (core/deep/REM) is preferred over one that only says "asleep",
 * unless its staged time covers less than half of the longest record (e.g. the watch died).
 * Otherwise the source with the most sleep wins.
 *
 * Shortcuts doesn't provide the source of sleep samples, so a watch and a sleep app arrive mixed
 * together. For samples without a source, "asleep" time that a staged record already covers is
 * dropped (see withoutCoveredAsleep); separate naps are kept. Overlaps within one stage count once.
 */
export function sleepNights(samples: Sample[], tz: string, range: DateRange): SleepNight[] {
  type Acc = Record<SleepStage, number> & { first: number; last: number };
  const nights = new Map<string, Map<string, Segment[]>>();
  for (const s of samples) {
    const date = localDate(s.end_ms + SIX_HOURS, tz);
    if (date < range.startDate || date > range.endDate) continue;
    const stage = sleepStage(s.value_text);
    const bySource = nights.get(date) ?? new Map<string, Segment[]>();
    nights.set(date, bySource);
    const source = s.source || UNNAMED;
    const segments = bySource.get(source) ?? [];
    segments.push({ stage, start: s.start_ms, end: s.end_ms });
    bySource.set(source, segments);
  }

  const accumulate = (source: string, segments: Segment[]): Acc => {
    const sorted = [...segments].sort((a, b) => a.start - b.start);
    const acc: Acc = { in_bed: 0, asleep: 0, core: 0, deep: 0, rem: 0, awake: 0, unknown: 0, first: Infinity, last: -Infinity };
    const coveredUntil = new Map<SleepStage, number>();
    for (const { stage, start, end } of source === UNNAMED ? withoutCoveredAsleep(sorted) : sorted) {
      const covered = coveredUntil.get(stage) ?? -Infinity;
      acc[stage] += Math.max(0, end - Math.max(start, covered)) / 60000;
      coveredUntil.set(stage, Math.max(covered, end));
      acc.first = Math.min(acc.first, start);
      acc.last = Math.max(acc.last, end);
    }
    return acc;
  };

  const stagedOf = (a: Acc) => a.core + a.deep + a.rem;
  const asleepOf = (a: Acc) => stagedOf(a) + a.asleep;
  return [...nights.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, segmentsBySource]) => {
      const bySource = new Map([...segmentsBySource].map(([src, segments]) => [src, accumulate(src, segments)] as const));
      const longest = Math.max(...[...bySource.values()].map(asleepOf));
      const hasStages = (a: Acc) => Number(stagedOf(a) > 0 && stagedOf(a) >= longest / 2);
      const ranked = [...bySource.entries()].sort(
        ([, a], [, b]) => hasStages(b) - hasStages(a) || asleepOf(b) - asleepOf(a) || b.in_bed - a.in_bed,
      );
      const [source, best] = ranked[0];
      const night: SleepNight = {
        date,
        source,
        bedtime: localDateTime(best.first, tz),
        wake_time: localDateTime(best.last, tz),
        asleep_min: Math.round(asleepOf(best)),
        in_bed_min: Math.round(best.in_bed),
        core_min: Math.round(best.core),
        deep_min: Math.round(best.deep),
        rem_min: Math.round(best.rem),
        awake_min: Math.round(best.awake),
        asleep_unspecified_min: Math.round(best.asleep),
      };
      if (ranked.length > 1) {
        night.other_sources = Object.fromEntries(ranked.slice(1).map(([src, acc]) => [src, Math.round(asleepOf(acc))]));
      }
      return night;
    });
}
