import type { Handle, ServerInit } from '@sveltejs/kit';
import { building } from '$app/environment';
import { ensureSchema } from '$lib/server/db/migrate.js';
import { noteShutdown, reattachOnBoot, recoverAfterBoot } from '$lib/server/supervisor.js';
import { importPortsMd } from '$lib/server/ports-md.js';
import { identify } from '$lib/server/tailscale.js';
import { isDemoMode } from '$lib/server/demo.js';
import { startUptimeHeartbeat } from '$lib/server/uptime.js';
import { pruneExpired } from '$lib/server/auth.js';
import { startBackgroundSweep } from '$lib/server/repo-fetcher.js';
import { startHostMonitor, stopHostMonitor } from '$lib/server/monitor/collector.js';
import { listHostRewriteProxies, stopHostRewriteProxy } from '$lib/server/host-rewrite-proxy.js';
import { acquireSingletonLock, releaseSingletonLock, LOCK_PATH } from '$lib/server/singleton.js';
import { startSelfLimit } from '$lib/server/self-limit.js';
import { startTestOps } from '$lib/server/test-ops/index.js';

// Singleton-instance guard — run BEFORE any other boot work.
//
// berth-control silently fails when two instances coexist: they fight for
// the SQLite WAL, double-spawn the prober, stack alert notifications, and
// duplicate Host-rewrite proxy listeners. The first symptom is just bad UI
// latency — there's no UI affordance to even notice the duplicates exist.
//
// The lockfile + SIGTERM handler combination guarantees:
//   - At most one berth-control process can be running on a given box.
//   - Clean exits release the lock; SIGKILLs leave a stale lock that the
//     next start detects and overwrites.
//   - Rejected starts log loudly to stderr with the live pid + how to kill
//     it, so failures are NEVER silent.
{
  const lock = acquireSingletonLock();
  if (!lock.acquired) {
    const c = lock.conflict!;
    const banner = '═'.repeat(72);
    process.stderr.write(`\n╔${banner}╗\n`);
    process.stderr.write(`║  ANOTHER berth-control IS ALREADY RUNNING — refusing to start.        ║\n`);
    process.stderr.write(`╚${banner}╝\n`);
    process.stderr.write(`  live pid: ${c.pid}\n`);
    process.stderr.write(`  command:  ${c.cmd}\n`);
    process.stderr.write(`  lockfile: ${LOCK_PATH}\n\n`);
    process.stderr.write(`  To replace it cleanly:\n`);
    process.stderr.write(`    kill ${c.pid} && sleep 2 && <re-launch>\n\n`);
    process.stderr.write(`  If kill won't take (process is wedged), force it:\n`);
    process.stderr.write(`    kill -9 ${c.pid}\n\n`);
    process.exit(1);
  }
  console.log(
    `[berth] singleton lock acquired (pid=${process.pid}, lockfile=${LOCK_PATH})` +
      (lock.stale ? ' [cleaned stale lock from a prior crash/SIGKILL]' : '')
  );
}

// Adapter-node's static-file handler streams files off disk with a Node
// ReadStream; when a browser asks for an asset that no longer exists (a
// stale chunk hash after a redeploy), the stream emits an unhandled 'error'
// event which crashes the process. The crash wipes the in-memory supervisor
// state, so every redeploy + stale-tab combo took berth offline. Catch
// ENOENT at the process level and ignore — those errors are equivalent to a
// 404 we never got to write. Other unhandled errors still propagate.
process.on('uncaughtException', (e: NodeJS.ErrnoException) => {
  if (e?.code === 'ENOENT' && typeof e.path === 'string' && e.path.includes('/_app/')) {
    console.warn('[berth] swallowed stale-asset ENOENT:', e.path);
    return;
  }
  // Anything else ends the process, as it would with no handler at all.
  // This used to re-throw from setImmediate "so node's default handler still
  // sees it" — but with this listener installed there is no default handler:
  // the throw came straight back here. Measured on Node 22 with a spawn of a
  // missing program: 136 680 passes in 2 s, the process alive, a third of a
  // core gone, for ever. Exit instead: launchd starts the next one, and the
  // apps, each under its own governor, are re-attached at boot.
  console.error('[berth] uncaught exception — exiting so launchd restarts berth-control:', e?.stack ?? e);
  try { releaseSingletonLock(); } catch { /* */ }
  process.exit(1);
});

// Graceful shutdown — adapter-node already closes the HTTP server on SIGTERM,
// but our background facilities keep the event loop alive forever and prevent
// the process from exiting:
//
//   - Host-rewrite proxies are net.Server instances bound to ephemeral ports;
//     each `server.listen()` ref's the loop until closed.
//   - The monitor collector schedules itself with setTimeout — we unref the
//     timer, but it still re-arms each tick.
//   - better-sqlite3 keeps a synchronous handle open.
//
// Without explicit teardown, every "restart" would orphan the previous
// process: it'd release :5202 (adapter closes its server) but stay alive
// running the collector + holding proxy ports. Repeat across a dev session
// and you end up with 7 zombies all writing to the same SQLite DB, which
// surfaces as bad UI latency. Wiring SIGTERM/SIGINT to stop the proxies +
// collector lets node's normal "event loop empty → exit" path fire.
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // From here a child's exit is not recorded: when this is the machine
  // shutting down, the next boot must find the runs open and start them again.
  noteShutdown();
  console.log(`[berth] ${signal} — shutting down …`);
  // Whatever happens below, be gone in 5 s. This timer used to be set only
  // after the awaits further down, so an await that never came back (a proxy
  // with a client still connected) meant a process that never exited: the
  // HTTP server already closed, and launchd waiting for an exit before
  // starting the next one. Measured 2026-10-06: the dashboard stayed down
  // until the process was killed by hand.
  setTimeout(() => {
    console.warn('[berth] shutdown did not finish in 5 s — exiting anyway');
    releaseSingletonLock();
    process.exit(0);
  }, 5000).unref();
  try { stopHostMonitor(); } catch { /* */ }
  const proxies = listHostRewriteProxies();
  await Promise.all(proxies.map((p) => stopHostRewriteProxy(p.devPort).catch(() => {})));
  releaseSingletonLock();
  console.log(`[berth] shutdown complete (stopped monitor + ${proxies.length} proxies, lock released)`);
  // Give the rest of the event loop a tick to drain (final DB write from the
  // collector tick that was in flight when the signal arrived), then force
  // exit. 1.5s is generous — accommodates any unref'd-but-running timer in
  // flight. Better to over-shoot here than orphan the process.
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

let bootDone = false;
function bootOnce() {
  if (bootDone) return;
  bootDone = true;
  ensureSchema();
  pruneExpired();
  if (isDemoMode()) {
    console.log('[berth] DEMO MODE — skipping PORTS.md import + supervisor re-attach');
    console.log('[berth] ready on http://127.0.0.1:5202 (demo)');
    return;
  }
  const recovery = reattachOnBoot();
  // Then, in the background and one step at a time, once tailscaled runs:
  // release the dead runs' tailnet mappings; repair the Host-rewrite proxies
  // of the live apps' mappings (mappings survive berth restarts in
  // tailscaled's config, the in-memory proxy registry doesn't, so without
  // this every tailnet URL is broken until the user republishes); and start
  // again the apps the machine's restart stopped, with their tailnet address.
  // A tailscale that is not running yet delays the apps by 2 min at most;
  // without a tailscale CLI they start at once.
  void recoverAfterBoot(recovery).catch((e) => {
    console.warn('[berth] recoverAfterBoot crashed:', e);
  });
  try {
    const r = importPortsMd();
    console.log(`[berth] PORTS.md import: +${r.inserted} new, ~${r.updated} updated, ${r.total} rows`);
  } catch (e) {
    console.warn('[berth] PORTS.md import failed:', e);
  }
  startUptimeHeartbeat();
  startBackgroundSweep();
  // Host monitoring — single in-process collector. Internally idempotent, so
  // a re-call after a hot-reload is safe. Failures inside startup don't
  // propagate; they're logged and the rest of berth boots normally.
  void startHostMonitor();
  // berth-control bounds itself too — see self-limit.ts.
  startSelfLimit();
  // Test Ops: tests run here, outside coding agents (docs/test-ops-spec.md).
  startTestOps();
  console.log(`[berth] ready on http://127.0.0.1:5202`);
}

// Boot when the server starts, not when the first request happens to arrive.
// bootOnce() used to run only from `handle`. After a restart nobody was
// looking at (launchd bringing berth-control back at night), that left the
// apps un-attached, the tailnet proxies dead and the host monitor — the thing
// that raises alerts — not running, until someone opened the dashboard.
// `init` runs once per server start. Not during `vite build`, which also
// creates a server: booting there would re-attach processes and open proxies
// from inside a build.
//
// It waits for berth-control's own port first. `init` runs BEFORE the HTTP
// server listens, and boot's reattachProxiesOnBoot() probes every tailnet
// mapping's local target and "repairs" the dead ones. Probed too early, the
// dashboard's own mapping (→ localhost:<PORT>) looks dead, and the repair
// would re-point it at a Host-rewrite proxy. Boot from `handle` never had
// that problem, because a request arriving means the server is up.
export const init: ServerInit = () => {
  if (building) return;
  void whenListening().then(bootOnce);
};

/** Resolves once this server accepts connections on its own port, or after
 *  10 s regardless: boot must not depend on a probe. */
async function whenListening(): Promise<void> {
  const { default: net } = await import('node:net');
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST && process.env.HOST !== '0.0.0.0' && process.env.HOST !== '::' ? process.env.HOST : '127.0.0.1';
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const up = await new Promise<boolean>((resolve) => {
      const s = net.createConnection({ host, port, timeout: 300 });
      const done = (v: boolean) => {
        s.destroy();
        resolve(v);
      };
      s.on('connect', () => done(true));
      s.on('error', () => done(false));
      s.on('timeout', () => done(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.warn(`[berth] own port ${host}:${port} did not answer within 10 s — booting anyway`);
}

/** Paths reachable while signed out (the login UI itself, the phone-side QR
 *  claim, and the endpoints those pages call). Everything else redirects to
 *  /login when there's no resolved user. Static assets and SvelteKit's
 *  internal endpoints (/_app/*) are also let through. */
function isPublic(pathname: string): boolean {
  if (pathname === '/login') return true;
  if (pathname === '/setup') return true;
  if (pathname.startsWith('/auth/qr/')) return true;
  if (pathname === '/api/auth/password-login') return true;
  if (pathname === '/api/auth/logout') return true;
  if (pathname.startsWith('/api/auth/qr/')) return true;
  if (pathname === '/api/setup') return true;
  if (pathname.startsWith('/_app/')) return true;
  if (pathname === '/favicon.ico' || pathname === '/logo.png') return true;
  return false;
}

export const handle: Handle = async ({ event, resolve }) => {
  bootOnce();
  event.locals.user = identify(event);
  if (!event.locals.user && !isPublic(event.url.pathname)) {
    return new Response(null, {
      status: 303,
      headers: { location: `/login?next=${encodeURIComponent(event.url.pathname + event.url.search)}` }
    });
  }
  return resolve(event);
};
