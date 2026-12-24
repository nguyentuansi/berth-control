// The values the /monitor charts draw, and how readings are combined when a
// long time range has more of them than the chart can show.
//
// Shared by the history endpoint (which folds stored rows into buckets) and
// the page (which folds live readings into the newest bucket), so both sides
// agree on what "average" and "peak" mean. Client-safe: no server imports.

export const SERIES_KEYS = ['cpu', 'cpu_temp', 'gpu_temp', 'nvme_temp', 'mem_pct', 'net_bps'] as const;
export type SeriesKey = (typeof SERIES_KEYS)[number];
export type SeriesValues = Record<SeriesKey, number | null>;

/** One chart point: a single reading, or every reading in one bucket. */
export interface HistoryPoint {
  /** Start of the bucket (equals `ts` for a single reading). */
  start: number;
  /** Newest reading in the point. */
  ts: number;
  /** Readings behind each value. Null readings aren't counted. */
  n: Record<SeriesKey, number>;
  avg: SeriesValues;
  max: SeriesValues;
}

export interface SeriesSource {
  cpu_util_total: number | null;
  cpu_pkg_temp: number | null;
  gpu_temp: number | null;
  misc_temps: Record<string, number> | null;
  mem_total_mb: number | null;
  mem_available_mb: number | null;
  net_total_bps: number | null;
}

export function seriesValues(s: SeriesSource): SeriesValues {
  const nvmeKey = s.misc_temps ? Object.keys(s.misc_temps).find((k) => /nvme/i.test(k)) : undefined;
  return {
    cpu: s.cpu_util_total ?? null,
    cpu_temp: s.cpu_pkg_temp ?? null,
    gpu_temp: s.gpu_temp ?? null,
    nvme_temp: nvmeKey ? s.misc_temps![nvmeKey] : null,
    mem_pct:
      s.mem_total_mb && s.mem_available_mb != null
        ? ((s.mem_total_mb - s.mem_available_mb) / s.mem_total_mb) * 100
        : null,
    net_bps: s.net_total_bps ?? null
  };
}

export function newPoint(ts: number, v: SeriesValues, start = ts): HistoryPoint {
  const n = {} as Record<SeriesKey, number>;
  for (const k of SERIES_KEYS) n[k] = v[k] == null ? 0 : 1;
  return { start, ts, n, avg: { ...v }, max: { ...v } };
}

/** Add one reading to an existing point, in place. */
export function foldPoint(p: HistoryPoint, ts: number, v: SeriesValues): void {
  p.ts = ts;
  for (const k of SERIES_KEYS) {
    const x = v[k];
    if (x == null) continue;
    p.n[k] += 1;
    p.avg[k] = p.avg[k] == null ? x : p.avg[k] + (x - p.avg[k]) / p.n[k];
    p.max[k] = p.max[k] == null ? x : Math.max(p.max[k], x);
  }
}
