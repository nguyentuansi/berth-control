import { execSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

// Which interfaces count towards the machine's total network traffic.
//
// Tunnels and bridges (tailscale0, docker0, utun*) carry bytes that also pass
// through a physical interface, so adding every interface together counts that
// traffic twice. Only hardware interfaces go into the total; the per-interface
// list still shows them all.

type NetRates = Record<string, { rx_bps: number; tx_bps: number }>;

let macCache: { ts: number; names: Set<string> } | null = null;

/** Names of the hardware-backed interfaces present right now. Empty when they
 *  can't be told apart (e.g. inside a container). */
export function physicalInterfaces(): Set<string> {
  if (process.platform === 'linux') {
    try {
      // Only hardware interfaces have a `device` link in sysfs.
      return new Set(
        readdirSync('/sys/class/net').filter((n) => existsSync(`/sys/class/net/${n}/device`))
      );
    } catch {
      return new Set();
    }
  }
  if (process.platform === 'darwin') {
    if (macCache && Date.now() - macCache.ts < 60_000) return macCache.names;
    let names = new Set<string>();
    try {
      const out = execSync('networksetup -listallhardwareports', { encoding: 'utf8', timeout: 1500 });
      // Thunderbolt Bridge is listed as a hardware port but only bridges others.
      names = new Set(
        [...out.matchAll(/^Device:\s*(\S+)/gm)].map((m) => m[1]).filter((n) => !n.startsWith('bridge'))
      );
    } catch {
      /* leave empty: the total falls back to every interface */
    }
    macCache = { ts: Date.now(), names };
    return names;
  }
  return new Set();
}

/** Combined rx + tx in bytes per second, without double counting. */
export function netTotalBps(net: NetRates | null, physical: Set<string>): number | null {
  if (!net) return null;
  let total = 0;
  for (const [name, r] of Object.entries(net)) {
    if (physical.size > 0 && !physical.has(name)) continue;
    total += r.rx_bps + r.tx_bps;
  }
  return total;
}
