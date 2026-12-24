// Test Ops: the token budget (docs/test-ops-spec.md §9). Everything an agent
// reads about a test run is built here, and capped here, so the CLI, the
// server and the worker cannot disagree about what "a short summary" is.
//
// Plain ESM with no dependencies: bct (any Node on PATH), the test worker
// (berth-control's Node) and the SvelteKit server all import it.

/** The hard caps of §9. The CLI applies them again before it prints. */
export const CAPS = Object.freeze({
  /** Lines of a run summary. */
  lines: 20,
  /** Characters of a run summary. */
  chars: 2000,
  /** Failure excerpts in a summary or from `bct failures`. */
  failures: 5,
  /** Characters of one failure excerpt. */
  failureChars: 300,
  /** Lines `bct log --grep` returns. */
  logLines: 40,
  /** Characters of one line `bct log` returns. */
  logLineChars: 300,
  /** Failures stored per suite run (the portal shows them all). */
  storedFailures: 50
});

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** @param {string} s */
export function stripAnsi(s) {
  return String(s).replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
}

/** Cut to n characters, marking the cut. @param {unknown} s @param {number} n */
export function clip(s, n) {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, Math.max(0, n - 1)) + '…' : t;
}

// Token-like strings (§7). Masked before a line is stored as a failure
// message or returned to an agent.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{10,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
];

/** Mask secrets in a line of output. @param {string} line */
export function redact(line) {
  let s = String(line ?? '');
  for (const re of SECRET_PATTERNS) s = s.replace(re, '[redacted]');
  s = s.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 [redacted]');
  // user:pass@ in a URL
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:\/@]+:[^\s@\/]+@/gi, '$1[redacted]@');
  // 32+ hex
  s = s.replace(/\b[0-9a-fA-F]{32,}\b/g, '[redacted]');
  // 32+ base64: only a run that mixes upper, lower and digits, so a long path
  // or identifier is left alone.
  s = s.replace(/[A-Za-z0-9+\/_-]{32,}={0,2}/g, (m) =>
    /[0-9]/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) && (m.match(/\//g) ?? []).length <= 2 ? '[redacted]' : m
  );
  return s;
}

/** "12s", "3m04s", "1h02m". @param {number|null|undefined} ms */
export function fmtDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '?';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** @type {Record<string,string>} */
const SUITE_WORD = {
  passed: 'PASS',
  failed: 'FAIL',
  error: 'ERR',
  cancelled: 'CANC',
  skipped: 'SKIP',
  queued: 'WAIT',
  running: 'RUN'
};

/** @param {{passed?:number|null, failed?:number|null, skipped?:number|null}} s */
export function countsOf(s) {
  const p = s.passed ?? null, f = s.failed ?? null;
  if (p == null && f == null) return '';
  const total = (p ?? 0) + (f ?? 0);
  return `${p ?? 0}/${total}${s.skipped ? ` (${s.skipped} skipped)` : ''}`;
}

/**
 * One failure as the agent reads it.
 * @param {{suite_id?:string|null, name?:string|null, file?:string|null, line?:number|null, message?:string|null}} f
 */
export function failureLine(f) {
  const where = f.file ? `${f.file}${f.line ? ':' + f.line : ''} ` : '';
  const name = f.name ? `${f.name} — ` : '';
  const msg = (f.message ?? '').replace(/\s+/g, ' ').trim();
  return clip(redact(`✗ ${f.suite_id ? f.suite_id + ': ' : ''}${where}${name}${msg}`), CAPS.failureChars);
}

/**
 * Apply the line and character caps to finished lines.
 * @param {string[]} lines
 * @param {number} [maxLines]
 * @param {number} [maxChars]
 */
export function capLines(lines, maxLines = CAPS.lines, maxChars = CAPS.chars) {
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const l of lines.slice(0, maxLines)) {
    const line = clip(l, CAPS.failureChars + 40);
    if (used + line.length + 1 > maxChars) {
      out.push('… (summary cut at the cap)');
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
}

/**
 * @typedef {{suite_id:string, status:string, duration_ms?:number|null, passed?:number|null, failed?:number|null, skipped?:number|null, summary_line?:string|null, flaky?:boolean|number|null}} SuiteRow
 * @typedef {{suite_id?:string|null, name?:string|null, file?:string|null, line?:number|null, message?:string|null}} FailureRow
 */

/**
 * The summary of an engine run (§9): a header, one line per suite, and on
 * red at most 5 failure excerpts. At most 20 lines and 2,000 characters.
 *
 * @param {{id:number|string, project:string, ref_label:string, status:string, duration_ms?:number|null, note?:string|null}} run
 * @param {SuiteRow[]} suites
 * @param {FailureRow[]} failures
 */
export function formatRunText(run, suites, failures) {
  const red = run.status === 'failed' || run.status === 'error';
  const head = `bct #${run.id} ${run.project} · ${run.ref_label} · ${suites.length} suite${suites.length === 1 ? '' : 's'} · ${run.status.toUpperCase()}${run.duration_ms != null ? ' in ' + fmtDuration(run.duration_ms) : ''}`;
  const lines = [head];
  if (run.note) lines.push(clip(run.note, 200));
  const fails = red ? failures.slice(0, CAPS.failures).map(failureLine) : [];
  const footer = red ? [`more: bct failures ${run.id} · bct log ${run.id} <suite> --grep <re>`] : [];
  const room = CAPS.lines - lines.length - fails.length - footer.length;
  /** @param {SuiteRow} s */
  const suiteLine = (s) => {
    const word = SUITE_WORD[s.status] ?? s.status.toUpperCase();
    const counts = countsOf(s);
    const tail = counts || (s.summary_line ? clip(s.summary_line, 90) : '');
    const flaky = s.flaky ? ' (flaky: passed on retry)' : '';
    const why = s.status === 'error' && s.summary_line && counts ? ' — ' + clip(s.summary_line, 90) : '';
    return `${word} ${s.suite_id} ${fmtDuration(s.duration_ms)}${tail ? ' ' + tail : ''}${flaky}${why}`;
  };
  if (suites.length <= room) lines.push(...suites.map(suiteLine));
  else {
    // Too many suites for the cap: every suite that is not green gets its
    // line, the green ones are counted.
    const notGreen = suites.filter((s) => s.status !== 'passed');
    const green = suites.filter((s) => s.status === 'passed');
    const shown = notGreen.slice(0, Math.max(0, room - 1)).map(suiteLine);
    lines.push(...shown);
    const hidden = notGreen.length - shown.length;
    lines.push(`PASS ×${green.length}${hidden > 0 ? ` · ${hidden} more not green` : ''} (bct status for the list)`);
  }
  lines.push(...fails, ...footer);
  return capLines(lines);
}

/**
 * The summary of a capture-mode command (`bct exec`, §9): the header, the
 * exit code, the last line, at most 5 failure excerpts.
 *
 * @param {{id:string, exit_code:number|null, duration_ms?:number|null, lines?:number|null, signal?:string|null, stopped?:string|null}} rec
 * @param {{passed?:number|null, failed?:number|null, skipped?:number|null, last?:string|null, failures?:FailureRow[]}} parsed
 */
export function formatExecText(rec, parsed) {
  const ok = rec.exit_code === 0;
  const head = `bct exec ${rec.id} · ${rec.stopped ? 'stopped' : 'exit ' + (rec.exit_code ?? rec.signal ?? '?')} · ${fmtDuration(rec.duration_ms)} · ${rec.lines ?? 0} lines logged`;
  const lines = [head];
  if (rec.stopped) lines.push(clip(rec.stopped, 200));
  const counts = countsOf(parsed);
  if (counts) lines.push(`tests: ${counts} passed`);
  if (parsed.last) lines.push(clip(redact(`last: ${parsed.last}`), CAPS.failureChars));
  if (!ok) {
    for (const f of (parsed.failures ?? []).slice(0, CAPS.failures)) lines.push(failureLine(f));
    lines.push(`more: bct log ${rec.id} --grep <re>`);
  }
  return capLines(lines);
}

/** Bytes of a text as it leaves (what the agent's context pays for). @param {string} s */
export function byteLength(s) {
  return Buffer.byteLength(String(s ?? ''), 'utf8');
}
