# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Runtime & commands

Bun is the package manager and dev runner (`bun.lock` is checked in). The app itself is plain Node at runtime via `adapter-node`.

```bash
bun install
bun run dev             # vite dev, port 5202, host 127.0.0.1 (strictPort: true)
bun run check           # svelte-kit sync && svelte-check --tsconfig ./tsconfig.json
bun run build           # → build/index.js
bun run preview         # run the prod build
bun run db:push         # apply Drizzle schema diff to the SQLite DB
bun run db:studio       # Drizzle Studio
bun run demo:seed       # populate ./demo.db with fictional apps
bun run demo:dev        # BERTH_CONTROL_DEMO=1 BERTH_CONTROL_DB=./demo.db, port 5203
```

There is no test suite, no linter, and no formatter. `bun run check` is the only static verification step, plus `node tools/test-ops.smoke.mjs` for Test Ops (below): alone it checks capture mode and the hook; with `--url <a test instance> --home <its HOME>` it drives the engine against a demo project in a temp dir. It must end `67 passed, 0 failed` (`16 passed, 0 failed` without `--url`).

Port 5202 is berth-control's default; demo mode uses 5203. Both are claimed in your `PORTS.md` if you keep one. Do not pick a different port to dodge a conflict — investigate the squatter.

## Boot sequence

`src/hooks.server.ts` runs `bootOnce()` from the `init` hook, once the server's own port answers (and from `handle`, which is a no-op by then). It used to run only on the first request: after a restart nobody was looking at, apps stayed un-attached, the tailnet proxies stayed dead and the host monitor did not run until someone opened the dashboard. `init` also runs during `vite build`, so it checks `building`. It waits for the port because `reattachProxiesOnBoot()` probes every mapping's local target, and berth-control's own mapping looks dead before the server listens. Order:

1. `ensureSchema()` — idempotent `CREATE TABLE IF NOT EXISTS` in `src/lib/server/db/migrate.ts`. This is the runtime path; `db:push` is dev-only.
2. If `BERTH_CONTROL_DEMO=1`: skip the next two steps.
3. `reattachOnBoot()` — scans `runs` rows with `stopped_at IS NULL`, checks `pidAlive`, and re-claims the in-memory `Map` in `supervisor.ts`. Survives Vite HMR because PIDs are persisted. An open run that started before the machine booted (`os.uptime()`) died with the machine: it is closed ("stopped when the machine restarted") without trusting its pid, which after a reboot may be another process's.
   Then `recoverAfterBoot()` runs in the background, one step at a time:
   - It releases the dead runs' tailnet mappings.
   - It repairs the live apps' Host-rewrite proxies (`reattachProxiesOnBoot`). Only mappings whose target is a proxy's ephemeral port (32768 and up) are touched: one that points straight at an app may just be waiting for it.
   - It starts again every app the machine's restart stopped. If the app's port was published before the boot, it publishes the tailnet address again.

   The exception is a run its governor ended (idle stop, gave up), which stays stopped. Why: on 2026-11-23 a macOS update restarted the machine at midnight, and every app stayed down for 39 hours until someone noticed. The steps are not run side by side because `tailscale serve` refuses a change while another is in flight. While berth-control is shutting down, a child's exit is not recorded (`noteShutdown`), so a machine shutdown leaves the runs open for the next boot.

   **No tailnet step runs before tailscaled is `Running`** (`tailscale status --json`, `BackendState`). Before that its serve config is not loaded: `tailscale serve status` answers "No serve config" with exit 0, and a change fails with "unexpected state: NoState". On 2026-11-29, after a power cut, the boot read that 3 s after tailscaled started and took it as "nothing is published". muse2api was started again, but no address was repaired or republished, and its tailnet URL answered 502 for 24 hours. If tailscale is not running after 2 min (`TAILSCALE_BOOT_WAIT_MS`), the apps start anyway with a warn event, and the tailnet steps follow once it runs, for up to 24 h. With no tailscale CLI, the apps start at once.
4. `importPortsMd()` — parses `~/PORTS.md` (or `BERTH_CONTROL_PORTS_MD`) into the `apps` table.
5. `startSelfLimit()` — berth-control bounds itself (see "Limits" below).

Then `identify(event)` runs on every request and assigns `event.locals.user`.

## Architecture invariants

**SSR-only server modules.** Anything in `src/lib/server/` must never be imported from a `+page.svelte` or client-side code. SvelteKit enforces this, but be aware: `better-sqlite3` is a native module and is listed in `vite.config.ts` as `optimizeDeps.exclude` + `ssr.external`. Do not remove those entries.

**Process supervision (`src/lib/server/supervisor.ts`).**
- Children spawn with `detached: true` so the child is its own process-group leader. The PID + PGID are persisted in `runs`.
- Stop = `process.kill(-pgid, 'SIGTERM')` (negative PID = whole group), wait 5s, then `SIGKILL`. Don't bypass the negative-PGID kill — it's how child processes (e.g. vite + the framework subprocess) get reaped together.
- The in-memory `live` map is per-process; if a request lands on a fresh module (Vite reload), `reattachOnBoot()` is the recovery path. PIDs in the DB are the source of truth, not the in-memory map.
- `start_cmd` is run via `/bin/bash -c`. Treat it as code, not config — every change is a remote-exec primitive.
- **The run's root process is a governor, not the command.** `startApp` spawns `node tools/governed.mjs <flags> -- /bin/bash -c <start_cmd>`; see "Limits" below. `runs.pid` is the governor's pid, and the command is its child in its own process group. Stop still works the same way: it signals every pid in the tree.
- **A start command must stay in the foreground.** The governor stops whatever a command leaves behind when it exits, so one that backgrounds itself and returns is stopped with it. `{"govern": false}` in the app's `limits` runs it bare.

**Limits (`src/lib/server/limits.ts`, `tools/governed.mjs`).** Every app runs under a governor: a separate process that samples the app's process tree every 30 s, restarts it when it crosses a limit, and stops it when nobody has used it. Why: on 2026-10-05 a `wrangler dev` this dashboard had started 36 days earlier held 245 749 sockets, 19.8 GB and a full core for 20 hours, and nothing here bounded what it started.

| App | open files / process | memory | CPU stuck | age | idle stop |
|---|---|---|---|---|---|
| `wrangler`, or a monorepo root with a `wrangler` child | 2048 | process 4096 MB, tree 25% of RAM | 20 min | 12 h | 3 h |
| `vite`, `node`, `bun`, `monorepo` | 4096 | process 4096 MB, tree 25% of RAM | 20 min | — | — |
| anything else | 4096 | process 4096 MB, tree 25% of RAM | — | — | — |

- **wrangler's memory limit is not tighter than the others**, although its own processes are small: a start command usually builds first, and the build is in the tree (measured on berth's apps/cloud: one build process at 1629 MB).
- **The governor is a separate process on purpose.** The bound travels with the app: it acts while berth-control restarts, and it does not depend on this process having booted.
- **`tools/governed.mjs` is a copy.** Its source and its tests are in berth (`tools/dev/governed.mjs`, `tools/parity/dev-cycle.test.mjs` section 3). Change it there and run `node tools/dev/sync-governed.mjs`; berth's gate fails when the two differ. Do not edit the copy.
- **A missing governor refuses the start.** Starting the app bare would be the unbounded process this exists to prevent, with nobody told.
- **Per app:** `apps.limits` is JSON, nullable. Keys `maxFds`, `maxRssMb`, `maxProcRssMb`, `cpuStuckMin`, `maxAgeH`, `idleStopH` replace the kind's value (0 switches a limit off); `{"govern": false}` runs the app bare. `GET|PUT /api/apps/<id>/limits`. A change applies from the app's next start, because the flags are on the governor's command line. There is no form field yet.
- **"Used"**, for the idle stop, is a line of output or a TCP connection to a port the tree listens on from outside the tree. A stop that berth-control did not ask for shows as the run exiting 0.
- **The record is a file, not the pipe.** Each run gets `~/.berth-control/logs/<app>/<run>.governor.log` (the `GOVERNED_LOG` variable; a governor nested deeper inherits it and writes to the same file). `mirrorGovernorLog` copies the lines that restart, stop or cannot measure into `events` (level `warn`, prefix `governor:`, or `governor (<name>):` for a nested one) every 10 s and when the run ends. Each line carries its own time and a line already in `events` is skipped, so a re-attach after a restart picks up exactly what was missed. The pipe could not do this: it dies with berth-control, and turbo prefixes the line and moves it to stdout.
- **An app's output is a file too.** The governor (or a bare app) gets `<run>.stdout` and `<run>.stderr` as its stdout and stderr, not pipes. berth-control follows the two files every 300 ms (`followOutput`) into the ring, `log_chunks` and `<run>.log`, and keeps how far it has read in `<run>.pos`. A re-attach reads on from there, so what the app wrote while berth-control was away is caught up, carrying the time it was read. Why: with pipes, the governor drops the app's output once berth-control's end is gone (the app keeps running). On 2026-11-30, muse2api's log ended at a 13:48 restart, and the task failures after it were nowhere. Measured with an app numbering its lines, around a 5 s restart: 95 of 95 lines on each stream, none missing or doubled. A run started before this change still loses its output at the next restart. The files are not a terminal, so the governor still passes output through itself and sees it for its idle stop.
- **A health probe counts as use.** While a dashboard tab is open, an app with a `healthcheck_url` is probed every 2 s, which is a connection from outside its tree. Do not expect the idle stop to act on such an app while someone has the dashboard open.
- **Stop and Start un-publish the tailnet address.** They always did (`releaseTailnetMapping`); the UI's "Start with tailnet" re-adds it. A script that restarts an app through the API must `POST /api/apps/<id>/tailscale-serve` afterwards. A governor's own restart keeps the run, so the mapping stays.
- **berth-control bounds itself** (`self-limit.ts`): over `BERTH_CONTROL_MAX_OPEN_FILES` (4096) or `BERTH_CONTROL_MAX_RSS_MB` (2048) it writes an event and sends itself SIGTERM; launchd starts the next one, which re-attaches the apps. Not in its first 10 minutes; a limit already past half at the first sample is ignored. Being unable to list its own descriptors (EMFILE) is the breach itself, with no grace: at the ceiling the listing fails, and that must not read as "unknown, so fine".
- **An uncaught exception ends the process.** The handler in `hooks.server.ts` used to re-throw from `setImmediate`, which came straight back to itself: 136 680 passes in 2 s on Node 22, the process alive and spinning. A failed spawn got there, because `startApp` had no `error` listener on the child. It has one now, and the governor is run by `process.argv0` (what launchd was told, a stable link) rather than `process.execPath` (Homebrew's versioned keg, which an upgrade deletes).

**Shutdown must not wait for anyone.** `gracefulShutdown` (`hooks.server.ts`) sets its 5 s exit timer FIRST, and `HostRewriteProxy.stop()` destroys its client sockets. Measured 2026-10-06 with the timer set last and `stop()` only calling `close()`: a SIGTERM left the process alive for good (a `close()` callback waits for every client to leave, and a browser tab with an HMR socket never does), with no listener on :5202 and launchd starting nothing because nothing had exited. The dashboard was down until the process was killed by hand. With the fix, and a connection held open through a proxy: gone 52 ms after SIGTERM, the next one listening after 302 ms. The self-limit above ends through this path.

**To put a new build live:** build in a copy under Node 22 with its own `HOME` and `BERTH_CONTROL_DB` (the build opens the database), try it as a second instance on another port with a `tailscale` stub first in `PATH`, then swap `build/` and SIGTERM the daemon. If the old process is still there after 10 s, SIGKILL it.

**Sockets berth-control opens must be closed by berth-control.** Measured after 37 days up: 37 sockets to its apps, closed by the other side and still held here. Two causes, both reproduced on Node 22 and fixed:
- `probeHealth` read only the status. An unread `fetch` body keeps its socket until the garbage collector reaches the Response: cancel it.
- `HostRewriteProxy`: a client leaving mid-response closes `res`, not `req` (`aborted` fires only while the request is arriving), and `pipe` then stops reading upstream for ever. The upstream dying mid-response left the client hanging the same way. An upgrade bridge must end when either side ends: the client socket comes from an http server, so `allowHalfOpen` is on.

**Telling the operator (`monitor/web-push.ts`).** berth-control is where this machine's alerts go, and web push to the operator's subscribed devices is the one channel. A limit that acts and tells nobody is half a limit: on 2026-10-05 a runaway process held the machine for 20 hours, the alert pipeline existed, and push was off.
- **The contact** every push carries (the `sub` of its VAPID token) is `push_contact` in `~/.berth-control/.config.json`, else `BERTH_CONTROL_MONITOR_PUSH_CONTACT` (`resolvePushContact()` in `config.ts`). A `mailto:` address or an `https://` URL the operator controls. The file is a source because under launchd the environment is the daemon's plist, which takes sudo to change; for want of that one variable push had never been on. With no contact, push is off and `GET /api/monitor/push/vapid-key` answers `ready: false` with the reason.
- **What is pushed:** a threshold firing (`collector.ts`); a governor line that restarts, stops, gives up or cannot measure, when it is mirrored under 10 minutes after it was said (`GOVERNOR_NEWS_MS` in `supervisor.ts`; an older one, caught up after berth-control was away, is recorded and not pushed); berth-control limiting itself, one second before it leaves; and whatever is sent to `POST /api/monitor/notify`.
- **`POST /api/monitor/notify {title, body, tag?}`** is for a service that is not one of berth-control's apps: berth's production server calls it when it limits itself and restarts. Admin only; a loopback request with no Tailscale header is the OS user, which is how another process on the machine calls it. Title at most 100 characters, body 300. It writes an `events` row (level `warn`) and pushes. With no device subscribed the row is still written and the answer says `sent: 0`.
- **A push never blocks what it reports.** The `events` row is the record; the push is best-effort.
- **A device subscribes itself:** `/monitor` → "Enable push", then "Test push". Nothing on the server can do that part.

**Live state (`/api/state` SSE).** One subscriber polls `ss -tlnp` + `/proc` + `tailscale serve status` + per-app healthchecks every 2s and emits a combined snapshot. `tailscale serve status` is cached for 5s in `tailscale-serve.ts`. Do not call `ss` or `tailscale` from other routes — go through the prober.

**Auth (`src/lib/server/tailscale.ts`).** Identity comes from the `Tailscale-User-Login` request header, but it's trusted *only* when the request arrives via loopback (that's the same boundary `tailscale serve` enforces — it terminates TLS on the tailnet side and forwards plaintext to 127.0.0.1, injecting the header). Direct non-loopback requests carrying that header are rejected. First identified visitor is promoted to admin; if `users` ends up with zero admins, the next request self-heals. Loopback requests without the header fall back to the OS user, so `curl 127.0.0.1:5202` works from the same box.

**Demo mode (`BERTH_CONTROL_DEMO=1`).** Swaps the live-state pipeline for a canned snapshot (`src/lib/server/demo.ts`), skips PORTS.md import + supervisor re-attach, and makes start/stop/restart endpoints no-ops. Use it for screenshots. Anything that touches the live pipeline must check `isDemoMode()` and short-circuit.

## Test Ops (`docs/test-ops-spec.md`)

Tests run here, outside coding agents: an agent asks with `bct` and reads a capped summary; the output stays in log files. Why: on one day six agent sessions in one project spent about 2.28M tokens reading suite output.

- **Pieces.** `tools/bct.mjs` (the CLI, installed as `~/.local/bin/bct`), `tools/test-worker.mjs` (the engine), `tools/test-ops/test-guard.mjs` (the PreToolUse hook), `tools/test-ops/skill/SKILL.md`, `tools/test-ops/lib/*.mjs` (caps, parsers, git, config, detector: plain ESM shared by all of them and by the server), `src/lib/server/test-ops/*` (registry, runs, worker supervisor, import, notifier, retention), `/api/tests/*`, `/tests` pages. `node tools/test-ops/install.mjs` puts the CLI, hook, skill and two CLAUDE.md lines in place; `--uninstall` puts back what it changed (backups `*.bak-test-ops-*`, state in `~/.berth-control/test-ops/install-state.json`).
- **Caps live in `lib/caps.mjs` and are applied twice** (server and CLI): a summary is ≤ 20 lines and ≤ 2,000 characters, failures ≤ 5 × 300, `bct log` ≤ 40 matching lines and never a whole log. Exit codes: 0 green, 1 red, 2 error, 3 nothing to run, 4 still running. Every byte sent to an agent is added to `test_runs.bytes_returned_to_agent`.
- **Capture mode needs no server.** `bct exec -- '<cmd>'` runs the command detached (its own process group, under the governor), output to `~/.berth-control/test-logs/exec/<id>/`; the foreground waits 8 min at most (`BCT_MAX_WAIT_S`), then prints `still running: bct wait <id>`. A shell call killed or moved to the background does not stop it. berth-control imports finished records every 30 s.
- **The worker is its own process**, started by berth-control under the governor (limits twice a suite's, so a suite's own governor acts first), detached, pid in `~/.berth-control/test-ops/worker.json`, checked every 15 s. A berth-control restart or SIGKILL does not stop a run (measured). It exits by itself at an idle moment when its code changes on disk and is started again. It uses plain SQL on the same tables (the schema is TypeScript): **a `test_*` column change is a change in `tools/test-worker.mjs` too.** One worker at a time (`worker.lock`).
- **The governor restarts a command that crosses a limit; a test must not run twice.** The worker (and `bct exec`) watch the governor's record and stop the suite at the first breach, reported as the suite's error. A suite's `timeoutMin` is enforced the same way, not with `--max-age-h`.
- **The run tests what the agent has, not HEAD.** The server snapshots the working tree when the run is asked for (temporary index copied from the real one *with its timestamps*, `git add -A`, `write-tree`, `commit-tree`; no ref, no index touched): a fresh-mtime copy made git trust a same-size edit made in the second after a commit, and the run tested HEAD's file (measured). The worker makes a worktree from it under `~/.berth-control/test-worktrees/` (repo hooks off), links the config's `links`, APFS-clones `node_modules` when the setup files match (a lockfile the commit does not track is copied from the checkout), else runs `setup.install`, and removes it after; stale ones are swept at start. Untracked, non-ignored files become loose objects in the repo until `git gc`.
- **Nothing runs unconfirmed, and berth-control never writes into a project.** Config comes from berth-control's copy (`test_projects.config_json`), else the project's `.claude/tests.json` (read-only), else the detector's proposal. The operator confirms the commands (`confirmed_hash`: commands, links, workspace); any change to them refuses runs until confirmed again. `cost: "spends"` suites are never picked by `--changed`/`--all` and wait for `approved_at`, which only the operator path writes. Operator routes need a signed-in admin from a same-origin browser request and refuse the bct token; a process running as the same OS user could still forge that, so it is a guard for agents that follow the contract, not a wall.
- **The hook must be the only Bash rewriter.** Claude Code runs matching hooks in parallel and does not define which `updatedInput` wins, so the installer folds an RTK hook in behind test-guard (`--chain`). The hook is fail-open (any error: no output, exit 0), reads `~/.berth-control/test-ops/enabled.json` (written by the server), never blocks, sets the call's timeout to 10 min so bct's 8-min wait fits, and logs every rewrite to `~/.berth-control/hooks/test-guard.log` (with `agent=<id>` for a subagent: verified in Claude Code 2.1.340 that hooks fire for subagents' calls).
- **Ports a suite listens on** come from the OS (`BCT_PORT_1…n`), never from the PORTS.md ranges. The suite environment drops berth-control's `PORT`, `HOST`, `NODE_ENV`, `BERTH_CONTROL_*`, sets `CI=1`, and drops the pinned Node from PATH.
- **Retention** 14 days or 2 GB (Settings), oldest first; no run starts below 20 GB free. A red engine run pushes one notification per project and failing-suite set per hour (capture mode never pushes).
- **Triggers (`src/lib/server/test-ops/triggers.ts`, P4).** *git*, per project and off by default: a watch on the checkout's reflog (`logs/HEAD`) plus a 30 s check runs `old..new` when new commits land; a HEAD that does not descend from the last one (switch, reset, rebase) starts over without a run. No git hook is installed: berth-control never writes into a project. *nightly*, global and off by default: once a day within 4 h of `nightly_hour`, every free suite of each enabled project with activity in the last 7 days (`last_activity_at` or a run), with coverage when `nightly_impact`; the day it last started is the `_nightly_last` row in `test_settings`; `POST /api/tests/nightly` starts it by hand. *impact*: confirming changed commands of a project that has maps queues a run that rebuilds them.
- **The CI bridge (P4).** A runner job on this machine calls `bct run --range "$BEFORE..$GITHUB_SHA" --reason ci`. Its checkout is matched to the project by the normalized git remote (https, ssh and scp forms compare equal; only projects whose folder exists; enabled first, then the most recently active), and a `ci` run happens IN that checkout (`test_runs.repo_path`, no snapshot). `--var name=value` fills `{name}` in the delegate's confirmed `ciArgs` (values must match `VAR_VALUE`: nothing a shell reads as syntax). bct appends the summary to `$GITHUB_STEP_SUMMARY`, and a cancelled job (SIGTERM) cancels its run. Example: `tools/test-ops/ci/github-actions.example.yml`.
- **MCP (`tools/test-ops/mcp.mjs`, P4).** Stdio JSON-RPC, no dependencies: `tests_run` and the four reads, each by running bct (same caps, same byte accounting). No capture-mode tool, on purpose: it would give a shell-less agent arbitrary execution. `install.mjs --mcp` registers it.
- **Impact maps (P5).** A coverage run (`test_runs.coverage`: "Build impact map", nightly, or a confirm that changed commands) exports `NODE_V8_COVERAGE` inside each suite's own shell (not the governor's environment: it is a Node process and its report would count), and the worker stores the project files with a function that ran (`test_suites.impact_json`, keyed by `cmdHash(cmd)`). Selection: a changed file a map knows picks exactly the suites that executed it (plus map-less suites by glob); a file no map knows falls back to every suite's globs; `fullOn` still means the full set; the reason per suite is in `selection_json`. Only Node runners produce maps; others keep their globs and say why. The project page lists code files no suite executes.
- **@berth/ui needs `@tailwindcss/vite`** (`vite.config.ts`): without it `app.css`'s import inlines only preflight and no component utility exists. `app.css` maps `--ui-*` onto `--b-*` so its components wear this app's palette.

## Schema

Single SQLite database (WAL mode), schema in `src/lib/server/db/schema.ts`. Tables: `apps`, `runs`, `events`, `log_chunks`, `users`, `snapshots`, `host_readings`, `host_thresholds`. `host_readings.open_files` / `open_files_max` are the machine's open files and the kernel's ceiling; the `open_files_pct` threshold (default 10%) fires an event that names the process holding the most. For additive changes during development use `bun run db:push`; for the runtime path also update the `CREATE TABLE IF NOT EXISTS` in `migrate.ts` so cold boot still works.

`apps.kind` is a free-text discriminator (`vite|wrangler|bun|node|cargo|gradle|java|shell|docker`) used by `start-cmd-suggester.ts`, the dashboard's grouping, and `limits.ts` (the kind decides what the app's governor enforces). To add a new ecosystem, branch in `start-cmd-suggester.ts` on the marker file (e.g. `deno.json`).

## PORTS.md format

Markdown table parsed by `src/lib/server/ports-md.ts`. Columns: `Port | Project | Path | Proto | Tailscale | Systemd Service | Notes`. Anchor pattern: when a `Path` ends with `(apps/foo)`, subsequent rows with relative paths (`apps/jobs`) resolve against that monorepo root. berth-control runs without PORTS.md — apps can be added from the UI.

## Allowed dev-server hosts

`vite.config.ts` allows `localhost`, `127.0.0.1`, and `.ts.net` (every Tailscale tailnet lives under that TLD). Extra hosts come from `BERTH_CONTROL_ALLOWED_HOSTS` (comma-separated, leading dot = subdomain wildcard). Don't hardcode tailnet names in source.

## Conventions worth knowing

- File extensions in imports use `.js` even for `.ts` source (`from './db/index.js'`) — required by Node ESM resolution at runtime. Keep this consistent.
- `$lib` alias is set in `svelte.config.js`; use it instead of relative paths into `src/lib/`.
- Drizzle is used for queries (`db.select().from(...).where(...).get()`). Stick to it — no raw `better-sqlite3` calls outside `db/` and `migrate.ts`.
- Process spawning, file system writes outside `~/.berth-control/`, and `ss`/`tailscale` invocations all live in `src/lib/server/`. Don't introduce new shell-outs from route handlers — wrap them in a server module.
