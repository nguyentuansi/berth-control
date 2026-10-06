import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireAdmin } from '$lib/server/auth.js';
import { db } from '$lib/server/db/index.js';
import { events } from '$lib/server/db/schema.js';
import { broadcastNotification } from '$lib/server/monitor/web-push.js';

// POST /api/monitor/notify  { title, body, tag? }
//
// Tell the operator something: one row in `events`, one push to every
// subscribed device. berth-control is where this machine's alerts go, so a
// service that is not one of its apps reports here instead of growing a
// notification channel of its own — berth's production server does, when it
// limits itself and restarts.
//
// Admin only. A request from loopback with no Tailscale header is the OS
// user (see tailscale.ts), which is how another process on this machine
// calls it. The push is best-effort: with no contact configured or no device
// subscribed, the event row is still written and the response says
// `sent: 0`.

const MAX_TITLE = 100;
const MAX_BODY = 300;

export const POST: RequestHandler = async ({ request, locals }) => {
  const user = requireAdmin(locals);
  const body = (await request.json().catch(() => null)) as {
    title?: unknown;
    body?: unknown;
    tag?: unknown;
  } | null;
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const text = typeof body?.body === 'string' ? body.body.trim() : '';
  if (!title || !text) throw error(400, 'title and body are required, both strings');
  if (title.length > MAX_TITLE || text.length > MAX_BODY) {
    throw error(400, `title is at most ${MAX_TITLE} characters, body ${MAX_BODY}`);
  }
  const tag = typeof body?.tag === 'string' && body.tag.trim() ? body.tag.trim().slice(0, 60) : 'notify';

  db.insert(events)
    .values({ app_id: null, user_login: user.login, level: 'warn', msg: `${title}: ${text}` })
    .run();
  const result = await broadcastNotification({ title, body: text, tag });
  return json({ ok: true, ...result });
};
