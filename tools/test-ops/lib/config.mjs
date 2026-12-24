// Test Ops: a project's test config (docs/test-ops-spec.md §5.1).
//
// Read from <project>/.claude/tests.json (versioned with the code) or from
// berth-control's override; berth-control never writes into the project.
// A suite command is code, as an app's start_cmd is: confirmedHash() is what
// the operator confirms, and any change to a command needs confirming again.

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const PROJECT_FILE = '.claude/tests.json';

export const SUITE_DEFAULTS = Object.freeze({
  parser: 'auto',
  cost: 'free',
  exclusive: false,
  parallelSafe: false,
  timeoutMin: 15,
  retry: 0
});

const PARSERS = new Set(['auto', 'junit', 'json', 'jest-json', 'vitest-json', 'playwright-json', 'go-json', 'cargo-json', 'lines', 'fallback']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,47}$/;

/**
 * @typedef {{id:string, cmd:string, globs:string[], parser:string, junit:string|null, cost:'free'|'spends', exclusive:boolean, parallelSafe:boolean, timeoutMin:number, retry:number, needs:{port:number, service:string|null}}} Suite
 * @typedef {{cmd:string, args:string, argsBase:string|null, argsChanged:string, argsAll:string, ciArgs:string, parser:string, timeoutMin:number}} Delegate
 * @typedef {{version:1, setup:{install:string|null, when:string[]}, workspace:'worktree'|'inplace', links:string[], concurrency:number, suites:Suite[], select:{default:string, fullOn:string[]}, delegate:Delegate|null}} TestConfig
 */

/** @param {unknown} v */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} v @param {string} what */
function strList(v, what) {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`${what} must be a list of non-empty strings`);
  return v.map((x) => x.trim());
}

/**
 * Check and fill in a config. Throws an Error whose message says what is wrong.
 * @param {unknown} input
 * @returns {TestConfig}
 */
export function normalizeConfig(input) {
  if (!isObj(input)) throw new Error('the config must be a JSON object');
  const c = /** @type {Record<string, any>} */ (input);
  if (c.version !== undefined && c.version !== 1) throw new Error('version must be 1');
  const setup = isObj(c.setup) ? c.setup : {};
  if (setup.install != null && (typeof setup.install !== 'string' || !setup.install.trim())) throw new Error('setup.install must be a command or null');
  const workspace = c.workspace ?? 'worktree';
  if (workspace !== 'worktree' && workspace !== 'inplace') throw new Error('workspace must be "worktree" or "inplace"');
  const concurrency = c.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('concurrency must be an integer from 1 to 8');
  if (c.suites != null && !Array.isArray(c.suites)) throw new Error('suites must be a list');
  /** @type {Suite[]} */
  const suites = [];
  const ids = new Set();
  for (const [i, s] of (c.suites ?? []).entries()) {
    if (!isObj(s)) throw new Error(`suites[${i}] must be an object`);
    if (typeof s.id !== 'string' || !ID.test(s.id)) throw new Error(`suites[${i}].id must match ${ID}`);
    if (ids.has(s.id)) throw new Error(`suite id ${s.id} is used twice`);
    ids.add(s.id);
    if (typeof s.cmd !== 'string' || !s.cmd.trim()) throw new Error(`suite ${s.id}: cmd must be a command`);
    const parser = s.parser ?? SUITE_DEFAULTS.parser;
    if (!PARSERS.has(parser)) throw new Error(`suite ${s.id}: parser must be one of ${[...PARSERS].join(', ')}`);
    const cost = s.cost ?? 'free';
    if (cost !== 'free' && cost !== 'spends') throw new Error(`suite ${s.id}: cost must be "free" or "spends"`);
    const timeoutMin = s.timeoutMin ?? SUITE_DEFAULTS.timeoutMin;
    if (typeof timeoutMin !== 'number' || !(timeoutMin > 0) || timeoutMin > 240) throw new Error(`suite ${s.id}: timeoutMin must be more than 0 and at most 240`);
    const retry = s.retry ?? 0;
    if (retry !== 0 && retry !== 1) throw new Error(`suite ${s.id}: retry must be 0 or 1`);
    const needs = isObj(s.needs) ? s.needs : {};
    const port = needs.port === true ? 1 : needs.port === false || needs.port == null ? 0 : needs.port;
    if (!Number.isInteger(port) || port < 0 || port > 8) throw new Error(`suite ${s.id}: needs.port must be true, false or 0–8`);
    suites.push({
      id: s.id,
      cmd: s.cmd.trim(),
      globs: strList(s.globs, `suite ${s.id}: globs`),
      parser,
      junit: typeof s.junit === 'string' && s.junit.trim() ? s.junit.trim() : null,
      cost,
      exclusive: s.exclusive === true,
      parallelSafe: s.parallelSafe === true,
      timeoutMin,
      retry,
      needs: { port, service: typeof needs.service === 'string' ? needs.service : null }
    });
  }
  /** @type {Delegate|null} */
  let delegate = null;
  if (c.delegate != null) {
    if (!isObj(c.delegate) || typeof c.delegate.cmd !== 'string' || !c.delegate.cmd.trim()) throw new Error('delegate must be null or {cmd, args, parser}');
    delegate = {
      cmd: c.delegate.cmd.trim(),
      args: typeof c.delegate.args === 'string' ? c.delegate.args : '--range {base}..{head}',
      argsBase: typeof c.delegate.argsBase === 'string' ? c.delegate.argsBase : null,
      argsChanged: typeof c.delegate.argsChanged === 'string' ? c.delegate.argsChanged : '',
      argsAll: typeof c.delegate.argsAll === 'string' ? c.delegate.argsAll : '',
      // Put in front of the arguments of a run a CI job asks for, e.g.
      // "--release {release}" with `bct run … --var release=<id>`.
      ciArgs: typeof c.delegate.ciArgs === 'string' ? c.delegate.ciArgs : '',
      parser: c.delegate.parser ?? 'lines',
      timeoutMin: typeof c.delegate.timeoutMin === 'number' && c.delegate.timeoutMin > 0 ? Math.min(c.delegate.timeoutMin, 240) : 30
    };
  }
  if (!suites.length && !delegate) throw new Error('a config needs at least one suite, or a delegate');
  const select = isObj(c.select) ? c.select : {};
  return {
    version: 1,
    setup: { install: setup.install ? String(setup.install).trim() : null, when: strList(setup.when, 'setup.when') },
    workspace,
    links: strList(c.links, 'links'),
    concurrency,
    suites,
    select: { default: select.default === 'all' ? 'all' : 'changed', fullOn: strList(select.fullOn, 'select.fullOn') },
    delegate
  };
}

/** Same as normalizeConfig, as a result instead of a throw. @param {unknown} input */
export function validateConfig(input) {
  try { return { ok: /** @type {const} */ (true), config: normalizeConfig(input) }; }
  catch (e) { return { ok: /** @type {const} */ (false), why: /** @type {Error} */ (e).message }; }
}

/**
 * The hash the operator confirms (§4): every command berth-control would run
 * for this project, and the files it would link in. Changing any of them
 * needs a new confirmation; changing a glob or a timeout does not.
 * @param {TestConfig} cfg
 */
export function confirmedHash(cfg) {
  const material = {
    install: cfg.setup.install,
    links: [...cfg.links].sort(),
    workspace: cfg.workspace,
    suites: cfg.suites.map((s) => [s.id, s.cmd, s.cost]).sort(),
    delegate: cfg.delegate ? [cfg.delegate.cmd, cfg.delegate.args, cfg.delegate.argsBase, cfg.delegate.argsChanged, cfg.delegate.argsAll, cfg.delegate.ciArgs || null] : null
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

/** The hash an impact map is valid for: its suite's command. @param {string} cmd */
export function cmdHash(cmd) {
  return createHash('sha256').update(String(cmd).trim()).digest('hex').slice(0, 16);
}

/** A --var name and value (they go into a confirmed command's arguments, so
 *  nothing a shell would read as syntax). */
export const VAR_NAME = /^[a-z][a-z0-9_]{0,30}$/;
export const VAR_VALUE = /^[A-Za-z0-9._:\/@+=-]{1,200}$/;

/**
 * Fill {base}, {head} and {name} placeholders. Throws when one is left.
 * @param {string} tpl @param {Record<string,string|null|undefined>} values
 */
export function fillTemplate(tpl, values) {
  const out = String(tpl ?? '').replace(/\{([a-z][a-z0-9_]*)\}/g, (m, k) => {
    const v = values[k];
    if (v == null || v === '') throw new Error(`the arguments need {${k}}: pass --var ${k}=<value>`);
    if (!VAR_VALUE.test(String(v))) throw new Error(`{${k}} must match ${VAR_VALUE}`);
    return String(v);
  });
  return out.trim();
}

/**
 * The project's own file, read-only.
 * @param {string} root
 * @returns {{exists:boolean, path:string, config:TestConfig|null, error:string|null, raw:string|null}}
 */
export function readProjectFile(root) {
  const path = join(root, PROJECT_FILE);
  if (!existsSync(path)) return { exists: false, path, config: null, error: null, raw: null };
  let raw = null;
  try {
    raw = readFileSync(path, 'utf8');
    return { exists: true, path, config: normalizeConfig(JSON.parse(raw)), error: null, raw };
  } catch (e) {
    return { exists: true, path, config: null, error: /** @type {Error} */ (e).message, raw };
  }
}
