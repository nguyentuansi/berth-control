import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { test_failures, test_runs, test_suite_runs } from '../db/schema.js';
import { upsertProject } from './registry.js';
import { EXEC_DIR } from '../../../../tools/test-ops/lib/paths.mjs';
import { clip, formatExecText } from '../../../../tools/test-ops/lib/caps.mjs';

// Test Ops: capture-mode records (bct exec, docs/test-ops-spec.md §9) are
// written to disk by the CLI, with or without berth-control. This imports the
// finished ones as runs, so the portal shows them and counts what they saved.
// A record is imported once (exec_id is unique); the bytes the agent was sent
// keep being brought up to date for two days, as bct wait / bct log add to them.

const ID = /^e-[a-z0-9]+-[a-f0-9]{4}$/;
const REFRESH_MS = 2 * 86_400_000;

function readJson(p: string): any {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

let busy = false;
export async function importExecRecords(only?: string): Promise<number> {
  if (busy) return 0;
  busy = true;
  let imported = 0;
  try {
    let ids: string[] = [];
    try {
      ids = only ? [only] : readdirSync(EXEC_DIR);
    } catch {
      return 0;
    }
    for (const id of ids.filter((i) => ID.test(i))) {
      const dir = join(EXEC_DIR, id);
      const done = readJson(join(dir, 'done.json'));
      if (!done) continue;
      const printed = readJson(join(dir, 'printed.json')) ?? { bytes: 0 };
      const existing = db.select({ id: test_runs.id, bytes: test_runs.bytes_returned_to_agent }).from(test_runs).where(eq(test_runs.exec_id, id)).get();
      if (existing) {
        if (existing.bytes !== printed.bytes && Date.now() - (done.finished_at ?? 0) < REFRESH_MS) {
          db.update(test_runs).set({ bytes_returned_to_agent: printed.bytes }).where(eq(test_runs.id, existing.id)).run();
        }
        continue;
      }
      const rec = readJson(join(dir, 'record.json'));
      if (!rec?.cwd) continue;
      const project = await upsertProject(rec.cwd, 'exec', rec.started_at ?? null);
      const status = done.exit_code === 0 ? 'passed' : 'failed';
      const parsed = done.parsed ?? {};
      db.transaction((tx) => {
        const run = tx
          .insert(test_runs)
          .values({
            project_id: project.id,
            ref_spec: JSON.stringify({ mode: 'exec' }),
            ref_label: clip(`exec: ${rec.cmd}`, 80),
            reason: 'agent',
            priority: 0,
            requested_by: rec.session ?? null,
            status,
            exec_id: id,
            note: [rec.note, done.stopped].filter(Boolean).join(' · ') || null,
            summary_text: formatExecText({ id, ...done }, parsed),
            bytes_returned_to_agent: printed.bytes ?? 0,
            log_bytes: done.log_bytes ?? 0,
            created_at: new Date(rec.started_at ?? Date.now()),
            started_at: new Date(rec.started_at ?? Date.now()),
            finished_at: new Date(done.finished_at ?? Date.now())
          })
          .returning({ id: test_runs.id })
          .get();
        const sr = tx
          .insert(test_suite_runs)
          .values({
            run_id: run.id,
            suite_id: 'exec',
            status: done.stopped ? 'error' : status,
            duration_ms: done.duration_ms ?? null,
            passed: parsed.passed ?? null,
            failed: parsed.failed ?? null,
            skipped: parsed.skipped ?? null,
            summary_line: clip(done.stopped ?? parsed.last ?? '', 300),
            parser: parsed.parser ?? null,
            log_path: join(dir, 'out.log'),
            log_bytes: done.log_bytes ?? null,
            started_at: new Date(rec.started_at ?? Date.now()),
            finished_at: new Date(done.finished_at ?? Date.now())
          })
          .returning({ id: test_suite_runs.id })
          .get();
        for (const f of (parsed.failures ?? []).slice(0, 50)) {
          tx.insert(test_failures).values({ suite_run_id: sr.id, name: f.name ?? null, file: f.file ?? null, line: f.line ?? null, message: clip(f.message ?? '', 300) }).run();
        }
      });
      imported++;
    }
  } finally {
    busy = false;
  }
  return imported;
}
