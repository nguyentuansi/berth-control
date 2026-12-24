<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@berth/ui/button';
  import { Input } from '@berth/ui/input';
  import { NativeSelect, NativeSelectOption } from '@berth/ui/native-select';
  import * as Alert from '@berth/ui/alert';
  import ReadBar from '$lib/components/tests/ReadBar.svelte';
  import RunStatus from '$lib/components/tests/RunStatus.svelte';
  import { act, fmtAgo, fmtDur } from '$lib/tests-format';
  import { toast } from '$lib/toast';
  import type { PageData } from './$types.js';

  let { data }: { data: PageData } = $props();
  const r = $derived(data.run);
  const took = $derived(r.finished_at && r.started_at ? new Date(r.finished_at).getTime() - new Date(r.started_at).getTime() : null);
  const waitsApproval = $derived(r.status === 'queued' && r.needs_approval && !r.approved_at);
  const picked = $derived.by(() => {
    try {
      return JSON.parse(r.selection_json ?? '{}') as Record<string, string>;
    } catch {
      return {} as Record<string, string>;
    }
  });

  // Live while it is not done.
  $effect(() => {
    if (data.done) return;
    const t = setInterval(() => invalidateAll(), 2000);
    return () => clearInterval(t);
  });

  let busy = $state(false);
  async function doAct(label: string, url: string, done: string) {
    busy = true;
    try {
      await act('POST', url, {});
      toast.success(done);
      await invalidateAll();
    } catch (e) {
      toast.error(`${label} failed`, (e as Error).message);
    } finally {
      busy = false;
    }
  }

  // The log viewer: slices, never the whole file at once.
  const SLICE = 500;
  let suite = $state('');
  let grep = $state('');
  let lines = $state<{ n: number; text: string }[]>([]);
  let total = $state(0);
  let matched = $state(0);
  let loading = $state(false);
  let logErr = $state('');
  $effect(() => {
    if (!suite && data.suites.length) suite = (data.suites.find((s) => s.status === 'failed' || s.status === 'error') ?? data.suites[0]).suite_id;
  });
  async function loadLog(more = false) {
    if (!suite) return;
    loading = true;
    logErr = '';
    try {
      const qs = new URLSearchParams({ suite, offset: String(more ? lines.length : 0), limit: String(SLICE) });
      if (grep) qs.set('grep', grep);
      const d = await act('GET', `/api/tests/runs/${r.id}/log?${qs}`);
      lines = more ? [...lines, ...d.lines] : d.lines;
      total = d.total;
      matched = d.matched;
    } catch (e) {
      logErr = (e as Error).message;
    } finally {
      loading = false;
    }
  }
</script>

<svelte:head><title>Run #{r.id} · {data.project.name} · Berth</title></svelte:head>

<a class="back" href="/tests/projects/{data.project.id}">{data.project.name}</a>
<div class="rh">
  <div class="rh-main">
    <h1>{r.exec_id ? `Capture ${r.exec_id}` : `Run #${r.id}`}</h1>
    <div class="facts">
      <RunStatus status={r.status} />
      <span>{r.ref_label}</span>
      <span>asked by {r.reason === 'agent' ? 'an agent' : r.reason === 'ui' ? 'you' : r.reason}{r.reason === 'agent' && r.requested_by && r.requested_by !== 'agent' ? ` (session ${r.requested_by.slice(0, 8)})` : ''}</span>
      <span>{fmtAgo(r.created_at)}</span>
      {#if took != null}<span>took {fmtDur(took)}</span>{/if}
    </div>
  </div>
  <div class="rh-actions">
    {#if waitsApproval}<Button onclick={() => doAct('Approve', `/api/tests/runs/${r.id}/approve`, 'Approved: the run starts when a slot is free')} disabled={busy}>Approve this run</Button>{/if}
    {#if r.status === 'queued' || r.status === 'running'}<Button variant="outline" onclick={() => doAct('Cancel', `/api/tests/runs/${r.id}/cancel`, 'Cancel asked')} disabled={busy || !!r.cancel_requested}>{r.cancel_requested ? 'Cancelling…' : 'Cancel run'}</Button>{/if}
  </div>
</div>

{#if waitsApproval}
  <Alert.Root class="gap">
    <Alert.Title>This run spends: {data.spends.join(', ')}</Alert.Title>
    <Alert.Description>These suites use model turns, paid APIs or credits. They never start without your approval, and an agent cannot give it.</Alert.Description>
  </Alert.Root>
{/if}
{#if r.note && (r.status === 'error' || r.status === 'cancelled')}
  <Alert.Root variant="destructive" class="gap"><Alert.Title>{r.status === 'error' ? 'The run could not finish' : 'Cancelled'}</Alert.Title><Alert.Description>{r.note}</Alert.Description></Alert.Root>
{/if}

<div class="grid">
  <section class="read">
    <h2>{r.reason === 'agent' ? 'What the agent read' : 'What an agent reads'}</h2>
    <pre class="summary b-mono">{data.text}</pre>
    <ReadBar size="sm" logged={r.log_bytes ?? 0} read={r.bytes_returned_to_agent ?? 0} />
  </section>

  <section class="suites">
    <h2>Suites</h2>
    {#if data.suites.length}
      <ul class="slist">
        {#each data.suites as s (s.id)}
          <li class:bad={s.status === 'failed' || s.status === 'error'}>
            <div class="srow">
              <RunStatus status={s.status} />
              <strong>{s.suite_id}</strong>
              <span class="dur">{fmtDur(s.duration_ms)}</span>
              {#if s.passed != null || s.failed != null}<span class="counts">{s.passed ?? 0} passed{#if s.failed}, {s.failed} failed{/if}{#if s.skipped}, {s.skipped} skipped{/if}</span>{/if}
              {#if s.flaky}<span class="flaky">flaky: passed on retry</span>{/if}
            </div>
            {#if s.summary_line}<div class="sline b-mono">{s.summary_line}</div>{/if}
            {#if picked[s.suite_id]}<div class="why">Picked because {picked[s.suite_id]}</div>{/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="lede">{r.status === 'queued' ? 'Waiting for a free slot.' : r.status === 'running' ? 'Preparing the workspace.' : 'No suite ran.'}</p>
    {/if}
  </section>
</div>

{#if data.failures.length}
  <section>
    <h2>Failures <span class="cnt">{data.failures.length}</span></h2>
    <ul class="flist">
      {#each data.failures as f, i (i)}
        <li>
          <div class="fwhere"><strong>{f.suite_id}</strong>{#if f.file}<span class="b-mono">{f.file}{f.line ? ':' + f.line : ''}</span>{/if}{#if f.name}<span>{f.name}</span>{/if}</div>
          <div class="fmsg b-mono">{f.message}</div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if data.suites.some((s) => s.hasLog)}
  <section>
    <h2>Log</h2>
    <form class="logbar" onsubmit={(e) => { e.preventDefault(); loadLog(); }}>
      <NativeSelect bind:value={suite} aria-label="Suite">
        {#each data.suites.filter((s) => s.hasLog) as s (s.id)}<NativeSelectOption value={s.suite_id}>{s.suite_id}</NativeSelectOption>{/each}
      </NativeSelect>
      <Input class="grep" placeholder="Only lines matching (a regular expression)" bind:value={grep} aria-label="Only lines matching" />
      <Button type="submit" variant="outline" disabled={loading}>{loading ? 'Loading…' : lines.length ? 'Show again' : 'Show log'}</Button>
    </form>
    {#if logErr}<p class="err">{logErr}</p>{/if}
    {#if lines.length}
      <div class="log b-mono" role="log">
        {#each lines as l (l.n)}<div class="ll"><span class="ln">{l.n}</span><span class="lt">{l.text}</span></div>{/each}
      </div>
      <div class="logfoot">
        <span class="b-mute2">{lines.length} of {grep ? `${matched} matching lines` : `${total} lines`}</span>
        {#if lines.length < matched}<Button variant="ghost" size="sm" onclick={() => loadLog(true)} disabled={loading}>Load {Math.min(SLICE, matched - lines.length)} more</Button>{/if}
      </div>
    {:else if !loading && total === 0 && matched === 0 && suite}
      <p class="lede">Logs are kept {14} days. Pick a suite and show it, whole or filtered.</p>
    {/if}
  </section>
{/if}

<style>
  .back { display: inline-block; color: var(--b-text-3); text-decoration: none; font-size: 13px; margin: 4px 0 6px; }
  .back::before { content: '‹ '; }
  .back:hover { color: var(--b-text); }
  .back:focus-visible { outline: 2px solid var(--b-accent); outline-offset: 2px; border-radius: 4px; }
  .rh { display: flex; gap: 18px; align-items: flex-start; flex-wrap: wrap; }
  .rh-main { flex: 1; min-width: 260px; }
  h1 { font-size: 22px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .facts { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 10px; font-size: 13px; color: var(--b-text-2); align-items: center; }
  .rh-actions { display: flex; gap: 8px; }
  :global(.gap) { margin-top: 14px; }
  section { margin-top: 24px; min-width: 0; }
  h2 { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 28px; }
  .summary { background: var(--b-surface); border: 1px solid var(--b-border); border-left: 3px solid var(--b-accent); border-radius: 10px; padding: 12px 14px; font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; margin: 0 0 12px; }
  .slist, .flist { list-style: none; margin: 0; padding: 0; border: 1px solid var(--b-border); border-radius: 10px; background: var(--b-surface); }
  .slist li, .flist li { padding: 9px 12px; }
  .slist li + li, .flist li + li { border-top: 1px solid var(--b-border); }
  .srow { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 13px; }
  .dur, .counts { color: var(--b-text-2); font-variant-numeric: tabular-nums; }
  .flaky { color: var(--b-warn); font-size: 12.5px; }
  .sline { font-size: 12px; color: var(--b-text-3); margin-top: 4px; word-break: break-word; }
  .slist li.bad .sline { color: var(--b-bad); }
  .why { font-size: 12px; color: var(--b-text-3); margin-top: 3px; }
  .cnt { color: var(--b-text-3); font-weight: 400; font-variant-numeric: tabular-nums; }
  .fwhere { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 13px; color: var(--b-text-2); }
  .fwhere .b-mono { font-size: 12px; }
  .fmsg { font-size: 12.5px; margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
  .lede { color: var(--b-text-2); font-size: 13.5px; margin: 0; }
  .logbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
  .logbar :global(.grep) { flex: 1; min-width: 220px; }
  .log { background: var(--b-surface); border: 1px solid var(--b-border); border-radius: 10px; padding: 8px 0; font-size: 12px; max-height: 560px; overflow: auto; }
  .ll { display: flex; gap: 12px; padding: 0 12px; line-height: 1.55; }
  .ll:hover { background: var(--b-surface-2); }
  .ln { color: var(--b-text-3); min-width: 4ch; text-align: right; user-select: none; font-variant-numeric: tabular-nums; }
  .lt { white-space: pre-wrap; word-break: break-word; }
  .logfoot { display: flex; align-items: center; gap: 10px; margin-top: 8px; font-size: 12.5px; }
  .err { color: var(--b-bad); font-size: 13px; }
  @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
</style>
