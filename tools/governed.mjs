#!/usr/bin/env node
// ── provenance ───────────────────────────────────────────────────────────
// Copied from berth: tools/dev/governed.mjs. Do not edit here. Change it in
// berth, where its tests are (tools/parity/dev-cycle.test.mjs, section 3),
// then run `node tools/dev/sync-governed.mjs` there. The spec references in
// the comment below are berth's docs/.
// ── end provenance ───────────────────────────────────────────────────────
// A long-running command runs under a governor: it is restarted before it can
// eat the machine, and stopped when nobody uses it.
// Specs: docs/dev-cycle-control-spec.md §2, docs/process-control-spec.md §1.
//
//   node tools/dev/governed.mjs [--name web] [--max-fds 4096] [--max-rss-mb 4096]
//        [--max-proc-rss-mb n] [--cpu-stuck-min 20] [--max-age-h n]
//        [--idle-stop-h n] [--poll-s 30] -- <command> [args…]
//
// Why. berth-control ran `turbo run dev` for 36 days with nothing watching it.
// `wrangler dev` grows 37 KB every 10 s while idle (measured), and one failed
// request sends it into a retry loop that has no end. On 2026-10-05 it reached
// macOS's per-process limit of 245 760 open sockets, 19.8 GB and a full core,
// and stayed there for 20 hours until someone noticed the machine. A dev tool
// that leaks is normal; a dev tool that leaks unattended for a month is a
// process nobody owned.
//
// What it does. The command starts in its own process group. Every --poll-s
// the governor reads the command's processes and compares them with:
//   --max-fds          open files of one process                       (4096)
//   --max-rss-mb       resident memory, summed over all of them        (4096)
//   --max-proc-rss-mb  resident memory of one process                  (off)
//   --cpu-stuck-min    one process at >= 90% CPU for this long         (20)
//   --max-age-h        time since the command started                  (off)
// 0 switches a limit off. On a breach it says so in one line, stops them all
// (SIGTERM, SIGKILL after 5 s) and starts the command again. More than 5
// restarts in 10 minutes means the command cannot stay inside its limits: the
// governor stops and exits 1, so whatever supervises it shows a failure
// instead of a loop.
//
// "Its processes" are the tree under the command, plus every process seen in
// that tree before. A grandchild whose parent died is re-parented to launchd
// and falls out of the tree; it is still the command's, still measured, and
// still stopped with it.
//
// A sample that cannot be taken (`ps` or `lsof` failing or hanging) is not a
// healthy one: 10 in a row are a breach. Two such restarts that change nothing
// end it: a governor that cannot see does not keep a command running.
//
//   --idle-stop-h      stop the command, exit 0, when nobody has used it
//                      for this long                                   (off)
// "Used" is a line of output, or a TCP connection to a port its processes
// listen on from a process that is not one of them. (`wrangler dev`'s own
// processes talk to each other over loopback all the time; that is not use.)
// A restart the governor made is not use, and neither is what the command
// prints in the minute after one.
//
// Unattended (our stdout is not a terminal) the command's output passes
// through the governor. That is how it sees output; and when the supervisor
// that reads it goes away, the broken pipe is ours and not the command's, so
// the command keeps running and stays governed. At a terminal the command
// inherits it, and --idle-stop-h does nothing: someone is there.
//
// The record. Every line the governor says goes to stderr, and to the file
// named by GOVERNED_LOG when that is set, with a timestamp. A governor started
// inside another one inherits the variable, so one file holds them all. A
// supervisor reads the file, not the pipe: the pipe does not survive the
// supervisor's own restart, and a runner in between (turbo) rewrites it.
//
// A command that exits on its own takes the governor with it, same exit code,
// and nothing it started stays behind. So the command must stay in the
// foreground. SIGTERM, SIGINT and SIGHUP stop everything and then the governor.

import { execFile, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { promisify } from "node:util";

const exec = promisify(execFile);
const USAGE = "usage: governed.mjs [--name n] [--max-fds n] [--max-rss-mb n] [--max-proc-rss-mb n] [--cpu-stuck-min n] [--max-age-h n] [--idle-stop-h n] [--poll-s n] -- <command> [args…]";
const NUMERIC = ["--max-fds", "--max-rss-mb", "--max-proc-rss-mb", "--cpu-stuck-min", "--max-age-h", "--idle-stop-h", "--poll-s"];
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) { console.error(USAGE); process.exit(2); }
const flags = argv.slice(0, sep);
const command = argv.slice(sep + 1);
// A limit that was mistyped must not be a limit that is silently off.
for (let i = 0; i < flags.length; i += 2) {
	if (flags[i] !== "--name" && !NUMERIC.includes(flags[i])) { console.error(`governed.mjs: unknown option ${JSON.stringify(flags[i])}\n${USAGE}`); process.exit(2); }
	if (flags[i + 1] === undefined) { console.error(`governed.mjs: ${flags[i]} needs a value\n${USAGE}`); process.exit(2); }
}
const flag = (name, fallback) => {
	const i = flags.indexOf(name);
	if (i < 0) return fallback;
	const v = Number(flags[i + 1]);
	if (flags[i + 1] === undefined || !Number.isFinite(v) || v < 0) { console.error(`governed.mjs: ${name} needs a number, got ${JSON.stringify(flags[i + 1])}`); process.exit(2); }
	return v;
};
const NAME = flags.includes("--name") ? flags[flags.indexOf("--name") + 1] : command[0];
const MAX_FDS = flag("--max-fds", 4096);
const MAX_RSS_MB = flag("--max-rss-mb", 4096);
const MAX_PROC_RSS_MB = flag("--max-proc-rss-mb", 0);
const CPU_STUCK_MS = flag("--cpu-stuck-min", 20) * 60_000;
const MAX_AGE_MS = flag("--max-age-h", 0) * 3_600_000;
const IDLE_STOP_MS = flag("--idle-stop-h", 0) * 3_600_000;
const POLL_MS = flag("--poll-s", 30) * 1000;
// For the limits 0 means off. For the interval it would mean "as fast as possible".
if (!(POLL_MS > 0)) { console.error("governed.mjs: --poll-s must be more than 0"); process.exit(2); }
const HOT_CPU = 90;
const KILL_AFTER_MS = 5000;
const RESTART_WINDOW_MS = 600_000;
const MAX_RESTARTS = 5;
const MAX_BLIND = 10; // samples in a row that could not be taken
const MAX_BLIND_RESTARTS = 2; // restarts in a row made without having seen the command
const BANNER_MS = 60_000; // after a restart of ours, what the command prints is its start-up, not use
const EXEC_TIMEOUT_MS = Math.min(15_000, Math.max(2_000, POLL_MS / 2)); // a hung `lsof` is a failed sample, not a frozen governor
const ATTENDED = process.stdout.isTTY === true; // someone is at a terminal
const IDLE_MS = ATTENDED ? 0 : IDLE_STOP_MS;
const RECORD = process.env.GOVERNED_LOG || null;
// `ps` prints "16,5" for %cpu under a decimal-comma locale. Ask for C.
const TOOL_ENV = { ...process.env, LC_ALL: "C" };

const say = (msg) => {
	const line = `[governed:${NAME}] ${msg}`;
	console.error(line);
	if (RECORD) { try { appendFileSync(RECORD, `${new Date().toISOString()} ${line}\n`); } catch { /* the record must never stop the governor */ } }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portOf = (addr) => Number(addr.slice(addr.lastIndexOf(":") + 1));

// Our own outputs whose reader went away (the supervisor restarted): we stop
// writing to them, and the command never learns of it. `waiting` holds the
// command's streams paused behind a slow reader; a reader that goes away must
// release them too, or the command would block on a pipe nobody empties.
const gone = new Set();
const waiting = new Map([[process.stdout, new Set()], [process.stderr, new Set()]]);
for (const s of [process.stdout, process.stderr]) {
	const release = () => { for (const from of waiting.get(s)) from.resume(); waiting.get(s).clear(); };
	s.on("drain", release);
	s.on("error", () => { gone.add(s); release(); });
}

/** Exit once what was written has left: a pipe write is asynchronous on macOS, and process.exit() drops what is still queued. */
function leave(code) {
	let left = 2;
	const done = () => { if (--left === 0) process.exit(code); };
	for (const s of [process.stdout, process.stderr]) { if (gone.has(s) || !s.writable) done(); else s.write("", done); }
	setTimeout(() => process.exit(code), 500).unref();
}

let child = null;
let startedAt = 0;
let lastUsedAt = 0; // the first start, the last output, or the last sample that saw a connection from outside
let quietUntil = 0; // output before this is the banner of a restart we made
let stopping = false; // the governor itself is going away
let replacing = false; // a breach: the next exit of `child` is ours
const restarts = [];
const hotSince = new Map(); // pid → first time it was seen at >= HOT_CPU
let blind = 0; // samples in a row that could not be taken
let blindRestarts = 0; // restarts in a row made for that reason
// pid → the start time `ps` gives it: every process seen among the command's.
// The start time is the identity; a pid alone may be someone else's by now.
const known = new Map();
let knownAt = 0; // when `known` was last checked against a `ps`

/** Every process on the machine, from one `ps`: pid → { pid, ppid, rssKb, cpu, born }. null when `ps` failed. */
async function snapshot() {
	let out;
	try { ({ stdout: out } = await exec("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,lstart="], { encoding: "utf8", maxBuffer: 32 << 20, timeout: EXEC_TIMEOUT_MS, killSignal: "SIGKILL", env: TOOL_ENV })); } catch { return null; }
	const all = new Map();
	for (const line of out.split("\n")) {
		const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
		if (m) all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpu: Number(m[4]), born: m[5] });
	}
	return all.size ? all : null;
}

/** The command's processes in that snapshot, the command first: the tree under it, every process seen there before that is still the same process, and whatever those have started. */
function ours(all) {
	const kids = new Map();
	for (const r of all.values()) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
	for (const [pid, born] of known) if (all.get(pid)?.born !== born) known.delete(pid); // gone, or the pid is another process now
	const out = new Map(), queue = [child.pid, ...known.keys()];
	while (queue.length) {
		const r = all.get(queue.shift());
		if (!r || out.has(r.pid)) continue;
		out.set(r.pid, r);
		known.set(r.pid, r.born);
		for (const k of kids.get(r.pid) ?? []) queue.push(k.pid);
	}
	knownAt = Date.now();
	return [...out.values()];
}

/**
 * What those processes hold open, from one lsof for all of them.
 *   count  — open files per pid (a pid lsof says nothing about counts 0)
 *   listen — ports one of them listens on
 *   conns  — their established TCP connections: { local, remote, port }, port being the local one
 */
async function openFiles(pids) {
	const count = new Map(pids.map((p) => [p, 0])), listen = new Set(), conns = [];
	if (!pids.length) return { count, listen, conns };
	let out = "";
	// lsof exits 1 when one of the pids has gone meanwhile; what it printed is still good.
	try { ({ stdout: out } = await exec("lsof", ["-nP", "-p", pids.join(","), "-F", "pfnT"], { encoding: "utf8", maxBuffer: 256 << 20, timeout: EXEC_TIMEOUT_MS, killSignal: "SIGKILL", env: TOOL_ENV })); } catch (e) { out = e.killed ? "" : e.stdout ?? ""; }
	// Per file: `f<fd>`, then `n<name>`, then for a TCP socket `TST=<state>`.
	let pid = null, name = null;
	for (const line of out.split("\n")) {
		const tag = line[0], val = line.slice(1);
		if (tag === "p") { pid = Number(val); name = null; }
		else if (tag === "f") { name = null; if (pid !== null && /^[0-9*]/.test(val)) count.set(pid, (count.get(pid) ?? 0) + 1); }
		else if (tag === "n") name = val;
		else if (tag === "T" && name !== null && val.startsWith("ST=")) {
			if (val === "ST=LISTEN") listen.add(portOf(name));
			else if (val === "ST=ESTABLISHED" && name.includes("->")) { const [local, remote] = name.split("->"); conns.push({ local, remote, port: portOf(local) }); }
		}
	}
	return { count, listen, conns };
}

/** A sample that could not be taken. MAX_BLIND in a row are a breach. */
function unmeasured(why) {
	if (!alive(child.pid)) return null; // it is exiting; its exit handler takes over
	blind++;
	if (blind === 1) say(`could not measure pid ${child.pid}: ${why}`);
	return blind >= MAX_BLIND ? `it could not be measured ${blind} times in a row: ${why}` : null;
}

/** The first limit the command is over, as a sentence with the numbers; null inside all of them. */
async function breach() {
	const now = Date.now();
	if (MAX_AGE_MS && now - startedAt >= MAX_AGE_MS) return `it has run ${((now - startedAt) / 3_600_000).toFixed(2)} h (limit ${MAX_AGE_MS / 3_600_000} h)`;
	const root = child.pid;
	const all = await snapshot();
	const procs = all ? ours(all) : [];
	const files = await openFiles(procs.map((p) => p.pid));
	if (child?.pid !== root) return null; // it was replaced or left while we looked
	// `ps` not listing a live command, or `lsof` no open file for it, is a
	// sample that was not taken, not a healthy one.
	if (!procs.some((p) => p.pid === root) || !files.count.get(root)) return unmeasured(`ps listed ${procs.length} process(es), lsof ${files.count.get(root) ?? 0} open file(s)`);
	blind = 0;
	blindRestarts = 0;
	// In use: a connection to a port they listen on whose other end is not a
	// socket of theirs.
	const theirs = new Set(files.conns.map((c) => c.local));
	if (files.conns.some((c) => files.listen.has(c.port) && !theirs.has(c.remote))) lastUsedAt = now;
	const rssMb = procs.reduce((a, p) => a + p.rssKb, 0) / 1024;
	if (MAX_RSS_MB && rssMb > MAX_RSS_MB) return `its ${procs.length} process(es) hold ${Math.round(rssMb)} MB (limit ${MAX_RSS_MB} MB)`;
	for (const p of procs) {
		if (MAX_PROC_RSS_MB && p.rssKb / 1024 > MAX_PROC_RSS_MB) return `pid ${p.pid} holds ${Math.round(p.rssKb / 1024)} MB (limit ${MAX_PROC_RSS_MB} MB a process)`;
		if (MAX_FDS && files.count.get(p.pid) > MAX_FDS) return `pid ${p.pid} holds ${files.count.get(p.pid)} open files (limit ${MAX_FDS})`;
	}
	for (const pid of hotSince.keys()) if (!procs.some((p) => p.pid === pid)) hotSince.delete(pid);
	if (CPU_STUCK_MS) for (const p of procs) {
		if (!(p.cpu >= HOT_CPU)) { hotSince.delete(p.pid); continue; } // also when it could not be read as a number
		if (!hotSince.has(p.pid)) hotSince.set(p.pid, now);
		if (now - hotSince.get(p.pid) >= CPU_STUCK_MS) return `pid ${p.pid} has been at ${Math.round(p.cpu)}% CPU for ${((now - hotSince.get(p.pid)) / 60_000).toFixed(1)} min (limit ${CPU_STUCK_MS / 60_000} min)`;
	}
	return null;
}

/** SIGTERM the group and every process of the command, SIGKILL whatever is left after 5 s. */
async function stopTree() {
	if (!child) return;
	const root = child.pid;
	const all = await snapshot();
	// The command itself is always in the list: `ps` may be what is failing.
	// Without a fresh `ps`, the remembered pids are trusted only while recent:
	// an old pid may belong to another program by now.
	const remembered = all ? ours(all).map((p) => p.pid) : Date.now() - knownAt <= 2 * POLL_MS ? [...known.keys()] : [];
	const pids = [...new Set([root, ...remembered])];
	const signal = (sig) => {
		try { process.kill(-root, sig); } catch { /* group gone */ }
		for (const pid of pids) { try { process.kill(pid, sig); } catch { /* gone */ } }
	};
	signal("SIGTERM");
	const t0 = Date.now();
	while (Date.now() - t0 < KILL_AFTER_MS && pids.some(alive)) await sleep(100);
	if (pids.some(alive)) { signal("SIGKILL"); await sleep(200); }
	known.clear();
}

/** Copy the command's output to ours, note that it produced some, and never let a slow or absent reader reach the command. */
function forward(from, to) {
	from.on("data", (chunk) => {
		const now = Date.now();
		if (now >= quietUntil) lastUsedAt = now;
		if (gone.has(to)) return;
		if (!to.write(chunk)) { from.pause(); waiting.get(to).add(from); }
	});
	return new Promise((r) => { from.once("end", r); from.once("close", r); });
}

/** Start the command. A restart of ours is not use: the idle clock keeps running, and the start-up output is ignored for it. */
function start({ again = false } = {}) {
	startedAt = Date.now();
	if (again) quietUntil = startedAt + BANNER_MS; else lastUsedAt = startedAt;
	hotSince.clear();
	known.clear();
	blind = 0;
	const c = spawn(command[0], command.slice(1), { stdio: ATTENDED ? "inherit" : ["inherit", "pipe", "pipe"], detached: true });
	child = c;
	const outputEnded = ATTENDED ? Promise.resolve() : Promise.all([forward(c.stdout, process.stdout), forward(c.stderr, process.stderr)]);
	say(`started pid ${c.pid}: ${command.join(" ")}`);
	c.on("error", (err) => { say(`could not start: ${err.message}`); leave(127); });
	c.on("exit", async (code, sig) => {
		if (c !== child) return; // an earlier command we replaced
		if (replacing) return; // govern() starts the next one
		if (stopping) return; // shutdown() exits
		// It left on its own: nothing of it may stay behind, and its code is ours.
		await stopTree();
		await Promise.race([outputEnded, sleep(1000)]); // its last lines are still in the pipe
		leave(sig ? 1 : code ?? 0);
	});
}

let sampling = false;
async function govern() {
	if (sampling || stopping || replacing || !child) return;
	sampling = true;
	try {
		let reason;
		const blindBefore = blind;
		try { reason = await breach(); } catch (err) { reason = unmeasured(`sampling threw: ${err.message}`); }
		// While we looked: a signal arrived, or the command left by itself. Either
		// way its own handler is already dealing with it.
		if (stopping || replacing || !alive(child.pid)) return;
		const now = Date.now();
		if (!reason) {
			// `blind` is 0 only after a sample that was taken: an idle verdict needs one.
			if (IDLE_MS && blind === 0 && now - lastUsedAt >= IDLE_MS) {
				say(`nobody has used it for ${((now - lastUsedAt) / 3_600_000).toFixed(1)} h (no connection from outside, no output) — stopping it`);
				stopping = true;
				await stopTree();
				leave(0);
			}
			return;
		}
		const unseen = blind > blindBefore; // this breach is "could not be measured"
		if (unseen && ++blindRestarts > MAX_BLIND_RESTARTS) {
			say(`${reason} — and ${MAX_BLIND_RESTARTS} restarts changed nothing: a governor that cannot see does not keep a command running. Stopping.`);
			stopping = true;
			await stopTree();
			leave(1);
			return;
		}
		while (restarts.length && now - restarts[0] > RESTART_WINDOW_MS) restarts.shift();
		restarts.push(now);
		if (restarts.length > MAX_RESTARTS) {
			say(`${reason} — and that is restart ${restarts.length} in ${RESTART_WINDOW_MS / 60_000} minutes: it cannot stay inside its limits. Stopping.`);
			stopping = true;
			await stopTree();
			leave(1);
			return;
		}
		say(`${reason} — restarting it (restart ${restarts.length})`);
		replacing = true;
		await stopTree();
		replacing = false;
		if (!stopping) start({ again: true });
	} finally {
		sampling = false;
	}
}

async function shutdown(sig) {
	if (stopping) return;
	stopping = true;
	say(`${sig}: stopping pid ${child?.pid}`);
	await stopTree();
	leave(0);
}
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { shutdown(sig); });

const limits = [
	MAX_FDS && `${MAX_FDS} open files a process`,
	MAX_RSS_MB && `${MAX_RSS_MB} MB resident in all`,
	MAX_PROC_RSS_MB && `${MAX_PROC_RSS_MB} MB a process`,
	CPU_STUCK_MS && `${HOT_CPU}% CPU for ${CPU_STUCK_MS / 60_000} min`,
	MAX_AGE_MS && `age ${MAX_AGE_MS / 3_600_000} h`,
	IDLE_MS && `stopped when unused for ${IDLE_MS / 3_600_000} h`,
].filter(Boolean);
say(`limits: ${limits.join(", ") || "none"}; checked every ${POLL_MS / 1000} s`);
if (IDLE_STOP_MS && ATTENDED) say("attached to a terminal: --idle-stop-h does nothing here");
start();
setInterval(govern, POLL_MS);
