import { readdirSync } from 'node:fs';
import { db } from './db/index.js';
import { events } from './db/schema.js';
import { broadcastNotification } from './monitor/web-push.js';

// berth-control bounds itself.
//
// It bounds every app it starts (limits.ts), and launchd restarts it when it
// dies — but nothing stopped it from growing. Measured 2026-10-06, after 37
// days up: 37 sockets to its apps, long closed by the other side and never
// released here (the health probe and the Host-rewrite proxy; both fixed the
// same day). One a day is harmless. The same bug at one a second is the
// machine's file table, and the process doing it would be the supervisor.
//
// So once a minute it reads what it holds. Past a limit it writes an event,
// and sends itself SIGTERM: the handler in hooks.server.ts stops the monitor
// and the proxies and exits, launchd starts the next one, and boot re-attaches
// the apps (each keeps running under its own governor meanwhile) and repairs
// the tailnet proxies.
//
// Two guards keep a wrong number from becoming a restart loop: nothing is done
// in the first BERTH_CONTROL_LIMIT_GRACE_S of uptime, and a limit this process
// is already past half of at its first sample is ignored, with an error line.
//
//   BERTH_CONTROL_MAX_OPEN_FILES   4096   (idle: about 110, 16 of them proxy listeners)
//   BERTH_CONTROL_MAX_RSS_MB       2048   (idle: about 100)
//   BERTH_CONTROL_LIMIT_CHECK_S      60
//   BERTH_CONTROL_LIMIT_GRACE_S     600

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
};

type Key = 'files' | 'rssMb';
const limits: Record<Key, number> = {
  files: num('BERTH_CONTROL_MAX_OPEN_FILES', 4096),
  rssMb: num('BERTH_CONTROL_MAX_RSS_MB', 2048)
};
// For the limits 0 means off. For the interval it would mean "every millisecond".
const CHECK_MS = Math.max(1, num('BERTH_CONTROL_LIMIT_CHECK_S', 60) || 60) * 1000;
const GRACE_MS = num('BERTH_CONTROL_LIMIT_GRACE_S', 600) * 1000;

let timer: NodeJS.Timeout | null = null;
let firstSample = true;
let overSince = 0;
let leaving = false;

/** What this process holds: open descriptors (sockets included) and resident
 *  memory. `full` is true when the listing itself could not get a descriptor:
 *  the process is AT its ceiling, which is the worst case of the very thing
 *  being measured, and must not read as "unknown, so fine". */
export function selfUsage(): { files: number | null; rssMb: number; full: boolean } {
  let files: number | null = null;
  let full = false;
  try {
    // One entry per open descriptor, plus the one this listing itself holds.
    files = readdirSync('/dev/fd').length - 1;
  } catch (e) {
    // EMFILE: this process has no descriptor left. Anything else (no /dev/fd
    // on this system): the files limit cannot act.
    full = (e as NodeJS.ErrnoException)?.code === 'EMFILE';
  }
  return { files, rssMb: Math.round(process.memoryUsage.rss() / 1_048_576), full };
}

function check(): void {
  if (leaving) return;
  const u = selfUsage();
  if (firstSample) {
    firstSample = false;
    const names: Array<[Key, string, string]> = [
      ['files', 'BERTH_CONTROL_MAX_OPEN_FILES', 'open files'],
      ['rssMb', 'BERTH_CONTROL_MAX_RSS_MB', 'MB']
    ];
    for (const [key, name, unit] of names) {
      const have = u[key];
      if (limits[key] && have !== null && have > limits[key] / 2) {
        console.error(
          `[limit] ${name}=${limits[key]} ignored: this process holds ${have} ${unit} at its first sample, ` +
            `more than half of that. It would restart in a loop.`
        );
        limits[key] = 0;
      }
    }
  }
  const over = u.full
    ? 'every descriptor it is allowed (it cannot open another file)'
    : limits.files && u.files !== null && u.files > limits.files
      ? `${u.files} open files (limit ${limits.files})`
      : limits.rssMb && u.rssMb > limits.rssMb
        ? `${u.rssMb} MB resident (limit ${limits.rssMb} MB)`
        : null;
  if (!over) {
    overSince = 0;
    return;
  }
  const upMs = process.uptime() * 1000;
  // Out of descriptors is not a setting that might be wrong: no grace for it.
  if (upMs < GRACE_MS && !u.full) {
    if (!overSince) {
      console.error(
        `[limit] berth-control holds ${over}, ${Math.round(upMs / 1000)}s after it started: ` +
          `inside the first ${GRACE_MS / 1000}s nothing is done about it`
      );
    }
    overSince = overSince || Date.now();
    return;
  }
  leaving = true;
  const msg = `berth-control holds ${over} — restarting itself; the apps keep running and are re-attached`;
  console.error(`[limit] ${msg}`);
  try {
    db.insert(events).values({ app_id: null, level: 'warn', msg }).run();
  } catch {
    /* the restart matters more than its record */
  }
  void broadcastNotification({
    title: 'berth-control restarts itself',
    body: `It holds ${over}. The apps keep running.`,
    tag: 'berth-control-limit'
  }).catch(() => {
    /* the restart matters more than the notice */
  });
  // One second for the notice to leave; then the SIGTERM handler in
  // hooks.server.ts, which is the one shutdown path.
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 1000);
}

/** Start the once-a-minute check. Idempotent. */
export function startSelfLimit(): void {
  if (timer) return;
  timer = setInterval(() => {
    try {
      check();
    } catch (e) {
      // Never let the check itself be what takes berth-control down.
      console.error('[limit] check failed:', e instanceof Error ? e.message : String(e));
    }
  }, CHECK_MS);
  timer.unref();
}
