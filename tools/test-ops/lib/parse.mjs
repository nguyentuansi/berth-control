// Test Ops: one normalized result model (docs/test-ops-spec.md §8).
//
//   parseOutput(text, { parser, exitCode, junit }) →
//     { parser, passed, failed, skipped, failures: [{name, file, line, message}], last, summary }
//
// Order: structured output when the suite emits it (JUnit XML, vitest/jest
// --json, Playwright --reporter=json, go test -json, cargo's libtest json),
// then line parsers ("N/M assertions pass", "N passed, M failed", runner
// summaries, TAP), then the fallback: the exit code, the last non-empty
// line, and the first 5 FAIL-like lines. A delegate's one-line-per-suite
// output is parseDelegateLines().

import { stripAnsi, clip, redact, CAPS } from './caps.mjs';

/** @typedef {{name?:string|null, file?:string|null, line?:number|null, message?:string|null}} Failure */
/** @typedef {{parser:string, passed:number|null, failed:number|null, skipped:number|null, failures:Failure[], last:string, summary:string}} Parsed */

/** A line that reports a failure, in the shapes runners print. */
export const FAIL_LINE = new RegExp(
  [
    '^\\s*(?:FAIL(?:ED)?\\b|✗|✘|✖|×|not ok\\b|--- FAIL|● |\\(fail\\)|Error:|error(?:\\[E\\d+\\])?:|AssertionError|thread \\S+ panicked)',
    '\\berror TS\\d+:',
    '\\.\\.\\. FAILED$'
  ].join('|')
);
/** Lines that look like failures but are summaries. */
const NOT_A_FAILURE = /^\s*(?:FAIL(?:ED)?\s*[:=]?\s*\d*\s*$|Tests?:|Test Files|\d+ (?:failed|failing)|✖ failing tests:)/;
const FILE_LINE = /((?:\.{0,2}\/)?[\w@.\/-]*[\w-]+\.[a-zA-Z]{1,6})[:(](\d+)/;
/** A path with no line: "FAIL  src/a.test.ts > adds". */
const FILE_ONLY = /(?:^|\s)((?:\.{0,2}\/)?[\w@.-]+\/[\w@.\/-]*[\w-]+\.[a-zA-Z]{1,6}|[\w@.-]+\.(?:test|spec)\.[a-zA-Z]{1,6})(?=\s|$|:)/;

/** @param {string} line @returns {Failure} */
function failureFromLine(line, prev = '') {
  const clean = line.trim();
  // A location on the line before counts only when that line is nothing but
  // a location (svelte-check prints "/abs/file.svelte:12:5" then "Error: …").
  const m = clean.match(FILE_LINE) ?? (/^\s*\S+[:(]\d+(?:[:,]\d+)?\)?\s*$/.test(prev) ? prev.match(FILE_LINE) : null);
  const f = m ? null : clean.match(FILE_ONLY);
  return {
    name: null,
    file: m ? m[1] : f ? f[1] : null,
    line: m ? Number(m[2]) : null,
    message: clip(redact(clean), CAPS.failureChars)
  };
}

/** The first FAIL-like lines, deduplicated. @param {string[]} lines */
export function failLines(lines, max = CAPS.storedFailures) {
  /** @type {Failure[]} */
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i];
    if (!FAIL_LINE.test(l) || NOT_A_FAILURE.test(l)) continue;
    const key = l.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(failureFromLine(l, lines[i - 1] ?? ''));
  }
  return out;
}

/** Trailers a runner prints after its result: timing, not a result. */
const TRAILER = /^\s*(?:[ℹ#]\s*[a-z_]+\s+[\d.]+\s*$|Duration\s|Start at\s|Ran all test suites)/;

/** The last line that says something: "}" or "]" closing an error dump does not, nor a timing trailer. @param {string[]} lines */
function lastLine(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (/[A-Za-z]{2,}|\d/.test(lines[i]) && !lines[i].startsWith('[governed:') && !TRAILER.test(lines[i])) return clip(lines[i].trim(), 200);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return clip(lines[i].trim(), 200);
  return '';
}

/** Numbers next to their words in one line: "2 failed, 10 passed, 1 skipped". @param {string} line */
function countWords(line) {
  /** @type {{passed:number|null, failed:number|null, skipped:number|null}} */
  const c = { passed: null, failed: null, skipped: null };
  for (const m of line.matchAll(/(\d+)\s+(passed|passing|pass|failed|failing|fail|failures?|errors?|skipped|skip|pending|todo|ignored|flaky)\b/gi)) {
    const n = Number(m[1]), w = m[2].toLowerCase();
    if (/^pass|^flaky/.test(w)) c.passed = (c.passed ?? 0) + n;
    else if (/^fail|^error/.test(w)) c.failed = (c.failed ?? 0) + n;
    else c.skipped = (c.skipped ?? 0) + n;
  }
  return c;
}

// ── structured parsers ─────────────────────────────────────────────────────

/** @param {string} xml @returns {Parsed|null} */
export function parseJUnit(xml) {
  if (!/<testsuite[\s>]/.test(xml) && !/<testsuites[\s>]/.test(xml)) return null;
  let passed = 0, failed = 0, skipped = 0;
  /** @type {Failure[]} */
  const failures = [];
  const attr = (/** @type {string} */ s, /** @type {string} */ k) => s.match(new RegExp('\\b' + k + '="([^"]*)"'))?.[1] ?? null;
  const unxml = (/** @type {string} */ s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = m[1], body = m[2] ?? '';
    const f = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (f) {
      failed++;
      if (failures.length < CAPS.storedFailures) {
        const msg = attr(f[2], 'message') || (f[3] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').trim().split('\n')[0] || f[1];
        const file = attr(attrs, 'file');
        failures.push({
          name: clip(unxml([attr(attrs, 'classname'), attr(attrs, 'name')].filter(Boolean).join(' › ')), 160),
          file: file ? unxml(file) : null,
          line: Number(attr(attrs, 'line')) || null,
          message: clip(redact(unxml(msg)), CAPS.failureChars)
        });
      }
    } else if (/<skipped\b/.test(body)) skipped++;
    else passed++;
  }
  if (passed + failed + skipped === 0) return null;
  return { parser: 'junit', passed, failed, skipped, failures, last: '', summary: `${passed}/${passed + failed}` };
}

/** The first JSON object in the text that satisfies `want`. @param {string} text @param {(v:any)=>boolean} want */
function findJson(text, want) {
  if (text.length > 64 << 20) return null;
  const end = text.lastIndexOf('}');
  if (end < 0) return null;
  let tries = 0;
  for (let i = text.indexOf('{'); i >= 0 && i < end && tries < 8; i = text.indexOf('\n{', i + 1), i = i < 0 ? -1 : i + 1) {
    tries++;
    try {
      const v = JSON.parse(text.slice(i, end + 1));
      if (want(v)) return v;
    } catch {
      /* not this one */
    }
  }
  return null;
}

/** vitest/jest --json. @param {string} text @returns {Parsed|null} */
export function parseJestJson(text) {
  const v = findJson(text, (o) => o && typeof o === 'object' && 'numFailedTests' in o && Array.isArray(o.testResults));
  if (!v) return null;
  /** @type {Failure[]} */
  const failures = [];
  for (const file of v.testResults) {
    for (const a of file.assertionResults ?? []) {
      if (a.status !== 'failed' || failures.length >= CAPS.storedFailures) continue;
      failures.push({
        name: clip(a.fullName ?? a.title ?? '', 160),
        file: file.name ?? file.testFilePath ?? null,
        line: a.location?.line ?? null,
        message: clip(redact(stripAnsi(String((a.failureMessages ?? [])[0] ?? '')).split('\n')[0]), CAPS.failureChars)
      });
    }
    if (file.status === 'failed' && !(file.assertionResults ?? []).some((/** @type {any} */ a) => a.status === 'failed') && failures.length < CAPS.storedFailures) {
      failures.push({ name: null, file: file.name ?? null, line: null, message: clip(redact(stripAnsi(String(file.message ?? 'suite failed')).split('\n').find((/** @type {string} */ l) => l.trim()) ?? 'suite failed'), CAPS.failureChars) });
    }
  }
  const passed = v.numPassedTests ?? 0, failed = (v.numFailedTests ?? 0) + (v.numRuntimeErrorTestSuites ?? 0), skipped = (v.numPendingTests ?? 0) + (v.numTodoTests ?? 0);
  return { parser: 'jest-json', passed, failed, skipped, failures, last: '', summary: `${passed}/${passed + failed}` };
}

/** Playwright --reporter=json. @param {string} text @returns {Parsed|null} */
export function parsePlaywrightJson(text) {
  const v = findJson(text, (o) => o && typeof o === 'object' && Array.isArray(o.suites) && o.stats && 'unexpected' in o.stats);
  if (!v) return null;
  /** @type {Failure[]} */
  const failures = [];
  const walk = (/** @type {any} */ suite, /** @type {string[]} */ trail) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        if (t.status !== 'unexpected' || failures.length >= CAPS.storedFailures) continue;
        const res = (t.results ?? []).find((/** @type {any} */ r) => r.error) ?? {};
        failures.push({
          name: clip([...trail, spec.title].filter(Boolean).join(' › '), 160),
          file: spec.file ?? null,
          line: spec.line ?? null,
          message: clip(redact(stripAnsi(String(res.error?.message ?? 'failed')).split('\n').find((/** @type {string} */ l) => l.trim()) ?? 'failed'), CAPS.failureChars)
        });
      }
    }
    for (const s of suite.suites ?? []) walk(s, [...trail, s.title]);
  };
  for (const s of v.suites) walk(s, []);
  const passed = (v.stats.expected ?? 0) + (v.stats.flaky ?? 0), failed = v.stats.unexpected ?? 0, skipped = v.stats.skipped ?? 0;
  return { parser: 'playwright-json', passed, failed, skipped, failures, last: '', summary: `${passed}/${passed + failed}` };
}

/** go test -json. @param {string[]} lines @returns {Parsed|null} */
export function parseGoJson(lines) {
  let passed = 0, failed = 0, skipped = 0, seen = 0;
  /** @type {Map<string,string[]>} */
  const out = new Map();
  /** @type {Failure[]} */
  const failures = [];
  for (const l of lines) {
    if (!l.startsWith('{') || !l.includes('"Action"')) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    seen++;
    if (!e.Test) { if (e.Action === 'fail' && e.Package && !failures.some((f) => f.file === e.Package)) { /* package-level failure handled below */ } continue; }
    const key = e.Package + ' ' + e.Test;
    if (e.Action === 'output') { const a = out.get(key) ?? []; if (a.length < 20) a.push(String(e.Output ?? '')); out.set(key, a); }
    else if (e.Action === 'pass') passed++;
    else if (e.Action === 'skip') skipped++;
    else if (e.Action === 'fail') {
      failed++;
      if (failures.length < CAPS.storedFailures) {
        const o = (out.get(key) ?? []).map((s) => s.trim()).filter((s) => s && !/^(=== RUN|--- FAIL)/.test(s));
        const m = o.join('\n').match(FILE_LINE);
        failures.push({ name: e.Test, file: m ? m[1] : e.Package, line: m ? Number(m[2]) : null, message: clip(redact(o[0] ?? 'failed'), CAPS.failureChars) });
      }
    }
  }
  if (!seen) return null;
  return { parser: 'go-json', passed, failed, skipped, failures, last: '', summary: `${passed}/${passed + failed}` };
}

/** cargo test -- -Z unstable-options --format json. @param {string[]} lines @returns {Parsed|null} */
export function parseCargoJson(lines) {
  let passed = 0, failed = 0, skipped = 0, seen = 0;
  /** @type {Failure[]} */
  const failures = [];
  for (const l of lines) {
    if (!l.startsWith('{') || !l.includes('"type"')) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (e.type !== 'test') continue;
    seen++;
    if (e.event === 'ok') passed++;
    else if (e.event === 'ignored') skipped++;
    else if (e.event === 'failed') {
      failed++;
      if (failures.length < CAPS.storedFailures) {
        const so = String(e.stdout ?? '');
        const m = so.match(FILE_LINE);
        const msg = so.split('\n').find((s) => /panicked|assert|Error/.test(s)) ?? so.split('\n').find((s) => s.trim()) ?? 'failed';
        failures.push({ name: e.name, file: m ? m[1] : null, line: m ? Number(m[2]) : null, message: clip(redact(msg.trim()), CAPS.failureChars) });
      }
    }
  }
  if (!seen) return null;
  return { parser: 'cargo-json', passed, failed, skipped, failures, last: '', summary: `${passed}/${passed + failed}` };
}

// ── line parsers ───────────────────────────────────────────────────────────

/** Counts from the summary lines runners print. null when none is found. @param {string[]} lines */
export function lineCounts(lines) {
  // Scan from the end: summaries come last.
  const tail = lines.slice(-400);
  const rev = [...tail].reverse();
  /** @type {(re:RegExp)=>RegExpMatchArray|null} */
  const lastMatch = (re) => { for (const l of rev) { const m = l.match(re); if (m) return m; } return null; };

  // "48/50 assertions pass" (berth's parity gates)
  let m = lastMatch(/(\d+)\s*\/\s*(\d+)\s+assertions?\s+pass/i);
  if (m) return { parser: 'assertions', passed: Number(m[1]), failed: Number(m[2]) - Number(m[1]), skipped: null };

  // cargo: one "test result:" per test binary — summed.
  const cargo = tail.filter((l) => /test result: (?:ok|FAILED)\./.test(l));
  if (cargo.length) {
    let p = 0, f = 0, s = 0;
    for (const l of cargo) { const c = countWords(l); p += c.passed ?? 0; f += c.failed ?? 0; s += c.skipped ?? 0; }
    return { parser: 'cargo', passed: p, failed: f, skipped: s };
  }
  // vitest "Tests  2 failed | 10 passed (12)", jest "Tests:  2 failed, 10 passed, 12 total"
  m = lastMatch(/^\s*Tests:?\s+.*\d+\s+(?:passed|failed)/);
  if (m) return { parser: 'vitest-jest', ...countWords(m[0]) };
  // pytest "==== 2 failed, 10 passed in 1.2s ===="
  m = lastMatch(/^=+ .*\b(?:passed|failed|errors?)\b.* in [\d.]+s/);
  if (m) return { parser: 'pytest', ...countWords(m[0]) };
  // node --test: TAP comments "# pass 10" / "# fail 2", or the spec reporter's "ℹ pass 10" / "ℹ fail 2"
  const np = lastMatch(/^[#ℹ]\s*pass\s+(\d+)/), nf = lastMatch(/^[#ℹ]\s*fail\s+(\d+)/);
  if (np || nf) { const ns = lastMatch(/^[#ℹ]\s*skipped\s+(\d+)/); return { parser: 'node-test', passed: Number(np?.[1] ?? 0), failed: Number(nf?.[1] ?? 0), skipped: ns && Number(ns[1]) ? Number(ns[1]) : null }; }
  // bun test " 10 pass" / " 2 fail"
  const bp = lastMatch(/^\s*(\d+) pass$/), bf = lastMatch(/^\s*(\d+) fail$/);
  if (bp || bf) { const bs = lastMatch(/^\s*(\d+) skip$/); return { parser: 'bun', passed: Number(bp?.[1] ?? 0), failed: Number(bf?.[1] ?? 0), skipped: bs ? Number(bs[1]) : null }; }
  // mocha "10 passing" / "2 failing"
  const mp = lastMatch(/^\s*(\d+) passing\b/), mf = lastMatch(/^\s*(\d+) failing\b/);
  if (mp || mf) return { parser: 'mocha', passed: Number(mp?.[1] ?? 0), failed: Number(mf?.[1] ?? 0), skipped: null };
  // playwright list/line reporter: "  2 failed" … "  10 passed (5.2s)"
  const pp = lastMatch(/^\s+(\d+) passed \([\d.]+m?s\)/);
  if (pp) { const pf = lastMatch(/^\s+(\d+) failed$/); const pk = lastMatch(/^\s+(\d+) skipped$/); return { parser: 'playwright', passed: Number(pp[1]), failed: Number(pf?.[1] ?? 0), skipped: pk ? Number(pk[1]) : null }; }
  // TAP: ok / not ok lines with a plan
  if (tail.some((l) => /^1\.\.\d+/.test(l))) {
    const ok = lines.filter((l) => /^ok \d+/.test(l)).length, nok = lines.filter((l) => /^not ok \d+/.test(l)).length;
    if (ok + nok) return { parser: 'tap', passed: ok, failed: nok, skipped: null };
  }
  // go (not -json): --- PASS / --- FAIL, else package lines
  const gp = lines.filter((l) => /^\s*--- PASS:/.test(l)).length, gf = lines.filter((l) => /^\s*--- FAIL:/.test(l)).length;
  if (gp + gf) return { parser: 'go', passed: gp, failed: gf, skipped: lines.filter((l) => /^\s*--- SKIP:/.test(l)).length || null };
  // generic "N passed, M failed" on one line
  m = lastMatch(/\d+\s+(?:passed|pass)\b.*\d+\s+(?:failed|fail)\b|\d+\s+(?:failed|fail)\b.*\d+\s+(?:passed|pass)\b/i);
  if (m) return { parser: 'counts', ...countWords(m[0]) };
  return null;
}

/**
 * Parse a suite's output.
 * @param {string} raw the log (or its last part)
 * @param {{parser?:string, exitCode?:number|null, junit?:string|null}} [opts]
 * @returns {Parsed}
 */
export function parseOutput(raw, opts = {}) {
  // The governor's own lines ("[governed:<name>] started pid …") are not the suite's.
  const text = stripAnsi(raw ?? '').replace(/^\[governed:[^\]]*\] .*\n?/gm, '');
  const lines = text.split('\n');
  const want = opts.parser ?? 'auto';
  const last = lastLine(lines);
  /** @type {Parsed|null} */
  let r = null;
  if (opts.junit) r = parseJUnit(opts.junit);
  if (!r && (want === 'auto' || want === 'junit')) r = parseJUnit(text);
  if (!r && (want === 'auto' || want === 'json' || want === 'jest-json' || want === 'vitest-json')) r = parseJestJson(text);
  if (!r && (want === 'auto' || want === 'json' || want === 'playwright-json')) r = parsePlaywrightJson(text);
  if (!r && (want === 'auto' || want === 'go-json')) r = parseGoJson(lines);
  if (!r && (want === 'auto' || want === 'cargo-json')) r = parseCargoJson(lines);
  if (r) {
    if (!r.failures.length && (r.failed ?? 0) > 0) r.failures = failLines(lines);
    return { ...r, last };
  }
  const failures = failLines(lines);
  if (want !== 'fallback') {
    const c = lineCounts(lines);
    if (c) {
      const passed = c.passed ?? 0, failed = c.failed ?? 0;
      return { parser: c.parser, passed, failed, skipped: c.skipped ?? null, failures, last, summary: `${passed}/${passed + failed}` };
    }
  }
  return { parser: 'fallback', passed: null, failed: null, skipped: null, failures, last, summary: last };
}

/**
 * A delegate runner's output (§8): one line per suite,
 *   "  PASS  name   12s  last line" / "  FAIL  name   20s  last line"
 * with that suite's failure lines indented under a FAIL.
 * @param {string} raw
 * @returns {{suites: Array<{suite_id:string, status:'passed'|'failed', duration_ms:number, summary_line:string, failures:Failure[]}>, header:string, gaps:string[]}}
 */
export function parseDelegateLines(raw) {
  const lines = stripAnsi(raw ?? '').split('\n');
  /** @type {Array<{suite_id:string, status:'passed'|'failed', duration_ms:number, summary_line:string, failures:Failure[]}>} */
  const suites = [];
  /** @type {string[]} */
  const gaps = [];
  let header = '';
  for (const l of lines) {
    const m = l.match(/^\s*(PASS|FAIL)\s+(\S+)\s+(\d+(?:\.\d+)?)s\b\s*(.*)$/);
    if (m) {
      suites.push({ suite_id: m[2], status: m[1] === 'PASS' ? 'passed' : 'failed', duration_ms: Math.round(Number(m[3]) * 1000), summary_line: clip(m[4].trim(), 200), failures: [] });
      continue;
    }
    const cur = suites[suites.length - 1];
    if (cur && cur.status === 'failed' && /^\s{6,}\S/.test(l) && cur.failures.length < CAPS.storedFailures) {
      cur.failures.push(failureFromLine(l));
      continue;
    }
    const g = l.match(/^\s*gap:\s*(.*)$/);
    if (g) gaps.push(clip(g[1], 200));
    else if (!header && l.trim()) header = clip(l.trim(), 200);
  }
  return { suites, header, gaps };
}
