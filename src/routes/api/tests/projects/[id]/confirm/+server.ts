import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireOperator } from '$lib/server/test-ops/caller.js';
import { confirmProject } from '$lib/server/test-ops/registry.js';
import { queueImpactIfStale } from '$lib/server/test-ops/triggers.js';

// POST /api/tests/projects/:id/confirm — the operator confirms the project's
// suite commands (code, as an app's start_cmd is) and it is enabled (§4).
// Impact maps built for commands that changed are rebuilt (§6 v2).

export const POST: RequestHandler = async (event) => {
  const op = requireOperator(event);
  const id = Number(event.params.id);
  const r = confirmProject(id, op.login);
  if (!r.ok) throw error(409, r.why);
  let impact_run: number | null = null;
  try {
    impact_run = await queueImpactIfStale(id);
  } catch {
    /* the confirmation stands; maps rebuild nightly */
  }
  return json({ ok: true, impact_run });
};
