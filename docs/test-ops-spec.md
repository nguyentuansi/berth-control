# Test Ops: berth-control as the test runner for every project

Status: proposal for implementation (2026-12-09). Owner: the operator. Implementers: agents working in this repo.
**This repository is public.** Commit nothing machine-specific: no account names, e-mails, hostnames, tailnet
names, or the names of other projects. Examples here use `<project>`.

## 1. The problem, measured

Coding agents (Claude Code) run test suites inside their own sessions. The tests cost nothing to run; reading
their output does. Every line a suite prints enters the agent's context, and every later tool call re-reads it.
- In one project on one day (2026-12-09), six agent sessions spent about **2.28M tokens**, largely on running and
  re-running suites and reading their output.
- One session took 48 minutes, about 20 of them running 17 suites one after another, several of which the change
  could not affect.
- This machine has about 48 projects with Claude Code history (`~/.claude/projects/`), and the pattern repeats in
  all of them.

**Goal:** tests run outside the agent. The agent asks for a run and reads a summary of a few lines. Its token cost
for testing goes to near zero: a green run costs one line per suite, and a red run adds at most 5 short failure
excerpts.

## 2. Decision: an app module + a thin CLI + a global skill and hook

| Piece | Job | Why it is needed |
|---|---|---|
| **Test Ops module in berth-control** (engine + portal) | Knows every project and its suites, picks what a change needs, runs them outside any agent (queued, bounded, side by side where safe), stores results and logs, and shows them in a portal. Notifies on failure. | Only a separate process can take the run, and its output, out of the agent's context. berth-control already supervises processes with a governor, has a DB, auth, a UI and the machine's push channel. |
| **`bct` CLI** (and the same calls over HTTP; MCP optional) | The agent's only interface: start a run, wait, read a capped summary or capped failure excerpts. | The agent needs a stable, small-output contract. A web portal is for people. |
| **`bct exec -- <cmd>`: capture mode** | Runs ANY command the agent was about to run (a test, a build, a type check), exactly as given and in place, with its output going to a log file. Prints only the capped summary. Needs no registry, no confirmation and no running server. | It is the same command the agent was already allowed to run, so it adds no privilege, and it cuts tokens in every project from day one. The engine (queue, worktrees, selection) adds speed and history on top. |
| **Global skill `test-ops`** (`~/.claude/skills/`) | Tells every Claude session how testing works: never run suites directly, call `bct`, read the summary, ask the operator before anything wider. | Knowledge of the contract, in every project. |
| **Global PreToolUse hook** (`~/.claude/settings.json`, Bash matcher) | Catches test commands an agent runs anyway (`npm test`, `bun test`, `pytest`, `cargo test`, `go test`, `node tools/parity/*.test.mjs`, `playwright test`, …) and rewrites them to `bct run …`, or blocks them with a one-line instruction. | Enforcement that does not depend on the model remembering. The machine already runs a PreToolUse hook that rewrites Bash commands, the RTK token proxy, so rewriting works here. |

A skill alone cannot do it: whatever it tells the agent to run still runs in the agent's shell, and its output
still comes back. An app alone is not used: agents run `npm test` by habit. Each needs the others.

**Non-goals:**
- Replacing GitHub Actions: a project's CI can call `bct` (§12).
- Deploying anything.
- Running on another machine.
- Making a test pass. The agent still fixes code; it just stops reading logs to do it.

## 3. Architecture

```
 agent (Claude Code, any project)        operator (browser)            triggers
   │  bct run / wait / failures             │ portal pages                git hook · nightly · CI job
   ▼                                        ▼                             │
 ┌──────────────────────── berth-control (:5202, loopback) ───────────────┴──────────┐
 │  /api/tests/*  ──►  registry (projects, suites, config)                           │
 │                     selector (changed files → suites)                             │
 │                     queue (SQLite)  ──►  test worker  ──►  governed suite procs   │
 │                     results (normalized) · logs (files) · notify (web push)       │
 └───────────────────────────────────────────────────────────────────────────────────┘
                                   suite processes run as the operator's user, in a
                                   worktree at the requested commit (or in place)
```

- **The test worker is its own process** (`tools/test-worker.mjs`, started and bounded like an app, under the governor).
  A berth-control restart or rebuild must not kill runs. It claims jobs from the queue table and writes results back.
- **Each suite process runs under `tools/governed.mjs`** with the suite's limits:
  - age = the suite's timeout;
  - RSS 4096 MB;
  - CPU-stuck 20 min.

  Its stdout and stderr go to files, as apps' do.

## 4. Project registry and discovery

**Sources, merged on the project's realpath:**
1. **Claude Code history:** `~/.claude/projects/<encoded>/*.jsonl`. Read the `cwd` field of the newest transcript, because
   the folder name's encoding is lossy. Record the last activity time.
2. berth-control's existing `apps` table and `PORTS.md`.
3. Manual add, by path.

**States:**
- `discovered` (listed, never run).
- `enabled`: the operator confirmed the suite commands. Commands are code, as `start_cmd` is. Re-confirmation is
  required whenever a command's hash changes.
- `paused`.
- `archived`: the path is gone, or there has been no activity for 90 days.

**A project's identity** is its realpath, plus its git remote URL when it has one. A worktree path maps back to its main
repo.

## 5. Per-project test config

**Where it lives:** a file in the project, `.claude/tests.json`, versioned with the code. A berth-control override,
`test_projects.config`, wins when both exist and is shown as such. With neither, the **detector** proposes one
(§5.2) and the operator confirms it.

### 5.1 Schema (`.claude/tests.json`)
```json
{
  "version": 1,
  "setup": { "install": "bun install", "when": ["package.json", "bun.lock"] },
  "workspace": "worktree",
  "concurrency": 1,
  "suites": [
    {
      "id": "unit",
      "cmd": "bun test",
      "globs": ["src/**", "test/**"],
      "parser": "auto",
      "cost": "free",
      "exclusive": false,
      "parallelSafe": true,
      "timeoutMin": 10,
      "needs": { "port": false, "service": null }
    }
  ],
  "select": { "default": "changed", "fullOn": ["package.json", "bun.lock", "vite.config.*"] },
  "delegate": null
}
```

**Workspace:**
- `worktree` runs a SNAPSHOT of what the agent has, not HEAD, because an agent's change is usually uncommitted. With
  a temporary index (`GIT_INDEX_FILE`), `git add -A`, then `write-tree` and `commit-tree` give a dangling commit of the
  working tree that includes untracked, non-ignored files. Then `git worktree add --detach <tmp> <snapshot>`. Ignored
  files a suite needs (`.env`, built assets) are listed in `links` and symlinked in. A suite that listens gets free
  ports from `port-picker.ts` as `BCT_PORT_1…n`. Dependencies come by APFS clone
  (`cp -c -R node_modules`) when the lockfile matches, otherwise `setup.install`.
- `inplace` is opt-in, for projects that cannot run elsewhere. It runs in the working tree and refuses while an agent
  session in that project is active, unless the operator overrides.

**Cost:**
- `free`.
- `spends`: model turns, paid APIs, credits. These never run without an explicit per-run approval by the operator, and an agent cannot grant it.

**Selection:**
- `exclusive` runs alone.
- `parallelSafe` suites of one project may run side by side.
- `select.fullOn` globs force the full set.

**`delegate`:** for a project that already has its own narrow runner, for example `{"cmd": "node tools/parity/run.mjs",
"args": "--range {base}..{head}", "parser": "lines"}`. berth-control passes the range and parses its one-line-per-suite
output (§8). The berth monorepo is the first such project.

### 5.2 Detector (proposals only)
- **Proposes from:**
  - `package.json` scripts (`test`, `test:*`, `check`, `lint`);
  - `pytest.ini`/`pyproject` (pytest);
  - `Cargo.toml` (`cargo test`);
  - `go.mod` (`go test ./...`);
  - `playwright.config.*`;
  - a `tools/parity/run.mjs`, which becomes a delegate.
- **Globs:** proposed from the source layout.
- **Model help:** may use the existing `claude-suggest.ts` path. The proposal is stored, never run, until confirmed.

## 6. Selection: which suites a change needs

- **Input:** a project plus a ref spec:
  - `changed`: the working tree against HEAD, plus HEAD against the upstream merge-base;
  - `--range a..b`;
  - `--base <ref>`;
  - explicit suites;
  - `all`.
- **Picking:** suites whose `globs` match a changed file. Any `fullOn` match means all. If no suite matches, no run: the
  summary says "no suite touches this change".
- **Delegate projects:** the project's runner does the picking.
- **v2, an impact map:** run each suite once with coverage on (V8 `NODE_V8_COVERAGE`, Playwright JS coverage,
  `coverage.py`, `cargo llvm-cov`), store suite → files executed, and select by intersection. Rebuild nightly and when a
  suite changes. A file no suite executes is reported as untested.

## 7. Execution engine

**Tables** (Drizzle/SQLite; prefix `test_`, because `runs` already exists for apps):

| Table | Holds |
|---|---|
| `test_projects` | id, realpath, remote, name, state, config_source, config_json, confirmed_hash, confirmed_by, confirmed_at, last_activity_at |
| `test_suites` | project_id, suite_id, cmd_hash, last_status, last_run_at, median_ms |
| `test_runs` | id, project_id, ref_spec, head_sha, base_sha, reason (agent/ui/git/nightly/ci), requested_by (agent session id or user), status (queued/running/passed/failed/cancelled/error), created_at, started_at, finished_at, summary_text, bytes_returned_to_agent |
| `test_suite_runs` | run_id, suite_id, status, duration_ms, passed, failed, skipped, summary_line, log_path |
| `test_failures` | suite_run_id, name, file, line, message (≤ 300 chars) |

**Queue rules:**
- Global concurrency 3.
- Per project `config.concurrency` (default 1).
- `exclusive` suites alone in their project.
- Priority: agent > ui > git > ci > nightly.
- A newer run of the same project and ref spec cancels a queued, not yet running, older one.

**Limits per suite:** `timeoutMin` (default 15), killed through the governor (whole process group).

**Flaky checks cost no tokens:** a suite with `"retry": 1` is re-run once by the engine when it fails. "Passed on
retry" is recorded and shown as flaky in the portal; the agent sees one line. An agent never re-runs to chase a flake.

**Logs:** `~/.berth-control/test-logs/<project-id>/<run-id>/<suite>.log`. Retention is 14 days or 2 GB in total,
whichever comes first, oldest first.

**Redaction:** before a line is stored as a failure message or returned to an agent, mask
token-like strings (`sk-…`, `ghp_…`, `Bearer …`, `user:pass@`, 32+ hex or base64 runs).

## 8. Results: one normalized model

**Parsers, in order:**
1. **Structured, when the suite can emit it:**
   - JUnit XML;
   - TAP;
   - vitest/jest `--json`;
   - pytest `--junitxml`;
   - Playwright `--reporter=json`;
   - `cargo test -- -Z unstable-options --format json` (when available);
   - `go test -json`.
2. **Line parsers:**
   - "N/M assertions pass";
   - "N passed, M failed";
   - lines starting `FAIL`/`✗`/`not ok`.
3. **Fallback:** the exit code, the last non-empty line, and the first 5 `FAIL`-like lines.

A delegate's output (one line per suite, `PASS|FAIL name seconds summary`) maps straight onto `test_suite_runs`.

## 9. The agent contract (the token budget)

**`bct` CLI** (a Node script installed to `~/.local/bin/bct`; talks to `http://127.0.0.1:5202/api/tests` with the token
in `~/.berth-control/bct-token`, mode 600). Output is capped by the CLI itself, so an agent cannot ask for more by accident.

| Command | Prints (hard caps) |
|---|---|
| `bct exec -- <cmd>` | Capture mode: runs the command in place with its output to a log file, and prints the header, the exit code, the last line, and ≤ 5 failure excerpts (fallback parser, §8). It works with berth-control down, in which case the record is uploaded later. Same caps and the same 8-minute rule as `run`. |
| `bct run [--changed\|--range a..b\|--base r\|--suite x\|--all] [--project <path>] [--async]` | Waits at most **8 minutes** (the agent's shell call is killed at 10), then prints "still running: bct wait <id>" and leaves the run going. Prints one header line, one line per suite (`PASS unit 12s 48/48`), and on failure ≤ 5 failure excerpts of ≤ 300 chars. **≤ 20 lines, ≤ 2,000 chars.** Exit 0 green, 1 red, 2 error, 3 nothing to run. `--async` prints the run id only. |
| `bct wait <run>` | Same as `run` once finished. Waits at most 8 min per call, prints "still running" otherwise; repeatable. |
| `bct status [--project p] [-n 5]` | One line per recent run. |
| `bct failures <run> [--max 5]` | ≤ 5 × 300 chars. |
| `bct log <run> <suite> --grep <re> [--max 40]` | Matching lines only, ≤ 40. Never a whole log. |
| `bct approve <run>` | Refused for agents; operator only (from the portal or a signed-in CLI). |

`--json` gives the same content, same caps. Every response records `bytes_returned_to_agent`.

**HTTP:**
- `POST /api/tests/runs`
- `GET /api/tests/runs/:id`
- `GET /api/tests/runs/:id/failures`
- `GET /api/tests/runs/:id/log?suite=&grep=&max=`
- `GET /api/tests/projects`
- `POST /api/tests/projects/:id/confirm` (operator)

Loopback only, plus the token or a portal session.

**MCP server (optional, P4):** the same four reads and `run`, for agents without a shell.

## 10. Claude Code integration (global, every project)

1. **Skill `~/.claude/skills/test-ops/SKILL.md`.** When to use it: "about to run tests, a build check, or verify a change".
   - **Content:** never run suites directly. `bct run --changed` waits and prints the summary. On red, read
     `bct failures`, fix, and `bct run` again for the failing suites only.
   - **Ask the operator before:** `--all`, `spends` suites, re-running a green run on unchanged code, or chasing a flaky check.
   - **When the project is not enabled:** `bct` exits 2 with "project not enabled: ask the operator to confirm its suites in berth-control". Ask; do not fall back to running tests directly.
2. **Global CLAUDE.md rule (2 lines):** tests go through `bct`; test output never enters the context.
3. **PreToolUse hook (Bash).** The script `~/.berth-control/hooks/test-guard.mjs`:
   - **Detection:** match the command against the known test-runner patterns (§2) and the enabled project's suite commands.
   - **On a match, in an enabled project:** return a rewrite to `bct run --project "$PWD" --changed` (or `--suite <id>` when the command equals a configured suite).
   - **On a match, in any other project:** return a rewrite to `bct exec -- <the original command>`. The work is never blocked and the output never enters the context, even before the operator has confirmed anything.
   - **Order:** runs BEFORE the existing RTK hook, which passes `bct` through unchanged.
   - **Escape hatch:** `BCT_BYPASS=1` in the command, honoured only when the operator has written `bypass_until` in `~/.berth-control/.config.json`. An agent cannot set that.
   - **Subagents:** verify that the hook also fires for subagents' tool calls in the installed Claude Code version, and record the result in this doc.
4. **Builders and subagents** follow the same rule: no suites inside a builder. At most `bct run --suite <its suite>` once.

## 11. Portal (berth-control UI)

Uses `@berth/ui` (berth-control already depends on it). Pages under `/tests`:
- **Overview:** projects × last result (green, red, running, never), last activity, and tokens saved today (from `bytes_returned_to_agent` against the raw log bytes).
- **Project:**
  - state;
  - suites with median time;
  - the config, with its source and a diff when the proposal changed;
  - Confirm / Pause;
  - recent runs.
- **Run:** header, suites, failures, and a log viewer with search, loading slices rather than whole files. Shows the approve button for `spends` suites.
- **Queue:** running and queued, with cancel.
- **Settings:** concurrency, retention, schedules, notification rules.

**Notifications:** a red run sends one web push through `monitor/web-push.ts`, of the form "<project>: 2 suites failed (unit, e2e)". The same red signature on the same project is sent at most once per hour.

## 12. Triggers

| Trigger | How | Default |
|---|---|---|
| Agent | `bct run` | on |
| Portal | Run button | on |
| Git | Optional per project: a `post-commit` hook berth-control installs (`bct run --async --changed --reason git`), or an FSEvents watch on `.git/refs/heads` | off |
| Nightly | Full set (`all`, `free` suites only) at 03:00 for enabled projects with activity in the last 7 days | off |
| CI | A self-hosted GitHub runner job calls `bct run --range $BEFORE..$GITHUB_SHA` and posts the summary. GitHub never runs the code: the job runs on this machine | per project |

## 13. Safety

- **Network:** loopback only, auth on every route; the CLI token is mode 600.
- **Who runs what:**
  - A discovered project never runs before Enable + Confirm.
  - Changed commands need re-confirmation.
  - Suites run as the operator's own user. A project that belongs to another OS user (another account's runner, for example) is out of scope and never given access to this user's data.
- **Secrets:**
  - An env file is linked by path, never copied into the DB.
  - Logs stay local; failure text is redacted (§7).
- **Resources:**
  - Every process is governed.
  - Worktrees are removed after a run, and stale ones are swept at boot.
  - Disk floor: no run starts below 20 GB free.

## 14. Phases and acceptance

**P0: capture mode and the hook (the token cut, in every project).**
- **Scope:** `bct exec`, standalone, with log files and the fallback parser; the hook rewriting test commands to it; the skill.
- **Done when:**
  - In three different projects, "run the tests" returns ≤ 2,000 chars to the agent while the full log is on disk.
  - A 12-minute suite survives the shell's 10-minute limit and is read with `bct wait`.
  - berth-control being down changes nothing for the agent.

**P1: engine.**
- **Scope:**
  - the test worker;
  - the `test_*` tables;
  - `bct run/wait/status/failures/log`;
  - delegate support;
  - berth as project 1, through its `tools/parity/run.mjs`.
- **Done when:**
  - `bct run --range <a..b>` in the berth monorepo prints ≤ 20 lines for a planted 2-suite change.
  - A killed berth-control does not kill the run.
  - Logs are on disk and `bct log --grep` returns ≤ 40 lines.

**P2: registry and portal.**
- **Scope:**
  - discovery from `~/.claude/projects`, apps and PORTS.md;
  - Enable/Confirm;
  - the detector's proposals;
  - Overview, Project, Run and Queue pages.
- **Done when:**
  - Every project with Claude Code history is listed.
  - None runs before confirmation.
  - A red run pushes one notification.

**P3: steering to the engine.**
- **Scope:** the hook prefers `bct run` in enabled projects; the CLAUDE.md lines; the bypass rule.
- **Done when:**
  - In three different projects, an agent asked to "run the tests" produces only `bct` output.
  - `bytes_returned_to_agent` for a green run is ≤ 600 bytes.
  - The hook rewrites `npm test`, `pytest` and `node tools/parity/x.test.mjs`.

**P4: triggers and MCP.** Git hook or watch, nightly, the CI bridge (switch the berth monorepo's workflow to `bct`), and the MCP server.

**P5: impact maps.** Coverage-based selection for JS/TS first; report untested files.

**Verification for this repo** (it has no test suite): `bun run check`, plus a smoke script `tools/test-ops.smoke.mjs` that runs against
a demo project in a temp dir. Follow "To put a new build live" in CLAUDE.md for every rollout.

## 14b. Ber's swarm (in the berth monorepo) uses the same contract

Ber's runs work in a sandbox with no network to berth-control, so they keep their own two-layer test ops. They need
no change from this module to work.
- **Checks** run in the swarm worker as plain code, at no token cost. Only failures go back to the model, capped at
  1 200 characters per check.
- **`.swarm/run.mjs`** is the in-box twin of `bct exec`. The Engineer and QC run any test, build or type check
  through it: the output goes to a log, the model reads ≤ 2 000 characters, and it greps the log for more.

When Test Ops exists:
- **One source of truth:** the swarm worker reads the same `.claude/tests.json` suites for its checks.
- **History:** it reports each checks round to `POST /api/tests/runs` (`reason: "swarm"`), so Ber's runs appear in
  the portal's history.

## 15. What the review changed (2026-12-09)

1. **Capture mode first.** The first draft needed a project to be enabled before it saved anything. `bct exec` saves tokens in every project at once and needs no server.
2. **The snapshot, not HEAD.** A worktree at HEAD would have tested the wrong code, because agents test uncommitted work.
3. **The 10-minute shell limit.** A waiting `bct run` would have been killed mid-suite; it now hands back a run id at 8 minutes.
4. **Never block.** A project that is not enabled falls back to capture mode, so the agent is never stuck.
5. **Flaky retries belong to the engine**, where they cost no tokens.

## 16. Open questions for the operator

1. Should the CLI name be `bct`, or something else?
2. Should project config live in the project (`.claude/tests.json`, versioned) or only in berth-control? The proposal is both, with berth-control's copy winning.
3. Should the hook rewrite silently, or block with an instruction, in the first weeks?
4. Should the nightly full run be on by default for active projects?
5. Should other agents (Codex and the like) get the same CLI contract?

## 17. Implementation record (2026-12-09)

Built: P0 to P5. Measured on a test instance with its own HOME and database (CLAUDE.md, "To put a new build live"), then on the live one. `node tools/test-ops.smoke.mjs --url … --home …`: 67 passed, 0 failed; without a server: 16 passed.

| Phase | Done when | Measured |
|---|---|---|
| P0 | "run the tests" in three projects returns ≤ 2,000 chars, the full log on disk | Three real agent sessions, three projects: 74, 107, 190 bytes read; logs on disk. |
| P0 | a 12-minute suite survives the 10-minute shell limit, read with `bct wait` | First call returned at 480 s, exit 4, "still running: bct wait …"; `bct wait` after it: `exit 0 · 12m00s`. |
| P0 | berth-control down changes nothing | `bct exec`, `wait`, `log`, `status` against a dead URL: all pass (smoke A). |
| P1 | `bct run --range` in the berth monorepo, planted 2-suite change, ≤ 20 lines | A comment planted in two gate files of a `git clone --shared`: 3 lines, 122 chars, `PASS autofix-core 3s 89/89`, `PASS swarm-core 23s 130/130`, through its `tools/parity/run.mjs` as the delegate. |
| P1 | a killed berth-control does not kill the run | SIGKILL during a run; the worker finished it (passed) with no server; after a restart `bct wait` read it. |
| P1 | logs on disk, `bct log --grep` ≤ 40 lines | smoke C. |
| P2 | every project with Claude Code history is listed | Every history folder: from a transcript's `cwd`, or, with no transcript, its name decoded against the disk. |
| P2 | none runs before confirmation | Discovered or changed-since-confirmed: refused (smoke C, D). |
| P2 | a red run pushes one notification | Pushed once; the same signature within the hour recorded as `suppressed`. Delivery to a device was not exercised. |
| P3 | three projects: an agent produces only bct output | The same three sessions: every test command rewritten (capture mode: no project was enabled on the live instance). |
| P3 | a green run returns ≤ 600 bytes | smoke C: header plus one line per suite. |
| P3 | the hook rewrites npm test, pytest, node tools/parity/x.test.mjs | smoke B (13 decisions) and live sessions. |
| P4 | git | A commit in an enabled project with the trigger on: its range ran by itself (reason git) within 90 s, and the impact map picked the one suite that executes the changed file (smoke D). |
| P4 | nightly | Started by hand: the active enabled project's free suites ran with coverage (smoke D); the setting, hour and "start now" driven in the portal. |
| P4 | CI bridge | A clone with an scp-form remote was matched to the project, tested in place (no snapshot, no worktree in the project), summary appended to `$GITHUB_STEP_SUMMARY`; SIGTERM to the job's bct cancelled the run; `--var release=r-123` reached a delegate's confirmed `ciArgs` as `--release r-123 --range <sha>..<sha>`; `--var` with `$(…)` refused (smoke D). berth's own workflow is NOT switched: the change is `docs/test-ops-berth-ci.patch`, plus `"ciArgs": "--release {release}"` in berth-control's copy of berth's config; both wait for the operator. |
| P4 | MCP | `initialize`, `tools/list` (tests_run, tests_wait, tests_status, tests_failures, tests_log) and `tools/call` answered through bct (smoke D). |
| P5 | impact maps, JS/TS first; untested files | Two suites over the same globs: without a map a change to `src/a.mjs` ran both; after "Build impact map" (2 files each) it ran only `a` ("executes src/a.mjs"); a new file ran both by glob; a non-Node suite got a note, not a map; `src/unused.mjs` reported as run by no suite; a changed command was refused until confirmed and the confirmation rebuilt the maps (smoke D, and in the portal). |

**Subagents (§10):** in Claude Code 2.1.340 the PreToolUse hook fires for a subagent's Bash calls; the hook's log line carries `agent=<id>`.

**Where the build differs from the text above:**

- The hook folds the RTK hook in behind it, as one entry. Claude Code runs matching hooks in parallel and does not say which rewrite wins, so "before the RTK hook" can only be kept that way.
- The governor restarts a command that crosses a limit. A suite's timeout and its first limit breach therefore stop it from the worker; it is never run twice.
- "Global concurrency 3" counts runs in flight; a project runs one run at a time; `exclusive` means alone among all test runs on the machine.
- Ports for suites come from the OS, not from port-picker.ts: those ranges are the registry's, for long-lived servers.
- Exit code 4 means still running. `bct cancel` exists. `bct run … -- <cmd>` falls back to capture mode when the engine is down or the project is not enabled: the hook always passes the original command.
- `spends` suites are run only when named (`--suite`), and only after approval.
- In place: an agent's run is refused while another session works in the project; a run from the portal, or from a CI job in its own checkout, goes ahead.
- Capture-mode runs never push a notification.
- The detector does not ask a model (claude-suggest.ts).
- Git trigger: a watch on the reflog and a 30 s check, not a post-commit hook (installing one would write into the project), and it runs the new commits' range rather than `--changed` (after a commit the working tree no longer holds the change).
- A CI run happens in the job's own checkout, in place: the job owns it, has it at the commit under test, and has installed what the suites need. A delegate gets per-job values only through `ciArgs` placeholders it was confirmed with, filled by sanitized `--var`.
- The MCP server has no capture-mode tool.
- Impact maps come from Node's V8 coverage only (any runner on Node: node --test, vitest, jest, Playwright's runner). coverage.py and cargo llvm-cov would need the suite command changed; those suites keep their globs, and the project page says why.
- Open questions (§16) were taken as the text proposes: `bct`; config in both places, berth-control's copy winning; rewrite rather than block; nightly off; other agents get the MCP server.
