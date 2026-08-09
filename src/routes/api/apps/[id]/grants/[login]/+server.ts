import { json, error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';

// DELETE /api/apps/:id/grants/:login → revoke a delegate.
// Idempotent: revoking a login that never had a grant returns 204 anyway.
// Auth: admin OR the app's owner.

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (isDemoMode()) throw error(403, 'demo mode is read-only');
  if (!locals.user) throw error(401, 'auth required');

  const app = db.select().from(schema.apps).where(eq(schema.apps.id, params.id)).get();
  if (!app) throw error(404, 'unknown app');

  const isOwner = !!app.owner_login && app.owner_login === locals.user.login;
  if (locals.user.role !== 'admin' && !isOwner) throw error(403, 'not allowed');

  const login = decodeURIComponent(params.login);
  const existed = db
    .delete(schema.app_grants)
    .where(
      and(eq(schema.app_grants.app_id, params.id), eq(schema.app_grants.user_login, login))
    )
    .run().changes > 0;

  if (existed) {
    db.insert(schema.events)
      .values({
        app_id: params.id,
        user_login: locals.user.login,
        level: 'info',
        msg: `revoked access from ${login}`
      })
      .run();
  }
  return json({ ok: true, removed: existed });
};
