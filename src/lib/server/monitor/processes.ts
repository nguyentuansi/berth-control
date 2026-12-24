import { execSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

// Top-N processes by CPU for the dashboard's process table.
//
// Implementation: one `ps -A -o ...` call on both platforms for the rows.
//
// CPU% needs care, because `ps` means different things by it:
//   - macOS: a decaying average over roughly the last minute. Used as is.
//   - Linux: CPU time divided by the process's whole lifetime. A process that
//     has been idle for a day and is now pegging a core shows ~0%, and one
//     that just started shows ~100%. So on Linux we measure it ourselves, the
//     way `top` does: CPU time used between two readings of /proc.
//
// Output is shallow-typed; the row is whatever ps gives us, truncated by
// the limit param. Sorting is server-side so the client gets pre-sorted.

export interface ProcessRow {
  pid: number;
  ppid: number;
  user: string;
  /** Recent use, where 100 = one hardware thread fully busy (as in `top`). */
  cpu_pct: number;
  mem_mb: number;
  /** Command name only — first token of the command line. Avoids leaking
   *  full argv (which can include flags or paths that look like
   *  credentials). */
  comm: string;
}

interface CpuReading {
  ts: number;
  /** Jiffies spent by all hardware threads together, idle included. */
  total: number;
  threads: number;
  /** Per pid: start time (tells a reused pid apart) and jiffies used. */
  procs: Map<number, { start: string; used: number }>;
}

/** A previous reading is reused as the start of the window while it's this
 *  fresh. The page polls every 5s, so normally the window is the poll gap. */
const MAX_WINDOW_MS = 30_000;
const MIN_WINDOW_MS = 1_000;
/** Window measured on the spot when there's no recent reading. */
const COLD_WINDOW_MS = 500;

let lastReading: CpuReading | null = null;
let lastPct: { ts: number; pct: Map<number, number> } | null = null;

function readCpu(): CpuReading {
  const lines = readFileSync('/proc/stat', 'utf8').split('\n');
  // user..steal; the guest columns after them are already part of user/nice.
  const total = lines[0].trim().split(/\s+/).slice(1, 9).reduce((a, v) => a + Number(v), 0);
  const threads = lines.filter((l) => /^cpu\d/.test(l)).length;
  const procs: CpuReading['procs'] = new Map();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const raw = readFileSync(`/proc/${d}/stat`, 'utf8');
      // The command sits in parentheses and may contain spaces, so count
      // fields from the last ')': utime, stime and starttime are 14, 15, 22.
      const f = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
      procs.set(Number(d), { start: f[19], used: Number(f[11]) + Number(f[12]) });
    } catch {
      /* exited between readdir and read */
    }
  }
  return { ts: Date.now(), total, threads, procs };
}

/** Current CPU% per pid on Linux. Processes that have exited are left out. */
async function linuxCpuPct(): Promise<Map<number, number>> {
  // Two viewers polling together share one answer instead of shrinking the
  // window to nothing.
  if (lastPct && Date.now() - lastPct.ts < MIN_WINDOW_MS) return lastPct.pct;
  let before = lastReading;
  if (!before || Date.now() - before.ts > MAX_WINDOW_MS) {
    before = readCpu();
    await new Promise((r) => setTimeout(r, COLD_WINDOW_MS));
  }
  const after = readCpu();
  const elapsed = after.total - before.total;
  const pct = new Map<number, number>();
  for (const [pid, p] of after.procs) {
    const prev = before.procs.get(pid);
    // Not there before: everything it has used falls inside the window.
    const used = prev && prev.start === p.start ? p.used - prev.used : p.used;
    pct.set(pid, elapsed > 0 ? Math.max(0, (used / elapsed) * after.threads * 100) : 0);
  }
  lastReading = after;
  lastPct = { ts: after.ts, pct };
  return pct;
}

export async function topProcessesByCpu(limit = 25): Promise<ProcessRow[]> {
  // The `ps -A -o` flags are accepted identically on Linux + macOS BSD ps.
  // On Linux %cpu is replaced below; see the note at the top of the file.
  //
  // We request rss (resident set size in KB) instead of %mem alone so we
  // can show absolute memory and avoid double-querying total RAM.
  let raw: string;
  try {
    raw = execSync('ps -A -o pid=,ppid=,user=,%cpu=,rss=,comm=', {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024
    });
  } catch {
    return [];
  }

  let measured: Map<number, number> | null = null;
  if (process.platform === 'linux') {
    try {
      measured = await linuxCpuPct();
    } catch {
      /* no readable /proc: fall back to ps's figure */
    }
  }

  const out: ProcessRow[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // The first five columns are space-separated integers/floats. The rest
    // is the command, which may contain spaces — recombine.
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const user = parts[2];
    const cpuPct = measured ? measured.get(pid) : Number(parts[3]);
    if (cpuPct == null) continue; // exited since `ps` ran, e.g. `ps` itself
    const rssKb = Number(parts[4]);
    // Take only the basename of the command to keep argv out of the UI.
    const fullCmd = parts.slice(5).join(' ');
    const comm = basename(fullCmd);
    if (!Number.isFinite(pid) || !Number.isFinite(cpuPct) || !Number.isFinite(rssKb)) continue;
    out.push({
      pid,
      ppid,
      user,
      cpu_pct: cpuPct,
      mem_mb: rssKb / 1024,
      comm
    });
  }

  out.sort((a, b) => b.cpu_pct - a.cpu_pct);
  return out.slice(0, limit);
}

function basename(cmd: string): string {
  // ps's comm column is usually the binary basename already, but some
  // entries (Linux kernel threads in [brackets], paths) need trimming.
  const head = cmd.split(/\s+/)[0] ?? cmd;
  const lastSlash = head.lastIndexOf('/');
  return lastSlash >= 0 ? head.slice(lastSlash + 1) : head;
}
