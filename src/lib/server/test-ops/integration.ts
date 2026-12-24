import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TOKEN_PATH, ENABLED_FILE } from '../../../../tools/test-ops/lib/paths.mjs';

// What the agents' side has (docs/test-ops-spec.md §10), for the Settings
// page: bct on PATH, the hook in Claude Code's settings, the skill, the
// CLAUDE.md lines. tools/test-ops/install.mjs puts them there.

export function integrationStatus() {
  const home = homedir();
  const read = (p: string) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return '';
    }
  };
  return {
    bct: existsSync(join(home, '.local/bin/bct')),
    hook: read(join(home, '.claude/settings.json')).includes('.berth-control/hooks/test-guard.mjs'),
    skill: existsSync(join(home, '.claude/skills/test-ops/SKILL.md')),
    claudeMd: read(join(home, '.claude/CLAUDE.md')).includes('<!-- test-ops:begin'),
    token: existsSync(TOKEN_PATH),
    enabledFile: existsSync(ENABLED_FILE),
    hookLog: join(home, '.berth-control/hooks/test-guard.log')
  };
}
