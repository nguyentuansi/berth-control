import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { asc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_failures, test_suite_runs } from '$lib/server/db/schema.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { countBytes, failuresText } from '$lib/server/test-ops/runs.js';

// GET /api/tests/runs/:id/failures?max=5 → {text} (≤ 5 × 300 chars, §9).
// The portal (format=json) gets every stored failure.

export const GET: RequestHandler = async (event) => {
  const who = caller(event);
  const id = Number(event.params.id);
  if (!Number.isInteger(id)) throw error(400, 'a run id is a number');
  if (who.kind === 'operator' && event.url.searchParams.get('format') === 'json') {
    const rows = db
      .select({ suite_id: test_suite_runs.suite_id, name: test_failures.name, file: test_failures.file, line: test_failures.line, message: test_failures.message })
      .from(test_failures)
      .innerJoin(test_suite_runs, eq(test_failures.suite_run_id, test_suite_runs.id))
      .where(eq(test_suite_runs.run_id, id))
      .orderBy(asc(test_suite_runs.id), asc(test_failures.id))
      .all();
    return json({ failures: rows });
  }
  const text = failuresText(id, Number(event.url.searchParams.get('max')) || 5);
  if (text === null) throw error(404, `no run #${id}`);
  if (who.kind === 'agent') countBytes(id, text);
  return json({ text });
};
