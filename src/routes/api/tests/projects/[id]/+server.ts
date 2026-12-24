import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { caller, requireOperator } from '$lib/server/test-ops/caller.js';
import { effectiveConfig, getProject, repropose, setOverride, setProjectState, setTriggerGit } from '$lib/server/test-ops/registry.js';

// GET   /api/tests/projects/:id → the project, its effective config, source and confirmation.
// PATCH /api/tests/projects/:id {state?: paused|enabled|discovered, override?: <config>|null, repropose?: true, trigger_git?: bool} (operator)

export const GET: RequestHandler = async (event) => {
  caller(event);
  const p = getProject(Number(event.params.id));
  if (!p) throw error(404, 'no such project');
  const eff = effectiveConfig(p);
  return json({ project: p, effective: eff });
};

export const PATCH: RequestHandler = async (event) => {
  const op = requireOperator(event);
  const id = Number(event.params.id);
  const b = (await event.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) throw error(400, 'a JSON body is required');
  if ('override' in b) {
    const r = setOverride(id, b.override ?? null, op.login);
    if (!r.ok) throw error(400, r.why);
  }
  if (b.repropose === true) {
    const r = repropose(id);
    if (!r.ok) throw error(400, r.why);
  }
  if (typeof b.trigger_git === 'boolean') {
    const r = await setTriggerGit(id, b.trigger_git, op.login);
    if (!r.ok) throw error(400, r.why);
  }
  if (typeof b.state === 'string') {
    if (!['paused', 'enabled', 'discovered'].includes(b.state)) throw error(400, 'state must be paused, enabled or discovered');
    const r = setProjectState(id, b.state as 'paused' | 'enabled' | 'discovered', op.login);
    if (!r.ok) throw error(409, r.why);
  }
  const p = getProject(id);
  if (!p) throw error(404, 'no such project');
  return json({ ok: true, project: p, effective: effectiveConfig(p) });
};
