import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { existsSync, statSync } from 'node:fs';
import { asc } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_projects } from '$lib/server/db/schema.js';
import { caller, requireOperator } from '$lib/server/test-ops/caller.js';
import { effectiveConfig, upsertProject, writeEnabledCache } from '$lib/server/test-ops/registry.js';

// GET  /api/tests/projects → {projects: [{id, name, realpath, state, confirmed, source, suites}]}
// POST /api/tests/projects {path} → add by path (operator).

export const GET: RequestHandler = async (event) => {
  caller(event);
  const rows = db.select().from(test_projects).orderBy(asc(test_projects.name)).all();
  return json({
    projects: rows.map((p) => {
      const eff = effectiveConfig(p);
      return {
        id: p.id,
        name: p.name,
        realpath: p.realpath,
        state: p.state,
        confirmed: eff.confirmed,
        source: eff.source,
        error: eff.error,
        suites: eff.config ? (eff.config.delegate ? ['delegate'] : eff.config.suites.map((s) => s.id)) : [],
        last_activity_at: p.last_activity_at
      };
    })
  });
};

export const POST: RequestHandler = async (event) => {
  requireOperator(event);
  const b = (await event.request.json().catch(() => null)) as { path?: unknown } | null;
  const path = typeof b?.path === 'string' ? b.path.trim() : '';
  if (!path.startsWith('/')) throw error(400, 'path must be absolute');
  if (!existsSync(path) || !statSync(path).isDirectory()) throw error(400, `${path} is not a directory`);
  const p = await upsertProject(path, 'manual', null);
  writeEnabledCache();
  return json({ ok: true, id: p.id });
};
