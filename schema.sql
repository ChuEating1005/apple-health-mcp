-- One row per Apple Health sample.
CREATE TABLE IF NOT EXISTS samples (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  metric      TEXT    NOT NULL,  -- heart_rate, resting_heart_rate, hrv, sleep, steps, ... (lowercase slug)
  start_ms    INTEGER NOT NULL,  -- sample start, Unix epoch milliseconds (UTC)
  end_ms      INTEGER NOT NULL,  -- sample end, Unix epoch milliseconds (UTC)
  value       REAL,              -- numeric value (bpm, ms, count ...); NULL for category samples
  value_text  TEXT    NOT NULL DEFAULT '', -- raw value as sent (sleep stage name, or the number as text)
  unit        TEXT    NOT NULL DEFAULT '',
  source      TEXT    NOT NULL DEFAULT '', -- e.g. "Apple Watch", "iPhone"
  received_at INTEGER NOT NULL   -- when the Worker stored it, epoch ms
);

-- Re-sending the same days is safe: duplicates are ignored.
CREATE UNIQUE INDEX IF NOT EXISTS samples_dedupe
  ON samples (metric, start_ms, end_ms, value_text, source);

CREATE INDEX IF NOT EXISTS samples_metric_time ON samples (metric, start_ms);

-- Old heart_rate / steps samples are compacted into one row per day and source (see src/compact.ts).
CREATE TABLE IF NOT EXISTS daily_stats (
  metric      TEXT    NOT NULL,
  date        TEXT    NOT NULL,  -- local day (TIMEZONE), YYYY-MM-DD
  source      TEXT    NOT NULL,
  n           INTEGER NOT NULL,
  total       REAL    NOT NULL,
  low         REAL    NOT NULL,
  high        REAL    NOT NULL,
  unit        TEXT    NOT NULL DEFAULT '',
  first_ms    INTEGER NOT NULL,
  last_ms     INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (metric, date, source)
) WITHOUT ROWID;

-- Heart rate and cadence of each run, saved before its samples are compacted (see src/running.ts).
CREATE TABLE IF NOT EXISTS run_stats (
  start_ms INTEGER PRIMARY KEY, -- run start, Unix epoch milliseconds (UTC)
  end_ms   INTEGER NOT NULL,
  hr_n     INTEGER NOT NULL DEFAULT 0, -- heart-rate samples behind avg_hr / max_hr
  avg_hr   REAL,
  max_hr   REAL,
  steps_ms INTEGER NOT NULL DEFAULT 0, -- time covered by the step samples behind cadence
  cadence  REAL                        -- steps per minute
);
