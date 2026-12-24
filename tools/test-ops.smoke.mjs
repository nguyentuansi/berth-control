#!/usr/bin/env node
// tools/test-ops.smoke.mjs — the Test Ops smoke test (docs/test-ops-spec.md §14:
// "this repo has no test suite: bun run check, plus a smoke script that runs
// against a demo project in a temp dir").
//
//   node tools/test-ops.smoke.mjs
//       capture mode (bct exec, no server) and the hook's decisions
//   node tools/test-ops.smoke.mjs --url http://127.0.0.1:5204 --home <that instance's HOME>
//       + the engine, against a running berth-control (a test instance: see
//         CLAUDE.md "To put a new build live"). It registers and confirms a
//         demo project there, as the operator.
//
// Prints one line per check; exit 0 when all pass.

import { spawnSync, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from './test-ops/test-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BCT = join(HERE, 'bct.mjs');
const HOOK = join(HERE, 'test-ops/test-guard.mjs');
const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
const URL_ = arg('--url');
const HOME_ = arg('--home');
const tmp = mkdtempSync(join(tmpdir(), 'bct-smoke-'));
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? '  — ' + String(detail).replace(/\s+/g, ' ').slice(0, 300) : ''}`);
};
/** Run bct; returns {code, out}. */
function bct(args, { cwd = tmp, env = {}, timeout = 120_000 } = {}) {
  const r = spawnSync(process.execPath, [BCT, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const lines = (s) => s.trim().split('\n').length;

// ── A. capture mode, no server ─────────────────────────────────────────────
{
  const home = join(tmp, 'home-a');
  mkdirSync(home, { recursive: true });
  const env = { HOME: home, BCT_URL: 'http://127.0.0.1:1' };
  const big = bct(['exec', '--', 'for i in $(seq 1 5000); do echo "line $i of noise"; done; echo "FAIL thing broke at src/a.test.js:12"; echo "3 passed, 1 failed"; exit 1'], { env });
  check('exec: a red 5,000-line command exits 1', big.code === 1, big.out);
  check('exec: what the agent reads is ≤ 2,000 chars and ≤ 20 lines', big.out.length <= 2000 && lines(big.out) <= 20, `${big.out.length} chars, ${lines(big.out)} lines`);
  const id = big.out.match(/bct exec (e-\S+)/)?.[1];
  const logFile = id && join(home, '.berth-control/test-logs/exec', id, 'out.log');
  check('exec: the whole output is on disk', !!logFile && existsSync(logFile) && readFileSync(logFile, 'utf8').split('\n').length > 5000);
  check('exec: the failure line is in the summary', /✗ .*thing broke/.test(big.out), big.out);
  const rec = id && JSON.parse(readFileSync(join(home, '.berth-control/test-logs/exec', id, 'record.json'), 'utf8'));
  check('exec: the command ran under the governor', rec?.governed === true);
  const green = bct(['exec', '--', 'echo all good'], { env });
  check('exec: green exits 0', green.code === 0 && /exit 0/.test(green.out), green.out);
  const slow = bct(['exec', '--max-wait', '2', '--', 'sleep 4; echo late'], { env });
  check('exec: past the wait it says "still running" and exits 4', slow.code === 4 && /still running: bct wait e-/.test(slow.out), slow.out);
  const sid = slow.out.match(/bct wait (e-\S+)/)?.[1];
  const waited = bct(['wait', sid ?? 'none'], { env });
  check('exec: bct wait reads it once done', waited.code === 0 && /last: late/.test(waited.out), waited.out);
  const grep = bct(['log', id ?? 'none', '--grep', 'noise'], { env });
  check('exec: bct log --grep returns ≤ 40 lines (+1 "more")', grep.code === 0 && lines(grep.out) <= 41 && /more matches/.test(grep.out), `${lines(grep.out)} lines`);
  const noGrep = bct(['log', id ?? 'none'], { env });
  check('exec: bct log without --grep is refused', noGrep.code === 2, noGrep.out);
  const st = bct(['status'], { env });
  check('exec: bct status works with berth-control down', st.code === 0 && st.out.includes(id ?? '?'), st.out);
}

// ── B. the hook ────────────────────────────────────────────────────────────
{
  const en = { projects: [{ root: '/x/proj', suites: [{ id: 'unit', cmd: 'bun test' }], delegate: null }] };
  const cases = [
    ['npm test', '/tmp', /^bct exec -- 'npm test'$/],
    ['pytest -q', '/tmp', /^bct exec -- /],
    ['cargo test', '/tmp', /^bct exec -- /],
    ['node tools/parity/x.test.mjs', '/tmp', /^bct exec -- /],
    ['cd a && npm test | tail', '/tmp', /^bct exec -- 'cd a && npm test \| tail'$/],
    ['bun test', '/x/proj', /^bct run --project "\$PWD" --suite unit -- /],
    ['npm test', '/x/proj', /^bct run --project "\$PWD" --changed -- /],
    ['bun test src/a.test.ts', '/x/proj', /^bct exec -- /],
    ['git status', '/tmp', null], ['npm install', '/tmp', null], ['bct run --changed', '/tmp', null], ['vitest --watch', '/tmp', null], ["echo 'npm test'", '/tmp', null]
  ];
  let ok = 0;
  const bad = [];
  for (const [cmd, cwd, want] of cases) {
    const d = decide(cmd, cwd, en, null);
    const good = want === null ? d === null : !!d && want.test(d.command);
    if (good) ok++; else bad.push(`${cmd} → ${d?.command ?? 'null'}`);
  }
  check(`hook: ${cases.length} decisions as specified`, ok === cases.length, bad.join(' | '));
  const home = join(tmp, 'home-b');
  mkdirSync(home, { recursive: true });
  const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 10_000 });
  const r1 = run(JSON.stringify({ session_id: 's', cwd: tmp, tool_name: 'Bash', tool_input: { command: 'npm test', description: 'run tests' } }));
  let j = null;
  try { j = JSON.parse(r1.stdout); } catch { /* */ }
  check('hook: a test command comes back rewritten, other fields kept', r1.status === 0 && j?.hookSpecificOutput?.updatedInput?.command === "bct exec -- 'npm test'" && j.hookSpecificOutput.updatedInput.description === 'run tests', r1.stdout + r1.stderr);
  const r2 = run(JSON.stringify({ session_id: 's', cwd: tmp, tool_name: 'Bash', tool_input: { command: 'ls -la' } }));
  check('hook: anything else passes untouched (no output, exit 0)', r2.status === 0 && r2.stdout === '', r2.stdout);
  const r3 = run('not json');
  check('hook: garbage in → fail-open (exit 0)', r3.status === 0 && r3.stdout === '');
  check('hook: the rewrite is logged', existsSync(join(home, '.berth-control/hooks/test-guard.log')));
}

// ── C. the engine ──────────────────────────────────────────────────────────
if (URL_ && HOME_) {
  const env = { HOME: HOME_, BCT_URL: URL_, BCT_SESSION: 'smoke-session' };
  const op = async (method, path, body) => {
    const res = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const proj = join(tmp, 'demo');
  mkdirSync(join(proj, 'src'), { recursive: true });
  mkdirSync(join(proj, 'test'), { recursive: true });
  mkdirSync(join(proj, '.claude'), { recursive: true });
  writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }, null, 2));
  writeFileSync(join(proj, 'src/value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(proj, 'test/value.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { value } from '../src/value.mjs';\ntest('value is one', () => assert.strictEqual(value, 1));\n");
  const flakyMark = join(tmp, 'flaky-mark');
  writeFileSync(join(proj, '.claude/tests.json'), JSON.stringify({
    version: 1, workspace: 'worktree', concurrency: 2,
    suites: [
      { id: 'unit', cmd: 'node --test', globs: ['src/**', 'test/**'] },
      { id: 'lint', cmd: 'echo "lint: 0 problems"', globs: ['src/**'], parallelSafe: true },
      { id: 'slow', cmd: 'sleep 6; echo "1 passed, 0 failed"', globs: ['slow/**'], timeoutMin: 1 },
      { id: 'flaky', cmd: `if [ -f ${flakyMark} ]; then echo "1 passed, 0 failed"; else touch ${flakyMark}; echo "FAIL first try"; exit 1; fi`, globs: ['flaky/**'], retry: 1 },
      { id: 'pricey', cmd: 'echo "would spend money"', globs: ['pricey/**'], cost: 'spends' }
    ],
    select: { default: 'changed', fullOn: ['package.json'] }
  }, null, 2));
  const git = (...a) => execFileSync('git', ['-C', proj, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 's', GIT_AUTHOR_EMAIL: 's@x', GIT_COMMITTER_NAME: 's', GIT_COMMITTER_EMAIL: 's@x' } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'demo');

  const pre = bct(['run', '--changed'], { cwd: proj, env });
  check('engine: before berth-control knows the project, bct run exits 2 "project not enabled"', pre.code === 2 && /project not enabled/.test(pre.out), pre.out);
  const add = await op('POST', '/api/tests/projects', { path: proj });
  check('engine: the operator adds the project by path', add.status === 200 && add.data.id, JSON.stringify(add.data));
  const pid = add.data.id;
  const notYet = bct(['run', '--changed'], { cwd: proj, env });
  check('engine: discovered, not confirmed → refused', notYet.code === 2 && /project not enabled/.test(notYet.out), notYet.out);
  const conf = await op('POST', `/api/tests/projects/${pid}/confirm`);
  check('engine: the operator confirms → enabled', conf.status === 200, JSON.stringify(conf.data));
  const tokenRes = await fetch(URL_ + `/api/tests/projects/${pid}/confirm`, { method: 'POST', headers: { authorization: 'Bearer ' + readFileSync(join(HOME_, '.berth-control/bct-token'), 'utf8').trim() } });
  check('engine: an agent (bct token) cannot confirm', tokenRes.status === 403);
  const enabled = JSON.parse(readFileSync(join(HOME_, '.berth-control/test-ops/enabled.json'), 'utf8'));
  check('engine: the hook\'s file lists the project', enabled.projects.some((p) => p.id === pid));

  const clean = bct(['run', '--changed'], { cwd: proj, env });
  check('engine: a clean tree → exit 3 "no suite touches this change"', clean.code === 3 && /no suite touches/.test(clean.out), clean.out);

  // An uncommitted change that HEAD does not have: red only if the worktree is the snapshot.
  writeFileSync(join(proj, 'src/value.mjs'), 'export const value = 2;\n');
  const red = bct(['run', '--changed'], { cwd: proj, env, timeout: 300_000 });
  // HEAD says 1 and its test passes; only the snapshot of the working tree (2) fails, on the assertion.
  check('engine: the run tests the working tree, not HEAD (uncommitted change → red on the assertion)', red.code === 1 && /value is one|strictly equal|2 !== 1/i.test(red.out), red.out);
  check('engine: a red summary is ≤ 20 lines, ≤ 2,000 chars, ≤ 5 failure excerpts', lines(red.out) <= 20 && red.out.length <= 2000 && (red.out.match(/^✗/gm) ?? []).length <= 5 && (red.out.match(/^✗/gm) ?? []).length >= 1, red.out);
  check('engine: --changed picked unit and lint (their globs), not slow/flaky/pricey', /FAIL unit/.test(red.out) && /PASS lint/.test(red.out) && !/slow|flaky|pricey/.test(red.out), red.out);
  const runId = red.out.match(/^bct #(\d+)/)?.[1];
  const fl = bct(['failures', runId ?? '0'], { env });
  check('engine: bct failures → ≤ 5 lines', fl.code === 0 && lines(fl.out) <= 6 && /✗/.test(fl.out), fl.out);
  const lg = bct(['log', runId ?? '0', 'unit', '--grep', 'not ok|fail'], { env });
  check('engine: bct log <run> <suite> --grep → ≤ 40 lines', lg.code === 0 && lines(lg.out) <= 41 && /\d+: /.test(lg.out), lg.out);

  writeFileSync(join(proj, 'test/value.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { value } from '../src/value.mjs';\ntest('value is two', () => assert.strictEqual(value, 2));\n");
  const green = bct(['run', '--changed'], { cwd: proj, env, timeout: 300_000 });
  check('engine: fixed → green, exit 0', green.code === 0 && /PASS unit/.test(green.out), green.out);
  check('engine: a green run is one line per suite plus a header', lines(green.out) === 3, green.out);
  const greenId = green.out.match(/^bct #(\d+)/)?.[1];
  const view = await op('GET', `/api/tests/runs/${greenId}?format=json`);
  check('engine: bytes_returned_to_agent for the green run ≤ 600', view.data.run?.bytes_returned_to_agent > 0 && view.data.run.bytes_returned_to_agent <= 600, `${view.data.run?.bytes_returned_to_agent} bytes`);

  const fk = bct(['run', '--suite', 'flaky'], { cwd: proj, env, timeout: 300_000 });
  check('engine: a retry: 1 suite that fails once is green and marked flaky', fk.code === 0 && /flaky: passed on retry/.test(fk.out), fk.out);

  const pr = bct(['run', '--suite', 'pricey'], { cwd: proj, env });
  check('engine: a spends suite waits for the operator (exit 2)', pr.code === 2 && /approval/.test(pr.out), pr.out);
  const ap = bct(['approve', '1'], { env });
  check('engine: bct approve is refused', ap.code === 2 && /refused/.test(ap.out), ap.out);
  const prId = (pr.out.match(/#(\d+)/) ?? [])[1];
  const apTok = await fetch(URL_ + `/api/tests/runs/${prId}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + readFileSync(join(HOME_, '.berth-control/bct-token'), 'utf8').trim() } });
  check('engine: approving with the bct token is refused (403)', apTok.status === 403);
  await new Promise((r) => setTimeout(r, 2500));
  const stillQ = await op('GET', `/api/tests/runs/${prId}?format=json`);
  check('engine: unapproved, it does not run', stillQ.data.status === 'queued', stillQ.data.status);
  const apOk = await op('POST', `/api/tests/runs/${prId}/approve`);
  const afterAp = bct(['wait', prId ?? '0'], { env, timeout: 120_000 });
  check('engine: approved by the operator → it runs', apOk.status === 200 && afterAp.code === 0, afterAp.out);

  const slow = bct(['run', '--suite', 'slow'], { cwd: proj, env: { ...env, BCT_MAX_WAIT_S: '2' }, timeout: 60_000 });
  check('engine: past the wait → "still running: bct wait <run>", exit 4', slow.code === 4 && /still running: bct wait \d+/.test(slow.out), slow.out);
  const slowId = slow.out.match(/bct wait (\d+)/)?.[1];
  const slowDone = bct(['wait', slowId ?? '0'], { env, timeout: 120_000 });
  check('engine: bct wait reads it once done', slowDone.code === 0 && /PASS slow/.test(slowDone.out), slowDone.out);

  const asy = bct(['run', '--suite', 'slow', '--async'], { cwd: proj, env });
  const asyId = asy.out.trim();
  const cancel = bct(['cancel', asyId], { env });
  const cancelled = bct(['wait', asyId], { env, timeout: 60_000 });
  check('engine: --async prints the id; bct cancel stops it', /^\d+$/.test(asyId) && cancel.code === 0 && /CANCELLED/.test(cancelled.out), asy.out + ' | ' + cancel.out + ' | ' + cancelled.out);

  const ex = bct(['exec', '--', 'echo captured'], { cwd: proj, env });
  const exId = ex.out.match(/bct exec (e-\S+)/)?.[1];
  await new Promise((r) => setTimeout(r, 1500));
  const st = bct(['status', '-n', '10'], { env });
  check('engine: a capture-mode record is imported as a run', !!exId && st.out.includes(exId), st.out);

  const wtLeft = existsSync(join(HOME_, '.berth-control/test-worktrees')) ? readdirSync(join(HOME_, '.berth-control/test-worktrees')) : [];
  check('engine: no worktree is left behind', wtLeft.length === 0, wtLeft.join(','));
  const wts = git('worktree', 'list');
  check('engine: the demo repo has no extra worktree registered', wts.trim().split('\n').length === 1, wts);
  const status = git('status', '--porcelain');
  check('engine: the demo repo is untouched by the runs (only our own edits)', status.split('\n').map((l) => l.trim()).filter(Boolean).sort().join(',') === 'M src/value.mjs,M test/value.test.mjs', status);

  // ── D. P5 impact maps; P4 triggers, the CI bridge, MCP ───────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const env2 = (dir) => ({ ...process.env, GIT_AUTHOR_NAME: 's', GIT_AUTHOR_EMAIL: 's@x', GIT_COMMITTER_NAME: 's', GIT_COMMITTER_EMAIL: 's@x' });
  const gitIn = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: env2(dir) });
  const runsJson = async () => (await op('GET', '/api/tests/runs?format=json&limit=80')).data.runs ?? [];
  const runJson = async (id) => (await op('GET', `/api/tests/runs/${id}?format=json`)).data;
  /** A git project with files, a .claude/tests.json and an origin, added and confirmed. */
  const project = async (name, files, cfg, remote) => {
    const dir = join(tmp, name);
    for (const [f, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), body); }
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude/tests.json'), JSON.stringify(cfg, null, 2));
    gitIn(tmp, 'init', '-q', '-b', 'main', dir);
    gitIn(dir, 'remote', 'add', 'origin', remote);
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'init');
    const a = await op('POST', '/api/tests/projects', { path: dir });
    const c = await op('POST', `/api/tests/projects/${a.data.id}/confirm`);
    return { dir, id: a.data.id, ok: a.status === 200 && c.status === 200 };
  };
  const t = (name, n) => `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { ${name} } from '../src/${name}.mjs';\ntest('${name}', () => assert.strictEqual(${name}, ${n}));\n`;
  const imp = await project('impact-demo', {
    'package.json': '{"type":"module"}',
    'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export const b = 2;\n', 'src/unused.mjs': 'export const u = 3;\n',
    'test/a.test.mjs': t('a', 1), 'test/b.test.mjs': t('b', 2)
  }, { version: 1, suites: [
    { id: 'a', cmd: 'node --test test/a.test.mjs', globs: ['src/**', 'test/**'] },
    { id: 'b', cmd: 'node --test test/b.test.mjs', globs: ['src/**', 'test/**'] },
    { id: 'slowci', cmd: 'sleep 8; echo "1 passed, 0 failed"', globs: ['slowci/**'] }
  ] }, 'https://example.invalid/owner/impact-demo.git');
  check('P5: a two-suite project is added and confirmed', imp.ok);
  writeFileSync(join(imp.dir, 'src/a.mjs'), 'export const a = 1; // touched\n');
  const noMap = bct(['run', '--changed'], { cwd: imp.dir, env, timeout: 300_000 });
  check('P5: with no impact map, a change to src/a.mjs picks both suites by their globs', noMap.code === 0 && /PASS a/.test(noMap.out) && /PASS b/.test(noMap.out), noMap.out);
  const build = await op('POST', `/api/tests/projects/${imp.id}/impact`);
  const built = bct(['wait', String(build.data.id ?? 0)], { env, timeout: 300_000 });
  check('P5: "Build impact map" runs every suite with coverage on', build.status === 200 && built.code === 0 && /impact map/.test(built.out), JSON.stringify(build.data) + ' ' + built.out);
  const ist = (await op('GET', `/api/tests/projects/${imp.id}/impact`)).data;
  const sa = ist.suites?.find((s) => s.id === 'a'), sb = ist.suites?.find((s) => s.id === 'b'), sc = ist.suites?.find((s) => s.id === 'slowci');
  check('P5: each Node suite has a map (its test and the module it imports)', sa?.files === 2 && sb?.files === 2, JSON.stringify(ist.suites));
  check('P5: a suite that runs no Node gets a note, not a map', sc && sc.files === null && /no V8 coverage/.test(sc.note ?? ''), JSON.stringify(sc));
  check('P5: untested files are reported (src/unused.mjs runs in no suite)', ist.untested?.includes('src/unused.mjs') && !ist.untested.includes('src/a.mjs') && ist.untestedCount === 1, JSON.stringify({ u: ist.untested, n: ist.untestedCount, code: ist.codeFiles }));
  const withMap = bct(['run', '--changed'], { cwd: imp.dir, env, timeout: 300_000 });
  check('P5: with the map, the same change picks only the suite that executes src/a.mjs', withMap.code === 0 && /PASS a/.test(withMap.out) && !/ b /.test(withMap.out) && !/PASS b/.test(withMap.out), withMap.out);
  const wmId = withMap.out.match(/^bct #(\d+)/)?.[1];
  const wm = await runJson(wmId);
  check('P5: the run says why the suite was picked', /executes src\/a\.mjs/.test(wm.run?.selection_json ?? ''), wm.run?.selection_json);
  writeFileSync(join(imp.dir, 'src/new.mjs'), 'export const n = 0;\n');
  const newFile = bct(['run', '--changed'], { cwd: imp.dir, env, timeout: 300_000 });
  check('P5: a file no map knows falls back to every suite\'s globs', newFile.code === 0 && /PASS a/.test(newFile.out) && /PASS b/.test(newFile.out), newFile.out);
  rmSync(join(imp.dir, 'src/new.mjs'));
  gitIn(imp.dir, 'checkout', '--', 'src/a.mjs');
  const cfgPath = join(imp.dir, '.claude/tests.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.suites[0].cmd = 'node --test --test-reporter=spec test/a.test.mjs';
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const refusedCmd = bct(['run', '--suite', 'a'], { cwd: imp.dir, env });
  check('P5: a changed suite command is refused until confirmed again', refusedCmd.code === 2 && /confirm them again/.test(refusedCmd.out), refusedCmd.out);
  const reconf = await op('POST', `/api/tests/projects/${imp.id}/confirm`);
  const rebuilt = reconf.data.impact_run ? bct(['wait', String(reconf.data.impact_run)], { env, timeout: 300_000 }) : { code: -1, out: 'no impact run' };
  const st2 = (await op('GET', `/api/tests/projects/${imp.id}/impact`)).data;
  check('P5: confirming the new command rebuilds the impact maps', !!reconf.data.impact_run && rebuilt.code === 0 && st2.suites?.find((s) => s.id === 'a')?.stale === false, JSON.stringify(reconf.data) + ' ' + rebuilt.out);
  gitIn(imp.dir, 'add', '-A');
  gitIn(imp.dir, 'commit', '-q', '-m', 'spec reporter');

  // P4 git trigger: a commit lands → its range runs, picked by the map.
  const trig = await op('PATCH', `/api/tests/projects/${imp.id}`, { trigger_git: true });
  writeFileSync(join(imp.dir, 'src/b.mjs'), 'export const b = 2; // touched\n');
  gitIn(imp.dir, 'commit', '-q', '-am', 'touch b');
  const head = gitIn(imp.dir, 'rev-parse', 'HEAD').trim();
  let gitRun = null;
  for (let i = 0; i < 90 && !gitRun; i++) {
    await sleep(1000);
    gitRun = (await runsJson()).find((r) => r.project_id === imp.id && r.reason === 'git' && ['passed', 'failed', 'error'].includes(r.status)) ?? null;
  }
  check('P4: a new commit runs its range by itself (reason git, within 90 s)', trig.status === 200 && gitRun?.status === 'passed' && gitRun.ref_label.endsWith('..' + head), JSON.stringify(gitRun && { s: gitRun.status, l: gitRun.ref_label }));
  check('P4: …and the map picked only suite b', !!gitRun && JSON.parse(gitRun.suites_json ?? '[]').join(',') === 'b', gitRun?.suites_json);
  await op('PATCH', `/api/tests/projects/${imp.id}`, { trigger_git: false });

  // P4 nightly, started by hand: every enabled project with recent activity.
  const night = await op('POST', '/api/tests/nightly');
  const mine = (await runsJson()).find((r) => (night.data.runs ?? []).includes(r.id) && r.project_id === imp.id);
  const nightDone = mine ? bct(['wait', String(mine.id)], { env, timeout: 300_000 }) : { code: -1, out: 'no nightly run for the project' };
  check('P4: the nightly set runs the active project (all free suites, maps rebuilt)', mine?.reason === 'nightly' && nightDone.code === 0 && /3 suites/.test(nightDone.out), JSON.stringify(night.data) + ' ' + nightDone.out);

  // P4 CI bridge: another checkout of the same remote, in place.
  const clone = join(tmp, 'impact-ci');
  gitIn(tmp, 'clone', '-q', imp.dir, clone);
  gitIn(clone, 'remote', 'set-url', 'origin', 'git@example.invalid:owner/impact-demo.git');
  const summaryFile = join(tmp, 'step-summary.md');
  const ci = bct(['run', '--range', 'HEAD~1..HEAD', '--reason', 'ci'], { cwd: clone, env: { ...env, GITHUB_STEP_SUMMARY: summaryFile }, timeout: 300_000 });
  check('P4: a CI checkout is matched by its remote and tested (exit 0)', ci.code === 0 && /PASS b/.test(ci.out), ci.out);
  const ciRun = await runJson(ci.out.match(/^bct #(\d+)/)?.[1]);
  check('P4: …in that checkout, in place (no worktree, nothing in the project\'s repo)', ciRun.run?.repo_path === realpathSync(clone) && ciRun.run?.reason === 'ci' && !ciRun.run?.snapshot_sha && gitIn(imp.dir, 'worktree', 'list').trim().split('\n').length === 1, JSON.stringify({ repo: ciRun.run?.repo_path, snap: ciRun.run?.snapshot_sha }));
  check('P4: …and the summary is on the job\'s page ($GITHUB_STEP_SUMMARY)', existsSync(summaryFile) && /PASS b/.test(readFileSync(summaryFile, 'utf8')));
  const badVar = bct(['run', '--range', 'HEAD~1..HEAD', '--reason', 'ci', '--var', 'release=$(touch /tmp/x)'], { cwd: clone, env });
  check('P4: a --var value with shell syntax is refused', badVar.code === 2 && /must match/.test(badVar.out), badVar.out);
  const ciCancel = await new Promise((res) => {
    const p = spawn(process.execPath, [BCT, 'run', '--suite', 'slowci', '--reason', 'ci'], { cwd: clone, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    setTimeout(() => p.kill('SIGTERM'), 3000);
    p.on('close', (code) => res({ code, out }));
  });
  const cid = (await runsJson()).find((r) => r.project_id === imp.id && r.ref_label === 'suites slowci')?.id;
  let cstat = null;
  for (let i = 0; i < 30 && cstat !== 'cancelled'; i++) { await sleep(1000); cstat = cid ? (await runJson(cid)).status : null; }
  check('P4: a cancelled CI job cancels its run', /cancelled with the CI job/.test(ciCancel.out) && cstat === 'cancelled', ciCancel.out + ' ' + cstat);

  // A delegate's confirmed ciArgs, filled by --var.
  const del = await project('delegate-demo', {
    'package.json': '{"type":"module"}',
    'tools/parity/run.mjs': "console.log('[run] 1 changed file(s) → 1 gate(s)'); console.log('  PASS  argcheck              0s  args: ' + process.argv.slice(2).join(' '));\n",
    'src/x.mjs': 'export const x = 1;\n'
  }, { version: 1, delegate: { cmd: 'node tools/parity/run.mjs', args: '--range {base}..{head}', ciArgs: '--release {release}' } }, 'https://example.invalid/owner/delegate-demo');
  writeFileSync(join(del.dir, 'src/x.mjs'), 'export const x = 2;\n');
  gitIn(del.dir, 'commit', '-q', '-am', 'x');
  const dclone = join(tmp, 'delegate-ci');
  gitIn(tmp, 'clone', '-q', del.dir, dclone);
  gitIn(dclone, 'remote', 'set-url', 'origin', 'https://example.invalid/owner/delegate-demo.git');
  const dci = bct(['run', '--range', 'HEAD~1..HEAD', '--reason', 'ci', '--var', 'release=r-123'], { cwd: dclone, env, timeout: 120_000 });
  const dRun = await runJson(dci.out.match(/^bct #(\d+)/)?.[1]);
  check('P4: a delegate gets its confirmed ciArgs filled from --var', del.ok && dci.code === 0 && /args: --release r-123 --range/.test(dci.out) && /^--release r-123 --range [0-9a-f]{40}\.\.[0-9a-f]{40}$/.test(dRun.run?.delegate_args ?? ''), dci.out + ' | ' + dRun.run?.delegate_args);
  const dmissing = bct(['run', '--range', 'HEAD~1..HEAD', '--reason', 'ci'], { cwd: dclone, env });
  check('P4: …and is refused without it', dmissing.code === 2 && /\{release\}/.test(dmissing.out), dmissing.out);

  // P4 MCP: the same reads, for agents without a shell.
  const mcp = await new Promise((res) => {
    const p = spawn(process.execPath, [join(HERE, 'test-ops/mcp.mjs')], { env: { ...process.env, ...env }, cwd: imp.dir });
    let buf = '';
    const got = new Map();
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); got.set(m.id, m); if (m.id === 3) { p.kill(); res(got); } } });
    for (const [id, method, params] of [[1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } }], [2, 'tools/list', {}], [3, 'tools/call', { name: 'tests_status', arguments: { n: 3 } }]]) {
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    setTimeout(() => { p.kill(); res(got); }, 20_000);
  });
  const mtools = mcp.get(2)?.result?.tools?.map((x) => x.name) ?? [];
  check('P4: the MCP server lists the run and the four reads', ['tests_run', 'tests_wait', 'tests_status', 'tests_failures', 'tests_log'].every((n) => mtools.includes(n)), mtools.join(','));
  check('P4: …and answers through bct', /#\d+|e-/.test(mcp.get(3)?.result?.content?.[0]?.text ?? ''), JSON.stringify(mcp.get(3)));
}

rmSync(tmp, { recursive: true, force: true });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
