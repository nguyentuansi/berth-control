#!/usr/bin/env node
// test-guard — the PreToolUse hook of Test Ops (docs/test-ops-spec.md §10).
//
// Installed as the ONE Bash PreToolUse hook that rewrites commands: Claude
// Code runs matching hooks in parallel and does not define which rewrite
// wins, so the RTK hook that was there is folded in behind this one
// (`--chain '<its command>'`) and runs only for commands this one leaves
// alone. RTK passes bct through unchanged anyway.
//
// A test command an agent runs anyway (npm test, bun test, pytest, cargo
// test, go test, node tools/parity/*.test.mjs, playwright test, …) is
// rewritten so its output never enters the agent's context:
//   - in a project berth-control has enabled, a bare runner command or a
//     configured suite command  → bct run --project "$PWD" --changed|--suite <id> -- <original>
//   - anything else               → bct exec -- <original>
// The work is never blocked. Escape hatch: BCT_BYPASS=1 in the command,
// honoured only while the operator's ~/.berth-control/.config.json has a
// bypass_until in the future.
//
// Fail-open: any error, a missing file, a slow disk → no output, exit 0, and
// the command runs as the agent wrote it. Every rewrite is one line in
// ~/.berth-control/hooks/test-guard.log.
//
// Self-contained on purpose (node: imports only): it runs before every Bash
// call of every session on this machine.

import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const HOME = homedir();
const ENABLED_FILE = join(HOME, '.berth-control', 'test-ops', 'enabled.json');
const CONFIG_FILE = join(HOME, '.berth-control', '.config.json');
const LOG_FILE = join(HOME, '.berth-control', 'hooks', 'test-guard.log');
/** The shell call bct waits in: bct hands back a run id at 8 min, the call may last 10. */
const CALL_TIMEOUT_MS = 600_000;

// ── detection ──────────────────────────────────────────────────────────────

/** Runner invocations, matched against one command segment with its env
 *  assignments and wrappers (time, nice, rtk, …) taken off. */
export const RUNNERS = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)(?::[\w:.-]+)?(?=\s|$)/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:check|typecheck|type-check|lint)(?::[\w:.-]+)?(?=\s|$)/,
  /^bun\s+test(?=\s|$)/,
  /^(?:npx|bunx|pnpx|pnpm\s+(?:exec|dlx)|yarn(?:\s+dlx)?)\s+(?:--?\S+\s+)*(?:vitest|jest|mocha|ava|playwright\s+test|cypress\s+run|svelte-check|tsc\s+.*--noEmit)(?=\s|$)/,
  /^(?:\.\/node_modules\/\.bin\/)?(?:vitest|jest|mocha|ava|svelte-check)(?=\s|$)/,
  /^(?:playwright|npx\s+playwright)\s+test(?=\s|$)/,
  /^tsc\s+.*--noEmit/,
  /^(?:pytest|py\.test|tox|nox|rspec|phpunit|ctest)(?=\s|$)/,
  /^python3?\s+-m\s+(?:pytest|unittest)(?=\s|$)/,
  /^(?:uv|poetry|pipenv|hatch)\s+run\s+(?:pytest|python3?\s+-m\s+pytest)(?=\s|$)/,
  /^cargo\s+(?:test|nextest|t)(?=\s|$)/,
  /^go\s+test(?=\s|$)/,
  /^deno\s+test(?=\s|$)/,
  /^node\s+(?:--\S+\s+)*--test(?=\s|$)/,
  /^node\s+(?:--\S+\s+)*(?:\S*\/)?tools\/parity\/[\w.-]+\.mjs(?=\s|$)/,
  /^node\s+(?:--\S+\s+)*\S+\.(?:test|spec)\.[mc]?[jt]s(?=\s|$)/,
  /^(?:\.\/)?gradlew?\s+(?:test|check)(?=\s|$)/,
  /^mvn\s+(?:test|verify)(?=\s|$)/,
  /^(?:dotnet|swift|mix)\s+test(?=\s|$)/,
  /^make\s+(?:test|check)(?=\s|$)/,
  /^bundle\s+exec\s+(?:rspec|rake\s+test)(?=\s|$)/,
  /^zig\s+build\s+test(?=\s|$)/
];
/** Not a run: help, listings, watchers (a watcher never ends). */
const NOT_A_RUN = /(?:^|\s)(?:--help|-h|--version|-V|--list|--listTests|--list-tests|--collect-only|--co|--watch|-w|--watchAll|--ui)(?=\s|$)/;

/** Split a command line into segments on && || ; | and newlines, outside quotes. @param {string} cmd */
export function segments(cmd) {
  const out = [];
  let cur = '', q = '', i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (q) {
      if (c === '\\' && q === '"') { cur += c + (cmd[i + 1] ?? ''); i += 2; continue; }
      if (c === q) q = '';
      cur += c; i++; continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; i++; continue; }
    if (c === '\\') { cur += c + (cmd[i + 1] ?? ''); i += 2; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i += 2; continue; }
    if (c === ';' || c === '|' || c === '\n' || c === '&') { out.push(cur); cur = ''; i++; continue; }
    cur += c; i++;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** A segment with what does not change what runs taken off. @param {string} seg */
export function core(seg) {
  let s = seg.replace(/^[({]\s*/, '').replace(/\s*[)}]$/, '');
  for (let k = 0; k < 8; k++) {
    const before = s;
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/, '');
    s = s.replace(/^(?:time|command|exec|nice(?:\s+-n\s*-?\d+)?|nohup|rtk|env)\s+/, '');
    s = s.replace(/^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+/, '');
    if (s === before) break;
  }
  return s.trim();
}

/** Is this command line (or a part of it) a test run? @param {string} cmd */
export function isTestCommand(cmd) {
  return segments(cmd).some((seg) => {
    const c = core(seg);
    return RUNNERS.some((re) => re.test(c)) && !NOT_A_RUN.test(c);
  });
}

/** One segment, a runner, nothing after it but flags (or ./...): "run the tests". @param {string} cmd */
export function isBareRun(cmd) {
  const segs = segments(cmd);
  if (segs.length !== 1) return false;
  const c = core(segs[0]);
  const re = RUNNERS.find((r) => r.test(c));
  if (!re || NOT_A_RUN.test(c)) return false;
  // A named test file is a targeted run, not "the tests".
  if (/\.(?:test|spec)\.[mc]?[jt]s(?=\s|$)/.test(c) || /tools\/parity\/(?!run\.mjs)/.test(c)) return false;
  const rest = c.replace(re, '').trim().split(/\s+/).filter(Boolean);
  return rest.every((t) => t.startsWith('-') || t === './...' || t === '--');
}

/** Quote for bash. @param {string} s */
export const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * What to run instead, or null to leave it.
 * @param {string} cmd
 * @param {string} cwd
 * @param {{projects?: Array<{root:string, suites?:Array<{id:string, cmd:string}>, delegate?:string|null}>}|null} enabled
 * @param {{bypass_until?: string|number}|null} config
 * @returns {{command:string, why:string}|null}
 */
export function decide(cmd, cwd, enabled, config) {
  const trimmed = String(cmd ?? '').trim();
  if (!trimmed) return null;
  if (/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*bct(?:\s|$)/.test(trimmed)) return null; // already bct
  if (/(?:^|\s)BCT_BYPASS=1(?:\s|$)/.test(trimmed)) {
    const until = config?.bypass_until ? new Date(config.bypass_until).getTime() : 0;
    if (until > Date.now()) return null;
  }
  if (!isTestCommand(trimmed)) return null;
  let real = cwd;
  try { real = realpathSync(cwd); } catch { /* keep */ }
  const project = (enabled?.projects ?? [])
    .filter((p) => real === p.root || real.startsWith(p.root.endsWith('/') ? p.root : p.root + '/'))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (project && real === project.root) {
    const suite = (project.suites ?? []).find((s) => s.cmd.trim() === trimmed);
    if (suite) return { command: `bct run --project "$PWD" --suite ${suite.id} -- ${shq(trimmed)}`, why: `enabled project, suite ${suite.id}` };
    if (isBareRun(trimmed) || (project.delegate && project.delegate.trim() === trimmed)) {
      return { command: `bct run --project "$PWD" --changed -- ${shq(trimmed)}`, why: 'enabled project, the tests a change needs' };
    }
  }
  return { command: `bct exec -- ${shq(trimmed)}`, why: project ? 'enabled project, a targeted command: capture mode' : 'capture mode' };
}

// ── the hook ───────────────────────────────────────────────────────────────

/** @param {string} p */
function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }

/** @param {string} line */
function log(line) {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    try { if (statSync(LOG_FILE).size > 5 << 20) { const keep = readFileSync(LOG_FILE, 'utf8').slice(-(1 << 20)); writeFileSync(LOG_FILE, keep); } } catch { /* first line */ }
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch { /* the log must never stop a command */ }
}

/** Hand the untouched input to the folded-in hook and relay what it says. @param {string} input @param {string|null} chain */
function relay(input, chain) {
  if (!chain) process.exit(0);
  const p = spawn('/bin/sh', ['-c', chain], { stdio: ['pipe', 'inherit', 'inherit'] });
  p.on('error', () => process.exit(0));
  p.on('close', (code) => process.exit(code === 2 ? 2 : 0));
  p.stdin.on('error', () => { /* it did not read */ });
  p.stdin.end(input);
}

async function main() {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf('--chain');
  const chain = ci >= 0 ? argv[ci + 1] ?? null : null;
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let ev;
  try { ev = JSON.parse(input); } catch { return relay(input, chain); }
  try {
    if (ev?.tool_name !== 'Bash' || typeof ev?.tool_input?.command !== 'string') return relay(input, chain);
    const cmd = ev.tool_input.command;
    const d = decide(cmd, ev.cwd || process.cwd(), readJson(ENABLED_FILE), readJson(CONFIG_FILE));
    if (!d) {
      if (/^\s*(?:[A-Za-z_]\w*=\S*\s+)*bct(?:\s|$)/.test(cmd)) process.exit(0); // RTK passes bct through; skip the spawn
      return relay(input, chain);
    }
    const timeout = Math.max(Number(ev.tool_input.timeout) || 0, CALL_TIMEOUT_MS);
    const out = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...ev.tool_input, command: d.command, timeout: Math.min(timeout, CALL_TIMEOUT_MS) },
        additionalContext: 'Test Ops: this test command ran through bct; its full output is in a log. Read the summary; dig in with bct failures <run> or bct log <run> --grep <re>, never by re-running the suite.'
      }
    };
    log(`${ev.session_id ?? '-'}${ev.agent_id ? ' agent=' + ev.agent_id : ''} ${ev.cwd ?? '-'} [${d.why}] ${JSON.stringify(cmd).slice(0, 300)} → ${JSON.stringify(d.command).slice(0, 300)}`);
    process.stdout.write(JSON.stringify(out), () => process.exit(0));
  } catch (e) {
    log(`error, left the command alone: ${/** @type {Error} */ (e).message}`);
    return relay(input, chain);
  }
}

// Imported by the smoke test: only the functions. Run as a hook: main().
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('test-guard.mjs')) {
  setTimeout(() => process.exit(0), 5000).unref(); // a slow disk must not hold the call
  main().catch(() => process.exit(0));
}
