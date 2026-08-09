import { json, error } from '@sveltejs/kit';
import { and, asc, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';

// GET  /api/apps/:id/grants         → { grants: [{user_login, granted_at, granted_by}] }
// POST /api/apps/:id/grants { user_login } → 201 { grant } (idempotent — dupes 409)
//
// Grants are the delegate list for `visibility = 'invited'`: any login
// listed here can see/start/stop the app. The owner (apps.owner_login) is
// implicit and not stored here — a grant for the owner would be a no-op.
//
// Auth: admin OR the app's owner. Viewers get 403.

function loadApp(id: string) {
  return db.select().from(schema.apps).where(eq(schema.apps.id, id)).get();
}

function canManage(
  user: { login: string; role: string } | null | undefined,
  ownerLogin: string | null
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return !!ownerLogin && user.login === ownerLogin;
}

export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, 'auth required');
  const app = loadApp(params.id);
  if (!app) throw error(404, 'unknown app');
  if (!canManage(locals.user, app.owner_login)) throw error(403, 'not allowed');

  const rows = db
    .select({
      user_login: schema.app_grants.user_login,
      granted_at: schema.app_grants.granted_at,
      granted_by: schema.app_grants.granted_by
    })
    .from(schema.app_grants)
    .where(eq(schema.app_grants.app_id, params.id))
    .orderBy(asc(schema.app_grants.granted_at))
    .all();

  return json({
    grants: rows.map((r) => ({
      user_login: r.user_login,
      granted_at: r.granted_at instanceof Date ? r.granted_at.getTime() : r.granted_at,
      granted_by: r.granted_by
    }))
  });
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (isDemoMode()) throw error(403, 'demo mode is read-only');
  if (!locals.user) throw error(401, 'auth required');
  const app = loadApp(params.id);
  if (!app) throw error(404, 'unknown app');
  if (!canManage(locals.user, app.owner_login)) throw error(403, 'not allowed');

  let body: { user_login?: unknown };
  try {
    body = await request.json();
  } catch {
    throw error(400, 'body must be JSON');
  }
  const login = typeof body.user_login === 'string' ? body.user_login.trim() : '';
  if (!login) throw error(400, 'user_login required');

  // Guard: only grant to logins that exist. Prevents dead grants from a
  // typo in the picker or a stale hand-copied login.
  const target = db
    .select({ login: schema.users.login })
    .from(schema.users)
    .where(eq(schema.users.login, login))
    .get();
  if (!target) throw error(400, `no user "${login}"`);

  if (app.owner_login && app.owner_login === login) {
    // Granting to the owner is a no-op — they already have access.
    throw error(409, `${login} is the owner`);
  }

  const existing = db
    .select()
    .from(schema.app_grants)
    .where(
      and(eq(schema.app_grants.app_id, params.id), eq(schema.app_grants.user_login, login))
    )
    .get();
  if (existing) throw error(409, `${login} already has access`);

  const now = new Date();
  db.insert(schema.app_grants)
    .values({
      app_id: params.id,
      user_login: login,
      granted_at: now,
      granted_by: locals.user.login
    })
    .run();
  db.insert(schema.events)
    .values({
      app_id: params.id,
      user_login: locals.user.login,
      level: 'info',
      msg: `granted access to ${login}`
    })
    .run();

  return json(
    {
      grant: {
        user_login: login,
        granted_at: now.getTime(),
        granted_by: locals.user.login
      }
    },
    { status: 201 }
  );
};
