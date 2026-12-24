import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_projects, test_runs } from '$lib/server/db/schema.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { createRun, RunRefused, statusLines, type Mode } from '$lib/server/test-ops/runs.js';

// POST /api/tests/runs  {project, mode: changed|range|base|suites|all, range?, base?, suites?, reason?}
//   → {id, needs_approval, text} · {nothing: true, text} · 409 {error, fallback_ok}
// GET  /api/tests/runs?project=&limit=   → {lines} (bct status) — the portal adds &format=json
// Docs: docs/test-ops-spec.md §9.

export const POST: RequestHandler = async (event) => {
  const who = caller(event);
  const b = (await event.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || (typeof b.project !== 'string' && typeof b.project !== 'number')) throw error(400, 'project (a path or an id) is required');
  const mode = (typeof b.mode === 'string' ? b.mode : 'changed') as Mode;
  const suites = Array.isArray(b.suites) ? b.suites.filter((s): s is string => typeof s === 'string') : [];
  // An agent asks as an agent; the portal's Run button is the operator.
  const reason = who.kind === 'agent' ? (b.reason === 'git' || b.reason === 'ci' ? b.reason : 'agent') : typeof b.reason === 'string' ? b.reason : 'ui';
  // {name} values for a delegate's confirmed argument templates (bct --var).
  const vars = b.vars && typeof b.vars === 'object' && !Array.isArray(b.vars) ? (b.vars as Record<string, string>) : undefined;
  // Coverage runs (impact maps) are the operator's: they rebuild what selection trusts.
  const coverage = who.kind === 'operator' && b.coverage === true;
  try {
    const r = await createRun({
      project: b.project as string | number,
      mode,
      range: typeof b.range === 'string' ? b.range : null,
      base: typeof b.base === 'string' ? b.base : null,
      suites,
      reason,
      vars,
      coverage,
      requested_by: who.kind === 'agent' ? who.session ?? 'agent' : who.login
    });
    return json(r);
  } catch (e) {
    if (e instanceof RunRefused) return json({ error: e.message, fallback_ok: e.fallbackOk }, { status: e.status });
    throw e;
  }
};

export const GET: RequestHandler = async (event) => {
  const who = caller(event);
  const limit = Math.min(200, Math.max(1, Number(event.url.searchParams.get('limit')) || 5));
  const project = event.url.searchParams.get('project');
  if (event.url.searchParams.get('format') === 'json' && who.kind === 'operator') {
    const status = event.url.searchParams.get('status');
    const rows = db
      .select({ run: test_runs, name: test_projects.name })
      .from(test_runs)
      .innerJoin(test_projects, eq(test_runs.project_id, test_projects.id))
      .where(status ? inArray(test_runs.status, status.split(',')) : undefined)
      .orderBy(desc(test_runs.id))
      .limit(limit)
      .all();
    return json({ runs: rows.map(({ run, name }) => ({ ...run, project_name: name, config_json: undefined })) });
  }
  return json({ lines: await statusLines(project, Math.min(20, limit)) });
};
