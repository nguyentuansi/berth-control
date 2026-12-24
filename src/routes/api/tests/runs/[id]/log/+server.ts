import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { countBytes, grepLog, sliceLog, suiteLogPath } from '$lib/server/test-ops/runs.js';

// GET /api/tests/runs/:id/log?suite=&grep=&max=40 → {text}: matching lines
// only, ≤ 40 (§9). Never a whole log to an agent.
// The portal's viewer: ?suite=&offset=&limit=(≤ 2000)[&grep=] → {lines, total, matched}.

const MAX_SLICE = 2000;

export const GET: RequestHandler = async (event) => {
  const who = caller(event);
  const id = Number(event.params.id);
  const suite = event.url.searchParams.get('suite') ?? '';
  if (!Number.isInteger(id) || !suite) throw error(400, 'run id and suite are required');
  const path = suiteLogPath(id, suite);
  if (!path) throw error(404, `run #${id} has no suite ${suite}`);
  const grep = event.url.searchParams.get('grep');
  let re: RegExp | null = null;
  if (grep) {
    try {
      re = new RegExp(grep, 'i');
    } catch (e) {
      throw error(400, `bad grep: ${(e as Error).message}`);
    }
  }
  if (who.kind === 'operator' && event.url.searchParams.has('offset')) {
    const offset = Math.max(0, Number(event.url.searchParams.get('offset')) || 0);
    const limit = Math.min(MAX_SLICE, Math.max(1, Number(event.url.searchParams.get('limit')) || 500));
    return json(await sliceLog(path, offset, limit, re));
  }
  if (!re) throw error(400, 'grep is required: a whole log is never returned (bct log <run> <suite> --grep <re>)');
  const max = Math.min(40, Math.max(1, Number(event.url.searchParams.get('max')) || 40));
  const text = await grepLog(path, re, max, `#${id} ${suite}`);
  if (who.kind === 'agent') countBytes(id, text);
  return json({ text });
};
