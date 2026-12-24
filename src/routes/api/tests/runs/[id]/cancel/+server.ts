import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { cancelRun } from '$lib/server/test-ops/runs.js';

// POST /api/tests/runs/:id/cancel — an agent may cancel (its own run, by
// contract); the portal's Queue page cancels any.

export const POST: RequestHandler = async (event) => {
  const who = caller(event);
  const id = Number(event.params.id);
  if (!Number.isInteger(id)) throw error(400, 'a run id is a number');
  const r = cancelRun(id, who.kind === 'agent' ? `agent ${who.session ?? ''}`.trim() : who.login);
  if (!r.ok) throw error(404, r.why);
  return json(r);
};
