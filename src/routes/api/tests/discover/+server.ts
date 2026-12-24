import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireOperator } from '$lib/server/test-ops/caller.js';
import { discover } from '$lib/server/test-ops/registry.js';

// POST /api/tests/discover — scan Claude Code history and the apps table now.

export const POST: RequestHandler = async (event) => {
  requireOperator(event);
  return json(await discover());
};
