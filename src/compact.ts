import type { Env } from "./env";
import { saveRunStats } from "./running";
import { addDays, localDate, startOfLocalDay, todayLocal } from "./time";

/** High-volume metrics whose individual samples are only kept for a while. */
export const COMPACTED_METRICS = ["heart_rate", "steps"];
export const KEEP_DAYS = 90;

// Per nightly run. Keeps it within D1's free limits (50 queries per invocation: 3 per day and metric
// plus 5 for run statistics; 100,000 row writes a day, 3 writes per deleted sample); a backlog is worked off over the following nights.
const MAX_DAYS_PER_METRIC = 7;
const MAX_SAMPLES = 10_000;

/** First local day whose individual samples are still kept. */
export function firstRawDate(tz: string): string {
  return addDays(todayLocal(tz), -KEEP_DAYS);
}

/**
 * Replaces samples older than KEEP_DAYS with one daily_stats row per day and source. Both steps of
 * a day run in one transaction. If an already compacted day is uploaded again, the record with more
 * samples is kept, so nothing is counted twice.
 */
export async function compactOldSamples(env: Env): Promise<{ metric: string; date: string; samples: number }[]> {
  const tz = env.TIMEZONE || "UTC";
  const cutoff = startOfLocalDay(firstRawDate(tz), tz);
  const done: { metric: string; date: string; samples: number }[] = [];
  let total = 0;

  // Must succeed before anything is deleted: an error here leaves all samples in place.
  const first = await env.DB.prepare(
    "SELECT MIN(start_ms) AS ms FROM samples WHERE metric IN (SELECT value FROM json_each(?1)) AND start_ms < ?2 AND value IS NOT NULL",
  )
    .bind(JSON.stringify(COMPACTED_METRICS), cutoff)
    .first<{ ms: number | null }>();
  if (!first || first.ms === null) return done;
  await saveRunStats(env, first.ms, cutoff);

  for (const metric of COMPACTED_METRICS) {
    for (let i = 0; i < MAX_DAYS_PER_METRIC && total < MAX_SAMPLES; i++) {
      const oldest = await env.DB.prepare(
        "SELECT start_ms FROM samples WHERE metric = ?1 AND start_ms < ?2 AND value IS NOT NULL ORDER BY start_ms LIMIT 1",
      )
        .bind(metric, cutoff)
        .first<{ start_ms: number }>();
      if (!oldest) break;

      const date = localDate(oldest.start_ms, tz);
      const from = startOfLocalDay(date, tz);
      const to = startOfLocalDay(addDays(date, 1), tz);
      const [, deleted] = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO daily_stats (metric, date, source, n, total, low, high, unit, first_ms, last_ms, received_at)
           SELECT metric, ?2, source, COUNT(*), SUM(value), MIN(value), MAX(value), MAX(unit),
                  MIN(start_ms), MAX(end_ms), MAX(received_at)
             FROM samples
            WHERE metric = ?1 AND start_ms >= ?3 AND start_ms < ?4 AND value IS NOT NULL
            GROUP BY source
           ON CONFLICT (metric, date, source) DO UPDATE SET
             n = excluded.n, total = excluded.total, low = excluded.low, high = excluded.high, unit = excluded.unit,
             first_ms = excluded.first_ms, last_ms = excluded.last_ms, received_at = excluded.received_at
           WHERE excluded.n >= daily_stats.n`,
        ).bind(metric, date, from, to),
        env.DB.prepare(
          "DELETE FROM samples WHERE metric = ?1 AND start_ms >= ?2 AND start_ms < ?3 AND value IS NOT NULL RETURNING 1 AS gone",
        ).bind(metric, from, to),
      ]);
      const samples = deleted.results.length;
      total += samples;
      done.push({ metric, date, samples });
    }
  }
  return done;
}
