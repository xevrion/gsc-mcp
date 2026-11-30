export const RANGE_PRESETS = ["last7d", "last28d", "last3m", "last6m", "last12m", "last16m"] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export interface DateRange {
  startDate: string;
  endDate: string;
}

const PRESET_DAYS: Record<RangePreset, number> = {
  last7d: 7,
  last28d: 28,
  last3m: 90,
  last6m: 180,
  last12m: 365,
  last16m: 486,
};

const DAY = 86_400_000;

// Search Console reports in Pacific time and finalized data trails by roughly
// two to three days, so ranges end three days back unless fresh data is asked for.
export const DATA_LAG_DAYS = 3;

export function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function parse(s: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Invalid date "${s}", expected YYYY-MM-DD`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date "${s}"`);
  return d;
}

function pacificToday(now: Date): Date {
  const s = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
  return parse(s);
}

export function daysBetween(range: DateRange): number {
  return Math.round((parse(range.endDate).getTime() - parse(range.startDate).getTime()) / DAY) + 1;
}

/**
 * Turns a preset or custom range into dates. Presets end at `lastFinal`, the
 * newest finalized day Search Console actually has for the site, when known;
 * otherwise at a conservative three days back.
 */
export function resolveRange(
  opts: { range?: string; startDate?: string; endDate?: string; fresh?: boolean },
  now: Date = new Date(),
  lastFinal?: string,
): DateRange {
  let { startDate, endDate } = opts;
  const range = opts.range?.trim();
  if (range && range.includes("..")) [startDate, endDate] = range.split("..").map((x) => x.trim());
  if (startDate || endDate) {
    if (!startDate || !endDate) throw new Error('Give a full range like "2026-01-01..2026-01-31"');
    if (parse(startDate) > parse(endDate)) throw new Error("The start date is after the end date");
    return { startDate, endDate };
  }
  if (range && !(RANGE_PRESETS as readonly string[]).includes(range)) throw new Error(`Unknown range "${range}". Use ${RANGE_PRESETS.join(", ")}, or "YYYY-MM-DD..YYYY-MM-DD".`);
  const days = PRESET_DAYS[(range as RangePreset) || "last28d"];
  const end = opts.fresh
    ? new Date(pacificToday(now).getTime() - DAY)
    : lastFinal
      ? parse(lastFinal)
      : new Date(pacificToday(now).getTime() - DATA_LAG_DAYS * DAY);
  const start = new Date(end.getTime() - (days - 1) * DAY);
  return { startDate: fmt(start), endDate: fmt(end) };
}

export function previousPeriod(range: DateRange): DateRange {
  const len = daysBetween(range);
  const end = new Date(parse(range.startDate).getTime() - DAY);
  const start = new Date(end.getTime() - (len - 1) * DAY);
  return { startDate: fmt(start), endDate: fmt(end) };
}

export function yearAgo(range: DateRange): DateRange {
  const shift = (s: string) => {
    const d = parse(s);
    d.setUTCFullYear(d.getUTCFullYear() - 1);
    return fmt(d);
  };
  return { startDate: shift(range.startDate), endDate: shift(range.endDate) };
}
