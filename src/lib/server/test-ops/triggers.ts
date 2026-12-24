import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { events, test_projects, test_runs, test_suites } from '../db/schema.js';
import { effectiveConfig, getProject } from './registry.js';
import { createRun, RunRefused } from './runs.js';
import { readMark, readSettings, writeMark } from './settings.js';
import { git, revParse } from '../../../../tools/test-ops/lib/git.mjs';
import { cmdHash } from '../../../../tools/test-ops/lib/config.mjs';

// Test Ops triggers (docs/test-ops-spec.md §12, P4) — runs nobody typed.
//
//   git     — per project, off by default: when new commits land on the
//             project's checkout, run what they changed (range old..new). It
//             watches the checkout's reflog (logs/HEAD) and checks every 30 s
//             as well, so a missed file event costs at most 30 s. A HEAD that
//             is not a descendant of the last one (a branch switch, a reset, a
//             rebase) starts over from there without a run. Nothing is written
//             into the repo: no hook is installed (berth-control never edits a
//             project).
//   nightly — global, off by default: once a day, within 4 h of nightly_hour,
//             the free suites of every enabled project with activity in the
//             last 7 days, rebuilding impact maps when nightly_impact is on.
//   impact  — when a project's suite commands change at confirmation and it
//             had impact maps, a run that rebuilds them is queued.

const POLL_MS = 30_000;
const SETTLE_MS = 15_000; // a rebase writes many reflog lines: one run after they settle
const NIGHTLY_WINDOW_H = 4;
const ACTIVE_DAYS = 7;

interface Watched { watcher: FSWatcher | null; timer: ReturnType<typeof setTimeout> | null; checking: boolean }
const watched = new Map<number, Watched>();

function note(msg: string, level: 'info' | 'warn' = 'info') {
  db.insert(events).values({ app_id: null, level, msg: `test-ops: ${msg}`.slice(0, 500) }).run();
}

async function gitDirOf(root: string): Promise<string | null> {
  try {
    return (await git(root, ['rev-parse', '--path-format=absolute', '--git-dir'])).trim() || null;
  } catch {
    return null;
  }
}

async function isAncestor(root: string, a: string, b: string): Promise<boolean> {
  try {
    await git(root, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
}

/** Look at a project's HEAD; run what landed since the last look. */
export async function checkGit(id: number): Promise<{ ran: number | null; head: string | null; why: string }> {
  const p = getProject(id);
  if (!p || !p.trigger_git || p.state !== 'enabled') return { ran: null, head: null, why: 'trigger off or project not enabled' };
  const head = await revParse(p.realpath, 'HEAD');
  if (!head) return { ran: null, head: null, why: 'no HEAD' };
  const before = p.git_head;
  if (head === before) return { ran: null, head, why: 'no new commit' };
  db.update(test_projects).set({ git_head: head }).where(eq(test_projects.id, id)).run();
  if (!before || !(await isAncestor(p.realpath, before, head))) {
    return { ran: null, head, why: before ? 'HEAD moved to a commit that does not descend from the last one: starting over from it' : 'first look' };
  }
  try {
    const r = await createRun({ project: id, mode: 'range', range: `${before}..${head}`, reason: 'git', requested_by: 'git' });
    if (r.nothing) return { ran: null, head, why: r.text };
    note(`${p.name}: new commits ${before.slice(0, 7)}..${head.slice(0, 7)}, run #${r.id}`);
    return { ran: r.id, head, why: 'new commits' };
  } catch (e) {
    const msg = e instanceof RunRefused ? e.message : (e as Error).message;
    note(`${p.name}: new commits, but the run was refused: ${msg}`, 'warn');
    return { ran: null, head, why: msg };
  }
}

function schedule(id: number, ms: number) {
  const w = watched.get(id);
  if (!w) return;
  if (w.timer) clearTimeout(w.timer);
  w.timer = setTimeout(async () => {
    w.timer = null;
    if (w.checking) return schedule(id, SETTLE_MS);
    w.checking = true;
    try {
      await checkGit(id);
    } catch (e) {
      console.warn('[berth] test-ops: git trigger check failed:', (e as Error).message);
    } finally {
      w.checking = false;
    }
  }, ms);
  w.timer.unref?.();
}

/** Start or stop watchers so they match the projects that want one. */
async function reconcileWatchers() {
  const want = db
    .select()
    .from(test_projects)
    .where(and(eq(test_projects.trigger_git, true), eq(test_projects.state, 'enabled')))
    .all();
  const ids = new Set(want.map((p) => p.id));
  for (const [id, w] of watched) {
    if (ids.has(id)) continue;
    w.watcher?.close();
    if (w.timer) clearTimeout(w.timer);
    watched.delete(id);
  }
  for (const p of want) {
    if (!watched.has(p.id)) {
      const w: Watched = { watcher: null, timer: null, checking: false };
      watched.set(p.id, w);
      const gd = await gitDirOf(p.realpath);
      const reflog = gd ? join(gd, 'logs', 'HEAD') : null;
      if (reflog && existsSync(reflog)) {
        try {
          w.watcher = watch(reflog, { persistent: false }, () => schedule(p.id, SETTLE_MS));
          w.watcher.on('error', () => {
            w.watcher?.close();
            w.watcher = null; // the 30 s check still runs
          });
        } catch {
          /* the 30 s check still runs */
        }
      }
      console.log(`[berth] test-ops: watching ${p.name} for new commits (${w.watcher ? 'reflog watch + ' : ''}30 s check)`);
    }
    // The safety net: a check every POLL_MS, unless one is already pending.
    const w = watched.get(p.id)!;
    if (!w.timer && !w.checking) schedule(p.id, 0);
  }
}

/** The nightly full set, once a day. */
export async function nightlyTick(now = new Date(), force = false): Promise<number[]> {
  const s = readSettings();
  if (!s.nightly && !force) return [];
  const hour = now.getHours();
  const inWindow = hour >= s.nightly_hour && hour < s.nightly_hour + NIGHTLY_WINDOW_H;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (!force) {
    if (!inWindow || readMark('nightly_last') === today) return [];
    writeMark('nightly_last', today); // first, so a slow start is not started twice
  }
  const since = Date.now() - ACTIVE_DAYS * 86_400_000;
  const started: number[] = [];
  for (const p of db.select().from(test_projects).where(eq(test_projects.state, 'enabled')).all()) {
    const lastRun = db.select({ at: test_runs.created_at }).from(test_runs).where(eq(test_runs.project_id, p.id)).orderBy(desc(test_runs.id)).limit(1).get();
    const active = Math.max(p.last_activity_at?.getTime() ?? 0, lastRun?.at?.getTime() ?? 0);
    if (active < since) continue;
    try {
      const r = await createRun({ project: p.id, mode: 'all', reason: 'nightly', requested_by: 'nightly', coverage: s.nightly_impact });
      if (!r.nothing) started.push(r.id);
    } catch (e) {
      note(`${p.name}: the nightly run was refused: ${(e as Error).message}`, 'warn');
    }
  }
  note(`nightly${force ? ' (started by hand)' : ''}: ${started.length} run(s) started (${started.map((i) => '#' + i).join(', ') || 'no active enabled project'})`);
  return started;
}

/** After a confirmation: a project whose impact maps no longer match its
 *  commands gets a run that rebuilds them. */
export async function queueImpactIfStale(id: number): Promise<number | null> {
  const p = getProject(id);
  if (!p || p.state !== 'enabled') return null;
  const cfg = effectiveConfig(p).config;
  if (!cfg || cfg.delegate) return null;
  const rows = db.select().from(test_suites).where(eq(test_suites.project_id, id)).all();
  if (!rows.some((r) => r.impact_built_at)) return null; // never mapped: the operator starts the first one
  const stale = cfg.suites.filter((s) => s.cost === 'free').some((s) => rows.find((r) => r.suite_id === s.id)?.impact_cmd_hash !== cmdHash(s.cmd));
  if (!stale) return null;
  const r = await createRun({ project: id, mode: 'all', reason: 'impact', requested_by: 'impact', coverage: true });
  if (r.nothing) return null;
  note(`${p.name}: suite commands changed, impact maps rebuilt by run #${r.id}`);
  return r.id;
}

let started = false;
export function startTriggers(): void {
  if (started) return;
  started = true;
  const loop = () => {
    reconcileWatchers().catch((e) => console.warn('[berth] test-ops: git watchers:', (e as Error).message));
    nightlyTick().catch((e) => console.warn('[berth] test-ops: nightly:', (e as Error).message));
  };
  setTimeout(loop, 3_000).unref();
  setInterval(loop, POLL_MS).unref();
}

/** For the portal: when the nightly run last started. */
export function nightlyLast(): string | null {
  return readMark('nightly_last');
}
