import { json, error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';
import { limitsFor, parseLimits, validateLimits, describeLimits } from '$lib/server/limits.js';

// GET /api/apps/:id/limits
//   → { limits: <what the app's own JSON sets, or null>,
//       effective: <what its next start runs under>, summary }
// PUT /api/apps/:id/limits   { limits: {...} | null }
//
// What an app runs under is decided when it STARTS (the governor's flags are
// on its command line), so a change here applies from the next start; the
// response says so. Auth: admin, or the app's owner — the same people who
// may edit its start command, which is the stronger power.

function load(id: string) {
  const app = db.select().from(schema.apps).where(eq(schema.apps.id, id)).get();
  if (!app) throw error(404, 'unknown app');
  const childKinds = db
    .select({ kind: schema.apps.kind })
    .from(schema.apps)
    .where(eq(schema.apps.parent_id, id))
    .all()
    .map((r) => r.kind);
  return { app, childKinds };
}

export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, 'auth required');
  const { app, childKinds } = load(params.id);
  const effective = limitsFor(app, childKinds);
  return json({ limits: parseLimits(app.limits), effective, summary: describeLimits(effective) });
};

export const PUT: RequestHandler = async ({ params, request, locals }) => {
  if (isDemoMode()) throw error(403, 'demo mode is read-only');
  if (!locals.user) throw error(401, 'auth required');
  const { app, childKinds } = load(params.id);
  const isOwner = !!app.owner_login && app.owner_login === locals.user.login;
  if (locals.user.role !== 'admin' && !isOwner) throw error(403, 'not allowed');

  let body: { limits?: unknown };
  try {
    body = await request.json();
  } catch {
    throw error(400, 'body must be JSON');
  }
  if (!('limits' in body)) throw error(400, 'body must be { "limits": {...} } or { "limits": null }');

  let stored: string | null = null;
  if (body.limits !== null) {
    const checked = validateLimits(body.limits);
    if (!checked.ok) throw error(400, checked.why);
    stored = Object.keys(checked.value).length > 0 ? JSON.stringify(checked.value) : null;
  }

  db.update(schema.apps)
    .set({ limits: stored, updated_at: new Date() })
    .where(eq(schema.apps.id, params.id))
    .run();
  const effective = limitsFor({ kind: app.kind, limits: stored }, childKinds);
  db.insert(schema.events)
    .values({
      app_id: params.id,
      user_login: locals.user.login,
      level: 'info',
      msg: `limits set: ${stored ?? 'kind defaults'} → ${describeLimits(effective)} (from the next start)`
    })
    .run();
  return json({
    ok: true,
    limits: parseLimits(stored),
    effective,
    summary: describeLimits(effective),
    appliesFrom: 'the next start'
  });
};
