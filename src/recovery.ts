import type { Env } from "./env";
import { autoRound, dailyStats, dailySumsDedupedBySource, fetchSamples, sleepNights } from "./queries";
import { dropEmptyColumns, type Table } from "./running";
import { addDays, DAY_MS, localDate, type DateRange } from "./time";

export type Period = "day" | "week" | "month";

const COLUMNS = ["asleep_min", "core_min", "deep_min", "rem_min", "awake_min", "hrv_ms", "resting_hr", "steps", "vo2_max"] as const;
type Day = Partial<Record<(typeof COLUMNS)[number], number>>;

/** First day of the week (Monday) or month a date belongs to. */
function periodStart(date: string, period: Period): string {
  if (period === "day") return date;
  if (period === "month") return date.slice(0, 7);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

/**
 * One row per day, week or month. Weeks and months are the average of the days that have data,
 * except VO2 max: that is always the latest estimate as of the end of the row.
 */
export async function recoveryTable(env: Env, range: DateRange, tz: string, period: Period): Promise<Table> {
  const [sleep, hrv, resting, vo2, steps] = await Promise.all([
    fetchSamples(env, "sleep", range.fromMs - DAY_MS, range.toMs + DAY_MS, "end"),
    dailyStats(env, "hrv", range, tz, "avg"),
    dailyStats(env, "resting_heart_rate", range, tz, "avg"),
    env.DB.prepare("SELECT start_ms, value FROM samples WHERE metric = 'vo2_max' AND value IS NOT NULL AND start_ms < ?1 ORDER BY start_ms")
      .bind(range.toMs)
      .all<{ start_ms: number; value: number }>(),
    dailySumsDedupedBySource(env, "steps", range, tz),
  ]);

  const days = new Map<string, Day>();
  const set = (date: string, values: Day) => days.set(date, { ...days.get(date), ...values });
  for (const n of sleepNights(sleep, tz, range)) {
    if (n.asleep_min === 0) continue; // only "in bed" was recorded
    const staged = n.core_min + n.deep_min + n.rem_min > 0;
    set(n.date, { asleep_min: n.asleep_min, ...(staged ? { core_min: n.core_min, deep_min: n.deep_min, rem_min: n.rem_min, awake_min: n.awake_min } : {}) });
  }
  for (const d of hrv) set(d.date, { hrv_ms: d.avg });
  for (const d of resting) set(d.date, { resting_hr: d.avg });
  for (const d of steps) set(d.date, { steps: d.total });

  const estimates = vo2.results.map((v) => ({ date: localDate(v.start_ms, tz), value: v.value }));
  for (const { date } of estimates) if (date >= range.startDate) set(date, {});
  let next = 0;
  let latest: number | undefined;
  const groups = new Map<string, Day[]>();
  for (const [date, day] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    while (next < estimates.length && estimates[next].date <= date) latest = estimates[next++].value;
    if (latest !== undefined) day.vo2_max = latest;
    const key = periodStart(date, period);
    groups.set(key, [...(groups.get(key) ?? []), day]);
  }
  return dropEmptyColumns({
    columns: [period, ...COLUMNS],
    rows: [...groups].map(([key, group]) => [
      key,
      ...COLUMNS.map((column) => {
        const values = group.flatMap((day) => day[column] ?? []);
        if (values.length === 0) return null;
        if (column === "vo2_max") return autoRound(values[values.length - 1]);
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        return column === "hrv_ms" || column === "resting_hr" ? Math.round(mean * 10) / 10 : Math.round(mean);
      }),
    ]),
  });
}
