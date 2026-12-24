#!/usr/bin/env node
// Test Ops: install (or remove) the pieces that live outside this repo
// (docs/test-ops-spec.md §2, §10):
//
//   ~/.local/bin/bct                    → <repo>/tools/bct.mjs            (symlink)
//   ~/.berth-control/hooks/test-guard.mjs → <repo>/tools/test-ops/test-guard.mjs (symlink)
//   ~/.claude/skills/test-ops/SKILL.md  ← <repo>/tools/test-ops/skill/SKILL.md (copy)
//   ~/.claude/settings.json             the Bash PreToolUse hook; an RTK hook already there is folded in
//                                       behind it (--chain), because Claude Code runs matching hooks in
//                                       parallel and does not define which rewrite wins
//   ~/.claude/CLAUDE.md                 two lines, between markers
//
//   node tools/test-ops/install.mjs [--dry] [--uninstall] [--no-claude-md] [--mcp]
//
//   --mcp  also registers tools/test-ops/mcp.mjs as a user-scope MCP server
//          named bct (claude mcp add), for agents without a shell.
//
// Every file it changes is backed up first (<file>.bak-test-ops-<time>), and
// what it changed is recorded in ~/.berth-control/test-ops/install-state.json,
// which --uninstall reads to put things back.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = homedir();
const dry = process.argv.includes('--dry');
const uninstall = process.argv.includes('--uninstall');
const withClaudeMd = !process.argv.includes('--no-claude-md');
const withMcp = process.argv.includes('--mcp');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');

const P = {
  bct: join(HOME, '.local/bin/bct'),
  bctSrc: join(REPO, 'tools/bct.mjs'),
  hook: join(HOME, '.berth-control/hooks/test-guard.mjs'),
  hookSrc: join(REPO, 'tools/test-ops/test-guard.mjs'),
  skill: join(HOME, '.claude/skills/test-ops/SKILL.md'),
  skillSrc: join(REPO, 'tools/test-ops/skill/SKILL.md'),
  settings: join(HOME, '.claude/settings.json'),
  claudeMd: join(HOME, '.claude/CLAUDE.md'),
  state: join(HOME, '.berth-control/test-ops/install-state.json')
};
const HOOK_MARK = '.berth-control/hooks/test-guard.mjs';
const MD_BEGIN = '<!-- test-ops:begin (berth-control; remove with: node tools/test-ops/install.mjs --uninstall) -->';
const MD_END = '<!-- test-ops:end -->';
const MD_BLOCK = [
  MD_BEGIN,
  '**Tests go through bct (berth-control Test Ops), never directly:** `bct run --changed` in the project, `bct exec -- \'<cmd>\'` for anything else (a single test file, a build, a type check). Test output never enters the context: read the capped summary, then `bct failures <run>` / `bct log <run> --grep <re>`; ask the operator before `--all`, a suite that spends, or re-running green code. See the test-ops skill.',
  MD_END
].join('\n');

/** @type {string[]} */
const did = [];
const say = (/** @type {string} */ s) => { did.push(s); console.log((dry ? '[dry] ' : '') + s); };
/** @param {string} p */
function backup(p) { if (existsSync(p) && !dry) copyFileSync(p, `${p}.bak-test-ops-${STAMP}`); }
/** @param {string} p */
function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }
/** @param {string} p */
function isOurLink(p, target) { try { return lstatSync(p).isSymbolicLink() && resolve(dirname(p), readlinkSync(p)) === target; } catch { return false; } }

/** @param {string} link @param {string} target */
function linkTo(link, target) {
  if (isOurLink(link, target)) return say(`ok   ${link} → ${target}`);
  if (existsSync(link) || (() => { try { lstatSync(link); return true; } catch { return false; } })()) {
    throw new Error(`${link} exists and is not this repo's; move it away first`);
  }
  say(`link ${link} → ${target}`);
  if (!dry) { mkdirSync(dirname(link), { recursive: true }); symlinkSync(target, link); }
}

function installSettings(state) {
  const s = readJson(P.settings) ?? {};
  s.hooks ??= {};
  s.hooks.PreToolUse ??= [];
  const pre = s.hooks.PreToolUse;
  const already = pre.some((e) => (e.hooks ?? []).some((h) => String(h.command ?? '').includes(HOOK_MARK)));
  if (already) return say('ok   ~/.claude/settings.json already runs test-guard');
  // Fold every Bash rewriter that is there (RTK) in behind test-guard.
  const folded = [];
  for (const e of pre) {
    if (!/(^|\|)Bash(\||$)/.test(String(e.matcher ?? ''))) continue;
    e.hooks = (e.hooks ?? []).filter((h) => {
      if (h.type === 'command' && /\brtk\s+hook\b/.test(String(h.command ?? ''))) { folded.push(h); return false; }
      return true;
    });
  }
  s.hooks.PreToolUse = pre.filter((e) => (e.hooks ?? []).length > 0);
  const chain = folded.map((h) => String(h.command)).join(' ; ');
  const quoted = chain ? ` --chain '${chain.replace(/'/g, `'\\''`)}'` : '';
  s.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: `node "$HOME/${HOOK_MARK}"${quoted}`, timeout: 10 }] });
  state.folded = folded;
  say(`hook ~/.claude/settings.json: Bash PreToolUse → test-guard${folded.length ? ` (folded in: ${chain})` : ''}`);
  if (!dry) { backup(P.settings); writeFileSync(P.settings, JSON.stringify(s, null, 2) + '\n'); }
}

function uninstallSettings(state) {
  const s = readJson(P.settings);
  if (!s?.hooks?.PreToolUse) return;
  const before = JSON.stringify(s.hooks.PreToolUse);
  s.hooks.PreToolUse = s.hooks.PreToolUse
    .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((h) => !String(h.command ?? '').includes(HOOK_MARK)) }))
    .filter((e) => e.hooks.length > 0);
  for (const h of state?.folded ?? []) {
    let entry = s.hooks.PreToolUse.find((e) => e.matcher === 'Bash');
    if (!entry) { entry = { matcher: 'Bash', hooks: [] }; s.hooks.PreToolUse.push(entry); }
    if (!entry.hooks.some((x) => x.command === h.command)) entry.hooks.push(h);
  }
  if (JSON.stringify(s.hooks.PreToolUse) === before) return;
  say('hook ~/.claude/settings.json: test-guard removed' + ((state?.folded ?? []).length ? ', folded hooks put back' : ''));
  if (!dry) { backup(P.settings); writeFileSync(P.settings, JSON.stringify(s, null, 2) + '\n'); }
}

function installClaudeMd() {
  const md = existsSync(P.claudeMd) ? readFileSync(P.claudeMd, 'utf8') : '';
  if (md.includes(MD_BEGIN)) {
    const next = md.replace(new RegExp(MD_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + MD_END), MD_BLOCK);
    if (next === md) return say('ok   ~/.claude/CLAUDE.md has the test-ops lines');
    say('md   ~/.claude/CLAUDE.md: test-ops lines updated');
    if (!dry) { backup(P.claudeMd); writeFileSync(P.claudeMd, next); }
    return;
  }
  say('md   ~/.claude/CLAUDE.md: test-ops lines added');
  if (!dry) { backup(P.claudeMd); writeFileSync(P.claudeMd, md.replace(/\s*$/, '') + '\n\n' + MD_BLOCK + '\n'); }
}

function uninstallClaudeMd() {
  if (!existsSync(P.claudeMd)) return;
  const md = readFileSync(P.claudeMd, 'utf8');
  if (!md.includes(MD_BEGIN)) return;
  say('md   ~/.claude/CLAUDE.md: test-ops lines removed');
  if (!dry) { backup(P.claudeMd); writeFileSync(P.claudeMd, md.replace(new RegExp('\\n*' + MD_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + MD_END + '\\n?'), '\n')); }
}

try {
  if (uninstall) {
    const state = readJson(P.state);
    uninstallSettings(state);
    uninstallClaudeMd();
    for (const [link, target] of [[P.bct, P.bctSrc], [P.hook, P.hookSrc]]) {
      if (isOurLink(link, target)) { say(`rm   ${link}`); if (!dry) unlinkSync(link); }
    }
    if (existsSync(P.skill)) { say(`rm   ${dirname(P.skill)}`); if (!dry) rmSync(dirname(P.skill), { recursive: true, force: true }); }
    if (state?.mcp) { say('mcp  claude mcp remove --scope user bct'); if (!dry) spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'bct'], { encoding: 'utf8' }); }
    if (!dry) rmSync(P.state, { force: true });
  } else {
    const state = readJson(P.state) ?? {};
    if (!dry) { chmodSync(P.bctSrc, 0o755); chmodSync(P.hookSrc, 0o755); }
    linkTo(P.bct, P.bctSrc);
    linkTo(P.hook, P.hookSrc);
    const want = readFileSync(P.skillSrc, 'utf8');
    if (existsSync(P.skill) && readFileSync(P.skill, 'utf8') === want) say(`ok   ${P.skill}`);
    else { say(`skill ${P.skill}`); if (!dry) { mkdirSync(dirname(P.skill), { recursive: true }); writeFileSync(P.skill, want); } }
    installSettings(state);
    if (withClaudeMd) installClaudeMd();
    if (withMcp) {
      const mcp = join(REPO, 'tools/test-ops/mcp.mjs');
      say(`mcp  claude mcp add --scope user bct -- node ${mcp}`);
      if (!dry) {
        const r = spawnSync('claude', ['mcp', 'add', '--scope', 'user', 'bct', '--', 'node', mcp], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`claude mcp add failed: ${(r.stderr || r.stdout || '').trim()}`);
        state.mcp = true;
      }
    }
    if (!dry) { mkdirSync(dirname(P.state), { recursive: true }); writeFileSync(P.state, JSON.stringify({ ...state, installed_at: new Date().toISOString(), repo: REPO }, null, 2) + '\n'); }
  }
} catch (e) {
  console.error(`install: ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}
