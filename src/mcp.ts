import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { COMPACTED_METRICS, firstRawDate, KEEP_DAYS } from "./compact";
import { normalizeMetric } from "./ingest";
import { autoRound, dailyStats, dailySumsDedupedBySource, fetchSamples, intervalStats, listMetrics, metricUnit, sleepNights } from "./queries";
import { recoveryTable } from "./recovery";
import { runningForm } from "./running";
import { localDateTime, resolveRange, DAY_MS } from "./time";

const dateField = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .optional();

const rangeShape = {
  start_date: dateField.describe("First day, YYYY-MM-DD in the owner's time zone. Default: 6 days before end_date."),
  end_date: dateField.describe("Last day, YYYY-MM-DD in the owner's time zone. Default: today."),
};

function result(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Tells the model why individual readings are missing for older days. */
function compactedNote(metric: string, startDate: string, tz: string): { note?: string } {
  if (!COMPACTED_METRICS.includes(metric) || startDate >= firstRawDate(tz)) return {};
  return { note: `Individual ${metric} readings are only kept for ${KEEP_DAYS} days; for earlier days use the daily statistics.` };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function createServer(env: Env): McpServer {
  const tz = env.TIMEZONE || "UTC";
  const server = new McpServer({ name: "apple-health", version: "1.1.0" });

  const guarded =
    <A>(fn: (args: A) => Promise<ReturnType<typeof result>>) =>
    async (args: A) => {
      try {
        return await fn(args);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    };

  server.registerTool(
    "list_metrics",
    {
      title: "List synced health metrics",
      description:
        "Lists which Apple Health metrics have been synced, how many samples each has, and the first/last sample time. " +
        "Use it to check that data is fresh. For the data itself, prefer get_recovery (daily overview) and get_running_form (runs) over reading metrics one by one.",
      annotations: READ_ONLY,
    },
    guarded(async () => result({ time_zone: tz, metrics: await listMetrics(env) })),
  );

  server.registerTool(
    "get_recovery",
    {
      title: "Recovery overview",
      description:
        "Start here for readiness, recovery and trend questions. One compact table with sleep and its stages (minutes), HRV (daily average, ms), resting heart rate, steps and the latest VO2 max " +
        "as of that day, one row per day, so the single-metric tools are not needed. Sleep is on the day the owner woke up. " +
        "group_by week (starting Monday) or month gives averages over the days that have data. Max 92 days, or 366 with group_by week or month.",
      inputSchema: z.object({
        ...rangeShape,
        group_by: z.enum(["day", "week", "month"]).optional().describe("day (default), week or month"),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date, group_by }) => {
      const period = group_by ?? "day";
      const range = resolveRange(tz, start_date, end_date, 7, period === "day" ? 92 : 366);
      return result({ time_zone: tz, start_date: range.startDate, end_date: range.endDate, ...(await recoveryTable(env, range, tz, period)) });
    }),
  );

  server.registerTool(
    "get_running_form",
    {
      title: "Running form by run",
      description:
        "One row per run: time, duration, heart rate, cadence and VO2 max when available, and for each form metric [avg, median, p10, p90, first-third avg, last-third avg]; " +
        "first versus last third shows drift with fatigue. stride = metres per step (typically 0.7-1.3, longer when faster); vertical_osc = bounce per step in cm (typically 6-13, lower usually means less wasted effort); " +
        "ground_contact = ms each foot is on the ground (typically 200-300, shorter when faster). All are Apple Watch estimates and change with pace, so compare runs of similar effort. " +
        "Set split_min (for example 5 or 10) to also get averages for every few minutes of each run, to see how form and heart rate develop. " +
        "Use this instead of reading raw running_* samples. Runs are detected from Apple Watch running-form samples; distance and pace are not available. For runs older than 90 days, splits have no heart rate. " +
        "Default: the last 14 days; max 92 days (14 with split_min); only the newest 30 runs are returned.",
      inputSchema: z.object({
        start_date: dateField.describe("First day, YYYY-MM-DD in the owner's time zone. Default: 13 days before end_date."),
        end_date: rangeShape.end_date,
        split_min: z.number().int().min(1).max(60).optional().describe("Also return averages per this many minutes of each run"),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date, split_min }) => {
      const range = resolveRange(tz, start_date, end_date, 14, split_min ? 14 : 92);
      return result({ time_zone: tz, start_date: range.startDate, end_date: range.endDate, ...(await runningForm(env, range, tz, split_min)) });
    }),
  );

  server.registerTool(
    "get_sleep",
    {
      title: "Sleep by night",
      description:
        "Sleep per night from Apple Health: bedtime, wake time, total asleep minutes, and minutes in core, deep, REM and awake. " +
        "Each night is labelled with the date the owner woke up. If two devices recorded the same night, the one with sleep stages is preferred, otherwise the one with more sleep.",
      inputSchema: z.object(rangeShape),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date }) => {
      const range = resolveRange(tz, start_date, end_date);
      // Look a day either side so nights that cross midnight are complete.
      const samples = await fetchSamples(env, "sleep", range.fromMs - DAY_MS, range.toMs + DAY_MS, "end");
      const nights = sleepNights(samples, tz, range);
      const avg = nights.length ? Math.round(nights.reduce((a, n) => a + n.asleep_min, 0) / nights.length) : null;
      return result({ time_zone: tz, start_date: range.startDate, end_date: range.endDate, average_asleep_min: avg, nights });
    }),
  );

  server.registerTool(
    "get_hrv",
    {
      title: "Heart rate variability",
      description:
        "Heart rate variability (Apple Health SDNN, milliseconds). Daily average/min/max by default; set detail to 'samples' for each reading (max 31 days).",
      inputSchema: z.object({
        ...rangeShape,
        detail: z.enum(["daily", "samples"]).optional().describe("daily (default) or samples"),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date, detail }) => {
      const range = resolveRange(tz, start_date, end_date, 7, detail === "samples" ? 31 : 366);
      if (detail === "samples") {
        const samples = await fetchSamples(env, "hrv", range.fromMs, range.toMs);
        return result({
          time_zone: tz,
          unit: "ms",
          columns: ["time", "value"],
          rows: samples.map((s) => [localDateTime(s.start_ms, tz), s.value === null ? null : autoRound(s.value)]),
        });
      }
      return result({ time_zone: tz, unit: "ms", start_date: range.startDate, end_date: range.endDate, days: await dailyStats(env, "hrv", range, tz, "avg") });
    }),
  );

  server.registerTool(
    "get_heart_rate",
    {
      title: "Heart rate and resting heart rate",
      description:
        "Daily resting heart rate plus daily average/min/max heart rate (beats per minute) from Apple Health. " +
        "Set detail to 'samples' to get every heart-rate reading for a short span (max 3 days, within the last 90 days); " +
        "get_metric with interval_min is much shorter and usually enough.",
      inputSchema: z.object({
        ...rangeShape,
        detail: z.enum(["daily", "samples"]).optional().describe("daily (default) or samples"),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date, detail }) => {
      if (detail === "samples") {
        const range = resolveRange(tz, start_date, end_date, 1, 3);
        const samples = await fetchSamples(env, "heart_rate", range.fromMs, range.toMs);
        return result({
          time_zone: tz,
          unit: "bpm",
          ...compactedNote("heart_rate", range.startDate, tz),
          columns: ["time", "value"],
          rows: samples.map((s) => [localDateTime(s.start_ms, tz), s.value]),
        });
      }
      const range = resolveRange(tz, start_date, end_date);
      const [resting, hrDays] = await Promise.all([
        dailyStats(env, "resting_heart_rate", range, tz, "avg"),
        dailyStats(env, "heart_rate", range, tz, "avg"),
      ]);
      const restingByDay = new Map(resting.map((d) => [d.date, d.avg]));
      const dates = [...new Set([...restingByDay.keys(), ...hrDays.map((d) => d.date)])].sort();
      const hrByDay = new Map(hrDays.map((d) => [d.date, d]));
      return result({
        time_zone: tz,
        unit: "bpm",
        start_date: range.startDate,
        end_date: range.endDate,
        days: dates.map((date) => {
          const d = hrByDay.get(date);
          return { date, resting: restingByDay.get(date) ?? null, avg: d?.avg ?? null, min: d?.min ?? null, max: d?.max ?? null, readings: d?.count ?? 0 };
        }),
      });
    }),
  );

  server.registerTool(
    "get_steps",
    {
      title: "Daily steps",
      description: "Daily step count from Apple Health. When iPhone and Apple Watch both count steps, the larger total is used instead of adding them.",
      inputSchema: z.object(rangeShape),
      annotations: READ_ONLY,
    },
    guarded(async ({ start_date, end_date }) => {
      const range = resolveRange(tz, start_date, end_date);
      return result({ time_zone: tz, start_date: range.startDate, end_date: range.endDate, days: await dailySumsDedupedBySource(env, "steps", range, tz) });
    }),
  );

  server.registerTool(
    "get_metric",
    {
      title: "Any synced metric",
      description:
        "Reads any synced metric by name, including ones without their own tool (for example active_energy, respiratory_rate, vo2_max). " +
        "Use list_metrics to see names. aggregate 'sum' for totals (energy, distance), 'avg' for rates; 'samples' returns raw readings (max 31 days, 2000 rows). " +
        "To see changes within a day, set interval_min (for example 15) to get average, min and max per interval instead of raw readings.",
      inputSchema: z.object({
        metric: z.string().min(1).describe("Metric name, as shown by list_metrics"),
        ...rangeShape,
        aggregate: z.enum(["avg", "sum", "samples"]).optional().describe("avg (default), sum, or samples"),
        interval_min: z.number().int().min(1).max(720).optional().describe("Return avg/min/max per this many minutes (max 31 days, 500 rows). Overrides aggregate."),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ metric, start_date, end_date, aggregate, interval_min }) => {
      const name = normalizeMetric(metric);
      const mode = aggregate ?? "avg";
      const range = resolveRange(tz, start_date, end_date, 7, interval_min || mode === "samples" ? 31 : 366);
      if (interval_min) {
        const rows = await intervalStats(env, name, range, tz, interval_min, 501);
        return result({
          metric: name,
          unit: await metricUnit(env, name),
          time_zone: tz,
          ...compactedNote(name, range.startDate, tz),
          truncated: rows.length > 500,
          columns: ["time", "avg", "min", "max", "n"],
          rows: rows.slice(0, 500),
        });
      }
      if (mode === "samples") {
        const samples = await fetchSamples(env, name, range.fromMs, range.toMs, "start", 2001);
        const unit = samples[0]?.unit ?? "";
        const sources = [...new Set(samples.map((s) => s.source))];
        const instant = samples.every((s) => s.end_ms === s.start_ms);
        return result({
          metric: name,
          unit,
          time_zone: tz,
          ...compactedNote(name, range.startDate, tz),
          truncated: samples.length > 2000,
          // Instantaneous readings need no end time, and a single source is stated once.
          ...(sources.length === 1 ? { source: sources[0] } : {}),
          columns: ["start", "value", ...(instant ? [] : ["end"]), ...(sources.length > 1 ? ["source"] : [])],
          rows: samples
            .slice(0, 2000)
            .map((s) => [
              localDateTime(s.start_ms, tz),
              s.value === null ? s.value_text : autoRound(s.value),
              ...(instant ? [] : [localDateTime(s.end_ms, tz)]),
              ...(sources.length > 1 ? [s.source] : []),
            ]),
        });
      }
      const unit = await metricUnit(env, name);
      return result({ metric: name, unit, time_zone: tz, start_date: range.startDate, end_date: range.endDate, days: await dailyStats(env, name, range, tz, mode) });
    }),
  );

  return server;
}
