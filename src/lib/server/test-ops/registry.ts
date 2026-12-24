import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { apps, events, test_projects, type TestProject } from '../db/schema.js';
import { mainRepo, remoteUrl, revParse } from '../../../../tools/test-ops/lib/git.mjs';
import { confirmedHash, normalizeConfig, readProjectFile, validateConfig } from '../../../../tools/test-ops/lib/config.mjs';
import { detectProposal } from '../../../../tools/test-ops/lib/detect.mjs';
import { ENABLED_FILE } from '../../../../tools/test-ops/lib/paths.mjs';

// Test Ops: the project registry (docs/test-ops-spec.md §4) and each
// project's effective config (§5).
//
// Sources, merged on the project's realpath (a linked worktree, or a
// directory inside a repo, maps to the repo's main checkout):
//   claude — ~/.claude/projects/<encoded>/*.jsonl: the cwd field of the newest
//            transcript (the folder name's encoding is lossy), and its mtime as
//            the last activity;
//   apps   — berth-control's apps table (which PORTS.md feeds);
//   manual — added by path in the portal;
//   exec   — a capture-mode command ran there.
// States: discovered → (operator confirms) → enabled ⇄ paused; archived when
// the path is gone or nothing happened there for 90 days.

const ARCHIVE_AFTER_MS = 90 * 86_400_000;
const CLAUDE_PROJECTS = join(homedir(), '.claude', 'projects');
const READ_WINDOW = 256 * 1024;

export type ProjectState = 'discovered' | 'enabled' | 'paused' | 'archived';
export type ConfigSource = 'override' | 'project' | 'proposal';
export type TestConfig = ReturnType<typeof normalizeConfig>;

export interface Effective {
  config: TestConfig | null;
  source: ConfigSource | null;
  error: string | null;
  hash: string | null;
  /** The effective commands are the ones the operator confirmed. */
  confirmed: boolean;
}

/** The config a project runs with now: berth-control's override, else the
 *  project's .claude/tests.json, else the detector's proposal. Re-read every
 *  time, so an edited project file is seen (and needs confirming again). */
export function effectiveConfig(p: TestProject): Effective {
  const done = (config: TestConfig | null, source: ConfigSource | null, error: string | null): Effective => {
    const hash = config ? confirmedHash(config) : null;
    return { config, source, error, hash, confirmed: !!hash && hash === p.confirmed_hash };
  };
  if (p.config_json) {
    try {
      const v = validateConfig(JSON.parse(p.config_json));
      return v.ok ? done(v.config, 'override', null) : done(null, 'override', `berth-control's copy: ${v.why}`);
    } catch (e) {
      return done(null, 'override', `berth-control's copy is not JSON: ${(e as Error).message}`);
    }
  }
  if (existsSync(p.realpath)) {
    const f = readProjectFile(p.realpath);
    if (f.exists) return f.config ? done(f.config, 'project', null) : done(null, 'project', `.claude/tests.json: ${f.error}`);
  }
  if (p.proposal_json) {
    try {
      return done(normalizeConfig(JSON.parse(p.proposal_json)), 'proposal', null);
    } catch (e) {
      return done(null, 'proposal', `proposal: ${(e as Error).message}`);
    }
  }
  return done(null, null, 'no config: no .claude/tests.json, no berth-control copy, and the detector found no test runner');
}

/** Read up to READ_WINDOW bytes at the start, then the end, of a file. */
function readWindow(path: string, fromEnd: boolean): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, READ_WINDOW);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The newest mtime of anything directly in a folder. */
function newestMtime(dir: string): number {
  let m = 0;
  try {
    for (const f of readdirSync(dir)) {
      try {
        m = Math.max(m, statSync(join(dir, f)).mtimeMs);
      } catch {
        /* */
      }
    }
  } catch {
    /* */
  }
  return m;
}

/** A Claude Code project folder's name, read back to a path that exists.
 *  The encoding turns "/" (and ".") into "-", so "-Users-me-Dev-my-app" could
 *  be /Users/me/Dev/my-app or /Users/me/Dev/my/app: try the splits against
 *  the disk, deepest existing path first. Used only when no transcript names
 *  the cwd. */
export function decodeProjectFolder(name: string): string | null {
  const parts = name.replace(/^-/, '').split('-');
  let best: string | null = null;
  const walk = (i: number, path: string) => {
    if (best) return;
    if (i === parts.length) {
      if (existsSync(path)) best = path;
      return;
    }
    // Grow the current segment with "-" / "." or start a new one with "/".
    for (let j = parts.length; j > i; j--) {
      const seg = parts.slice(i, j);
      for (const joiner of ['-', '.', '_']) {
        // "--" is "/.": an empty part starts a hidden directory.
        const name = seg[0] === '' ? '.' + seg.slice(1).join(joiner) : seg.join(joiner);
        const cand = `${path}/${name}`;
        if (existsSync(cand)) walk(j, cand);
        if (best) return;
        if (seg.length === 1) break;
      }
    }
  };
  walk(0, '');
  return best;
}

/** The cwd Claude Code recorded in a project folder's newest transcripts. */
function claudeCwd(dir: string): { cwd: string; mtime: number } | null {
  let files: { f: string; m: number }[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
  } catch {
    return null;
  }
  if (!files.length) return null;
  for (const { f } of files.slice(0, 3)) {
    for (const fromEnd of [false, true]) {
      const m = readWindow(join(dir, f), fromEnd).match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (m) {
        try {
          return { cwd: JSON.parse(`"${m[1]}"`) as string, mtime: files[0].m };
        } catch {
          /* next */
        }
      }
    }
  }
  return null;
}

interface Found {
  sources: Set<string>;
  activity: number | null;
  isGit: boolean;
  exists: boolean;
}

/** A path → the project root it belongs to. */
export async function projectRootOf(path: string): Promise<{ root: string; isGit: boolean; exists: boolean }> {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    return { root: path, isGit: false, exists: false };
  }
  const repo = await mainRepo(real);
  return repo ? { root: repo, isGit: true, exists: true } : { root: real, isGit: false, exists: true };
}

function parseSources(s: string | null): string[] {
  try {
    const v = JSON.parse(s ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Insert a project, or add a source to it. Returns its row. */
export async function upsertProject(path: string, source: string, activity: number | null = null): Promise<TestProject> {
  const { root, isGit, exists } = await projectRootOf(path);
  const existing = db.select().from(test_projects).where(eq(test_projects.realpath, root)).get();
  if (existing) {
    const sources = [...new Set([...parseSources(existing.sources), source])];
    const last = existing.last_activity_at?.getTime() ?? 0;
    db.update(test_projects)
      .set({
        sources: JSON.stringify(sources),
        is_git: isGit || existing.is_git,
        last_activity_at: activity && activity > last ? new Date(activity) : existing.last_activity_at,
        updated_at: new Date()
      })
      .where(eq(test_projects.id, existing.id))
      .run();
    return db.select().from(test_projects).where(eq(test_projects.id, existing.id)).get()!;
  }
  const proposal = exists ? detectProposal(root) : { config: null, notes: [] as string[] };
  return db
    .insert(test_projects)
    .values({
      realpath: root,
      name: basename(root) || root,
      state: exists ? 'discovered' : 'archived',
      sources: JSON.stringify([source]),
      is_git: isGit,
      remote: isGit ? await remoteUrl(root) : null,
      proposal_json: proposal.config ? JSON.stringify(proposal.config) : null,
      proposal_notes: proposal.notes.join('\n') || null,
      last_activity_at: activity ? new Date(activity) : null,
      created_at: new Date(),
      updated_at: new Date()
    })
    .returning()
    .get();
}

let discovering: Promise<{ found: number; inserted: number; archived: number; restored: number }> | null = null;

/** Scan every source and bring the registry up to date. One at a time. */
export function discover() {
  discovering ??= discoverOnce().finally(() => {
    discovering = null;
  });
  return discovering;
}

async function discoverOnce() {
  const before = db.select({ id: test_projects.id }).from(test_projects).all().length;
  const seen = new Map<string, Found>();
  const add = async (path: string, source: string, activity: number | null) => {
    const { root, isGit, exists } = await projectRootOf(path);
    const e = seen.get(root) ?? { sources: new Set<string>(), activity: null, isGit, exists };
    e.sources.add(source);
    if (activity && (!e.activity || activity > e.activity)) e.activity = activity;
    seen.set(root, e);
  };
  let dirs: string[] = [];
  try {
    dirs = readdirSync(CLAUDE_PROJECTS);
  } catch {
    /* no Claude Code history on this machine */
  }
  for (const d of dirs) {
    const hit = claudeCwd(join(CLAUDE_PROJECTS, d));
    if (hit) await add(hit.cwd, 'claude', hit.mtime);
    else {
      // History with no transcript to read a cwd from (a folder holding only
      // memory or subagent files): the folder's name, decoded against the disk.
      const path = decodeProjectFolder(d);
      if (path) await add(path, 'claude', newestMtime(join(CLAUDE_PROJECTS, d)) || null);
    }
  }
  for (const a of db.select({ path: apps.project_path }).from(apps).all()) {
    if (a.path) await add(a.path, 'apps', null);
  }
  for (const [root, f] of seen) {
    for (const s of f.sources) await upsertProject(root, s, f.activity);
  }
  // Archive and restore.
  let archived = 0, restored = 0;
  const now = Date.now();
  for (const p of db.select().from(test_projects).all()) {
    const gone = !existsSync(p.realpath);
    const last = p.last_activity_at?.getTime() ?? null;
    const idle = last !== null && now - last > ARCHIVE_AFTER_MS;
    if (p.state !== 'archived' && (gone || idle)) {
      db.update(test_projects).set({ prev_state: p.state, state: 'archived', updated_at: new Date() }).where(eq(test_projects.id, p.id)).run();
      archived++;
    } else if (p.state === 'archived' && !gone && !idle && last !== null) {
      db.update(test_projects).set({ state: p.prev_state ?? 'discovered', prev_state: null, updated_at: new Date() }).where(eq(test_projects.id, p.id)).run();
      restored++;
    }
  }
  writeEnabledCache();
  const after = db.select({ id: test_projects.id }).from(test_projects).all().length;
  return { found: seen.size, inserted: after - before, archived, restored };
}

/** Find a project by id, or by any path inside it. */
export async function findProject(ref: string | number): Promise<TestProject | null> {
  return (await locateProject(ref))?.project ?? null;
}

/** A remote URL reduced to host/owner/repo, so https, ssh and scp forms of
 *  the same repo compare equal (credentials and ".git" dropped). */
export function normalizeRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  let u = url.trim();
  const scp = u.match(/^[^@/:]+@([^:/]+):(.+)$/); // git@github.com:owner/repo.git
  if (scp) u = `${scp[1]}/${scp[2]}`;
  u = u.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]+@/, '');
  u = u.replace(/\.git$/, '').replace(/\/+$/, '');
  return u.toLowerCase() || null;
}

/**
 * The project a run is asked for, and the checkout it comes from (§4: a
 * project is its realpath, plus its git remote URL when it has one):
 *   id      — the project's own checkout;
 *   path    — any path inside the project's checkout (a worktree maps back);
 *   remote  — another checkout of the same remote, e.g. a CI job's: the run
 *             comes from THAT checkout, with the project's confirmed config.
 */
export async function locateProject(ref: string | number): Promise<{ project: TestProject; repoPath: string; via: 'id' | 'path' | 'remote' } | null> {
  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
    const p = db.select().from(test_projects).where(eq(test_projects.id, Number(ref))).get();
    return p ? { project: p, repoPath: p.realpath, via: 'id' } : null;
  }
  const { root, isGit } = await projectRootOf(String(ref));
  const byPath = db.select().from(test_projects).where(eq(test_projects.realpath, root)).get();
  if (byPath) return { project: byPath, repoPath: byPath.realpath, via: 'path' };
  if (!isGit) return null;
  const want = normalizeRemote(await remoteUrl(root));
  if (!want) return null;
  // Several projects can share a remote (two checkouts of one repo, one that
  // moved): only those whose folder is there, enabled first, then the one
  // most recently active.
  const candidates = db
    .select()
    .from(test_projects)
    .all()
    .filter((p) => normalizeRemote(p.remote) === want && existsSync(p.realpath))
    .sort(
      (a, b) =>
        (a.state === 'enabled' ? 0 : 1) - (b.state === 'enabled' ? 0 : 1) ||
        (b.last_activity_at?.getTime() ?? 0) - (a.last_activity_at?.getTime() ?? 0) ||
        b.id - a.id
    );
  return candidates[0] ? { project: candidates[0], repoPath: root, via: 'remote' } : null;
}

/** Turn the git trigger on or off. On: it starts from the HEAD there is now,
 *  so the first run is the first commit after this. */
export async function setTriggerGit(id: number, on: boolean, login: string): Promise<{ ok: true } | { ok: false; why: string }> {
  const p = getProject(id);
  if (!p) return { ok: false, why: 'no such project' };
  if (on && !p.is_git) return { ok: false, why: `${p.name} is not a git repository` };
  const head = on ? await revParse(p.realpath, 'HEAD') : null;
  db.update(test_projects).set({ trigger_git: on, git_head: head, updated_at: new Date() }).where(eq(test_projects.id, id)).run();
  note(`${p.name}: runs on new commits ${on ? 'on' : 'off'}`, login);
  return { ok: true };
}

/** Record that something happened in a project (it keeps it out of the archive
 *  and in the nightly set). */
export function touchActivity(id: number): void {
  db.update(test_projects).set({ last_activity_at: new Date() }).where(eq(test_projects.id, id)).run();
}

export function getProject(id: number): TestProject | null {
  return db.select().from(test_projects).where(eq(test_projects.id, id)).get() ?? null;
}

function note(msg: string, login: string | null, level: 'info' | 'warn' = 'info') {
  db.insert(events).values({ app_id: null, user_login: login, level, msg: `test-ops: ${msg}`.slice(0, 500) }).run();
}

/** The operator confirms the project's effective commands; it is enabled. */
export function confirmProject(id: number, login: string): { ok: true } | { ok: false; why: string } {
  const p = getProject(id);
  if (!p) return { ok: false, why: 'no such project' };
  const eff = effectiveConfig(p);
  if (!eff.config || !eff.hash) return { ok: false, why: eff.error ?? 'no config to confirm' };
  db.update(test_projects)
    .set({
      confirmed_hash: eff.hash,
      confirmed_json: JSON.stringify(eff.config),
      confirmed_by: login,
      confirmed_at: new Date(),
      config_source: eff.source,
      state: 'enabled',
      prev_state: null,
      updated_at: new Date()
    })
    .where(eq(test_projects.id, id))
    .run();
  note(`${p.name}: suites confirmed and enabled (${eff.config.delegate ? 'delegate ' + eff.config.delegate.cmd : eff.config.suites.map((s) => s.id).join(', ')}; config from ${eff.source})`, login);
  writeEnabledCache();
  return { ok: true };
}

export function setProjectState(id: number, state: 'paused' | 'enabled' | 'discovered', login: string): { ok: true } | { ok: false; why: string } {
  const p = getProject(id);
  if (!p) return { ok: false, why: 'no such project' };
  if (state === 'enabled') {
    const eff = effectiveConfig(p);
    if (!eff.confirmed) return { ok: false, why: 'its commands are not the confirmed ones: confirm them first' };
  }
  db.update(test_projects).set({ state, prev_state: null, updated_at: new Date() }).where(eq(test_projects.id, id)).run();
  note(`${p.name}: ${state}`, login);
  writeEnabledCache();
  return { ok: true };
}

/** Set (or clear, with null) berth-control's copy of a project's config. */
export function setOverride(id: number, input: unknown, login: string): { ok: true } | { ok: false; why: string } {
  const p = getProject(id);
  if (!p) return { ok: false, why: 'no such project' };
  let json: string | null = null;
  if (input !== null) {
    const v = validateConfig(input);
    if (!v.ok) return { ok: false, why: v.why };
    json = JSON.stringify(v.config);
  }
  db.update(test_projects).set({ config_json: json, updated_at: new Date() }).where(eq(test_projects.id, id)).run();
  note(`${p.name}: berth-control's copy of the config ${json ? 'set' : 'cleared'}`, login);
  writeEnabledCache();
  return { ok: true };
}

/** Run the detector again. */
export function repropose(id: number): { ok: true; notes: string[] } | { ok: false; why: string } {
  const p = getProject(id);
  if (!p) return { ok: false, why: 'no such project' };
  if (!existsSync(p.realpath)) return { ok: false, why: `${p.realpath} is gone` };
  const r = detectProposal(p.realpath);
  db.update(test_projects)
    .set({ proposal_json: r.config ? JSON.stringify(r.config) : null, proposal_notes: r.notes.join('\n') || null, updated_at: new Date() })
    .where(eq(test_projects.id, id))
    .run();
  return { ok: true, notes: r.notes };
}

/** What the hook needs, as a file it can read without asking anyone:
 *  the enabled projects whose commands are still the confirmed ones. */
export function writeEnabledCache(): void {
  const projects = db
    .select()
    .from(test_projects)
    .where(eq(test_projects.state, 'enabled'))
    .all()
    .map((p) => ({ p, eff: effectiveConfig(p) }))
    .filter(({ eff }) => eff.confirmed && eff.config)
    .map(({ p, eff }) => ({
      id: p.id,
      root: p.realpath,
      suites: eff.config!.suites.map((s) => ({ id: s.id, cmd: s.cmd })),
      delegate: eff.config!.delegate?.cmd ?? null
    }));
  try {
    mkdirSync(dirname(ENABLED_FILE), { recursive: true });
    const tmp = `${ENABLED_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ updated_at: new Date().toISOString(), projects }, null, 1) + '\n');
    renameSync(tmp, ENABLED_FILE);
  } catch (e) {
    console.warn('[berth] test-ops: could not write the enabled-projects file:', (e as Error).message);
  }
}
