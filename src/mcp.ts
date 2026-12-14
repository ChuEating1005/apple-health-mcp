import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { COMPACTED_METRICS, firstRawDate, KEEP_DAYS } from "./compact";
import { normalizeMetric } from "./ingest";
import { dailyStats, dailySumsDedupedBySource, fetchSamples, listMetrics, metricUnit, sleepNights } from "./queries";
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
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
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
  const server = new McpServer({ name: "apple-health", version: "1.0.0" });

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
        "Call this first to check that data is fresh before drawing conclusions.",
      annotations: READ_ONLY,
    },
    guarded(async () => result({ time_zone: tz, metrics: await listMetrics(env) })),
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
          samples: samples.map((s) => ({ time: localDateTime(s.start_ms, tz), value: s.value, source: s.source })),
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
        "Set detail to 'samples' to get every heart-rate reading for a short span (max 3 days, within the last 90 days).",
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
          samples: samples.map((s) => ({ time: localDateTime(s.start_ms, tz), value: s.value })),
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
        "Reads any other metric the Shortcut sends (for example active_energy, respiratory_rate, vo2_max). " +
        "Use list_metrics to see names. aggregate 'sum' for totals (energy, distance), 'avg' for rates; 'samples' returns raw readings (max 31 days, 2000 rows).",
      inputSchema: z.object({
        metric: z.string().min(1).describe("Metric name, as shown by list_metrics"),
        ...rangeShape,
        aggregate: z.enum(["avg", "sum", "samples"]).optional().describe("avg (default), sum, or samples"),
      }),
      annotations: READ_ONLY,
    },
    guarded(async ({ metric, start_date, end_date, aggregate }) => {
      const name = normalizeMetric(metric);
      const mode = aggregate ?? "avg";
      const range = resolveRange(tz, start_date, end_date, 7, mode === "samples" ? 31 : 366);
      if (mode === "samples") {
        const samples = await fetchSamples(env, name, range.fromMs, range.toMs, "start", 2001);
        const unit = samples[0]?.unit ?? "";
        return result({
          metric: name,
          unit,
          time_zone: tz,
          ...compactedNote(name, range.startDate, tz),
          truncated: samples.length > 2000,
          samples: samples.slice(0, 2000).map((s) => ({
            start: localDateTime(s.start_ms, tz),
            end: localDateTime(s.end_ms, tz),
            value: s.value ?? s.value_text,
            source: s.source,
          })),
        });
      }
      const unit = await metricUnit(env, name);
      return result({ metric: name, unit, time_zone: tz, start_date: range.startDate, end_date: range.endDate, days: await dailyStats(env, name, range, tz, mode) });
    }),
  );

  return server;
}
