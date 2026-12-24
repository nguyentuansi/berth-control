import { spawn, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { db, dbPathInUse } from '../db/index.js';
import { events } from '../db/schema.js';
import { governorPath } from '../limits.js';
import { WORKER_FILE } from '../../../../tools/test-ops/lib/paths.mjs';

// Test Ops: the test worker is its own process (docs/test-ops-spec.md §3):
// tools/test-worker.mjs under the governor, detached, so a berth-control
// restart or rebuild does not kill a run. berth-control starts it when it is
// not running and checks every 15 s; its pid is in ~/.berth-control/test-ops/
// worker.json, and the worker exits by itself when its code changes on disk
// (a rebuild), at its next idle moment, to be started again on the new code.
//
// The governor's limits are twice a suite's (8192 files, 8192 MB a process,
// no tree total, no CPU limit): suites are the worker's children, each under
// its own governor (4096), and that one must act first. These are a backstop
// against the worker itself leaking.

const LOG_DIR = resolve(homedir(), '.berth-control/logs');
const WORKER = () => resolve(process.cwd(), 'tools/test-worker.mjs');
const CHECK_EVERY_MS = 15_000;

/** The Node berth-control runs on: the worker loads better-sqlite3, which is
 *  built for it. Same choice as the supervisor's governorNode(). */
function nodeBin(): string {
  for (const c of [process.argv0, process.execPath]) if (c && c.startsWith('/') && existsSync(c)) return c;
  return 'node';
}

function readPid(): number | null {
  try {
    const v = JSON.parse(readFileSync(WORKER_FILE, 'utf8'));
    return Number.isInteger(v.pid) ? v.pid : null;
  } catch {
    return null;
  }
}

/** Alive, and still the worker (a pid can be another program's by now). */
function isWorker(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 }).includes('test-worker');
  } catch {
    return false;
  }
}

let lastStartError: string | null = null;

/** Starts in the last BACKOFF_WINDOW_MS. A worker that keeps leaving right
 *  after it starts is not started every 15 s for ever: measured 2026-12-09,
 *  73 starts in 75 min (new code against an old schema), each an event row. */
const BACKOFF_WINDOW_MS = 5 * 60_000;
const BACKOFF_STARTS = 3;
const recentStarts: number[] = [];
let backoffNoted = false;

export function workerStatus(): { running: boolean; pid: number | null; error: string | null } {
  const pid = readPid();
  return { running: !!pid && isWorker(pid), pid, error: lastStartError };
}

/** Start the worker unless it runs. */
export function ensureWorker(): { running: boolean; pid: number | null; started: boolean } {
  const pid = readPid();
  if (pid && isWorker(pid)) {
    backoffNoted = false;
    return { running: true, pid, started: false };
  }
  const now = Date.now();
  while (recentStarts.length && now - recentStarts[0] > BACKOFF_WINDOW_MS) recentStarts.shift();
  if (recentStarts.length >= BACKOFF_STARTS) {
    // Leaving again and again: try once per window, and say so once.
    if (!backoffNoted) {
      backoffNoted = true;
      lastStartError = `the test worker left right after starting ${recentStarts.length} times in ${BACKOFF_WINDOW_MS / 60_000} min; trying again every ${BACKOFF_WINDOW_MS / 60_000} min (see ~/.berth-control/logs/test-worker.log)`;
      db.insert(events).values({ app_id: null, level: 'warn', msg: `test-ops: ${lastStartError}` }).run();
      console.warn(`[berth] test-ops: ${lastStartError}`);
    }
    if (now - recentStarts[recentStarts.length - 1] < BACKOFF_WINDOW_MS) return { running: false, pid: null, started: false };
  }
  const governor = governorPath();
  const worker = WORKER();
  if (!existsSync(governor) || !existsSync(worker)) {
    lastStartError = `not starting the test worker: ${!existsSync(governor) ? governor : worker} is missing`;
    console.warn(`[berth] test-ops: ${lastStartError}`);
    return { running: false, pid: null, started: false };
  }
  mkdirSync(LOG_DIR, { recursive: true });
  const out = openSync(resolve(LOG_DIR, 'test-worker.log'), 'a');
  const env: NodeJS.ProcessEnv = { ...process.env, GOVERNED_LOG: resolve(LOG_DIR, 'test-worker.governor.log') };
  const node = nodeBin();
  let child;
  try {
    child = spawn(
      node,
      [governor, '--name', 'test-worker', '--max-fds', '8192', '--max-rss-mb', '0', '--max-proc-rss-mb', '8192', '--cpu-stuck-min', '0', '--max-age-h', '0', '--idle-stop-h', '0', '--', node, worker, '--db', dbPathInUse],
      { cwd: process.cwd(), env, detached: true, stdio: ['ignore', out, out] }
    );
  } finally {
    closeSync(out);
  }
  child.on('error', (e) => {
    lastStartError = `the test worker could not start: ${e.message}`;
  });
  child.unref();
  if (!child.pid) return { running: false, pid: null, started: false };
  mkdirSync(resolve(WORKER_FILE, '..'), { recursive: true });
  writeFileSync(WORKER_FILE, JSON.stringify({ pid: child.pid, started_at: new Date().toISOString(), started_by: process.pid, db: dbPathInUse }) + '\n');
  recentStarts.push(Date.now());
  if (!backoffNoted) {
    lastStartError = null;
    db.insert(events).values({ app_id: null, level: 'info', msg: `test-ops: test worker started (pid ${child.pid}, governed)` }).run();
  }
  console.log(`[berth] test-ops: test worker started (pid ${child.pid})`);
  return { running: true, pid: child.pid, started: true };
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startWorkerWatchdog(): void {
  if (timer) return;
  timer = setInterval(() => {
    try {
      ensureWorker();
    } catch (e) {
      console.warn('[berth] test-ops: worker check failed:', (e as Error).message);
    }
  }, CHECK_EVERY_MS);
  timer.unref();
}
