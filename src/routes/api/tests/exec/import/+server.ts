import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller } from '$lib/server/test-ops/caller.js';
import { importExecRecords } from '$lib/server/test-ops/exec-import.js';

// POST /api/tests/exec/import {id} — bct's capture-mode runner says a record
// is finished. berth-control also sweeps the directory every 30 s.

export const POST: RequestHandler = async (event) => {
  caller(event);
  const b = (await event.request.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof b?.id === 'string' && /^e-[a-z0-9]+-[a-f0-9]{4}$/.test(b.id) ? b.id : undefined;
  return json({ imported: await importExecRecords(id) });
};
