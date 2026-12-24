// Test Ops: what git is asked (§4, §5.1, §6). Every call disables the
// repo's own hooks (a post-checkout hook must not run because a worktree was
// added), takes no optional locks (an agent's own git commands must never
// find the index locked by us) and never prompts.

import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const BASE_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C' };
const BASE_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'advice.detachedHead=false'];

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {{env?:Record<string,string>, timeout?:number}} [opts]
 * @returns {Promise<string>}
 */
export function git(cwd, args, opts = {}) {
  return new Promise((res, rej) => {
    execFile('git', [...BASE_ARGS, '-C', cwd, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      timeout: opts.timeout ?? 60_000,
      env: { ...process.env, ...BASE_ENV, ...(opts.env ?? {}) }
    }, (err, stdout, stderr) => {
      if (err) {
        const e = /** @type {Error & {stderr?:string}} */ (new Error(`git ${args.join(' ')}: ${(stderr || err.message).trim().split('\n').slice(-2).join(' ')}`));
        e.stderr = stderr;
        rej(e);
      } else res(stdout);
    });
  });
}

/** @param {string} out */
const lines = (out) => out.split('\n').map((l) => l.trim()).filter(Boolean);

/** The repo's top level, or null when the path is not in one. @param {string} path */
export async function repoRoot(path) {
  try { return (await git(path, ['rev-parse', '--show-toplevel'])).trim() || null; } catch { return null; }
}

/** A linked worktree maps back to its main repo (§4). @param {string} path */
export async function mainRepo(path) {
  const top = await repoRoot(path);
  if (!top) return null;
  try {
    const common = (await git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (common.endsWith('/.git')) return dirname(common);
  } catch {
    /* old git: no --path-format */
  }
  return top;
}

/** @param {string} root */
export async function remoteUrl(root) {
  try { return (await git(root, ['config', '--get', 'remote.origin.url'])).trim() || null; } catch { return null; }
}

/** @param {string} root @param {string} [ref] */
export async function revParse(root, ref = 'HEAD') {
  try { return (await git(root, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'])).trim() || null; } catch { return null; }
}

/** HEAD against its upstream's merge-base, or null without an upstream. @param {string} root */
async function upstreamBase(root) {
  try {
    await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    return (await git(root, ['merge-base', 'HEAD', '@{upstream}'])).trim() || null;
  } catch { return null; }
}

/**
 * The files a ref spec changes (§6).
 *   changed — the working tree against HEAD (untracked included), plus HEAD
 *             against the upstream merge-base;
 *   range   — a..b (or a...b);
 *   base    — the working tree against the merge-base with that ref.
 * @param {string} root
 * @param {{mode:string, range?:string|null, base?:string|null}} spec
 * @returns {Promise<{files:string[], base_sha:string|null, head_sha:string|null}>}
 */
export async function changedFiles(root, spec) {
  const head = await revParse(root, 'HEAD');
  const set = new Set();
  const untracked = async () => lines(await git(root, ['ls-files', '--others', '--exclude-standard'])).forEach((f) => set.add(f));
  if (spec.mode === 'range') {
    const r = String(spec.range ?? '');
    const three = r.includes('...');
    const [a, b] = r.split(three ? '...' : '..');
    if (!a || !b) throw new Error(`a range is a..b, got ${JSON.stringify(r)}`);
    const aSha = await revParse(root, a), bSha = await revParse(root, b);
    if (!aSha || !bSha) throw new Error(`unknown revision in ${r}`);
    const from = three ? (await git(root, ['merge-base', aSha, bSha])).trim() : aSha;
    lines(await git(root, ['diff', '--name-only', from, bSha])).forEach((f) => set.add(f));
    return { files: [...set], base_sha: from, head_sha: bSha };
  }
  if (spec.mode === 'base') {
    const b = await revParse(root, String(spec.base ?? ''));
    if (!b) throw new Error(`unknown revision ${JSON.stringify(spec.base)}`);
    const mb = head ? (await git(root, ['merge-base', b, 'HEAD'])).trim() : b;
    lines(await git(root, ['diff', '--name-only', mb])).forEach((f) => set.add(f));
    await untracked();
    return { files: [...set], base_sha: mb, head_sha: head };
  }
  // changed
  if (head) lines(await git(root, ['diff', '--name-only', 'HEAD'])).forEach((f) => set.add(f));
  else lines(await git(root, ['ls-files'])).forEach((f) => set.add(f));
  await untracked();
  const up = head ? await upstreamBase(root) : null;
  if (up && up !== head) lines(await git(root, ['diff', '--name-only', up, 'HEAD'])).forEach((f) => set.add(f));
  return { files: [...set], base_sha: up ?? head, head_sha: head };
}

/**
 * A commit of the working tree as it is now, untracked non-ignored files
 * included, written without touching the repo's index or any ref (§5.1): a
 * temporary index (a copy of the real one, so unchanged files are not hashed
 * again), git add -A, write-tree, commit-tree. Returns HEAD itself when the
 * tree is clean.
 * @param {string} root
 * @returns {Promise<{sha:string, dirty:boolean}>}
 */
export async function snapshot(root) {
  const gitDir = (await git(root, ['rev-parse', '--path-format=absolute', '--git-dir'])).trim();
  const head = await revParse(root, 'HEAD');
  const tmp = join(tmpdir(), `bct-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  const env = {
    GIT_INDEX_FILE: tmp,
    GIT_AUTHOR_NAME: 'berth-control', GIT_AUTHOR_EMAIL: 'berth-control@localhost',
    GIT_COMMITTER_NAME: 'berth-control', GIT_COMMITTER_EMAIL: 'berth-control@localhost'
  };
  try {
    // The copy keeps the real index's timestamps. git trusts an entry whose
    // stat matches unless it is "racily clean" (modified in the same second the
    // index was written), and it decides that against the index file's mtime: a
    // copy with a fresh mtime made a same-size edit right after a commit
    // invisible (measured: the snapshot tested HEAD's file).
    const real = join(gitDir, 'index');
    if (existsSync(real)) {
      copyFileSync(real, tmp);
      const st = statSync(real);
      utimesSync(tmp, st.atime, st.mtime);
    }
    await git(root, ['add', '-A'], { env, timeout: 300_000 });
    const tree = (await git(root, ['write-tree'], { env })).trim();
    if (head) {
      const headTree = (await git(root, ['rev-parse', head + '^{tree}'])).trim();
      if (headTree === tree) return { sha: head, dirty: false };
    }
    const sha = (await git(root, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'bct: snapshot of the working tree'], { env })).trim();
    return { sha, dirty: true };
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** @param {string} root @param {string} sha @param {string} dir */
export async function addWorktree(root, sha, dir) {
  await git(root, ['worktree', 'add', '--detach', dir, sha], { timeout: 600_000 });
}

/** Remove a worktree, whatever state it is in. @param {string} root @param {string} dir */
export async function removeWorktree(root, dir) {
  try { await git(root, ['worktree', 'remove', '--force', '--force', dir], { timeout: 300_000 }); }
  catch { rmSync(dir, { recursive: true, force: true }); }
  try { await git(root, ['worktree', 'prune']); } catch { /* */ }
}

/** The main repo a worktree directory belongs to, read from its .git file. @param {string} dir */
export function worktreeOwner(dir) {
  try {
    const m = readFileSync(join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m);
    if (!m) return null;
    const gd = resolve(dir, m[1].trim()); // <repo>/.git/worktrees/<name>
    const i = gd.lastIndexOf('/.git/worktrees/');
    return i > 0 ? gd.slice(0, i) : null;
  } catch { return null; }
}
