import { json, error } from '@sveltejs/kit';
import { basename, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';
import { inspectPath, type Subapp } from '$lib/server/monorepo-detector.js';
import { suggestPort } from '$lib/server/port-picker.js';

// POST /api/apps/:id/register-new-subapps
//
// Bulk-register the subapps a monorepo root has detected-but-not-yet-imported.
// The dashboard shows an "↑N new subapps" badge on monorepo cards when
// repo_states.new_subapp_paths is non-empty; clicking Register fires this
// endpoint, which:
//
//   1. Re-runs inspectPath on the parent — the stored path list is a hint,
//      but the on-disk state is the source of truth. Handles the case where
//      subapps got created/deleted between fetch and click.
//   2. For each detected subapp not already registered (parent_id != rootId):
//      inserts a new apps row inheriting kind/start_cmd from the inspector
//      and getting a fresh port from suggestPort.
//   3. Clears repo_states.new_subapp_paths so the badge disappears.
//
// Response: { registered: number, created: string[] }  ← ids inserted
//           (matches the shape the client already expects in +page.svelte)

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'app'
  );
}

/** Pick an id from the slugified name; if it collides, append -2, -3, ... */
function pickId(name: string): string {
  const base = slugify(name);
  let id = base;
  let n = 2;
  while (db.select().from(schema.apps).where(eq(schema.apps.id, id)).get()) {
    id = `${base}-${n++}`;
    if (n > 999) throw error(500, `could not allocate a unique id for ${name}`);
  }
  return id;
}

interface ScriptShape {
  hasDev: boolean;
  hasStart: boolean;
}

/** Inspect a subapp's package.json for the literal `dev` and `start`
 *  scripts. The distinction matters: turbo/pnpm/etc. `run dev` at the
 *  monorepo root only invokes the LITERAL `dev` task, so a subapp with
 *  only `start` is silently skipped and won't come up when the operator
 *  starts the root. We mark such subapps as standalone in `notes`. */
function readScriptShape(subappPath: string): ScriptShape {
  const pkgPath = resolve(subappPath, 'package.json');
  if (!existsSync(pkgPath)) return { hasDev: false, hasStart: false };
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const scripts = pkg?.scripts;
    if (!scripts || typeof scripts !== 'object') {
      return { hasDev: false, hasStart: false };
    }
    return {
      hasDev: typeof scripts.dev === 'string',
      hasStart: typeof scripts.start === 'string'
    };
  } catch {
    return { hasDev: false, hasStart: false };
  }
}

export const POST: RequestHandler = async ({ params, locals }) => {
  if (isDemoMode()) throw error(403, 'demo mode is read-only');
  if (!locals.user) throw error(401, 'auth required');

  const parent = db
    .select()
    .from(schema.apps)
    .where(eq(schema.apps.id, params.id))
    .get();
  if (!parent) throw error(404, 'unknown app');
  if (!parent.is_monorepo) {
    throw error(400, `${parent.id} is not a monorepo root`);
  }

  const info = inspectPath(parent.project_path);
  if (!info.isMonorepo) {
    // Root claims monorepo but disk disagrees — bail with the observation
    // rather than silently importing nothing. Lets the user notice a
    // renamed/removed workspace root.
    throw error(409, 'parent project no longer looks like a monorepo on disk');
  }

  const known = new Set(
    db
      .select({ p: schema.apps.project_path })
      .from(schema.apps)
      .where(eq(schema.apps.parent_id, parent.id))
      .all()
      .map((r) => r.p)
  );
  const fresh: Subapp[] = info.subapps.filter((s) => !known.has(s.path));

  const created: string[] = [];
  const skipped: string[] = [];
  for (const sub of fresh) {
    const name = sub.name || basename(sub.path);
    const shape = readScriptShape(sub.path);

    // No runnable script at all → skip. Registering would create a row
    // whose Start button always fails; better to leave it out and log why.
    if (!shape.hasDev && !shape.hasStart) {
      db.insert(schema.events)
        .values({
          app_id: parent.id,
          user_login: locals.user?.login ?? null,
          level: 'info',
          msg: `skipped ${sub.path}: no dev or start script in package.json`
        })
        .run();
      skipped.push(sub.path);
      continue;
    }

    // If the parent uses turbo (or any orchestrator that fans out on
    // `dev`) and this subapp has ONLY `start`, running the parent's
    // start won't cover it. Register with `bun run start` and flag it
    // as standalone in notes so the dashboard can surface a warning /
    // the operator knows to click Start on this row separately.
    const standalone = !shape.hasDev && shape.hasStart;
    const startCmd = standalone ? 'bun run start' : (sub.start_cmd ?? 'bun run dev');
    const notes = standalone
      ? 'standalone (not in parent dev graph — no `dev` script)'
      : null;

    const id = pickId(name);
    const port = await suggestPort(sub.path, sub.kind);

    db.insert(schema.apps)
      .values({
        id,
        name,
        project_path: sub.path,
        port,
        kind: sub.kind,
        start_cmd: startCmd,
        parent_id: parent.id,
        hidden: false,
        is_monorepo: false,
        notes
      })
      .run();
    db.insert(schema.events)
      .values({
        app_id: id,
        user_login: locals.user?.login ?? null,
        level: 'info',
        msg: standalone
          ? `registered as standalone subapp of ${parent.id} (only \`start\` script; won't come up under parent \`dev\`)`
          : `registered as subapp of ${parent.id} from ${sub.path}`
      })
      .run();
    created.push(id);
  }

  // Reset the "new subapps" hint so the ↑N badge clears. If new ones appear
  // later (post next fetch), detectNewSubapps repopulates the field.
  if (created.length > 0) {
    db.update(schema.repo_states)
      .set({ new_subapp_paths: null })
      .where(eq(schema.repo_states.app_id, parent.id))
      .run();
  }

  return json({ registered: created.length, created, skipped });
};
