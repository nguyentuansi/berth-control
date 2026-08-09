import { json, error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';

// POST /api/apps/:id/visibility { visibility: 'private'|'invited'|'public' }
//
// Flip the app's visibility mode. Enforcement lives elsewhere (identify +
// tailnet route gating); this endpoint only mutates the flag and emits an
// audit event so the change is visible in the events log.
//
// Auth: admin OR the app's owner. Only admin may set 'public' — that's the
// widest mode (anyone signed in) and is not delegable to a non-admin owner.

const KINDS = new Set(['private', 'invited', 'public'] as const);

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (isDemoMode()) throw error(403, 'demo mode is read-only');
  if (!locals.user) throw error(401, 'auth required');

  let body: { visibility?: unknown };
  try {
    body = await request.json();
  } catch {
    throw error(400, 'body must be JSON');
  }
  const next = String(body.visibility ?? '');
  if (!KINDS.has(next as 'private' | 'invited' | 'public')) {
    throw error(400, `visibility must be one of ${[...KINDS].join(', ')}`);
  }

  const app = db.select().from(schema.apps).where(eq(schema.apps.id, params.id)).get();
  if (!app) throw error(404, 'unknown app');

  const isOwner = !!app.owner_login && app.owner_login === locals.user.login;
  const isAdmin = locals.user.role === 'admin';
  if (!isAdmin && !isOwner) throw error(403, 'not allowed');
  if (next === 'public' && !isAdmin) {
    throw error(403, 'only admins may set public visibility');
  }

  if (app.visibility === next) {
    return json({ ok: true, visibility: next, changed: false });
  }

  db.update(schema.apps)
    .set({ visibility: next as 'private' | 'invited' | 'public', updated_at: new Date() })
    .where(eq(schema.apps.id, params.id))
    .run();
  db.insert(schema.events)
    .values({
      app_id: params.id,
      user_login: locals.user.login,
      level: 'info',
      msg: `visibility ${app.visibility} → ${next}`
    })
    .run();

  return json({ ok: true, visibility: next, changed: true });
};
