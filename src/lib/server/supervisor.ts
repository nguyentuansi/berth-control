import { execSync, spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  type WriteStream
} from 'node:fs';
import { homedir, uptime } from 'node:os';
import { dirname, resolve } from 'node:path';
import { eq, isNull, and } from 'drizzle-orm';
import { db } from './db/index.js';
import { apps, runs, events, log_chunks, type App, type Run } from './db/schema.js';
import { pidAlive, pidInfo, listListeners, isLocalBind } from './prober.js';
import { addServeMapping, getBackendState, getServeStatus, reattachProxiesOnBoot, removeServeMapping } from './tailscale-serve.js';
import { limitsFor, governorPath, governorArgs, describeLimits } from './limits.js';
import { broadcastNotification } from './monitor/web-push.js';

const LOG_ROOT = resolve(homedir(), '.berth-control/logs');

/** Build a PATH for spawned children that excludes any specific-Node-version
 *  directory that may be pinned in berth's OWN process environment.
 *
 *  Why: berth-control's `better_sqlite3.node` is compiled against a specific
 *  NODE_MODULE_VERSION, so the berth process is launched with a specific Node
 *  (e.g. `/opt/homebrew/opt/node@22/bin/node`) and that directory is prefixed
 *  into PATH. But user apps often have native modules compiled against a
 *  DIFFERENT Node version (whatever was active when they ran `bun install`
 *  or `npm install`). If we leak berth's pinned Node down to the child, the
 *  child loads native modules that mismatch and fails at runtime with
 *  `NODE_MODULE_VERSION X is required, got Y`.
 *
 *  Strategy: strip any `**\/node@\d+/bin` or `**\/node\d+/bin` directory from
 *  PATH so children resolve `node` via their normal precedence (system
 *  default, asdf/nvm shim, etc.) — matching whatever the user used at install
 *  time. We only filter version-pinned paths; generic `/opt/homebrew/bin`
 *  with the default `node` symlink stays.
 *
 *  ALSO: append the user's personal bin dirs (`~/.local/bin`, `~/.bun/bin`)
 *  when absent. berth-control itself is launched by launchd with a minimal
 *  system PATH that lacks them, and child apps need user-installed CLIs —
 *  the berth chat API spawns `claude` (lives in ~/.local/bin) for its PTY
 *  sessions; without this, the spawn fails ENOENT and chat replies come
 *  back empty. Appending (not prepending) keeps system/homebrew precedence. */
function childPathWithoutPinnedNode(): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const entries = (process.env.PATH ?? '').split(sep);
  const pinned = /\/node@?\d+(\.\d+)*\/bin\/?$/;
  const kept = entries.filter((e) => !pinned.test(e));
  if (process.platform !== 'win32') {
    const home = process.env.HOME ?? '';
    for (const userBin of [`${home}/.local/bin`, `${home}/.bun/bin`]) {
      if (home && !kept.includes(userBin)) kept.push(userBin);
    }
  }
  return kept.join(sep);
}

interface LiveProc {
  app_id: string;
  run_id: number;
  pid: number;
  pgid: number | null;
  child?: ChildProcess;        // present when we own the spawn (not just re-attached)
  logStream?: WriteStream;
  /** Follows the run's .stdout/.stderr files; see followOutput. */
  tail?: OutputTail;
  ringStdout: string[];
  ringStderr: string[];
  startedAt: number;
}

const live = new Map<string, LiveProc>(); // by app_id

/** Set once berth-control has been told to stop (SIGTERM/SIGINT). From then
 *  on a child's exit is not recorded: when the machine shuts down, macOS stops
 *  the apps too, and a run closed here would read at the next boot as stopped
 *  on purpose instead of as one to start again (`reattachOnBoot`). Any other
 *  stop of berth-control leaves the apps running, so nothing is lost. */
let shuttingDown = false;
export function noteShutdown(): void {
  shuttingDown = true;
}

/** A governor line that says a limit acted: restarted, stopped, gave up, or
 *  could not measure. Those are events, not only log text — the event log is
 *  where someone looks for "why did it restart". */
const GOVERNOR_EVENT = /^(\S+) \[governed:([^\]]+)\] (.*(?:— restarting it|— stopping it|Stopping\.|could not measure).*)$/;
/** …and of those, the two that end the run: stopped as unused (the governor
 *  exits 0), or given up on (it exits 1). */
const GOVERNOR_IDLE = /— stopping it/;
const GOVERNOR_GAVE_UP = /Stopping\./;
/** A governor line is pushed to the operator's devices when it is mirrored
 *  within this long of having been said. Older ones — caught up after
 *  berth-control was away — are recorded, but a phone buzzing about an hour
 *  ago is noise. */
const GOVERNOR_NEWS_MS = 10 * 60_000;

/** Where a run's governors write what they do (the GOVERNED_LOG variable).
 *
 *  A file, and not the stderr pipe the line also goes to, for two reasons
 *  found in review. The pipe dies with berth-control: after a restart the
 *  re-attached governor is still acting and nothing would hear it. And a
 *  runner in between rewrites it: turbo prefixes the line and moves it to
 *  stdout. A governor inside a governor inherits the variable, so one file
 *  holds every layer. */
function governorLogPath(appId: string, runId: number) {
  return resolve(LOG_ROOT, appId, `${runId}.governor.log`);
}

/** Copy what the run's governors have recorded into `events`. Safe to call
 *  again and again: each line carries its own time, and a line already in
 *  `events` (same app, time and text) is skipped — that is also what makes a
 *  re-attach after a restart pick up exactly what was missed. Returns the
 *  exit code of the run's own governor when its last such line says it ended
 *  the run (0 unused, 1 gave up), otherwise null. */
function mirrorGovernorLog(appId: string, runId: number): 0 | 1 | null {
  let text = '';
  try {
    text = readFileSync(governorLogPath(appId, runId), 'utf8');
  } catch {
    return null; // no governor (bare app), or it has said nothing yet
  }
  let ended: 0 | 1 | null = null;
  for (const line of text.split('\n')) {
    const m = line.match(GOVERNOR_EVENT);
    if (!m) continue;
    const ts = new Date(m[1]);
    if (Number.isNaN(ts.getTime())) continue;
    const msg = `governor${m[2] === appId ? '' : ` (${m[2]})`}: ${m[3]}`.slice(0, 400);
    // Only the run's OWN governor ends the run; one nested deeper stops its
    // own command, and the layers above decide what that means.
    if (m[2] === appId) ended = GOVERNOR_IDLE.test(m[3]) ? 0 : GOVERNOR_GAVE_UP.test(m[3]) ? 1 : null;
    try {
      const seen = db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.app_id, appId), eq(events.ts, ts), eq(events.msg, msg)))
        .get();
      if (!seen) {
        db.insert(events).values({ app_id: appId, ts, level: 'warn', msg }).run();
        if (Date.now() - ts.getTime() < GOVERNOR_NEWS_MS) {
          void broadcastNotification({
            title: `${appId}${m[2] === appId ? '' : ` (${m[2]})`}: its governor acted`,
            body: m[3].slice(0, 300),
            tag: `governor-${appId}`
          }).catch(() => {
            /* the record is in events either way */
          });
        }
      }
    } catch {
      /* DB busy — the next pass catches up */
    }
  }
  return ended;
}

let mirrorTimer: ReturnType<typeof setInterval> | null = null;
/** Every 10 s, for every run this process knows. Started by the first start
 *  or re-attach; idempotent. */
function ensureGovernorMirror(): void {
  if (mirrorTimer) return;
  mirrorTimer = setInterval(() => {
    for (const p of [...live.values()]) {
      try {
        mirrorGovernorLog(p.app_id, p.run_id);
      } catch {
        /* never let the record take the supervisor down */
      }
    }
    // A re-attached run has no exit handler in this process, so its end was
    // only noticed when a dashboard happened to be open (the state endpoint
    // calls reapDead). Notice it here too.
    try {
      reapDead();
    } catch {
      /* same */
    }
  }, 10_000);
  mirrorTimer.unref();
}

/** The Node that runs the governor. Not `process.execPath`: under Homebrew
 *  that is the versioned keg (…/Cellar/node@22/22.23.1/bin/node), which a
 *  `brew upgrade` deletes while this process keeps running. `argv0` is what
 *  launchd was told to run (…/opt/node@22/bin/node), a link that survives.
 *  Whichever exists; failing both, `node` from the child PATH — the governor
 *  is plain JavaScript and any current Node runs it. */
function governorNode(): string {
  for (const candidate of [process.argv0, process.execPath]) {
    if (candidate && candidate.startsWith('/') && existsSync(candidate)) return candidate;
  }
  return 'node';
}

const RING_CAP = 1000;
function pushRing(buf: string[], s: string) {
  buf.push(s);
  if (buf.length > RING_CAP) buf.splice(0, buf.length - RING_CAP);
}

function appLogPath(appId: string, runId: number) {
  const dir = resolve(LOG_ROOT, appId);
  mkdirSync(dir, { recursive: true });
  return resolve(dir, `${runId}.log`);
}

/** Where a run's stdout and stderr go, and how far berth-control has read them.
 *
 *  Files, not pipes. A pipe's reading end dies with berth-control, and the
 *  governor then drops the app's output for the rest of the run (it keeps the
 *  app running and governed, by design). Measured 2026-11-30: muse2api's
 *  152.log ended at the 13:48 restart of berth-control, and the task failures
 *  of 14:03 and 14:11 were written nowhere. A file outlives this process: the
 *  next one reads on from `.pos`. Same reasoning as governorLogPath. */
function outputPaths(appId: string, runId: number) {
  const base = resolve(LOG_ROOT, appId, String(runId));
  return { stdout: `${base}.stdout`, stderr: `${base}.stderr`, pos: `${base}.pos` };
}

const TAIL_EVERY_MS = 300;
/** A line with no newline longer than this is passed on as it is. */
const TAIL_MAX_LINE = 65_536;
/** At most this much is read per stream and pass, so catching up on a big
 *  file after a restart is spread over passes. */
const TAIL_MAX_READ = 1 << 20;

interface OutputTail {
  timer: ReturnType<typeof setInterval>;
  /** Pass on what is new; `final` also passes on a last line with no newline. */
  drain: (final: boolean) => void;
}

/** What becomes of each line an app writes: the ring, `log_chunks` (the
 *  dashboard's log view) and `<run>.log`. */
function lineSink(proc: LiveProc) {
  return (stream: 'stdout' | 'stderr', line: string) => {
    const trimmed = line.replace(/\r?\n$/, '');
    if (!trimmed) return;
    const buf = stream === 'stdout' ? proc.ringStdout : proc.ringStderr;
    pushRing(buf, trimmed);
    try {
      db.insert(log_chunks)
        .values({ run_id: proc.run_id, ts: new Date(), stream, line: trimmed })
        .run();
    } catch {
      /* swallow — DB might be locked during dev reload */
    }
    proc.logStream?.write(line);
  };
}

/** Follow a run's .stdout and .stderr files from where `.pos` says the last
 *  reader stopped. Every TAIL_EVERY_MS: stdout's complete lines, then
 *  stderr's. Lines caught up after a restart carry the time they were read. */
function followOutput(proc: LiveProc, paths: ReturnType<typeof outputPaths>): OutputTail {
  const sink = lineSink(proc);
  const pos = { stdout: 0, stderr: 0 };
  try {
    const saved = JSON.parse(readFileSync(paths.pos, 'utf8'));
    if (Number.isFinite(saved?.stdout)) pos.stdout = saved.stdout;
    if (Number.isFinite(saved?.stderr)) pos.stderr = saved.stderr;
  } catch {
    /* nothing read yet */
  }
  const readNew = (stream: 'stdout' | 'stderr', final: boolean): boolean => {
    let fd: number;
    try {
      fd = openSync(paths[stream], 'r');
    } catch {
      return false;
    }
    try {
      const size = fstatSync(fd).size;
      if (size < pos[stream]) pos[stream] = 0; // the file was cut short: read it again
      if (size === pos[stream]) return false;
      const buf = Buffer.alloc(Math.min(size - pos[stream], TAIL_MAX_READ));
      const n = readSync(fd, buf, 0, buf.length, pos[stream]);
      let done = 0;
      for (let nl = buf.indexOf(0x0a); nl >= 0 && nl < n; nl = buf.indexOf(0x0a, done)) {
        sink(stream, buf.toString('utf8', done, nl + 1));
        done = nl + 1;
      }
      const rest = n - done;
      if (rest > 0 && ((final && pos[stream] + n === size) || rest > TAIL_MAX_LINE)) {
        sink(stream, buf.toString('utf8', done, n) + '\n');
        done = n;
      }
      pos[stream] += done;
      return done > 0;
    } finally {
      closeSync(fd);
    }
  };
  const drain = (final: boolean) => {
    let moved = false;
    // A final pass reads to the end, past TAIL_MAX_READ.
    do {
      const a = readNew('stdout', final);
      const b = readNew('stderr', final);
      if (!a && !b) break;
      moved = true;
    } while (final);
    if (moved) {
      try {
        writeFileSync(paths.pos, JSON.stringify(pos));
      } catch {
        /* the next pass writes it */
      }
    }
  };
  const timer = setInterval(() => {
    try {
      drain(false);
    } catch {
      /* never let the record take the supervisor down */
    }
  }, TAIL_EVERY_MS);
  timer.unref();
  return { timer, drain };
}

/** The run ended: pass on what is left, including a last line with no
 *  newline, and stop following. Idempotent. */
function stopFollowing(proc: LiveProc | undefined): void {
  if (!proc?.tail) return;
  const tail = proc.tail;
  proc.tail = undefined;
  clearInterval(tail.timer);
  try {
    tail.drain(true);
  } catch {
    /* */
  }
  proc.logStream?.end();
}

function getApp(id: string): App | undefined {
  const row = db.select().from(apps).where(eq(apps.id, id)).get();
  return row;
}

/** Start an app. Returns the new run row. Idempotent: if already live, returns the existing run. */
export async function startApp(
  appId: string,
  userLogin?: string | null
): Promise<{ run: Run; alreadyRunning: boolean }> {
  const app = getApp(appId);
  if (!app) throw new Error(`Unknown app: ${appId}`);
  const existing = live.get(appId);
  if (existing && pidAlive(existing.pid)) {
    const r = db.select().from(runs).where(eq(runs.id, existing.run_id)).get();
    if (r) return { run: r, alreadyRunning: true };
  }
  if (!app.start_cmd) throw new Error(`No start_cmd configured for ${appId}`);
  if (!existsSync(app.project_path)) {
    throw new Error(`project_path missing: ${app.project_path}`);
  }

  // What this app runs under (limits.ts). Decided — and refused — before the
  // prebuild, the port claim and the run row, so a refusal leaves no trace.
  // A missing governor is an error and not a fallback: starting the app bare
  // would be the unbounded process this exists to prevent, and nobody would
  // be told.
  const childKinds = db
    .select({ kind: apps.kind })
    .from(apps)
    .where(eq(apps.parent_id, appId))
    .all()
    .map((r) => r.kind);
  const limits = limitsFor(app, childKinds);
  const governor = governorPath();
  if (limits.govern && !existsSync(governor)) {
    throw new Error(
      `governor missing at ${governor} — not starting ${appId} without its limits ` +
        `(restore tools/governed.mjs, or set this app's limits to {"govern": false})`
    );
  }

  // Prebuild — runs synchronously before the spawn. Same shell, same cwd,
  // same childPathWithoutPinnedNode() PATH as the start_cmd so e.g. a vite
  // build that needs Node 26 finds the right binary. Use cases: "build all
  // workspace packages before serving" (vontigo-style), "svelte-kit sync"
  // / "drizzle push" / "wrangler types".
  if (app.prebuild_cmd && app.prebuild_cmd.trim()) {
    const cmd = app.prebuild_cmd.trim();
    db.insert(events)
      .values({
        app_id: appId,
        user_login: userLogin ?? null,
        level: 'info',
        msg: `prebuild: ${cmd.slice(0, 200)}`
      })
      .run();
    const code: number = await new Promise((resolve) => {
      const child = spawn(cmd, {
        cwd: app.project_path,
        shell: '/bin/bash',
        env: { ...process.env, PATH: childPathWithoutPinnedNode(), FORCE_COLOR: '0', CI: '' },
        stdio: 'inherit'
      });
      child.on('exit', (c) => resolve(c ?? -1));
      child.on('error', () => resolve(-1));
    });
    if (code !== 0) {
      db.insert(events)
        .values({
          app_id: appId,
          level: 'warn',
          msg: `prebuild exited ${code}; aborting start`
        })
        .run();
      throw new Error(`prebuild_cmd failed with exit ${code}`);
    }
  }

  // Pre-clean any leftover `tailscale serve` mapping pointing at this app's
  // port. The mapping survives prior runs/crashes/berth restarts, and while
  // it lives `tailscaled` holds the tailnet IPv4 + IPv6 wildcards on this
  // port. vite 8's `isPortAvailable` ALWAYS preflights `0.0.0.0` and `::`
  // regardless of `server.host` — see vite/dist/.../node.js `isPortAvailable`
  // iterating `wildcardHosts` — so even a `host: '127.0.0.1'` config still
  // returns EADDRINUSE here. Without this pre-clean, "Start with tailnet"
  // is broken whenever a previous run left a mapping behind.
  if (app.port) {
    try {
      await removeServeMapping(app.port);
    } catch {
      /* idempotent — if there was no mapping, or perms blocked, fall through. */
    }
  }

  // Claim the TCP port BEFORE spawn. If a stale process is still bound to
  // this app's port — usually a `bun run dev` whose parent berth thought
  // was dead and which got reparented to launchd/init — vite/wrangler will
  // fail with EADDRINUSE the moment we spawn, and the user sees "Start
  // does nothing." We've seen runs survive berth restarts as orphans
  // (especially on macOS, where the old pidAlive read /proc and always
  // returned false, so reattach decided everything was already exited).
  // Resolution: if the squatter's cmdline references THIS app's project
  // path, it's our own orphan — kill its tree. If it's foreign (an
  // unrelated app the user is running), surface a clear error rather than
  // silently murdering their other work.
  if (app.port) {
    await claimPort(appId, app, userLogin ?? null);
  }

  // Tailnet Host-header handling is fully out-of-process now: when a user
  // adds a `tailscale serve` mapping, tailscale-serve.ts stands up a
  // Host-rewrite proxy (src/lib/server/host-rewrite-proxy.ts) so the dev
  // server only ever sees `Host: localhost:<port>`. No vite.config edits,
  // ever — works on any repo without touching its source.

  const runRow = db
    .insert(runs)
    .values({
      app_id: appId,
      pid: -1, // placeholder; filled in after spawn
      started_at: new Date()
    })
    .returning()
    .get();

  const logPath = appLogPath(appId, runRow.id);

  // The governor is run by the Node berth-control itself runs on (an absolute
  // path that certainly exists); what it starts resolves `node` through the
  // child PATH below, like a bare start_cmd always has.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PATH: childPathWithoutPinnedNode(), FORCE_COLOR: '0', CI: '' };
  // A bare app must not inherit a record file from berth-control's own environment.
  delete childEnv.GOVERNED_LOG;
  if (limits.govern) {
    mkdirSync(resolve(LOG_ROOT, appId), { recursive: true });
    childEnv.GOVERNED_LOG = governorLogPath(appId, runRow.id);
    // A run starts with an empty record. Run ids restart with a new database
    // while the logs directory stays, and an old file under the same id would
    // be read as this run's history (found by a test that reset its database).
    rmSync(childEnv.GOVERNED_LOG, { force: true });
  }
  // stdout and stderr go to files, not pipes: see outputPaths. Not a
  // terminal, so a governor still passes the command's output through itself
  // (and sees it, for its idle stop). A reused run id starts empty, as the
  // governor's record does.
  const output = outputPaths(appId, runRow.id);
  for (const f of Object.values(output)) rmSync(f, { force: true });
  const outFd = openSync(output.stdout, 'a');
  const errFd = openSync(output.stderr, 'a');
  let child: ChildProcess;
  try {
    child = limits.govern
      ? spawn(
          governorNode(),
          [governor, ...governorArgs(appId, limits), '--', '/bin/bash', '-c', app.start_cmd],
          { cwd: app.project_path, env: childEnv, detached: true, stdio: ['ignore', outFd, errFd] }
        )
      : spawn(app.start_cmd, {
          cwd: app.project_path,
          shell: '/bin/bash',
          env: childEnv,
          detached: true,
          stdio: ['ignore', outFd, errFd]
        });
  } finally {
    // The child has its own copies.
    closeSync(outFd);
    closeSync(errFd);
  }
  // A spawn that fails (the program is gone, or the machine is out of
  // processes or files — the very conditions this exists for) reports it as
  // an 'error' event a moment later. With no listener that event is an
  // uncaught exception in the supervisor.
  let spawnError: Error | null = null;
  child.on('error', (err) => {
    spawnError = err;
    try {
      db.insert(events)
        .values({ app_id: appId, level: 'warn', msg: `spawn error: ${err.message}`.slice(0, 400) })
        .run();
    } catch {
      /* */
    }
  });
  if (!child.pid) {
    db.update(runs)
      .set({ stopped_at: new Date(), exit_code: -1 })
      .where(eq(runs.id, runRow.id))
      .run();
    // The reason arrives on the next tick; wait for it so the caller sees it.
    await new Promise((r) => setTimeout(r, 50));
    throw new Error(`spawn failed for ${appId}${spawnError ? `: ${(spawnError as Error).message}` : ''}`);
  }
  // Make the child its own process-group leader so SIGTERM hits children too.
  try {
    process.kill(-child.pid, 0); // probe: throws if already gone
  } catch {
    /* fine, group exists */
  }
  const pgid = child.pid; // detached → pid is pgid

  const logStream = createWriteStream(logPath, { flags: 'a' });
  const proc: LiveProc = {
    app_id: appId,
    run_id: runRow.id,
    pid: child.pid,
    pgid,
    child,
    logStream,
    ringStdout: [],
    ringStderr: [],
    startedAt: Date.now()
  };
  live.set(appId, proc);
  proc.tail = followOutput(proc, output);

  child.on('exit', (code, signal) => {
    if (shuttingDown) return; // see noteShutdown
    // What its governors said last, before the line that says it is gone.
    mirrorGovernorLog(appId, proc.run_id);
    db.update(runs)
      .set({ stopped_at: new Date(), exit_code: code ?? (signal ? -1 : null) })
      .where(eq(runs.id, proc.run_id))
      .run();
    db.insert(events)
      .values({
        app_id: appId,
        level: code === 0 || code == null ? 'info' : 'warn',
        msg: `exit ${code ?? signal ?? '?'}`
      })
      .run();
    stopFollowing(proc); // also ends logStream
    if (live.get(appId)?.run_id === proc.run_id) live.delete(appId);
  });
  // Detach the child from our event loop so Berth itself can shut down without orphaning it.
  child.unref();
  ensureGovernorMirror();

  db.update(runs)
    .set({ pid: child.pid, pgid, log_path: logPath })
    .where(eq(runs.id, runRow.id))
    .run();
  db.insert(events)
    .values({
      app_id: appId,
      user_login: userLogin ?? null,
      level: 'info',
      msg: `start (pid ${child.pid}, ${describeLimits(limits)})`
    })
    .run();

  // If the app declares a port, wait for it to actually appear on loopback
  // before returning. Otherwise the caller (the "Start with tailnet" UI flow
  // does POST /start → await OK → POST /tailscale-serve) races vite's bind:
  // tailscale serve binds the tailnet IPv4 + IPv6 on the same port, and
  // vite 8's `isPortAvailable` preflight always probes 0.0.0.0/:: regardless
  // of `server.host`, so an early tailnet POST kills the vite spawn that
  // hasn't yet finished its preflight. Polling here closes that race.
  if (app.port) {
    const ok = await waitForListener(app.port, child.pid, 25_000);
    if (!ok) {
      const stillAlive = pidAlive(child.pid);
      db.insert(events)
        .values({
          app_id: appId,
          level: 'warn',
          msg: stillAlive
            ? `start: process alive but no listener on :${app.port} within 25s`
            : `start: process died before binding :${app.port}`
        })
        .run();
      // Do not throw — return the run row so the UI can show logs. The
      // caller already gets `exit_code` from the live snapshot to detect death.
    }
  }

  const fresh = db.select().from(runs).where(eq(runs.id, runRow.id)).get();
  return { run: fresh!, alreadyRunning: false };
}

/** Poll for a loopback (or wildcard) listener on `port` owned by the spawned
 *  tree, up to `timeoutMs`. Resolves true once a listener appears, false on
 *  timeout OR if the root pid dies first. Polls cheaply (every 200ms). */
async function waitForListener(port: number | null, rootPid: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(rootPid)) return false;
    try {
      const listeners = await listListeners();
      // The "any listener owned by the spawn tree" check is the load-bearing
      // one: the user's app may bind a port that doesn't match berth's
      // configured app.port (vite ignores `app.port=8220` and uses its own
      // default 5173 unless server.port is set). Returning early as soon as
      // ANY descendant pid is listening means: (a) Start returns in <1s
      // instead of the 25s timeout, and (b) tailscale-serve POST can read
      // the actually-bound port via the same listing.
      const descendants = collectDescendants(rootPid);
      const owned = listeners.some((l) => l.pid != null && descendants.includes(l.pid));
      if (owned) return true;
      // Fall back to exact port match in case the listener PID is unknown
      // (lsof flake, kernel race) — that path used to be the only one.
      if (port != null && listeners.some((l) => l.port === port)) return true;
    } catch {
      /* listListeners can flake briefly on macOS during a bursty start; just retry */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** Stop an app — SIGTERM the process group, escalate to SIGKILL after 5s. */
export async function stopApp(
  appId: string,
  userLogin?: string | null
): Promise<{ stopped: boolean }> {
  const proc = live.get(appId);
  if (!proc) {
    // Maybe re-attached from a prior boot? Look up an open run.
    const open = db
      .select()
      .from(runs)
      .where(and(eq(runs.app_id, appId), isNull(runs.stopped_at)))
      .get();
    if (!open) {
      // No run at all — but a tailnet mapping might still be hanging from a
      // prior incarnation. Release it so the next start isn't blocked.
      await releaseTailnetMapping(appId);
      return { stopped: false };
    }
    const res = await killByPid(appId, open.pid, open.pgid ?? open.pid, open.id, userLogin);
    await releaseTailnetMapping(appId);
    return res;
  }
  const res = await killByPid(appId, proc.pid, proc.pgid ?? proc.pid, proc.run_id, userLogin);
  await releaseTailnetMapping(appId);
  return res;
}

/** Release the tailscale-serve mapping that points at this app's local port,
 *  if any. Idempotent and best-effort: a leftover mapping survives berth
 *  restarts and keeps tailscaled bound to the tailnet IPv4 + IPv6 on that
 *  port; on the next vite start the wildcard preflight then sees EADDRINUSE
 *  even though loopback is empty. Calling this on every stop keeps the port
 *  truly free between runs. Logged but never thrown — a tailnet hiccup must
 *  not surface as "stop failed". */
async function releaseTailnetMapping(appId: string): Promise<void> {
  const app = getApp(appId);
  if (!app?.port) return;
  try {
    await removeServeMapping(app.port);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.insert(events)
      .values({
        app_id: appId,
        level: 'warn',
        msg: `tailscale serve cleanup failed: ${msg.slice(0, 200)}`
      })
      .run();
  }
}

/** Build a ppid → children index for every process on the box. Source of
 *  truth differs by OS:
 *    - Linux  → walks /proc, parses /proc/<pid>/stat per entry
 *    - macOS  → shells out to `ps -A -o pid=,ppid=` (single fork, ~3ms)
 *  Either way the shape is `Map<ppid, pid[]>`. */
function buildChildrenIndex(): Map<number, number[]> {
  const children = new Map<number, number[]>();
  const add = (ppid: number, pid: number) => {
    const sibs = children.get(ppid);
    if (sibs) sibs.push(pid);
    else children.set(ppid, [pid]);
  };
  if (process.platform === 'linux') {
    try {
      for (const d of readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        const pid = Number(d);
        const info = pidInfo(pid);
        if (!info) continue;
        add(info.ppid, pid);
      }
    } catch {
      /* fall through */
    }
    return children;
  }
  // macOS / fallback path
  try {
    const out = execSync('ps -A -o pid=,ppid=', { encoding: 'utf8', timeout: 2000 });
    for (const raw of out.split('\n')) {
      const m = raw.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      add(Number(m[2]), Number(m[1]));
    }
  } catch {
    /* */
  }
  return children;
}

/** Snapshot the descendant tree of `rootPid` (including itself) so we can
 *  signal every PID directly. We snapshot *before* signalling because once a
 *  middle-tier parent dies, its surviving children get reparented to PID 1
 *  and the next walk would miss them; tracking by PID still works because
 *  PIDs stay stable until the process exits. */
function collectDescendants(rootPid: number): number[] {
  const children = buildChildrenIndex();
  const out: number[] = [];
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop()!;
    out.push(p);
    const cs = children.get(p);
    if (cs) for (const c of cs) stack.push(c);
  }
  return out;
}

/** Evict any orphan from `app.port` BEFORE we attempt to spawn. Returns
 *  silently if the port is free or if the squatter dies cleanly. Throws
 *  if a foreign (non-berth-spawned) process is holding the port — we don't
 *  want a Start to murder the user's unrelated work, so we surface that
 *  case instead of acting on it.
 *
 *  "Is this our orphan?" heuristic: lsof's cmdline for the squatter root
 *  must mention `app.project_path` or one of its parent segments — a
 *  `bun run dev` we spawned will always have that cwd (or its vite child
 *  will reference `node_modules/.bin/vite` under it). Anything else is
 *  treated as foreign. The heuristic is intentionally narrow; we'd rather
 *  fail the Start with a useful message than wrongly kill. */
async function claimPort(
  appId: string,
  app: App,
  userLogin: string | null
): Promise<void> {
  if (!app.port) return;
  const listeners = await listListeners();
  // Dedupe by listener PID — a single dev server can bind v4 + v6 on the
  // same port. Different listener PIDs on the same port are extraordinary
  // (SO_REUSEPORT) but we handle them by classifying each independently.
  const byPid = new Map<number, (typeof listeners)[number]>();
  for (const l of listeners) {
    if (l.port !== app.port || !l.isLocal || !l.pid) continue;
    if (!byPid.has(l.pid)) byPid.set(l.pid, l);
  }
  if (byPid.size === 0) return;

  // Classify each squatter as "ours" (orphan from a prior run) or
  // "foreign" (some other user app on this port). The test: walk the
  // listener's whole descendant tree — not just direct children — and
  // check whether the cmdline of ANY process in that tree references the
  // app's project_path. vite's bin path is resolved by the npm scripts
  // runner to an absolute path under the project's node_modules, so a
  // vite child anywhere in the tree will match. We batch a single `ps`
  // across the whole tree to keep cost flat.
  const projectMarker = app.project_path.replace(/\/+$/, '');
  const orphanRoots: number[] = [];
  const foreign: Array<{ pid: number; cmd: string | null }> = [];
  for (const [rootPid, l] of byPid) {
    const tree = collectDescendants(rootPid);
    let claimed = false;
    if (tree.length > 0) {
      try {
        const out = execSync(`ps -o pid=,command= -p ${tree.join(',')}`, {
          encoding: 'utf8',
          timeout: 2000
        });
        claimed = out.includes(projectMarker);
      } catch {
        /* fall through: treat as foreign */
      }
    }
    if (claimed) orphanRoots.push(rootPid);
    else foreign.push({ pid: rootPid, cmd: l.cmd });
  }

  // Foreign squatters with NO orphan tree found → user has something
  // unrelated on this port. Surfacing this is the right call: we'd rather
  // refuse a Start with a useful error than murder unrelated work.
  if (orphanRoots.length === 0 && foreign.length > 0) {
    const f = foreign[0];
    const msg = `port ${app.port} held by foreign pid ${f.pid} (${f.cmd ?? '?'}) — not killing; resolve manually`;
    db.insert(events).values({ app_id: appId, user_login: userLogin, level: 'warn', msg }).run();
    throw new Error(msg);
  }
  if (foreign.length > 0) {
    // Mixed case: an orphan AND a foreign process on this port. We kill
    // only the orphans, log the foreigns so the user knows why Start
    // might still fail.
    const flist = foreign.map((f) => `${f.pid}(${f.cmd ?? '?'})`).join(',');
    db.insert(events)
      .values({
        app_id: appId,
        user_login: userLogin,
        level: 'warn',
        msg: `claimPort: leaving foreign listeners alone [${flist}]; killing orphans only`
      })
      .run();
  }

  // SIGTERM every PID in every orphan tree (snapshot taken just above —
  // re-snapshot anyway since classification may have taken hundreds of
  // ms during the ps fork). Then wait for the port to free; if SIGTERM
  // doesn't release it, escalate to SIGKILL across the re-walked tree.
  const allOrphans = new Set<number>();
  for (const root of orphanRoots) {
    for (const p of collectDescendants(root)) allOrphans.add(p);
  }
  db.insert(events)
    .values({
      app_id: appId,
      user_login: userLogin,
      level: 'info',
      msg: `claimPort: evicting ${orphanRoots.length} orphan root(s), ${allOrphans.size} pid(s) total`
    })
    .run();
  for (const p of allOrphans) {
    try {
      process.kill(p, 'SIGTERM');
    } catch {
      /* */
    }
  }

  // Wait up to 4s for the port to free. Re-poll listListeners (the actual
  // signal we care about: is the port free?) rather than pidAlive, because
  // a zombie or unkillable-state PID can hold "alive" forever even after
  // the port is released by the kernel.
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const still = (await listListeners()).filter((l) => l.port === app.port && l.isLocal);
    if (still.length === 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }

  // Still bound → re-walk each orphan root once more (children may have
  // spawned during the wait) and SIGKILL the union.
  const kgroup = new Set<number>(allOrphans);
  for (const root of orphanRoots) {
    for (const p of collectDescendants(root)) kgroup.add(p);
  }
  for (const p of kgroup) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* */
    }
  }
  await new Promise((r) => setTimeout(r, 300));

  const final = (await listListeners()).filter((l) => l.port === app.port && l.isLocal);
  if (final.length > 0) {
    const msg = `port ${app.port} still bound after SIGKILL (pid ${final[0].pid}); start will likely fail`;
    db.insert(events).values({ app_id: appId, user_login: userLogin, level: 'warn', msg }).run();
  }
}

async function killByPid(
  appId: string,
  pid: number,
  pgid: number,
  runId: number,
  userLogin?: string | null
): Promise<{ stopped: boolean }> {
  // Capture the whole descendant tree NOW. Process-group kill alone (-pgid)
  // doesn't reach monorepo workers — Bun, Node, and others reset their pgid
  // for child tasks (turbo's per-app `bun run dev` workers are the canonical
  // case), so the actual port-bound vite ends up in a sibling pgid and never
  // gets the signal. Signalling each PID directly handles that.
  const tree = collectDescendants(pid);

  const signalAll = (sig: NodeJS.Signals) => {
    for (const p of tree) {
      try {
        process.kill(p, sig);
      } catch {
        /* already gone */
      }
    }
    // Belt-and-braces: also pgid-kill in case the tree raced with a new spawn.
    try {
      process.kill(-pgid, sig);
    } catch {
      /* */
    }
  };

  db.insert(events)
    .values({
      app_id: appId,
      user_login: userLogin ?? null,
      level: 'info',
      msg: `stop request (root pid ${pid}, tree size ${tree.length})`
    })
    .run();
  signalAll('SIGTERM');

  // Wait up to 5s for the whole tree to die. RE-DISCOVER descendants on
  // every poll for two reasons:
  //   (a) Spawn-after-snapshot: a vite watcher reload or bun worker fork
  //       can create a child AFTER our initial collectDescendants(pid),
  //       so it won't be in `tree` and would survive the SIGTERM.
  //   (b) Reparenting: once the root dies, any surviving grandchild is
  //       reparented to PID 1, so collectDescendants(root) ALONE would
  //       miss them. We walk descendants of EVERY still-alive seen PID,
  //       so each branch keeps its own re-discovery path even after its
  //       parent dies.
  // Zombies (state 'Z') report pidAlive=true forever — they're waiting
  // for their parent to wait() on them. Treat them as effectively dead
  // for "is the tree gone?" purposes; the kernel/init reaps them.
  const isDeadOrZombie = (p: number) => {
    if (!pidAlive(p)) return true;
    const info = pidInfo(p);
    return info?.state === 'Z';
  };
  const start = Date.now();
  const allSeen = new Set(tree);
  while (Date.now() - start < 5000) {
    const living = [...allSeen].filter((p) => !isDeadOrZombie(p));
    for (const live of living) {
      for (const desc of collectDescendants(live)) {
        if (allSeen.has(desc)) continue;
        allSeen.add(desc);
        try {
          process.kill(desc, 'SIGTERM');
        } catch {
          /* */
        }
      }
    }
    if (living.length === 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  const survivors = [...allSeen].filter((p) => !isDeadOrZombie(p));
  if (survivors.length > 0) {
    for (const p of survivors) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        /* */
      }
    }
    db.insert(events)
      .values({
        app_id: appId,
        level: 'warn',
        msg: `SIGKILL after 5s: ${survivors.length} survivor(s) [${survivors.slice(0, 8).join(',')}${survivors.length > 8 ? '…' : ''}]`
      })
      .run();
    await new Promise((r) => setTimeout(r, 250));
  }
  // Mark stopped if still open.
  const open = db.select().from(runs).where(eq(runs.id, runId)).get();
  if (open && !open.stopped_at) {
    db.update(runs)
      .set({ stopped_at: new Date(), exit_code: open.exit_code ?? -1 })
      .where(eq(runs.id, runId))
      .run();
  }
  if (live.get(appId)?.run_id === runId) stopFollowing(live.get(appId));
  live.delete(appId);
  return { stopped: true };
}

/**
 * Kill whatever process is currently listening on `port` (loopback / wildcard
 * binds only — never the tailscaled per-tailnet-IP proxy listener). Used as
 * the fallback when the user clicks Stop on an app that wasn't started by
 * Berth, so we have no managed run to terminate.
 */
export async function stopExternalOnPort(
  port: number,
  appId: string,
  userLogin?: string | null
): Promise<{ stopped: boolean; reason?: string }> {
  const listeners = await listListeners();
  const local = listeners.find((l) => l.port === port && l.isLocal && isLocalBind(l.host));
  if (!local?.pid) return { stopped: false, reason: `No local listener on :${port}` };
  const info = pidInfo(local.pid);
  // Critical: DO NOT use negative pgid here. For Berth-supervised apps the
  // pgid kill is fine because each managed run is its own pgid leader. But
  // an *external* listener may be a child under a monorepo runner (think
  // `turbo run dev --filter=<app>` started from a single systemd unit) —
  // all of that fleet's per-app dev servers share the script's pgid. Killing
  // -pgid would take down every sibling, then `Restart=always` on the unit
  // would bring them all back. Targeting the listener PID directly stops
  // just this one app; the parent runner decides what to do, which is the
  // per-app control the user wants.
  db.insert(events)
    .values({
      app_id: appId,
      user_login: userLogin ?? null,
      level: 'info',
      msg: `stop external (pid ${local.pid}, pgid ${info?.pgid ?? '?'}, cmd ${local.cmd ?? '?'})`
    })
    .run();
  const tryKill = (sig: NodeJS.Signals) => {
    try {
      process.kill(local.pid!, sig);
    } catch {
      /* gone */
    }
  };
  tryKill('SIGTERM');
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (!pidAlive(local.pid)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  if (pidAlive(local.pid)) {
    tryKill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
  }
  if (pidAlive(local.pid)) {
    return { stopped: false, reason: `pid ${local.pid} survived SIGKILL (likely owned by another user)` };
  }
  return { stopped: true };
}

export async function restartApp(appId: string, userLogin?: string | null) {
  await stopApp(appId, userLogin);
  // Give the port a beat to free.
  await new Promise((r) => setTimeout(r, 400));
  return startApp(appId, userLogin);
}

/** What `reattachOnBoot` found, for `recoverAfterBoot` to act on. */
export interface BootRecovery {
  /** Apps whose open run was found dead: their tailnet mapping is released. */
  dead: string[];
  /** Apps that were running when the machine went down, to be started again. Oldest run first. */
  restart: { appId: string; runId: number }[];
}

/** When the machine last booted, in ms since the epoch. */
function machineBootTime(): number {
  return Date.now() - uptime() * 1000;
}

/** Re-attach to processes that survived a Berth restart, and close the runs
 *  that did not.
 *
 *  An open run that began before the machine booted died with the machine
 *  (measured 2026-11-23: a macOS update restarted it at midnight, and every
 *  app stayed down until someone noticed, 39 hours later). Its pid is not
 *  even looked at: after a reboot that number may belong to anything. Such an
 *  app is returned in `restart`, unless its governor's log says the governor
 *  itself ended it (stopped as unused, or gave up) — that stop was meant. */
export function reattachOnBoot(): BootRecovery {
  const recovery: BootRecovery = { dead: [], restart: [] };
  const bootTime = machineBootTime();
  const open = db.select().from(runs).where(isNull(runs.stopped_at)).orderBy(runs.started_at).all();
  for (const r of open) {
    const diedWithMachine = r.started_at.getTime() < bootTime;
    if (!diedWithMachine && pidAlive(r.pid)) {
      const proc: LiveProc = {
        app_id: r.app_id,
        run_id: r.id,
        pid: r.pid,
        pgid: r.pgid ?? r.pid,
        ringStdout: [],
        ringStderr: [],
        startedAt: r.started_at.getTime()
      };
      live.set(r.app_id, proc);
      // Read on where the last berth-control stopped, catching up on what
      // the app wrote meanwhile. A run started before its output went to
      // files has none: its output after a restart is still lost.
      const output = outputPaths(r.app_id, r.id);
      if (existsSync(output.stdout)) {
        proc.logStream = createWriteStream(r.log_path ?? appLogPath(r.app_id, r.id), { flags: 'a' });
        proc.tail = followOutput(proc, output);
      }
      db.insert(events)
        .values({ app_id: r.app_id, level: 'info', msg: `reattached on boot (pid ${r.pid})` })
        .run();
      mirrorGovernorLog(r.app_id, r.id);
      ensureGovernorMirror();
    } else {
      // Its governor may have said why, while nobody was listening.
      const byGovernor = mirrorGovernorLog(r.app_id, r.id);
      db.update(runs)
        .set({ stopped_at: new Date(), exit_code: byGovernor ?? -1 })
        .where(eq(runs.id, r.id))
        .run();
      db.insert(events)
        .values({
          app_id: r.app_id,
          level: 'warn',
          msg:
            byGovernor !== null
              ? 'ended by its governor while berth was down (see the line above)'
              : diedWithMachine
                ? 'stopped when the machine restarted'
                : 'died while berth was down'
        })
        .run();
      // Process is gone but its tailnet mapping persists — recoverAfterBoot
      // releases it, so the next start doesn't trip vite's EADDRINUSE preflight.
      if (!recovery.dead.includes(r.app_id)) recovery.dead.push(r.app_id);
      if (diedWithMachine && byGovernor === null && !recovery.restart.some((x) => x.appId === r.app_id)) {
        recovery.restart.push({ appId: r.app_id, runId: r.id });
      }
    }
  }
  return recovery;
}

/** How long the boot waits for tailscale to run before it starts the apps
 *  anyway, and how long it then goes on waiting to repair the tailnet. */
const TAILSCALE_BOOT_WAIT_MS = 2 * 60_000;
const TAILSCALE_LATE_WAIT_MS = 24 * 3600_000;

/** Wait (bounded) until tailscaled is "Running". Before that its serve config
 *  is not loaded (see getBackendState): on 2026-11-29, after a power cut, the
 *  boot read "No serve config" 3 s after tailscaled started, took that as
 *  "nothing is published", and left every tailnet address on a dead proxy. */
async function tailscaleRunning(
  timeoutMs: number,
  everyMs: number
): Promise<{ result: 'running' | 'missing' | 'timeout'; last: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const last = await getBackendState();
    if (last === 'Running') return { result: 'running', last };
    if (last === 'missing') return { result: 'missing', last };
    if (Date.now() >= deadline) return { result: 'timeout', last };
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** The boot's tailnet steps, once tailscale runs: read which ports are
 *  published (before anything is released), release the dead runs'
 *  mappings, repair the Host-rewrite proxies of the rest. Returns the ports
 *  that were published. */
async function tailnetAfterBoot(dead: string[]): Promise<Set<number>> {
  const published = new Set<number>();
  const status = await getServeStatus(0);
  if (status.available) {
    for (const m of status.mappings) published.add(m.tailscalePort);
  } else {
    console.warn('[tailscale] serve status did not answer although tailscale runs; no tailnet address is published again');
  }
  for (const appId of dead) {
    await releaseTailnetMapping(appId);
  }
  try {
    await reattachProxiesOnBoot();
  } catch (e) {
    console.warn('[tailscale] reattachProxiesOnBoot crashed:', e);
  }
  return published;
}

/** The rest of the boot, after `reattachOnBoot`: release the dead runs'
 *  tailnet mappings, repair the live apps' Host-rewrite proxies, then start
 *  again the apps the machine's restart stopped and publish their tailnet
 *  address again if they had one.
 *
 *  Nothing touches tailscale before tailscaled runs. If it is not running
 *  within TAILSCALE_BOOT_WAIT_MS (after a power cut the router and the
 *  internet come back late), the apps start first and the tailnet steps
 *  follow once it runs. Before it runs it holds no serve ports, so an app
 *  started then cannot collide with a stale mapping.
 *
 *  One step after another, never side by side: `tailscale serve` refuses a
 *  change while another is in flight ("Another client is changing the serve
 *  config"), which is what the release used to hit when it ran in the
 *  background next to the repair. */
export async function recoverAfterBoot(recovery: BootRecovery): Promise<void> {
  let ts = await tailscaleRunning(TAILSCALE_BOOT_WAIT_MS, 2_000);
  let published: Set<number> | null = null;
  if (ts.result === 'running') {
    published = await tailnetAfterBoot(recovery.dead);
  } else if (ts.result === 'timeout') {
    db.insert(events)
      .values({
        level: 'warn',
        msg: `tailscale was not running ${TAILSCALE_BOOT_WAIT_MS / 60_000} min after boot (state ${ts.last ?? 'no answer'}); apps start now, their tailnet addresses once it runs`
      })
      .run();
  }
  const started: string[] = [];
  for (const { appId, runId } of recovery.restart) {
    try {
      await startApp(appId, null);
      db.insert(events)
        .values({ app_id: appId, level: 'info', msg: `started again after the machine restarted (run ${runId})` })
        .run();
      started.push(appId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      db.insert(events)
        .values({ app_id: appId, level: 'warn', msg: `could not start again after the machine restarted: ${msg}`.slice(0, 400) })
        .run();
    }
  }
  if (ts.result === 'timeout') {
    ts = await tailscaleRunning(TAILSCALE_LATE_WAIT_MS, 10_000);
    if (ts.result !== 'running') {
      db.insert(events)
        .values({
          level: 'warn',
          msg: `tailscale was not running ${TAILSCALE_LATE_WAIT_MS / 3600_000} h after boot; tailnet addresses were not repaired, publish them again from the dashboard`
        })
        .run();
      return;
    }
    console.log('[tailscale] running now; repairing the tailnet addresses after boot');
    published = await tailnetAfterBoot(recovery.dead);
  }
  if (!published) return;
  for (const appId of started) {
    const app = getApp(appId);
    const port = app?.port;
    if (!port || !published.has(port)) continue;
    try {
      await addServeMapping(port, app?.rewrite_host);
      db.insert(events)
        .values({ app_id: appId, level: 'info', msg: `tailnet address published again on :${port}` })
        .run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      db.insert(events)
        .values({ app_id: appId, level: 'warn', msg: `could not publish the tailnet address again on :${port}: ${msg}`.slice(0, 400) })
        .run();
    }
  }
}

export function liveSnapshot(): Record<
  string,
  { pid: number; pgid: number | null; run_id: number; startedAt: number }
> {
  const out: Record<
    string,
    { pid: number; pgid: number | null; run_id: number; startedAt: number }
  > = {};
  for (const [k, v] of live) {
    // Two acceptance criteria: the root spawn is alive (the normal case),
    // OR the spawn has detached + the bash root died but children kept
    // running (the bun-managed case — bash exits as soon as bun takes
    // over, children get reparented to PID 1). We keep the entry around
    // because the *pgid* is still the right grouping key for matching
    // listeners owned by this run.
    if (pidAlive(v.pid) || v.pgid != null) {
      out[k] = { pid: v.pid, pgid: v.pgid, run_id: v.run_id, startedAt: v.startedAt };
    }
  }
  return out;
}

export function ringFor(appId: string): { stdout: string[]; stderr: string[] } | null {
  const p = live.get(appId);
  if (!p) return null;
  return { stdout: [...p.ringStdout], stderr: [...p.ringStderr] };
}

/** Quick sanity helper for the UI. */
export function reapDead() {
  for (const [k, v] of live) {
    if (!pidAlive(v.pid)) {
      stopFollowing(v);
      live.delete(k);
      const open = db
        .select()
        .from(runs)
        .where(and(eq(runs.app_id, k), isNull(runs.stopped_at)))
        .get();
      if (open) {
        // A re-attached run has no exit handler here; its governor's file
        // still says what happened to it.
        const byGovernor = mirrorGovernorLog(k, open.id);
        db.update(runs)
          .set({ stopped_at: new Date(), exit_code: byGovernor ?? -1 })
          .where(eq(runs.id, open.id))
          .run();
        // Without this, an externally-killed app dies SILENTLY (no exit
        // event, no stop event). The user then sees the dashboard go red
        // and has no idea why. Reap is the catch-all for any death that
        // bypassed our spawn's `child.on('exit')` (because berth itself
        // restarted, or the child was SIGKILL'd outside its pgid). Log it.
        db.insert(events)
          .values({
            app_id: k,
            level: 'warn',
            msg: byGovernor !== null
              ? `reaped: pid ${v.pid} was ended by its governor (see the line above)`
              : `reaped: pid ${v.pid} died outside berth's spawn (no exit handler fired) — likely SIGKILL or berth restarted`
          })
          .run();
      }
      // The app died on its own (crash, ctrl-c outside berth, exited 0). The
      // tailnet mapping doesn't follow — release it so it isn't dangling.
      releaseTailnetMapping(k).catch(() => {});
    }
  }
}

export { pidInfo };
