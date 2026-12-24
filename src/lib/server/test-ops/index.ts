import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ensureToken } from './caller.js';
import { discover, writeEnabledCache } from './registry.js';
import { ensureWorker, startWorkerWatchdog } from './worker.js';
import { importExecRecords } from './exec-import.js';
import { startNotifier } from './notifier.js';
import { startRetention } from './retention.js';
import { startTriggers } from './triggers.js';
import { SERVER_FILE } from '../../../../tools/test-ops/lib/paths.mjs';

// Test Ops boot (docs/test-ops-spec.md): the CLI's token, where this server
// answers (for bct), the enabled-projects file (for the hook), discovery,
// the test worker and its watchdog, the capture-mode import, the red-run
// notifier and log retention. Each step logs on the green path.

const DISCOVER_EVERY_MS = 10 * 60_000;
const IMPORT_EVERY_MS = 30_000;
let started = false;

export function startTestOps(): void {
  if (started) return;
  started = true;
  try {
    ensureToken();
    const port = Number(process.env.PORT) || 5202;
    const host = process.env.HOST && process.env.HOST !== '0.0.0.0' && process.env.HOST !== '::' ? process.env.HOST : '127.0.0.1';
    mkdirSync(dirname(SERVER_FILE), { recursive: true });
    writeFileSync(SERVER_FILE, JSON.stringify({ url: `http://${host}:${port}`, pid: process.pid, started_at: new Date().toISOString() }) + '\n');
    writeEnabledCache();
    const w = ensureWorker();
    startWorkerWatchdog();
    startNotifier();
    startRetention();
    startTriggers();
    console.log(`[berth] test-ops: token ready, answering bct at http://${host}:${port}, worker ${w.running ? `pid ${w.pid}${w.started ? ' (started)' : ' (already running)'}` : 'NOT running'}`);
  } catch (e) {
    console.warn('[berth] test-ops: boot step failed:', (e as Error).message);
  }
  const rescan = () =>
    discover()
      .then((r) => console.log(`[berth] test-ops: discovery: ${r.found} project(s) seen, +${r.inserted} new, ${r.archived} archived, ${r.restored} restored`))
      .catch((e) => console.warn('[berth] test-ops: discovery failed:', (e as Error).message));
  void rescan();
  setInterval(rescan, DISCOVER_EVERY_MS).unref();
  const importNow = () => importExecRecords().catch((e) => console.warn('[berth] test-ops: capture-mode import failed:', (e as Error).message));
  setTimeout(importNow, 5_000).unref();
  setInterval(importNow, IMPORT_EVERY_MS).unref();
}
