import type { PageServerLoad } from './$types.js';
import { asc, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_projects, test_runs } from '$lib/server/db/schema.js';
import { workerStatus } from '$lib/server/test-ops/worker.js';
import { readSettings } from '$lib/server/test-ops/settings.js';

export const load: PageServerLoad = async () => {
  const rows = db
    .select({ run: test_runs, name: test_projects.name })
    .from(test_runs)
    .innerJoin(test_projects, eq(test_runs.project_id, test_projects.id))
    .where(inArray(test_runs.status, ['queued', 'running']))
    .orderBy(asc(test_runs.priority), asc(test_runs.id))
    .all()
    .map(({ run, name }) => ({ id: run.id, name, status: run.status, ref_label: run.ref_label, reason: run.reason, created_at: run.created_at, started_at: run.started_at, needs_approval: run.needs_approval, approved_at: run.approved_at, cancel_requested: run.cancel_requested }));
  return { running: rows.filter((r) => r.status === 'running'), queued: rows.filter((r) => r.status === 'queued'), worker: workerStatus(), concurrency: readSettings().concurrency };
};
