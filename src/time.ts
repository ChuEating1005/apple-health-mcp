const DAY_MS = 24 * 60 * 60 * 1000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function parts(ms: number, timeZone: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
}

/** "YYYY-MM-DD" of an instant in the given time zone. */
export function localDate(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** "YYYY-MM-DD HH:mm" of an instant in the given time zone. */
export function localDateTime(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Offset of the time zone at an instant, in ms (local = utc + offset). */
function offsetAt(ms: number, timeZone: string): number {
  const p = parts(ms, timeZone);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms of local midnight that starts the given "YYYY-MM-DD" day. */
export function startOfLocalDay(date: string, timeZone: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let ms = guess - offsetAt(guess, timeZone);
  ms = guess - offsetAt(ms, timeZone); // second pass settles DST edges
  return ms;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  return t.toISOString().slice(0, 10);
}

export function todayLocal(timeZone: string): string {
  return localDate(Date.now(), timeZone);
}

export interface DateRange {
  startDate: string;
  endDate: string;
  /** Inclusive start, epoch ms. */
  fromMs: number;
  /** Exclusive end, epoch ms (midnight after endDate). */
  toMs: number;
}

/**
 * Resolves optional start/end dates. Defaults: the last `defaultDays` days ending today.
 * Caps the span at `maxDays`.
 */
export function resolveRange(
  timeZone: string,
  startDate?: string,
  endDate?: string,
  defaultDays = 7,
  maxDays = 366,
): DateRange {
  const end = endDate ?? todayLocal(timeZone);
  let start = startDate ?? addDays(end, -(defaultDays - 1));
  if (start > end) throw new Error(`start_date (${start}) is after end_date (${end}).`);
  const earliest = addDays(end, -(maxDays - 1));
  if (start < earliest) start = earliest;
  return {
    startDate: start,
    endDate: end,
    fromMs: startOfLocalDay(start, timeZone),
    toMs: startOfLocalDay(addDays(end, 1), timeZone),
  };
}

export { DAY_MS };
