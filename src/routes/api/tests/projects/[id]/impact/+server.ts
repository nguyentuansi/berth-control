import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller, requireOperator } from '$lib/server/test-ops/caller.js';
import { getProject } from '$lib/server/test-ops/registry.js';
import { impactStatus } from '$lib/server/test-ops/impact.js';
import { createRun, RunRefused } from '$lib/server/test-ops/runs.js';

// GET  /api/tests/projects/:id/impact → the impact maps and the untested files (≤ 300 listed).
// POST /api/tests/projects/:id/impact → run every free suite with V8 coverage
//      on and rebuild the maps (operator). docs/test-ops-spec.md §6 v2, P5.

export const GET: RequestHandler = async (event) => {
  caller(event);
  const p = getProject(Number(event.params.id));
  if (!p) throw error(404, 'no such project');
  return json(await impactStatus(p, 300));
};

export const POST: RequestHandler = async (event) => {
  const op = requireOperator(event);
  try {
    const r = await createRun({ project: Number(event.params.id), mode: 'all', reason: 'impact', requested_by: op.login, coverage: true });
    return json(r);
  } catch (e) {
    if (e instanceof RunRefused) return json({ error: e.message }, { status: e.status });
    throw e;
  }
};
