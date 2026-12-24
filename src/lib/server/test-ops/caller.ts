import { error, type RequestEvent } from '@sveltejs/kit';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLoopback } from '../tailscale.js';
import { TOKEN_PATH } from '../../../../tools/test-ops/lib/paths.mjs';

// Who is calling /api/tests (docs/test-ops-spec.md §9, §13).
//
//   agent    — bct, with the token from ~/.berth-control/bct-token (mode 600),
//              from loopback. Starts runs, reads capped results. Every byte
//              it is sent is counted.
//   operator — the portal: a signed-in admin, from a browser page of this
//              origin. Confirms projects, approves spends, changes settings.
//
// A process running as the same OS user can read the token file and the
// database, so this is not a wall against such a process: it keeps an agent
// that follows the contract (bct, the skill) from confirming its own commands
// or approving its own spending. The real gate on a spends suite is that the
// worker will not run it before approved_at is set, which only the operator
// path writes.

let cached: { token: string; mtimeMs: number } | null = null;

/** Make sure the CLI's token exists, mode 600. Run at boot. */
export function ensureToken(): void {
  mkdirSync(dirname(TOKEN_PATH), { recursive: true });
  if (!existsSync(TOKEN_PATH)) writeFileSync(TOKEN_PATH, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  try {
    chmodSync(TOKEN_PATH, 0o600);
  } catch {
    /* not ours to change: reading it still works */
  }
  cached = null;
}

function currentToken(): string {
  try {
    const st = statSync(TOKEN_PATH);
    if (!cached || cached.mtimeMs !== st.mtimeMs) cached = { token: readFileSync(TOKEN_PATH, 'utf8').trim(), mtimeMs: st.mtimeMs };
    return cached.token;
  } catch {
    return '';
  }
}

function tokenMatches(given: string): boolean {
  const want = currentToken();
  if (!want || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type Caller =
  | { kind: 'agent'; session: string | null; client: string }
  | { kind: 'operator'; login: string; role: 'admin' | 'viewer' };

/** The caller of a /api/tests route, or 401. */
export function caller(event: RequestEvent): Caller {
  const auth = event.request.headers.get('authorization') ?? '';
  if (/^Bearer\s+/i.test(auth)) {
    if (!isLoopback(event)) throw error(403, 'the bct token is accepted from this machine only');
    if (!tokenMatches(auth.replace(/^Bearer\s+/i, '').trim())) throw error(401, 'the bct token was not accepted (is ~/.berth-control/bct-token current?)');
    const session = (event.request.headers.get('x-bct-session') ?? '').slice(0, 80) || null;
    return { kind: 'agent', session, client: (event.request.headers.get('x-bct-client') ?? 'bct').slice(0, 20) };
  }
  const user = event.locals.user;
  if (!user) throw error(401, 'sign in, or call with the bct token');
  return { kind: 'operator', login: user.login, role: user.role };
}

/** The operator, from the portal, or 403. See the note at the top. */
export function requireOperator(event: RequestEvent): { login: string } {
  const c = caller(event);
  if (c.kind !== 'operator') throw error(403, "refused for agents: this is the operator's, in the berth-control portal");
  if (c.role !== 'admin') throw error(403, 'admin role required');
  const site = event.request.headers.get('sec-fetch-site');
  const origin = event.request.headers.get('origin');
  const sameOrigin = site === 'same-origin' || (!!origin && origin === event.url.origin);
  if (!sameOrigin) throw error(403, 'operator actions are taken from the berth-control portal');
  return { login: c.login };
}
