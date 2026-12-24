#!/usr/bin/env node
// bct as an MCP server (docs/test-ops-spec.md §9, P4): the same run and four
// reads, for agents without a shell. Stdio transport, newline-delimited
// JSON-RPC 2.0, no dependencies.
//
//   claude mcp add --scope user bct -- node <berth-control>/tools/test-ops/mcp.mjs
//
// Every tool runs bct itself (tools/bct.mjs), so the caps, the exit codes and
// the bytes counted against the agent are exactly the CLI's. There is no
// capture-mode tool on purpose: it would hand a shell-less agent a way to run
// any command.

import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const BCT = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '..', 'bct.mjs');
const EXIT_WORD = { 0: 'green', 1: 'red', 2: 'error', 3: 'nothing to run', 4: 'still running' };

const TOOLS = [
  {
    name: 'tests_run',
    description: 'Run the tests a change needs, in berth-control (outside your context), and return a capped summary: a header, one line per suite, at most 5 failure excerpts. Never run test suites any other way.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Absolute path of the project (default: the directory this server runs in).' },
        mode: { type: 'string', enum: ['changed', 'range', 'base', 'suites', 'all'], description: 'changed (default): the working tree and unpushed commits. all: ask the operator first.' },
        range: { type: 'string', description: 'a..b, for mode range.' },
        base: { type: 'string', description: 'A ref, for mode base.' },
        suites: { type: 'array', items: { type: 'string' }, description: 'Suite ids, for mode suites (e.g. the ones that failed).' },
        wait_s: { type: 'number', description: 'Seconds to wait before returning "still running" (default 240, at most 480).' }
      }
    }
  },
  {
    name: 'tests_wait',
    description: 'The summary of a run once it is done (waits up to wait_s). Use after "still running".',
    inputSchema: { type: 'object', required: ['run'], properties: { run: { type: 'string' }, wait_s: { type: 'number' } } }
  },
  {
    name: 'tests_status',
    description: 'One line per recent test run.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, n: { type: 'number' } } }
  },
  {
    name: 'tests_failures',
    description: 'At most 5 failure excerpts of a run, 300 characters each.',
    inputSchema: { type: 'object', required: ['run'], properties: { run: { type: 'string' }, max: { type: 'number' } } }
  },
  {
    name: 'tests_log',
    description: "Lines of a suite's log that match a regular expression, at most 40. A whole log is never returned.",
    inputSchema: { type: 'object', required: ['run', 'grep'], properties: { run: { type: 'string' }, suite: { type: 'string' }, grep: { type: 'string' }, max: { type: 'number' } } }
  }
];

/** @param {string[]} args @param {string} cwd */
function bct(args, cwd) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [BCT, ...args], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => res({ code: code ?? 2, out: out.trim() }));
    p.on('error', (e) => res({ code: 2, out: `bct could not start: ${e.message}` }));
  });
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v, d, max) => Math.min(max, Math.max(1, Number.isFinite(Number(v)) ? Number(v) : d));

/** @param {string} name @param {Record<string, unknown>} a */
async function call(name, a) {
  const cwd = resolve(str(a.project) ?? process.cwd());
  let args;
  if (name === 'tests_run') {
    const mode = str(a.mode) ?? 'changed';
    args = ['run', '--project', cwd, '--max-wait', String(num(a.wait_s, 240, 480))];
    if (mode === 'range') args.push('--range', str(a.range) ?? '');
    else if (mode === 'base') args.push('--base', str(a.base) ?? '');
    else if (mode === 'all') args.push('--all');
    else if (mode === 'suites') for (const s of Array.isArray(a.suites) ? a.suites : []) args.push('--suite', String(s));
    else args.push('--changed');
  } else if (name === 'tests_wait') args = ['wait', String(a.run ?? ''), '--max-wait', String(num(a.wait_s, 240, 480))];
  else if (name === 'tests_status') args = ['status', '-n', String(num(a.n, 5, 20)), ...(str(a.project) ? ['--project', cwd] : [])];
  else if (name === 'tests_failures') args = ['failures', String(a.run ?? ''), '--max', String(num(a.max, 5, 5))];
  else if (name === 'tests_log') args = ['log', String(a.run ?? ''), ...(str(a.suite) ? [String(a.suite)] : []), '--grep', String(a.grep ?? ''), '--max', String(num(a.max, 40, 40))];
  else return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
  const r = await bct(args, cwd);
  const tail = name === 'tests_run' || name === 'tests_wait' ? `\n(exit ${r.code}: ${EXIT_WORD[r.code] ?? r.code})` : '';
  return { content: [{ type: 'text', text: r.out + tail }], isError: r.code === 2 };
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let m;
  try { m = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const reply = (result) => m.id !== undefined && send({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code, message) => m.id !== undefined && send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  try {
    if (m.method === 'initialize') {
      reply({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'bct', version: '1.0.0' }, instructions: 'Tests run in berth-control, outside your context. Use tests_run, then tests_failures / tests_log to dig in; never run suites another way.' });
    } else if (m.method === 'ping') reply({});
    else if (m.method === 'tools/list') reply({ tools: TOOLS });
    else if (m.method === 'tools/call') reply(await call(String(m.params?.name ?? ''), m.params?.arguments ?? {}));
    else if (typeof m.method === 'string' && m.method.startsWith('notifications/')) { /* nothing to answer */ }
    else fail(-32601, `method not found: ${m.method}`);
  } catch (e) {
    fail(-32603, e.message ?? String(e));
  }
});
rl.on('close', () => process.exit(0));
