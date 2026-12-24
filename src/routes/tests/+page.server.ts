import type { PageServerLoad } from './$types.js';
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_projects, test_runs } from '$lib/server/db/schema.js';
import { effectiveConfig } from '$lib/server/test-ops/registry.js';
import { savedToday } from '$lib/server/test-ops/runs.js';
import { workerStatus } from '$lib/server/test-ops/worker.js';

export const load: PageServerLoad = async () => {
  const projects = db.select().from(test_projects).orderBy(asc(test_projects.name)).all();
  const lastIds = db
    .select({ project_id: test_runs.project_id, id: sql<number>`max(${test_runs.id})` })
    .from(test_runs)
    .groupBy(test_runs.project_id)
    .all();
  const lastRuns = lastIds.length
    ? db.select().from(test_runs).where(inArray(test_runs.id, lastIds.map((r) => r.id))).all()
    : [];
  const lastBy = new Map(lastRuns.map((r) => [r.project_id, r]));
  const rows = projects.map((p) => {
    const eff = effectiveConfig(p);
    const last = lastBy.get(p.id);
    return {
      id: p.id,
      name: p.name,
      realpath: p.realpath,
      state: p.state,
      confirmed: eff.confirmed,
      wasConfirmed: !!p.confirmed_hash,
      source: eff.source,
      error: eff.error,
      suites: eff.config ? (eff.config.delegate ? ['delegate'] : eff.config.suites.map((s) => s.id)) : [],
      last: last ? { id: last.id, status: last.status, ref_label: last.ref_label, created_at: last.created_at, exec: !!last.exec_id } : null,
      last_activity_at: p.last_activity_at
    };
  });
  const waitingRuns = db
    .select({ id: test_runs.id, name: test_projects.name, ref_label: test_runs.ref_label })
    .from(test_runs)
    .innerJoin(test_projects, eq(test_runs.project_id, test_projects.id))
    .where(sql`${test_runs.status} = 'queued' AND ${test_runs.needs_approval} = 1 AND ${test_runs.approved_at} IS NULL`)
    .orderBy(desc(test_runs.id))
    .all();
  const queue = db
    .select({ status: test_runs.status, n: sql<number>`count(*)` })
    .from(test_runs)
    .where(inArray(test_runs.status, ['queued', 'running']))
    .groupBy(test_runs.status)
    .all();
  return {
    projects: rows,
    waitingRuns,
    queue: Object.fromEntries(queue.map((q) => [q.status, q.n])) as Record<string, number>,
    today: savedToday(),
    worker: workerStatus()
  };
};
