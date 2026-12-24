// Test Ops: the detector (docs/test-ops-spec.md §5.2). It PROPOSES a config
// from what the project already has; nothing it proposes runs until the
// operator confirms it. It only reads.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeConfig } from './config.mjs';

/** @param {string} root @param {string} rel */
const has = (root, rel) => existsSync(join(root, rel));
/** @param {string} root @param {string} rel */
function readJson(root, rel) {
  try { return JSON.parse(readFileSync(join(root, rel), 'utf8')); } catch { return null; }
}
/** @param {string} root @param {RegExp} re */
function topFiles(root, re) {
  try { return readdirSync(root).filter((f) => re.test(f)); } catch { return []; }
}
/** @param {string} root @param {string} d */
const isDir = (root, d) => { try { return statSync(join(root, d)).isDirectory(); } catch { return false; } };

/** The package manager a JS project uses, from its lockfile. @param {string} root */
export function packageManager(root) {
  if (has(root, 'bun.lock') || has(root, 'bun.lockb')) return { pm: 'bun', lock: has(root, 'bun.lock') ? 'bun.lock' : 'bun.lockb', install: 'bun install', exec: 'bunx' };
  if (has(root, 'pnpm-lock.yaml')) return { pm: 'pnpm', lock: 'pnpm-lock.yaml', install: 'pnpm install --frozen-lockfile', exec: 'pnpm exec' };
  if (has(root, 'yarn.lock')) return { pm: 'yarn', lock: 'yarn.lock', install: 'yarn install --frozen-lockfile', exec: 'yarn' };
  if (has(root, 'package-lock.json')) return { pm: 'npm', lock: 'package-lock.json', install: 'npm ci', exec: 'npx' };
  return { pm: 'npm', lock: null, install: 'npm install', exec: 'npx' };
}

/**
 * A proposed config for the project at root, with notes on what was found.
 * @param {string} root
 * @returns {{config: import('./config.mjs').TestConfig|null, notes: string[]}}
 */
export function detectProposal(root) {
  /** @type {string[]} */
  const notes = [];
  /** @type {any[]} */
  const suites = [];
  const srcDirs = ['src', 'lib', 'app', 'test', 'tests', 'spec', '__tests__'].filter((d) => isDir(root, d)).map((d) => d + '/**');
  const fullOn = [];
  let setup = { install: /** @type {string|null} */ (null), when: /** @type {string[]} */ ([]) };
  /** @type {any} */
  let delegate = null;

  if (has(root, 'tools/parity/run.mjs')) {
    delegate = { cmd: 'node tools/parity/run.mjs', args: '--range {base}..{head}', argsBase: '--base {base}', argsChanged: '', argsAll: '--wide', parser: 'lines', timeoutMin: 30 };
    notes.push('tools/parity/run.mjs picks its own gates: it becomes the delegate (§5.1), and berth-control passes it the range');
  }

  const pkg = readJson(root, 'package.json');
  if (pkg) {
    const pmi = packageManager(root);
    setup = { install: pmi.install, when: ['package.json', ...(pmi.lock ? [pmi.lock] : [])] };
    fullOn.push('package.json', ...(pmi.lock ? [pmi.lock] : []));
    for (const f of topFiles(root, /^(vite|vitest|svelte|playwright|jest|tsconfig)\b.*\.(c|m)?(js|ts|json)$/)) {
      const g = f.replace(/\.(c|m)?(js|ts|json)$/, '.*');
      if (!fullOn.includes(g)) fullOn.push(g);
    }
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    for (const [name, body] of Object.entries(scripts)) {
      if (!/^(test(:.+)?|check|lint|typecheck|type-check)$/.test(name) || /watch|:ui$|:dev$/.test(name)) continue;
      const text = String(body);
      if (/\bwatch\b|--watch/.test(text) && !/--watch=false|--no-watch/.test(text)) { notes.push(`script "${name}" watches files; not proposed`); continue; }
      const isE2E = /playwright|cypress/.test(text) || /e2e/.test(name);
      const isStatic = /^(check|lint|typecheck|type-check)$/.test(name);
      suites.push({
        id: name.replace(/[^A-Za-z0-9._-]/g, '-'),
        cmd: `${pmi.pm} run ${name}`,
        globs: isStatic || !srcDirs.length ? ['**'] : srcDirs,
        parser: 'auto',
        cost: 'free',
        exclusive: isE2E,
        parallelSafe: isStatic,
        timeoutMin: isE2E ? 30 : 15
      });
    }
    if (!suites.some((s) => s.exclusive) && topFiles(root, /^playwright\.config\./).length) {
      suites.push({ id: 'e2e', cmd: `${pmi.exec} playwright test`, globs: srcDirs.length ? [...srcDirs, 'e2e/**'] : ['**'], parser: 'auto', cost: 'free', exclusive: true, parallelSafe: false, timeoutMin: 30 });
      notes.push('playwright.config.* with no script running it: proposed an e2e suite');
    }
  }
  if (has(root, 'pyproject.toml') || has(root, 'pytest.ini') || has(root, 'setup.cfg') || has(root, 'tox.ini')) {
    const py = (() => { try { return readFileSync(join(root, 'pyproject.toml'), 'utf8'); } catch { return ''; } })();
    if (has(root, 'pytest.ini') || /\[tool\.pytest/.test(py) || isDir(root, 'tests')) {
      const cmd = has(root, 'uv.lock') ? 'uv run pytest -q' : 'python3 -m pytest -q';
      suites.push({ id: 'pytest', cmd, globs: ['**/*.py', 'pyproject.toml', 'pytest.ini'], parser: 'auto', cost: 'free', exclusive: false, parallelSafe: false, timeoutMin: 15 });
    }
  }
  if (has(root, 'Cargo.toml')) {
    suites.push({ id: 'cargo', cmd: 'cargo test', globs: ['**/*.rs', 'Cargo.toml', 'Cargo.lock'], parser: 'auto', cost: 'free', exclusive: false, parallelSafe: false, timeoutMin: 30 });
    fullOn.push('Cargo.toml', 'Cargo.lock');
  }
  if (has(root, 'go.mod')) {
    suites.push({ id: 'go', cmd: 'go test ./...', globs: ['**/*.go', 'go.mod', 'go.sum'], parser: 'auto', cost: 'free', exclusive: false, parallelSafe: false, timeoutMin: 15 });
    fullOn.push('go.mod', 'go.sum');
  }
  if (delegate && suites.length) {
    notes.push(`${suites.length} package suite(s) found too; with a delegate, the delegate does the picking and they are not run`);
    suites.length = 0;
  }
  if (!suites.length && !delegate) return { config: null, notes: [...notes, 'no test runner found'] };
  // Ignored files a suite may need in a worktree (§5.1): linked by path, never copied.
  const links = ['.env', '.env.local', '.env.test', '.dev.vars', '.venv'].filter((f) => has(root, f));
  if (links.length) notes.push(`links ${links.join(', ')} into the worktree (ignored files the suites may read)`);
  const config = normalizeConfig({ version: 1, setup, workspace: 'worktree', links, concurrency: 1, suites, select: { default: 'changed', fullOn: [...new Set(fullOn)] }, delegate });
  return { config, notes };
}
