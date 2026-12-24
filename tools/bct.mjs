#!/usr/bin/env node
// bct — the agent's only interface to tests (docs/test-ops-spec.md §9).
//
//   bct exec -- <cmd>                      capture mode: run any command in place, output to a log
//   bct run [--changed|--range a..b|--base r|--suite x|--all] [--project p] [--async] [-- <fallback cmd>]
//   bct wait <run>                         the summary once it is done (≤ 8 min a call)
//   bct status [--project p] [-n 5]        one line per recent run
//   bct failures <run> [--max 5]           ≤ 5 × 300 chars
//   bct log <run> [<suite>] --grep <re> [--max 40]   matching lines only, never a whole log
//   bct cancel <run>
//   bct approve <run>                      refused: the operator approves, in the portal
//
// From a CI job (docs/test-ops-spec.md §12): bct run --range "$BEFORE..$GITHUB_SHA" --reason ci
//   [--var name=value] [--max-wait 3300]. The job's checkout is matched to its project by the
//   git remote and the run happens there; the summary is appended to $GITHUB_STEP_SUMMARY, and
//   a cancelled job (SIGTERM) cancels the run. --var fills {name} in the project's confirmed
//   delegate arguments (e.g. ciArgs "--release {release}").
//
// Exit codes: 0 green, 1 red, 2 error, 3 nothing to run, 4 still running.
// Every summary is capped HERE, whatever the server sent (≤ 20 lines,
// ≤ 2,000 chars; failures ≤ 5 × 300; log ≤ 40 lines): an agent cannot ask
// for more by accident.
//
// Capture mode needs no server: the command runs detached from this process
// (so a shell call killed or moved to the background does not kill it), under
// tools/governed.mjs, with its output in ~/.berth-control/test-logs/exec/<id>/.
// berth-control imports the record when it is up.

import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, closeSync, readSync, fstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { CAPS, capLines, clip, redact, formatExecText, byteLength, failureLine, fmtDuration } from './test-ops/lib/caps.mjs';
import { parseOutput } from './test-ops/lib/parse.mjs';
import { EXEC_DIR, TOKEN_PATH, serverUrl } from './test-ops/lib/paths.mjs';

const SELF = realpathSync(fileURLToPath(import.meta.url));
const GOVERNOR = resolve(dirname(SELF), 'governed.mjs');
const EXIT = { green: 0, red: 1, error: 2, nothing: 3, running: 4 };
/** The agent's shell call is killed (or backgrounded) at 10 min: hand back a run id at 8. */
const MAX_WAIT_MS = Math.max(5, Number(process.env.BCT_MAX_WAIT_S) || 480) * 1000;
/** A capture-mode command still running after this is stopped. */
const EXEC_TIMEOUT_MS = Math.max(1, Number(process.env.BCT_EXEC_TIMEOUT_MIN) || 60) * 60_000;
/** The tail of a log the parser reads. */
const PARSE_TAIL = 8 << 20;

// ── arguments ──────────────────────────────────────────────────────────────
const raw = process.argv.slice(2);
const dd = raw.indexOf('--');
const before = dd >= 0 ? raw.slice(0, dd) : raw;
const after = dd >= 0 ? raw.slice(dd + 1) : [];
const VALUED = new Set(['--project', '--range', '--base', '--suite', '--max', '--grep', '-n', '--reason', '--max-wait', '--var']);
/** @type {Record<string, string[]>} */
const flags = {};
/** @type {string[]} */
const pos = [];
for (let i = 0; i < before.length; i++) {
  const a = before[i];
  if (VALUED.has(a)) { (flags[a] ??= []).push(before[++i] ?? ''); continue; }
  if (a.startsWith('--') && a.includes('=') && VALUED.has(a.slice(0, a.indexOf('=')))) { const k = a.slice(0, a.indexOf('=')); (flags[k] ??= []).push(a.slice(a.indexOf('=') + 1)); continue; }
  if (a.startsWith('-') && a !== '-') { (flags[a] ??= []).push('1'); continue; }
  pos.push(a);
}
const flag = (/** @type {string} */ k) => flags[k]?.[flags[k].length - 1] ?? null;
const has = (/** @type {string} */ k) => !!flags[k];
const json = has('--json');
const waitLimit = flag('--max-wait') ? Math.max(1, Number(flag('--max-wait'))) * 1000 : MAX_WAIT_MS;

// ── output ─────────────────────────────────────────────────────────────────
/** A CI job's step summary (GitHub Actions), when this is a CI run. */
const CI_SUMMARY = flag('--reason') === 'ci' ? process.env.GITHUB_STEP_SUMMARY || null : null;

/** Print, capped, and exit. @param {string} text @param {number} code @param {object} [extra] */
function finish(text, code, extra = {}) {
  const capped = capLines(String(text).split('\n'));
  if (CI_SUMMARY) {
    try { appendFileSync(CI_SUMMARY, '```\n' + capped + '\n```\n'); } catch { /* the summary is a courtesy */ }
  }
  const out = json ? JSON.stringify({ exit: code, summary: capped, ...extra }) : capped;
  process.stdout.write(out + '\n', () => process.exit(code));
  setTimeout(() => process.exit(code), 1000).unref();
  return out;
}
/** @param {string} msg */
const fail = (msg) => finish(`bct: ${msg}`, EXIT.error);

// ── server ─────────────────────────────────────────────────────────────────
class ServerDown extends Error {}
function token() {
  try { return readFileSync(TOKEN_PATH, 'utf8').trim(); } catch { return ''; }
}
const session = () => process.env.BCT_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '';
/**
 * @param {string} method @param {string} path @param {unknown} [body] @param {number} [timeoutMs]
 * @returns {Promise<{status:number, data:any}>}
 */
async function api(method, path, body, timeoutMs = 15_000) {
  const url = serverUrl() + path;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}`, 'x-bct-session': session(), 'x-bct-client': 'bct' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual'
    });
  } catch (e) {
    throw new ServerDown(`berth-control is not answering at ${serverUrl()} (${/** @type {Error} */ (e).cause?.code ?? /** @type {Error} */ (e).name})`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: clip(text.trim() || res.statusText, 300) }; }
  if (res.status >= 300 && res.status < 400) data = { error: 'berth-control asked to sign in: the bct token was not accepted (is ~/.berth-control/bct-token current?)' };
  return { status: res.status, data };
}

// ── capture mode ───────────────────────────────────────────────────────────
const isExecId = (/** @type {string} */ id) => /^e-[a-z0-9]+-[a-f0-9]{4}$/.test(id);
const execDir = (/** @type {string} */ id) => join(EXEC_DIR, id);
/** @param {string} p */
function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }
/** @param {string} p @param {unknown} v */
function writeJson(p, v) { writeFileSync(p, JSON.stringify(v, null, 1) + '\n'); }

/** Quote one argument for bash. @param {string} s */
const shq = (s) => /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/** @param {string[]} words @param {string|null} note */
async function cmdExec(words, note = null) {
  if (!words.length) return fail('usage: bct exec -- <command>');
  const command = words.length === 1 ? words[0] : words.map(shq).join(' ');
  const id = `e-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const dir = execDir(id);
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'record.json'), { id, cmd: command, cwd: process.cwd(), started_at: Date.now(), session: session() || null, note });
  const child = spawn(process.execPath, [SELF, '__runner', id], { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env });
  child.unref();
  return waitExec(id, note);
}

/** @param {string} id @param {string|null} [note] */
async function waitExec(id, note = null) {
  const dir = execDir(id);
  if (!existsSync(join(dir, 'record.json'))) return fail(`no capture-mode record ${id}`);
  const deadline = Date.now() + waitLimit;
  onInterrupt(() => `bct exec ${id} · still running\nstill running: bct wait ${id}`);
  let done = readJson(join(dir, 'done.json'));
  while (!done && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    done = readJson(join(dir, 'done.json'));
  }
  const rec = readJson(join(dir, 'record.json')) ?? {};
  if (!done) {
    const runningFor = Date.now() - (rec.started_at ?? Date.now());
    return finish(`bct exec ${id} · still running after ${fmtDuration(runningFor)}\nstill running: bct wait ${id}`, EXIT.running, { id, status: 'running' });
  }
  let text = formatExecText({ id, ...done }, done.parsed ?? {});
  if (note) text = note + '\n' + text;
  const printed = readJson(join(dir, 'printed.json')) ?? { bytes: 0, reads: 0 };
  writeJson(join(dir, 'printed.json'), { bytes: printed.bytes + byteLength(text) + 1, reads: printed.reads + 1 });
  return finish(text, done.exit_code === 0 ? EXIT.green : EXIT.red, { id, status: done.exit_code === 0 ? 'passed' : 'failed' });
}

/** The detached process that owns one capture-mode command. @param {string} id */
async function runner(id) {
  const dir = execDir(id);
  const rec = readJson(join(dir, 'record.json'));
  if (!rec) process.exit(2);
  const logPath = join(dir, 'out.log');
  const out = openSync(logPath, 'a');
  const govLog = join(dir, 'governor.log');
  const env = { ...process.env };
  delete env.GOVERNED_LOG;
  const governed = existsSync(GOVERNOR) && process.env.BCT_NO_GOVERN !== '1';
  let child;
  if (governed) {
    env.GOVERNED_LOG = govLog;
    child = spawn(process.execPath, [GOVERNOR, '--name', `bct-exec:${id}`, '--max-fds', '4096', '--max-rss-mb', '4096', '--max-proc-rss-mb', '4096', '--cpu-stuck-min', '20', '--max-age-h', '0', '--idle-stop-h', '0', '--poll-s', '10', '--', '/bin/bash', '-c', rec.cmd], { cwd: rec.cwd, env, detached: true, stdio: ['ignore', out, out] });
  } else {
    child = spawn('/bin/bash', ['-c', rec.cmd], { cwd: rec.cwd, env, detached: true, stdio: ['ignore', out, out] });
  }
  closeSync(out);
  writeJson(join(dir, 'record.json'), { ...rec, runner_pid: process.pid, pid: child.pid ?? null, governed });
  /** @type {string|null} */
  let stopped = null;
  const stop = (/** @type {string} */ why) => {
    if (stopped) return;
    stopped = why;
    try { process.kill(/** @type {number} */ (child.pid), 'SIGTERM'); } catch { /* gone */ }
    // A governor stops its whole tree on SIGTERM; a bare command gets its group.
    if (!governed) { try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGTERM'); } catch { /* */ } }
    setTimeout(() => { try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL'); } catch { /* */ } }, 8000).unref();
  };
  // The governor restarts a command that crosses a limit. A test or a build
  // run twice is not what the agent asked for: the first breach stops it.
  const watch = setInterval(() => {
    if (!governed || stopped) return;
    let t = '';
    try { t = readFileSync(govLog, 'utf8'); } catch { return; }
    const breach = t.split('\n').find((l) => /— restarting it|cannot stay inside its limits|Stopping\.$/.test(l));
    if (breach) stop(`stopped by its governor: ${breach.replace(/^\S+ \[governed:[^\]]*\] /, '').replace(/ — restarting it.*$/, '')}`);
  }, 500);
  const timer = setTimeout(() => stop(`stopped after ${EXEC_TIMEOUT_MS / 60_000} min (BCT_EXEC_TIMEOUT_MIN)`), EXEC_TIMEOUT_MS);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => stop('cancelled'));
  child.on('error', (e) => { stopped = stopped ?? `could not start: ${e.message}`; });
  const [code, signal] = await new Promise((res) => child.on('close', (c, s) => res([c, s])));
  clearInterval(watch);
  clearTimeout(timer);
  const { text, lines, bytes } = readTail(logPath);
  const parsed = parseOutput(text, { exitCode: code });
  const exit = stopped ? (code === 0 ? 1 : code ?? 1) : code ?? (signal ? 1 : 0);
  writeJson(join(dir, 'done.json'), {
    exit_code: exit,
    signal: signal ?? null,
    stopped,
    finished_at: Date.now(),
    duration_ms: Date.now() - rec.started_at,
    lines,
    log_bytes: bytes,
    parsed: { parser: parsed.parser, passed: parsed.passed, failed: parsed.failed, skipped: parsed.skipped, last: parsed.last, failures: parsed.failures.slice(0, CAPS.storedFailures) }
  });
  // Tell berth-control, if it is up; it also sweeps the directory itself.
  try { await api('POST', '/api/tests/exec/import', { id }, 3000); } catch { /* it will find the record */ }
  process.exit(0);
}

/** The last PARSE_TAIL bytes of a log, its line count and size. @param {string} p */
function readTail(p) {
  let fd;
  try { fd = openSync(p, 'r'); } catch { return { text: '', lines: 0, bytes: 0 }; }
  try {
    const size = fstatSync(fd).size;
    // Count lines over the whole file, a chunk at a time.
    let lines = 0;
    const chunk = Buffer.alloc(1 << 20);
    for (let off = 0; off < size; ) {
      const n = readSync(fd, chunk, 0, chunk.length, off);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) if (chunk[i] === 10) lines++;
      off += n;
    }
    const start = Math.max(0, size - PARSE_TAIL);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), lines, bytes: size };
  } finally {
    closeSync(fd);
  }
}

/** Matching lines of a local log, capped. @param {string} path @param {string} re @param {number} max @param {string} label */
async function grepFile(path, re, max, label) {
  if (!existsSync(path)) return finish(`bct: no log for ${label} (expired, or never written)`, EXIT.error);
  let rx;
  try { rx = new RegExp(re, 'i'); } catch (e) { return fail(`bad --grep: ${/** @type {Error} */ (e).message}`); }
  /** @type {string[]} */
  const shown = [];
  let total = 0, n = 0;
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    n++;
    if (line.startsWith('[governed:') || !rx.test(line)) continue;
    total++;
    if (shown.length < max) shown.push(clip(redact(`${n}: ${line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')}`), CAPS.logLineChars));
  }
  const lines = shown.length ? shown : [`no line matches /${re}/ in ${label} (${n} lines)`];
  if (total > shown.length) lines.push(`(${total - shown.length} more matches: narrow --grep)`);
  const text = capLines(lines, CAPS.logLines + 1, (CAPS.logLines + 1) * (CAPS.logLineChars + 2));
  return text;
}

// ── engine commands ────────────────────────────────────────────────────────
function refSpec() {
  const suites = flags['--suite'] ?? [];
  if (has('--all')) return { mode: 'all' };
  if (flag('--range')) return { mode: 'range', range: flag('--range') };
  if (flag('--base')) return { mode: 'base', base: flag('--base') };
  if (suites.length) return { mode: 'suites', suites };
  return { mode: 'changed' };
}

async function cmdRun() {
  const project = resolve(flag('--project') ?? process.cwd());
  const spec = refSpec();
  const fallback = after.length ? after : null;
  let res;
  try {
    /** @type {Record<string,string>} */
    const vars = {};
    for (const kv of flags['--var'] ?? []) {
      const i = kv.indexOf('=');
      if (i < 1) return fail(`--var takes name=value, got ${JSON.stringify(kv)}`);
      vars[kv.slice(0, i)] = kv.slice(i + 1);
    }
    res = await api('POST', '/api/tests/runs', { project, ...spec, reason: flag('--reason') ?? 'agent', vars });
  } catch (e) {
    if (e instanceof ServerDown && fallback) return cmdExec(fallback, `${e.message}: ran the command in capture mode instead`);
    if (e instanceof ServerDown) return fail(`${e.message}. Ask the operator to start it; meanwhile bct exec -- <cmd> still keeps the output out of your context.`);
    throw e;
  }
  const d = res.data ?? {};
  if (res.status >= 400) {
    if (fallback && d.fallback_ok) return cmdExec(fallback, `${d.error}: ran the command in capture mode instead`);
    return finish(`bct: ${d.error ?? 'error ' + res.status}`, EXIT.error);
  }
  if (d.nothing) return finish(d.text ?? 'bct: no suite touches this change', EXIT.nothing, { status: 'nothing' });
  if (d.needs_approval) return finish(d.text, EXIT.error, { run: d.id, status: 'needs_approval' });
  if (has('--async')) return finish(String(d.id), EXIT.green, { run: d.id, status: 'queued' });
  return waitRun(d.id);
}

/** @param {string|number} id */
async function waitRun(id) {
  const deadline = Date.now() + waitLimit;
  // A CI job that is cancelled (a newer push) takes its run with it: the
  // checkout the run happens in is about to be reused.
  onInterrupt(() => `bct #${id} · still running\nstill running: bct wait ${id}`, flag('--reason') === 'ci' ? () => api('POST', `/api/tests/runs/${id}/cancel`, {}, 3000).catch(() => null) : null);
  let lastErr = '';
  while (Date.now() < deadline) {
    const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
    let res;
    try { res = await api('GET', `/api/tests/runs/${encodeURIComponent(String(id))}?wait=${left}&format=text`, undefined, (left + 15) * 1000); }
    catch (e) { lastErr = /** @type {Error} */ (e).message; await new Promise((r) => setTimeout(r, 2000)); continue; }
    if (res.status === 404) return fail(`no run #${id}`);
    if (res.status >= 400) return fail(res.data?.error ?? `error ${res.status}`);
    if (res.data.done) return finish(res.data.text, res.data.exit, { run: id, status: res.data.status });
  }
  return finish(`bct #${id} · still running${lastErr ? ` (${lastErr})` : ''}\nstill running: bct wait ${id}`, EXIT.running, { run: id, status: 'running' });
}

async function cmdStatus() {
  const n = Math.min(20, Math.max(1, Number(flag('-n')) || 5));
  try {
    const q = new URLSearchParams({ limit: String(n) });
    if (flag('--project')) q.set('project', resolve(/** @type {string} */ (flag('--project'))));
    const res = await api('GET', `/api/tests/runs?${q}`);
    if (res.status >= 400) return fail(res.data?.error ?? `error ${res.status}`);
    return finish((res.data.lines ?? []).join('\n') || 'no runs yet', EXIT.green);
  } catch (e) {
    if (!(e instanceof ServerDown)) throw e;
    // berth-control is down: the capture-mode records on disk.
    let ids = [];
    try { ids = readdirSync(EXEC_DIR).filter(isExecId); } catch { /* none */ }
    const rows = ids.map((id) => ({ id, rec: readJson(join(execDir(id), 'record.json')), done: readJson(join(execDir(id), 'done.json')) }))
      .filter((r) => r.rec).sort((a, b) => b.rec.started_at - a.rec.started_at).slice(0, n)
      .map((r) => `${r.id} ${r.done ? (r.done.exit_code === 0 ? 'passed' : 'failed') : 'running'} ${clip(r.rec.cmd, 60)}`);
    return finish([`(${e.message}; capture-mode records only)`, ...rows].join('\n'), EXIT.green);
  }
}

async function cmdFailures() {
  const id = pos[1];
  if (!id) return fail('usage: bct failures <run> [--max 5]');
  const max = Math.min(CAPS.failures, Math.max(1, Number(flag('--max')) || CAPS.failures));
  if (isExecId(id)) {
    const done = readJson(join(execDir(id), 'done.json'));
    if (!done) return fail(`${id} is still running, or unknown`);
    const f = (done.parsed?.failures ?? []).slice(0, max).map(failureLine);
    return finish(f.join('\n') || `${id}: no failure lines found (exit ${done.exit_code}); try bct log ${id} --grep <re>`, EXIT.green);
  }
  const res = await api('GET', `/api/tests/runs/${encodeURIComponent(id)}/failures?max=${max}`).catch((e) => ({ status: 503, data: { error: e.message } }));
  if (res.status >= 400) return fail(res.data?.error ?? `error ${res.status}`);
  return finish(res.data.text, EXIT.green);
}

async function cmdLog() {
  const id = pos[1];
  const re = flag('--grep');
  if (!id || !re) return fail('usage: bct log <run> [<suite>] --grep <re> [--max 40] (a whole log is never printed)');
  const max = Math.min(CAPS.logLines, Math.max(1, Number(flag('--max')) || CAPS.logLines));
  if (isExecId(id)) {
    const text = await grepFile(join(execDir(id), 'out.log'), re, max, id);
    const p = join(execDir(id), 'printed.json');
    const printed = readJson(p) ?? { bytes: 0, reads: 0 };
    writeJson(p, { bytes: printed.bytes + byteLength(text) + 1, reads: printed.reads + 1 });
    process.stdout.write(text + '\n', () => process.exit(0));
    return;
  }
  const suite = pos[2];
  if (!suite) return fail('usage: bct log <run> <suite> --grep <re>');
  const q = new URLSearchParams({ suite, grep: re, max: String(max) });
  const res = await api('GET', `/api/tests/runs/${encodeURIComponent(id)}/log?${q}`).catch((e) => ({ status: 503, data: { error: e.message } }));
  if (res.status >= 400) return fail(res.data?.error ?? `error ${res.status}`);
  const text = capLines(String(res.data.text).split('\n'), CAPS.logLines + 1, (CAPS.logLines + 1) * (CAPS.logLineChars + 2));
  process.stdout.write(text + '\n', () => process.exit(0));
}

async function cmdCancel() {
  const id = pos[1];
  if (!id) return fail('usage: bct cancel <run>');
  if (isExecId(id)) {
    const rec = readJson(join(execDir(id), 'record.json'));
    if (!rec?.runner_pid || existsSync(join(execDir(id), 'done.json'))) return fail(`${id} is not running`);
    try { process.kill(rec.runner_pid, 'SIGTERM'); } catch { return fail(`${id}: its runner is gone`); }
    return finish(`${id}: cancelling`, EXIT.green);
  }
  const res = await api('POST', `/api/tests/runs/${encodeURIComponent(id)}/cancel`, {}).catch((e) => ({ status: 503, data: { error: e.message } }));
  if (res.status >= 400) return fail(res.data?.error ?? `error ${res.status}`);
  return finish(`#${id}: ${res.data.status}`, EXIT.green);
}

/** On SIGTERM/SIGINT/SIGHUP (the shell call killed, or the user interrupting):
 *  the run goes on; say how to read it. A CI run is cancelled first.
 *  @param {() => string} text @param {(() => Promise<unknown>) | null} [before] */
function onInterrupt(text, before = null) {
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, async () => {
      if (before) { await before(); finish(text().replace(/still running.*$/s, 'cancelled with the CI job'), EXIT.error); return; }
      finish(text(), EXIT.running);
    });
  }
}

const HELP = `bct — tests outside the agent; read only a capped summary.
  bct exec -- <cmd>                 run any command in place; its output goes to a log
  bct run [--changed|--range a..b|--base r|--suite id|--all] [--project path] [--async]
  bct wait <run>   bct status [-n 5]   bct failures <run>   bct cancel <run>
  bct log <run> [<suite>] --grep <re> [--max 40]
exit: 0 green · 1 red · 2 error · 3 nothing to run · 4 still running (bct wait <run>)`;

try {
  switch (pos[0]) {
    case 'exec': await cmdExec(after.length ? after : pos.slice(1)); break;
    case '__runner': await runner(pos[1]); break;
    case 'run': await cmdRun(); break;
    case 'wait': {
      const id = pos[1];
      if (!id) fail('usage: bct wait <run>');
      else if (isExecId(id)) await waitExec(id);
      else await waitRun(id);
      break;
    }
    case 'status': await cmdStatus(); break;
    case 'failures': await cmdFailures(); break;
    case 'log': await cmdLog(); break;
    case 'cancel': await cmdCancel(); break;
    case 'approve': finish(`bct: refused — approving a run that spends is the operator's, in berth-control (${serverUrl()}/tests/runs/${pos[1] ?? ''}). Ask the operator.`, EXIT.error); break;
    case undefined: case 'help': case '--help': case '-h': finish(HELP, EXIT.green); break;
    default: fail(`unknown command ${JSON.stringify(pos[0])}\n${HELP}`);
  }
} catch (e) {
  fail(/** @type {Error} */ (e).message ?? String(e));
}
