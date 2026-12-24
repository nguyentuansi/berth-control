import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { events, test_failures, test_projects, test_runs, test_suite_runs, test_suites, type TestProject, type TestRun } from '../db/schema.js';
import { effectiveConfig, findProject, locateProject, touchActivity, type TestConfig } from './registry.js';
import { cmdHash, fillTemplate, VAR_NAME, VAR_VALUE } from '../../../../tools/test-ops/lib/config.mjs';
import { changedFiles, revParse, snapshot } from '../../../../tools/test-ops/lib/git.mjs';
import { matchAny } from '../../../../tools/test-ops/lib/glob.mjs';
import { CAPS, byteLength, capLines, clip, failureLine, fmtDuration, formatRunText, redact } from '../../../../tools/test-ops/lib/caps.mjs';

// Test Ops: asking for a run, and reading one (docs/test-ops-spec.md §6, §7, §9).

export const DONE = new Set(['passed', 'failed', 'cancelled', 'error']);
const PRIORITY: Record<string, number> = { agent: 0, ui: 1, git: 2, ci: 3, nightly: 4, impact: 5 };
export const REASONS = Object.keys(PRIORITY);

export type Mode = 'changed' | 'range' | 'base' | 'suites' | 'all';
export interface RunRequest {
  project: string | number;
  mode: Mode;
  range?: string | null;
  base?: string | null;
  suites?: string[];
  reason: string;
  requested_by: string | null;
  /** Values for {name} placeholders in a delegate's argument templates (bct --var). */
  vars?: Record<string, string>;
  /** Collect V8 coverage and rebuild the impact maps (P5). */
  coverage?: boolean;
}

export class RunRefused extends Error {
  constructor(message: string, public status = 409, public fallbackOk = true) {
    super(message);
  }
}

/** Exit code for a finished run: 0 green, 1 red, 2 error. */
export function exitFor(status: string): number {
  return status === 'passed' ? 0 : status === 'failed' ? 1 : 2;
}

function refLabel(r: RunRequest): string {
  const tag = r.coverage ? ' (impact map)' : '';
  if (r.mode === 'range') return `range ${r.range}${tag}`;
  if (r.mode === 'base') return `base ${r.base}${tag}`;
  if (r.mode === 'suites') return `suites ${(r.suites ?? []).join(',')}${tag}`;
  return r.mode + tag;
}

/** The impact maps of a project that are valid for its current commands. */
export function impactMaps(projectId: number, cfg: TestConfig): Map<string, Set<string>> {
  const maps = new Map<string, Set<string>>();
  const rows = db.select().from(test_suites).where(eq(test_suites.project_id, projectId)).all();
  for (const s of cfg.suites) {
    const row = rows.find((r) => r.suite_id === s.id);
    if (!row?.impact_json || row.impact_cmd_hash !== cmdHash(s.cmd)) continue;
    try {
      maps.set(s.id, new Set(JSON.parse(row.impact_json) as string[]));
    } catch {
      /* a broken map is no map */
    }
  }
  return maps;
}

export type CreateResult =
  | { nothing: true; text: string }
  | { nothing: false; id: number; needs_approval: boolean; text: string; superseded: number };

/** Ask for a run. Selection happens here, and the snapshot of the working
 *  tree is taken here, at the moment of asking: what the agent has now, not
 *  what it has when the run leaves the queue. */
export async function createRun(r: RunRequest): Promise<CreateResult> {
  if (!['changed', 'range', 'base', 'suites', 'all'].includes(r.mode)) throw new RunRefused(`unknown mode ${r.mode}`, 400, false);
  if (!REASONS.includes(r.reason)) throw new RunRefused(`reason must be one of ${REASONS.join(', ')}`, 400, false);
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.vars ?? {})) {
    if (!VAR_NAME.test(k) || k === 'base' || k === 'head') throw new RunRefused(`--var name ${JSON.stringify(k)} must match ${VAR_NAME} and not be base or head`, 400, false);
    if (typeof v !== 'string' || !VAR_VALUE.test(v)) throw new RunRefused(`--var ${k} must match ${VAR_VALUE}`, 400, false);
    vars[k] = v;
  }
  const found = await locateProject(r.project);
  if (!found) throw new RunRefused(`project not enabled: ${r.project} is not a project berth-control knows yet; ask the operator to add and confirm it in berth-control`);
  const p = found.project;
  if (p.state !== 'enabled') throw new RunRefused(`project not enabled: ask the operator to confirm its suites in berth-control (${p.name} is ${p.state})`);
  const eff = effectiveConfig(p);
  if (!eff.config) throw new RunRefused(`project ${p.name} has no usable config: ${eff.error}`);
  if (!eff.confirmed) throw new RunRefused(`the suite commands of ${p.name} changed since the operator confirmed them: ask the operator to confirm them again in berth-control`);
  const cfg = eff.config;
  const root = found.repoPath;
  if (!existsSync(root)) throw new RunRefused(`${root} is gone`);
  // A CI job owns its checkout and has it at the commit it tests: the run
  // happens there, in place. Every other run follows the config.
  const inPlace = r.reason === 'ci' || cfg.workspace === 'inplace';
  if (!inPlace && !p.is_git) throw new RunRefused(`${p.name} is not a git repository: a worktree cannot be made; set "workspace": "inplace"`, 409);

  // What changed.
  let changed: { files: string[]; base_sha: string | null; head_sha: string | null } | null = null;
  if (p.is_git && (r.mode === 'changed' || r.mode === 'range' || r.mode === 'base')) {
    try {
      changed = await changedFiles(root, { mode: r.mode, range: r.range ?? null, base: r.base ?? null });
    } catch (e) {
      throw new RunRefused((e as Error).message, 400, false);
    }
  }

  // Which suites, and why.
  let selected: string[] = [];
  const why = new Map<string, string>();
  const pick = (id: string, reason: string) => {
    if (!why.has(id)) why.set(id, reason);
    if (!selected.includes(id)) selected.push(id);
  };
  let delegateArgs: string | null = null;
  const headSha = changed?.head_sha ?? (p.is_git ? await revParse(root, 'HEAD') : null);
  let snapshotSha: string | null = null;
  if (!inPlace) {
    if (r.mode === 'range') snapshotSha = changed!.head_sha;
    else {
      try {
        snapshotSha = (await snapshot(root)).sha;
      } catch (e) {
        throw new RunRefused(`could not snapshot the working tree: ${(e as Error).message}`, 500, true);
      }
    }
  }
  if (cfg.delegate) {
    // The project's runner picks (§6). It sees the range.
    const d = cfg.delegate;
    if (r.mode === 'suites') throw new RunRefused(`${p.name}'s own runner picks its suites: use --changed, --range or --base`, 400, false);
    const values = { ...vars, base: changed?.base_sha ?? headSha, head: changed?.head_sha ?? null };
    try {
      let tpl: string;
      if (r.mode === 'all') tpl = d.argsAll;
      else if (r.mode === 'range') tpl = d.args;
      else if (r.mode === 'base') tpl = d.argsBase ?? d.args.replace('{head}', snapshotSha ?? 'HEAD');
      // changed, in a worktree: the snapshot is a clean checkout, so the runner
      // must be told the range from the base to the snapshot; in place it
      // reads the working tree itself.
      else tpl = inPlace ? d.argsChanged : d.args.replace('{head}', snapshotSha ?? '{head}');
      delegateArgs = [r.reason === 'ci' ? fillTemplate(d.ciArgs, values) : '', fillTemplate(tpl, values)].filter(Boolean).join(' ');
    } catch (e) {
      throw new RunRefused((e as Error).message, 400, false);
    }
    pick('delegate', "the project's own runner picks");
  } else {
    const free = cfg.suites.filter((s) => s.cost === 'free');
    if (r.mode === 'suites') {
      const unknown = (r.suites ?? []).filter((id) => !cfg.suites.some((s) => s.id === id));
      if (unknown.length) throw new RunRefused(`unknown suite ${unknown.join(', ')}; ${p.name} has ${cfg.suites.map((s) => s.id).join(', ')}`, 400, false);
      for (const id of new Set(r.suites)) pick(id, 'asked for by name');
    } else if (r.mode === 'all' || !changed) {
      for (const s of free) pick(s.id, r.mode === 'all' ? 'all suites' : 'not a git repository: all suites');
    } else {
      const full = changed.files.find((f) => matchAny(f, cfg.select.fullOn));
      if (full) for (const s of free) pick(s.id, `${full} changed: the full set`);
      else {
        // An impact map (§6 v2) says which suites executed a file. A file a map
        // knows picks exactly those suites (and the suites with no map, by their
        // globs); a file no map knows (new, or never executed) falls back to
        // every suite's globs.
        const maps = impactMaps(p.id, cfg);
        for (const f of changed.files) {
          const executedBy = free.filter((s) => maps.get(s.id)?.has(f));
          if (executedBy.length) {
            for (const s of executedBy) pick(s.id, `executes ${f}`);
            for (const s of free) if (!maps.has(s.id) && matchAny(f, s.globs)) pick(s.id, `its globs match ${f} (it has no impact map)`);
          } else {
            for (const s of free) if (matchAny(f, s.globs)) pick(s.id, maps.size ? `its globs match ${f}, which no impact map has` : `its globs match ${f}`);
          }
        }
        // Keep the config's order.
        selected = cfg.suites.map((s) => s.id).filter((id) => selected.includes(id));
      }
    }
  }
  if (!selected.length) {
    return { nothing: true, text: `bct · ${p.name} · ${refLabel(r)} · no suite touches this change (${changed?.files.length ?? 0} changed file${changed?.files.length === 1 ? '' : 's'})` };
  }
  const spends = cfg.suites.filter((s) => selected.includes(s.id) && s.cost === 'spends').map((s) => s.id);
  const refSpec = JSON.stringify({ mode: r.mode, range: r.range ?? null, base: r.base ?? null, suites: r.mode === 'suites' ? selected : null, repo: root === p.realpath ? null : root, coverage: !!r.coverage });

  const row = db.transaction((tx) => {
    // A newer run of the same project and ref spec replaces a queued older one (§7).
    const older = tx
      .select({ id: test_runs.id })
      .from(test_runs)
      .where(and(eq(test_runs.project_id, p.id), eq(test_runs.ref_spec, refSpec), eq(test_runs.status, 'queued')))
      .all();
    const ins = tx
      .insert(test_runs)
      .values({
        project_id: p.id,
        ref_spec: refSpec,
        ref_label: refLabel(r),
        head_sha: headSha,
        base_sha: changed?.base_sha ?? null,
        snapshot_sha: snapshotSha,
        reason: r.reason,
        priority: PRIORITY[r.reason] ?? 9,
        requested_by: r.requested_by,
        status: 'queued',
        config_json: JSON.stringify(inPlace && cfg.workspace !== 'inplace' ? { ...cfg, workspace: 'inplace' } : cfg),
        suites_json: JSON.stringify(selected),
        delegate_args: delegateArgs,
        selection_json: JSON.stringify(Object.fromEntries(why)),
        repo_path: root,
        coverage: !!r.coverage && !cfg.delegate,
        changed_count: changed?.files.length ?? null,
        needs_approval: spends.length > 0,
        created_at: new Date()
      })
      .returning()
      .get();
    if (older.length) {
      tx.update(test_runs)
        .set({ status: 'cancelled', finished_at: new Date(), note: `superseded by #${ins.id}` })
        .where(inArray(test_runs.id, older.map((o) => o.id)))
        .run();
    }
    return { run: ins, superseded: older.length };
  });
  if (r.reason === 'agent' || r.reason === 'ui' || r.reason === 'git') touchActivity(p.id);
  const text = spends.length
    ? `bct #${row.run.id} ${p.name} · waits for the operator's approval in berth-control (spends: ${spends.join(', ')}). bct approve is refused: ask the operator.`
    : `bct #${row.run.id} ${p.name} · queued`;
  return { nothing: false, id: row.run.id, needs_approval: spends.length > 0, text, superseded: row.superseded };
}

export interface RunView {
  run: TestRun;
  project: TestProject;
  suites: (typeof test_suite_runs.$inferSelect)[];
  done: boolean;
  exit: number;
  text: string;
}

function failuresOf(runId: number, limit: number) {
  return db
    .select({ suite_id: test_suite_runs.suite_id, name: test_failures.name, file: test_failures.file, line: test_failures.line, message: test_failures.message })
    .from(test_failures)
    .innerJoin(test_suite_runs, eq(test_failures.suite_run_id, test_suite_runs.id))
    .where(eq(test_suite_runs.run_id, runId))
    .orderBy(test_suite_runs.id, test_failures.id)
    .limit(limit)
    .all();
}

/** The queue position of a queued run: runs ahead of it. */
function queuePosition(run: TestRun): number {
  const row = db
    .select({ n: sql<number>`count(*)` })
    .from(test_runs)
    .where(sql`${test_runs.status} = 'queued' AND (${test_runs.priority} < ${run.priority} OR (${test_runs.priority} = ${run.priority} AND ${test_runs.id} < ${run.id}))`)
    .get();
  return row?.n ?? 0;
}

export function viewRun(id: number): RunView | null {
  const run = db.select().from(test_runs).where(eq(test_runs.id, id)).get();
  if (!run) return null;
  const project = db.select().from(test_projects).where(eq(test_projects.id, run.project_id)).get()!;
  const suites = db.select().from(test_suite_runs).where(eq(test_suite_runs.run_id, id)).orderBy(test_suite_runs.id).all();
  const done = DONE.has(run.status);
  let text: string;
  if (done) {
    text =
      run.summary_text ??
      formatRunText(
        { id: run.id, project: project.name, ref_label: run.ref_label, status: run.status, duration_ms: run.finished_at && run.started_at ? run.finished_at.getTime() - run.started_at.getTime() : null, note: run.note },
        suites,
        failuresOf(id, CAPS.failures)
      );
  } else if (run.status === 'queued') {
    text = run.needs_approval && !run.approved_at
      ? `bct #${run.id} ${project.name} · waits for the operator's approval in berth-control`
      : `bct #${run.id} ${project.name} · queued (${queuePosition(run)} ahead)`;
  } else {
    const running = suites.filter((s) => s.status === 'running').map((s) => s.suite_id);
    text = `bct #${run.id} ${project.name} · running${running.length ? ' ' + running.join(', ') : ''} · ${fmtDuration(Date.now() - (run.started_at?.getTime() ?? Date.now()))}`;
  }
  return { run, project, suites, done, exit: done ? exitFor(run.status) : 4, text };
}

/** Wait (at most `seconds`) for a run to finish. */
export async function waitRun(id: number, seconds: number): Promise<RunView | null> {
  const deadline = Date.now() + Math.max(0, Math.min(seconds, 30)) * 1000;
  let v = viewRun(id);
  while (v && !v.done && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    v = viewRun(id);
  }
  return v;
}

/** Count what an agent was sent (§9). */
export function countBytes(runId: number, text: string): void {
  db.update(test_runs)
    .set({ bytes_returned_to_agent: sql`${test_runs.bytes_returned_to_agent} + ${byteLength(text) + 1}` })
    .where(eq(test_runs.id, runId))
    .run();
}

/** ≤ max failure excerpts of ≤ 300 chars. */
export function failuresText(id: number, max: number): string | null {
  const run = db.select().from(test_runs).where(eq(test_runs.id, id)).get();
  if (!run) return null;
  const n = Math.min(CAPS.failures, Math.max(1, max));
  const rows = failuresOf(id, CAPS.storedFailures);
  if (!rows.length) return `#${id} ${run.status}: no failure lines were recorded${DONE.has(run.status) ? '; try bct log ' + id + ' <suite> --grep <re>' : ' yet'}`;
  const lines = rows.slice(0, n).map(failureLine);
  if (rows.length > n) lines.push(`(${rows.length - n} more recorded; the portal lists them, bct log ${id} <suite> --grep <re> finds lines)`);
  return capLines(lines, CAPS.failures + 1);
}

/** The log of one suite of a run, by path, or null. */
export function suiteLogPath(id: number, suite: string): string | null {
  const row = db
    .select({ log_path: test_suite_runs.log_path })
    .from(test_suite_runs)
    .where(and(eq(test_suite_runs.run_id, id), eq(test_suite_runs.suite_id, suite)))
    .orderBy(desc(test_suite_runs.id))
    .get();
  return row?.log_path ?? null;
}

/** Matching lines only (≤ max, ≤ 300 chars each), never a whole log (§9). */
export async function grepLog(path: string, re: RegExp, max: number, label: string): Promise<string> {
  if (!existsSync(path)) return `no log for ${label} (expired after the retention period, or never written)`;
  const shown: string[] = [];
  let total = 0, n = 0;
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    n++;
    if (line.startsWith('[governed:') || !re.test(line)) continue;
    total++;
    if (shown.length < max) shown.push(clip(redact(`${n}: ${line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')}`), CAPS.logLineChars));
  }
  const out = shown.length ? shown : [`no line matches /${re.source}/ in ${label} (${n} lines)`];
  if (total > shown.length) out.push(`(${total - shown.length} more matches: narrow --grep)`);
  return out.join('\n');
}

/** A slice of a log for the portal's viewer (operator only; not capped to 40). */
export async function sliceLog(path: string, offset: number, limit: number, re: RegExp | null): Promise<{ lines: { n: number; text: string }[]; total: number; matched: number }> {
  const lines: { n: number; text: string }[] = [];
  let n = 0, matched = 0;
  if (!existsSync(path)) return { lines, total: 0, matched: 0 };
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    n++;
    if (re && !re.test(line)) continue;
    matched++;
    if (matched > offset && lines.length < limit) lines.push({ n, text: redact(line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).slice(0, 2000) });
  }
  return { lines, total: n, matched };
}

export function cancelRun(id: number, by: string): { ok: true; status: string } | { ok: false; why: string } {
  const run = db.select().from(test_runs).where(eq(test_runs.id, id)).get();
  if (!run) return { ok: false, why: 'no such run' };
  if (DONE.has(run.status)) return { ok: true, status: run.status };
  if (run.status === 'queued') {
    db.update(test_runs).set({ status: 'cancelled', finished_at: new Date(), note: `cancelled by ${by}` }).where(and(eq(test_runs.id, id), eq(test_runs.status, 'queued'))).run();
  } else {
    db.update(test_runs).set({ cancel_requested: true, note: `cancelled by ${by}` }).where(eq(test_runs.id, id)).run();
  }
  return { ok: true, status: run.status === 'queued' ? 'cancelled' : 'cancelling' };
}

export function approveRun(id: number, login: string): { ok: true } | { ok: false; why: string } {
  const run = db.select().from(test_runs).where(eq(test_runs.id, id)).get();
  if (!run) return { ok: false, why: 'no such run' };
  if (!run.needs_approval) return { ok: false, why: 'this run spends nothing: there is nothing to approve' };
  if (run.status !== 'queued') return { ok: false, why: `run is ${run.status}` };
  db.update(test_runs).set({ approved_by: login, approved_at: new Date() }).where(eq(test_runs.id, id)).run();
  db.insert(events).values({ app_id: null, user_login: login, level: 'info', msg: `test-ops: approved run #${id} (it spends)` }).run();
  return { ok: true };
}

function ago(d: Date | null): string {
  if (!d) return '';
  return fmtDuration(Date.now() - d.getTime()) + ' ago';
}

/** One line per recent run (bct status). */
export async function statusLines(projectRef: string | null, limit: number): Promise<string[]> {
  let projectId: number | null = null;
  if (projectRef) {
    const p = await findProject(projectRef);
    if (!p) return [`no project berth-control knows at ${projectRef}`];
    projectId = p.id;
  }
  const rows = db
    .select({ run: test_runs, name: test_projects.name })
    .from(test_runs)
    .innerJoin(test_projects, eq(test_runs.project_id, test_projects.id))
    .where(projectId ? eq(test_runs.project_id, projectId) : sql`1=1`)
    .orderBy(desc(test_runs.id))
    .limit(Math.min(20, Math.max(1, limit)))
    .all();
  return rows.map(({ run, name }) => {
    const dur = run.finished_at && run.started_at ? ' ' + fmtDuration(run.finished_at.getTime() - run.started_at.getTime()) : '';
    const id = run.exec_id ?? `#${run.id}`;
    return clip(`${id} ${name} · ${run.ref_label} · ${run.status}${dur} · ${ago(run.created_at)} (${run.reason})`, 160);
  });
}

/** Tokens saved today (§11): raw log bytes against what agents were sent. */
export function savedToday(): { logBytes: number; sentBytes: number; runs: number } {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const row = db
    .select({
      logBytes: sql<number>`coalesce(sum(${test_runs.log_bytes}), 0)`,
      sentBytes: sql<number>`coalesce(sum(${test_runs.bytes_returned_to_agent}), 0)`,
      runs: sql<number>`count(*)`
    })
    .from(test_runs)
    .where(sql`${test_runs.created_at} >= ${start.getTime()}`)
    .get();
  return row ?? { logBytes: 0, sentBytes: 0, runs: 0 };
}

export type { TestConfig };
