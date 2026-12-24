import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller, requireOperator } from '$lib/server/test-ops/caller.js';
import { readSettings, writeSettings } from '$lib/server/test-ops/settings.js';

export const GET: RequestHandler = async (event) => {
  caller(event);
  return json({ settings: readSettings() });
};

export const PUT: RequestHandler = async (event) => {
  requireOperator(event);
  const r = writeSettings(await event.request.json().catch(() => null));
  if (!r.ok) throw error(400, r.why);
  return json(r);
};
