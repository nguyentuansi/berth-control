import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types.js';
import { asc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_failures, test_suite_runs } from '$lib/server/db/schema.js';
import { viewRun } from '$lib/server/test-ops/runs.js';

export const load: PageServerLoad = async ({ params }) => {
  const v = viewRun(Number(params.id));
  if (!v) throw error(404, 'No such run');
  const failures = db
    .select({ suite_id: test_suite_runs.suite_id, name: test_failures.name, file: test_failures.file, line: test_failures.line, message: test_failures.message })
    .from(test_failures)
    .innerJoin(test_suite_runs, eq(test_failures.suite_run_id, test_suite_runs.id))
    .where(eq(test_suite_runs.run_id, v.run.id))
    .orderBy(asc(test_suite_runs.id), asc(test_failures.id))
    .all();
  const { config_json, ...run } = v.run;
  let spends: string[] = [];
  try {
    const cfg = JSON.parse(config_json ?? '{}');
    const wanted: string[] = JSON.parse(v.run.suites_json ?? '[]');
    spends = (cfg.suites ?? []).filter((s: { id: string; cost: string }) => s.cost === 'spends' && wanted.includes(s.id)).map((s: { id: string }) => s.id);
  } catch {
    /* an imported capture-mode run has no config */
  }
  return {
    run,
    project: { id: v.project.id, name: v.project.name, realpath: v.project.realpath },
    suites: v.suites.map((s) => ({ ...s, log_path: undefined, hasLog: !!s.log_path })),
    failures,
    text: v.text,
    done: v.done,
    spends
  };
};
