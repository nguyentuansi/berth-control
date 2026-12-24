<script lang="ts">
  import { untrack } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@berth/ui/button';
  import { Input } from '@berth/ui/input';
  import { Switch } from '@berth/ui/switch';
  import { act } from '$lib/tests-format';
  import { toast } from '$lib/toast';
  import type { PageData } from './$types.js';

  let { data }: { data: PageData } = $props();
  // A local copy to edit; reset from the server after a save.
  let s = $state(untrack(() => ({ ...data.settings })));
  let saving = $state(false);
  async function save(e: SubmitEvent) {
    e.preventDefault();
    saving = true;
    try {
      const r = await act('PUT', '/api/tests/settings', { ...s, concurrency: Number(s.concurrency), retention_days: Number(s.retention_days), retention_gb: Number(s.retention_gb), disk_floor_gb: Number(s.disk_floor_gb), nightly_hour: Number(s.nightly_hour) });
      s = { ...r.settings };
      toast.success('Settings saved');
      await invalidateAll();
    } catch (err) {
      toast.error('Not saved', (err as Error).message);
    } finally {
      saving = false;
    }
  }
  async function runNightly() {
    try {
      const r = await act('POST', '/api/tests/nightly');
      toast.success(r.runs.length ? `Started ${r.runs.length} run${r.runs.length === 1 ? '' : 's'}` : 'Nothing to run', r.runs.length ? 'See the queue.' : 'No enabled project had activity in the last 7 days.');
    } catch (err) {
      toast.error('Not started', (err as Error).message);
    }
  }
  const i = $derived(data.integration);
  const installed = $derived(i.bct && i.hook && i.skill);
</script>

<svelte:head><title>Settings · Tests · Berth</title></svelte:head>

<a class="back" href="/tests">Tests</a>
<h1>Test settings</h1>

<form class="form b-surface" onsubmit={save}>
  <label class="row">
    <span class="lab">Runs at a time<span class="help">Across every project. A project runs one run at a time.</span></span>
    <Input type="number" min="1" max="8" bind:value={s.concurrency} class="num" />
  </label>
  <label class="row">
    <span class="lab">Keep logs for<span class="help">Days. The oldest go first.</span></span>
    <Input type="number" min="1" max="365" bind:value={s.retention_days} class="num" />
  </label>
  <label class="row">
    <span class="lab">At most this much log<span class="help">GB in all, whichever limit comes first.</span></span>
    <Input type="number" min="0.1" max="100" step="0.1" bind:value={s.retention_gb} class="num" />
  </label>
  <label class="row">
    <span class="lab">Free disk needed to start a run<span class="help">GB. Below it, runs end with an error instead of filling the disk.</span></span>
    <Input type="number" min="1" max="1000" bind:value={s.disk_floor_gb} class="num" />
  </label>
  <div class="row">
    <span class="lab">Push a notification when a run fails<span class="help">One per project and set of failing suites, at most once an hour. Capture-mode commands never push.</span></span>
    <Switch bind:checked={s.notify} aria-label="Push a notification when a run fails" />
  </div>
  <div class="row">
    <span class="lab">Nightly runs<span class="help">Every free suite of each enabled project with activity in the last 7 days, once a night.</span></span>
    <Switch bind:checked={s.nightly} aria-label="Nightly runs" />
  </div>
  <label class="row">
    <span class="lab">Nightly start hour<span class="help">Local time, 0–23. A night missed while berth-control was down is caught up within 4 hours of it.</span></span>
    <Input type="number" min="0" max="23" bind:value={s.nightly_hour} class="num" />
  </label>
  <div class="row">
    <span class="lab">Rebuild impact maps at night<span class="help">The nightly run collects coverage, so each suite's map of the files it executes stays current.</span></span>
    <Switch bind:checked={s.nightly_impact} aria-label="Rebuild impact maps at night" />
  </div>
  <div class="actions">
    <Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</Button>
    <Button variant="ghost" type="button" onclick={runNightly} disabled={saving}>Start the nightly set now</Button>
  </div>
</form>

<section>
  <h2>Agents on this machine</h2>
  <p class="lede">
    {#if installed}Claude Code sessions here send test commands through bct.{:else}Not everything is installed. Agents keep running tests the old way until it is.{/if}
  </p>
  <ul class="checks b-surface">
    <li><span class="b-dot {i.bct ? 'up' : 'down'}"></span>bct on the PATH <code class="b-mono">~/.local/bin/bct</code></li>
    <li><span class="b-dot {i.hook ? 'up' : 'down'}"></span>The hook that sends test commands an agent runs anyway through bct</li>
    <li><span class="b-dot {i.skill ? 'up' : 'down'}"></span>The test-ops skill that tells every session how testing works</li>
    <li><span class="b-dot {i.claudeMd ? 'up' : 'idle'}"></span>Two lines in ~/.claude/CLAUDE.md</li>
    <li><span class="b-dot {data.worker.running ? 'up' : 'down'}"></span>The test worker {data.worker.running ? `(pid ${data.worker.pid})` : 'is not running'}</li>
  </ul>
  <p class="lede">Install or update from the berth-control folder: <code class="b-mono">node tools/test-ops/install.mjs</code>. <code class="b-mono">--uninstall</code> puts everything back. Every command the hook rewrites is written to <code class="b-mono">{i.hookLog.replace(/^\/Users\/[^/]+/, '~')}</code>.</p>
</section>

<style>
  .back { display: inline-block; color: var(--b-text-3); text-decoration: none; font-size: 13px; margin: 4px 0 6px; }
  .back::before { content: '‹ '; }
  h1 { font-size: 22px; font-weight: 600; margin: 0 0 14px; }
  .form { padding: 6px 18px; max-width: 760px; }
  .row { display: flex; align-items: center; gap: 18px; padding: 12px 0; border-bottom: 1px solid var(--b-border); }
  .lab { flex: 1; font-size: 13.5px; font-weight: 500; display: flex; flex-direction: column; gap: 2px; }
  .help { font-weight: 400; color: var(--b-text-3); font-size: 12.5px; }
  .row :global(.num) { width: 110px; }
  .actions { padding: 12px 0; display: flex; gap: 8px; }
  section { margin-top: 26px; max-width: 760px; }
  h2 { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
  .lede { color: var(--b-text-2); font-size: 13.5px; margin: 0 0 10px; line-height: 1.5; }
  .checks { list-style: none; margin: 0 0 10px; padding: 4px 14px; }
  .checks li { display: flex; align-items: center; gap: 10px; padding: 8px 0; font-size: 13.5px; }
  .checks li + li { border-top: 1px solid var(--b-border); }
  code { font-size: 12.5px; }
</style>
