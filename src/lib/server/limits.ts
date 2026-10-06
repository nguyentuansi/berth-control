import { totalmem } from 'node:os';
import { resolve } from 'node:path';
import type { App } from './db/schema.js';

// Every app berth-control starts runs under a governor (tools/governed.mjs):
// a small process that samples the app's process tree, restarts it when it
// crosses a limit, and stops it when nobody has used it.
//
// Why. On 2026-10-05 a `wrangler dev` this dashboard had started 36 days
// earlier reached macOS's limit of 245 760 open sockets, 19.8 GB and a full
// core, and held them for 20 hours. Nothing here bounded what it started, and
// nothing counted open files. A supervisor that keeps a process alive owns
// what that process grows into.
//
// The governor is a separate process on purpose: the bound travels with the
// app. It keeps acting while berth-control restarts, and before the first
// request after a boot (bootOnce() runs on a request, so nothing in this
// process would be watching yet).
//
// This module only decides the numbers. The governor's own behaviour, and
// its tests, live with its source (see the provenance header in the file).

export interface Limits {
  /** false = run the start command bare. For a command that must background
   *  itself and exit, which the governor would stop along with its shell. */
  govern: boolean;
  /** Open files of one process. */
  maxFds: number;
  /** Resident memory of the whole tree, MB. */
  maxRssMb: number;
  /** Resident memory of one process, MB. */
  maxProcRssMb: number;
  /** One process at >= 90% CPU for this many minutes. */
  cpuStuckMin: number;
  /** Restart after this many hours. */
  maxAgeH: number;
  /** Stop when nobody has used it for this many hours. */
  idleStopH: number;
}

/** The keys an app's `limits` JSON may set. 0 switches a limit off. */
export const LIMIT_KEYS = [
  'maxFds',
  'maxRssMb',
  'maxProcRssMb',
  'cpuStuckMin',
  'maxAgeH',
  'idleStopH'
] as const;

/** Kinds whose processes are servers that wait: one of them pinned at 100%
 *  CPU for 20 minutes is stuck. A `shell`, `cargo` or `gradle` app may be
 *  doing honest work for that long, so they get no CPU limit. */
const DEV_SERVER_KINDS = new Set(['vite', 'wrangler', 'node', 'bun', 'monorepo']);

/** `wrangler dev` is the one that leaks: its idle proxy grows 37 KB every
 *  10 s and a failed request sends it into an endless retry. Healthy, its
 *  five processes hold 520–630 MB and under 100 files each (measured).
 *
 *  What is special for it is files, age and idleness. Memory is NOT tighter
 *  than for other kinds, although its own processes are small: a start
 *  command usually builds first (`svelte-kit sync && vite build && wrangler
 *  dev`), and that build is in the tree. Measured on berth's apps/cloud: one
 *  build process at 1629 MB five seconds in. A 1536 MB limit would have
 *  killed the build whenever a sample landed on it. */
const WRANGLER: Partial<Limits> = {
  maxFds: 2048,
  maxAgeH: 12,
  idleStopH: 3
};

/** The limits for an app: its kind's defaults, then whatever its own
 *  `limits` JSON replaces. `childKinds` are the kinds of the rows whose
 *  parent is this app — a monorepo root that starts a wrangler child gets
 *  wrangler's age and idle rules. */
export function limitsFor(app: Pick<App, 'kind' | 'limits'>, childKinds: string[] = []): Limits {
  const quarterOfRamMb = Math.round((totalmem() / 1_048_576) * 0.25);
  let l: Limits = {
    govern: true,
    maxFds: 4096,
    maxRssMb: quarterOfRamMb,
    maxProcRssMb: 4096,
    cpuStuckMin: DEV_SERVER_KINDS.has(app.kind) ? 20 : 0,
    maxAgeH: 0,
    idleStopH: 0
  };
  if (app.kind === 'wrangler' || childKinds.includes('wrangler')) {
    l = { ...l, ...WRANGLER };
  }

  const own = parseLimits(app.limits);
  if (own) {
    if (own.govern === false) l.govern = false;
    for (const k of LIMIT_KEYS) {
      const v = own[k];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) l[k] = v;
    }
  }
  return l;
}

/** An app's stored override, or null when there is none or it is not an
 *  object. Never throws: a bad value must not stop an app from starting
 *  with its kind's defaults. */
export function parseLimits(raw: string | null | undefined): Partial<Limits> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Partial<Limits>) : null;
  } catch {
    return null;
  }
}

/** Check a value someone wants to store as an app's `limits`. Returns the
 *  cleaned object, or a sentence saying what is wrong with it. */
export function validateLimits(input: unknown): { ok: true; value: Partial<Limits> } | { ok: false; why: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, why: 'limits must be an object, or null to clear it' };
  }
  const out: Partial<Limits> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k === 'govern') {
      if (typeof v !== 'boolean') return { ok: false, why: 'govern must be true or false' };
      out.govern = v;
    } else if ((LIMIT_KEYS as readonly string[]).includes(k)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        return { ok: false, why: `${k} must be a number, 0 or more (0 switches it off)` };
      }
      out[k as (typeof LIMIT_KEYS)[number]] = v;
    } else {
      return { ok: false, why: `unknown key ${JSON.stringify(k)}; known: govern, ${LIMIT_KEYS.join(', ')}` };
    }
  }
  return { ok: true, value: out };
}

/** Where the governor is. `BERTH_CONTROL_GOVERNOR` overrides; otherwise the
 *  copy in this checkout — berth-control runs from its repo root, in dev and
 *  under launchd alike. */
export function governorPath(): string {
  const fromEnv = process.env.BERTH_CONTROL_GOVERNOR?.trim();
  return fromEnv || resolve(process.cwd(), 'tools/governed.mjs');
}

/** The governor's arguments for these limits. Every limit is passed, so what
 *  the app runs under can be read off its command line. */
export function governorArgs(appId: string, l: Limits): string[] {
  return [
    '--name', appId,
    '--max-fds', String(l.maxFds),
    '--max-rss-mb', String(l.maxRssMb),
    '--max-proc-rss-mb', String(l.maxProcRssMb),
    '--cpu-stuck-min', String(l.cpuStuckMin),
    '--max-age-h', String(l.maxAgeH),
    '--idle-stop-h', String(l.idleStopH)
  ];
}

/** One line for the event log. */
export function describeLimits(l: Limits): string {
  if (!l.govern) return 'not governed';
  const parts = [
    l.maxFds ? `${l.maxFds} files` : null,
    l.maxRssMb ? `${l.maxRssMb} MB in all` : null,
    l.maxProcRssMb ? `${l.maxProcRssMb} MB a process` : null,
    l.cpuStuckMin ? `CPU stuck ${l.cpuStuckMin} min` : null,
    l.maxAgeH ? `age ${l.maxAgeH} h` : null,
    l.idleStopH ? `stopped after ${l.idleStopH} h unused` : null
  ].filter(Boolean);
  return `governed: ${parts.join(', ') || 'no limits'}`;
}
