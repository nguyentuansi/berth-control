import { db } from '../db/index.js';
import { test_settings } from '../db/schema.js';
import { eq } from 'drizzle-orm';

// Test Ops settings (docs/test-ops-spec.md §11). Stored as key → JSON in
// test_settings; the worker reads the same rows.

export const SETTING_DEFAULTS = {
  /** Runs in flight at once, across all projects (§7). */
  concurrency: 3,
  /** Logs are kept this many days, or until all of them reach retention_gb (§7). */
  retention_days: 14,
  retention_gb: 2,
  /** A red run pushes one notification (§11). */
  notify: true,
  /** No run starts below this much free disk (§13). */
  disk_floor_gb: 20,
  /** The nightly full set (§12): free suites of every enabled project with
   *  activity in the last 7 days. Off by default. */
  nightly: false,
  /** Local hour it starts at; it is started at most once a day, within 4 h of this. */
  nightly_hour: 3,
  /** The nightly run also rebuilds impact maps (V8 coverage, P5). */
  nightly_impact: true
};
export type TestSettings = typeof SETTING_DEFAULTS;

const LIMITS: Record<keyof TestSettings, [number, number] | 'bool'> = {
  concurrency: [1, 8],
  retention_days: [1, 365],
  retention_gb: [0.1, 100],
  notify: 'bool',
  disk_floor_gb: [1, 1000],
  nightly: 'bool',
  nightly_hour: [0, 23],
  nightly_impact: 'bool'
};

export function readSettings(): TestSettings {
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const row of db.select().from(test_settings).all()) {
    if (!(row.key in SETTING_DEFAULTS)) continue;
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      /* a bad value keeps the default */
    }
  }
  return out as TestSettings;
}

/** A value Test Ops keeps for itself (not a setting): e.g. the day the nightly run last started. */
export function readMark(key: string): string | null {
  return db.select().from(test_settings).where(eq(test_settings.key, `_${key}`)).get()?.value ?? null;
}
export function writeMark(key: string, value: string): void {
  db.insert(test_settings)
    .values({ key: `_${key}`, value })
    .onConflictDoUpdate({ target: test_settings.key, set: { value } })
    .run();
}

/** Check and store a partial change. Returns the new settings, or why not. */
export function writeSettings(patch: unknown): { ok: true; settings: TestSettings } | { ok: false; why: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, why: 'settings must be an object' };
  const clean: Partial<Record<keyof TestSettings, unknown>> = {};
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const lim = LIMITS[k as keyof TestSettings];
    if (!lim) return { ok: false, why: `unknown setting ${JSON.stringify(k)}; known: ${Object.keys(LIMITS).join(', ')}` };
    if (lim === 'bool') {
      if (typeof v !== 'boolean') return { ok: false, why: `${k} must be true or false` };
    } else if (typeof v !== 'number' || !Number.isFinite(v) || v < lim[0] || v > lim[1]) {
      return { ok: false, why: `${k} must be a number from ${lim[0]} to ${lim[1]}` };
    }
    clean[k as keyof TestSettings] = k === 'concurrency' || k === 'nightly_hour' ? Math.round(v as number) : v;
  }
  for (const [k, v] of Object.entries(clean)) {
    db.insert(test_settings)
      .values({ key: k, value: JSON.stringify(v) })
      .onConflictDoUpdate({ target: test_settings.key, set: { value: JSON.stringify(v) } })
      .run();
  }
  return { ok: true, settings: readSettings() };
}
