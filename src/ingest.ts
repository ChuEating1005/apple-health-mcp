import type { Env } from "./env";
import { bearerToken, isUsableSecret, safeEqual } from "./security";

/**
 * POST /ingest  (Authorization: Bearer <INGEST_TOKEN>)
 *
 * Accepted JSON bodies:
 *
 * 1. One metric, columns as newline-separated text (what an iPhone Shortcut produces
 *    with "Combine Text"), or as arrays:
 *      { "metric": "heart_rate", "unit": "count/min",
 *        "values": "62\n64", "starts": "2026-12-14T08:00:00+08:00\n...",
 *        "ends": "...", "sources": "Apple Watch\nApple Watch" }      // sources/unit optional
 *
 * 2. Several of those at once:  { "batches": [ {...}, {...} ] }
 *
 * 3. Row form:  { "samples": [ { "metric": "hrv", "value": 48.2, "start": "...",
 *                                "end": "...", "unit": "ms", "source": "Apple Watch" } ] }
 *
 * Re-sending overlapping days is fine: identical samples are ignored.
 */

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const ROWS_PER_STATEMENT = 2000;

interface Row {
  m: string; // metric
  s: number; // start ms
  e: number; // end ms
  v: number | null; // numeric value
  t: string; // raw value text
  u: string; // unit
  src: string; // source
}

interface Problem {
  metric: string;
  index: number;
  reason: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function asList(input: unknown): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (Array.isArray(input)) return input.map((x) => (x === null || x === undefined ? "" : String(x).trim()));
  const text = String(input).replace(/\r\n?/g, "\n").trim();
  if (text === "") return [];
  return text.split("\n").map((x) => x.trim());
}

export function normalizeMetric(name: unknown): string {
  const slug = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const aliases: Record<string, string> = {
    heartrate: "heart_rate",
    hr: "heart_rate",
    resting_hr: "resting_heart_rate",
    restingheartrate: "resting_heart_rate",
    heart_rate_variability: "hrv",
    hrv_sdnn: "hrv",
    sleep_analysis: "sleep",
    step_count: "steps",
    step: "steps",
  };
  return aliases[slug] ?? slug;
}

function parseNumber(text: string): number | null {
  if (text === "") return null;
  // Accept "48.2", "48,2" and values with a trailing unit like "48.2 ms".
  const match = /^-?\d+(?:[.,]\d+)?/.exec(text.replace(/\s/g, ""));
  if (!match) return null;
  const n = Number(match[0].replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function parseTime(text: string): number | null {
  if (!text) return null;
  if (/^\d{10,13}$/.test(text)) {
    const n = Number(text);
    return text.length === 10 ? n * 1000 : n;
  }
  // Allow "2026-12-14 08:00:00 +0800" style as well as ISO 8601.
  const cleaned = text.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2").replace(/\s+([+-]\d{2}:?\d{2}|Z)$/, "$1");
  const ms = Date.parse(cleaned);
  return Number.isNaN(ms) ? null : ms;
}

function rowsFromColumns(batch: Record<string, unknown>, problems: Problem[]): Row[] {
  const metric = normalizeMetric(batch.metric ?? batch.type);
  if (!metric) {
    problems.push({ metric: "", index: -1, reason: "missing 'metric'" });
    return [];
  }
  const values = asList(batch.values) ?? [];
  const starts = asList(batch.starts ?? batch.start_dates) ?? [];
  const ends = asList(batch.ends ?? batch.end_dates) ?? starts;
  const sources = asList(batch.sources);
  const unit = String(batch.unit ?? "").trim();

  if (values.length !== starts.length || ends.length !== starts.length) {
    problems.push({
      metric,
      index: -1,
      reason: `column lengths differ (values=${values.length}, starts=${starts.length}, ends=${ends.length}); nothing stored for this metric`,
    });
    return [];
  }

  const rows: Row[] = [];
  for (let i = 0; i < values.length; i++) {
    const s = parseTime(starts[i]);
    const e = parseTime(ends[i]);
    if (s === null || e === null) {
      problems.push({ metric, index: i, reason: `unreadable date "${starts[i]}" / "${ends[i]}"` });
      continue;
    }
    const text = values[i];
    rows.push({
      m: metric,
      s,
      e: Math.max(s, e),
      v: parseNumber(text),
      t: text,
      u: unit,
      src: sources?.[i] ?? String(batch.source ?? "").trim(),
    });
  }
  return rows;
}

function rowsFromSamples(samples: unknown[], problems: Problem[]): Row[] {
  const rows: Row[] = [];
  samples.forEach((raw, i) => {
    const sample = (raw ?? {}) as Record<string, unknown>;
    const metric = normalizeMetric(sample.metric ?? sample.type);
    const s = parseTime(String(sample.start ?? sample.startDate ?? ""));
    const e = parseTime(String(sample.end ?? sample.endDate ?? sample.start ?? ""));
    if (!metric || s === null || e === null) {
      problems.push({ metric, index: i, reason: "missing metric or unreadable start/end" });
      return;
    }
    const text = String(sample.value ?? "").trim();
    rows.push({
      m: metric,
      s,
      e: Math.max(s, e),
      v: typeof sample.value === "number" ? sample.value : parseNumber(text),
      t: text,
      u: String(sample.unit ?? "").trim(),
      src: String(sample.source ?? "").trim(),
    });
  });
  return rows;
}

async function storeRows(env: Env, rows: Row[]): Promise<number> {
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    const chunk = JSON.stringify(rows.slice(i, i + ROWS_PER_STATEMENT));
    // One bound JSON parameter per statement keeps us far below D1's per-query limits.
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO samples (metric, start_ms, end_ms, value, value_text, unit, source, received_at)
         SELECT json_extract(j.value, '$.m'), json_extract(j.value, '$.s'), json_extract(j.value, '$.e'),
                json_extract(j.value, '$.v'), json_extract(j.value, '$.t'), json_extract(j.value, '$.u'),
                json_extract(j.value, '$.src'), ?2
         FROM json_each(?1) AS j`,
      ).bind(chunk, now),
    );
  }
  if (statements.length === 0) return 0;
  const results = await env.DB.batch(statements);
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

export async function handleIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  if (!isUsableSecret(env.INGEST_TOKEN)) {
    return json({ error: "Server not configured: set the INGEST_TOKEN secret (16+ characters)." }, 503);
  }
  const token = bearerToken(request) ?? request.headers.get("X-Ingest-Token");
  if (!token || !(await safeEqual(token, env.INGEST_TOKEN))) {
    return json({ error: "Unauthorized." }, 401);
  }

  const length = Number(request.headers.get("Content-Length") ?? "0");
  if (length > MAX_BODY_BYTES) return json({ error: "Body too large; send fewer days per request." }, 413);

  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ error: "Body too large; send fewer days per request." }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: "Body is not valid JSON." }, 400);
  }

  const problems: Problem[] = [];
  let rows: Row[] = [];
  if (Array.isArray(body.samples)) {
    rows = rowsFromSamples(body.samples, problems);
  } else if (Array.isArray(body.batches)) {
    for (const batch of body.batches) rows.push(...rowsFromColumns((batch ?? {}) as Record<string, unknown>, problems));
  } else {
    rows = rowsFromColumns(body, problems);
  }

  const inserted = await storeRows(env, rows);
  const perMetric: Record<string, number> = {};
  for (const r of rows) perMetric[r.m] = (perMetric[r.m] ?? 0) + 1;

  return json({
    ok: problems.length === 0,
    received: rows.length,
    inserted,
    duplicates_ignored: rows.length - inserted,
    per_metric: perMetric,
    problems: problems.slice(0, 20),
  }, problems.length > 0 && rows.length === 0 ? 400 : 200);
}
