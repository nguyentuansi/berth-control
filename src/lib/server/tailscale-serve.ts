import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { ensureHostRewriteProxy, stopHostRewriteProxy } from './host-rewrite-proxy.js';
import { db, schema } from './db/index.js';

const exec = promisify(execFile);

export interface TailscaleMapping {
  /** The port the proxy is exposed on the tailnet host. */
  tailscalePort: number;
  /** The loopback port being proxied. */
  localPort: number;
  /** Was this entry under "Funnel on" (publicly reachable, not tailnet-only)? */
  funnel: boolean;
  /** The tailnet hostname, e.g. `your-machine.your-tailnet.ts.net` */
  host: string;
}

export interface ServeStatus {
  ts: number;
  mappings: TailscaleMapping[];
  host: string | null;
  available: boolean;
}

let cache: ServeStatus = { ts: 0, mappings: [], host: null, available: false };

/** Snapshot of `tailscale serve status`, cached for `maxAgeMs`. */
export async function getServeStatus(maxAgeMs = 5000): Promise<ServeStatus> {
  if (Date.now() - cache.ts < maxAgeMs) return cache;
  try {
    const { stdout } = await exec('tailscale', ['serve', 'status'], { timeout: 4000 });
    const parsed = parseServeStatus(stdout);
    cache = { ts: Date.now(), available: true, ...parsed };
  } catch {
    // Tailscale not installed / daemon down / user not authorized — fall through with empty state.
    cache = { ts: Date.now(), mappings: [], host: null, available: false };
  }
  return cache;
}

/** tailscaled's BackendState ("Running", "Starting", "NoState", "NeedsLogin",
 *  …), 'missing' when this machine has no tailscale CLI, or null when
 *  tailscaled did not answer. Until it is "Running" its serve config is not
 *  loaded (tailscale 1.98.5, `reloadServeConfigLocked`: none until the node
 *  has its identity from the control server), so `tailscale serve status`
 *  answers "No serve config" with exit 0, and a change fails with
 *  "unexpected state: NoState". */
export async function getBackendState(): Promise<string | null> {
  try {
    const { stdout } = await exec('tailscale', ['status', '--json', '--peers=false'], { timeout: 4000 });
    const state = JSON.parse(stdout)?.BackendState;
    return typeof state === 'string' ? state : null;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : null;
  }
}

export function parseServeStatus(stdout: string): {
  mappings: TailscaleMapping[];
  host: string | null;
} {
  const mappings: TailscaleMapping[] = [];
  let host: string | null = null;
  // Output is blocks like:
  //   https://<host>[:<port>] (tailnet only)
  //   |-- / proxy http://127.0.0.1:<localPort>
  // separated by blank lines. The "(Funnel on)" variant marks public entries.
  const blocks = stdout.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    if (lines.length < 2) continue;
    const head = lines[0].match(/^https:\/\/([^/:\s]+)(?::(\d+))?\s*\(([^)]+)\)/);
    if (!head) continue;
    const tsHost = head[1];
    const tsPort = head[2] ? Number(head[2]) : 443;
    const note = head[3];
    const funnel = /funnel/i.test(note);
    host = tsHost;
    for (const line of lines.slice(1)) {
      // The proxy line: "|-- <path> proxy http(s)[+insecure]://<host>:<port>"
      const m = line.match(/proxy\s+https?(?:\+insecure)?:\/\/[^:/\s]+:(\d+)/);
      if (m) mappings.push({ tailscalePort: tsPort, localPort: Number(m[1]), funnel, host: tsHost });
    }
  }
  return { mappings, host };
}

/**
 * Add a `tailscale serve --bg --https=<port> http://127.0.0.1:<port>` mapping
 * and bust the status cache so the next SSE tick reflects it.
 *
 * Privilege model differs by OS:
 *   - macOS    — `tailscale serve` works without sudo for any admin-group user
 *   - Linux    — needs root unless the user has been set as
 *                `tailscale set --operator`; we fall back to `sudo -n`
 *
 * Strategy: try unprivileged first; only fall back to `sudo -n` if the
 * direct call fails with a permission-shaped error. That way macOS never
 * hits sudo, and Linux users without NOPASSWD get a clear error instead
 * of a silent prompt-block.
 */
export async function addServeMapping(localPort: number, rewriteHost?: string | null): Promise<void> {
  // Self-clean first. A previously-set mapping survives berth-control restarts
  // and survives stopApp() — and while it lives, tailscaled is bound to the
  // tailnet IPv4 + IPv6 on this port. The next vite that tries to listen
  // wildcard (vite 8's preflight bind-check does this regardless of the
  // server.host config) gets EADDRINUSE *even though loopback is empty*.
  // remove-then-add gives a clean slate every time.
  try {
    await removeServeMapping(localPort);
  } catch {
    /* idempotent — nothing to remove, or permission. Add will surface the real error. */
  }
  // Stand up a sidecar Host-rewrite proxy in front of the dev server.
  // tailscaled forwards the tailnet HTTPS request to the proxy on
  // 127.0.0.1:<proxyPort>; the proxy rewrites `Host:` to
  // `localhost:<localPort>` so the dev server's allowedHosts check
  // never sees a tailnet hostname. This replaces the legacy
  // vite-config-patcher path — no user-repo modification needed.
  const proxyPort = await ensureHostRewriteProxy(localPort, rewriteHost);

  // Use `localhost` (not `127.0.0.1`) so tailscaled's dialer can reach
  // either IPv4 (127.0.0.1) or IPv6 (::1). Vite, wrangler, and several
  // other dev runners bind IPv6-loopback by default — when we proxied
  // to a hardcoded 127.0.0.1 the tailnet URL returned 502 because the
  // IPv4 dial got connection-refused. Go's net/http dialer in tailscaled
  // does happy-eyeballs over /etc/hosts entries for localhost. The proxy
  // itself listens on 127.0.0.1 only (no IPv6) since it's purely a
  // berth-control internal hop, never reachable from the tailnet.
  const args = [
    'serve',
    '--bg',
    `--https=${localPort}`,
    `http://127.0.0.1:${proxyPort}`
  ];
  try {
    await exec('tailscale', args, { timeout: 8000 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (process.platform === 'linux' && /permission|denied|root|operator/i.test(msg)) {
      // Last-chance escalation on Linux. macOS users hit the `else` and see
      // the real error (which will mention what tailscale actually needs).
      await exec('sudo', ['-n', 'tailscale', ...args], { timeout: 8000 });
    } else {
      throw e;
    }
  }
  cache = { ts: 0, mappings: [], host: null, available: false };

  // Visibility defense: tailscaled's TLS terminator can get into a wedged
  // state where TCP accepts but the handshake aborts with a generic
  // `internal_error` alert. The user sees a browser that spins forever and
  // has no way to know it's tailscaled, not their app. Probe ONCE after
  // publish, log a loud remediation hint if it fails. Fire-and-forget — the
  // tailnet hostname is fetched lazily, the probe is bounded.
  void verifyServeReachable(localPort).catch(() => {});
}

/** Best-effort post-publish probe: confirm the tailnet HTTPS endpoint
 *  actually completes a TLS handshake. We dial the tailnet IPv4 directly
 *  (avoiding node's DNS resolver, which doesn't know about MagicDNS) but
 *  pass the hostname as the SNI/servername so tailscaled's TLS terminator
 *  selects the right cert. That exercises the same handshake path the
 *  user's browser hits when navigating to the tailnet URL — if the daemon
 *  is wedged, we catch it; if it's healthy, we get a 200/3xx/401 (any
 *  response means the TLS handshake completed, which is what we care
 *  about). On failure, log a banner with the exact remediation command. */
async function verifyServeReachable(localPort: number): Promise<void> {
  const status = await getServeStatus(0);
  const host = status.host;
  if (!host) {
    console.warn(
      `[tailscale] published serve mapping for :${localPort} but no tailnet ` +
        `hostname is known yet; skipping reachability probe`
    );
    return;
  }

  // Resolve the tailnet IPv4 ourselves so DNS isn't a confound — node's
  // system resolver doesn't know MagicDNS, but the tailnet IP is always
  // routable and the cert validates against `host` via SNI.
  let tailnetIp: string | null = null;
  try {
    const { stdout } = await exec('tailscale', ['ip', '-4'], { timeout: 2000 });
    tailnetIp = stdout.trim().split('\n')[0] || null;
  } catch {
    /* leave null — probe will fall back to hostname */
  }

  const probe = new Promise<{ ok: boolean; error?: string }>((resolve) => {
    import('node:https')
      .then((https) => {
        const req = https.request(
          {
            host: tailnetIp ?? host,
            port: localPort,
            path: '/',
            method: 'HEAD',
            // Force SNI to the tailnet hostname so tailscaled selects the
            // Let's Encrypt cert for it. Without this, IP-based dial would
            // get a default cert that fails verification.
            servername: host,
            rejectUnauthorized: true,
            timeout: 4500
          },
          (res) => {
            res.destroy();
            resolve({ ok: true });
          }
        );
        req.on('error', (e: NodeJS.ErrnoException) => {
          resolve({ ok: false, error: e?.message ?? String(e) });
        });
        req.on('timeout', () => {
          req.destroy();
          resolve({ ok: false, error: 'probe timed out after 4.5s' });
        });
        req.end();
      })
      .catch((e) => resolve({ ok: false, error: String(e) }));
  });

  const result = await probe;
  if (result.ok) {
    console.log(
      `[tailscale] reachable: https://${host}:${localPort}/ — TLS handshake ok`
    );
    return;
  }

  // Failure path — emit a banner so the user can grep `[tailscale]` in the
  // log and immediately see the remediation. The exact LibreSSL/tlsv1
  // "internal error" string is what curl prints; if we see it (or any TLS-
  // shaped error), explain the tailscaled-restart fix.
  const looksLikeTlsWedge = /tls|ssl|handshake|certificate|alert/i.test(result.error ?? '');
  console.warn('');
  console.warn(`[tailscale] ⚠  TAILNET HTTPS UNREACHABLE for :${localPort}`);
  console.warn(`[tailscale]    target:    https://${host}:${localPort}/`);
  console.warn(`[tailscale]    error:     ${result.error}`);
  if (looksLikeTlsWedge) {
    console.warn(
      `[tailscale]    cause:     stale per-binding state in tailscaled's TLS layer.`
    );
    console.warn(
      `[tailscale]               TCP accepts, the cert is healthy, but this port's`
    );
    console.warn(`[tailscale]               TLS terminator can't complete a handshake.`);
    console.warn(`[tailscale]    fix:       re-publish the mapping (no sudo, no daemon restart):`);
    console.warn(`[tailscale]                 tailscale serve --https=${localPort} off`);
    console.warn(`[tailscale]                 tailscale serve --bg --https=${localPort} http://localhost:${localPort}`);
    console.warn(`[tailscale]               If that doesn't clear it, restart tailscaled:`);
    if (process.platform === 'darwin') {
      console.warn(
        `[tailscale]                 sudo launchctl kickstart -k system/com.tailscale.tailscaled`
      );
    } else {
      console.warn(`[tailscale]                 sudo systemctl restart tailscaled`);
    }
  } else {
    console.warn(
      `[tailscale]    fix:       check 'tailscale status' and 'tailscale serve status'.`
    );
  }
  console.warn('');
}

/**
 * Remove any `tailscale serve` mapping on a given tailnet-side port,
 * regardless of mode. Sweeps `--https`, `--tcp`, and `--tls-terminated-tcp`
 * in sequence so a pre-existing mapping in a mode that differs from what
 * addServeMapping wants to publish (HTTPS) doesn't wedge the whole port.
 *
 * Concrete failure this fixes: a bare TCP mapping on port N (e.g. from an
 * older manual `tailscale serve --tls-terminated-tcp=N tcp://localhost:N`
 * config) makes `--https=N off` error with `cannot remove web handler;
 * currently serving TCP`. Before this sweep, that error propagated to
 * addServeMapping's preclean and got silently swallowed — then the follow-
 * up `--https=N http://...` failed with "cannot serve web; already serving
 * TCP" and the whole tailnet setup failed.
 *
 * Idempotent: any "not currently serving" / "no such" / "cannot remove …
 * handler; currently serving …" error is treated as no-op for that mode
 * (the port simply wasn't in that mode). If a non-HTTPS mode actually got
 * cleared, log a warning so the operator sees which mapping berth swept.
 */
export async function removeServeMapping(tailscalePort: number): Promise<void> {
  // "not currently serving" — no mapping in this mode.
  // "no such" / "not found" — same.
  // "cannot remove … handler; currently serving …" — this port IS mapped,
  //   but in a different mode. Benign for THIS mode; the sibling call for
  //   the actual mode will do the real removal.
  const benign = (m: string) =>
    /not currently serving|no such|not found|cannot remove [a-z ]+handler; currently serving/i.test(
      m
    );

  const modes: Array<{ flag: string; label: string }> = [
    { flag: `--https=${tailscalePort}`, label: 'https' },
    { flag: `--tcp=${tailscalePort}`, label: 'tcp' },
    { flag: `--tls-terminated-tcp=${tailscalePort}`, label: 'tls-terminated-tcp' }
  ];

  for (const { flag, label } of modes) {
    const args = ['serve', flag, 'off'];
    try {
      await exec('tailscale', args, { timeout: 8000 });
      if (label !== 'https') {
        console.warn(
          `[tailscale] preclean: cleared ${label} mapping on :${tailscalePort} to make room for berth's HTTPS mapping`
        );
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (benign(msg)) {
        /* nothing in this mode — try the next */
      } else if (process.platform === 'linux' && /permission|denied|root|operator/i.test(msg)) {
        try {
          await exec('sudo', ['-n', 'tailscale', ...args], { timeout: 8000 });
          if (label !== 'https') {
            console.warn(
              `[tailscale] preclean: cleared ${label} mapping on :${tailscalePort} to make room for berth's HTTPS mapping`
            );
          }
        } catch (e2) {
          const m2 = e2 instanceof Error ? e2.message : String(e2);
          if (!benign(m2)) throw e2;
        }
      } else {
        throw e;
      }
    }
  }

  // Stop the matching Host-rewrite proxy if one is up. Convention from
  // addServeMapping: tailscalePort == the local dev port == the key the
  // proxy registry is indexed by. Idempotent — no proxy means no-op.
  await stopHostRewriteProxy(tailscalePort);
  cache = { ts: 0, mappings: [], host: null, available: false };
}

export function mappingsByLocalPort(mappings: TailscaleMapping[]): Map<number, TailscaleMapping> {
  const m = new Map<number, TailscaleMapping>();
  for (const mp of mappings) {
    // If two mappings share a local port, prefer the Funnel one (it's the "louder" claim).
    const existing = m.get(mp.localPort);
    if (!existing || (!existing.funnel && mp.funnel)) m.set(mp.localPort, mp);
  }
  return m;
}

/** Lowest port the OS hands out for `listen(0)`, which is how Host-rewrite
 *  proxies get theirs (Linux starts at 32768, macOS at 49152). */
const EPHEMERAL_PORT_MIN = 32_768;

/** On berth-control boot, repair tailscale serve mappings whose Host-rewrite
 *  proxy was lost when the previous berth process died.
 *
 *  Problem this fixes: proxiesByLocalPort is an in-memory Map that doesn't
 *  survive a restart. But `tailscale serve` mappings DO survive — they
 *  live in tailscaled's persistent config. So after every berth restart,
 *  every tailnet URL berth had published was pointing at a 127.0.0.1:<port>
 *  that has no listener anymore, and the user got "connection refused" on
 *  every tailnet URL until they manually re-published each app.
 *
 *  Fix: walk the current mappings. For each one, the parsed `localPort`
 *  is the OLD proxy port. If nothing is listening there, the proxy is
 *  gone — call addServeMapping(tsPort) which spins up a fresh proxy and
 *  rewrites the tailscale serve mapping to point at it. Idempotent: if
 *  the proxy already exists (e.g. ensureHostRewriteProxy returns the
 *  cached one), addServeMapping still removes+republishes the tailscale
 *  side, which heals stale mappings from any cause.
 *
 *  Only mappings that point at a proxy port are touched. One that points
 *  straight at an app (`:5200 → :5201`) is merely waiting for that app to
 *  start; rewriting it would send it to the wrong port for good. */
export async function reattachProxiesOnBoot(): Promise<void> {
  const { default: net } = await import('node:net');
  const probe = (port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const s = net.createConnection({ host: '127.0.0.1', port, timeout: 400 });
      const done = (alive: boolean) => {
        try {
          s.destroy();
        } catch {
          /* */
        }
        resolve(alive);
      };
      s.on('connect', () => done(true));
      s.on('error', () => done(false));
      s.on('timeout', () => done(false));
    });

  let status: ServeStatus;
  try {
    status = await getServeStatus(0);
  } catch {
    return;
  }
  if (!status.available || status.mappings.length === 0) return;

  let repaired = 0;
  for (const m of status.mappings) {
    if (m.localPort < EPHEMERAL_PORT_MIN) continue;
    const proxyAlive = await probe(m.localPort);
    if (proxyAlive) continue;
    try {
      // addServeMapping uses m.tailscalePort as BOTH the app's listen
      // port AND the key into ensureHostRewriteProxy — that matches the
      // invariant the original addServeMapping established (see line ~88).
      // The Host the app on that port asked for (apps.rewrite_host), or the default.
      const app = db.select({ rewrite_host: schema.apps.rewrite_host }).from(schema.apps).where(eq(schema.apps.port, m.tailscalePort)).get();
      await addServeMapping(m.tailscalePort, app?.rewrite_host);
      repaired++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(
        `[tailscale] reattachProxiesOnBoot: failed to repair :${m.tailscalePort} → ${msg.slice(0, 200)}`
      );
    }
  }
  if (repaired > 0) {
    console.log(`[tailscale] reattachProxiesOnBoot: repaired ${repaired} mapping(s)`);
  }
}
