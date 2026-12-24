import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { test_suites, type TestProject } from '../db/schema.js';
import { effectiveConfig } from './registry.js';
import { git } from '../../../../tools/test-ops/lib/git.mjs';
import { cmdHash } from '../../../../tools/test-ops/lib/config.mjs';

// Test Ops impact maps (docs/test-ops-spec.md §6 v2, P5): per suite, the files
// it executed under V8 coverage. Selection uses them (runs.ts createRun); this
// says what they are, and which code files no suite executes.

const CODE = /\.(?:[mc]?[jt]sx?|svelte|vue)$/;
const NOT_SUBJECT = /(?:^|\/)(?:node_modules|dist|build|\.svelte-kit|coverage|vendor)\/|(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|spec)\/|\.(?:test|spec)\.[mc]?[jt]sx?$|\.d\.ts$|(?:^|\/)[^/]*\.config\.[mc]?[jt]s$/;

export interface ImpactStatus {
  applies: boolean;
  why: string | null;
  suites: { id: string; files: number | null; built_at: Date | null; stale: boolean; note: string | null; sha: string | null }[];
  mapped: number;
  codeFiles: number;
  untested: string[];
  untestedCount: number;
}

/** The maps of a project, and the code files no suite executes (capped at `max`). */
export async function impactStatus(p: TestProject, max = 300): Promise<ImpactStatus> {
  const cfg = effectiveConfig(p).config;
  const empty: ImpactStatus = { applies: false, why: null, suites: [], mapped: 0, codeFiles: 0, untested: [], untestedCount: 0 };
  if (!cfg) return { ...empty, why: 'no usable config' };
  if (cfg.delegate) return { ...empty, why: "this project's own runner picks its suites; impact maps are for suites berth-control picks" };
  const rows = db.select().from(test_suites).where(eq(test_suites.project_id, p.id)).all();
  const union = new Set<string>();
  const suites = cfg.suites.map((s) => {
    const r = rows.find((x) => x.suite_id === s.id);
    const stale = !!r?.impact_built_at && r.impact_cmd_hash !== cmdHash(s.cmd);
    if (r?.impact_json && !stale) {
      try {
        for (const f of JSON.parse(r.impact_json) as string[]) union.add(f);
      } catch {
        /* */
      }
    }
    return { id: s.id, files: r?.impact_json ? r.impact_files ?? null : null, built_at: r?.impact_built_at ?? null, stale, note: r?.impact_note ?? null, sha: r?.impact_sha ?? null };
  });
  const mapped = suites.filter((s) => s.files && !s.stale).length;
  if (!mapped || !p.is_git) return { ...empty, applies: true, suites, mapped };
  let tracked: string[] = [];
  try {
    tracked = (await git(p.realpath, ['ls-files'])).split('\n').filter(Boolean);
  } catch {
    /* */
  }
  const code = tracked.filter((f) => CODE.test(f) && !NOT_SUBJECT.test(f));
  const untested = code.filter((f) => !union.has(f));
  return { applies: true, why: null, suites, mapped, codeFiles: code.length, untested: untested.slice(0, max), untestedCount: untested.length };
}
