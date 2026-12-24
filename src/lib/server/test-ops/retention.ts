import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../db/index.js';
import { events } from '../db/schema.js';
import { readSettings } from './settings.js';
import { TEST_LOGS } from '../../../../tools/test-ops/lib/paths.mjs';

// Test Ops: log retention (docs/test-ops-spec.md §7): 14 days or 2 GB in
// total, whichever comes first, oldest first. A unit is one run's directory
// (test-logs/<project>/<run>/) or one capture-mode record (test-logs/exec/<id>/).
// A unit touched in the last 10 minutes is never removed: it may be running.

const EVERY_MS = 60 * 60_000;
const BUSY_MS = 10 * 60_000;

function sizeOf(dir: string): { bytes: number; mtime: number } {
  let bytes = 0, mtime = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        try {
          const st = statSync(p);
          bytes += st.size;
          if (st.mtimeMs > mtime) mtime = st.mtimeMs;
        } catch {
          /* gone meanwhile */
        }
      }
    }
  };
  try {
    walk(dir);
    if (!mtime) mtime = statSync(dir).mtimeMs;
  } catch {
    /* */
  }
  return { bytes, mtime };
}

export function sweepLogs(): { removed: number; freed: number; kept: number; keptBytes: number } {
  if (!existsSync(TEST_LOGS)) return { removed: 0, freed: 0, kept: 0, keptBytes: 0 };
  const s = readSettings();
  const units: { dir: string; bytes: number; mtime: number }[] = [];
  for (const top of readdirSync(TEST_LOGS)) {
    const t = join(TEST_LOGS, top);
    try {
      if (!statSync(t).isDirectory()) continue;
      for (const u of readdirSync(t)) {
        const dir = join(t, u);
        if (statSync(dir).isDirectory()) units.push({ dir, ...sizeOf(dir) });
      }
    } catch {
      /* */
    }
  }
  units.sort((a, b) => a.mtime - b.mtime);
  const now = Date.now();
  const maxAge = s.retention_days * 86_400_000;
  const maxBytes = s.retention_gb * 1024 ** 3;
  let total = units.reduce((a, u) => a + u.bytes, 0);
  let removed = 0, freed = 0;
  for (const u of units) {
    if (now - u.mtime < BUSY_MS) continue;
    if (now - u.mtime > maxAge || total > maxBytes) {
      rmSync(u.dir, { recursive: true, force: true });
      total -= u.bytes;
      freed += u.bytes;
      removed++;
    }
  }
  if (removed) {
    db.insert(events).values({ app_id: null, level: 'info', msg: `test-ops: retention removed ${removed} log folder(s), ${Math.round(freed / 1048576)} MB (keeps ${s.retention_days} days or ${s.retention_gb} GB)` }).run();
  }
  return { removed, freed, kept: units.length - removed, keptBytes: total };
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startRetention(): void {
  if (timer) return;
  const run = () => {
    try {
      sweepLogs();
    } catch (e) {
      console.warn('[berth] test-ops: retention sweep failed:', (e as Error).message);
    }
  };
  setTimeout(run, 60_000).unref();
  timer = setInterval(run, EVERY_MS);
  timer.unref();
}
