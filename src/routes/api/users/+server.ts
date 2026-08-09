import { json, error } from '@sveltejs/kit';
import { desc } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';

// GET /api/users
//
// Return every user berth-control knows about. Used by the GrantsModal's
// picker so the operator selects an existing login rather than typing one
// (typos would silently create dead grant rows). No passwords, hashes, or
// session state — just login, role, display_name, and last_seen.
//
// Admin-only: the user directory is a small piece of PII; a viewer trying
// to see who else is in the system doesn't get it.

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.user) throw error(401, 'auth required');
  if (locals.user.role !== 'admin') throw error(403, 'admin only');
  const rows = db
    .select({
      login: schema.users.login,
      role: schema.users.role,
      display_name: schema.users.display_name,
      last_seen: schema.users.last_seen
    })
    .from(schema.users)
    .orderBy(desc(schema.users.last_seen))
    .all();
  return json({ users: rows });
};
