import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Which process holds the most open files. Asked only when the open-files
// threshold fires, so the alert says where to look instead of only how full
// the table is.
//
// One `lsof` over everything this user can see (other users' processes are
// invisible without root, on macOS and Linux alike). That takes about a
// second on a busy machine — and longer exactly when it matters, with one
// process holding tens of thousands of descriptors — which is why it is not
// part of every sample, and why it is asynchronous: run synchronously it
// would stall the dashboard, the Host-rewrite proxies and the app logs for
// as long as it takes.

/** e.g. "most: workerd (pid 55900) with 245749". null when lsof gives nothing. */
export async function topOpenFileHolder(): Promise<string | null> {
  let out = '';
  try {
    ({ stdout: out } = await exec('lsof', ['-nP', '-F', 'pcf'], {
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: 512 * 1024 * 1024
    }));
  } catch (e) {
    const err = e as { stdout?: string; killed?: boolean };
    // Cut off by the timeout: a partial listing could name the wrong process.
    if (err.killed) return null;
    // lsof exits 1 when some process vanished mid-listing; what it printed is still good.
    out = err.stdout ?? '';
  }
  if (!out) return null;

  let pid = 0;
  let best = { pid: 0, cmd: '', n: 0 };
  let cur = { pid: 0, cmd: '', n: 0 };
  const close = () => {
    if (cur.n > best.n) best = cur;
  };
  for (const line of out.split('\n')) {
    const tag = line[0];
    if (tag === 'p') {
      close();
      pid = Number(line.slice(1));
      cur = { pid, cmd: '', n: 0 };
    } else if (tag === 'c') {
      cur.cmd = line.slice(1);
    } else if (tag === 'f' && /^f[0-9*]/.test(line)) {
      cur.n++;
    }
  }
  close();
  return best.n > 0 ? `most: ${best.cmd || '?'} (pid ${best.pid}) with ${best.n}` : null;
}
