import { json, error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { db, schema } from '$lib/server/db/index.js';
import { isDemoMode } from '$lib/server/demo.js';
import { suggestFix } from '$lib/server/claude-suggest.js';

// POST /api/apps/:id/repo/suggest-fix
//
// Ask Claude Code for a suggestion on a git failure surfaced by the
// pull/fetch endpoints. Read-only: berth-control shells out to `claude -p`
// with Bash/Edit/Write/NotebookEdit/Task tools disabled, so the CLI can
// only produce text. It cannot mutate the repo, matching the project rule
// that berth-control never touches user repos without explicit consent.
//
// Request body: { kind: string, raw_git_error: string, branch?: string }
// Response 200: { ok: true, suggestion, prompt_bytes, elapsed_ms }
// Response 4xx: { ok: false, error, reason }
//
// Rate limiting is handled by the 60s per-call ceiling in claude-suggest.ts;
// the UI's toast lifecycle prevents click-storming in practice.

const KNOWN_KINDS = new Set([
  'uncommitted-changes',
  'untracked-conflict',
  'diverged',
  'merge-conflict',
  'no-default-branch',
  'not-a-repo',
  'network',
  'auth',
  'unknown'
]);

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (isDemoMode()) {
    return json({
      ok: true,
      suggestion:
        'Demo mode — no live suggestion. In a real session Claude Code would answer here.',
      prompt_bytes: 0,
      elapsed_ms: 0
    });
  }
  if (!locals.user) throw error(401, 'auth required');

  let body: {
    kind?: unknown;
    raw_git_error?: unknown;
    branch?: unknown;
    execute?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    throw error(400, 'body must be JSON');
  }

  const kind = typeof body.kind === 'string' ? body.kind : '';
  const rawGitError =
    typeof body.raw_git_error === 'string' ? body.raw_git_error : '';
  const branch = typeof body.branch === 'string' ? body.branch : null;
  const execute = body.execute === true;

  if (!KNOWN_KINDS.has(kind)) throw error(400, `unknown kind: ${kind}`);
  if (!rawGitError.trim()) throw error(400, 'raw_git_error required');

  const app = db
    .select()
    .from(schema.apps)
    .where(eq(schema.apps.id, params.id))
    .get();
  if (!app) throw error(404, 'unknown app');
  if (!app.project_path) throw error(400, 'app has no project_path');

  const r = await suggestFix({
    repoPath: app.project_path,
    attemptedBranch: branch,
    kind,
    rawGitError: rawGitError.slice(0, 8_000),
    execute
  });

  // Event-log every apply-fix invocation (both success and failure) so the
  // audit trail shows berth-control-initiated mutations. Suggest-only calls
  // are silent — reading a hint doesn't change anything.
  if (execute) {
    db.insert(schema.events)
      .values({
        app_id: params.id,
        user_login: locals.user.login,
        level: r.ok ? 'info' : 'warn',
        msg: r.ok
          ? `apply-fix ran (${kind}) — see mini-log for transcript`
          : `apply-fix failed (${kind}): ${'error' in r ? r.error.slice(0, 200) : 'unknown'}`
      })
      .run();
  }

  if (!r.ok) {
    const status = r.reason === 'claude-not-found' ? 501 : 502;
    return json(r, { status });
  }
  return json(r);
};
