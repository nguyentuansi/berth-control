import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types.js';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db/index.js';
import { test_runs, test_suites } from '$lib/server/db/schema.js';
import { effectiveConfig, getProject } from '$lib/server/test-ops/registry.js';
import { unifiedDiff } from '$lib/server/test-ops/diff.js';
import { readProjectFile } from '../../../../../tools/test-ops/lib/config.mjs';
import { impactStatus } from '$lib/server/test-ops/impact.js';
import { readSettings } from '$lib/server/test-ops/settings.js';
import { nightlyLast } from '$lib/server/test-ops/triggers.js';

export const load: PageServerLoad = async ({ params }) => {
  const p = getProject(Number(params.id));
  if (!p) throw error(404, 'No such project');
  const eff = effectiveConfig(p);
  const pretty = (v: unknown) => JSON.stringify(v, null, 2);
  const current = eff.config ? pretty(eff.config) : null;
  let confirmedDiff: string | null = null;
  if (p.confirmed_json && current && !eff.confirmed) {
    confirmedDiff = unifiedDiff(pretty(JSON.parse(p.confirmed_json)), current, 'as confirmed', 'now');
  }
  let proposalDiff: string | null = null;
  if (p.proposal_json && current && eff.source !== 'proposal') {
    const prop = pretty(JSON.parse(p.proposal_json));
    if (prop !== current) proposalDiff = unifiedDiff(current, prop, 'in use', 'proposed now');
  }
  const stats = db.select().from(test_suites).where(eq(test_suites.project_id, p.id)).all();
  const runs = db.select().from(test_runs).where(eq(test_runs.project_id, p.id)).orderBy(desc(test_runs.id)).limit(25).all();
  const file = readProjectFile(p.realpath);
  const settings = readSettings();
  return {
    impact: await impactStatus(p, 300),
    nightly: { on: settings.nightly, hour: settings.nightly_hour, impact: settings.nightly_impact, last: nightlyLast() },
    project: { ...p, sources: JSON.parse(p.sources ?? '[]') as string[] },
    effective: { config: eff.config, source: eff.source, error: eff.error, confirmed: eff.confirmed, hash: eff.hash },
    current,
    confirmedDiff,
    proposalDiff,
    proposalNotes: p.proposal_notes?.split('\n').filter(Boolean) ?? [],
    projectFile: { exists: file.exists, error: file.error, path: file.path },
    stats: Object.fromEntries(stats.map((s) => [s.suite_id, s])),
    runs: runs.map((r) => ({ id: r.id, status: r.status, ref_label: r.ref_label, reason: r.reason, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at, exec_id: r.exec_id, bytes: r.bytes_returned_to_agent, log_bytes: r.log_bytes }))
  };
};
