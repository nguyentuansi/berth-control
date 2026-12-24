import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { countBytes, waitRun } from '$lib/server/test-ops/runs.js';

// GET /api/tests/runs/:id?wait=<s ≤ 30>&format=text
//   → {id, status, done, exit, text?}. With format=text the capped summary
//   (§9) comes once the run is done; for an agent its bytes are counted.

export const GET: RequestHandler = async (event) => {
  const who = caller(event);
  const id = Number(event.params.id);
  if (!Number.isInteger(id)) throw error(400, 'a run id is a number');
  const v = await waitRun(id, Number(event.url.searchParams.get('wait')) || 0);
  if (!v) throw error(404, `no run #${id}`);
  const wantText = event.url.searchParams.get('format') === 'text';
  const out: Record<string, unknown> = { id, status: v.run.status, done: v.done, exit: v.exit, project: v.project.name };
  if (wantText) {
    out.text = v.text;
    if (who.kind === 'agent' && v.done) countBytes(id, v.text);
  }
  if (who.kind === 'operator' && event.url.searchParams.get('format') === 'json') {
    out.run = { ...v.run, config_json: undefined };
    out.suites = v.suites;
    out.text = v.text;
  }
  return json(out);
};
