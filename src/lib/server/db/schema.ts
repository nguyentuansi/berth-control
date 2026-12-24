import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

/** A managed app. One row = one dev server Berth knows about. */
export const apps = sqliteTable('apps', {
  id: text('id').primaryKey(),               // slug, stable
  name: text('name').notNull(),
  project_path: text('project_path').notNull(),
  port: integer('port'),                      // null if the app doesn't expose a port
  kind: text('kind').notNull().default('shell'), // vite|wrangler|bun|node|cargo|gradle|java|shell|docker
  start_cmd: text('start_cmd'),
  stop_cmd: text('stop_cmd'),
  /** Run before start_cmd every time the app starts. Same shell, same cwd.
   *  Use for "build the workspace deps before serving" / "generate routes"
   *  / "run db push" — anything that has to be one-shot in front of the
   *  serve loop. Failure here aborts the start and surfaces in the mini-log. */
  prebuild_cmd: text('prebuild_cmd'),
  /** JSON, nullable: what replaces this app's kind defaults in the governor
   *  it runs under — see limits.ts for the keys. `{"govern": false}` runs it
   *  bare. Set through PUT /api/apps/<id>/limits. */
  limits: text('limits'),
  env_file: text('env_file'),
  healthcheck_url: text('healthcheck_url'),
  /** The `Host:` header the tailnet proxy sends to the dev server. Null = `localhost:<port>`. Set it for a dev
   *  server that routes by host name, e.g. `acme.localhost:5357` for an app that picks a tenant from its subdomain. */
  rewrite_host: text('rewrite_host'),
  group_tag: text('group_tag'),
  hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
  notes: text('notes'),
  /** Who created this app. Drives the private/invited visibility model —
   *  see app_grants below for the delegate list. */
  owner_login: text('owner_login'),
  /** `private` (owner only, loopback) · `invited` (owner + grants, tailnet
   *  exposed) · `public` (everyone signed in, tailnet exposed). */
  visibility: text('visibility', { enum: ['private', 'invited', 'public'] })
    .notNull()
    .default('private'),
  /** When non-null, this row is a subapp inside a monorepo whose root row is
   *  the parent. The dashboard nests children under their parent in the UI;
   *  the supervisor still treats each row as an independent process. */
  parent_id: text('parent_id'),
  /** When true, this row is a monorepo root with children. Cards for these
   *  rows expose a "Start all subapps" action. */
  is_monorepo: integer('is_monorepo', { mode: 'boolean' }).notNull().default(false),
  created_at: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updated_at: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date())
});

/** Per-app repo sync state. One row per app that has a git workspace at
 *  `project_path/.git`. Updated by the background fetcher + manual fetch
 *  endpoint; read by the dashboard SSE snapshot so cards can show
 *  "↑N behind" badges without doing any git work per render. */
export const repo_states = sqliteTable('repo_states', {
  app_id: text('app_id')
    .primaryKey()
    .references(() => apps.id, { onDelete: 'cascade' }),
  default_branch: text('default_branch'),                                            // e.g. "main"
  local_sha: text('local_sha'),
  remote_sha: text('remote_sha'),
  commits_behind: integer('commits_behind').notNull().default(0),
  commits_ahead: integer('commits_ahead').notNull().default(0),
  /** idle · queued · fetching · pulling · error */
  fetch_status: text('fetch_status').notNull().default('idle'),
  fetch_error: text('fetch_error'),
  last_fetched_at: integer('last_fetched_at', { mode: 'timestamp_ms' }),
  last_pulled_at: integer('last_pulled_at', { mode: 'timestamp_ms' }),
  /** For monorepo apps: JSON array of detected-but-not-yet-registered subapp
   *  paths from the most recent inspect after fetch. Lets the dashboard show
   *  "↑3 new subapps" so the user can register the new ones in one click. */
  new_subapp_paths: text('new_subapp_paths')
});

/** Per-app delegate grants for `visibility = 'invited'`. Each row = "this
 *  user can see + start/stop this app". The owner row itself is implicit
 *  (apps.owner_login) and not duplicated here. */
export const app_grants = sqliteTable('app_grants', {
  app_id: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  user_login: text('user_login').notNull(),
  granted_at: integer('granted_at', { mode: 'timestamp_ms' }).notNull(),
  granted_by: text('granted_by')
});

/** A single run (start → stop) of an app. */
export const runs = sqliteTable('runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  app_id: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  pid: integer('pid').notNull(),
  pgid: integer('pgid'),                      // process-group id; SIGTERM here kills the whole tree
  started_at: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
  stopped_at: integer('stopped_at', { mode: 'timestamp_ms' }),
  exit_code: integer('exit_code'),
  log_path: text('log_path')
});

// ── host monitoring (system-wide CPU/RAM/temps/GPU/net time-series) ──
// Ported from pcmonitor / SysWatch. One row per sample tick (every 10–60s).
// All columns are nullable because metric availability varies by platform
// (e.g. no /sys/class/hwmon on macOS, no nvidia-smi without an NVIDIA GPU,
// no powermetrics without sudo). The collector writes whatever it could read;
// the UI hides nulls instead of plotting them as zero.
//
// Storage rationale: a wide-flat schema beats a tall key/value schema for
// time-series under SQLite — the BRIN-style ts index lookups stay O(log n)
// and the charts page can pull 90 days × ~1 minute granularity (~130k rows)
// in one SELECT without a JOIN or pivot.
export const host_readings = sqliteTable('host_readings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ts: integer('ts', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date()),

  // CPU utilization 0..100 (% busy across the sample window).
  cpu_util_total: real('cpu_util_total'),
  /** JSON array of per-core utilization (length = core count, discovered at runtime). */
  cpu_util_cores: text('cpu_util_cores'),

  // CPU temperatures (°C). Discovered at runtime from /sys/class/hwmon or
  // powermetrics; null if no source on this platform / kernel.
  cpu_pkg_temp: real('cpu_pkg_temp'),
  /** JSON array of per-core temps; same length as cpu_util_cores when present. */
  cpu_core_temps: text('cpu_core_temps'),

  // GPU (nvidia-smi on Linux with NVIDIA; powermetrics gpu_power on macOS).
  gpu_temp: real('gpu_temp'),
  gpu_power_w: real('gpu_power_w'),
  gpu_mem_used_mb: real('gpu_mem_used_mb'),
  gpu_mem_total_mb: real('gpu_mem_total_mb'),
  gpu_fan_pct: real('gpu_fan_pct'),
  gpu_util_pct: real('gpu_util_pct'),

  // Memory (MB).
  mem_total_mb: real('mem_total_mb'),
  mem_available_mb: real('mem_available_mb'),
  mem_buffers_mb: real('mem_buffers_mb'),
  mem_cached_mb: real('mem_cached_mb'),
  swap_total_mb: real('swap_total_mb'),
  swap_free_mb: real('swap_free_mb'),

  // Disk at / (GB).
  disk_total_gb: real('disk_total_gb'),
  disk_used_gb: real('disk_used_gb'),
  disk_avail_gb: real('disk_avail_gb'),

  // Open files on the whole machine and the kernel's ceiling for them
  // (macOS kern.num_files / kern.maxfiles; Linux /proc/sys/fs/file-nr).
  // A process that leaks sockets shows here long before RAM does.
  open_files: integer('open_files'),
  open_files_max: integer('open_files_max'),

  // Network bytes-per-second per interface, deltaed from the previous sample.
  // Stored as a JSON object: { "<iface>": { "rx_bps": number, "tx_bps": number } }.
  // Interfaces are discovered at runtime from /proc/net/dev (Linux) or
  // netstat -ib (macOS). NEVER hardcode names like `eno1` or `tailscale0`.
  net_per_iface: text('net_per_iface'),

  // Motherboard / NVMe / WiFi / ACPI temperatures. JSON of name → °C so
  // platform-specific sensor layouts (which vary by hardware AND OS) stay
  // expressive without a schema change.
  // Example Linux: {"nvme_composite": 42.0, "acpi_temp1": 31.0}
  // Example macOS: {"smc_thermal_pressure": 0.0}
  misc_temps: text('misc_temps')
});

/** Browser push subscriptions for host-monitor alerts. One row per device
 *  the user has authorized via the browser's PushManager API. The endpoint
 *  is unique (browsers won't issue duplicate endpoints for the same origin),
 *  so we use it as the natural key. */
export const push_subscriptions = sqliteTable('push_subscriptions', {
  /** Stable id (used as the de-dup key in the UI). */
  id: text('id').primaryKey(),
  /** The push service URL the browser hands us. NEVER displayed; treated as
   *  a credential. Goes only to web-push at send time. */
  endpoint: text('endpoint').notNull().unique(),
  /** Cryptographic keys derived by the browser. Required by web-push for
   *  payload encryption. */
  p256dh_key: text('p256dh_key').notNull(),
  auth_key: text('auth_key').notNull(),
  /** User-agent string for the operator's reference — lets them recognize
   *  which device a row belongs to. Optional. */
  user_agent: text('user_agent'),
  created_at: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date())
});

/** Single-row table for VAPID keys. The VAPID public key is shared with
 *  browsers as part of the subscribe flow; the private key signs each push.
 *  Generated once at first boot and persisted so subscriptions survive
 *  restarts. A row with id=1 is enforced via a CHECK constraint. */
export const vapid_keys = sqliteTable('vapid_keys', {
  id: integer('id').primaryKey(),
  public_key: text('public_key').notNull(),
  private_key: text('private_key').notNull(),
  created_at: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date())
});

/** User-configurable alert thresholds. Single row per metric so the UI can
 *  CRUD them without a join. Per-metric warn level only — alerting is
 *  triggered when the latest sample exceeds the threshold, with a cooldown
 *  period to avoid storms. Set warn_value to null to disable that metric. */
export const host_thresholds = sqliteTable('host_thresholds', {
  /** Logical metric key. Examples: 'cpu_temp', 'gpu_temp', 'disk_pct',
   *  'ram_pct'. The collector evaluates against the named metric from each
   *  sample tick. */
  key: text('key').primaryKey(),
  warn_value: real('warn_value'),
  /** Suppress repeat alerts for the same key for this many seconds. */
  cooldown_secs: integer('cooldown_secs').notNull().default(900),
  /** When the most recent alert for this key fired. Updated by the collector
   *  on dispatch. Persists across restarts so cooldowns don't reset on boot. */
  last_fired_at: integer('last_fired_at', { mode: 'timestamp_ms' }),
  updated_at: integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date())
});

/** Audit trail. */
export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  app_id: text('app_id'),
  ts: integer('ts', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date()),
  user_login: text('user_login'),
  level: text('level').notNull().default('info'), // info|warn|error
  msg: text('msg').notNull()
});

/** Rolling log buffer (last ~1000 lines per run kept here; full log on disk). */
export const log_chunks = sqliteTable('log_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  run_id: integer('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  ts: integer('ts', { mode: 'timestamp_ms' }).notNull(),
  stream: text('stream').notNull(),           // stdout|stderr
  line: text('line').notNull()
});

/** User identities. Identity may come from a Tailscale serve header (loopback
 *  only), a password login, or an OS-user fallback on direct loopback. */
export const users = sqliteTable('users', {
  login: text('login').primaryKey(),
  role: text('role').notNull().default('viewer'),     // admin|viewer
  display_name: text('display_name'),
  password_hash: text('password_hash'),               // null = Tailscale/OS-only
  created_at: integer('created_at', { mode: 'timestamp_ms' }),
  tour_completed_at: integer('tour_completed_at', { mode: 'timestamp_ms' }),
  // Independent from `tour_completed_at`: the checklist and the spotlight
  // tour are two distinct onboarding affordances and the user can dismiss
  // them separately. "Got it" on the tour stamps tour_completed_at only;
  // closing the checklist's X button stamps this one only.
  checklist_dismissed_at: integer('checklist_dismissed_at', { mode: 'timestamp_ms' }),
  last_seen: integer('last_seen', { mode: 'timestamp_ms' })
});

/** Opaque session id stored in the `berth_session` cookie. */
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),                                                  // 64-char hex
  user_login: text('user_login').notNull().references(() => users.login, { onDelete: 'cascade' }),
  created_at: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  expires_at: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  source: text('source').notNull(),                                             // password|tailscale-header|qr|os-user
  user_agent: text('user_agent')
});

/** One-shot login tokens. Used by QR sign-in: desktop mints a token, phone
 *  claims it via the tailnet, desktop swaps the claim for a real session. */
export const login_tokens = sqliteTable('login_tokens', {
  token: text('token').primaryKey(),                                            // 64-char hex
  kind: text('kind').notNull(),                                                 // qr
  created_at: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  expires_at: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  claimed_by: text('claimed_by'),                                               // login of phone-side claimer
  consumed: integer('consumed', { mode: 'boolean' }).notNull().default(false)
});

/** Saved "profile" of which apps should be up — e.g. "frontend stack" or "review mode". */
export const snapshots = sqliteTable('snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  app_ids: text('app_ids').notNull(),    // JSON array of app ids
  created_at: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  created_by: text('created_by')
});

/**
 * Minute-resolution liveness samples. The server heartbeat (uptime.ts) writes
 * one row per (app_id, minute) recording whether the app's port had a local
 * listener at the time of polling. Powers the uptime sparkline for apps
 * Berth doesn't directly supervise (e.g. external systemd units).
 *
 * Conflict policy on (app_id, ts): `up = MAX(existing, new)` — any 'up'
 * reading within a minute makes that minute count as up.
 */
export const uptime_samples = sqliteTable('uptime_samples', {
  app_id: text('app_id').notNull(),
  ts: integer('ts').notNull(),
  up: integer('up').notNull()
});

// ── Test Ops (docs/test-ops-spec.md §7) ──────────────────────────────────
// Prefixed test_ because `runs` is already an app's start → stop. The test
// worker (tools/test-worker.mjs, a separate process) reads and writes these
// same tables with plain SQL; a column change here is a change there too.

/** A project Test Ops knows: discovered from Claude Code history, the apps
 *  table, or added by hand. Its identity is its realpath (a linked worktree
 *  maps back to the main repo). */
export const test_projects = sqliteTable('test_projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  realpath: text('realpath').notNull().unique(),
  remote: text('remote'),
  name: text('name').notNull(),
  /** discovered · enabled · paused · archived */
  state: text('state').notNull().default('discovered'),
  /** The state to go back to when an archived project is active again. */
  prev_state: text('prev_state'),
  /** JSON array: claude · apps · manual */
  sources: text('sources'),
  is_git: integer('is_git', { mode: 'boolean' }).notNull().default(true),
  /** Run what each new commit on this checkout changed (§12, P4). Off by default. */
  trigger_git: integer('trigger_git', { mode: 'boolean' }).notNull().default(false),
  /** The HEAD the git trigger last saw. */
  git_head: text('git_head'),
  /** override · project · proposal: where the effective config came from at
   *  the last look (the effective config is re-read on every run). */
  config_source: text('config_source'),
  /** berth-control's copy of the config (§5): wins over .claude/tests.json. */
  config_json: text('config_json'),
  /** The detector's proposal (§5.2), with its notes. Never run unconfirmed. */
  proposal_json: text('proposal_json'),
  proposal_notes: text('proposal_notes'),
  /** What the operator confirmed: the hash of every command (config.mjs
   *  confirmedHash) and the config itself, for the diff when it changes. */
  confirmed_hash: text('confirmed_hash'),
  confirmed_json: text('confirmed_json'),
  confirmed_by: text('confirmed_by'),
  confirmed_at: integer('confirmed_at', { mode: 'timestamp_ms' }),
  last_activity_at: integer('last_activity_at', { mode: 'timestamp_ms' }),
  created_at: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date()),
  updated_at: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date())
});

/** Per project and suite: what it last did. */
export const test_suites = sqliteTable('test_suites', {
  project_id: integer('project_id').notNull().references(() => test_projects.id, { onDelete: 'cascade' }),
  suite_id: text('suite_id').notNull(),
  cmd_hash: text('cmd_hash'),
  last_status: text('last_status'),
  last_run_at: integer('last_run_at', { mode: 'timestamp_ms' }),
  median_ms: integer('median_ms'),
  /** The impact map (§6 v2, P5): JSON list of the files this suite executed,
   *  relative to the repo root, from a run with V8 coverage on. Valid while
   *  impact_cmd_hash is the suite's command's hash. */
  impact_json: text('impact_json'),
  impact_files: integer('impact_files'),
  impact_cmd_hash: text('impact_cmd_hash'),
  impact_sha: text('impact_sha'),
  impact_built_at: integer('impact_built_at', { mode: 'timestamp_ms' }),
  /** Why there is no map (the suite does not run on Node, …). */
  impact_note: text('impact_note')
});

/** One request to run tests: queued → running → passed|failed|cancelled|error.
 *  A capture-mode command (bct exec) is imported as a run with exec_id set. */
export const test_runs = sqliteTable('test_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  project_id: integer('project_id').notNull().references(() => test_projects.id, { onDelete: 'cascade' }),
  /** JSON {mode, range?, base?, suites?}: the supersede key. */
  ref_spec: text('ref_spec').notNull(),
  ref_label: text('ref_label').notNull(),
  head_sha: text('head_sha'),
  base_sha: text('base_sha'),
  /** The commit the worktree is made from: a snapshot of the working tree. */
  snapshot_sha: text('snapshot_sha'),
  /** agent · ui · git · nightly · ci */
  reason: text('reason').notNull(),
  priority: integer('priority').notNull().default(0),
  /** The agent's session id, or the operator's login. */
  requested_by: text('requested_by'),
  status: text('status').notNull().default('queued'),
  /** The effective config when the run was asked for, and what it runs. */
  config_json: text('config_json'),
  suites_json: text('suites_json'),
  delegate_args: text('delegate_args'),
  /** JSON {suite: why it was picked}. */
  selection_json: text('selection_json'),
  /** The git checkout the run comes from: the project's own, or another
   *  checkout of the same remote (a CI job's). */
  repo_path: text('repo_path'),
  /** Collect V8 coverage and rebuild impact maps (P5). */
  coverage: integer('coverage', { mode: 'boolean' }).notNull().default(false),
  changed_count: integer('changed_count'),
  needs_approval: integer('needs_approval', { mode: 'boolean' }).notNull().default(false),
  approved_by: text('approved_by'),
  approved_at: integer('approved_at', { mode: 'timestamp_ms' }),
  cancel_requested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
  worker_pid: integer('worker_pid'),
  workspace_path: text('workspace_path'),
  note: text('note'),
  exec_id: text('exec_id').unique(),
  summary_text: text('summary_text'),
  bytes_returned_to_agent: integer('bytes_returned_to_agent').notNull().default(0),
  log_bytes: integer('log_bytes').notNull().default(0),
  /** "unit,e2e" — the red signature for notification dedupe (§11). */
  signature: text('signature'),
  notified_at: integer('notified_at', { mode: 'timestamp_ms' }),
  /** pushed · suppressed (same signature within the hour) · stale · off */
  notify_result: text('notify_result'),
  created_at: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date()),
  started_at: integer('started_at', { mode: 'timestamp_ms' }),
  finished_at: integer('finished_at', { mode: 'timestamp_ms' })
});

export const test_suite_runs = sqliteTable('test_suite_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  run_id: integer('run_id').notNull().references(() => test_runs.id, { onDelete: 'cascade' }),
  suite_id: text('suite_id').notNull(),
  status: text('status').notNull(),
  duration_ms: integer('duration_ms'),
  passed: integer('passed'),
  failed: integer('failed'),
  skipped: integer('skipped'),
  summary_line: text('summary_line'),
  parser: text('parser'),
  log_path: text('log_path'),
  log_bytes: integer('log_bytes'),
  attempts: integer('attempts').notNull().default(1),
  flaky: integer('flaky', { mode: 'boolean' }).notNull().default(false),
  started_at: integer('started_at', { mode: 'timestamp_ms' }),
  finished_at: integer('finished_at', { mode: 'timestamp_ms' })
});

export const test_failures = sqliteTable('test_failures', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  suite_run_id: integer('suite_run_id').notNull().references(() => test_suite_runs.id, { onDelete: 'cascade' }),
  name: text('name'),
  file: text('file'),
  line: integer('line'),
  /** Redacted, at most 300 characters. */
  message: text('message')
});

/** Key → JSON value: concurrency, retention, notifications (§11 Settings). */
export const test_settings = sqliteTable('test_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
});

export type TestProject = typeof test_projects.$inferSelect;
export type TestRun = typeof test_runs.$inferSelect;
export type TestSuiteRun = typeof test_suite_runs.$inferSelect;
export type TestFailure = typeof test_failures.$inferSelect;

export type App = typeof apps.$inferSelect;
export type NewApp = typeof apps.$inferInsert;
export type AppGrant = typeof app_grants.$inferSelect;
export type RepoState = typeof repo_states.$inferSelect;
export type Visibility = 'private' | 'invited' | 'public';
export type Run = typeof runs.$inferSelect;
export type Event = typeof events.$inferSelect;
export type LogChunk = typeof log_chunks.$inferSelect;
export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type LoginToken = typeof login_tokens.$inferSelect;
export type Snapshot = typeof snapshots.$inferSelect;
