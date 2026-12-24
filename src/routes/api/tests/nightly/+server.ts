import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireOperator } from '$lib/server/test-ops/caller.js';
import { nightlyTick } from '$lib/server/test-ops/triggers.js';

// POST /api/tests/nightly — start the nightly set now (operator), whatever
// the hour and whether nightly runs are on. → {runs: [ids]}

export const POST: RequestHandler = async (event) => {
  requireOperator(event);
  return json({ runs: await nightlyTick(new Date(), true) });
};
