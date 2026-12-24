#!/usr/bin/env node
// tools/test-worker.mjs — the Test Ops worker (docs/test-ops-spec.md §3, §7).
//
//   node tools/test-worker.mjs --db <berth-control.db>
//
// Started by berth-control (src/lib/server/test-ops/worker.ts) under the
// governor, detached: a berth-control restart or rebuild does not stop it,
// and a run in flight goes on. It claims queued runs from test_runs, runs
// their suites, and writes the results back. Plain SQL here: this is not the
// SvelteKit app, and the schema (src/lib/server/db/schema.ts) is TypeScript.
//
// Per run: the snapshot commit the server took becomes a worktree under
// ~/.berth-control/test-worktrees/<run> (or the run happens in place), the
// ignored files the config lists are linked in, node_modules are cloned
// (APFS: cp -c) when the lockfile matches, else setup.install runs. Each
// suite runs under its own governor (4096 files, 4096 MB, CPU stuck 20 min),
// its output in ~/.berth-control/test-logs/<project>/<run>/<suite>.log.
//
// The governor restarts a command that crosses a limit. A suite run twice is
// not a result: the worker watches the governor's record and stops the suite
// at the first breach, which is reported as the suite's error. A suite's
// timeout (timeoutMin) is enforced here for the same reason.
//
// One worker at a time (a lock file). It exits at an idle moment when its own
// code changed on disk, and berth-control starts it again on the new code.

import Database from 'better-sqlite3';
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { addWorktree, removeWorktree, worktreeOwner } from './test-ops/lib/git.mjs';
import { parseOutput, parseDelegateLines } from './test-ops/lib/parse.mjs';
import { CAPS, clip, formatRunText } from './test-ops/lib/caps.mjs';
import { cmdHash } from './test-ops/lib/config.mjs';
import { STATE_DIR, TEST_LOGS, WORKTREES } from './test-ops/lib/paths.mjs';

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const GOVERNOR = join(HERE, 'governed.mjs');
const LOCK = join(STATE_DIR, 'worker.lock');
const TICK_MS = 1000;
const PARSE_TAIL = 8 << 20;
const DONE = new Set(['passed', 'failed', 'cancelled', 'error']);
/** Another agent session in the project within this long blocks an in-place run (§5.1). */
const ACTIVE_SESSION_MS = 2 * 60_000;

const argv = process.argv.slice(2);
const dbPath = argv[argv.indexOf('--db') + 1];
if (!dbPath || argv.indexOf('--db') < 0) { console.error('usage: test-worker.mjs --db <path>'); process.exit(2); }

const log = (/** @type {string} */ msg) => console.log(`${new Date().toISOString()} [test-worker] ${msg}`);

// ── one worker ─────────────────────────────────────────────────────────────
mkdirSync(STATE_DIR, { recursive: true });
try {
  const other = Number(readFileSync(LOCK, 'utf8').trim());
  if (other && other !== process.pid) {
    let alive = false;
    try { process.kill(other, 0); alive = execFileSync('ps', ['-p', String(other), '-o', 'command='], { encoding: 'utf8' }).includes('test-worker'); } catch { /* gone */ }
    if (alive) { log(`another worker runs (pid ${other}); leaving`); process.exit(0); }
  }
} catch { /* no lock yet */ }
writeFileSync(LOCK, String(process.pid));

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

// ── the schema this code needs ─────────────────────────────────────────────
// This file reloads itself when it changes on disk (below), and berth-control
// migrates the database only when its own new build starts. Between the two,
// new code may meet an old schema: wait for it, saying so once, instead of
// exiting (an exit is a restart every 15 s, measured 2026-12-09).
const NEEDS = {
  test_projects: ['id', 'realpath', 'name'],
  test_runs: ['id', 'project_id', 'status', 'priority', 'reason', 'config_json', 'suites_json', 'delegate_args', 'snapshot_sha', 'head_sha', 'repo_path', 'coverage', 'selection_json', 'needs_approval', 'approved_at', 'cancel_requested', 'worker_pid', 'workspace_path', 'summary_text', 'log_bytes', 'note', 'requested_by', 'ref_label', 'started_at', 'finished_at'],
  test_suite_runs: ['id', 'run_id', 'suite_id', 'status', 'duration_ms', 'passed', 'failed', 'skipped', 'summary_line', 'parser', 'log_path', 'log_bytes', 'attempts', 'flaky', 'started_at', 'finished_at'],
  test_failures: ['suite_run_id', 'name', 'file', 'line', 'message'],
  test_suites: ['project_id', 'suite_id', 'last_status', 'last_run_at', 'median_ms', 'impact_json', 'impact_files', 'impact_cmd_hash', 'impact_sha', 'impact_built_at', 'impact_note'],
  test_settings: ['key', 'value']
};
function missingColumns() {
  const missing = [];
  for (const [table, cols] of Object.entries(NEEDS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  return missing;
}
for (let said = false; ; ) {
  const missing = missingColumns();
  if (!missing.length) { if (said) log('the database has the columns this code needs now: starting'); break; }
  if (!said) { log(`waiting: the database lacks ${missing.join(', ')} (berth-control migrates it when its matching build starts)`); said = true; }
  await new Promise((r) => setTimeout(r, 30_000));
}

// ── code changes: exit when idle, to be started on the new code ───────────
const codeFiles = [SELF, GOVERNOR, ...readdirSync(join(HERE, 'test-ops/lib')).map((f) => join(HERE, 'test-ops/lib', f))];
const mtimeOf = (/** @type {string} */ f) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
const codeAtStart = codeFiles.map(mtimeOf).join(',');

// ── settings ───────────────────────────────────────────────────────────────
function settings() {
  const s = { concurrency: 3, disk_floor_gb: 20 };
  for (const row of db.prepare('SELECT key, value FROM test_settings').all()) {
    try { if (row.key in s) s[row.key] = JSON.parse(row.value); } catch { /* default */ }
  }
  return s;
}

// ── statements ─────────────────────────────────────────────────────────────
const q = {
  next: db.prepare(`SELECT * FROM test_runs r WHERE r.status = 'queued' AND (r.needs_approval = 0 OR r.approved_at IS NOT NULL)
    AND r.project_id NOT IN (SELECT project_id FROM test_runs WHERE status = 'running') ORDER BY r.priority, r.id LIMIT 1`),
  claim: db.prepare(`UPDATE test_runs SET status = 'running', started_at = ?, worker_pid = ? WHERE id = ? AND status = 'queued'`),
  project: db.prepare('SELECT * FROM test_projects WHERE id = ?'),
  run: db.prepare('SELECT * FROM test_runs WHERE id = ?'),
  setWorkspace: db.prepare('UPDATE test_runs SET workspace_path = ? WHERE id = ?'),
  finish: db.prepare('UPDATE test_runs SET status = ?, finished_at = ?, summary_text = ?, log_bytes = ?, note = coalesce(?, note), workspace_path = NULL WHERE id = ?'),
  suiteStart: db.prepare(`INSERT INTO test_suite_runs (run_id, suite_id, status, log_path, started_at, attempts) VALUES (?, ?, 'running', ?, ?, 1)`),
  suiteEnd: db.prepare('UPDATE test_suite_runs SET status = ?, duration_ms = ?, passed = ?, failed = ?, skipped = ?, summary_line = ?, parser = ?, log_bytes = ?, attempts = ?, flaky = ?, finished_at = ? WHERE id = ?'),
  suiteInsert: db.prepare('INSERT INTO test_suite_runs (run_id, suite_id, status, duration_ms, summary_line, parser, log_path, log_bytes, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  failure: db.prepare('INSERT INTO test_failures (suite_run_id, name, file, line, message) VALUES (?, ?, ?, ?, ?)'),
  clearFailures: db.prepare('DELETE FROM test_failures WHERE suite_run_id = ?'),
  suites: db.prepare('SELECT * FROM test_suite_runs WHERE run_id = ? ORDER BY id'),
  failures: db.prepare(`SELECT s.suite_id, f.name, f.file, f.line, f.message FROM test_failures f JOIN test_suite_runs s ON s.id = f.suite_run_id WHERE s.run_id = ? ORDER BY s.id, f.id LIMIT ${CAPS.failures}`),
  cancelWanted: db.prepare('SELECT cancel_requested FROM test_runs WHERE id = ?'),
  orphans: db.prepare(`SELECT id, workspace_path FROM test_runs WHERE status = 'running'`),
  orphanRun: db.prepare(`UPDATE test_runs SET status = 'error', finished_at = ?, note = 'the test worker stopped during this run', workspace_path = NULL WHERE id = ?`),
  orphanSuites: db.prepare(`UPDATE test_suite_runs SET status = 'error', summary_line = 'the test worker stopped during this suite', finished_at = ? WHERE run_id = ? AND status = 'running'`),
  median: db.prepare(`SELECT duration_ms FROM test_suite_runs s JOIN test_runs r ON r.id = s.run_id WHERE r.project_id = ? AND s.suite_id = ? AND s.status = 'passed' AND s.duration_ms IS NOT NULL ORDER BY s.id DESC LIMIT 10`),
  impact: db.prepare(`INSERT INTO test_suites (project_id, suite_id, impact_json, impact_files, impact_cmd_hash, impact_sha, impact_built_at, impact_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, suite_id) DO UPDATE SET impact_json = excluded.impact_json, impact_files = excluded.impact_files, impact_cmd_hash = excluded.impact_cmd_hash,
      impact_sha = excluded.impact_sha, impact_built_at = excluded.impact_built_at, impact_note = excluded.impact_note`),
  suiteStat: db.prepare(`INSERT INTO test_suites (project_id, suite_id, last_status, last_run_at, median_ms) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id, suite_id) DO UPDATE SET last_status = excluded.last_status, last_run_at = excluded.last_run_at, median_ms = excluded.median_ms`)
};

// ── start-up: what a previous worker left ──────────────────────────────────
for (const r of q.orphans.all()) {
  q.orphanRun.run(Date.now(), r.id);
  q.orphanSuites.run(Date.now(), r.id);
  log(`run #${r.id} was running when the last worker stopped: marked error`);
}
async function sweepWorktrees() {
  let dirs = [];
  try { dirs = readdirSync(WORKTREES); } catch { return; }
  for (const d of dirs) {
    const dir = join(WORKTREES, d);
    if (active.has(Number(d))) continue;
    const owner = worktreeOwner(dir);
    if (owner && existsSync(owner)) await removeWorktree(owner, dir);
    else rmSync(dir, { recursive: true, force: true });
    log(`removed a stale worktree: ${dir}`);
  }
}

// ── helpers ────────────────────────────────────────────────────────────────
/** Free ports from the OS, for suites that listen (BCT_PORT_1…n). */
function freePorts(n) {
  return Promise.all(Array.from({ length: n }, () => new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  })));
}

/** The environment a suite runs in: the operator's, minus what belongs to
 *  berth-control's own server (PORT=5202 would send a test server there). */
function suiteEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(PORT|HOST|ORIGIN|PROTOCOL_HEADER|HOST_HEADER|ADDRESS_HEADER|PORT_HEADER|XFF_DEPTH|BODY_SIZE_LIMIT|SHUTDOWN_TIMEOUT|IDLE_TIMEOUT|NODE_ENV|GOVERNED_LOG)$/.test(k) || k.startsWith('BERTH_CONTROL_')) delete env[k];
  }
  // A node pinned for berth-control's native module is not the suite's node.
  const pinned = /\/node@?\d+(\.\d+)*\/bin\/?$/;
  const parts = (env.PATH ?? '').split(':').filter((p) => p && !pinned.test(p));
  for (const b of [join(homedir(), '.local/bin'), join(homedir(), '.bun/bin'), '/opt/homebrew/bin', '/usr/local/bin']) if (!parts.includes(b) && existsSync(b)) parts.push(b);
  env.PATH = parts.join(':');
  env.CI = '1';
  env.FORCE_COLOR = '0';
  env.LANG = env.LANG || 'en_US.UTF-8';
  return { ...env, ...extra };
}

function readTail(p) {
  let fd;
  try { fd = openSync(p, 'r'); } catch { return { text: '', bytes: 0 }; }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - PARSE_TAIL);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), bytes: size };
  } finally { closeSync(fd); }
}

/** Run one command under its own governor; resolve when it is gone. */
function runGoverned(ctx, { name, cmd, cwd, env, logPath, timeoutMin }) {
  return new Promise((resolveRun) => {
    mkdirSync(dirname(logPath), { recursive: true });
    const govLog = logPath.replace(/\.log$/, '') + '.governor.log';
    rmSync(govLog, { force: true });
    const fd = openSync(logPath, 'a');
    const started = Date.now();
    let child;
    try {
      child = spawn(process.execPath, [GOVERNOR, '--name', name, '--max-fds', '4096', '--max-rss-mb', '4096', '--max-proc-rss-mb', '4096', '--cpu-stuck-min', '20', '--max-age-h', '0', '--idle-stop-h', '0', '--poll-s', '10', '--', '/bin/bash', '-c', cmd],
        { cwd, env: { ...env, GOVERNED_LOG: govLog }, detached: true, stdio: ['ignore', fd, fd] });
    } finally { closeSync(fd); }
    const proc = { pid: child.pid, stop: null };
    ctx.procs.add(proc);
    let stopped = null;
    const stop = (why) => {
      if (stopped) return;
      stopped = why;
      try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } }, 10_000).unref();
    };
    proc.stop = stop;
    const watch = setInterval(() => {
      if (stopped) return;
      if (ctx.cancel) return stop('cancelled');
      let t = '';
      try { t = readFileSync(govLog, 'utf8'); } catch { return; }
      const breach = t.split('\n').find((l) => /— restarting it|cannot stay inside its limits|Stopping\.$|could not start/.test(l));
      if (breach) stop('stopped by its governor: ' + breach.replace(/^\S+ \[governed:[^\]]*\] /, '').replace(/ — restarting it.*$/, ''));
    }, 500);
    const timer = setTimeout(() => stop(`timed out after ${timeoutMin} min`), timeoutMin * 60_000);
    child.on('error', (e) => { stopped = stopped ?? `could not start: ${e.message}`; });
    child.on('close', (code, signal) => {
      clearInterval(watch);
      clearTimeout(timer);
      ctx.procs.delete(proc);
      resolveRun({ code, signal, stopped, ms: Date.now() - started });
    });
  });
}

/** Another Claude Code session working in the project right now? */
function otherSessionActive(root, requester) {
  const base = join(homedir(), '.claude/projects');
  let dirs = [];
  try { dirs = readdirSync(base); } catch { return null; }
  const now = Date.now();
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(join(base, d)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const p = join(base, d, f);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (now - st.mtimeMs > ACTIVE_SESSION_MS) continue;
      const session = f.replace(/\.jsonl$/, '');
      if (requester && session === requester) continue;
      let head = '';
      try { const fd = openSync(p, 'r'); const b = Buffer.alloc(Math.min(st.size, 262144)); readSync(fd, b, 0, b.length, Math.max(0, st.size - b.length)); closeSync(fd); head = b.toString('utf8'); } catch { continue; }
      const m = head.match(/"cwd":"((?:[^"\\]|\\.)*)"/g);
      const cwd = m ? JSON.parse(m[m.length - 1].slice(6)) : null;
      if (cwd && (cwd === root || cwd.startsWith(root + '/'))) return session;
    }
  }
  return null;
}

/** Dependencies for a worktree (§5.1): an APFS clone of node_modules when
 *  the setup files are the same, otherwise setup.install. */
async function prepareDeps(ctx, cfg, root, wt, logDir, env) {
  const when = cfg.setup?.when?.length ? cfg.setup.when : ['package.json'];
  const copied = [];
  const same = when.every((f) => {
    const a = join(root, f), b = join(wt, f);
    if (!existsSync(a) && !existsSync(b)) return true;
    // In the checkout but not in the commit (an ignored or untracked lockfile):
    // the checkout's node_modules were installed from it, so it comes along.
    if (existsSync(a) && !existsSync(b)) { cpSync(a, b); copied.push(f); return true; }
    try { return readFileSync(a).equals(readFileSync(b)); } catch { return false; }
  });
  const modules = [];
  const find = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const p = join(dir, e.name);
      if (e.name === 'node_modules') modules.push(p);
      else if (!e.name.startsWith('.')) find(p, depth + 1);
    }
  };
  if (same && existsSync(join(root, 'node_modules'))) {
    find(root, 0);
    const t0 = Date.now();
    for (const m of modules) {
      const rel = m.slice(root.length + 1);
      const dest = join(wt, rel);
      if (!existsSync(dirname(dest))) continue; // a package that is not in the snapshot
      if (process.platform === 'darwin') execFileSync('cp', ['-c', '-R', m, dest], { stdio: 'ignore', timeout: 600_000 });
      else { try { execFileSync('cp', ['-R', '--reflink=auto', m, dest], { stdio: 'ignore', timeout: 600_000 }); } catch { cpSync(m, dest, { recursive: true, verbatimSymlinks: true }); } }
    }
    return `cloned ${modules.length} node_modules in ${Math.round((Date.now() - t0) / 1000)}s${copied.length ? ` (${copied.join(', ')} copied from the checkout)` : ''}`;
  }
  if (cfg.setup?.install) {
    const r = await runGoverned(ctx, { name: 'test-setup', cmd: cfg.setup.install, cwd: wt, env, logPath: join(logDir, 'setup.log'), timeoutMin: 20 });
    if (r.stopped || r.code !== 0) throw new Error(`setup (${cfg.setup.install}) ${r.stopped ?? 'exited ' + r.code}: see setup.log`);
    return `ran ${cfg.setup.install}`;
  }
  return null;
}

// ── impact maps ────────────────────────────────────────────────────────────
/** The project files a suite executed, from the V8 coverage reports Node wrote
 *  (NODE_V8_COVERAGE): every file:// script under the checkout, outside
 *  node_modules, with a function that ran at least once. Paths relative to
 *  the checkout's root, so a map holds across worktrees. */
function executedFiles(covDir, cwd) {
  const roots = [cwd];
  try { const r = realpathSync(cwd); if (r !== cwd) roots.push(r); } catch { /* */ }
  const files = new Set();
  let reports = 0;
  let names = [];
  try { names = readdirSync(covDir).filter((f) => f.endsWith('.json')); } catch { return { files: [], reports: 0 }; }
  for (const name of names) {
    const p = join(covDir, name);
    try { if (statSync(p).size > 256 << 20) continue; } catch { continue; }
    let report;
    try { report = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    reports++;
    for (const script of report.result ?? []) {
      const url = String(script.url ?? '');
      if (!url.startsWith('file://')) continue;
      let path;
      try { path = fileURLToPath(url.replace(/[?#].*$/, '')); } catch { continue; }
      const base = roots.find((r) => path.startsWith(r + '/'));
      if (!base || path.includes('/node_modules/')) continue;
      if (!(script.functions ?? []).some((f) => (f.ranges ?? []).some((r) => r.count > 0))) continue;
      files.add(path.slice(base.length + 1));
    }
  }
  return { files: [...files].sort(), reports };
}

// ── a run ──────────────────────────────────────────────────────────────────
/** @type {Map<number, {cancel:boolean, procs:Set<any>, exclusive:boolean}>} */
const active = new Map();

async function executeRun(run) {
  const ctx = { cancel: false, procs: new Set(), exclusive: false };
  active.set(run.id, ctx);
  const project = q.project.get(run.project_id);
  const cfg = JSON.parse(run.config_json);
  const wanted = JSON.parse(run.suites_json ?? '[]');
  const logDir = join(TEST_LOGS, String(project.id), String(run.id));
  rmSync(logDir, { recursive: true, force: true }); // a run id reused after a new database
  mkdirSync(logDir, { recursive: true });
  // The checkout the run comes from: the project's, or a CI job's of the same remote.
  const root = run.repo_path || project.realpath;
  let wt = null;
  /** Why the run could not finish (shown to the agent). */
  let note = null;
  /** How the workspace was prepared (logged, not shown). */
  let prep = null;
  try {
    const st = statfsSync(existsSync(root) ? root : homedir());
    const freeGb = (st.bavail * st.bsize) / 1024 ** 3;
    const floor = settings().disk_floor_gb;
    if (freeGb < floor) throw new Error(`disk has ${freeGb.toFixed(1)} GB free, below the ${floor} GB floor: no run starts`);
    const baseEnv = suiteEnv({ BCT_RUN_ID: String(run.id) });
    if (existsSync(join(root, 'target')) && existsSync(join(root, 'Cargo.toml'))) baseEnv.CARGO_TARGET_DIR = join(root, 'target');
    let cwd = root;
    if (cfg.workspace === 'worktree') {
      if (!run.snapshot_sha) throw new Error('no snapshot to make a worktree from');
      wt = join(WORKTREES, String(run.id));
      rmSync(wt, { recursive: true, force: true });
      mkdirSync(WORKTREES, { recursive: true });
      await addWorktree(root, run.snapshot_sha, wt);
      q.setWorkspace.run(wt, run.id);
      for (const l of cfg.links ?? []) {
        const from = join(root, l), to = join(wt, l);
        if (!existsSync(from)) continue;
        try { lstatSync(to); continue; } catch { /* not there: link it */ }
        mkdirSync(dirname(to), { recursive: true });
        symlinkSync(from, to);
      }
      prep = await prepareDeps(ctx, cfg, root, wt, logDir, baseEnv);
      if (prep) log(`run #${run.id}: ${prep}`);
      cwd = wt;
    } else if (run.reason !== 'ui' && run.reason !== 'ci') {
      // In place: refused while another agent session works there. A run from
      // the portal (the operator's) or from a CI job (in the job's own checkout) goes ahead.
      const other = otherSessionActive(root, run.requested_by);
      if (other) throw new Error(`in place, and another agent session (${other.slice(0, 8)}) is working in ${project.name}: run it from the portal to override`);
    }
    if (ctx.cancel) throw Object.assign(new Error('cancelled'), { cancelled: true });

    if (cfg.delegate) await runDelegate(ctx, run, project, cfg, cwd, baseEnv, logDir);
    else await runSuites(ctx, run, project, cfg, wanted, cwd, baseEnv, logDir);
  } catch (e) {
    note = e.message;
    if (!e.cancelled) log(`run #${run.id} (${project.name}): ${e.message}`);
  } finally {
    if (wt) { try { await removeWorktree(root, wt); } catch (e) { log(`could not remove ${wt}: ${e.message}`); } }
    const suites = q.suites.all(run.id);
    const cancelled = ctx.cancel || q.cancelWanted.get(run.id)?.cancel_requested === 1;
    let status;
    if (cancelled) status = 'cancelled';
    else if (suites.some((s) => s.status === 'failed')) status = 'failed';
    else if (suites.some((s) => s.status === 'error') || (!suites.length && note)) status = 'error';
    else status = 'passed';
    if (!suites.length && status === 'passed' && cfg.delegate) note = 'the project\'s runner picked no suite for this change';
    const startedAt = q.run.get(run.id).started_at ?? Date.now();
    const duration = Date.now() - startedAt;
    const showNote = note && (status === 'error' || status === 'cancelled' || !suites.length) ? note : null;
    const text = formatRunText({ id: run.id, project: project.name, ref_label: run.ref_label, status, duration_ms: duration, note: showNote }, suites, q.failures.all(run.id));
    const logBytes = suites.reduce((a, s) => a + (s.log_bytes ?? 0), 0);
    q.finish.run(status, Date.now(), text, logBytes, showNote, run.id);
    for (const s of suites) {
      const ds = q.median.all(project.id, s.suite_id).map((r) => r.duration_ms).sort((a, b) => a - b);
      q.suiteStat.run(project.id, s.suite_id, s.status, Date.now(), ds.length ? ds[Math.floor(ds.length / 2)] : null);
    }
    log(`run #${run.id} ${project.name} ${run.ref_label}: ${status} in ${Math.round(duration / 1000)}s (${suites.length} suite(s))`);
    active.delete(run.id);
  }
}

async function runOneSuite(ctx, run, project, suite, cwd, env, logDir) {
  const logPath = join(logDir, `${suite.id.replace(/[^A-Za-z0-9._-]/g, '_')}.log`);
  const row = q.suiteStart.run(run.id, suite.id, logPath, Date.now());
  const suiteRunId = Number(row.lastInsertRowid);
  const ports = suite.needs?.port ? await freePorts(suite.needs.port) : [];
  const portEnv = Object.fromEntries(ports.map((p, i) => [`BCT_PORT_${i + 1}`, String(p)]));
  // Impact map (P5): Node writes the V8 coverage of every process it starts
  // (the suite's runner, its workers, its child processes) into this folder.
  const covDir = run.coverage ? join(logDir, 'coverage', suite.id.replace(/[^A-Za-z0-9._-]/g, '_')) : null;
  if (covDir) { rmSync(covDir, { recursive: true, force: true }); mkdirSync(covDir, { recursive: true }); }
  // Exported inside the suite's own shell: the governor is a Node process too,
  // and its own coverage report would be counted as the suite's.
  const cmd = covDir ? `export NODE_V8_COVERAGE='${covDir.replace(/'/g, `'\\''`)}'; ${suite.cmd}` : suite.cmd;
  let attempts = 0, result, parsed, flaky = false;
  const t0 = Date.now();
  while (true) {
    attempts++;
    if (attempts > 1) writeFileSync(logPath, `\n──── bct: retry ${attempts - 1} (the suite is marked retry: 1) ────\n`, { flag: 'a' });
    result = await runGoverned(ctx, { name: `test:${project.name}:${suite.id}`, cmd, cwd, env: { ...env, ...portEnv }, logPath, timeoutMin: suite.timeoutMin ?? 15 });
    const { text } = readTail(logPath);
    let junit = null;
    if (suite.junit) { try { junit = readFileSync(resolve(cwd, suite.junit), 'utf8'); } catch { /* not written */ } }
    parsed = parseOutput(attempts > 1 ? text.slice(text.lastIndexOf('──── bct: retry')) : text, { parser: suite.parser, exitCode: result.code, junit });
    const ok = !result.stopped && result.code === 0;
    if (ok && attempts > 1) flaky = true;
    if (ok || result.stopped || attempts > (suite.retry ?? 0)) break;
  }
  const status = result.stopped ? (result.stopped === 'cancelled' ? 'cancelled' : 'error') : result.code === 0 ? 'passed' : 'failed';
  // What one line can say about the suite: why it stopped, else its first failure, else its last line.
  const summary = result.stopped ?? (status === 'failed' ? (parsed.failures[0]?.message ?? `exit ${result.code}${parsed.last ? ': ' + parsed.last : ''}`) : parsed.last);
  const { bytes } = readTail(logPath);
  q.clearFailures.run(suiteRunId);
  const fails = status === 'passed' ? [] : parsed.failures.length ? parsed.failures : [{ name: null, file: null, line: null, message: result.stopped ?? `exit ${result.code}: ${parsed.last || 'no output'}` }];
  for (const f of fails.slice(0, CAPS.storedFailures)) q.failure.run(suiteRunId, f.name ?? null, f.file ?? null, f.line ?? null, clip(f.message ?? '', CAPS.failureChars));
  q.suiteEnd.run(status, Date.now() - t0, parsed.passed, parsed.failed, parsed.skipped, clip(summary ?? '', 300), parsed.parser, bytes, attempts, flaky ? 1 : 0, Date.now(), suiteRunId);
  if (covDir && status !== 'cancelled') {
    const cov = executedFiles(covDir, cwd);
    if (cov.files.length) {
      q.impact.run(project.id, suite.id, JSON.stringify(cov.files), cov.files.length, cmdHash(suite.cmd), run.snapshot_sha ?? run.head_sha ?? null, Date.now(), status === 'passed' ? null : `built from a ${status} run: it may miss files`);
      log(`run #${run.id}: impact map of ${suite.id}: ${cov.files.length} file(s) from ${cov.reports} coverage report(s)`);
    } else {
      q.impact.run(project.id, suite.id, null, 0, cmdHash(suite.cmd), run.snapshot_sha ?? run.head_sha ?? null, Date.now(), cov.reports ? 'its coverage named no file of the project' : 'no V8 coverage was written: the suite does not run on Node (bun test, pytest, cargo…); it is picked by its globs');
    }
    rmSync(covDir, { recursive: true, force: true });
  }
  return status;
}

async function runSuites(ctx, run, project, cfg, wanted, cwd, env, logDir) {
  const suites = wanted.map((id) => cfg.suites.find((s) => s.id === id)).filter(Boolean);
  const side = suites.filter((s) => s.parallelSafe && !s.exclusive);
  const alone = suites.filter((s) => !s.parallelSafe && !s.exclusive);
  const exclusive = suites.filter((s) => s.exclusive);
  // parallelSafe suites side by side, up to the project's concurrency.
  const pool = [...side];
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency ?? 1, pool.length) }, async () => {
    while (pool.length && !ctx.cancel) await runOneSuite(ctx, run, project, pool.shift(), cwd, env, logDir);
  }));
  for (const s of alone) { if (ctx.cancel) break; await runOneSuite(ctx, run, project, s, cwd, env, logDir); }
  // exclusive: alone on the machine — no other run starts meanwhile, and it
  // waits for the others in flight.
  for (const s of exclusive) {
    if (ctx.cancel) break;
    ctx.exclusive = true;
    while ([...active.entries()].some(([id, c]) => id !== run.id && c.procs.size > 0)) await new Promise((r) => setTimeout(r, 1000));
    await runOneSuite(ctx, run, project, s, cwd, env, logDir);
    ctx.exclusive = false;
  }
}

async function runDelegate(ctx, run, project, cfg, cwd, env, logDir) {
  const d = cfg.delegate;
  const cmd = `${d.cmd}${run.delegate_args ? ' ' + run.delegate_args : ''}`;
  // "node tools/parity/run.mjs": the runner is part of the commit under test.
  const script = d.cmd.match(/^\s*(?:node|bun|deno run|python3?)\s+(?:-\S+\s+)*([^\s-]\S*\.(?:mjs|cjs|js|ts|py))\b/)?.[1];
  if (script && !existsSync(resolve(cwd, script))) {
    throw new Error(`the project's runner ${script} is not in the commit under test (${(run.snapshot_sha ?? '').slice(0, 9) || 'the working tree'}): pick a range whose head has it`);
  }
  const logPath = join(logDir, 'delegate.log');
  const t0 = Date.now();
  const r = await runGoverned(ctx, { name: `test:${project.name}:delegate`, cmd, cwd, env, logPath, timeoutMin: d.timeoutMin ?? 30 });
  const { text, bytes } = readTail(logPath);
  const out = parseDelegateLines(text);
  // The runner's own logs, when it says where they are.
  const logsAt = text.match(/logs:\s+(\S+)\s*$/m)?.[1] ?? null;
  for (const s of out.suites) {
    const own = logsAt && existsSync(join(logsAt, s.suite_id + '.log')) ? join(logsAt, s.suite_id + '.log') : logPath;
    let ownBytes = bytes;
    try { ownBytes = statSync(own).size; } catch { /* */ }
    const row = q.suiteInsert.run(run.id, s.suite_id, s.status, s.duration_ms, s.summary_line, 'delegate', own, ownBytes, t0, Date.now());
    const id = Number(row.lastInsertRowid);
    const counts = s.summary_line.match(/(\d+)\s*\/\s*(\d+)\s+assertions?\s+pass/i);
    if (counts) db.prepare('UPDATE test_suite_runs SET passed = ?, failed = ? WHERE id = ?').run(Number(counts[1]), Number(counts[2]) - Number(counts[1]), id);
    for (const f of s.failures.slice(0, CAPS.storedFailures)) q.failure.run(id, f.name ?? null, f.file ?? null, f.line ?? null, clip(f.message ?? '', CAPS.failureChars));
  }
  if (r.stopped || (r.code !== 0 && !out.suites.some((s) => s.status === 'failed'))) {
    const why = r.stopped ?? `the runner exited ${r.code}: ${parseOutput(text).last}`;
    const row = q.suiteInsert.run(run.id, 'delegate', r.stopped === 'cancelled' ? 'cancelled' : 'error', Date.now() - t0, clip(why, 300), 'delegate', logPath, bytes, t0, Date.now());
    q.failure.run(Number(row.lastInsertRowid), null, null, null, clip(why, CAPS.failureChars));
  }
}

// ── the loop ───────────────────────────────────────────────────────────────
let lastIdleCheck = 0;
let stopping = false;
async function tick() {
  if (stopping) return;
  // Cancels.
  for (const [id, ctx] of active) {
    if (!ctx.cancel && q.cancelWanted.get(id)?.cancel_requested === 1) {
      ctx.cancel = true;
      for (const p of ctx.procs) p.stop?.('cancelled');
      log(`run #${id}: cancel asked`);
    }
  }
  const s = settings();
  const exclusiveRunning = [...active.values()].some((c) => c.exclusive);
  while (!exclusiveRunning && active.size < Math.max(1, s.concurrency)) {
    const run = q.next.get();
    if (!run) break;
    if (q.claim.run(Date.now(), process.pid, run.id).changes !== 1) continue;
    log(`run #${run.id}: started (${run.ref_label}, reason ${run.reason})`);
    void executeRun(run).catch((e) => log(`run #${run.id} crashed: ${e.stack ?? e}`));
  }
  if (!active.size && Date.now() - lastIdleCheck > 30_000) {
    lastIdleCheck = Date.now();
    if (codeFiles.map(mtimeOf).join(',') !== codeAtStart) {
      log('my code changed on disk: exiting at an idle moment, berth-control starts the new one');
      stopping = true;
      process.exit(0);
    }
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping ${active.size} run(s)`);
  for (const ctx of active.values()) { ctx.cancel = true; for (const p of ctx.procs) p.stop?.('cancelled'); }
  const t0 = Date.now();
  while (active.size && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 200));
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void shutdown(sig));

log(`started (pid ${process.pid}, db ${dbPath})`);
await sweepWorktrees();
setInterval(() => { tick().catch((e) => log(`tick failed: ${e.message}`)); }, TICK_MS);
