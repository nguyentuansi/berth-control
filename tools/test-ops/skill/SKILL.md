---
name: test-ops
description: How tests run on this machine — through bct (berth-control Test Ops), never directly, so test output never enters your context. Use whenever you are about to run tests, a type check, a lint, a build check, or otherwise verify a change.
---

# Test Ops: tests run outside your context

Every line a suite prints would enter your context and be re-read on every later call. On this machine
tests run in berth-control, and you read a capped summary (a green run is one line per suite).

## How

- **Run what a change needs:** `bct run --changed` (in the project's directory). It waits up to 8 minutes and
  prints at most 20 lines: a header, one line per suite (`PASS unit 12s 48/48`), and on red at most 5 failure
  excerpts.
- **Anything else** (a single test file, a build, a type check, a project not enabled):
  `bct exec -- '<the command>'`. It runs the command exactly as given, in place, with its output in a log file,
  and prints the exit code, the last line and at most 5 failure lines. It works with berth-control down.
- **On red:** read `bct failures <run>`, then `bct log <run> <suite> --grep '<regex>'` (≤ 40 matching lines;
  for capture mode `bct log <e-id> --grep '<regex>'`). Fix the code, then run only the failing suites again:
  `bct run --suite <id>`.
- **Still running** (exit 4): `bct wait <run>`, as many times as needed.
- Other ranges: `bct run --range a..b`, `bct run --base main`. `bct status` lists recent runs.

Exit codes: 0 green · 1 red · 2 error · 3 nothing to run · 4 still running.

## Never

- Never run a test suite directly (`npm test`, `pytest`, `cargo test`, `node tools/parity/*.test.mjs`, …).
  A hook rewrites such commands to bct anyway; call bct yourself.
- Never `cat`, `tail` or `head` a test log. Never re-run a suite to read more of its output: use
  `bct failures` / `bct log --grep`.
- Never re-run to chase a flaky check: the engine retries suites marked for it, at no cost to you.
- Builders and subagents run no suites. At most `bct run --suite <its suite>` once.

## Ask the operator first

- before `--all`, before any suite that spends (model turns, paid APIs, credits — it waits for the operator's
  approval in the portal; `bct approve` is refused), before re-running a green run on unchanged code;
- when bct says **"project not enabled"**: ask the operator to confirm the project's suites in berth-control
  (`/tests`). Meanwhile `bct exec -- '<cmd>'` keeps the output out of your context. Do not fall back to
  running tests directly.
