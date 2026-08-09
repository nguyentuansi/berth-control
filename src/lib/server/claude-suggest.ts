import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';

/**
 * Fire a one-shot Claude Code CLI invocation to resolve a failure surfaced
 * elsewhere in berth-control (pull error, fetch error, …). Two modes:
 *
 *   `execute: false` — text-only suggestion. No tools. Safe read-only mode
 *      the operator can act on themselves. Original MVP behaviour.
 *
 *   `execute: true`  — Claude runs git write ops directly (Bash(git *) +
 *      Edit + Read allowed). Prompt is safety-hardened: prefer reversible
 *      operations, never force-push, never delete branches, abort on
 *      ambiguous merge conflicts. Returns Claude's transcript so the
 *      operator can see exactly which commands ran. This IS a repo
 *      mutation, but the user's Fix click IS the consent — the
 *      [[project_no_user_repo_mutation]] rule forbids SILENT mutation,
 *      not requested-fix mutation.
 */

const SUGGEST_TIMEOUT_MS = 60_000;
const EXECUTE_TIMEOUT_MS = 180_000;
const MAX_STDOUT_BYTES = 512 * 1024;

const SUGGEST_DISALLOWED_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Task'];
// Execute mode: allow git via Bash, Edit for conflict resolution, Read for
// inspection. Deny everything else — no Write (new files), no NotebookEdit,
// no Task (subagents), no unrestricted Bash.
const EXECUTE_ALLOWED_TOOLS = ['Bash(git *)', 'Edit', 'Read'];

function claudeBin(): string | null {
  for (const p of [
    `${process.env.HOME ?? '/Users/singuyen'}/.local/bin/claude`,
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude'
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

function gitBin(): string {
  for (const p of ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']) {
    if (existsSync(p)) return p;
  }
  return 'git';
}

async function readGit(cwd: string, args: string[]): Promise<string> {
  return await new Promise<string>((resolveP) => {
    execFile(
      gitBin(),
      args,
      { cwd, timeout: 5_000, maxBuffer: 512 * 1024 },
      (err, stdout) => resolveP(err ? '' : String(stdout).trim())
    );
  });
}

interface Context {
  repoPath: string;
  attemptedBranch: string | null;
  kind: string;
  rawGitError: string;
  /** false → text-only suggestion. true → Claude runs git commands. */
  execute?: boolean;
}

async function buildSuggestPrompt(ctx: Context): Promise<string> {
  const status = await readGit(ctx.repoPath, ['status', '--short']);
  const head = await readGit(ctx.repoPath, ['log', '-1', '--oneline']);
  const branch =
    ctx.attemptedBranch ??
    ((await readGit(ctx.repoPath, ['symbolic-ref', '--short', 'HEAD'])) ||
      'HEAD');

  return [
    'You are helping resolve a git issue reported by berth-control (a local',
    'process supervisor). Do NOT execute any commands — output a suggestion',
    'I can read and act on myself.',
    '',
    `Repo:    ${ctx.repoPath}`,
    `Branch:  ${branch}`,
    `HEAD:    ${head || '(unknown)'}`,
    '',
    `berth-control tried \`git pull --ff-only origin ${ctx.attemptedBranch ?? branch}\` and it`,
    `failed with kind=${ctx.kind}.`,
    '',
    'Raw git output:',
    ctx.rawGitError
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '',
    'Working tree (`git status --short`):',
    (status || '(clean)')
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '',
    'Please suggest 1–3 concrete next steps to unblock the pull, under 200',
    'words total. If any option risks losing work, flag it explicitly.'
  ].join('\n');
}

async function buildExecutePrompt(ctx: Context): Promise<string> {
  const status = await readGit(ctx.repoPath, ['status', '--short']);
  const head = await readGit(ctx.repoPath, ['log', '-1', '--oneline']);
  const branch =
    ctx.attemptedBranch ??
    ((await readGit(ctx.repoPath, ['symbolic-ref', '--short', 'HEAD'])) ||
      'HEAD');

  return [
    'You are an autonomous git helper for berth-control. The user clicked',
    '"Fix" on a failed pull. Do NOT ask questions or output options — pick',
    'the least-destructive path and execute it now, then report what you did.',
    '',
    `Repo:    ${ctx.repoPath}   (this is your cwd)`,
    `Branch:  ${branch}`,
    `HEAD:    ${head || '(unknown)'}`,
    '',
    `berth-control tried \`git pull --ff-only origin ${ctx.attemptedBranch ?? branch}\` and it`,
    `failed with kind=${ctx.kind}.`,
    '',
    'Raw git output:',
    ctx.rawGitError
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '',
    'Working tree (`git status --short`):',
    (status || '(clean)')
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '',
    'Rules of engagement (hard limits — you MUST NOT violate):',
    '  • Prefer STASH → PULL → POP over commit or discard.',
    '  • You MUST NEVER run: git push, git push --force, git reset --hard,',
    '    git checkout -- (path discard), git restore --staged --worktree,',
    '    git clean -fd, git branch -D, git filter-branch, git rebase -i.',
    '  • You MUST NEVER --no-verify, --no-gpg-sign, or bypass hooks.',
    '  • If pop yields a merge conflict where BOTH sides look intentional,',
    '    ABORT: run `git stash pop --index` to undo (or leave the stash in',
    '    place), then report "manual resolution required" with the paths.',
    '  • Only edit files to resolve unambiguous merge conflicts (e.g. one',
    '    side is empty, or the incoming version is a strict superset).',
    '',
    'Success criterion: `git pull --ff-only origin ' + (ctx.attemptedBranch ?? branch) + '` succeeds,',
    'the previously-modified files are restored (from stash pop) or committed,',
    'and `git status` reports no lost work.',
    '',
    'Report format: one short paragraph describing what happened + the exact',
    'commands you ran (bulleted). If you aborted, say why and list the paths',
    'that need human attention.'
  ].join('\n');
}

export interface SuggestResult {
  ok: true;
  suggestion: string;
  prompt_bytes: number;
  elapsed_ms: number;
  executed: boolean;
}
export interface SuggestFailure {
  ok: false;
  error: string;
  reason:
    | 'claude-not-found'
    | 'timeout'
    | 'nonzero-exit'
    | 'no-output'
    | 'spawn-error';
  executed: boolean;
}

export async function suggestFix(
  ctx: Context
): Promise<SuggestResult | SuggestFailure> {
  const bin = claudeBin();
  if (!bin) {
    return {
      ok: false,
      reason: 'claude-not-found',
      executed: false,
      error:
        'Claude Code CLI not found on this host. Install it (https://claude.com/claude-code) so berth-control can ask for help.'
    };
  }
  const execute = ctx.execute === true;
  const prompt = execute ? await buildExecutePrompt(ctx) : await buildSuggestPrompt(ctx);
  const timeoutMs = execute ? EXECUTE_TIMEOUT_MS : SUGGEST_TIMEOUT_MS;
  const startedAt = Date.now();

  return await new Promise<SuggestResult | SuggestFailure>((resolveP) => {
    const args = execute
      ? [
          '-p',
          prompt,
          '--allowed-tools',
          ...EXECUTE_ALLOWED_TOOLS,
          '--output-format',
          'text'
        ]
      : [
          '-p',
          prompt,
          '--disallowed-tools',
          ...SUGGEST_DISALLOWED_TOOLS,
          '--output-format',
          'text'
        ];
    const child = spawn(bin, args, {
      cwd: ctx.repoPath,
      env: { ...process.env, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let killedForTimeout = false;
    let killedForSize = false;

    const timer = setTimeout(() => {
      killedForTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 1_500).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        killedForSize = true;
        child.kill('SIGTERM');
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolveP({
        ok: false,
        reason: 'spawn-error',
        executed: execute,
        error: `Failed to spawn claude: ${err.message}`
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const elapsed_ms = Date.now() - startedAt;
      if (killedForTimeout) {
        resolveP({
          ok: false,
          reason: 'timeout',
          executed: execute,
          error: `Claude took longer than ${timeoutMs / 1000}s.`
        });
        return;
      }
      if (killedForSize) {
        resolveP({
          ok: false,
          reason: 'no-output',
          executed: execute,
          error: `Claude output exceeded ${MAX_STDOUT_BYTES / 1024}KB; refusing to render.`
        });
        return;
      }
      const suggestion = stdout.trim();
      if (code !== 0) {
        resolveP({
          ok: false,
          reason: 'nonzero-exit',
          executed: execute,
          error: `claude exited ${code}${signal ? ` (${signal})` : ''}: ${stderr.trim().slice(0, 500) || '(no stderr)'}`
        });
        return;
      }
      if (!suggestion) {
        resolveP({
          ok: false,
          reason: 'no-output',
          executed: execute,
          error: 'claude produced no output.'
        });
        return;
      }
      resolveP({
        ok: true,
        suggestion,
        prompt_bytes: Buffer.byteLength(prompt, 'utf8'),
        elapsed_ms,
        executed: execute
      });
    });
  });
}
