import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireOperator } from '$lib/server/test-ops/caller.js';
import { approveRun } from '$lib/server/test-ops/runs.js';

// POST /api/tests/runs/:id/approve — a run with a suite that spends (model
// turns, paid APIs, credits) waits for this. Operator only; refused for agents (§9).

export const POST: RequestHandler = async (event) => {
  const op = requireOperator(event);
  const id = Number(event.params.id);
  if (!Number.isInteger(id)) throw error(400, 'a run id is a number');
  const r = approveRun(id, op.login);
  if (!r.ok) throw error(409, r.why);
  return json({ ok: true });
};
