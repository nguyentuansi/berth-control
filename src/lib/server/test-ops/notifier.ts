import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { events, test_projects, test_runs, test_suite_runs } from '../db/schema.js';
import { broadcastNotification } from '../monitor/web-push.js';
import { readSettings } from './settings.js';

// Test Ops: a red run pushes one notification (docs/test-ops-spec.md §11):
//   "<project>: 2 suites failed (unit, e2e)"
// The same red signature on the same project is sent at most once an hour.
// Only engine runs: a capture-mode command is an agent's own loop (a type
// check it is fixing), and a push per attempt would be noise.
// A run that finished more than 10 minutes before it is seen here (caught up
// after berth-control was away) is recorded and not pushed, like the
// governor's news (supervisor.ts GOVERNOR_NEWS_MS).

const EVERY_MS = 5_000;
const FRESH_MS = 10 * 60_000;
const DEDUPE_MS = 60 * 60_000;

async function tick() {
  const pending = db
    .select({ run: test_runs, name: test_projects.name })
    .from(test_runs)
    .innerJoin(test_projects, eq(test_runs.project_id, test_projects.id))
    .where(and(inArray(test_runs.status, ['failed', 'error']), isNull(test_runs.notify_result), isNull(test_runs.exec_id)))
    .orderBy(test_runs.id)
    .limit(20)
    .all();
  if (!pending.length) return;
  const settings = readSettings();
  for (const { run, name } of pending) {
    const failed = db
      .select({ id: test_suite_runs.suite_id })
      .from(test_suite_runs)
      .where(and(eq(test_suite_runs.run_id, run.id), inArray(test_suite_runs.status, ['failed', 'error'])))
      .all()
      .map((r) => r.id);
    const signature = [...new Set(failed)].sort().join(',') || run.status;
    const mark = (result: string) =>
      db.update(test_runs).set({ signature, notify_result: result, notified_at: result === 'pushed' ? new Date() : null }).where(eq(test_runs.id, run.id)).run();
    if (!settings.notify) { mark('off'); continue; }
    if (!run.finished_at || Date.now() - run.finished_at.getTime() > FRESH_MS) { mark('stale'); continue; }
    const recent = db
      .select({ id: test_runs.id })
      .from(test_runs)
      .where(and(eq(test_runs.project_id, run.project_id), eq(test_runs.signature, signature), eq(test_runs.notify_result, 'pushed'), gt(test_runs.notified_at, new Date(Date.now() - DEDUPE_MS)), ne(test_runs.id, run.id)))
      .get();
    if (recent) { mark('suppressed'); continue; }
    const n = failed.length;
    const title = `${name}: ${n ? `${n} suite${n === 1 ? '' : 's'} failed` : `run ${run.status}`}`.slice(0, 100);
    const body = (n ? `(${failed.join(', ')}) · ` : '') + `#${run.id} ${run.ref_label}`;
    mark('pushed');
    db.insert(events).values({ app_id: null, level: 'warn', msg: `test-ops: ${title} ${body}`.slice(0, 500) }).run();
    try {
      await broadcastNotification({ title, body: body.slice(0, 300), tag: `test-ops-${run.project_id}` } as Parameters<typeof broadcastNotification>[0]);
    } catch (e) {
      console.warn('[berth] test-ops: push failed (the event row is the record):', (e as Error).message);
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
export function startNotifier(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    tick()
      .catch((e) => console.warn('[berth] test-ops: notifier:', (e as Error).message))
      .finally(() => (running = false));
  }, EVERY_MS);
  timer.unref();
}
