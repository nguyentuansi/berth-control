// Test Ops: where its state lives. Everything is under ~/.berth-control,
// berth-control's own directory (CLAUDE.md: file writes outside it do not
// happen). HOME decides it, so a test instance with its own HOME is apart.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export const BC_HOME = join(homedir(), '.berth-control');
/** Suite logs: <project-id>/<run-id>/<suite>.log (§7). */
export const TEST_LOGS = join(BC_HOME, 'test-logs');
/** Capture-mode records: exec/<id>/{record,done,printed}.json + out.log. */
export const EXEC_DIR = join(TEST_LOGS, 'exec');
/** Worktrees of running runs; swept at the worker's start. */
export const WORKTREES = join(BC_HOME, 'test-worktrees');
/** The CLI's token (mode 600), written by berth-control at boot. */
export const TOKEN_PATH = join(BC_HOME, 'bct-token');
/** Test Ops' own files: server.json (where berth-control answers),
 *  enabled.json (what the hook needs), worker.json (the worker's pid). */
export const STATE_DIR = join(BC_HOME, 'test-ops');
export const SERVER_FILE = join(STATE_DIR, 'server.json');
export const ENABLED_FILE = join(STATE_DIR, 'enabled.json');
export const WORKER_FILE = join(STATE_DIR, 'worker.json');
/** The operator's file (bypass_until lives here, §10). */
export const CONFIG_FILE = join(BC_HOME, '.config.json');

/** Where berth-control answers: BCT_URL, else what the running server wrote,
 *  else its documented default. */
export function serverUrl() {
  if (process.env.BCT_URL) return process.env.BCT_URL.replace(/\/+$/, '');
  try {
    const s = JSON.parse(readFileSync(SERVER_FILE, 'utf8'));
    if (typeof s.url === 'string' && s.url) return s.url.replace(/\/+$/, '');
  } catch {
    /* not written yet */
  }
  return 'http://127.0.0.1:5202';
}
