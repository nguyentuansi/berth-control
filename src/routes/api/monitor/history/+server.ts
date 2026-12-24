import { json, error } from '@sveltejs/kit';
import { gte, lte, and, asc, inArray } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { requireUser } from '$lib/server/auth.js';
import { netTotalBps, physicalInterfaces } from '$lib/server/monitor/net.js';
import type { HostSample } from '$lib/server/monitor/sensors-shared.js';
import { foldPoint, newPoint, seriesValues, type HistoryPoint } from '$lib/monitor-series.js';

// Time-range query for the charts page.
//
// Query params:
//   from   — ms-since-epoch (defaults to 1h ago)
//   to     — ms-since-epoch (defaults to now)
//   max    — cap on rows returned. We downsample server-side to keep the
//            response shape predictable for the client; default 600.
//
// Why downsample on the server: a 90-day window at 10-second granularity is
// ~780k rows. The chart renderer chokes past ~2k points, and the network
// transfer is wasteful — most adjacent samples are nearly identical.
// The window is divided into `max` equal buckets. Every reading in a bucket
// counts: each returned sample carries `avg` and `max` for the charted values
// (see monitor-series.ts), so a short spike still shows up on a 30-day chart.
// The other fields come from the newest row in the bucket.
//
// `bucket_ms` is 0 when every row fits and nothing was combined.
//
// JSON columns (cpu_util_cores, net_per_iface, misc_temps, cpu_core_temps)
// are returned parsed so the client doesn't re-JSON-parse each row.

export const GET: RequestHandler = async ({ url, locals }) => {
  requireUser(locals);

  const now = Date.now();
  const from = Number(url.searchParams.get('from') ?? now - 3_600_000);
  const to = Number(url.searchParams.get('to') ?? now);
  const max = Math.min(2000, Math.max(50, Number(url.searchParams.get('max') ?? 600)));
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw error(400, 'invalid range');
  }

  const hr = schema.host_readings;
  // First pass: only the columns the charts need, over every row.
  const readings = db
    .select({
      id: hr.id,
      ts: hr.ts,
      cpu_util_total: hr.cpu_util_total,
      cpu_pkg_temp: hr.cpu_pkg_temp,
      gpu_temp: hr.gpu_temp,
      misc_temps: hr.misc_temps,
      mem_total_mb: hr.mem_total_mb,
      mem_available_mb: hr.mem_available_mb,
      net_per_iface: hr.net_per_iface
    })
    .from(hr)
    .where(and(gte(hr.ts, new Date(from)), lte(hr.ts, new Date(to))))
    .orderBy(asc(hr.ts))
    .all();

  // Parse JSON columns so the client doesn't need to. The DB-side column is
  // TEXT — Drizzle gives it back as a string.
  const parseJson = (v: unknown): unknown => {
    if (v == null) return null;
    if (typeof v !== 'string') return v;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  };

  // Empty buckets produce nothing — gaps in the chart honestly reflect
  // missing data instead of inventing a value.
  const bucketMs = readings.length <= max ? 0 : (to - from) / max;
  const physical = physicalInterfaces();
  const points = new Map<number, HistoryPoint>(); // keyed by the id of the newest row
  let current: { id: number; index: number; point: HistoryPoint } | null = null;
  for (const r of readings) {
    const ts = r.ts.getTime();
    const v = seriesValues({
      ...r,
      misc_temps: parseJson(r.misc_temps) as Record<string, number> | null,
      net_total_bps: netTotalBps(parseJson(r.net_per_iface) as HostSample['net_per_iface'], physical)
    });
    // `to` itself would land one past the last bucket.
    const index = bucketMs > 0 ? Math.min(max - 1, Math.floor((ts - from) / bucketMs)) : -1;
    if (current && bucketMs > 0 && index === current.index) {
      foldPoint(current.point, ts, v);
      current.id = r.id;
      continue;
    }
    if (current) points.set(current.id, current.point);
    current = { id: r.id, index, point: newPoint(ts, v, bucketMs > 0 ? from + index * bucketMs : ts) };
  }
  if (current) points.set(current.id, current.point);

  // Second pass: the full rows behind the returned points.
  const rows = db
    .select()
    .from(hr)
    .where(inArray(hr.id, [...points.keys()]))
    .orderBy(asc(hr.ts))
    .all();

  const samples = rows.map((r) => ({
    ...points.get(r.id)!,
    cpu_util_total: r.cpu_util_total,
    cpu_util_cores: parseJson(r.cpu_util_cores),
    cpu_pkg_temp: r.cpu_pkg_temp,
    cpu_core_temps: parseJson(r.cpu_core_temps),
    gpu_temp: r.gpu_temp,
    gpu_power_w: r.gpu_power_w,
    gpu_mem_used_mb: r.gpu_mem_used_mb,
    gpu_mem_total_mb: r.gpu_mem_total_mb,
    gpu_fan_pct: r.gpu_fan_pct,
    gpu_util_pct: r.gpu_util_pct,
    mem_total_mb: r.mem_total_mb,
    mem_available_mb: r.mem_available_mb,
    mem_buffers_mb: r.mem_buffers_mb,
    mem_cached_mb: r.mem_cached_mb,
    swap_total_mb: r.swap_total_mb,
    swap_free_mb: r.swap_free_mb,
    disk_total_gb: r.disk_total_gb,
    disk_used_gb: r.disk_used_gb,
    disk_avail_gb: r.disk_avail_gb,
    net_per_iface: parseJson(r.net_per_iface),
    misc_temps: parseJson(r.misc_temps)
  }));

  return json({ from, to, count: samples.length, bucket_ms: bucketMs, samples });
};
